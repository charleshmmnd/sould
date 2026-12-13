/**
 * Sealed notes (Sould 1.0): test secrets, check phrases and answer keys.
 *
 * A sealed note is kept in its own table, never in `memory`. It has no embedding, and no
 * search, briefing, recalled-context block, handoff, extraction or consolidation pass reads
 * that table, so its content cannot turn up in an automatic briefing. It is read in exactly
 * one way: by id, by a party the owner gave that id to (an access key that names it, or a
 * desk item it is attached to), under the same privacy check as any memory.
 *
 * It is written from the command line (scripts/seal-note.mjs), from a file or generated on
 * the spot, so the content never passes through a conversation that is itself remembered.
 */

import { cleanPrivacy } from "./access.js";

export interface SealedStore {
  isAvailable(): boolean;
  queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
}

export class SealedError extends Error {}
export const SEALED_MAX = 8000;
export const SEALED_ID = /^sealed_note:[a-zA-Z0-9_]+$/;

export async function sealWrite(store: SealedStore, args: { text?: unknown; privacy?: unknown; author?: unknown; label?: unknown }): Promise<{ id: string; privacy: string; chars: number }> {
  if (!store.isAvailable()) throw new SealedError("the memory database is not reachable");
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (text.length < 4 || text.length > SEALED_MAX) throw new SealedError(`a sealed note needs between 4 and ${SEALED_MAX} characters of text`);
  // No class, no note: a sealed note with no class could never be shared, and guessing one is not safe.
  const privacy = cleanPrivacy(args.privacy);
  if (!privacy) throw new SealedError(`a sealed note needs a privacy class`);
  const author = typeof args.author === "string" && /^[a-z0-9][a-z0-9._-]{1,63}$/.test(args.author) ? args.author : "";
  if (!author) throw new SealedError(`a sealed note needs to know who wrote it`);
  const label = typeof args.label === "string" ? args.label.trim().slice(0, 120) : "";
  const rows = await store.queryFirst<{ id: unknown }>(
    `CREATE sealed_note CONTENT $record RETURN id`, { record: { text, privacy, author, label, active: true } });
  const id = String(rows[0]?.id ?? "");
  if (!SEALED_ID.test(id)) throw new SealedError("the sealed note was not saved");
  return { id, privacy, chars: text.length };
}

/** Stop a sealed note being read by anyone. The row stays, marked inactive. */
export async function sealRetire(store: SealedStore, idRaw: unknown): Promise<boolean> {
  const id = typeof idRaw === "string" ? idRaw.trim() : "";
  if (!SEALED_ID.test(id)) throw new SealedError(`that is not a sealed note id`);
  const rows = await store.queryFirst<{ id: unknown }>(`UPDATE ${id} SET active = false, retired_at = time::now() RETURN id`);
  return rows.length > 0;
}

/** The labels of sealed notes, never their text. */
export async function sealList(store: SealedStore): Promise<Array<{ id: string; label: string; privacy: string; author: string; active: boolean }>> {
  const rows = await store.queryFirst<{ id: unknown; label?: string; privacy?: string; author?: string; active?: boolean }>(
    `SELECT id, label, privacy, author, active, created_at FROM sealed_note ORDER BY created_at DESC LIMIT 100`);
  return rows.map((r) => ({ id: String(r.id), label: r.label ?? "", privacy: r.privacy ?? "", author: r.author ?? "", active: r.active !== false }));
}
