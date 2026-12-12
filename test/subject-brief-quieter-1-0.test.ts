/**
 * Sould 1.0 quieter briefs. On 2026-12-12 a single working day produced 17 subject briefs and
 * 13 of them came from text that was never about the work: a weekday in a commit message, a
 * bot name in a user agent, a key file's name, inline code, or an ordinary word in the
 * assistant's own description of the command. These are those cases, word for word in shape.
 */

import { describe, it, expect } from "vitest";
import { commandSubjectText, namesInProse, toolInputSubjectText, extractSubjectCandidates } from "../src/engine/subject-brief.js";

const subjects = (command: string, description = "") =>
  extractSubjectCandidates(toolInputSubjectText("Bash", { command, description }));

describe("a shell command's subject is its programs, hosts, paths and addresses", () => {
  it("a key file's name is not a subject (the ssh key is named after an old project)", () => {
    const s = subjects("ssh -i ~/.ssh/kalshi-bots-key.pem -o StrictHostKeyChecking=no ubuntu@54.81.223.206 'bash -s' < st.sh");
    expect(s).not.toContain("kalshi");
  });

  it("a commit message and its trailer are a note to a reader", () => {
    const s = subjects('cd /repo/acmestay && git commit -q -m "Astra found 288 Friday buttons on the Tonight pages\n\nCo-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>" && git push');
    expect(s).toContain("acmestay");
    for (const w of ["friday", "astra", "buttons", "fable", "anthropic", "noreply"]) expect(s).not.toContain(w);
  });

  it("inline code is a file body in a command's clothing", () => {
    expect(subjects(`cd /repo/acmestay && node -e 'console.log(require("playwright").chromium)'`)).toEqual(["acmestay"]);
    expect(subjects(`python3 -c "import playwright; print('linuxbrew has it')"`)).toEqual([]);
    expect(subjects(`/usr/bin/python3.12 -I -c 'from wilburn import harrison'`)).toEqual([]);
  });

  it("a user agent names a bot, not the work", () => {
    const s = subjects('curl -s -A "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" https://acmestay.example/sitemap.xml');
    expect(s).toContain("acmestay");
    expect(s).not.toContain("googlebot");
    expect(subjects(`curl -H 'User-Agent: ChatGPT-User/1.0' https://acmestay.example/`)).not.toContain("chatgpt");
  });

  it("a real subject in a path, host or program still comes through", () => {
    expect(subjects("ls data/cj/unz/Acmestay-Property_Feed-travel.txt")).toContain("acmestay");
    expect(subjects("codex mcp list")).toContain("codex");
    expect(subjects("curl -s https://jobs.wordpress.net/feed/")).toContain("wordpress");
  });

  it("leaves a command with none of these alone", () => {
    const cmd = "cd /home/u/acmestay && ls -la data && grep -c wilburn data/hosts.json";
    expect(commandSubjectText(cmd)).toBe(cmd);
  });

  it("an -i flag that is not a key file is kept (grep -i, sed -i)", () => {
    expect(commandSubjectText("grep -i acmestay notes.txt")).toBe("grep -i acmestay notes.txt");
  });
});

describe("a description is the assistant's own sentence: only its names can be subjects", () => {
  it("keeps a name written with a capital after the first word", () => {
    expect(namesInProse("Patch the Acmestay merge")).toBe("Acmestay");
    expect(namesInProse("Check the wrong-state Cambridge case, then Wilburn.")).toBe("Cambridge Wilburn");
  });
  it("drops ordinary words, including the capital that only starts a sentence", () => {
    expect(namesInProse("Read the record_finding tool and the central commit function")).toBe("");
    expect(namesInProse("According to the log. Summer is over")).toBe("");
  });
  it("ordinary description words no longer reach the graph", () => {
    expect(subjects("ls", "Read the central commit function and the console output")).toEqual([]);
  });
  it("weekdays, months, seasons and everyday tool names are not subjects anywhere", () => {
    expect(subjects("ls friday summer december chatgpt googlebot playwright linuxbrew anthropic", "Push the Friday Christmas build")).toEqual(["christmas"]);
  });
});
