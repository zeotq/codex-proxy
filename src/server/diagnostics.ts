import type { Response } from "express";
import { randomUUID } from "node:crypto";
import type { CodexSubprocessOptions, TurnResult } from "../subprocess/manager.js";
import { mapErrorToHttp } from "./errors.js";
import { type Journal, type LogRecord, type Phase, scrub, summary, type RecordMeta } from "./journal.js";

// The same options object follows the request through the pool, fallback and
// sticky paths. No request context is stored on a reusable worker.
export const observations = new WeakMap<CodexSubprocessOptions, Observation>();

export class Observation {
  readonly record: LogRecord;
  private started = performance.now();
  private ended = false;
  private reply?: unknown;
  private partial = "";
  private generation: number;

  constructor(private journal: Journal, res: Response, endpoint: RecordMeta["endpoint"], done: (row:RecordMeta) => void) {
    const req = res.req;
    const at = Date.now();
    const key = req.get("authorization")?.slice(7);
    this.record = {
      id: randomUUID(), at, timestamp: new Date(at).toISOString(), level: journal.level,
      endpoint, model: null, effort: null, error: null, durationMs: 0, tokens: 0,
      phase: "received", timeline: [{phase:"received", ms:0}],
      client: scrub(req.get("user-agent") ?? "", key).match(/^(Java-http-client|Java|curl|python-requests|okhttp|OpenAI|Mozilla|node|undici)(?:\/[\d.]+)?/i)?.[0] ?? "other",
      events: journal.level === "DEBUG" ? [] : undefined,
    };
    const r = this.record;
    this.generation = journal.begin(r);
    res.locals.observation = this;
    res.setHeader("X-Codex-Proxy-Log-Id", r.id);
    // Keep HTTP error envelopes as well as successful JSON replies.
    const json = res.json.bind(res);
    res.json = (value: unknown) => {
      this.response(value);
      return json(value);
    };

    const socket = req.socket;
    const socketError = (e: NodeJS.ErrnoException) => {
      if (e.code && /^E[A-Z0-9_]{1,32}$/.test(e.code)) r.socketError = e.code;
    };
    socket.on("error", socketError);
    res.on("error", socketError);
    const aborted = () => this.debug("request.aborted");
    req.on("aborted", aborted);
    const finish = () => {
      if (this.ended) return;
      this.ended = true;
      socket.off("error", socketError);
      res.off("error", socketError);
      req.off("aborted", aborted);
      r.durationMs = this.elapsed();
      const length = req.get("content-length");
      if (req.complete && length && /^\d+$/.test(length)) r.bytesReceived = Number(length);
      r.headersSent = res.headersSent;
      if (res.headersSent) r.httpStatus = res.statusCode;
      r.disconnected = !res.writableFinished;
      if (r.disconnected) {
        if (socket.errored instanceof Error) socketError(socket.errored);
        r.error ??= r.socketError === "ECONNRESET" ? "connection_reset"
          : r.socketError === "EPIPE" ? "response_write_failed" : "client_closed";
      } else if (res.statusCode >= 400) {
        r.error ??= "HTTP " + res.statusCode;
      }
      r.timeline.push({phase:r.error ? "failed" : "completed", ms:r.durationMs});
      if (!r.error) r.phase = "completed";
      const body = endpoint === "test" ? {model:r.model, effort:r.effort} : req.body;
      const reply = this.reply ?? (this.partial ? {partial:true, text:this.partial} : undefined);
      journal.finish(r, this.generation, body, reply, key);
      this.partial = "";
      this.reply = undefined;
      done(summary(r));
    };
    res.once("finish", finish);
    res.once("close", finish);
  }

  private elapsed() { return Math.round(performance.now()-this.started); }

  response(value: unknown) {
    if (!this.ended && this.record.level !== "OFF" && this.record.level !== "BASIC") this.reply = value;
  }

  mark(phase: Phase) {
    if (this.ended || phase === this.record.phase) return;
    this.record.phase = phase;
    this.record.timeline.push({phase, ms:this.elapsed()});
  }

  debug(event: string) {
    const events = this.record.events;
    if (!this.ended && events && events.length < 100) events.push({event, ms:this.elapsed()});
  }

  bind(options: CodexSubprocessOptions, runtime: string) {
    observations.set(options, this);
    this.record.runtime = runtime;
    this.mark("queued");
  }

  worker(warm: boolean, pid?: number) {
    if (this.ended) return;
    this.record.warm = warm;
    this.record.pid = pid;
    this.debug(warm ? "worker.reuse" : pid ? "worker.ready" : "worker.start");
    if (!warm) this.mark("worker_start");
  }

  exit(code: number | null, signal: string | null) {
    if (this.ended) return;
    this.record.workerExit = {code, signal};
    this.debug("worker.exit");
  }

  notification(method: string) {
    if (this.ended) return;
    if (method === "turn/started" && this.record.phase === "turn_start") this.mark("waiting_for_first_token");
    if (["turn/started", "turn/completed", "item/started", "item/completed", "error",
      "thread/tokenUsage/updated", "item/reasoning/summaryTextDelta", "item/agentMessage/delta"].includes(method)) {
      this.debug(method);
    }
  }

  delta(text: string) {
    if (!text || this.ended) return;
    this.record.ttft ??= this.elapsed();
    this.mark("generating");
    if (this.record.level !== "BASIC" && this.record.level !== "OFF" && this.partial.length < 1_000_000) {
      this.partial += text;
    }
  }

  result(result: TurnResult) {
    if (this.ended) return;
    const r = this.record;
    if (result.finishReason === "error") r.error = "codex_app_server_error";
    if (result.usage) {
      r.tokens = result.usage.totalTokens;
      r.estimated = !!result.usageEstimated;
      r.outputTokens = result.usage.outputTokens;
      const ms = this.elapsed() - (r.ttft ?? 0);
      if (r.ttft !== undefined && ms > 0) r.speed = Math.round(r.outputTokens * 10000 / ms) / 10;
    }
    if (!r.error) this.mark("sending_response");
  }

  failure(error: unknown) {
    if (this.ended) return;
    const r = this.record;
    r.error = mapErrorToHttp(error).body.error.code;
    if (error instanceof Error) {
      if (r.workerExit || /app-server exited|process is dead/i.test(error.message)) r.category = "worker_exit";
      else if (/queue.*time(?:d )?out/i.test(error.message)) r.category = "queue_timeout";
      else if (/timed out after \d+ms/i.test(error.message)) r.category = "proxy_timeout";
    }
  }
}

export function observe(res: Response): Observation {
  return res.locals.observation;
}
