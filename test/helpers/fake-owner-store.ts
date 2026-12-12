/** An in-memory stand-in for the few statements owner approvals issue. */
import type { OwnerStore } from "../../src/engine/owner.js";

export class FakeOwnerStore implements OwnerStore {
  rows = new Map<string, Record<string, unknown>>();
  uses = new Set<string>();
  n = 0;
  up = true;
  isAvailable() { return this.up; }
  async queryFirst<T>(sql: string, b: Record<string, unknown> = {}): Promise<T[]> {
    if (sql.startsWith("CREATE owner_approval")) {
      const id = `owner_approval:a${++this.n}`;
      const row = { ...(b.record as Record<string, unknown>), id, created_at: this.n };
      this.rows.set(id, row);
      return [{ ...row } as T];
    }
    const seal = sql.match(/^CREATE (owner_use:`\w+`) CONTENT \$record$/);
    if (seal) {
      if (this.uses.has(seal[1]!)) throw new Error(`Database record \`${seal[1]}\` already exists`);
      this.uses.add(seal[1]!);
      return [{ id: seal[1] } as T];
    }
    const one = sql.match(/^SELECT \* FROM (owner_approval:\w+)$/);
    if (one) { const r = this.rows.get(one[1]!); return r ? [{ ...r } as T] : []; }
    if (sql.startsWith("SELECT id FROM owner_approval WHERE status = 'pending'")) {
      return [...this.rows.values()].filter((r) => r.status === "pending") as T[];
    }
    if (sql.startsWith("SELECT * FROM owner_approval")) {
      let out = [...this.rows.values()];
      if (sql.includes("status = $status")) out = out.filter((r) => r.status === b.status);
      return out.reverse().map((r) => ({ ...r })) as T[];
    }
    const up = sql.match(/^UPDATE (owner_approval:\w+) SET .* WHERE status = '(\w+)' RETURN AFTER$/);
    if (up) {
      const r = this.rows.get(up[1]!);
      if (!r || r.status !== up[2]) return [];
      if (sql.includes("status = 'used'")) { r.status = "used"; r.used_by = b.agent; }
      else { r.status = b.decision; r.expires_at = b.exp; }
      return [{ ...r } as T];
    }
    throw new Error("unexpected query: " + sql);
  }
  async queryExec(): Promise<void> { throw new Error("owner approvals issue no bare statements"); }
}
