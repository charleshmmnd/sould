const UNSAFE = /[^a-z0-9._:-]/g;
/** Lowercase, trimmed, limited to a conservative character set and length. */
export function cleanIdentityToken(raw, max = 64) {
    if (typeof raw !== "string")
        return "";
    return raw.trim().toLowerCase().replace(UNSAFE, "").slice(0, max);
}
export function resolveAgentIdentity(env = process.env) {
    const pinned = cleanIdentityToken(env.SOULD_AGENT);
    const agent = pinned
        || ((env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE || env.CLAUDE_PLUGIN_ROOT) ? "claude-code" : "unknown");
    const model = cleanIdentityToken(env.SOULD_MODEL) || cleanIdentityToken(env.ANTHROPIC_MODEL);
    return { agent, model };
}
