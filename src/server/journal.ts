import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, lstat, mkdir, open, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Request, Response, Router } from "express";
import { once } from "node:events";

export const levels = ["OFF", "BASIC", "ERRORS", "FULL", "DEBUG"] as const;
export type Level = typeof levels[number];
export type Phase = "received" | "validated" | "queued" | "worker_start" | "thread_start" |
  "turn_start" | "waiting_for_first_token" | "generating" | "sending_response" | "completed" | "failed";
export interface RecordMeta {
  id: string;
  at: number;
  endpoint: "chat" | "responses" | "test";
  model: string | null;
  effort: string | null;
  durationMs: number;
  error: string | null;
  tokens: number;
  phase: Phase;
  ttft?: number;
  speed?: number;
  category?: string;
}

export interface LogRecord extends RecordMeta {
  timestamp: string;
  level: Level;
  httpStatus?: number;
  runtime?: string;
  warm?: boolean;
  pid?: number;
  workerExit?: { code: number | null; signal: string | null };
  stream?: boolean;
  client?: string;
  socketError?: string;
  disconnected?: boolean;
  headersSent?: boolean;
  bytesReceived?: number;
  maxTokens?: number;
  temperature?: number;
  outputTokens?: number;
  estimated?: boolean;
  timeline: { phase: Phase; ms: number }[];
  events?: { event: string; ms: number }[];
  request?: unknown;
  response?: unknown;
  redacted?: boolean;
}

const mask = "[REDACTED]";
const secretField = /authorization|cookie|secret|password|passphrase|api[-_]?key|access[-_]?token|refresh[-_]?token|session[-_]?key|id[-_]?token|^token$|private[-_]?key|credentials?|^headers$|^env(ironment)?$/i;
export function scrub(text: string, key?: string) {
  if (key) text = text.replaceAll(key, mask);
  return text.replace(/\b(?:Bearer|Basic)\s+[^\s"',}]+/gi, mask)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, mask)
    .replace(/\b(?:sk-[\w-]{10,}|AIza[\w-]{24,}|gh[pousr]_[\w-]{16,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, mask)
    .replace(/((?:api[-_]?key|password|secret|session[-_]?key|token|authorization)["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, "$1"+mask)
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1"+mask+"@");
}

// Copy JSON without applying arbitrary getters or logging headers / raw parser errors.
export function sanitize(value: unknown, key?: string, depth = 0): unknown {
  if (depth > 64) return mask;
  if (typeof value === "string") return scrub(value, key);
  if (Array.isArray(value)) return value.map(v => sanitize(v, key, depth + 1));
  if (value && typeof value === "object") {
    const clean = Object.create(null);
    for (const [k,v] of Object.entries(value)) {
      clean[scrub(k, key)] = secretField.test(k) ? mask : sanitize(v, key, depth + 1);
    }
    return clean;
  }
  return value;
}

const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const pattern = /^\d{4}-\d\d-\d\d(?:\.\d{4})?\.jsonl$/;
const limit = 100_000_000;
const day = 86_400_000;

// Read from the tail so opening the newest page does not load the entire archive.
// Join byte fragments before UTF-8 decoding (a code point can cross a block).
async function* reverseLines(path: string) {
  const file = await open(path, "r");
  try {
    let pos = (await file.stat()).size;
    const tail: Buffer[] = [];
    while (pos > 0) {
      const size = Math.min(64 * 1024, pos);
      pos -= size;
      const block = Buffer.alloc(size);
      await file.read(block, 0, size, pos);
      let end = size;
      while (end > 0) {
        const i = block.lastIndexOf(10, end - 1);
        tail.push(block.subarray(i+1, end));
        if (i < 0) break;
        yield Buffer.concat(tail.reverse()).toString();
        tail.length = 0;
        end = i;
      }
    }
    if (tail.length) yield Buffer.concat(tail.reverse()).toString();
  } finally { await file.close(); }
}

export function summary(r: RecordMeta): RecordMeta {
  const { id, at, endpoint, model, effort, durationMs, error, tokens, phase, ttft, speed, category } = r;
  return { id, at, endpoint, model, effort, durationMs, error, tokens, phase, ttft, speed, category };
}

export class Journal {
  private queue = Promise.resolve();
  private folder: string;
  private config: string;
  private pending = 0;
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private revision = 0;
  private failed = false;
  private dropped = 0;
  private active = new Map<string, LogRecord>();
  private samples: RecordMeta[] = [];
  level: Level;

  constructor(root: string, initial: Level = "FULL", private readonly capacity = limit, private now = Date.now) {
    this.folder = join(root, "logs");
    this.config = join(root, "logging.json");
    this.level = initial;
    try {
      const value = JSON.parse(readFileSync(this.config, "utf8")).level;
      if (!levels.includes(value)) throw new Error();
      this.level = value;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        this.level = "OFF";
        this.failed = true;
      }
    }
  }

  start() {
    const prune = () => this.schedule(() => this.files()).catch(() => {});
    void prune();
    this.timer = setInterval(prune, 3600_000).unref();
  }

  async flush() { await this.queue; }
  async stop() { clearInterval(this.timer); await this.flush(); }

  private schedule<T>(fn: () => Promise<T>) {
    const work = this.queue.then(fn);
    this.queue = work.then(() => {}, () => { this.failed = true; });
    return work;
  }

  configure(level: Level) {
    return this.schedule(async () => {
      if (!levels.includes(level)) throw new Error("Unknown level");
      const temp = this.config + "." + randomUUID();
      await mkdir(dirname(this.config), { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify({ level }), { mode: 0o600, flag: "wx" });
      try { await rename(temp, this.config); }
      catch (err) { await unlink(temp); throw err; }
      this.level = level;
      this.failed = false;
      this.generation++;
    });
  }

  private async files(extra = 0, clear = false) {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.folder)).isDirectory()) throw new Error("Invalid journal directory");
    const oldest = date(this.now() - 6 * day);
    const files: { name: string; size: number }[] = [];
    let total = extra;
    const names = (await readdir(this.folder)).filter(n => pattern.test(n));
    const order = (n: string) => n.replace(/^(\d{4}-\d\d-\d\d)\.jsonl$/, "$1.0000.jsonl");
    for (const name of names.sort((a,b) => order(b).localeCompare(order(a)))) {
      const path = join(this.folder, name);
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid journal file");
      total += info.size;
      if (clear || name.slice(0, 10) < oldest || total > this.capacity) await unlink(path);
      else files.push({ name, size: info.size });
    }
    return files;
  }

  clear() {
    this.generation++;
    return this.schedule(async () => {
      await this.files(0, true);
      this.revision++;
      this.failed = false;
      this.dropped = 0;
    });
  }

  begin(record: LogRecord) {
    this.active.set(record.id, record);
    return this.generation;
  }

  finish(record: LogRecord, generation: number, body: unknown, reply: unknown, key?: string) {
    this.active.delete(record.id);
    this.samples.push(summary(record));
    if (this.samples.length > 1000) this.samples.shift();
    if (record.level === "OFF" || generation !== this.generation) return;
    const full = record.level === "FULL" || record.level === "DEBUG" || (record.level === "ERRORS" && record.error);
    if (this.pending >= 32) { this.dropped++; return; }
    this.pending++;
    void this.schedule(async () => {
      if (generation !== this.generation) return;
      if (full) {
        record.request = sanitize(body, key);
        record.response = sanitize(reply, key);
      }
      let line = JSON.stringify(record);
      if (line.includes(mask)) record.redacted = true;
      if (Buffer.byteLength(line) > Math.min(16_000_000, this.capacity)) {
        delete record.request;
        delete record.response;
        record.redacted = true;
      }
      line = (record.redacted ? JSON.stringify(record) : line) + "\n";
      const size = Buffer.byteLength(line);
      if (size > this.capacity) { this.dropped++; return; }
      const today = date(this.now());
      const latest = (await this.files(size+1)).find(f => f.name.startsWith(today));
      let name = latest?.name ?? today + ".jsonl";
      if (latest && latest.size + size > this.capacity / 10) {
        const part = Number(latest.name.split(".")[1]) || 0;
        name = today + "." + String(part + 1).padStart(4, "0") + ".jsonl";
      } else if (latest?.size) {
        // A crash mid-write must not consume the next valid JSON line.
        const handle = await open(join(this.folder, name), "r");
        try {
          const end = Buffer.alloc(1);
          await handle.read(end, 0, 1, latest.size-1);
          if (end[0] !== 10) line = "\n" + line;
        } finally { await handle.close(); }
      }
      await appendFile(join(this.folder, name), line, { mode: 0o600 });
      this.revision++;
    }).catch(() => { this.dropped++; }).finally(() => { this.pending--; });
  }

  snapshot() {
    const list = this.samples;
    const times = list.map(r => r.durationMs).sort((a,b) => a-b);
    const avg = (values: number[]) => values.length ? Math.round(values.reduce((a,b) => a+b, 0) / values.length * 10) / 10 : null;
    const p = (n: number) => times[Math.ceil(times.length*n)-1] ?? null;
    const errors: Record<string,number> = {};
    for (const r of list) {
      const key = r.category || r.error;
      if (key) errors[key] = (errors[key] || 0)+1;
    }
    return {
      level: this.level, revision: this.revision, failed: this.failed, dropped: this.dropped,
      active: [...this.active.values()].map(r => ({ ...summary(r), durationMs: Date.now()-r.at })),
      stats: {
        count: list.length, mean: avg(times), p50: p(.5), p95: p(.95), p99: p(.99),
        ttft: avg(list.flatMap(r => r.ttft ?? [])), speed: avg(list.flatMap(r => r.speed ?? [])),
        success: avg(list.map(r => r.error ? 0 : 100)), errors,
      },
    };
  }

  async *read(filter: Record<string, unknown> = {}) {
    const files = await this.schedule(() => this.files());
    const q = typeof filter.q === "string" ? filter.q.slice(0,256).toLowerCase() : "";
    for (const { name } of files) {
      if (filter.date && name.slice(0,10) !== filter.date) continue;
      for await (const line of reverseLines(join(this.folder, name))) {
        if (!line || (q && !line.toLowerCase().includes(q))) continue;
        let r: LogRecord;
        try { r = JSON.parse(line); } catch { continue; }
        if (!r?.id || !Array.isArray(r.timeline)) continue;
        if (filter.id && r.id !== filter.id) continue;
        if (filter.model && r.model !== filter.model) continue;
        if (filter.type && r.endpoint !== filter.type) continue;
        if (filter.status === "error" && !r.error || filter.status === "ok" && r.error) continue;
        if (filter.error && r.error !== filter.error && r.category !== filter.error) continue;
        yield r;
      }
    }
  }
}

export function journalRoutes(router: Router, journal: Journal, clearRecent: () => void) {
  const handle = (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response) => {
      fn(req,res).catch(() => {
        if (res.headersSent) res.destroy();
        else res.status(500).json({error: {code:"journal_unavailable"}});
      });
    };
  router.post("/admin/logs/level", handle(async (req,res) => {
    if (!levels.includes(req.body?.level)) { res.sendStatus(400); return; }
    await journal.configure(req.body.level);
    res.json({level: journal.level});
  }));
  router.post("/admin/logs/clear", handle(async (req,res) => {
    if (req.body?.confirm !== true) { res.sendStatus(400); return; }
    await journal.clear();
    clearRecent();
    res.json({ok:true});
  }));
  router.post("/admin/logs/search", handle(async (req,res) => {
    const offset = Math.max(0, Number.parseInt(req.body?.offset, 10) || 0);
    const items: RecordMeta[] = [];
    let skipped = 0;
    for await (const r of journal.read(req.body ?? {})) {
      if (res.destroyed) return;
      if (skipped++ < offset) continue;
      if (items.length === 50) { res.json({items, more:true}); return; }
      items.push(summary(r));
    }
    res.json({items, more:false});
  }));
  router.post("/admin/logs/export", handle(async (req,res) => {
    res.attachment("codex-proxy.jsonl").type("application/x-ndjson");
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    for await (const record of journal.read(req.body ?? {})) {
      if (res.destroyed) return;
      if (!res.write(JSON.stringify(record)+"\n")) await once(res,"drain",{signal: controller.signal});
    }
    res.end();
  }));
  router.get("/admin/logs/:id", handle(async (req,res) => {
    for await (const r of journal.read({id:req.params.id})) { res.json(r); return; }
    res.status(404).json({error:{code:"log_not_found"}});
  }));
}
