/**
 * The daemon already authorizes a normal read. Only shorten the text returned to an
 * unattended client, which cannot open a result spilled to disk. A cursor is a text
 * position inside that same read, never an item id or a substitute for wake.check.
 */
export const WAKE_BYTES = 12 * 1024;
const size = (s) => Buffer.byteLength(JSON.stringify(s));
const low = (s, n) => /[\uDC00-\uDFFF]/.test(s.charAt(n));
export function wakePage(raw, revision, request, cursor) {
    let end = raw.length;
    if (cursor !== undefined) {
        const m = typeof cursor === "string" && /^(\d{1,16}):(\d{1,16})$/.exec(cursor);
        if (!m || Number(m[1]) !== revision || Number(m[2]) <= 0 ||
            Number(m[2]) >= raw.length || low(raw, Number(m[2]))) {
            throw new Error("Invalid or stale page. Read again without cursor to get the latest writing.");
        }
        end = Number(m[2]);
    }
    else if (raw.length <= WAKE_BYTES && size(raw) <= WAKE_BYTES) {
        return { text: raw, next: undefined, fragment: raw };
    }
    // Include an explicitly labelled preview of the opening, and preserve the whole
    // transcript in nonoverlapping slices. No parsing of user-written reply headers.
    const previewEnd = low(raw, 460) ? 459 : 460;
    const preview = raw.slice(0, previewEnd);
    const label = "Partial desk read. Wake request #" + request + ", latest reply #" + revision +
        ". Opening preview only:\n" + preview + "…\n\n";
    const budget = WAKE_BYTES - size(label) - 256;
    let length = Math.min(end, budget);
    while (size(raw.slice(end - length, end)) > budget)
        length = Math.floor(length * 0.85);
    let start = end - length;
    if (low(raw, start))
        start++;
    // Prefer a complete line at the join when that costs less than a quarter page.
    const line = raw.indexOf("\n", start);
    if (start && line >= start && line - start < length / 4)
        start = line + 1;
    const next = start ? revision + ":" + start : undefined;
    const direction = next ? "Older text: read with cursor " + next : "Start of thread reached.";
    const fragment = raw.slice(start, end);
    const text = label + direction + (cursor === undefined ? " [newest slice]" : " [older slice]") +
        "\nText range [" + start + ", " + end + ") of " + raw.length + ". May begin inside a reply.\n" + fragment;
    return { text, next, fragment };
}
