/**
 * import_memories MCP tool: a controlled way for an agent to contribute what it already knows.
 *
 * Built for the 1.0 consolidation: one model has years of history in this graph, another holds
 * its own accumulated knowledge of the same person somewhere this graph cannot read. The
 * second one writes that knowledge in here, item by item, each with where it came from.
 *
 * What an import may and may not do:
 *   - every item is stored under the importing agent's name, marked as imported, with its
 *     source, its original date when known, the contributor's confidence, and whether Charles
 *     confirmed it;
 *   - an item is never stored as verified: the importer is reporting what it remembers, and
 *     memory is not a check;
 *   - an import never replaces, retires or outranks an existing record. Text that is already
 *     here keeps its first author and is reported as already known. A disagreement with an
 *     existing record is raised with supersede, which keeps both as a dispute;
 *   - an item needs a privacy class, so nothing arrives unclassified.
 */
import { commitKnowledge } from "../engine/commit.js";
import { stripStructuralTags } from "../engine/sanitize.js";
import { PRIVACY_CLASSES, mentionsCredential, KEY_IMPORT_PER_DAY, KEY_IMPORT_MAX_CHARS } from "../engine/access.js";
import { readContribution } from "./record-finding.js";
const KINDS = ["fact", "preference", "decision", "inference", "correction"];
const IMPORTANCE = { correction: 8, decision: 7, preference: 7, fact: 6, inference: 5 };
export const IMPORT_MAX_ITEMS = 40;
const say = (o) => ({ content: [{ type: "text", text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
export async function handleImportMemories(state, session, args) {
    if (!session.agent || session.agent === "unknown") {
        return say("Error: an import needs a named contributor. Start the Sould tool client with SOULD_AGENT set.");
    }
    const items = Array.isArray(args.items) ? args.items : [];
    if (items.length === 0)
        return say("Error: `items` is required: a list of { text, kind, privacy, ... }.");
    if (items.length > IMPORT_MAX_ITEMS)
        return say(`Error: at most ${IMPORT_MAX_ITEMS} items per call. Send the rest in further calls.`);
    const defaultSource = typeof args.source === "string" ? args.source.trim() : "";
    if (!defaultSource && items.some((i) => typeof i?.source !== "string" || !i.source.trim())) {
        return say('Error: `source` is required, for the call or on every item: where this knowledge comes from (for example "chatgpt-memory" or "chatgpt-export 2026-12").');
    }
    // 1.0.10, a call on an access key: only the classes the owner chose for saving, one item a
    // call, a daily count, a size limit, and nothing that mentions a credential. Not knowing the
    // day's count is not a yes.
    const onKey = Boolean(session.scope);
    const mayWrite = session.scope?.writes ?? [];
    let savedToday = 0;
    if (onKey) {
        if (mayWrite.length === 0)
            return say("Error: this access key may not save memories.");
        if (items.length !== 1)
            return say("Error: an access key saves one item per call.");
        try {
            const rows = await state.store.queryFirst(`SELECT count() AS n FROM memory WHERE author = $a AND imported_at > time::now() - 1d GROUP ALL`, { a: session.agent });
            savedToday = Number(rows[0]?.n ?? 0);
        }
        catch {
            return say("Error: the day's count could not be read, so nothing was saved. Try again shortly.");
        }
        if (savedToday >= KEY_IMPORT_PER_DAY)
            return say(`Error: this access key has saved ${KEY_IMPORT_PER_DAY} items in the last 24 hours, which is its limit.`);
    }
    const results = [];
    let added = 0, known = 0, refused = 0;
    for (const [n, raw] of items.entries()) {
        const item = raw && typeof raw === "object" ? raw : {};
        const text = stripStructuralTags(String(item.text ?? "").trim());
        const kind = String(item.kind ?? "").trim().toLowerCase();
        const extra = readContribution({ source: defaultSource, ...item });
        const problem = text.length < 15 ? "text is required, at least 15 characters, and must stand alone"
            : text.length > 4000 ? "text is over 4,000 characters: split it into separate items"
                : !KINDS.includes(kind) ? `kind must be one of: ${KINDS.join(", ")}`
                    : !extra.privacy ? `privacy is required, one of: ${PRIVACY_CLASSES.join(", ")}`
                        : onKey && text.length > KEY_IMPORT_MAX_CHARS ? `text is over ${KEY_IMPORT_MAX_CHARS} characters, the limit for an access key`
                            : onKey && !mayWrite.includes(extra.privacy) ? `this access key may save only in: ${mayWrite.join(", ")}. Do not relabel private material to fit`
                                : onKey && (mentionsCredential(text) || mentionsCredential(item)) ? "the item mentions a credential, which an access key never saves"
                                    : "";
        if (problem) {
            refused++;
            results.push({ item: n + 1, refused: problem });
            continue;
        }
        const storedText = `[${kind.toUpperCase()}] ${text}`;
        let existed = false;
        try {
            const rows = await state.store.queryFirst(`SELECT id FROM memory WHERE text = $t LIMIT 1`, { t: storedText });
            existed = Boolean(rows[0]?.id);
        }
        catch { /* treated as new; the store still refuses a duplicate row */ }
        const { id } = await commitKnowledge({ store: state.store, embeddings: state.embeddings }, {
            kind: "memory",
            text: storedText,
            embeddingText: text,
            importance: IMPORTANCE[kind] ?? 5,
            category: kind,
            sessionId: session.sessionId,
            // Never verified: an import is what the contributor remembers, not a check.
            provenance: { author: session.agent, authorModel: session.agentModel || undefined, verified: false, imported: true, ...extra },
        });
        if (!id) {
            refused++;
            results.push({ item: n + 1, refused: "could not be saved" });
            continue;
        }
        if (existed) {
            known++;
            results.push({ item: n + 1, memory_id: id, already_known: true });
        }
        else {
            added++;
            results.push({ item: n + 1, memory_id: id });
        }
    }
    return say({
        ok: refused === 0,
        contributor: session.agent,
        added,
        already_known: known,
        refused,
        note: "Imported items are stored as assumed, under the contributor's name. Nothing existing was replaced. Where an item disagrees with an existing record, raise it with supersede: both are kept as a dispute.",
        results,
    });
}
