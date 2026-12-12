import type { SessionState } from "./state.js";
/** The slice of the store the brief needs; the real store and test fakes both fit. */
export interface SubjectBriefStore {
    isAvailable(): boolean;
    queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
}
export declare const SUBJECT_MIN_DF = 2;
/** Ceiling as a share of the memory table, with a floor for small graphs. */
export declare const SUBJECT_MAX_DF_SHARE = 0.014;
export declare const SUBJECT_MAX_DF_FLOOR = 40;
export declare function excludedPhrases(now?: number): string[];
/** @internal test hook */
export declare function _resetSubjectBriefCaches(): void;
/**
 * The text of a tool call that says what the work is about. File bodies are
 * left out on purpose: an Edit that pastes a page of prose would name every
 * noun in it.
 */
export declare function toolInputSubjectText(toolName: string, toolInput: Record<string, unknown> | undefined): string;
/**
 * 1.0 quieter briefs. The parts of a shell command that say what the work is about are its
 * programs, hosts, paths and addresses. The rest is prose or code that only looks like it:
 *   - a commit message (-m "...") and its trailer lines are a note to a reader,
 *   - inline code (python -c, node -e, bash -c, sh -c) is a file body in a command's clothing,
 *   - a user agent (-A, --user-agent, a User-Agent header) names a browser or a bot,
 *   - an identity file (ssh -i key.pem) is named after whatever the key was first made for.
 * Each of these set off a brief on a live day that had nothing to do with the work.
 */
export declare function commandSubjectText(cmd: string): string;
/**
 * The description of a command is the assistant's own sentence about it: ordinary words. The
 * only part that can name a subject is a name, and a sentence writes a name with a capital
 * after its first word ("Patch the Acmestay merge"). Everything else is dropped, so "read the
 * central commit function" no longer asks the graph about "central".
 */
export declare function namesInProse(prose: string): string;
/** Words of `text` that could be a subject: letters only, 5 to 24 long, not chatter, not tooling. */
export declare function extractSubjectCandidates(text: string): string[];
export declare function subjectDfCeiling(total: number): number;
/**
 * Called from PreToolUse. Returns the brief text when this tool call names a
 * subject not yet briefed in this session, else null. Never throws.
 */
export declare function buildSubjectBrief(store: SubjectBriefStore, session: SessionState, toolName: string, toolInput: Record<string, unknown> | undefined, now?: number): Promise<string | null>;
/**
 * True when the notes write the word as a name: with a leading capital in
 * mid-sentence more often than in plain lower case. Occurrences inside a path, domain, file
 * name or identifier (whimstay.com, ingest_whimstay.py) say nothing either
 * way and are not counted.
 */
export declare function writtenAsName(word: string, rows: Array<{
    text: string;
}>): boolean;
/**
 * A prompt with no retrieval signal re-arms subjects briefed two or more user
 * turns ago, so the next tool call that names one is briefed again. Called
 * from UserPromptSubmit before the turn counter moves. The two-turn gap keeps
 * a run of "yes" and "ok" from repeating a brief the model has just read.
 */
export declare function rearmSubjectBriefs(session: SessionState): number;
/** Compaction dropped every brief from the window: start over. */
export declare function resetSubjectBriefs(session: SessionState): void;
