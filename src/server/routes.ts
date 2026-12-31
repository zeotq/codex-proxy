/**
 * Express route handlers for the codex-proxy.
 */

import { Router, type Request, type Response } from "express";
import { randomUUID as uuid } from "node:crypto";
import {
  chatRequestToOptions,
  responsesRequestToOptions,
  canonicalModelLabel,
  requestedFunctionTool,
  shouldEmulateOperationalTools,
  extractProxyToolCall,
  extractAllProxyToolCalls,
} from "../adapter/openai-to-codex.js";
import {
  turnResultToChatCompletion,
  turnResultToToolCallChatCompletion,
  turnResultToSpecificToolCallChatCompletion,
  turnResultToMultiToolCallChatCompletion,
  makeToolCall,
  makeChatToolCallChunk,
  makeChatCompletionChunk,
  turnResultUsageToOpenAI,
  chunkToSSE,
  SSE_DONE,
  turnResultToResponseObject,
  makeResponseDoneEvent,
  makeResponseStreamEvent,
  makeResponseTextDeltaEvent,
  makeResponseTextDoneEvent,
} from "../adapter/codex-to-openai.js";
import { CodexSubprocess, type CodexSubprocessOptions, type DeltaCallback, type NotificationCallback, type TurnResult } from "../subprocess/manager.js";
import { GLOBAL_CODEX_POOL, type PoolLease } from "../subprocess/pool.js";
import { GLOBAL_CODEX_SESSIONS, stickyPoolStats, type StickySessionRunOptions } from "../subprocess/session-pool.js";
import { isPoolTransportFault } from "../subprocess/fallback.js";
import { resolveRuntime, type RuntimeMode } from "../subprocess/runtime.js";
import { resolveSessionOptions, type ResolvedSessionOptions } from "./sticky-options.js";
import { startSseKeepalive, guardedWrite, createSseKeepaliveComment } from "./keepalive.js";
import { incCounter, observeHistogram, recordFallback, recordRequest, renderMetrics, recordStickySessionMode } from "./metrics.js";
import { ObservedWorker } from "../subprocess/observed-worker.js";
import { observe, observations } from "./diagnostics.js";
import { journalRoutes } from "./journal.js";
import { Dashboard } from "./dashboard.js";
import type { ModelEntry } from "./models.js";
import { isEffort, EFFORTS } from "../adapter/reasoning.js";
import { CONFIG } from "./config.js";
import { CodexProxyError, invalidRequestError, mapErrorToHttp } from "./errors.js";
import { NAME, VERSION } from "./version.js";
import { annotateTurnUsage } from "./usage.js";
import { pricingSnapshot } from "./pricing.js";
import type { ChatCompletionRequest, ResponseRequest, ModelObject, ModelListResponse } from "../types/openai.js";
import { attachPhaseTracker } from "./phase-tracker.js";
import { createProgressChunk, hasRenderableAssistantContent } from "./progress-utils.js";
import { trace, traceError } from "./trace.js";

type EndpointName = "chat_completions" | "responses";

// ── Model list ───────────────────────────────────────────────────────

const MODEL_CREATED = Math.floor(Date.now() / 1000);

function buildModelList(models: ModelEntry[]): ModelListResponse {
  const data: ModelObject[] = models.map((entry) => ({
    ...entry,
    object: "model" as const,
    created: MODEL_CREATED,
    owned_by: "codex-proxy",
  }));
  return { object: "list", data };
}

export function buildHealthPayload() {
  return {
    status: "ok",
    uptime: Math.floor(process.uptime()),
    version: VERSION,
    pool: GLOBAL_CODEX_POOL.stats(),
    sticky_pool: stickyPoolStats(),
  };
}

export function buildVersionPayload() {
  return { name: NAME, version: VERSION };
}

// ── Router factory ───────────────────────────────────────────────────

export function createRouter(dashboard = new Dashboard()): Router {
  const router = Router();
  journalRoutes(router, dashboard.journal, () => dashboard.clearRecent());

  // Health
  router.get("/health", (_req: Request, res: Response) => {
    res.json(buildHealthPayload());
  });

  router.get("/version", (_req: Request, res: Response) => {
    res.json(buildVersionPayload());
  });

  router.get("/admin/status", (_req, res) => res.json(dashboard.snapshot()));
  router.post("/admin/settings", (req, res) => {
    if (!dashboard.accepts(req.body)) {
      res.status(400).json(invalidRequestError("Invalid model or effort"));
      return;
    }
    try {
      res.json(dashboard.save(req.body));
    } catch {
      res.status(500).json({ error: { code: "settings_write_failed" } });
    }
  });

  // Reuse the deep health probe for a draft selection without saving it.
  const checkModel = async (req: Request, res: Response, test: boolean) => {
    const started = Date.now();
    if (test && !dashboard.accepts(req.body)) {
      res.status(400).json(invalidRequestError("Invalid model or effort"));
      return;
    }
    const model = test ? req.body.model : process.env.CODEX_PROXY_HEALTH_MODEL || dashboard.defaults.model;
    const effort = test ? req.body.effort ?? undefined : dashboard.defaults.effort;
    if (test) {
      dashboard.track(res, "test");
      dashboard.identify(res, model, effort);
    }
    const prompt = "Reply with OK only.";
    const subprocess = new ObservedWorker();
    const options = { model, effort, timeoutMs: CONFIG.healthTimeoutMs,
      initTimeoutMs: CONFIG.initTimeoutMs, turnStartTimeoutMs: CONFIG.turnStartTimeoutMs };
    if (test) observe(res).bind(options, "oneshot");
    try {
      await subprocess.start(options);
      const result = await subprocess.submitTurn(prompt, options);
      if (result.finishReason === "error" || !result.text.trim()) throw new CodexProxyError("codex", "Model check failed");
      if (test) dashboard.usage(res, annotateTurnUsage(result, prompt, model));
      res.json({ ok: true, status: "ok", model, latency_ms: Date.now() - started,
        ...(test ? {} : { text: result.text.slice(0, 80) }) });
    } catch (err) {
      const mapped = mapErrorToHttp(err);
      if (test) observe(res).failure(err);
      res.status(503).json({
        ok: false,
        status: "error",
        model,
        latency_ms: Date.now() - started,
        error: mapped.body.error,
      });
    } finally {
      subprocess.kill();
    }
  };
  router.get("/healthz/deep", (req, res, next) => { checkModel(req, res, false).catch(next); });
  router.post("/admin/test", (req, res, next) => { checkModel(req, res, true).catch(next); });

  // Metrics
  router.get("/metrics", (_req: Request, res: Response) => {
    res.set("Content-Type", "text/plain; charset=utf-8");
    res.send(renderMetrics());
  });

  // Models
  const handleModels = async (req: Request, res: Response) => {
    const { source, models } = await dashboard.catalog(req.method === "POST");
    res.set("X-Codex-Proxy-Models-Source", source).json(buildModelList(models));
  };
  router.post("/admin/models/refresh", handleModels);
  router.get("/models", handleModels);
  router.get("/v1/models", handleModels);

  // Public price book used for local cost estimates.
  const handlePricing = (_req: Request, res: Response) => {
    res.json({ object: "pricing_book", ...pricingSnapshot() });
  };
  router.get("/pricing", handlePricing);
  router.get("/v1/pricing", handlePricing);

  router.post(["/chat/completions", "/v1/chat/completions", "/responses", "/v1/responses"], (req, res, next) => {
    const body = req.body ?? {};
    const chat = req.path.toLowerCase().includes("completions");
    const effort = chat ? body.reasoning_effort : body.reasoning?.effort;
    if (chat && Array.isArray(body.messages) && body.messages.some((m: unknown) => !m || typeof m !== "object")) {
      res.status(400).json(invalidRequestError("Invalid message", "messages"));
      return;
    }
    if (body.model != null && typeof body.model !== "string") {
      res.status(400).json(invalidRequestError("model must be a string", "model"));
      return;
    }
    if (effort != null && !isEffort(effort)) {
      res.status(400).json(invalidRequestError("Expected one of " + EFFORTS.join(", "), chat ? "reasoning_effort" : "reasoning.effort"));
      return;
    }
    next();
  });

  // Chat completions
  const handleChatCompletions = async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as ChatCompletionRequest;
    const reqStart = Date.now();
    const requestId = String(res.locals.requestId || uuid());
    trace("route.chat_completions.enter", { requestId, body, headers: req.headers });
    let status: "ok" | "error" = "error";
    const runtime = resolveRuntime(req, CONFIG);
    trace("route.chat_completions.runtime", { requestId, runtime, configuredRuntime: CONFIG.runtime, allowRuntimeOverride: CONFIG.allowRuntimeOverride });
    const abortController = new AbortController();
    if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
      res.status(400).json(invalidRequestError("messages array is required", "messages"));
      return;
    }

    const { prompt, imageUrls, options } = chatRequestToOptions(body, {
      ...dashboard.defaults,
      timeoutMs: CONFIG.defaultTimeoutMs,
      initTimeoutMs: CONFIG.initTimeoutMs,
      turnStartTimeoutMs: CONFIG.turnStartTimeoutMs,
    });
    const { model } = options;
    const label = canonicalModelLabel(model);
    trace("route.chat_completions.model", { requestId, requestedModel: body.model, resolvedModel: model, label });
    trace("route.chat_completions.options", { requestId, prompt, imageUrls, options, stream: body.stream });
    dashboard.identify(res, model, options.effort);
    if (CONFIG.textOnly && imageUrls.length) {
      res.status(400).json(invalidRequestError("Images are disabled in text-only mode"));
      return;
    }
    const session = resolveSessionOptions(req, CONFIG);
    trace("route.chat_completions.session", { requestId, session });
    if (session.kind === "invalid") {
      recordStickySessionMode(session.options.mode, "rejected");
      incCounter("codex_proxy_errors_total", { endpoint: "chat_completions", model: label });
      res.status(400).json(invalidRequestError(session.message, "X-Codex-Proxy-Session-Key"));
      return;
    }
    recordStickySessionMode(session.options.mode, "accepted");
    setSessionHeaders(res, session.options);
    observe(res).bind(options, session.options.mode === "sticky" ? "sticky" : session.options.mode === "stateless" ? "oneshot" : runtime);
    res.on("close", () => {
      trace("route.chat_completions.close", { requestId, status, writableEnded: res.writableEnded, durationMs: Date.now() - reqStart });
      recordRequest({ endpoint: "chat_completions", model, runtime, status, durationMs: Date.now() - reqStart });
      if (!res.writableEnded) abortController.abort();
    });

    try {
      if (body.stream) {
        trace("route.chat_completions.stream.start", { requestId, model, runtime, session: session.options });
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.setHeader("X-Request-Id", requestId);
        res.flushHeaders();
        let lastStreamWrite = Date.now();
        const safeWrite = guardedWrite(
          (chunk) => res.write(chunk),
          () => !res.writableEnded && res.writable,
        );
        safeWrite(":ok\n\n");
        const streamId = requestId;
        const phaseTracker = attachPhaseTracker();
        const keepalive = startSseKeepalive(CONFIG.keepaliveMs, safeWrite, () => lastStreamWrite, (next) => {
          lastStreamWrite = next;
        }, (count) => {
          const phase = phaseTracker.poll();
          if (phase && hasRenderableAssistantContent(phase.text)) {
            return chunkToSSE(createProgressChunk(streamId, model, `${phase.text}\n`));
          }
          return createSseKeepaliveComment(requestId, count);
        });

        const emulateTools = shouldEmulateOperationalTools(body);
        const observeNotification: NotificationCallback = (method, params) => phaseTracker.observe(method, params);
        let result: TurnResult;
        try {
          result = await runTurn(prompt, options, runtime, "chat_completions", emulateTools ? undefined : (delta) => {
            const chunk = makeChatCompletionChunk(streamId, model, delta);
            safeWrite(chunkToSSE(chunk));
            lastStreamWrite = Date.now();
          }, false, abortController.signal, session.options, observeNotification, imageUrls);
        } finally {
          if (keepalive) clearInterval(keepalive);
          phaseTracker.detach();
        }
        status = "ok";
        trace("route.chat_completions.stream.result", { requestId, result });
        dashboard.usage(res, annotateTurnUsage(result, prompt, model));

        const proxyToolCalls = emulateTools ? extractAllProxyToolCalls(result.text, body) : [];
        observe(res).response(proxyToolCalls.length
          ? turnResultToMultiToolCallChatCompletion(result, model, proxyToolCalls)
          : turnResultToChatCompletion(result, model));
        if (proxyToolCalls.length > 0) {
          for (let i = 0; i < proxyToolCalls.length; i++) {
            const toolCall = makeToolCall(result.turnId, proxyToolCalls[i].name, proxyToolCalls[i].arguments, i);
            const finishReason = i === proxyToolCalls.length - 1 ? "tool_calls" : null;
            safeWrite(chunkToSSE(makeChatToolCallChunk(streamId, model, toolCall, i, finishReason)));
          }
        } else {
          if (emulateTools && result.text) {
            safeWrite(chunkToSSE(makeChatCompletionChunk(streamId, model, result.text)));
          }
          const finalChunk = makeChatCompletionChunk(streamId, model, null, "stop", turnResultUsageToOpenAI(result));
          safeWrite(chunkToSSE(finalChunk));
        }
        safeWrite(SSE_DONE);
        lastStreamWrite = Date.now();
        res.end();

        if (result.durationMs) {
          observeHistogram("codex_proxy_turn_duration_ms", result.durationMs, { model: label });
        }
      } else {
        const result = await runTurn(
          prompt,
          options,
          runtime,
          "chat_completions",
          undefined,
          true,
          abortController.signal,
          session.options,
          undefined,
          imageUrls,
        );
        trace("route.chat_completions.result", { requestId, result });
        dashboard.usage(res, annotateTurnUsage(result, prompt, model));
        const requestedTool = requestedFunctionTool(body);
        const proxyToolCalls = extractAllProxyToolCalls(result.text, body);
        const response = proxyToolCalls.length > 1
          ? turnResultToMultiToolCallChatCompletion(result, model, proxyToolCalls)
          : proxyToolCalls.length === 1
            ? turnResultToSpecificToolCallChatCompletion(result, model, proxyToolCalls[0].name, proxyToolCalls[0].arguments)
            : requestedTool
              ? turnResultToToolCallChatCompletion(result, model, requestedTool.function.name)
              : turnResultToChatCompletion(result, model);
        status = "ok";
        trace("route.chat_completions.response", { requestId, requestedTool, proxyToolCalls, response });
        setUsageHeaders(res, result);
        res.json(response);

        if (result.durationMs) {
          observeHistogram("codex_proxy_turn_duration_ms", result.durationMs, { model: label });
        }
      }
    } catch (err) {
      traceError("route.chat_completions.error", err, { requestId, model, runtime, status });
      incCounter("codex_proxy_errors_total", { endpoint: "chat_completions", model: label });
      if (err instanceof CodexProxyError && err.kind === "client_closed") return;
      const mapped = mapErrorToHttp(err);
      observe(res).failure(err);
      trace("route.chat_completions.error_mapped", { requestId, mapped, headersSent: res.headersSent, writableEnded: res.writableEnded });
      if (!res.headersSent) {
        res.status(mapped.status).json(mapped.body);
      } else if (!res.writableEnded && res.writable) {
        res.write(`event: error\ndata: ${JSON.stringify(mapped.body)}\n\n`);
        res.write(SSE_DONE);
        res.end();
      }
    }
  };

  router.post(["/chat/completions", "/v1/chat/completions"], (req, res, next) => {
    handleChatCompletions(req, res).catch(next);
  });

  // Responses API
  const handleResponses = async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as ResponseRequest;
    const reqStart = Date.now();
    const requestId = String(res.locals.requestId || uuid());
    trace("route.responses.enter", { requestId, body, headers: req.headers });
    let status: "ok" | "error" = "error";
    const runtime = resolveRuntime(req, CONFIG);
    trace("route.responses.runtime", { requestId, runtime, configuredRuntime: CONFIG.runtime, allowRuntimeOverride: CONFIG.allowRuntimeOverride });
    const abortController = new AbortController();
    if (!body.input) {
      res.status(400).json(invalidRequestError("input is required", "input"));
      return;
    }

    const { prompt, imageUrls, options } = responsesRequestToOptions(body, {
      ...dashboard.defaults,
      timeoutMs: CONFIG.defaultTimeoutMs,
      initTimeoutMs: CONFIG.initTimeoutMs,
      turnStartTimeoutMs: CONFIG.turnStartTimeoutMs,
    });
    const { model } = options;
    const label = canonicalModelLabel(model);
    trace("route.responses.model", { requestId, requestedModel: body.model, resolvedModel: model, label });
    trace("route.responses.options", { requestId, prompt, imageUrls, options, stream: body.stream });
    dashboard.identify(res, model, options.effort);
    if (CONFIG.textOnly && imageUrls.length) {
      res.status(400).json(invalidRequestError("Images are disabled in text-only mode"));
      return;
    }
    const session = resolveSessionOptions(req, CONFIG);
    trace("route.responses.session", { requestId, session });
    if (session.kind === "invalid") {
      recordStickySessionMode(session.options.mode, "rejected");
      incCounter("codex_proxy_errors_total", { endpoint: "responses", model: label });
      res.status(400).json(invalidRequestError(session.message, "X-Codex-Proxy-Session-Key"));
      return;
    }
    recordStickySessionMode(session.options.mode, "accepted");
    setSessionHeaders(res, session.options);
    observe(res).bind(options, session.options.mode === "sticky" ? "sticky" : session.options.mode === "stateless" ? "oneshot" : runtime);
    res.on("close", () => {
      trace("route.responses.close", { requestId, status, writableEnded: res.writableEnded, durationMs: Date.now() - reqStart });
      recordRequest({ endpoint: "responses", model, runtime, status, durationMs: Date.now() - reqStart });
      if (!res.writableEnded) abortController.abort();
    });

    try {
      if (body.stream) {
        trace("route.responses.stream.start", { requestId, model, runtime, session: session.options });
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.setHeader("X-Request-Id", requestId);
        res.flushHeaders();
        let lastStreamWrite = Date.now();
        const safeWrite = guardedWrite(
          (chunk) => res.write(chunk),
          () => !res.writableEnded && res.writable,
        );
        safeWrite(":ok\n\n");
        const phaseTracker = attachPhaseTracker();

        const respId = `resp_${requestId}`;
        const outputId = `msg_${uuid()}`;

        // response.created
        const partialResponse = {
          id: respId, object: "response", created_at: Math.floor(Date.now() / 1000),
          status: "in_progress", model, output: [],
          instructions: body.instructions ?? null,
          metadata: body.metadata ?? null,
          previous_response_id: body.previous_response_id ?? null,
          temperature: body.temperature ?? null,
          top_p: body.top_p ?? null,
        };
        safeWrite(makeResponseStreamEvent("response.created", { response: partialResponse }));
        lastStreamWrite = Date.now();

        safeWrite(makeResponseStreamEvent("response.in_progress", { response: partialResponse }));
        lastStreamWrite = Date.now();

        // output_item.added
        safeWrite(makeResponseStreamEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: outputId, role: "assistant", status: "in_progress", content: [] },
        }));
        lastStreamWrite = Date.now();

        safeWrite(makeResponseStreamEvent("response.content_part.added", {
          output_index: 0,
          content_index: 0,
          item_id: outputId,
          part: { type: "output_text", text: "" },
        }));
        lastStreamWrite = Date.now();

        const keepalive = startSseKeepalive(CONFIG.keepaliveMs, safeWrite, () => lastStreamWrite, (next) => {
          lastStreamWrite = next;
        }, (count) => {
          const phase = phaseTracker.poll();
          if (phase && hasRenderableAssistantContent(phase.text)) {
            return makeResponseTextDeltaEvent(0, 0, `${phase.text}\n`, { responseId: respId, itemId: outputId });
          }
          return createSseKeepaliveComment(requestId, count);
        });

        const observeNotification: NotificationCallback = (method, params) => phaseTracker.observe(method, params);
        let result: TurnResult;
        try {
          result = await runTurn(prompt, options, runtime, "responses", (delta) => {
            safeWrite(makeResponseTextDeltaEvent(0, 0, delta, { responseId: respId, itemId: outputId }));
            lastStreamWrite = Date.now();
          }, false, abortController.signal, session.options, observeNotification, imageUrls);
        } finally {
          if (keepalive) clearInterval(keepalive);
          phaseTracker.detach();
        }
        status = "ok";
        trace("route.responses.stream.result", { requestId, result });
        dashboard.usage(res, annotateTurnUsage(result, prompt, model));

        // output_text.done
        safeWrite(makeResponseTextDoneEvent(0, 0, result.text, { responseId: respId, itemId: outputId }));
        lastStreamWrite = Date.now();

        safeWrite(makeResponseStreamEvent("response.content_part.done", {
          output_index: 0,
          content_index: 0,
          item_id: outputId,
          part: { type: "output_text", text: result.text },
        }));
        lastStreamWrite = Date.now();

        // output_item.done
        safeWrite(makeResponseStreamEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message", id: outputId, role: "assistant", status: "completed",
            content: [{ type: "output_text", text: result.text }],
          },
        }));
        lastStreamWrite = Date.now();

        // response.completed plus response.done alias for newer clients.
        const finalResponse = turnResultToResponseObject(result, model, {
          responseId: respId,
          outputId,
          instructions: body.instructions ?? null,
          metadata: body.metadata,
          previousResponseId: body.previous_response_id,
          temperature: body.temperature ?? null,
          topP: body.top_p ?? null,
        });
        observe(res).response(finalResponse);
        safeWrite(makeResponseStreamEvent("response.completed", {
          response: finalResponse,
        }));
        lastStreamWrite = Date.now();

        safeWrite(makeResponseDoneEvent(finalResponse));
        lastStreamWrite = Date.now();

        res.end();

        if (result.durationMs) {
          observeHistogram("codex_proxy_turn_duration_ms", result.durationMs, { model: label });
        }
      } else {
        const result = await runTurn(
          prompt,
          options,
          runtime,
          "responses",
          undefined,
          true,
          abortController.signal,
          session.options,
          undefined,
          imageUrls,
        );
        trace("route.responses.result", { requestId, result });
        dashboard.usage(res, annotateTurnUsage(result, prompt, model));
        const response = turnResultToResponseObject(result, model, {
          instructions: body.instructions ?? null,
          metadata: body.metadata,
          previousResponseId: body.previous_response_id,
          temperature: body.temperature ?? null,
          topP: body.top_p ?? null,
        });
        status = "ok";
        trace("route.responses.response", { requestId, response });
        setUsageHeaders(res, result);
        res.json(response);

        if (result.durationMs) {
          observeHistogram("codex_proxy_turn_duration_ms", result.durationMs, { model: label });
        }
      }
    } catch (err) {
      traceError("route.responses.error", err, { requestId, model, runtime, status });
      incCounter("codex_proxy_errors_total", { endpoint: "responses", model: label });
      if (err instanceof CodexProxyError && err.kind === "client_closed") return;
      const mapped = mapErrorToHttp(err);
      observe(res).failure(err);
      trace("route.responses.error_mapped", { requestId, mapped, headersSent: res.headersSent, writableEnded: res.writableEnded });
      if (!res.headersSent) {
        res.status(mapped.status).json(mapped.body);
      } else if (!res.writableEnded && res.writable) {
        res.write(makeResponseStreamEvent("error", mapped.body as unknown as Record<string, unknown>));
        res.end();
      }
    }
  };

  router.post(["/responses", "/v1/responses"], (req, res, next) => {
    handleResponses(req, res).catch(next);
  });

  return router;
}

function setSessionHeaders(res: Response, options: ResolvedSessionOptions): void {
  if (!options.explicit && options.mode === "pool") return;
  res.setHeader("X-Codex-Proxy-Session-Mode", options.mode);
  if (options.mode === "sticky" && options.sticky) {
    res.setHeader("X-Codex-Proxy-Session-Key-Hash", options.sticky.keyHashShort);
    res.setHeader("X-Codex-Proxy-Session-TTL-Seconds", String(options.sticky.ttlSeconds));
  }
}

function toStickyRunOptions(options: ResolvedSessionOptions): StickySessionRunOptions {
  if (!options.sticky) throw new CodexProxyError("codex", "missing sticky session options");
  return {
    rawKey: options.sticky.rawKey,
    keyHash: options.sticky.keyHash,
    keyHashShort: options.sticky.keyHashShort,
    ttlSeconds: options.sticky.ttlSeconds,
    reset: options.sticky.reset,
    policy: options.sticky.policy,
  };
}

function setUsageHeaders(res: Response, result: TurnResult): void {
  if (!result.usage) return;
  res.setHeader("X-Codex-Proxy-Prompt-Tokens", String(result.usage.inputTokens || 0));
  res.setHeader("X-Codex-Proxy-Completion-Tokens", String(result.usage.outputTokens || 0));
  res.setHeader("X-Codex-Proxy-Total-Tokens", String(result.usage.totalTokens || 0));
  res.setHeader("X-Codex-Proxy-Usage-Estimated", result.usageEstimated ? "true" : "false");
  if (result.cost) res.setHeader("X-Codex-Proxy-Estimated-Cost-Usd", result.cost.total_cost_usd.toFixed(6));
}

async function runTurn(
  prompt: string,
  options: CodexSubprocessOptions,
  runtime: RuntimeMode,
  endpoint: EndpointName,
  deltaCallback?: DeltaCallback,
  allowFallback = true,
  signal?: AbortSignal,
  sessionOptions?: ResolvedSessionOptions,
  notificationCallback?: NotificationCallback,
  imageUrls?: string[],
): Promise<TurnResult> {
  trace("run_turn.enter", { endpoint, runtime, allowFallback, sessionOptions, options, prompt, imageUrls, streaming: Boolean(deltaCallback), signalAborted: signal?.aborted });
  if (sessionOptions?.mode === "sticky" && sessionOptions.sticky) {
    trace("run_turn.decision", { endpoint, decision: "sticky", runtime, sticky: sessionOptions.sticky });
    return runTurnOnce(prompt, options, runtime, deltaCallback, signal, toStickyRunOptions(sessionOptions), notificationCallback, imageUrls);
  }

  const effectiveRuntime: RuntimeMode = sessionOptions?.mode === "stateless" ? "oneshot" : runtime;
  trace("run_turn.decision", { endpoint, decision: "effective_runtime", requestedRuntime: runtime, effectiveRuntime, sessionMode: sessionOptions?.mode });
  try {
    const result = await runTurnOnce(prompt, options, effectiveRuntime, deltaCallback, signal, undefined, notificationCallback, imageUrls);
    trace("run_turn.result", { endpoint, effectiveRuntime, result });
    return result;
  } catch (err) {
    if (
      effectiveRuntime === "pool"
      && allowFallback
      && CONFIG.fallbackOnPoolFailure
      && isPoolTransportFault(err)
    ) {
      traceError("run_turn.pool_failure_fallback", err, { endpoint, options, effectiveRuntime });
      const obs = observations.get(options);
      if (obs) {
        obs.debug("pool.fallback");
        obs.record.runtime = "pool → oneshot";
      }
      recordFallback("pool_failure");
      incCounter("codex_proxy_errors_total", { endpoint, model: options.model, runtime: "pool" });
      const fallbackResult = await runTurnOnce(prompt, options, "oneshot", deltaCallback, signal, undefined, notificationCallback, imageUrls);
      trace("run_turn.fallback_result", { endpoint, fallbackRuntime: "oneshot", result: fallbackResult });
      return fallbackResult;
    }
    traceError("run_turn.error", err, { endpoint, effectiveRuntime, options });
    throw err;
  }
}

async function runTurnOnce(
  prompt: string,
  options: CodexSubprocessOptions,
  runtime: RuntimeMode,
  deltaCallback?: DeltaCallback,
  signal?: AbortSignal,
  stickySession?: StickySessionRunOptions,
  notificationCallback?: NotificationCallback,
  imageUrls?: string[],
): Promise<TurnResult> {
  trace("run_turn_once.enter", { runtime, stickySession, options, prompt, imageUrls, streaming: Boolean(deltaCallback), signalAborted: signal?.aborted });
  if (signal?.aborted) throw new CodexProxyError("client_closed", "client_closed");
  if (stickySession) {
    trace("run_turn_once.sticky.dispatch", { stickySession, options });
    const turn = GLOBAL_CODEX_SESSIONS.runTurn(stickySession, prompt, options, deltaCallback, notificationCallback, imageUrls);
    return await withAbort(turn, signal, () => {
      trace("run_turn_once.sticky.abort", { stickySession, options });
      GLOBAL_CODEX_SESSIONS.abortSession(stickySession, options);
    });
  }

  if (runtime === "oneshot") {
    const subprocess = new ObservedWorker();
    try {
      trace("run_turn_once.oneshot.start", { options });
      await subprocess.start(options);
      if (signal?.aborted) throw new CodexProxyError("client_closed", "client_closed");
      trace("run_turn_once.oneshot.started", { options });
      const turn = deltaCallback
        ? subprocess.submitTurnStreaming(prompt, options, deltaCallback, notificationCallback, imageUrls)
        : subprocess.submitTurn(prompt, options, deltaCallback, notificationCallback, imageUrls);
      const result = await withAbort(turn, signal, () => {
        trace("run_turn_once.oneshot.abort", { options });
        subprocess.kill("SIGTERM", "killed");
      });
      trace("run_turn_once.oneshot.result", { result });
      return result;
    } finally {
      trace("run_turn_once.oneshot.finally_kill", { options });
      subprocess.kill();
    }
  }

  let lease: PoolLease<CodexSubprocess> | null = null;
  try {
    trace("run_turn_once.pool.acquire", { options });
    lease = await GLOBAL_CODEX_POOL.acquire(options);
    if (signal?.aborted) {
      GLOBAL_CODEX_POOL.release(lease, true);
      lease = null;
      throw new CodexProxyError("client_closed", "client_closed");
    }
    trace("run_turn_once.pool.acquired", { lease: { key: lease.key, warm: lease.warm }, options });
    const turn = deltaCallback
      ? lease.worker.submitTurnStreaming(prompt, options, deltaCallback, notificationCallback, imageUrls)
      : lease.worker.submitTurn(prompt, options, deltaCallback, notificationCallback, imageUrls);
    const result = await withAbort(turn, signal, () => {
      trace("run_turn_once.pool.abort", { lease: lease ? { key: lease.key, warm: lease.warm } : null });
      lease?.worker.kill("SIGTERM", "killed");
    });
    trace("run_turn_once.pool.result", { lease: { key: lease.key, warm: lease.warm }, result });
    GLOBAL_CODEX_POOL.release(lease, true);
    lease = null;
    return result;
  } catch (err) {
    traceError("run_turn_once.pool.error", err, { lease: lease ? { key: lease.key, warm: lease.warm } : null, options });
    if (lease) GLOBAL_CODEX_POOL.release(lease, false);
    throw err;
  }
}

function withAbort<T>(operation: Promise<T>, signal: AbortSignal | undefined, onAbort: () => void): Promise<T> {
  trace("with_abort.enter", { hasSignal: Boolean(signal), aborted: signal?.aborted });
  if (!signal) return operation;
  if (signal.aborted) {
    trace("with_abort.already_aborted");
    onAbort();
    return Promise.reject(new CodexProxyError("client_closed", "client_closed"));
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      trace("with_abort.abort_event");
      onAbort();
      reject(new CodexProxyError("client_closed", "client_closed"));
    };
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", abort);
        reject(err);
      },
    );
  });
}
