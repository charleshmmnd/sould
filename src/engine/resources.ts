/**
 * Resource accountability (Sould 1.0).
 *
 * 2026-12-12: a server disk reached 100 percent. Test builds left in a temp folder, rollback
 * copies and a nightly backup had each been reasonable alone; nobody had added them up, and
 * the job that finally failed stopped every job after it without a word. The rule that came
 * out of it: an agent knows what the machine can take before it starts something heavy, and
 * says what it is about to use.
 *
 * This reads the machine the memory runs on: disk for the paths that matter, memory, load,
 * and what Sould itself holds. `checkFits` answers one question before a job starts: is there
 * room for this, with a reserve left over. It measures and reports. It deletes nothing.
 */

import { statfsSync, readdirSync, lstatSync } from "node:fs";
import { cpus, freemem, totalmem, loadavg, homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface DiskReading {
  path: string;
  totalMb: number;
  freeMb: number;
  usedPct: number;
}

export interface MachineReading {
  at: string;
  cores: number;
  load1: number;
  load5: number;
  memTotalMb: number;
  memFreeMb: number;
  disks: DiskReading[];
  sould: { rssMb: number; storeMb: number | null; storePath: string };
  warnings: string[];
}

/** Free space kept back on any disk after a job, as megabytes and as a share of the disk. */
export const RESERVE_MB = 2048;
export const RESERVE_SHARE = 0.05;
export const DISK_WARN_PCT = 85;
export const DISK_STOP_PCT = 95;

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));

export function readDisk(path: string): DiskReading | null {
  try {
    const s = statfsSync(path);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    if (!(total > 0)) return null;
    return { path, totalMb: mb(total), freeMb: mb(free), usedPct: Math.round((1 - free / total) * 100) };
  } catch {
    return null;
  }
}

/** Size of a folder, giving up (null) past a file or time limit so a report never hangs. */
export function folderMb(root: string, maxFiles = 20000, budgetMs = 1500): number | null {
  const stop = Date.now() + budgetMs;
  let bytes = 0;
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (++seen > maxFiles || Date.now() > stop) return null;
      try {
        const st = lstatSync(join(dir, name));
        if (st.isDirectory()) stack.push(join(dir, name));
        else if (st.isFile()) bytes += st.size;
      } catch { /* vanished while reading */ }
    }
  }
  return mb(bytes);
}

export interface ReadOptions {
  storePath?: string;
  extraPaths?: string[];
  /** Test seams. */
  disk?: (path: string) => DiskReading | null;
  size?: (path: string) => number | null;
}

export function readMachine(opts: ReadOptions = {}): MachineReading {
  const disk = opts.disk ?? readDisk;
  const storePath = opts.storePath ?? process.env.SOULD_STORE_PATH ?? join(homedir(), ".sould", "data");
  const wanted = [homedir(), tmpdir(), storePath, ...(opts.extraPaths ?? [])];
  const disks: DiskReading[] = [];
  const seen = new Set<string>();
  for (const p of wanted) {
    const d = disk(p);
    if (!d) continue;
    // Two paths on one filesystem read the same; show it once, under the first path.
    const key = `${d.totalMb}:${d.freeMb}`;
    if (seen.has(key)) continue;
    seen.add(key);
    disks.push(d);
  }
  const [load1, load5] = loadavg();
  const cores = cpus().length || 1;
  const reading: MachineReading = {
    at: new Date().toISOString(),
    cores,
    load1: Math.round((load1 ?? 0) * 100) / 100,
    load5: Math.round((load5 ?? 0) * 100) / 100,
    memTotalMb: mb(totalmem()),
    memFreeMb: mb(freemem()),
    disks,
    sould: { rssMb: mb(process.memoryUsage().rss), storeMb: (opts.size ?? folderMb)(storePath), storePath },
    warnings: [],
  };
  reading.warnings = warningsFor(reading);
  return reading;
}

export function warningsFor(r: MachineReading): string[] {
  const out: string[] = [];
  for (const d of r.disks) {
    if (d.usedPct >= DISK_STOP_PCT) out.push(`STOP: the disk holding ${d.path} is ${d.usedPct}% full (${d.freeMb} MB free). Start nothing that writes until space is recovered.`);
    else if (d.usedPct >= DISK_WARN_PCT) out.push(`The disk holding ${d.path} is ${d.usedPct}% full (${d.freeMb} MB free). Clean up before a large job.`);
  }
  if (r.load5 > r.cores * 1.5) out.push(`Load is ${r.load5} over 5 minutes on ${r.cores} cores: the machine is already busy. Another heavy job will slow everything.`);
  if (r.memTotalMb > 0 && r.memFreeMb / r.memTotalMb < 0.08) out.push(`Memory is nearly full (${r.memFreeMb} MB free of ${r.memTotalMb} MB).`);
  return out;
}

export interface FitAnswer {
  ok: boolean;
  path: string;
  needMb: number;
  freeMb: number;
  reserveMb: number;
  leftMb: number;
  reason: string;
}

/** Is there room at `path` for a job that writes `needMb`, keeping the reserve free afterwards? */
export function checkFits(path: string, needMb: number, disk: (p: string) => DiskReading | null = readDisk): FitAnswer {
  const d = disk(path);
  if (!d) {
    return { ok: false, path, needMb, freeMb: 0, reserveMb: 0, leftMb: 0, reason: `could not read the disk at ${path}. Not knowing is not a yes.` };
  }
  const reserveMb = Math.max(RESERVE_MB, Math.round(d.totalMb * RESERVE_SHARE));
  const leftMb = d.freeMb - needMb;
  const ok = leftMb >= reserveMb;
  return {
    ok, path, needMb, freeMb: d.freeMb, reserveMb, leftMb,
    reason: ok
      ? `fits: ${d.freeMb} MB free, ${leftMb} MB would be left, and ${reserveMb} MB is kept in reserve`
      : `does not fit: ${d.freeMb} MB free, the job needs ${needMb} MB, and ${reserveMb} MB must stay free. Short by ${reserveMb - leftMb} MB.`,
  };
}

export function formatReading(r: MachineReading): string {
  const lines = [
    `This machine, read ${r.at.replace("T", " ").slice(0, 16)} UTC:`,
    ...r.disks.map((d) => `  disk at ${d.path}: ${d.usedPct}% used, ${d.freeMb} MB free of ${d.totalMb} MB`),
    `  memory: ${r.memFreeMb} MB free of ${r.memTotalMb} MB`,
    `  load: ${r.load1} (1 min), ${r.load5} (5 min) on ${r.cores} cores`,
    `  Sould itself: daemon ${r.sould.rssMb} MB of memory, store ${r.sould.storeMb === null ? "too large to size quickly" : r.sould.storeMb + " MB"} at ${r.sould.storePath}`,
  ];
  if (r.warnings.length) lines.push("", ...r.warnings);
  else lines.push("", "Nothing is near a limit.");
  lines.push("", "This is the machine the memory runs on. A server is a different machine: read it there before a job on it.");
  return lines.join("\n");
}
