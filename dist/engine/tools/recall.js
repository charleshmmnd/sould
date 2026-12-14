/**
 * Recall tool — search the persistent memory graph.
 * Ported from souldbrain with SurrealStore/EmbeddingService injection.
 */
import { accessFor, keyReadAccess, mayRead, mentionsCredential } from "../access.js";
import { Type } from "@sinclair/typebox";
import { findRelevantSkills, formatSkillContext } from "../skills.js";
import { swallow } from "../errors.js";
import { stripStructuralTags } from "../sanitize.js";
import { deduplicateResults, reciprocalRankFusion, rerankResults } from "../graph-context.js";
import { retrieveReflections } from "../reflection.js";
import { deskShared } from "../desk.js";
/**
 * Formal names that alias rows in `texts` point at.
 *
 * Extraction writes an alias concept as `ALIAS: "the SEO lady" = Kati Henken
 * (Integris Design)`; a hand-written memory reads `Alias: "x" / "y" in his
 * words = Name at Org`. On 2026-10-15 recall("the SEO lady") found nothing
 * although the Kati Henken facts existed, because the nickname and the name
 * never shared a row. When a hit is an alias row, recall runs a second search
 * for the formal name and merges what it finds, marked `via alias`.
 */
export function aliasTargetsFrom(texts) {
    const out = [];
    const re = /\balias(?:es)?\s*:\s*[^=\n]{1,160}?=\s*([^.;\n(]{2,80})/gi;
    for (const t of texts) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(t)) !== null) {
            const name = m[1].trim().replace(/\s+/g, " ").replace(/[,:]+$/, "");
            if (name.length >= 2 && !out.some((o) => o.toLowerCase() === name.toLowerCase()))
                out.push(name);
        }
    }
    return out.slice(0, 3);
}
/** A query that already names the target needs no expansion. */
export function queryNamesTarget(query, target) {
    const q = query.toLowerCase();
    const head = target.toLowerCase().split(/\s+(?:at|of|from)\s+/)[0].trim();
    return head.length >= 2 && q.includes(head);
}
/**
 * Fuse the dense (vector) and lexical (BM25) arms for a deliberate recall.
 *
 * Dense-only recall missed exact names: on 2026-10-09 recall("Burbage") returned
 * none of the three memories containing that word, because a proper name has
 * almost no semantic signal. The lexical arm finds them; RRF puts them in the
 * candidate set on rank alone, so raw BM25 (1 to 15) never meets cosine (0 to 1).
 * A lexical-only row keeps its dense cosine (fulltextSearch with a query vector)
 * as `score`, so the cross-encoder blend downstream stays on one scale.
 *
 * Returns the union, ordered by fused rank, each row carrying `fused`.
 */
export function fuseRecallArms(vector, lexical) {
    const byScore = (rows) => [...rows].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).map((r) => String(r.id));
    const fused = reciprocalRankFusion([byScore(vector), byScore(lexical)]);
    const out = new Map();
    for (const r of vector)
        out.set(String(r.id), { ...r, fused: fused.get(String(r.id)) ?? 0 });
    for (const r of lexical) {
        const key = String(r.id);
        const hit = out.get(key);
        if (hit) {
            hit.lexical = true;
            continue;
        }
        out.set(key, { ...r, score: r.cosine ?? 0, fused: fused.get(key) ?? 0, lexical: true });
    }
    return [...out.values()].sort((a, b) => b.fused - a.fused);
}
const recallSchema = Type.Object({
    query: Type.String({ description: "What to search for in memory. Can be a concept, topic, decision, file path, or natural language description." }),
    scope: Type.Optional(Type.Union([
        Type.Literal("all"),
        Type.Literal("memories"),
        Type.Literal("concepts"),
        Type.Literal("turns"),
        Type.Literal("artifacts"),
        Type.Literal("skills"),
        Type.Literal("reflections"),
    ], { description: "Limit search to a specific memory type. Default: all (which includes reflections, the lessons written at session end)." })),
    limit: Type.Optional(Type.Number({ description: "Max results to return. Default: 5, max: 15." })),
});
/** How many memories a restricted agent's search reads before the access check. */
export const RESTRICTED_SEARCH_DEPTH = 80;
/** What a scoped access key gets from recall: the memories named on the key, by id. */
export async function scopedRecall(store, ids, standingFor) {
    const none = { content: [{ type: "text", text: "This access key reads no memories." }], details: null };
    if (!store.isAvailable())
        return { content: [{ type: "text", text: "Memory system unavailable." }], details: null };
    const found = [];
    for (const id of ids) {
        if (!/^(memory|sealed_note):[A-Za-z0-9_]+$/.test(id))
            continue;
        const rows = await store.queryFirst(`SELECT id, text, active FROM ${id}`);
        const r = rows[0];
        // 1.0.11: the credential filter covers what is named on a key too, not only what it searches.
        if (r && r.active !== false && typeof r.text === "string" && !mentionsCredential(r.text))
            found.push({ id, text: stripStructuralTags(r.text) });
    }
    if (standingFor) {
        // A standing key: also what is attached, right now, to open desk items addressed to its agent.
        for (const s of await deskShared(store, standingFor)) {
            if (!found.some((f) => f.id === s.id) && !mentionsCredential(s.text))
                found.push({ id: s.id, text: stripStructuralTags(s.text), item: s.item });
        }
    }
    if (found.length === 0)
        return none;
    return {
        content: [{ type: "text", text: `This access key reads ${found.length} ${found.length === 1 ? "memory" : "memories"}:\n` + found.map((f) => `[${f.id}]${f.item ? ` (attached to ${f.item})` : ""} ${f.text}`).join("\n") }],
        details: { count: found.length, ids: found.map((f) => f.id) },
    };
}
export function createRecallToolDef(state, session) {
    return {
        name: "recall",
        label: "Memory Recall",
        description: "Search your persistent memory graph for past conversations, decisions, concepts, files, reflections (lessons from past sessions) and context from previous sessions. A hit that is an alias row (ALIAS: nickname = Formal Name) is expanded to the formal name automatically. Context from past sessions is already auto-injected; check what you have before calling this.",
        parameters: recallSchema,
        execute: async (_toolCallId, params) => {
            const { store } = state;
            // 1.0 access keys: the key names the memories it may read, and it is handed those whatever
            // it asks for. Only a key the owner approved as a searching key also gets a search, and
            // that search is the class-filtered one below (memories only).
            if (!session.scope)
                return search(params);
            const named = await scopedRecall(store, session.scope.memories, session.scope.standing === true ? session.agent : undefined);
            if (session.scope.search !== true && !session.scope.reads)
                return named;
            const found = await search(params);
            const namedIds = (named.details?.ids ?? []);
            const foundIds = (found.details?.ids ?? []).map(String);
            return {
                content: [{ type: "text", text: `${found.content[0].text}\n\n=== NAMED ON THIS KEY OR ATTACHED TO ITS DESK ITEMS ===\n${named.content[0].text}` }],
                details: { count: foundIds.length + namedIds.length, ids: [...new Set([...foundIds, ...namedIds])] },
            };
        },
    };
    async function search(params) {
        const { store, embeddings } = state;
        if (!embeddings.isAvailable() || !store.isAvailable()) {
            return { content: [{ type: "text", text: "Memory system unavailable." }], details: null };
        }
        const maxResults = Math.min(params.limit ?? 5, 15);
        try {
            const queryVec = await embeddings.embed(params.query);
            const scope = params.scope ?? "all";
            // 1.0.10: a key reads beyond classed memories only where the owner chose it on the key
            // (reads), and never a record that mentions a credential. Hidden rows are dropped before
            // ranking and before anything is counted, so the answer does not show that they exist.
            const reads = session.scope?.reads;
            const onKey = Boolean(session.scope);
            if (scope === "skills") {
                // A key reads skills only when the owner opened the rest of the graph to it. (1.0.8 and 1.0.9 let a
                // searching key that asked for scope "skills" through to the skill list.)
                const skills = onKey && reads?.knowledge !== true ? [] : (await findRelevantSkills(queryVec, maxResults, store)).filter((s) => !onKey || !mentionsCredential(s));
                if (skills.length === 0) {
                    return { content: [{ type: "text", text: `No skills found matching "${params.query}".` }], details: null };
                }
                return {
                    content: [{ type: "text", text: `Found ${skills.length} relevant skills:\n${formatSkillContext(skills)}` }],
                    details: { count: skills.length, ids: skills.map((s) => s.id) },
                };
            }
            // 1.0 access: an agent the owner has not given full access gets only memories whose
            // privacy class its policy allows (or that it wrote itself). Conversation turns, files,
            // concepts, reflections and graph neighbours carry no class, so they are not searched
            // for it at all. Most of an older memory is unclassified, so its search goes much
            // deeper than the number of results asked for, and the access check runs BEFORE
            // ranking: the agent gets the best of what it may read, not whatever survived a cut.
            // A searching key is always restricted, whatever the policy says about its agent.
            const access = session.scope ? keyReadAccess(session.scope, session.agent) : accessFor(session.agent);
            const restricted = !access.all;
            const limits = restricted
                ? {
                    turn: reads?.history === true && (scope === "all" || scope === "turns") ? maxResults : 0,
                    identity: 0,
                    concept: reads?.knowledge === true && (scope === "all" || scope === "concepts") ? maxResults : 0,
                    memory: !reads || scope === "all" || scope === "memories" ? RESTRICTED_SEARCH_DEPTH : 0,
                    artifact: reads?.knowledge === true && (scope === "all" || scope === "artifacts") ? maxResults : 0,
                    reflection: reads?.knowledge === true && (scope === "all" || scope === "reflections") ? maxResults : 0,
                }
                : {
                    turn: scope === "all" || scope === "turns" ? maxResults : 0,
                    identity: 0,
                    concept: scope === "all" || scope === "concepts" ? maxResults : 0,
                    memory: scope === "all" || scope === "memories" ? maxResults : 0,
                    artifact: scope === "all" || scope === "artifacts" ? maxResults : 0,
                    reflection: scope === "all" || scope === "reflections" ? maxResults : 0,
                };
            const wantReflections = limits.reflection > 0;
            const reflectionRows = async (vec) => {
                if (!wantReflections)
                    return [];
                const refl = await retrieveReflections(vec, maxResults, store, session.projectId || undefined)
                    .catch((e) => { swallow.warn("recall:reflections", e); return []; });
                return refl.map((r) => ({
                    id: r.id, text: r.text, table: "reflection", score: r.score ?? 0,
                    category: r.category, timestamp: r.createdAt,
                }));
            };
            const lexical = (text, vec) => (typeof store.fulltextSearch === "function"
                ? store.fulltextSearch(text, limits, vec)
                : Promise.resolve([])).catch((e) => { swallow.warn("recall:fulltext", e); return []; });
            const [vectorResults, lexicalResults, reflections] = await Promise.all([
                store.vectorSearch(queryVec, session.sessionId, limits),
                lexical(params.query, queryVec),
                reflectionRows(queryVec),
            ]);
            const shown = (rows) => (onKey ? rows.filter((r) => !mentionsCredential(r.text)) : rows);
            const results = shown(fuseRecallArms([...vectorResults, ...reflections], lexicalResults));
            // Alias expansion: a nickname query that lands on an alias row pulls in
            // the formal name's own rows, so "the SEO lady" returns the Kati Henken
            // facts and not only the row that says who she is.
            const targets = aliasTargetsFrom(results.slice(0, 8).map((r) => String(r.text ?? "")))
                .filter((t) => !queryNamesTarget(params.query, t))
                .slice(0, 2);
            for (const target of targets) {
                try {
                    const tVec = await embeddings.embed(target);
                    const [v2, l2, r2] = await Promise.all([
                        store.vectorSearch(tVec, session.sessionId, limits),
                        lexical(target, tVec),
                        reflectionRows(tVec),
                    ]);
                    const have = new Set(results.map((r) => String(r.id)));
                    const extra = shown(fuseRecallArms([...v2, ...r2], l2)).filter((r) => !have.has(String(r.id))).slice(0, maxResults);
                    for (const r of extra)
                        results.push({ ...r, viaAlias: target });
                }
                catch (e) {
                    swallow("recall:alias", e);
                }
            }
            results.sort((a, b) => b.fused - a.fused);
            const topIds = results
                .slice(0, Math.min(maxResults, 8))
                .map((r) => r.id);
            let neighbors = [];
            if (topIds.length > 0) {
                try {
                    const expanded = await store.graphExpand(topIds, queryVec);
                    const existingIds = new Set(results.map((r) => r.id));
                    neighbors = shown(expanded).filter((n) => !existingIds.has(n.id));
                }
                catch (e) {
                    swallow("recall:graphExpand", e);
                }
            }
            // Phase 2: keep neighbors separate so output surfaces graph-walk neighborhood
            // distinctly from primary vector hits. Gives grounding skills a clearer
            // signal about which items are direct matches vs. cross-linked context.
            // Rank primary results through the real stack — semantic dedup + the
            // bge-reranker-v2-m3 cross-encoder — instead of raw cosine. Deliberate
            // recalls were previously ranked WORSE than passive auto-injection.
            // (ACAN/WMR are intentionally skipped here: their recency/utility signals
            //  suit auto-injection; a deliberate recall wants pure semantic relevance.)
            // Candidates go to dedup and the cross-encoder in FUSED order, so an
            // exact-term hit with a low cosine is still inside the reranked window.
            const scored = results.map((r) => ({ ...r, finalScore: r.score ?? 0 }));
            const aliasOf = new Map(results.filter((r) => r.viaAlias).map((r) => [String(r.id), r.viaAlias]));
            let deduped = deduplicateResults(scored);
            let prov = new Map();
            let withheld = 0;
            if (restricted) {
                const before = deduped.length;
                try {
                    prov = await store.getProvenance(deduped.map((r) => String(r.id)));
                    deduped = deduped.filter((r) => {
                        // What is not a memory carries no class. A key gets it only by the owner's choice.
                        if (r.table !== "memory")
                            return r.table === "turn" ? reads?.history === true : reads?.knowledge === true;
                        const p = prov.get(String(r.id));
                        // An app-connected agent reads back what it wrote itself. A key does not: on a key
                        // authorship is provenance only, and every read goes by the key's current scope.
                        return (!onKey && p?.author === session.agent) || mayRead(access, p?.privacy);
                    });
                }
                catch {
                    // If the classes cannot be read, nothing is handed over: not knowing is not a yes.
                    deduped = [];
                }
                withheld = before - deduped.length;
            }
            const reranked = await rerankResults(deduped, params.query);
            // When the cross-encoder did not run (five or fewer candidates, model
            // unavailable, breaker open) nothing carries a crossScore; keep the
            // fused order then, since sorting by cosine would bury the lexical hits.
            const crossRan = reranked.some((r) => r.crossScore !== undefined);
            const primary = (crossRan ? [...reranked].sort((a, b) => b.finalScore - a.finalScore) : reranked)
                .slice(0, maxResults);
            const primaryIds = new Set(primary.map(r => r.id));
            let neighborList = neighbors.filter(n => !primaryIds.has(n.id)).slice(0, 5);
            const all = primary;
            // 1.0 authorship: say who wrote a memory and whether it was checked, so a reader
            // can tell one model's assumption from a verified fact.
            if (restricted)
                neighborList = [];
            else {
                try {
                    prov = await store.getProvenance(all.map((r) => String(r.id)));
                }
                catch { /* display only */ }
            }
            if (all.length === 0) {
                // The same answer whether or not something was withheld (1.0.9). Saying that hidden
                // matches exist, or how many, tells a restricted reader about records outside its scope.
                return { content: [{ type: "text", text: `No memories found matching "${params.query}".` }], details: null };
            }
            const formatted = all.map((r, i) => {
                const tag = r.table === "turn" ? `[${r.role ?? "turn"}]`
                    : r.table === "reflection" ? `[reflection/${r.category ?? "lesson"}]`
                        : `[${r.table}]`;
                const time = r.timestamp ? ` (${new Date(r.timestamp).toLocaleDateString()})` : "";
                const score = ` score:${r.finalScore.toFixed(2)}`;
                const via = aliasOf.has(String(r.id)) ? ` (via alias: ${aliasOf.get(String(r.id))})` : "";
                const p = prov.get(String(r.id));
                const by = p?.author
                    ? ` by:${p.author}${p.author_model ? "/" + p.author_model : ""} ${p.verify_status ?? "assumed"}`
                        + (p.charles_confirmed ? " charles-confirmed" : "")
                        + (p.origin_source ? ` from:${p.origin_source}${p.original_date ? " " + String(p.original_date).slice(0, 10) : ""}` : "")
                    : (p?.verify_status === "disputed" ? " disputed" : "");
                return `${i + 1}. ${tag}${time}${score}${by}${via}\n   ${stripStructuralTags((r.text ?? "").slice(0, 300))}`;
            }).join("\n\n");
            const neighborBlock = neighborList.length > 0
                ? "\n\n=== GRAPH NEIGHBORS (" + neighborList.length + ") ===\n" +
                    neighborList.map((n, i) => {
                        const tag = `[${n.table}]`;
                        const score = n.score ? ` score:${n.score.toFixed(2)}` : "";
                        return `${i + 1}. ${tag}${score}\n   ${stripStructuralTags((n.text ?? "").slice(0, 200))}`;
                    }).join("\n\n")
                : "";
            return {
                content: [{ type: "text", text: `Found ${all.length} results for "${params.query}":\n\n${formatted}${neighborBlock}` }],
                details: { count: all.length, ids: all.map((r) => r.id), neighbor_count: neighborList.length },
            };
        }
        catch (err) {
            return { content: [{ type: "text", text: `Memory search failed: ${err}` }], details: null };
        }
    }
}
