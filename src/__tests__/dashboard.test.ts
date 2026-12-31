import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { CONFIG } from "../server/config.js";
import { Dashboard, loopbackHost } from "../server/dashboard.js";
import { createApp } from "../server/index.js";
import { CodexSubprocess, type CodexSubprocessOptions } from "../subprocess/manager.js";
import { CodexProxyError } from "../server/errors.js";

const key = randomBytes(32).toString("hex");
process.env.CODEX_PROXY_API_KEY = key;
CONFIG.runtime = "oneshot";
CONFIG.cors = true;
CONFIG.defaultEffort = "low";
const defaults = { model: "gpt-5.5", effort: "high" as const };
const response = {
  text: "private-reply", finishReason: "stop",
  usage: { totalTokens: 25, inputTokens: 20, outputTokens: 5, cachedInputTokens: 0, reasoningOutputTokens: 1 },
};

interface Options {
  token?: string;
  host?: string;
  origin?: string;
  peer?: string;
  body?: unknown;
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "codex-panel-"));
  const file = join(dir, "settings.json");
  const dashboard = new Dashboard(file);
  t.after(async () => {
    await dashboard.journal.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const app = createApp({}, dashboard);
  // Same HTTP parser and middleware as the standalone server, without TCP.
  async function request(url: string, opts: Options = {}) {
    const server = createServer((req, res) => {
      res.once("finish", () => socket.end());
      app(req, res);
    });
    const chunks: Buffer[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _, done) { chunks.push(Buffer.from(chunk)); done(); },
    });
    Object.defineProperty(socket, "remoteAddress", { value: opts.peer ?? "127.0.0.1" });
    const output = new Promise<string>((resolve, reject) => {
      socket.once("finish", () => resolve(Buffer.concat(chunks).toString()));
      socket.once("error", reject);
    });
    const token = opts.token ?? key;
    const body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) ?? "";
    server.emit("connection", socket);
    socket.push([
      (body ? "POST " : "GET ") + url + " HTTP/1.1",
      "Host: " + (opts.host ?? "127.0.0.1:3466"), "Connection: close",
      "User-Agent: Java-http-client/17.0.9",
      ...(token ? ["Authorization: Bearer " + token] : []),
      ...(opts.origin ? ["Origin: " + opts.origin] : []),
      "Content-Type: application/json", "Content-Length: " + Buffer.byteLength(body),
      "", body,
    ].join("\r\n"));
    const raw = await output;
    await new Promise(resolve => setImmediate(resolve));
    const split = raw.indexOf("\r\n\r\n");
    const text = raw.slice(split + 4);
    return { status: Number(raw.split(" ")[1]), headers: raw.slice(0, split), text, json: () => JSON.parse(text) };
  }
  return { request, dashboard, file };
}

test("public UI files contain no key and enforce browser isolation", async t => {
  const { request } = fixture(t);
  for (const url of ["/", "/ui.js", "/logs.js", "/ui.css"]) {
    const r = await request(url, { token: "" });
    assert.equal(r.status, 200);
    assert.match(r.headers, /Content-Security-Policy: .*frame-ancestors 'none'/i);
    assert.match(r.headers, /Cache-Control: no-store/i);
    assert.ok(!r.text.includes(key));
    assert.doesNotMatch(r.text, /sessionStorage|innerHTML/);
    if (url !== "/ui.js") assert.doesNotMatch(r.text, /localStorage/);
    if (url === "/") assert.match(r.text, /Настройки модели/);
  }
  for (const url of ["/README.md", "/admin/status", "/admin/settings", "/admin/test", "/admin/models/refresh"]) {
    const body = url === "/admin/status" || url === "/README.md" ? undefined : "{";
    assert.equal((await request(url, { token: "", body })).status, 401);
  }
});

test("reject non-loopback binds, external hosts, peers and foreign origins even with CORS enabled", async t => {
  const { request } = fixture(t);
  for (const name of ["0.0.0.0", "::", "example.com", "192.168.1.1"]) assert.throws(() => loopbackHost(name));
  assert.equal(loopbackHost("localhost"), "127.0.0.1");
  assert.equal(loopbackHost("::1"), "::1");
  for (const opts of [{ peer: "10.1.2.3" }, { host: "example.com:3466" }, { origin: "http://localhost:3000" }, { origin: "null" }]) {
    assert.equal((await request("/", opts)).status, 403);
    assert.equal((await request("/admin/settings", { ...opts, body: defaults })).status, 403);
  }
  assert.equal((await request("/admin/status", { origin: "http://127.0.0.1:3466" })).status, 200);
  assert.equal((await request("/health", { origin: "http://localhost:3000" })).status, 200);
});

test("refresh bypasses cached discovery and validates the selected model and effort", async t => {
  const { request, file } = fixture(t);
  const proto = CodexSubprocess.prototype;
  t.mock.method(proto, "start", async () => ({}));
  let calls = 0;
  t.mock.method(proto, "listModels", async () => {
    if (++calls > 1) throw new Error("offline");
    return { data: [{ id: "discovered", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] };
  });
  const first = await request("/v1/models");
  assert.match(first.headers, /Models-Source: codex/i);
  assert.deepEqual(first.json().data[0].supported_reasoning_efforts, ["high"]);
  await request("/models");
  assert.equal(calls, 1);
  const stale = await request("/admin/models/refresh", { body: {} });
  assert.match(stale.headers, /Models-Source: stale/i);
  assert.equal(calls, 2);
  assert.equal((await request("/admin/status")).json().codex.ok, false);
  const valid = { model: "discovered", effort: "high" };
  for (const body of [{ ...valid, model: "unlisted" }, { ...valid, effort: "low" }, { ...valid, effort: "bad" }, { ...valid, key }, {}]) {
    assert.equal((await request("/admin/settings", { body })).status, 400);
  }
  assert.equal((await request("/admin/settings", { body: valid })).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), valid);
  assert.deepEqual(new Dashboard(file).defaults, valid);
});

test("invalid settings fall back safely and failed writes do not activate a new selection", async t => {
  const { request, file, dashboard } = fixture(t);
  const before = dashboard.defaults;
  writeFileSync(file, "invalid " + key);
  const restored = new Dashboard(file);
  assert.equal(restored.snapshot().loadFailed, true);
  assert.deepEqual(restored.defaults, before);
  rmSync(file);
  mkdirSync(file);
  const r = await request("/admin/settings", { body: defaults });
  assert.equal(r.status, 500);
  assert.deepEqual(dashboard.defaults, before);
  assert.ok(!r.text.includes(file));
});

test("live defaults, auto and per-request overrides work for both APIs and both transports", async t => {
  const { request, file } = fixture(t);
  const calls: unknown[] = [];
  const proto = CodexSubprocess.prototype;
  t.mock.method(proto, "start", async () => ({}));
  const run = async (_prompt: string, opts: CodexSubprocessOptions) => {
    calls.push([opts.model, opts.effort]);
    return { ...response };
  };
  t.mock.method(proto, "submitTurn", run);
  t.mock.method(proto, "submitTurnStreaming", run);
  const chat = { messages: [{ role: "user", content: "private-input" }] };
  const responses = { input: "private-input" };
  assert.equal((await request("/admin/settings", { body: defaults })).status, 200);
  for (const stream of [false, true]) {
    assert.equal((await request("/v1/chat/completions", { body: { ...chat, stream } })).status, 200);
    assert.equal((await request("/v1/responses", { body: { ...responses, stream } })).status, 200);
  }
  await request("/chat/completions", { body: { ...chat, model: "custom", reasoning_effort: "medium" } });
  await request("/responses", { body: { ...responses, model: "private-model", reasoning: { effort: "low" } } });
  await request("/admin/settings", { body: { ...defaults, effort: null } });
  await request("/v1/responses", { body: responses });
  assert.equal(new Dashboard(file).defaults.effort, undefined);
  assert.deepEqual(calls, [
    ...Array(4).fill([defaults.model, "high"]), ["custom", "medium"], ["private-model", "low"], [defaults.model, undefined],
  ]);
  const r = await request("/admin/status");
  assert.doesNotMatch(r.text, /private-/);
  assert.ok(!r.text.includes(key));
  assert.equal(r.json().recent[1].model, "other");
  assert.deepEqual(r.json().totals, { requests: 7, errors: 0, tokens: 175, input: 140, output: 35, estimated: 0 });
});

test("model test checks unsaved settings and does not return the answer or run on status polls", async t => {
  const { request, dashboard } = fixture(t);
  const before = dashboard.defaults;
  const proto = CodexSubprocess.prototype;
  const start = t.mock.method(proto, "start", async () => ({}));
  t.mock.method(proto, "submitTurn", async (_prompt: string, opts: CodexSubprocessOptions) => {
    assert.equal(opts.model, defaults.model);
    assert.equal(opts.effort, defaults.effort);
    return { ...response, usage: null };
  });
  const result = await request("/admin/test", { body: defaults });
  assert.equal(result.status, 200);
  assert.doesNotMatch(result.text, /private-reply/);
  assert.deepEqual(dashboard.defaults, before);
  await request("/admin/status");
  const state = (await request("/admin/status")).json();
  assert.equal(state.codex.ok, true);
  assert.equal(state.totals.estimated, 1);
  assert.equal(state.recent[0].endpoint, "test");
  assert.equal(start.mock.callCount(), 1);
});

test("bounded history includes malformed input and late SSE failures without raw errors", async t => {
  const { request } = fixture(t);
  const proto = CodexSubprocess.prototype;
  t.mock.method(proto, "start", async () => ({}));
  const fail = async () => { throw new CodexProxyError("timeout", "private-error"); };
  t.mock.method(proto, "submitTurnStreaming", fail);
  t.mock.method(proto, "submitTurn", fail);
  for (let i = 0; i < 30; i++) await request("/v1/responses", { body: "{private-input" });
  assert.equal((await request("/admin/test", { body: defaults })).status, 503);
  const stream = await request("/responses", { body: { input: "private-input", stream: true } });
  assert.equal(stream.status, 200);
  assert.match(stream.text, /codex_timeout/);
  const r = await request("/admin/status");
  assert.doesNotMatch(r.text, /private-/);
  const state = r.json();
  assert.equal(state.recent.length, 30);
  assert.equal(state.recent[0].error, "codex_timeout");
  assert.equal(state.recent[1].error, "codex_timeout");
  assert.equal(state.recent[2].error, "HTTP 400");
  assert.equal(state.totals.errors, 32);
  assert.equal(state.totals.requests, 32);
});

test("journal requires same-origin auth and keeps searchable, masked JSON outside status", async t => {
  const {request} = fixture(t);
  for (const path of ["search","level","clear","export","some-id"]) {
    const body = path === "some-id" ? undefined : {};
    assert.equal((await request("/admin/logs/"+path,{token:"",body})).status,401);
    assert.equal((await request("/admin/logs/"+path,{origin:"http://localhost:3000",body})).status,403);
  }
  const proto = CodexSubprocess.prototype;
  t.mock.method(proto, "start", async () => ({}));
  t.mock.method(proto, "submitTurn", async () => ({...response, text:"result " + key}));
  const r = await request("/v1/chat/completions",{body:{
    messages:[{role:"user",content:"Режиссёр: пример " + key + " Bearer test-secret"}],
    api_key:"other-token", nested:{password:"private-pass"}, max_tokens:512,
  }});
  const id = /X-Codex-Proxy-Log-Id: ([a-f0-9-]+)/i.exec(r.headers)![1];
  const list = await request("/admin/logs/search",{body:{q:"РЕЖИССЁР",status:"ok",type:"chat"}});
  assert.equal(list.json().items[0].id,id);
  assert.doesNotMatch(list.text,/пример|result /);
  const detail = await request("/admin/logs/"+id);
  assert.equal(detail.status,200);
  assert.equal(detail.json().client,"Java-http-client/17.0.9");
  assert.equal(detail.json().maxTokens,512);
  assert.equal(detail.json().redacted,true);
  assert.match(detail.text,/пример/);
  assert.match(detail.text,/result /);
  for (const str of [detail.text,(await request("/admin/logs/export",{body:{}})).text]) {
    assert.ok(!str.includes(key));
    assert.doesNotMatch(str,/test-secret|other-token|private-pass/);
    assert.match(str,/REDACTED/);
  }
  assert.doesNotMatch((await request("/admin/status")).text,/пример|result /);
  assert.equal((await request("/admin/logs/search",{body:{status:"error"}})).json().items.length,0);
  assert.equal((await request("/admin/logs/clear",{body:{}})).status,400);
  assert.equal((await request("/admin/logs/clear",{body:{confirm:true}})).status,200);
  assert.equal((await request("/admin/logs/"+id)).status,404);
});

test("debug captures each worker stage, TTFT and normalized names, never raw notifications", async t => {
  const {request} = fixture(t);
  const proto = CodexSubprocess.prototype;
  t.mock.method(proto, "start", async () => ({}));
  t.mock.method(proto, "write" as any, function (this: CodexSubprocess, msg: any) {
    const threadId = "test-thread";
    this["handleMessage"]({jsonrpc:"2.0",id:msg.id,result:{thread:{id:threadId},turn:{id:"t"}}});
    if (msg.method !== "turn/start") return;
    const send = (method:string, data = {}) => this["handleMessage"]({jsonrpc:"2.0",method,params:{threadId,...data}});
    send("turn/started",{internal:"private-event"});
    send("item/agentMessage/delta",{delta:"hello"});
    send("turn/completed",{turn:{id:"t",status:"completed"}});
  });
  assert.equal((await request("/admin/logs/level",{body:{level:"DEBUG"}})).status,200);
  const output = await request("/v1/responses",{body:{input:"ask",stream:true}});
  assert.equal(output.status,200);
  const id = (await request("/admin/logs/search",{body:{}})).json().items[0].id;
  const detail = await request("/admin/logs/"+id);
  const data = detail.json();
  assert.equal(data.response.output_text,"hello");
  assert.equal(typeof data.ttft,"number");
  assert.ok(data.events.some((e:any)=>e.event==="turn/started"));
  assert.doesNotMatch(detail.text,/private-event/);
  assert.deepEqual(data.timeline.map((s:any)=>s.phase),["received","validated","queued","worker_start","thread_start","turn_start",
    "waiting_for_first_token","generating","sending_response","completed"]);
});

test("journal detects socket reset before first token and retains the matching request", async t => {
  const {dashboard} = fixture(t);
  const app = createApp({}, dashboard);
  const socket = new Duplex({read(){},write(_,__,cb){cb();}});
  const server = createServer(app);
  const proto = CodexSubprocess.prototype;
  t.mock.method(proto, "start", async () => ({}));
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(proto, "submitTurn", async () => {
    release();
    return new Promise(resolve => socket.once("close",()=>resolve({...response})));
  });
  server.emit("connection",socket);
  const body = JSON.stringify({messages:[{role:"user",content:"clip-123"}]});
  socket.push(["POST /v1/chat/completions HTTP/1.1","Host: localhost","Authorization: Bearer "+key,
    "Content-Type: application/json","Content-Length: "+Buffer.byteLength(body),"",body].join("\r\n"));
  await waiting;
  const active = dashboard.journal.snapshot().active;
  assert.equal(active.length,1);
  socket.destroy(Object.assign(new Error("not for logs"),{code:"ECONNRESET"}));
  await new Promise(resolve => setImmediate(resolve));
  await dashboard.journal.flush();
  const records = [];
  for await (const row of dashboard.journal.read()) records.push(row);
  assert.equal(records.length,1);
  assert.equal(records[0].id,active[0].id);
  assert.equal(records[0].socketError,"ECONNRESET");
  assert.equal(records[0].error,"connection_reset");
  assert.equal(records[0].ttft,undefined);
  assert.match(JSON.stringify(records[0].request),/clip-123/);
  assert.doesNotMatch(JSON.stringify(records),/not for logs/);
  assert.equal(dashboard.journal.snapshot().active.length,0);
});
