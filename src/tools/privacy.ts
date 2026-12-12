/**
 * privacy MCP tool: see and set which privacy class the memories carry.
 *
 *   report   how many memories are in each class, and how many have none
 *   propose  a dry run: read every unclassified memory, suggest a class by word rules
 *            (src/engine/privacy-classify.ts), and show counts and samples. Changes nothing.
 *   apply    write the suggested class onto the memories, for the classes named. Needs an
 *            approval Charles granted for those classes (src/engine/owner.ts): what is shared
 *            is his decision, and this is the step that makes records readable by an agent
 *            outside the machine.
 *   set      put one class on one memory by id (a record can be re-classed here).
 *
 * Local agents only. An agent without full access is never offered this tool.
 */

import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { accessFor, cleanPrivacy, PRIVACY_CLASSES } from "../engine/access.js";
import { addToProposal, emptyProposal, type Proposal } from "../engine/privacy-classify.js";
import { ownerCheck, OWNER_PAGE_HINT } from "./owner.js";
import { OwnerError } from "../engine/owner.js";

type ToolResult = { content: Array<{ type: "text"; text: string }> };
const say = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

export const PRIVACY_PAGE = 1000;
export const PRIVACY_MAX_PAGES = 60;
const ID_RE = /^memory:[A-Za-z0-9_]+$/;

interface PrivacyStore {
  isAvailable(): boolean;
  queryFirst<T>(sql: string, bind?: Record<string, unknown>): Promise<T[]>;
  queryExec(sql: string, bind?: Record<string, unknown>): Promise<void>;
}

async function scan(store: PrivacyStore): Promise<Proposal> {
  const p = emptyProposal();
  for (let page = 0; page < PRIVACY_MAX_PAGES; page++) {
    const rows = await store.queryFirst<{ id: unknown; text?: string }>(
      `SELECT id, text FROM memory WHERE privacy IS NONE AND (status = 'active' OR status IS NONE) ORDER BY id LIMIT ${PRIVACY_PAGE} START ${page * PRIVACY_PAGE}`,
    );
    addToProposal(p, rows);
    if (rows.length < PRIVACY_PAGE) break;
  }
  return p;
}

export async function handlePrivacy(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (!accessFor(session.agent).all) return say("The privacy tool is for agents on the owner's machine only.");
  const store = state.store as unknown as PrivacyStore;
  if (!store.isAvailable()) return say("The memory database is not reachable right now.");
  const action = String(args.action ?? "report");

  if (action === "report") {
    const rows = await store.queryFirst<{ privacy?: string; n: number }>(
      `SELECT privacy, count() AS n FROM memory WHERE (status = 'active' OR status IS NONE) GROUP BY privacy`,
    );
    const by = new Map(rows.map((r) => [r.privacy || "unclassified", r.n]));
    const lines = [...PRIVACY_CLASSES, "unclassified"].map((c) => `  ${c}: ${by.get(c) ?? 0}`);
    return say(`Memories by privacy class:\n${lines.join("\n")}\nAn agent outside this machine reads only the classes its policy allows (general and business by default) and nothing unclassified.`);
  }

  if (action === "propose") {
    const p = await scan(store);
    const order = [...PRIVACY_CLASSES, "unclassified"].filter((c) => p.counts[c]);
    const parts = order.map((c) => `${c}: ${p.counts[c]}\n${(p.samples[c] ?? []).map((s) => `    - ${s}`).join("\n")}`);
    return say(`Dry run. ${p.scanned} unclassified memories read, nothing changed.\nSuggested class, count, and samples:\n\n${parts.join("\n\n")}\n\nTo write these, ask Charles with owner_approval (kind privacy_apply, the classes to write), then call apply with those classes and the approval_id.`);
  }

  if (action === "apply") {
    const said = typeof args.charles_said === "string" ? args.charles_said.trim() : "";
    const want = (Array.isArray(args.classes) ? args.classes : []).map((c) => cleanPrivacy(c)).filter(Boolean);
    if (want.length === 0) return say(`apply needs "classes": which suggested classes to write (any of ${PRIVACY_CLASSES.join(", ")}).`);
    // What is shared with other agents is Charles's decision, and his words typed in by an agent
    // are not his decision (1.0). It takes an approval he granted for exactly these classes.
    let approvalId = "";
    try {
      const owner = await ownerCheck(state, session, { ...args, charles_said: "" }, "privacy_apply", { classes: want });
      if (!owner.confirmed) return say(`apply needs approval_id: an approval Charles granted for these classes. Ask with owner_approval (action "request", kind "privacy_apply", classes ${JSON.stringify(want)}). ${OWNER_PAGE_HINT}`);
      approvalId = owner.approvalId ?? "";
    } catch (e) {
      if (e instanceof OwnerError) return say(`Nothing changed. Owner approval: ${e.message}`);
      throw e;
    }
    const p = await scan(store);
    const done: string[] = [];
    for (const cls of want) {
      const ids = (p.ids[cls] ?? []).filter((id) => ID_RE.test(id));
      for (let i = 0; i < ids.length; i += 200) {
        // WHERE privacy IS NONE: a class someone already set is never overwritten here.
        await store.queryExec(
          `UPDATE ${ids.slice(i, i + 200).join(", ")} SET privacy = $cls, privacy_set_by = $by, privacy_basis = $basis WHERE privacy IS NONE`,
          { cls, by: session.agent || "claude-code", basis: `word rules, applied under ${approvalId}${said ? `; note: ${said.slice(0, 300)}` : ""}` },
        );
      }
      done.push(`${cls}: ${ids.length}`);
    }
    return say(`Applied.\n  ${done.join("\n  ")}\nRecords that already had a class were not touched.`);
  }

  if (action === "set") {
    const id = String(args.id ?? "");
    const cls = cleanPrivacy(args.privacy);
    if (!ID_RE.test(id)) return say('set needs "id": a memory id such as memory:abc123.');
    if (!cls) return say(`set needs "privacy": one of ${PRIVACY_CLASSES.join(", ")}.`);
    await store.queryExec(`UPDATE ${id} SET privacy = $cls, privacy_set_by = $by`, { cls, by: session.agent || "claude-code" });
    return say(`${id} is now classed ${cls}.`);
  }

  return say(`Unknown privacy action "${action}". Use report, propose, apply or set.`);
}
