// All file I/O for checks runs in a worker thread with a per-request deadline. The plugin's main event
// loop serves Paseo hooks; a FUSE file whose read never returns, a FIFO swapped in, or a slow disk can only stall the
// worker, which is abandoned and replaced. After 3 stuck workers file checks are disabled until the plugin restarts.
//
// PROBE_SRC is plain CommonJS so the very same text runs in the worker (eval) and in unit tests (new Function).
import { Worker } from "node:worker_threads";

export const PROBE_SRC = String.raw`
const fs = require("fs");
const path = require("path");
// statfs magic numbers of local filesystems we read from: ext4, btrfs, xfs, tmpfs, zfs, f2fs, bcachefs.
const OK_FS = new Set([0xEF53, 0x9123683E, 0x58465342, 0x01021994, 0x2FC12FC1, 0xF2F52010, 0xCA451A4E]);
const MAX_READ = 1048576;
function inside(p, r) { return p === r || p.startsWith(r.endsWith("/") ? r : r + "/"); }
function rootFor(p, roots) {
  for (const r of roots) {
    let real; try { real = fs.realpathSync(r); } catch (e) { continue; }
    if (inside(p, path.resolve(r)) || inside(p, real)) return real;
  }
  return null;
}
function probe(req) {
  const p = path.resolve(String(req.path));
  const root = rootFor(p, req.roots || []);
  if (!root) return { ok: false, reason: "outside" };
  let rootSt; try { rootSt = fs.statSync(root); } catch (e) { return { ok: false, reason: "missing_root" }; }
  let sf; try { sf = fs.statfsSync(root); } catch (e) { return { ok: false, reason: "error", detail: "statfs" }; }
  if (!OK_FS.has(Number(sf.type))) return { ok: false, reason: "foreign_fs", detail: Number(sf.type).toString(16) };
  let parent; try { parent = fs.realpathSync(path.dirname(p)); } catch (e) { return { ok: false, reason: "missing" }; }
  if (!inside(parent, root)) return { ok: false, reason: "outside" };
  const full = path.join(parent, path.basename(p));
  let st; try { st = fs.lstatSync(full); } catch (e) { return { ok: false, reason: "missing" }; }
  if (!st.isFile()) return { ok: false, reason: "not_regular" };     // symlink, FIFO, device, socket, directory
  if (st.dev !== rootSt.dev) return { ok: false, reason: "foreign_fs", detail: "dev" }; // another mount (FUSE) below the root
  const out = { ok: true, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  if (!req.len && !req.tail) return out;
  let fd;
  try { fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW); }
  catch (e) { return { ok: false, reason: "error", detail: String(e && e.code || e) }; }
  try {
    const f = fs.fstatSync(fd);
    if (!f.isFile() || f.ino !== st.ino || f.dev !== st.dev) return { ok: false, reason: "not_regular", detail: "swapped" };
    let start, len;
    if (req.tail) { len = Math.min(req.tail, MAX_READ, f.size); start = f.size - len; }
    else {
      start = Number(req.start) || 0;
      if (start > f.size || (req.ino !== undefined && req.ino !== f.ino)) { start = 0; out.reset = true; }
      len = Math.max(0, Math.min(req.len, MAX_READ, f.size - start));
    }
    const buf = Buffer.alloc(len);
    const n = len ? fs.readSync(fd, buf, 0, len, start) : 0;
    if (req.cut) {
      // Whole lines only, with the byte offset of the cut (never derived from decoded text); a full chunk with no
      // newline is one giant line and is skipped so the reader never gets stuck.
      const k = n ? buf.lastIndexOf(10, n - 1) : -1;
      if (k >= 0) { out.text = buf.subarray(0, k + 1).toString("utf8"); out.cut = k + 1; }
      else { out.text = ""; out.cut = n > 0 && n >= Math.min(Number(req.len) || 0, MAX_READ) ? n : 0; }
    } else out.text = buf.subarray(0, n).toString("utf8");
    out.start = start; out.read = n; out.size = f.size; out.ino = f.ino;
    return out;
  } finally { fs.closeSync(fd); }
}
function findRecord(req) {
  // $PASEO_HOME/agents/<project>/<id>.json or $PASEO_HOME/agents/<id>.json
  const base = String(req.base); const name = String(req.id) + ".json";
  if (!/^[A-Za-z0-9_-]{1,64}\.json$/.test(name)) return { ok: false, reason: "bad_id" };
  const tryOne = (d) => { const r = probe({ path: path.join(d, name), roots: [base], len: 262144 }); return r.ok ? r : null; };
  let hit = tryOne(base);
  if (hit) return hit;
  let subs = []; try { subs = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).slice(0, 500); } catch (e) { return { ok: false, reason: "missing" }; }
  for (const s of subs) { hit = tryOne(path.join(base, s.name)); if (hit) return hit; }
  return { ok: false, reason: "missing" };
}
function handle(req) { return req.op === "find" ? findRecord(req) : probe(req); }
`;

export const WORKER_SRC = PROBE_SRC + String.raw`
const { parentPort } = require("worker_threads");
parentPort.on("message", (m) => {
  let r;
  try { r = handle(m.req); } catch (e) { r = { ok: false, reason: "error", detail: String(e && e.message || e).slice(0, 120) }; }
  parentPort.postMessage({ id: m.id, r });
});
`;

export type ProbeReq = { op?: "probe"; path: string; roots: string[]; len?: number; start?: number; ino?: number; tail?: number; cut?: boolean } | { op: "find"; base: string; id: string };
export type ProbeRes =
  | { ok: true; size: number; mtimeMs: number; ino: number; text?: string; start?: number; read?: number; reset?: boolean; cut?: number }
  | { ok: false; reason: string; detail?: string };

export interface Reader { probe(req: ProbeReq): Promise<ProbeRes>; close(): void; stuck: number; disabled: boolean }

export class WorkerReader implements Reader {
  private w: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, (r: ProbeRes) => void>();
  private quarantine = new Set<string>();
  stuck = 0;
  disabled = false;
  private disabledAt = 0;
  /** src: tests only (a probe that blocks); the plugin always uses the built-in worker source. */
  private timeoutMs: number;
  private onStuck: (path: string, n: number) => void;
  private src: string;
  constructor(timeoutMs = 3000, onStuck: (path: string, n: number) => void = () => undefined, src = WORKER_SRC) {
    this.timeoutMs = timeoutMs; this.onStuck = onStuck; this.src = src;
  }

  private ready: Promise<boolean> | null = null;
  private worker(): Worker {
    if (this.w) return this.w;
    const w = new Worker(this.src, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 } });
    w.unref();
    // The deadline starts once the worker runs: a slow cold start on a busy box is not a stuck read.
    this.ready = new Promise((res) => { const t = setTimeout(() => res(false), 30_000); t.unref?.(); w.once("online", () => { clearTimeout(t); res(true); }); w.once("error", () => res(false)); });
    w.on("message", (m: { id: number; r: ProbeRes }) => { const f = this.pending.get(m.id); if (f) { this.pending.delete(m.id); f(m.r); } });
    w.on("error", () => this.drop(w));
    w.on("exit", () => this.drop(w));
    this.w = w;
    return w;
  }
  private drop(w: Worker) {
    if (this.w !== w) return;
    this.w = null;
    for (const f of this.pending.values()) f({ ok: false, reason: "error", detail: "worker exited" });
    this.pending.clear();
  }

  probe(req: ProbeReq): Promise<ProbeRes> {
    const key = req.op === "find" ? `find:${req.base}` : req.path;
    // Disabled or quarantined only for an hour; then file checks try again.
    if (this.disabled && Date.now() - this.disabledAt > 3_600_000) { this.disabled = false; this.stuck = 0; this.quarantine.clear(); }
    if (this.disabled) return Promise.resolve({ ok: false, reason: "disabled" });
    if (this.quarantine.has(key)) return Promise.resolve({ ok: false, reason: "quarantined" });
    const w = this.worker();
    const ready = this.ready ?? Promise.resolve(true);
    return ready.then((ok) => ok ? this.send(w, key, req) : { ok: false as const, reason: "error", detail: "worker did not start" });
  }

  private send(w: Worker, key: string, req: ProbeReq): Promise<ProbeRes> {
    return new Promise((resolve) => {
      const id = ++this.seq;
      const t = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        // The worker is stuck (FUSE, FIFO, dead disk). Abandon it; a new one serves the next request.
        this.quarantine.add(key);
        this.stuck++;
        if (this.w === w) { this.w = null; for (const f of this.pending.values()) f({ ok: false, reason: "timeout" }); this.pending.clear(); }
        void w.terminate().catch(() => undefined);
        if (this.stuck >= 3) { this.disabled = true; this.disabledAt = Date.now(); }
        this.onStuck(key, this.stuck);
        resolve({ ok: false, reason: "timeout" });
      }, this.timeoutMs);
      t.unref?.();
      this.pending.set(id, (r) => { clearTimeout(t); resolve(r); });
      w.postMessage({ id, req });
    });
  }
  close() { const w = this.w; this.w = null; if (w) void w.terminate().catch(() => undefined); }
}
