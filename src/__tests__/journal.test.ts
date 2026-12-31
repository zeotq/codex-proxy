import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Journal, type LogRecord } from "../server/journal.js";

function fixture(t: TestContext, capacity?: number) {
  const root = mkdtempSync(join(tmpdir(),"codex-logs-"));
  const logs = join(root,"logs");
  let now = Date.UTC(2026,11,20);
  const journal = new Journal(root,"FULL",capacity,()=>now);
  t.after(async () => {
    await journal.stop();
    rmSync(root,{recursive:true,force:true});
  });
  function add(text: string, error: string | null = null, durationMs = 10) {
    const row: LogRecord = {
      id: randomUUID(), at: now, level: journal.level, timestamp: new Date(now).toISOString(),
      model:"gpt-6-luna", effort:"low", durationMs, endpoint:"chat", error, tokens:1,
      phase:error ? "generating" : "completed", timeline:[],
    };
    journal.finish(row,journal.begin(row),{text},{text:"output"});
    return row.id;
  }
  async function rows(filter = {}) {
    const list = [];
    for await (const r of journal.read(filter)) list.push(r);
    return list;
  }
  return {journal, root, logs, add, rows, advance: () => { now += 86_400_000; }};
}

test("all logging levels persist independently of model defaults and respect privacy", async t => {
  const {root, journal, add, rows} = fixture(t);
  for (const mode of ["BASIC","ERRORS","FULL","DEBUG","OFF"] as const) {
    await journal.configure(mode);
    assert.equal(new Journal(root).level,mode);
    const ok = add("input");
    const fail = add("failed input","client_closed");
    const results = await rows();
    const success = results.find(item=>item.id===ok);
    const failure = results.find(item=>item.id===fail);
    assert.equal(!!success,mode !== "OFF");
    assert.equal(!!failure,mode !== "OFF");
    assert.equal(!!success?.request,["FULL","DEBUG"].includes(mode));
    assert.equal(!!failure?.response,["ERRORS","FULL","DEBUG"].includes(mode));
  }
  assert.equal((await rows({error:"client_closed"})).length,4);
  assert.equal((await rows({q:"failed input"})).length,3);
  assert.equal(journal.snapshot().stats.success,50);
  assert.equal(journal.snapshot().stats.errors.client_closed,5);
});

test("daily rotation keeps seven UTC dates, trims size and preserves unrelated files", async t => {
  const {journal, logs, add, rows, advance} = fixture(t,10_000);
  for (let i=0;i<8;i++) { advance(); add("day "+i); await journal.flush(); }
  assert.equal((await rows()).length,7);
  assert.equal((await rows({date:"2026-12-21"})).length,0);
  assert.equal((await rows({date:"2026-12-22"})).length,1);
  writeFileSync(join(logs,"keep.txt"),"unrelated");
  const latest = [];
  for (let i=0;i<22;i++) latest.unshift(add("x".repeat(650)));
  const ids = (await rows()).map(r=>r.id);
  assert.ok(ids.length > 1 && ids.length < 22);
  assert.deepEqual(ids,latest.slice(0,ids.length));
  const size = readdirSync(logs).reduce((n,f)=>n+statSync(join(logs,f)).size,0);
  assert.ok(size <= 10_000);
  await journal.clear();
  assert.deepEqual(readdirSync(logs),["keep.txt"]);
});

test("reverse reader handles split UTF-8 and an interrupted last line", async t => {
  const {journal,logs,add,rows} = fixture(t);
  const text = "Привет 🌍".repeat(19000);
  add(text);
  await journal.flush();
  const file = join(logs,readdirSync(logs)[0]);
  writeFileSync(file,readFileSync(file,"utf8") + '{"bad":');
  add("after restart");
  assert.deepEqual((await rows()).map(r=>r.request),[{text:"after restart"},{text}]);
});

test("file system errors never reject generation and are visible in status", async t => {
  const {journal,logs,add} = fixture(t);
  writeFileSync(logs,"occupied");
  add("prompt");
  await journal.flush();
  assert.equal(journal.snapshot().failed,true);
  assert.equal(journal.snapshot().dropped,1);
});

test("latency percentiles use nearest rank and only count measured first tokens", async t => {
  const {journal,add} = fixture(t);
  await journal.configure("OFF");
  for (let i=1;i<=100;i++) add("x",null,i);
  const s = journal.snapshot().stats;
  assert.deepEqual([s.mean,s.p50,s.p95,s.p99,s.ttft,s.speed],[50.5,50,95,99,null,null]);
});
