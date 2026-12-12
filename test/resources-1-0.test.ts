/**
 * Sould 1.0 resource accountability: an agent can read what the machine can take and ask
 * whether a job fits before starting it. Built after a disk filled to 100 percent on
 * 2026-12-12 with nobody having added up what was on it.
 */

import { describe, it, expect } from "vitest";
import {
  checkFits, readMachine, readDisk, warningsFor, formatReading, folderMb,
  RESERVE_MB, type DiskReading, type MachineReading,
} from "../src/engine/resources.js";
import { handleResources } from "../src/tools/resources.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const disk = (totalMb: number, freeMb: number) => (path: string): DiskReading =>
  ({ path, totalMb, freeMb, usedPct: Math.round((1 - freeMb / totalMb) * 100) });

describe("checkFits", () => {
  it("says yes when the job leaves the reserve free", () => {
    const fit = checkFits("/work", 10_000, disk(110_000, 58_000));
    expect(fit.ok).toBe(true);
    expect(fit.leftMb).toBe(48_000);
    expect(fit.reserveMb).toBe(5_500); // five percent of the disk, above the 2 GB floor
  });
  it("says no when the job would eat into the reserve, and by how much", () => {
    const fit = checkFits("/work", 2_000, disk(60_000, 3_500));
    expect(fit.ok).toBe(false);
    expect(fit.reason).toContain("Short by 1500 MB");
  });
  it("the day it happened: 58 GB disk, full, a 1.9 GB test build does not fit", () => {
    expect(checkFits("/tmp", 1_900, disk(59_000, 300)).ok).toBe(false);
  });
  it("keeps at least the floor on a small disk", () => {
    expect(checkFits("/small", 100, disk(10_000, 2_500)).reserveMb).toBe(RESERVE_MB);
  });
  it("a disk that cannot be read is a no, never a yes", () => {
    const fit = checkFits("/gone", 1, () => null);
    expect(fit.ok).toBe(false);
    expect(fit.reason).toContain("Not knowing is not a yes");
  });
});

describe("warnings", () => {
  const base: MachineReading = {
    at: "2026-12-12T15:00:00.000Z", cores: 2, load1: 0.5, load5: 0.5, memTotalMb: 8000, memFreeMb: 4000,
    disks: [{ path: "/", totalMb: 100_000, freeMb: 50_000, usedPct: 50 }],
    sould: { rssMb: 300, storeMb: 900, storePath: "/s" }, warnings: [],
  };
  it("a healthy machine has none", () => {
    expect(warningsFor(base)).toEqual([]);
    expect(formatReading(base)).toContain("Nothing is near a limit.");
  });
  it("warns at 85 percent and says stop at 95", () => {
    expect(warningsFor({ ...base, disks: [{ path: "/", totalMb: 100_000, freeMb: 12_000, usedPct: 88 }] })[0]).toContain("Clean up before a large job");
    expect(warningsFor({ ...base, disks: [{ path: "/", totalMb: 100_000, freeMb: 3_000, usedPct: 97 }] })[0]).toMatch(/^STOP/);
  });
  it("says when the machine is already busy or short of memory", () => {
    expect(warningsFor({ ...base, load5: 5.4 })[0]).toContain("already busy");
    expect(warningsFor({ ...base, memFreeMb: 300 })[0]).toContain("Memory is nearly full");
  });
});

describe("reading the machine", () => {
  it("shows one line per filesystem, not per path", () => {
    const r = readMachine({ disk: disk(100_000, 40_000), size: () => 123, storePath: "/store" });
    expect(r.disks).toHaveLength(1);
    expect(r.sould.storeMb).toBe(123);
    expect(r.cores).toBeGreaterThan(0);
  });
  it("reads the real disk and the real machine", () => {
    const d = readDisk(tmpdir());
    expect(d).not.toBeNull();
    expect(d!.totalMb).toBeGreaterThan(0);
    expect(d!.usedPct).toBeGreaterThanOrEqual(0);
    expect(readDisk("/no/such/path/anywhere")).toBeNull();
    expect(formatReading(readMachine({ size: () => null }))).toContain("too large to size quickly");
  });
  it("sizes a folder, and gives up cleanly past its limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "sould-res-"));
    try {
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "a.bin"), Buffer.alloc(2 * 1024 * 1024));
      writeFileSync(join(dir, "sub", "b.bin"), Buffer.alloc(1024 * 1024));
      expect(folderMb(dir)).toBe(3);
      expect(folderMb(dir, 1)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the resources tool", () => {
  const out = async (args: Record<string, unknown>) =>
    (await handleResources({} as GlobalPluginState, {} as SessionState, args)).content[0]!.text;
  it("reports the machine", async () => {
    const text = await out({ action: "report" });
    for (const part of ["disk at", "memory:", "load:", "Sould itself"]) expect(text).toContain(part);
  });
  it("answers a fit question with OK or NO", async () => {
    expect(await out({ action: "check", need_mb: 1, path: tmpdir() })).toMatch(/^(OK|NO): a job writing 1 MB/);
    expect(await out({ action: "check", need_mb: 999_999_999, path: tmpdir() })).toMatch(/^NO:/);
  });
  it("asks for the size when it is missing", async () => {
    expect(await out({ action: "check" })).toContain("need_mb");
    expect(await out({ action: "delete-everything" })).toContain("Unknown resources action");
  });
});
