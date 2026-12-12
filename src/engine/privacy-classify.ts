/**
 * Sorting existing memories into privacy classes (1.0 shared memory).
 *
 * A remote agent reads nothing that has no class, and almost everything saved before 1.0 has
 * none. This file proposes a class for each such memory by plain word rules, so the owner can
 * see the numbers and samples first and then say which classes to apply. Nothing here changes
 * a record on its own.
 *
 * The rules lean one way on purpose: a record that mentions anything private is given the
 * private class even when it is mostly about work, and a record that matches nothing is left
 * unclassified, which keeps it away from remote agents. A wrong "legal" costs a remote agent
 * one work note; a wrong "business" would hand it something private.
 */

import type { PrivacyClass } from "./access.js";

interface Rule { cls: PrivacyClass; why: string; re: RegExp }

/** Checked before every class rule. A memory that mentions credentials is never given a
 *  shareable class by rule, whatever else it is about: it stays unclassified. */
const HOLD_BACK = /\b(password|passwd|passphrase|api[ _-]?keys?|secret\w*|tokens?|credential\w*|creds|ssh key|private key|\.pem|\.env|login (is|details|info)|2fa|one[- ]time code)\b/i;

/** Most private first: the first rule that matches wins. */
const RULES: Rule[] = [
  { cls: "legal", why: "mentions a court, case or lawyer",
    re: /\b(custody|court|judge|lawyer|attorney|trial|hearing|reargument|subpoena|deposition|lawsuit|litigation|guardian ad litem|visitation|protective order|legal (bill|fee|matter)|transcript of|police|arrest\w*|probation|restraining)\b/i },
  { cls: "family", why: "mentions family",
    re: /\b(his son|my son|charles'?s? son|daycare|ex[- ]wife|ex[- ]girlfriend|co[- ]?parent\w*|parenting|his (mom|mother|dad|father|brother|sister|wife|girlfriend)|my (mom|mother|dad|father|brother|sister|wife|girlfriend|kid|child)|pediatric\w*|family matter|son|child support|divorc\w+|blevins)\b/i },
  { cls: "financial", why: "mentions personal money",
    re: /\b(debt|bank (account|balance)|checking account|credit card|credit score|loan|overdraft|mortgage|rent is|tax return|irs\b|cash pressure|living costs|can'?t afford|behind on|owes?\b|net worth|robinhood|brokerage|personal income|his bills|my bills)\b/i },
  { cls: "personal", why: "mentions health or private life",
    re: /\b(diagnos\w+|medication|prescri\w+|therapy session|therapist|anxiety|depress\w+|doctor'?s? (visit|appointment)|his health|my health|surgery|dating|religio\w+|church|politic\w+|voted|medical|hospital|date of birth|social security|ssn|passport|home address)\b/i },
  { cls: "business", why: "about the work: sites, clients, code or servers",
    re: /\b(picks\w*|sould|can web|canwebmanagement|client|deploy\w*|build\w*|commit\w*|repo\w*|server|vps|nginx|wordpress|elementor|seo|affiliate|ticket\w*|site|page|template|cron|publish\w*|chatgpt|codex|claude|api|database|css|html|python|script|domain|hosting|leadforge|invoice|proposal|campaign|chosen adventure|shatterchess|chessitis|sleepbythebeach)\b/i },
];

export function suggestClass(text: string): { cls: PrivacyClass | ""; why: string } {
  const t = String(text ?? "");
  if (HOLD_BACK.test(t)) return { cls: "", why: "mentions credentials: never shared by rule, left unclassified" };
  for (const r of RULES) if (r.re.test(t)) return { cls: r.cls, why: r.why };
  return { cls: "", why: "no rule matched: left unclassified, which keeps it from remote agents" };
}

export interface Proposal {
  scanned: number;
  counts: Record<string, number>;
  samples: Record<string, string[]>;
  ids: Record<string, string[]>;
}

/** Fold a batch of unclassified rows into a running proposal. */
export function addToProposal(p: Proposal, rows: Array<{ id: unknown; text?: unknown }>, samplesPer = 4): Proposal {
  for (const row of rows) {
    const text = String(row.text ?? "");
    const { cls } = suggestClass(text);
    const key = cls || "unclassified";
    p.scanned++;
    p.counts[key] = (p.counts[key] ?? 0) + 1;
    (p.ids[key] ??= []).push(String(row.id));
    const s = (p.samples[key] ??= []);
    if (s.length < samplesPer) s.push(text.replace(/\s+/g, " ").slice(0, 110));
  }
  return p;
}

export const emptyProposal = (): Proposal => ({ scanned: 0, counts: {}, samples: {}, ids: {} });
