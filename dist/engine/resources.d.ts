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
    sould: {
        rssMb: number;
        storeMb: number | null;
        storePath: string;
    };
    warnings: string[];
}
/** Free space kept back on any disk after a job, as megabytes and as a share of the disk. */
export declare const RESERVE_MB = 2048;
export declare const RESERVE_SHARE = 0.05;
export declare const DISK_WARN_PCT = 85;
export declare const DISK_STOP_PCT = 95;
export declare function readDisk(path: string): DiskReading | null;
/** Size of a folder, giving up (null) past a file or time limit so a report never hangs. */
export declare function folderMb(root: string, maxFiles?: number, budgetMs?: number): number | null;
export interface ReadOptions {
    storePath?: string;
    extraPaths?: string[];
    /** Test seams. */
    disk?: (path: string) => DiskReading | null;
    size?: (path: string) => number | null;
}
export declare function readMachine(opts?: ReadOptions): MachineReading;
export declare function warningsFor(r: MachineReading): string[];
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
export declare function checkFits(path: string, needMb: number, disk?: (p: string) => DiskReading | null): FitAnswer;
export declare function formatReading(r: MachineReading): string;
