import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "node:http";
import { randomUUID as uuid } from "node:crypto";
import { Dashboard, loopbackHost, mountDashboard } from "./dashboard.js";
import { requireApiKey } from "./auth.js";
import { verifyIsolation } from "../subprocess/isolation.js";
import { CONFIG, parseConfig } from "./config.js";
import { createRouter } from "./routes.js";
import { invalidRequestError } from "./errors.js";
import { drainGlobalPool, prewarmGlobalPool } from "../subprocess/pool.js";
import { drainGlobalSessions } from "../subprocess/session-pool.js";
import { trace, traceError } from "./trace.js";

export interface ServerOptions {
  host?: string;
  port?: number;
  maxBodySize?: string;
}

let serverInstance: Server | null = null;
let activeDashboard: Dashboard | undefined;

export function createApp(options: Pick<ServerOptions, "maxBodySize"> = {}, dashboard = new Dashboard(undefined, "OFF")): Express {
  const app = express();
  app.disable("x-powered-by");
  mountDashboard(app);
  if (CONFIG.cors) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const origin = req.header("origin");
      if (origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Headers", "content-type, authorization, x-request-id, x-codex-proxy-session");
        res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      }
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
      next();
    });
  }
  app.use(requireApiKey());
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = req.header("x-request-id") || uuid().replace(/-/g, "").slice(0, 24);
    res.locals.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    const started = Date.now();
    trace("http.request.start");
    res.on("finish", () => {
      trace("http.request.finish", { statusCode: res.statusCode, durationMs: Date.now() - started });
    });
    next();
  });
  app.post(["/chat/completions", "/v1/chat/completions", "/responses", "/v1/responses"], (req, res, next) => {
    dashboard.track(res, req.path.toLowerCase().includes("completions") ? "chat" : "responses");
    next();
  });
  app.use(express.json({ limit: options.maxBodySize || CONFIG.maxBodySize }));
  app.use(createRouter(dashboard));
  app.use((_req: Request, res: Response) => {
    const body = invalidRequestError("Not found");
    body.error.code = "not_found";
    res.status(404).json(body);
  });
  // Never pass parser errors (which may contain request text) to the default Express handler.
  app.use((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) { res.end(); return; }
    const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500;
    res.status(status).json(invalidRequestError(status === 413 ? "Body too large" : "Request failed"));
  });
  return app;
}

export async function startServer(options: ServerOptions = {}) {
  const cfg = parseConfig(process.env);
  const host = loopbackHost(options.host || cfg.host);
  const port = options.port ?? cfg.port;
  const dashboard = new Dashboard();
  const app = createApp(options, dashboard);

  await verifyIsolation();
  trace("server.start.request", { host, port, options, config: cfg });
  return new Promise<{ app: Express; server: Server; host: string; port: number }>((resolve, reject) => {
    const server = createServer(app);
    serverInstance = server;
    server.once("error", (err) => {
      traceError("server.start.error", err, { host, port });
      reject(err);
    });
    server.listen(port, host, () => {
      trace("server.start.listen", { host, port });
      activeDashboard = dashboard;
      dashboard.journal.start();
      prewarmGlobalPool(dashboard.defaults);
      resolve({ app, server, host, port });
    });
  });
}

export async function stopServer(graceMs = CONFIG.shutdownGraceMs): Promise<void> {
  if (!serverInstance) return;
  trace("server.stop.request", { graceMs });
  const server = serverInstance;
  const dashboard = activeDashboard;
  activeDashboard = undefined;
  serverInstance = null;
  drainGlobalPool();
  drainGlobalSessions();

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, graceMs);
    server.close((err) => {
      clearTimeout(timer);
      if (err) {
        traceError("server.stop.error", err, { graceMs });
        reject(err);
      } else {
        trace("server.stop.closed", { graceMs });
        resolve();
      }
    });
  });
  await dashboard?.journal.stop();
}
