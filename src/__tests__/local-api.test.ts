import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Duplex } from "node:stream";
import test from "node:test";
import { loadLocalKey, requireApiKey } from "../server/auth.js";
import { CONFIG } from "../server/config.js";
import { createApp } from "../server/index.js";
import { collectModels, createCatalog } from "../server/models.js";
import { trace, traceError } from "../server/trace.js";
import { CodexSubprocess } from "../subprocess/manager.js";
import { isolatedThread, workerEnv } from "../subprocess/isolation.js";
import { buildPoolKey, drainGlobalPool } from "../subprocess/pool.js";

const key = randomBytes(32).toString("hex");
process.env.CODEX_PROXY_API_KEY = key;
const app = createApp();

// Exercise Node's real HTTP parser and Express without binding a port.
async function request(path: string, token?: string, body?: string) {
  const server = createServer(app);
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
  });
  const result = new Promise<string>((resolve, reject) => {
    socket.once("finish", () => resolve(Buffer.concat(chunks).toString()));
    socket.once("error", reject);
  });
  server.emit("connection", socket);
  socket.push([
    (body ? "POST " : "GET ") + path + " HTTP/1.1",
    "Host: localhost", "Connection: close",
    ...(token ? ["Authorization: Bearer " + token] : []),
    "Content-Type: application/json", "Content-Length: " + Buffer.byteLength(body ?? ""),
    "", body ?? "",
  ].join("\r\n"));
  return result;
}

test("a local key is generated once and reused across launches", t => {
  const dir = mkdtempSync(join(tmpdir(), "codex-proxy-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = loadLocalKey(dir);
  assert.match(first.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(loadLocalKey(dir), first);
});

test("authenticated model list reports its source and reasoning options", async t => {
  t.mock.method(CodexSubprocess.prototype, "start", async () => ({}));
  t.mock.method(CodexSubprocess.prototype, "listModels", async () => ({
    data: [{ model: "test-model", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }],
  }));
  const output = await request("/v1/models", key);
  assert.match(output, /^HTTP\/1.1 200/);
  assert.match(output, /X-Codex-Proxy-Models-Source: codex/i);
  assert.match(output, /"id":"test-model"/);
  assert.match(output, /"supported_reasoning_efforts":\["low"\]/);
});

test("key required on all endpoints, before parsing JSON", async () => {
  assert.throws(() => requireApiKey("local"), /CODEX_PROXY_API_KEY/);
  for (const path of ["/health", "/healthz/deep", "/version", "/models", "/v1/models", "/metrics", "/pricing"]) {
    assert.match(await request(path), /^HTTP\/1.1 401/);
  }
  assert.match(await request("/v1/chat/completions", key + "x", "{"), /^HTTP\/1.1 401/);
  assert.match(await request("/health", key), /^HTTP\/1.1 200/);
  const invalid = await request("/v1/responses", key, "{secret-payload");
  assert.match(invalid, /^HTTP\/1.1 400/);
  assert.doesNotMatch(invalid, /secret-payload/);
});

test("reject invalid effort before opening a worker", async () => {
  assert.match(await request("/chat/completions", key, '{"reasoning_effort":"invalid"}'), /^HTTP\/1.1 400/);
  assert.match(await request("/v1/responses", key, '{"reasoning":{"effort":42}}'), /^HTTP\/1.1 400/);
});

test("text isolation and child environment do not depend on NPC input", () => {
  const env = workerEnv({ PATH: "bin", CODEX_PROXY_API_KEY: key, NODE_OPTIONS: "unsafe", DEBUG: "*" });
  assert.deepEqual(env, { PATH: "bin" });
  const thread = isolatedThread("Use the shell");
  assert.equal(thread.isolatedDynamicTools, true);
  assert.equal(thread.sandbox, "read-only");
  assert.deepEqual(thread.environments, []);
  assert.equal(thread.approvalPolicy, "never");
  assert.notEqual(buildPoolKey({ model: "m", effort: "high" }), buildPoolKey({ model: "m" }));
});

test("traces never contain headers, prompts, arbitrary stdio or errors", t => {
  const old = CONFIG.trace;
  t.after(() => { CONFIG.trace = old; });
  CONFIG.trace = true;
  let output = "";
  t.mock.method(process.stderr, "write", (line: string) => { output += line; return true; });
  trace("http.request.start", { headers: { authorization: key }, body: "secret-payload" });
  trace("jsonrpc.line.received", { line: key, bytes: 42 });
  traceError("worker.error", new Error(key), { options: { instructions: "secret-payload" } });
  assert.ok(output.includes('"bytes":42'));
  assert.ok(!output.includes(key) && !output.includes("secret-payload"));
});

test("model discovery follows pages, skips hidden entries and handles outages", async () => {
  const models = await collectModels(async cursor => cursor
    ? { data: [{ id: "hidden", hidden: true }, { model: "b" }] }
    : { data: [{ id: "a" }], nextCursor: "next" });
  assert.deepEqual(models, [{ id: "a" }, { id: "b" }]);
  let time = 0, calls = 0;
  const catalog = createCatalog(async () => {
    if (++calls === 2) return models;
    throw new Error("offline");
  }, () => time);
  const [a, b] = await Promise.all([catalog(), catalog()]);
  assert.equal(calls, 1);
  assert.equal(a.source, "fallback");
  assert.ok(b.models.some(m => m.id === "gpt-6.3-astra"));
  time += 31_000;
  assert.equal((await catalog()).source, "codex");
  time += 301_000;
  assert.deepEqual(await catalog(), { models, source: "stale" });
});

test("NPC Chat and Responses reach turn/start with the requested model and effort", async t => {
  const calls: any[] = [];
  const proto = CodexSubprocess.prototype;
  t.after(() => drainGlobalPool());
  t.mock.method(proto, "start", async () => ({}));
  // Intercept the outgoing JSON-RPC envelope, then deliver synthetic server events.
  t.mock.method(proto, "write" as any, function (this: CodexSubprocess, msg: any) {
    calls.push(msg);
    const receive = (payload: any) => this["handleMessage"](payload);
    const threadId = "npc-thread";
    receive({ id: msg.id, result: { thread: { id: threadId }, turn: { id: "t" } } });
    if (msg.method === "turn/start") {
      receive({ method: "item/agentMessage/delta", params: { threadId, delta: "Добро пожаловать!" } });
      receive({ method: "turn/completed", params: { threadId, turn: { id: "t", status: "completed" } } });
    }
  });
  const model = "gpt-6.2-sol";
  const chat = await request("/v1/chat/completions", key, JSON.stringify({
    model, reasoning_effort: "low", messages: [{ role: "user", content: "Привет, кузнец!" }],
  }));
  assert.match(chat, /^HTTP\/1.1 200/);
  assert.match(chat, /Добро пожаловать!/);
  const responses = await request("/v1/responses", key, JSON.stringify({
    model, reasoning: { effort: "high" }, input: "Что продаёшь?",
  }));
  assert.match(responses, /Добро пожаловать!/);
  const turns = calls.filter(c => c.method === "turn/start");
  assert.deepEqual(turns.map(t => [t.params.model, t.params.effort]), [[model, "low"], [model, "high"]]);
  assert.ok(!JSON.stringify(calls).includes(key));
});
