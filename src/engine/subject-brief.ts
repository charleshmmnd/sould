// Subject brief (0.10.14): when the assistant's own tool calls name a subject
// the graph holds notes on, hand it the latest of those notes right then.
//
// 2026-11-11, on the live graph. The user's prompts for an hour were short and
// angry ("UPDATE THE SITE"), so prompt-driven retrieval was correctly quiet
// (0.10.9: a prompt with no signal word retrieves nothing). Meanwhile every
// tool call the assistant made named a partner whose feed had gone stale. The
// graph held 40 notes on that partner, including one from six days earlier
// that said the partner had shut the feed off and that an export had been
// asked for. The assistant never looked, spent the hour proving the feed was
// frozen from file dates, and drafted a note to "their contact" asking what
// she had already answered. Retrieval follows the user's words; on a day when
// those words carry no topic, the topic is in the work.
//
// How it decides what a subject is: a word from the tool input that a small
// share of the stored memories mention. Measured on that graph (8,720
// memories): a partner or client name sits between 3 and 110 notes, a person's
// surname at 6, while tooling words (python 244, nginx 238, build 1,258) and
// the user's own site names (300 to 430) sit far above. So the test is
// document frequency between MIN_DF and a ceiling of about 1.4 percent of the
// memory table. No list of names is kept anywhere.
//
// Each subject is briefed once per session. Compaction clears the record (the
// model lost the brief with the rest of its window), and a prompt with no
// retrieval signal re-arms subjects briefed on earlier turns, because a user
// who has stopped naming the topic is usually a user who has been let down on
// it. Everything fails open: a slow or failed lookup returns nothing and the
// tool call proceeds.

import type { SessionState } from "./state.js";
import { RATIONALE_STOPWORDS, isNoiseWord } from "./stopwords.js";
import { swallow } from "./errors.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The slice of the store the brief needs; the real store and test fakes both fit. */
export interface SubjectBriefStore {
  isAvailable(): boolean;
  queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
}

export const SUBJECT_MIN_DF = 2;
/** Ceiling as a share of the memory table, with a floor for small graphs. */
export const SUBJECT_MAX_DF_SHARE = 0.014;
export const SUBJECT_MAX_DF_FLOOR = 40;
const MAX_NEW_TERMS_PER_CALL = 12;
const MAX_TERMS_PER_BRIEF = 2;
const MAX_TERMS_CHECKED = 4;
const NOTES_PER_TERM = 3;
/** Newest notes fetched per subject, from which the shown ones are picked. */
const NOTE_POOL = 12;
const NOTE_CHARS = 380;
const MAX_BRIEFS_PER_SESSION = 16;
const LOOKUP_BUDGET_MS = 1000;
const DF_TTL_MS = 6 * 60 * 60 * 1000;
const DF_CACHE_MAX = 5000;
const INPUT_SCAN_CHARS = 4096;
const REARM_AFTER_TURNS = 2;

// Words that fill shell commands, paths and code and never name a subject.
// The frequency test would reject most of them anyway; listing them saves the
// lookups.
const TOOLING_WORDS: ReadonlySet<string> = new Set([
  "ubuntu","python","python3","nginx","bash","shell","script","scripts","import","print","return",
  "false","true","null","none","undefined","const","function","class","async","await","export",
  "default","string","number","object","array","index","value","values","param","params","input",
  "output","result","results","response","request","header","headers","content","contents","query",
  "select","where","order","limit","group","count","table","tables","column","columns","field",
  "fields","record","records","insert","delete","create","remove","rename","config","configs",
  "setting","settings","option","options","users","local","share","cache","files","folder","folders",
  "directory","source","sources","target","public","private","static","assets","images","image",
  "style","styles","template","templates","layout","pages","website","sites","domain","server",
  "servers","client","clients","service","services","system","network","timeout","background",
  "mozilla","chrome","safari","firefox","windows","linux","android","iphone","applewebkit","gecko","agent","verify",
  "description","command","commands","pattern","strict","sudo","chmod","mkdir","touch","echo",
  "grep","rsync","crontab","nohup","sleep","tail","head","curl","wget","https","http","html",
  "json","yaml","toml","xml","utf","ascii","charles","claude","home","tmp","mnt","scratchpad",
  "tasks","session","sessions","memory","memories","recall","sould","node","modules","dist","src",
  "test","tests","main","master","origin","branch","commit","push","pull","rebase","merge","diff",
  "stash","remote","clone","fetch","github","readme","license","package","version","release",
  "install","update","upgrade","daemon","plugin","plugins","hooks","hook","logs","error","errors",
  "warning","debug","stdout","stderr","stdin","devnull","xargs","awk","sed","sort","uniq","find",
  "replace","string","strings","lines","line","words","word","chars","bytes","dates","date",
  "since","until","first","last","next","prev","previous","current","latest","oldest","newest",
  "start","stop","restart","reload","enable","disable","status","check","verify","verified",
  "property","properties","listing","listings","house","houses","beach","shore","destination",
  "destinations","email","emails","inbox","mailbox","message","messages","subject","reply",
  // 1.0 quieter briefs. Measured on one working day (2026-12-12): of 17 briefs, 13 were set
  // off by a weekday in a commit message, a bot name in a user agent, or the name of a tool
  // the session was simply using. None of the 13 had anything to do with the work.
  "monday","tuesday","wednesday","thursday","friday","saturday","sunday","january","february",
  "march","april","june","july","august","september","october","november","december",
  "spring","summer","autumn","winter","today","tomorrow","yesterday","tonight","weekend",
  "chatgpt","googlebot","bingbot","gptbot","searchbot","openai","anthropic","fable","opus",
  "sonnet","haiku","playwright","chromium","linuxbrew","homebrew","console","stackoverflow",
]);

/**
 * Phrases that keep a note out of every brief, one per line in
 * ~/.sould/subject-brief-exclude.txt (lines starting with # are comments).
 * For notes that are kept for the record and should never surface because a
 * tool call happened to share a word with them. Read at most once a minute.
 */
let excludeCache: { at: number; phrases: string[] } | null = null;
export function excludedPhrases(now: number = Date.now()): string[] {
  if (excludeCache && now - excludeCache.at < 60_000) return excludeCache.phrases;
  let phrases: string[] = [];
  try {
    const file = process.env.SOULD_SUBJECT_BRIEF_EXCLUDE_FILE ?? join(homedir(), ".sould", "subject-brief-exclude.txt");
    phrases = readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith("#"));
  } catch { /* no file: nothing excluded */ }
  excludeCache = { at: now, phrases };
  return phrases;
}

interface DfEntry { n: number; at: number }
const dfCache = new Map<string, DfEntry>();
let memoryTotal: { n: number; at: number } | null = null;

/** @internal test hook */
export function _resetSubjectBriefCaches(): void {
  dfCache.clear();
  memoryTotal = null;
  excludeCache = null;
}

function enabled(): boolean {
  const v = (process.env.SOULD_SUBJECT_BRIEF ?? "").toLowerCase();
  return v !== "0" && v !== "false" && v !== "off";
}

/**
 * The text of a tool call that says what the work is about. File bodies are
 * left out on purpose: an Edit that pastes a page of prose would name every
 * noun in it.
 */
export function toolInputSubjectText(toolName: string, toolInput: Record<string, unknown> | undefined): string {
  if (!toolInput) return "";
  const pick = (...keys: string[]) => keys.map((k) => (typeof toolInput[k] === "string" ? (toolInput[k] as string) : "")).filter(Boolean).join(" ");
  let text: string;
  if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit" || toolName === "Read" || toolName === "NotebookEdit") {
    text = pick("file_path", "notebook_path");
  } else if (toolName === "Bash") {
    // A heredoc is a file body in a command's clothing: cut it at the marker.
    const cmd = typeof toolInput.command === "string" ? toolInput.command.replace(/<<-?\s*['"]?\w+['"]?[\s\S]*$/, "") : "";
    text = [commandSubjectText(cmd), namesInProse(pick("description"))].join(" ");
  } else if (toolName === "Grep" || toolName === "Glob") {
    text = pick("pattern", "path", "glob");
  } else {
    text = Object.entries(toolInput)
      .filter(([k, v]) => typeof v === "string" && !/content|body|html|text|code|script|old_string|new_string|prompt|message/i.test(k))
      .map(([, v]) => v as string).join(" ");
  }
  return text.slice(0, INPUT_SCAN_CHARS);
}

const QUOTED = `(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*')`;
const COMMIT_MESSAGE = new RegExp(`(\\s)(?:-m|--message)\\s*${QUOTED}`, "g");
const INLINE_CODE = new RegExp(`\\b(?:python[0-9.]*|node|bash|sh|perl|ruby|php)\\b(?:\\s+-[A-Za-z]+)*?\\s+-(?:c|e|r)\\s*${QUOTED}`, "g");
const USER_AGENT_FLAG = new RegExp(`(\\s)(?:-A|--user-agent)\\s*${QUOTED}`, "g");
const USER_AGENT_HEADER = /(\s)(?:-H|--header)\s*(?:"user-agent:[^"]*"|'user-agent:[^']*')/gi;
const IDENTITY_FILE = /(\s)-i\s+\S*(?:\.pem|\.key|\/\.ssh\/\S*)(?=\s|$)/g;
const TRAILER_LINE = /^.*co-authored-by:.*$/gim;

/**
 * 1.0 quieter briefs. The parts of a shell command that say what the work is about are its
 * programs, hosts, paths and addresses. The rest is prose or code that only looks like it:
 *   - a commit message (-m "...") and its trailer lines are a note to a reader,
 *   - inline code (python -c, node -e, bash -c, sh -c) is a file body in a command's clothing,
 *   - a user agent (-A, --user-agent, a User-Agent header) names a browser or a bot,
 *   - an identity file (ssh -i key.pem) is named after whatever the key was first made for.
 * Each of these set off a brief on a live day that had nothing to do with the work.
 */
export function commandSubjectText(cmd: string): string {
  return (cmd ?? "")
    .replace(COMMIT_MESSAGE, "$1")
    .replace(INLINE_CODE, " ")
    .replace(USER_AGENT_FLAG, "$1")
    .replace(USER_AGENT_HEADER, "$1")
    .replace(IDENTITY_FILE, "$1")
    .replace(TRAILER_LINE, " ");
}

/**
 * The description of a command is the assistant's own sentence about it: ordinary words. The
 * only part that can name a subject is a name, and a sentence writes a name with a capital
 * after its first word ("Patch the Acmestay merge"). Everything else is dropped, so "read the
 * central commit function" no longer asks the graph about "central".
 */
export function namesInProse(prose: string): string {
  const out: string[] = [];
  for (const sentence of (prose ?? "").split(/(?<=[.!?:;])\s+|\n+/)) {
    const words = sentence.trim().split(/\s+/);
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!.replace(/^[("'[]+|[)"'\],.!?:;]+$/g, "");
      if (/^[A-Z][A-Za-z]+$/.test(w)) out.push(w);
    }
  }
  return out.join(" ");
}

/** Words of `text` that could be a subject: letters only, 5 to 24 long, not chatter, not tooling. */
export function extractSubjectCandidates(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of (text ?? "").split(/[^A-Za-z]+/)) {
    if (raw.length < 5 || raw.length > 24) continue;
    const w = raw.toLowerCase();
    if (seen.has(w) || TOOLING_WORDS.has(w) || isNoiseWord(w, RATIONALE_STOPWORDS)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

async function withBudget<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const LIVE = "(status = 'active' OR status IS NONE)";

async function memoryCount(store: SubjectBriefStore, now: number): Promise<number> {
  if (memoryTotal && now - memoryTotal.at < DF_TTL_MS) return memoryTotal.n;
  const rows = await store.queryFirst<{ n: number }>(`SELECT count() AS n FROM memory WHERE ${LIVE} GROUP ALL`);
  memoryTotal = { n: Number(rows[0]?.n ?? 0), at: now };
  return memoryTotal.n;
}

async function documentFrequency(store: SubjectBriefStore, term: string, now: number): Promise<number> {
  const hit = dfCache.get(term);
  if (hit && now - hit.at < DF_TTL_MS) return hit.n;
  const rows = await store.queryFirst<{ n: number }>(
    `SELECT count() AS n FROM memory WHERE text @1@ $t AND ${LIVE} GROUP ALL`, { t: term });
  const n = Number(rows[0]?.n ?? 0);
  if (dfCache.size >= DF_CACHE_MAX) dfCache.clear();
  dfCache.set(term, { n, at: now });
  return n;
}

export function subjectDfCeiling(total: number): number {
  return Math.max(SUBJECT_MAX_DF_FLOOR, Math.round(total * SUBJECT_MAX_DF_SHARE));
}

interface NoteRow { id: unknown; text: string; created_at: unknown }

function day(v: unknown): string {
  const s = v instanceof Date ? v.toISOString() : String(v ?? "");
  const m = s.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : "undated";
}

function clip(text: string, max: number): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return (stop > max * 0.6 ? cut.slice(0, stop + 1) : cut.replace(/\s+\S*$/, "")) + " [cut]";
}

/**
 * Called from PreToolUse. Returns the brief text when this tool call names a
 * subject not yet briefed in this session, else null. Never throws.
 */
export async function buildSubjectBrief(
  store: SubjectBriefStore,
  session: SessionState,
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  now: number = Date.now(),
): Promise<string | null> {
  try {
    return await brief(store, session, toolName, toolInput, now);
  } catch (e) {
    // A hook must not fail a tool call over a brief.
    swallow.warn("subject-brief", e);
    return null;
  }
}

async function brief(
  store: SubjectBriefStore,
  session: SessionState,
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  now: number,
): Promise<string | null> {
  if (!enabled() || !store.isAvailable()) return null;
  // The memory tools answer for themselves; briefing on a recall query would echo it.
  if (toolName.includes("sould")) return null;
  if (session._subjectBriefCount >= MAX_BRIEFS_PER_SESSION) return null;

  const named = extractSubjectCandidates(toolInputSubjectText(toolName, toolInput));
  const fresh = named
    .filter((w) => !session._subjectTermsRejected.has(w) && !session._subjectsBriefed.has(w))
    .slice(0, MAX_NEW_TERMS_PER_CALL);
  if (fresh.length === 0) return null;

  // The lookup reports what it found; the session is only marked once the
  // brief is really going back to the model. A lookup that loses the race
  // keeps running, warms the frequency cache, and marks nothing, so the next
  // call that names the subject gets the brief.
  let found: Found | null = null;
  try {
    found = await withBudget(lookUp(store, session, fresh, named, now), LOOKUP_BUDGET_MS, null);
  } catch (e) {
    swallow.warn("subject-brief:lookup", e);
    return null;
  }
  if (!found) return null;
  for (const w of found.terms) session._subjectsBriefed.set(w, session.userTurnCount);
  if (!found.text) return null;
  session._subjectBriefCount += 1;
  return found.text;
}

interface Found { terms: string[]; text: string | null }

/**
 * True when the notes write the word as a name: with a leading capital in
 * mid-sentence more often than in plain lower case. Occurrences inside a path, domain, file
 * name or identifier (whimstay.com, ingest_whimstay.py) say nothing either
 * way and are not counted.
 */
export function writtenAsName(word: string, rows: Array<{ text: string }>): boolean {
  const re = new RegExp(`(^|[^A-Za-z])(${word})(?![a-z])(.?)`, "gi");
  let capital = 0;
  let lower = 0;
  for (const r of rows) {
    const text = String(r.text ?? "");
    for (const m of text.matchAll(re)) {
      if (/[._/\\@=-]/.test(m[1]) || /[._/\\(=-]/.test(m[3]) && m[3] !== "." ) continue;
      if (m[3] === "." && /[a-z]/i.test(text[(m.index ?? 0) + m[0].length] ?? "")) continue;
      const first = m[2][0];
      if (first !== first.toUpperCase()) { lower += 1; continue; }
      // A capital at the start of a sentence proves nothing ("According to
      // ..." briefed "according" on a live call). Only one in mid-sentence counts.
      const lead = text.slice(0, (m.index ?? 0) + m[1].length).replace(/["'(\s]+$/, "");
      if (lead === "" || /[.!?:\]]$/.test(lead)) continue;
      capital += 1;
    }
  }
  return capital >= 1 && capital > lower;
}

async function lookUp(store: SubjectBriefStore, session: SessionState, fresh: string[], named: string[], now: number): Promise<Found | null> {
  const total = await memoryCount(store, now);
  const ceiling = subjectDfCeiling(total);
  const dfs = await Promise.all(fresh.map(async (w) => ({ w, n: await documentFrequency(store, w, now) })));
  const subjects: Array<{ w: string; n: number }> = [];
  for (const { w, n } of dfs) {
    if (n >= SUBJECT_MIN_DF && n <= ceiling) subjects.push({ w, n });
    else session._subjectTermsRejected.add(w);
  }
  if (subjects.length === 0) return null;
  // Rarest first: the rarest word is the most likely to be a name.
  subjects.sort((a, b) => a.n - b.n);

  // Notes this session wrote are already in the model's window.
  const before = new Date(session.createdAtMs);
  const seenNotes = new Set<string>();
  const sections: string[] = [];
  const terms: string[] = [];
  for (const { w, n } of subjects.slice(0, MAX_TERMS_CHECKED)) {
    if (sections.length >= MAX_TERMS_PER_BRIEF) break;
    const where = `text @1@ $t AND ${LIVE} AND created_at < $before`;
    const [pool, corrections] = await Promise.all([
      store.queryFirst<NoteRow>(
        `SELECT id, text, created_at FROM memory WHERE ${where} ORDER BY created_at DESC LIMIT ${NOTE_POOL}`,
        { t: w, before }),
      // The newest correction about the subject rides along even when newer
      // notes have pushed it out of the top few: it is the note that was
      // written because this subject already went wrong once.
      store.queryFirst<NoteRow>(
        `SELECT id, text, created_at FROM memory WHERE ${where} AND string::starts_with(text, '[CORRECTION]') ` +
        `ORDER BY created_at DESC LIMIT 1`, { t: w, before }),
    ]);
    // Frequency alone lets ordinary words through ("handlers" 83 notes,
    // "marketplace" 34, both briefed on the first live call, both noise).
    // A subject is a name, and the notes show it: they write it with a
    // capital in the middle of a sentence.
    if (!writtenAsName(w, pool)) { session._subjectTermsRejected.add(w); continue; }
    const excluded = excludedPhrases();
    const allowed = (r: NoteRow) => !excluded.some((x) => String(r.text ?? "").toLowerCase().includes(x));
    // A town or a first name has notes about several unrelated things. Show
    // the ones that are about this work: those that also mention the other
    // words of the call come first, newest first within a tie. (A check of a
    // painters page in one town was briefed with family notes that happen to
    // name the town.)
    const others = named.filter((x) => x !== w);
    const rows = pool.filter(allowed)
      .map((r, i) => ({ r, i, hits: others.filter((x) => String(r.text ?? "").toLowerCase().includes(x)).length }))
      .sort((a, b) => b.hits - a.hits || a.i - b.i)
      .slice(0, NOTES_PER_TERM)
      .map((x) => x.r);
    if (rows.length === 0) { session._subjectTermsRejected.add(w); continue; }
    terms.push(w);
    const lines = [...rows, ...corrections.filter(allowed)]
      .filter((r) => { const k = String(r.id); if (seenNotes.has(k)) return false; seenNotes.add(k); return true; })
      .map((r) => `- ${day(r.created_at)} ${clip(r.text, NOTE_CHARS)}`);
    if (lines.length > 0) sections.push(`"${w}" (${n} notes in memory), newest first:\n${lines.join("\n")}`);
  }
  if (sections.length === 0) return { terms, text: null };
  return { terms, text: [
    "[Sould] Subject brief. The work in this tool call names a subject the memory graph already holds notes on.",
    ...sections,
    "Earlier sessions saved these. Read them before diagnosing, deciding or drafting anything about this subject, " +
      "and call recall with the subject's name for the rest. Each note is a claim about the past: " +
      "check it against the live system before acting on it.",
  ].join("\n") };
}

/**
 * A prompt with no retrieval signal re-arms subjects briefed two or more user
 * turns ago, so the next tool call that names one is briefed again. Called
 * from UserPromptSubmit before the turn counter moves. The two-turn gap keeps
 * a run of "yes" and "ok" from repeating a brief the model has just read.
 */
export function rearmSubjectBriefs(session: SessionState): number {
  let n = 0;
  for (const [w, turn] of session._subjectsBriefed) {
    if (session.userTurnCount - turn >= REARM_AFTER_TURNS) { session._subjectsBriefed.delete(w); n += 1; }
  }
  return n;
}

/** Compaction dropped every brief from the window: start over. */
export function resetSubjectBriefs(session: SessionState): void {
  session._subjectsBriefed.clear();
  session._subjectBriefCount = 0;
}
