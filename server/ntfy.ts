// Owner push over ntfy. The topic URL is a capability, so it never lives in the repo or in settings: the owner
// writes it to <plugin-data>/sentinel/ntfy-url (mode 0600, owned by the daemon user). https only.
// What goes out is only the fixed-template push line (ids, names, counts, minutes): never permission titles,
// commands, file excerpts or agent titles.
// Same-uid agents can still rewrite this file: status shows a hash of the URL so a change is visible.
import { openSync, fstatSync, readSync, closeSync, constants } from "node:fs";
import type { Pusher } from "./engine.ts";
import { oneLine, hash } from "./text.ts";

/** Reads a small owner-only file without ever blocking the main thread on a FIFO or a symlink swap:
 *  open O_NONBLOCK|O_NOFOLLOW, then fstat the fd (regular file, 0600-style, our uid, small) and read from it. */
export function readSmallOwnerFile(path: string, max = 4096): { text: string | null; reason: string } {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch (e) { return { text: null, reason: (e as { code?: string }).code === "ENOENT" ? "not_configured" : "not a regular file or not readable; ignored" }; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { text: null, reason: "not a regular file; ignored" };
    if ((st.mode & 0o077) !== 0) return { text: null, reason: "readable by group/others; ignored (chmod 600)" };
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return { text: null, reason: "not owned by the daemon user; ignored" };
    if (st.size > max) return { text: null, reason: "too large" };
    const buf = Buffer.alloc(st.size);
    const n = st.size ? readSync(fd, buf, 0, st.size, 0) : 0;
    return { text: buf.subarray(0, n).toString("utf8"), reason: "ok" };
  } finally { closeSync(fd); }
}

export function readNtfyUrl(path: string, allowHttpLoopback = false): { url: string | null; reason: string } {
  const r = readSmallOwnerFile(path, 512);
  if (r.text === null) return { url: null, reason: r.reason === "not_configured" ? r.reason : `ntfy-url ${r.reason}` };
  const url = r.text.trim();
  const https = /^https:\/\/[A-Za-z0-9.-]+(:\d{2,5})?\/[A-Za-z0-9_-]{1,64}$/.test(url);
  const loop = allowHttpLoopback && /^http:\/\/127\.0\.0\.1:\d{2,5}\/[A-Za-z0-9_-]{1,64}$/.test(url);
  if (!https && !loop) return { url: null, reason: "ntfy-url must be https://host/topic" };
  return { url, reason: `ok (${hash(url)})` };
}

/** Priority 3 for the first notice, rising with escalation up to 5 (urgent). */
export const priority = (level: number) => String(Math.min(5, 2 + level));

export function ntfyPusher(path: string, fetchImpl: typeof fetch = fetch, allowHttpLoopback = false): Pusher {
  return async (n) => {
    const { url } = readNtfyUrl(path, allowHttpLoopback);
    if (!url) return false;
    const res = await fetchImpl(url, {
      method: "POST",
      body: oneLine(n.push, 200),
      headers: { Title: oneLine(n.title, 80).replace(/[^\x20-\x7E]/g, "?"), Priority: priority(n.level), Tags: "sentinel" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    return true;
  };
}
