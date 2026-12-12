/** One in-memory store that answers both the desk's statements and the owner approvals'. */
import type { FakeOwnerStore } from "./fake-owner-store.js";

export class FakeDeskAndOwner {
  desk = new Map<string, Record<string, unknown>>();
  n = 0;
  constructor(private owner: FakeOwnerStore) {}
  isAvailable() { return true; }
  async queryFirst<T>(sql: string, b: Record<string, unknown> = {}): Promise<T[]> {
    if (sql.includes("owner_approval") || sql.includes("owner_use")) return this.owner.queryFirst<T>(sql, b);
    if (sql.startsWith("CREATE desk_item")) {
      const id = `desk_item:t${++this.n}`;
      const row = { ...(b.record as Record<string, unknown>), id };
      this.desk.set(id, row);
      return [row as T];
    }
    const one = sql.match(/^SELECT \* FROM (desk_item:\w+)$/);
    if (one) { const r = this.desk.get(one[1]!); return r ? [{ ...r } as T] : []; }
    throw new Error("unexpected query: " + sql);
  }
  async queryExec(sql: string, b: Record<string, unknown> = {}): Promise<void> {
    const m = sql.match(/^UPDATE (desk_item:\w+) SET /);
    if (!m) throw new Error("unexpected exec: " + sql);
    const r = this.desk.get(m[1]!)!;
    if (sql.includes("replies += $reply")) { (r.replies as unknown[]).push(b.reply); r.status = b.status; r.rounds = b.rounds; return; }
    if (!sql.includes("status = 'closed'")) throw new Error("unexpected exec: " + sql);
    r.status = "closed"; r.resolution = b.resolution;
    if (sql.includes("owner_approved = true")) r.owner_approved = true;
  }
}
