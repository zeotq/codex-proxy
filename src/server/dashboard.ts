import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Express, RequestHandler, Response } from "express";
import { AVAILABLE_MODELS } from "../adapter/openai-to-codex.js";
import { EFFORTS, isEffort, type Effort } from "../adapter/reasoning.js";
import type { TurnResult } from "../subprocess/manager.js";
import { CONFIG } from "./config.js";
import { createCatalog, type ModelEntry, type ModelSource } from "./models.js";
import { VERSION } from "./version.js";

export function loopbackHost(host: string) {
  if (host === "localhost") return "127.0.0.1";
  if (host === "127.0.0.1" || host === "::1") return host;
  throw new Error("CODEX_PROXY_HOST must be 127.0.0.1, localhost or ::1");
}

// Only these static files are public. Keep the management endpoints same-origin
// even when CORS is enabled for local OpenAI clients.
export function mountDashboard(app: Express) {
  const local: RequestHandler = (req, res, next) => {
    const host = req.get("host") ?? "";
    const origin = req.get("origin");
    const peer = req.socket.remoteAddress;
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer ?? "")
      || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)
      || (origin && origin !== "http://" + host)
      || ["cross-site", "same-site"].includes(req.get("sec-fetch-site") ?? "")) {
      res.status(403).end();
      return;
    }
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    next();
  };
  app.use("/admin", local);
  for (const [route, name] of Object.entries({ "/": "index.html", "/ui.css": "ui.css", "/ui.js": "ui.js" })) {
    const file = fileURLToPath(new URL("../../ui/" + name, import.meta.url));
    app.get(route, local, (_req, res) => res.sendFile(file));
  }
}

interface Settings {
  model: string;
  effort: Effort | null;
}

function isSettings(value: unknown): value is Settings {
  return !!value && typeof value === "object" && Object.keys(value).length === 2
    && "model" in value && "effort" in value
    && typeof value.model === "string" && /^[\w./:-]{1,128}$/.test(value.model)
    && (value.effort === null || isEffort(value.effort));
}

interface Entry {
  at: number;
  endpoint: "chat" | "responses" | "test";
  model: string | null;
  effort: Effort | null;
  durationMs: number;
  error: string | null;
  tokens: number;
}

export class Dashboard {
  private settings: Settings = { model: CONFIG.defaultModel, effort: CONFIG.defaultEffort ?? null };
  private models: ModelEntry[] = AVAILABLE_MODELS.map(id => ({ id }));
  private source?: ModelSource;
  private codex?: { at: number; ok: boolean; via: "catalog" | "turn" };
  private recent: Entry[] = [];
  private totals = { requests: 0, errors: 0, input: 0, output: 0, tokens: 0, estimated: 0 };
  private loadFailed = false;

  readonly catalog = createCatalog(undefined, Date.now, (source, models) => {
    this.models = models;
    this.source = source;
    this.codex = { at: Date.now(), ok: source === "codex", via: "catalog" };
  });

  constructor(private readonly file = join(homedir(), ".codex-proxy", "settings.json")) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (!isSettings(saved)) throw new Error("Invalid settings");
      this.settings = saved;
    } catch (error) {
      this.loadFailed = (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  get defaults() {
    return { model: this.settings.model, effort: this.settings.effort ?? undefined };
  }

  snapshot() {
    return {
      version: VERSION, uptime: Math.floor(process.uptime()), settings: this.settings,
      efforts: EFFORTS, loadFailed: this.loadFailed, source: this.source, codex: this.codex,
      totals: this.totals, recent: this.recent,
    };
  }

  accepts(value: unknown): value is Settings {
    if (!isSettings(value)) return false;
    const model = this.models.find(m => m.id === value.model);
    return (!!model || value.model === this.settings.model || value.model === CONFIG.defaultModel)
      && (!value.effort || !model?.supported_reasoning_efforts || model.supported_reasoning_efforts.includes(value.effort));
  }

  save(value: Settings) {
    const settings = { model: value.model, effort: value.effort };
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + "." + randomUUID();
    writeFileSync(temp, JSON.stringify(settings) + "\n", { mode: 0o600, flag: "wx" });
    try {
      renameSync(temp, this.file);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
    this.settings = settings;
    this.loadFailed = false;
    return settings;
  }

  // Register before JSON parsing. The close event covers validation failures,
  // client aborts and SSE errors after HTTP 200 without counting any twice.
  track(res: Response, endpoint: Entry["endpoint"]) {
    const entry: Entry = {
      at: Date.now(), endpoint, model: null, effort: null, durationMs: 0, error: null, tokens: 0,
    };
    res.locals.entry = entry;
    res.once("close", () => {
      entry.durationMs = Date.now() - entry.at;
      if (!res.writableFinished) entry.error = "client_closed";
      else if (res.statusCode >= 400) entry.error ??= "HTTP " + res.statusCode;
      this.totals.requests++;
      if (entry.error) this.totals.errors++;
      if (entry.model && entry.error !== "client_closed" && !entry.error?.startsWith("HTTP ")) {
        this.codex = { at: Date.now(), ok: !entry.error, via: "turn" };
      }
      this.recent.unshift(entry);
      if (this.recent.length > 30) this.recent.pop();
    });
  }

  identify(res: Response, model: string, effort?: Effort) {
    const entry: Entry = res.locals.entry;
    // Never retain an arbitrary client string masquerading as a model ID.
    entry.model = model === this.settings.model || this.models.some(m => m.id === model)
      || AVAILABLE_MODELS.some(id => id === model) ? model : "other";
    entry.effort = effort ?? null;
  }

  usage(res: Response, result: TurnResult) {
    const entry: Entry = res.locals.entry;
    if (result.finishReason === "error") entry.error = "codex_app_server_error";
    if (!result.usage) return;
    entry.tokens = result.usage.totalTokens;
    this.totals.input += result.usage.inputTokens;
    this.totals.output += result.usage.outputTokens;
    this.totals.tokens += entry.tokens;
    if (result.usageEstimated) this.totals.estimated++;
  }
}
