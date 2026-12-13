/**
 * The Command Center page (Sould 1.0): what is happening, what needs the owner, what he can
 * safely ignore.
 *
 * The gateway serves this page on the owner's own computer only. The page holds no data: it
 * asks /center/data every few seconds and draws what comes back. Without the owner's session
 * that answer is counts and the machine's health. With it (his passphrase, fifteen minutes),
 * the details and the controls. Every string from a record is put on the page as text, never
 * as markup.
 *
 * The pulse line in the header is the refresh itself: it beats when a reading arrives and
 * goes flat and red when one does not, so a stale page cannot look alive.
 */
export declare const CENTER_REFRESH_MS = 10000;
export declare function centerPage(): string;
