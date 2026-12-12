/**
 * record_finding MCP tool — structured save for decisions, corrections,
 * preferences, and reusable facts.
 *
 * Wraps commitKnowledge({kind: "memory", ...}) with a validated input
 * shape so bots don't have to remember category naming conventions, the
 * importance scale, or which text to embed. The substrate-does-the-work
 * analog of "teach yourself what to save and how" — the tool signature
 * teaches it by being the only way in.
 *
 * Covers the four most common things a bot wants to permanently remember:
 *   - decision: "we chose X over Y because Z"
 *   - correction: "the user corrected my belief that A — actually B"
 *   - preference: "user prefers workflow/style signal"
 *   - fact: general technical knowledge the bot wants to persist
 *
 * Every write auto-seals about_concept edges via commitKnowledge.
 */

import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { commitKnowledge } from "../engine/commit.js";
import { stripStructuralTags } from "../engine/sanitize.js";
import { cleanPrivacy } from "../engine/access.js";
import type { ProvenanceRow } from "../engine/surreal.js";
import type { Provenance } from "../engine/commit.js";
import { ownerCheck, type OwnerCheck } from "./owner.js";
import { OwnerError } from "../engine/owner.js";

/** The contribution fields shared by record_finding and import_memories. */
export function readContribution(args: Record<string, unknown>): Partial<Provenance> {
  const out: Partial<Provenance> = {};
  const source = typeof args.source === "string" ? stripStructuralTags(args.source.trim()).slice(0, 200) : "";
  if (source) out.source = source;
  const od = typeof args.original_date === "string" ? args.original_date.trim() : "";
  if (/^\d{4}(-\d{2}(-\d{2})?)?/.test(od)) out.originalDate = od.slice(0, 25);
  if (typeof args.confidence === "number" && Number.isFinite(args.confidence)) out.confidence = Math.min(1, Math.max(0, args.confidence));
  // charles_confirmed is not read here any more (1.0): it is set only by a spent owner approval.
  const privacy = cleanPrivacy(args.privacy);
  if (privacy) out.privacy = privacy;
  return out;
}

type FindingType = "decision" | "correction" | "preference" | "fact" | "inference";
const FINDING_TYPES: readonly string[] = ["decision", "correction", "preference", "fact", "inference"];

const DEFAULT_IMPORTANCE: Record<FindingType, number> = {
  correction: 9,  // highest signal — user correcting the bot
  decision: 7,    // structural choice worth preserving
  preference: 7,  // workflow/style signal
  fact: 6,        // technical knowledge, lower than active guidance
  inference: 5,   // a conclusion the writer drew; never stored as verified
};

export async function handleRecordFinding(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const findingType = String(args.finding_type ?? "").trim() as FindingType;
  const text = String(args.text ?? "").trim();
  const why = typeof args.why === "string" ? args.why.trim() : "";
  const importance = typeof args.importance === "number" ? args.importance : undefined;
  // 1.0 authorship: `verified: true` means the writer checked this itself this session and
  // `evidence` says how (the command, file, or the person's own words). Left out, the record
  // is stored as assumed.
  // An inference is a conclusion, so it is never stored as verified, whatever the caller says.
  const verified = args.verified === true && findingType !== "inference";
  const evidence = typeof args.evidence === "string" ? stripStructuralTags(args.evidence.trim()) : "";
  const extra = readContribution(args);

  if (!findingType || !FINDING_TYPES.includes(findingType)) {
    return {
      content: [{
        type: "text",
        text: 'Error: `finding_type` must be one of "decision", "correction", "preference", "fact", or "inference".',
      }],
    };
  }
  if (!text || text.length < 10) {
    return {
      content: [{
        type: "text",
        text: "Error: `text` is required and must be at least 10 characters — vague entries are useless on recall.",
      }],
    };
  }

  // Compose the stored text so the category prefix is human-readable AND the
  // text itself is standalone (recall returns it verbatim). If `why` is
  // provided, append it so rationale rides with the finding.
  // Confirmed by Charles only with an approval he granted for this exact text.
  let owner: OwnerCheck = { confirmed: false };
  try { owner = await ownerCheck(state, session, args, "confirm_memory", { text }); }
  catch (e) { if (e instanceof OwnerError) return { content: [{ type: "text", text: `Not saved. Owner approval: ${e.message}` }] }; throw e; }
  if (owner.confirmed) extra.charlesConfirmed = true;

  const cleanText = stripStructuralTags(text);
  const cleanWhy = stripStructuralTags(why);
  const storedText = cleanWhy
    ? `[${findingType.toUpperCase()}] ${cleanText}\nRationale: ${cleanWhy}`
    : `[${findingType.toUpperCase()}] ${cleanText}`;

  const { id, edges } = await commitKnowledge(
    { store: state.store, embeddings: state.embeddings },
    {
      kind: "memory",
      text: storedText,
      embeddingText: text,
      importance: importance ?? DEFAULT_IMPORTANCE[findingType],
      category: findingType,
      sessionId: session.sessionId,
      provenance: session.agent
        ? { author: session.agent, authorModel: session.agentModel || undefined, verified, evidence: evidence || undefined, ...extra }
        : (extra.privacy ? { privacy: extra.privacy } : undefined),
    },
  );

  // Report what the row actually carries: on a re-save of identical text the first writer
  // keeps authorship, and the caller should see that rather than its own name.
  let stamped: ProvenanceRow = {};
  if (id && session.agent) {
    try { stamped = (await state.store.getProvenance([id])).get(id) ?? {}; } catch { /* report only */ }
  }

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        ok: Boolean(id),
        memory_id: id,
        category: findingType,
        author: stamped.author ?? null,
        author_model: stamped.author_model ?? null,
        verify_status: stamped.verify_status ?? null,
        privacy: stamped.privacy ?? null,
        charles_confirmed: stamped.charles_confirmed === true,
        ...(owner.approvalId ? { approval_used: owner.approvalId } : {}),
        ...(owner.note ? { owner_note: owner.note } : {}),
        edges_created: edges,
        stored_text_preview: storedText.slice(0, 160) + (storedText.length > 160 ? "..." : ""),
      }, null, 2),
    }],
  };
}
