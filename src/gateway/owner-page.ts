/**
 * The owner page (Sould 1.0): where Charles sets his passphrase and answers approval requests.
 *
 * The gateway only draws the page and carries his answers. The passphrase is checked in the
 * daemon, next to the records (src/engine/owner.ts). Nothing is listed before the passphrase is
 * right, because this page may one day sit behind a public address.
 */

import { randomBytes } from "node:crypto";
import { escapeHtml } from "./auth.js";

export type OwnerCall = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
export const OWNER_SESSION_MS = 15 * 60_000;

interface Shown { id: string; kind: string; shown: string; note?: string; requested_by: string; status: string }

/** Open owner sessions: a random handle in the page, the passphrase kept in memory only, for fifteen minutes. */
export class OwnerSessions {
  private open = new Map<string, { pass: string; at: number }>();
  constructor(private now: () => number = Date.now) {}
  start(pass: string): string {
    const t = this.now();
    for (const [k, v] of this.open) if (t - v.at > OWNER_SESSION_MS) this.open.delete(k);
    const id = randomBytes(24).toString("base64url");
    this.open.set(id, { pass, at: t });
    return id;
  }
  pass(id: string): string {
    const s = this.open.get(id);
    if (!s || this.now() - s.at > OWNER_SESSION_MS) { this.open.delete(id); return ""; }
    return s.pass;
  }
  end(id: string): void { this.open.delete(id); }
}

const HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Sould: owner</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:6vh auto;padding:0 1.2rem;color:#16181d}
h1{font-size:1.45rem;margin-bottom:.2rem}h2{font-size:1.1rem;margin:2rem 0 .4rem}label{display:block;margin:1rem 0 .3rem;font-weight:600}
input{font:inherit;padding:.55rem .7rem;width:100%;box-sizing:border-box;border:1px solid #8a8f99;border-radius:6px}
button{font:inherit;font-weight:600;padding:.55rem 1.1rem;border:0;border-radius:6px;background:#16181d;color:#fff;cursor:pointer}
button.no{background:#fff;color:#16181d;border:1px solid #8a8f99}
.err{color:#b00020;font-weight:600}.ok{color:#0b6b2e;font-weight:600}.note{color:#4a4f59;font-size:.92rem}
.req{border:1px solid #c9ccd3;border-radius:8px;padding:1rem 1.1rem;margin:1rem 0}
.req pre{white-space:pre-wrap;word-break:break-word;font:inherit;background:#f4f5f7;padding:.7rem .8rem;border-radius:6px;margin:.5rem 0}
.req form{display:inline-block;margin:.4rem .5rem 0 0}.who{font-size:.92rem;color:#4a4f59}
table{border-collapse:collapse;width:100%;font-size:.92rem}td{padding:.25rem .5rem .25rem 0;vertical-align:top;border-top:1px solid #e3e5ea}</style></head><body>`;

const msg = (m: string, good = false) => (m ? `<p class="${good ? "ok" : "err"}">${escapeHtml(m)}</p>` : "");

export function setupPage(codeFile: string, message = ""): string {
  return `${HEAD}<h1>Set your owner passphrase</h1>
<p>From now on, nothing is recorded as approved by you unless you approve it here with this passphrase. Agents can ask. They cannot answer for you.</p>
<p class="note">Pick something only you know, at least 10 characters. It is not written down anywhere: only a scrambled check value is kept, so nobody (and no agent) can read it back. If you forget it, it has to be reset by hand on this computer.</p>
${msg(message)}
<form method="post" action="/owner/setup">
<label for="code">Set-up code</label>
<input id="code" name="code" type="password" autocomplete="off" required autofocus>
<p class="note">This proves you are at your own computer. It is the one line in the file ${escapeHtml(codeFile)}</p>
<label for="next">New passphrase</label>
<input id="next" name="next" type="password" autocomplete="new-password" minlength="10" required>
<label for="again">The same passphrase again</label>
<input id="again" name="again" type="password" autocomplete="new-password" minlength="10" required>
<p><button type="submit">Set passphrase</button></p>
</form></body></html>`;
}

export function lockPage(message = "", good = false): string {
  return `${HEAD}<h1>Sould: owner</h1>
<p>Type your passphrase to see what is waiting for your decision.</p>
${msg(message, good)}
<form method="post" action="/owner/open">
<label for="p">Owner passphrase</label>
<input id="p" name="passphrase" type="password" autocomplete="current-password" required autofocus>
<p><button type="submit">Open</button></p>
</form></body></html>`;
}

export function deskPage(session: string, data: Record<string, unknown>, message = "", good = false): string {
  const pending = (data.pending as Shown[] | undefined) ?? [];
  const recent = (data.recent as Shown[] | undefined) ?? [];
  const s = escapeHtml(session);
  const one = (a: Shown) => `<div class="req">
<div class="who">${escapeHtml(a.requested_by)} asks you to approve this (${escapeHtml(a.kind.replace(/_/g, " "))}):</div>
<pre>${escapeHtml(a.shown)}</pre>
${a.note ? `<div class="who">In the agent's own words, why: ${escapeHtml(a.note)}</div>` : ""}
<form method="post" action="/owner/decide"><input type="hidden" name="s" value="${s}"><input type="hidden" name="id" value="${escapeHtml(a.id)}"><input type="hidden" name="decision" value="approve"><button type="submit">Approve</button></form>
<form method="post" action="/owner/decide"><input type="hidden" name="s" value="${s}"><input type="hidden" name="id" value="${escapeHtml(a.id)}"><input type="hidden" name="decision" value="deny"><button class="no" type="submit">Deny</button></form>
</div>`;
  return `${HEAD}<h1>Waiting for your decision</h1>
${msg(message, good)}
${pending.length ? pending.map(one).join("\n") : `<p>Nothing is waiting for you.</p>`}
<h2>Recently answered</h2>
${recent.length ? `<table>${recent.map((a) => `<tr><td>${escapeHtml(a.status)}</td><td>${escapeHtml(a.requested_by)}</td><td>${escapeHtml(a.shown.slice(0, 160))}</td></tr>`).join("")}</table>` : `<p class="note">Nothing yet.</p>`}
<p class="note">Passphrase set ${escapeHtml(String(data.set_at ?? "").slice(0, 10))}, check print ${escapeHtml(String(data.fingerprint ?? ""))}. If that print ever changes without you changing the passphrase, something replaced it.</p>
<form method="post" action="/owner/close"><input type="hidden" name="s" value="${s}"><button class="no" type="submit">Lock this page</button></form>
</body></html>`;
}
