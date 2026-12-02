// fix-search-server-blocking — non-blocking execution tests (tasks 2.1-2.3).
// All fixtures are in-memory fakes; no real host, no real rg required (runRg
// takes an injectable spawn). The worker cases spawn REAL worker_threads
// workers against the fixed bundled source. Fixture keys use node:path join
// so they match the walker's join()/resolve()-produced paths on every
// platform (win32 backslashes included).
import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { authorizedSearch, jsGrep, SearchStopped } from "../src/search-authorized.ts"
import { createScanLimiter, acquireEngineSlot, releaseEngineSlot, ENGINE_GLOBAL_LIMIT, SEARCH_SCAN_CONCURRENCY, SEARCH_PROCESS_SCAN_BUDGET } from "../src/search-pool.ts"
import { JsGrepEngine } from "../src/search-worker.ts"
import { runRg, readBounded, createByteLineSplitter } from "../src/search-engine.ts"
import { strictGlobToRegExp } from "../src/search-js.ts"
import { resolveRgBinaryAsync } from "../src/search-core.ts"
import { EventEmitter } from "node:events"

const invocation = { sessionID: "ses_test", agent: "build", messageID: "msg_test", id: "call_test" }

// ---------------------------------------------------------------------------
// In-memory async fs fixture (fs/promises shape over the sync fake tree)
// ---------------------------------------------------------------------------

function asyncFsFixture(mode = "allow") {
  const root = join("C:", "fixture", "worktree")
  const external = join("C:", "fixture", "external")
  const dirs = new Map([
    [root, [".git", "real", "outside"]],
    [join(root, ".git"), []],
    [join(root, "real"), ["a.txt", "b.txt"]],
    [external, []],
  ])
  const files = new Map([
    [join(root, "real", "a.txt"), "alpha match here\nbeta\n"],
    [join(root, "real", "b.txt"), "gamma\nmatch two\n"],
  ])
  const links = new Map([[join(root, "outside"), external]])
  const events = []
  const seams = {
    async stat(p) {
      if (links.has(p)) return { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true, size: 0 }
      if (dirs.has(p)) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }
      if (files.has(p)) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: files.get(p).length }
      const e = new Error("missing"); e.code = "ENOENT"; throw e
    },
    async realpath(p) { return links.get(p) ?? p },
    async list(p) { events.push(["list", p]); return dirs.get(p) ?? [] },
    async read(p) {
      events.push(["read", p])
      if (p.startsWith(external) && mode === "deny") throw Object.assign(new Error("denied"), { name: "ToolError" })
      const content = files.get(p)
      if (content === undefined) { const e = new Error("missing"); e.code = "ENOENT"; throw e }
      return Buffer.from(content, "utf8")
    },
    async assert(req) {
      events.push(["assert", req.action])
      if (req.action === "external_directory" && mode === "deny") throw Object.assign(new Error("denied"), { name: "ToolError" })
    },
  }
  return { seams, events, root, external, files }
}

test("async seams: traversal, grep matches, and output stay on the established contract", async () => {
  const { seams, root } = asyncFsFixture()
  const res = await authorizedSearch("grep", { pattern: "match", literal: true }, invocation, root, root, { ...seams, grep: (bytes, input) => jsGrep(bytes, input) })
  assert.match(res.content, /Found 2 matches/)
  assert.equal(res.output.length, 2)
  assert.deepEqual(res.output.map(m => m.entry.path), [join("real", "a.txt"), join("real", "b.txt")])
  assert.match(res.content, /\(forge search: ripgrep\)/)
})

test("async seams: engine skip disclosures reach the result content (one notice channel)", async () => {
  const { seams, root } = asyncFsFixture()
  const res = await authorizedSearch("grep", { pattern: "match", literal: true }, invocation, root, root, {
    ...seams,
    grep: async (bytes, input, onNotice) => {
      onNotice?.("(js engine: isolated worker unavailable — file skipped to keep the server loop responsive)")
      return []
    },
    engine: () => "builtin-js",
  })
  assert.match(res.content, /file skipped to keep the server loop responsive/, "skip disclosure is visible in the result")
  assert.match(res.content, /\(forge search: builtin-js\)/)
  assert.match(res.content, /No matches found/)
})

test("async seams: cancellation mid-walk stops reads and settles as SearchStopped (never success)", async () => {
  const { seams, root } = asyncFsFixture()
  const controller = new AbortController()
  let reads = 0
  const guarded = { ...seams, read: async p => { if (++reads === 1) controller.abort(); return seams.read(p) } }
  const run = authorizedSearch("grep", { pattern: "match", literal: true }, invocation, root, root, { ...guarded, signal: controller.signal })
  await assert.rejects(run, error => error instanceof SearchStopped && error.kind === "aborted")
  assert.equal(reads, 1, "no read may follow the delivered abort")
})

test("async seams: a signal aborted before the walk performs no reads at all", async () => {
  const { seams, root, events } = asyncFsFixture()
  const controller = new AbortController()
  controller.abort()
  const run = authorizedSearch("grep", { pattern: "match", literal: true }, invocation, root, root, { ...seams, signal: controller.signal })
  await assert.rejects(run, error => error instanceof SearchStopped)
  assert.ok(!events.some(([kind]) => kind === "read"))
})

test("async seams: a pending permission assert followed by abort performs no late reads", async () => {
  const { seams, root, events } = asyncFsFixture()
  const controller = new AbortController()
  const gated = {
    ...seams,
    assert: async req => {
      // Simulate a slow host ask: the abort lands while it is pending.
      await new Promise(r => setTimeout(r, 20))
      controller.abort()
      return seams.assert(req)
    },
  }
  const run = authorizedSearch("grep", { pattern: "match", literal: true }, invocation, join(root, "outside"), root, { ...gated, signal: controller.signal, globalIgnore: undefined })
  await assert.rejects(run, error => error instanceof SearchStopped, "an ask resolved after abort must not flow into reads")
  assert.ok(!events.some(([kind]) => kind === "read"), "no read after the abort delivered during a pending permission ask")
})

test("async pool: per-call cap and process-wide budget hold under load", async () => {
  const perCall = 2, processWide = 3
  const limiterA = createScanLimiter(perCall, processWide)
  const limiterB = createScanLimiter(perCall, processWide)
  const counterA = { n: 0 }, counterB = { n: 0 }
  let maxA = 0, maxTotal = 0
  const sample = () => { maxTotal = Math.max(maxTotal, counterA.n + counterB.n) }
  const jobA = async () => {
    counterA.n++
    maxA = Math.max(maxA, counterA.n)
    sample()
    await new Promise(r => setTimeout(r, 5))
    counterA.n--
  }
  const jobB = async () => {
    counterB.n++
    sample()
    await new Promise(r => setTimeout(r, 5))
    counterB.n--
  }
  const jobs = []
  for (let i = 0; i < 10; i++) jobs.push(limiterA.run(jobA))
  for (let i = 0; i < 10; i++) jobs.push(limiterB.run(jobB))
  await Promise.all([...jobs, limiterA.drain(), limiterB.drain()])
  assert.ok(maxA <= perCall, `per-call cap respected (max ${maxA})`)
  assert.ok(maxTotal <= processWide, `process-wide budget respected across limiters (max ${maxTotal})`)
  assert.equal(SEARCH_SCAN_CONCURRENCY, 4)
  assert.equal(SEARCH_PROCESS_SCAN_BUDGET, 32)
})

test("async pool: a job error rejects its own run() (query-error semantics preserved) and siblings still settle", async () => {
  const limiter = createScanLimiter(2, 4)
  const results = []
  const boom = limiter.run(async () => { throw new Error("Invalid regular expression") })
  const siblings = []
  for (let i = 0; i < 4; i++) siblings.push(limiter.run(async () => { await new Promise(r => setTimeout(r, 2)); results.push(i) }))
  await assert.rejects(boom, /Invalid regular expression/)
  await Promise.all(siblings)
  await limiter.drain()
  assert.equal(results.length, 4, "siblings ran")
})

test("async pool: stop() flushes queued jobs so drain() cannot hang", async () => {
  const limiter = createScanLimiter(1, 1)
  let ran = 0
  const first = limiter.run(async () => { ran++; await new Promise(r => setTimeout(r, 10)) })
  const queued = limiter.run(async () => { ran++ })
  limiter.stop()
  await first
  await limiter.drain()
  await queued
  assert.equal(ran, 1, "queued job was flushed, not run")
})

// ---------------------------------------------------------------------------
// Engine gate — process-wide spawn budget, abort-cancellable wait
// ---------------------------------------------------------------------------

test("async pool: engine gate bounds concurrent spawns and wakes exactly one waiter per release", async () => {
  // Held-count tracking guarantees EXACT acquire/release pairing (review
  // round 3: the previous masked probe over-released and hid the drift).
  let held = 0
  const acquire = async () => { await acquireEngineSlot(); held++ }
  const release = () => { releaseEngineSlot(); held-- }
  try {
    for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) await acquire()
    assert.equal(held, ENGINE_GLOBAL_LIMIT)
    // Over the limit: the next acquire must WAIT (not admit).
    let ninth = false
    const ninthAcquire = acquireEngineSlot().then(() => { ninth = true })
    await new Promise(r => setTimeout(r, 10))
    assert.equal(ninth, false, "waiter stays queued while the budget is exhausted")
    release()
    await ninthAcquire
    held++
    assert.equal(ninth, true, "release wakes exactly one waiter")
    release()
  } finally {
    while (held > 0) release()
  }
})

test("async pool: engine gate exact sequence — 8 holders + 8 queued, paired releases, zero drift (review probe 1)", async () => {
  let held = 0
  const acquire = async () => { await acquireEngineSlot(); held++ }
  const release = () => { releaseEngineSlot(); held-- }
  try {
    // 8 direct holders fill the gate.
    for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) await acquire()
    assert.equal(held, ENGINE_GLOBAL_LIMIT)
    // 8 more queue behind the full gate.
    const queued = Array.from({ length: 8 }, () => acquireEngineSlot())
    await new Promise(r => setTimeout(r, 10))
    // Release the 8 holders exactly once each: every queued acquirer must
    // be handed a slot (transfer, never double-counted).
    for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) release()
    await Promise.all(queued)
    held = ENGINE_GLOBAL_LIMIT
    // Release the (now holding) 8 exactly once each.
    for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) release()
    // The counter must be exactly full again: 8 fresh acquires all prompt.
    for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) {
      let done = false
      const a = acquireEngineSlot().then(() => { done = true })
      await Promise.race([a, new Promise(r => setTimeout(r, 10))])
      assert.ok(done, `fresh acquire ${i} must be immediate after exact releases (gate counter drift)`)
      held++
    }
    assert.equal(held, ENGINE_GLOBAL_LIMIT)
    // A 9th must pend while 8 slots are held...
    let ninth = false
    const ninthAcquire = acquireEngineSlot().then(() => { ninth = true })
    await new Promise(r => setTimeout(r, 10))
    assert.ok(!ninth, "9th acquire must pend while 8 slots are held")
    // ...and be admitted by exactly one release (handoff, no drift).
    release()
    await ninthAcquire
    held++
    assert.equal(held, ENGINE_GLOBAL_LIMIT)
  } finally {
    while (held > 0) release()
  }
})

test("async pool: engine gate wait is abort-cancellable (never waits for an unrelated release)", async () => {
  let held = 0
  const acquire = async () => { await acquireEngineSlot(); held++ }
  const release = () => { releaseEngineSlot(); held-- }
  try {
    for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) await acquire()
    const controller = new AbortController()
    const queued = acquireEngineSlot(controller.signal)
    controller.abort()
    const t0 = Date.now()
    await assert.rejects(queued, /aborted while waiting/)
    assert.ok(Date.now() - t0 < 50, "abort settles the queued wait immediately, without any slot release")
  } finally {
    while (held > 0) release()
  }
})

// ---------------------------------------------------------------------------
// Review round 3 repros — each written against the FAILING state first
// ---------------------------------------------------------------------------

test("js engine: concurrent deadline isolation — only its own task skips, the innocent queued run succeeds (probe 7)", async () => {
  // Deterministic fake worker barrier: the first worker NEVER answers (the
  // deadline must fire); the respawned worker answers the innocent run.
  const workers = []
  const factory = () => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => { w.terminated = true }
    w.postMessage = m => {
      if (m.input.pattern === "slow") return // hold: no reply → deadline
      queueMicrotask(() => w.emit("message", { seq: m.seq, ok: true, matches: [{ line: 1, offset: 0, text: "needle here", submatches: [{ text: "needle", start: 0, end: 6 }] }] }))
    }
    workers.push(w)
    return w
  }
  const engine = new JsGrepEngine(factory)
  try {
    // Submit BOTH runs before awaiting either (true concurrency, not sequential).
    const slow = engine.run(Buffer.from("slow content\n", "utf8"), { pattern: "slow", literal: true, limit: 100 }, { workerDeadlineMs: 20, onNotice: () => {} })
    const innocent = engine.run(Buffer.from("needle here\n", "utf8"), { pattern: "needle", literal: true, limit: 100 }, { workerDeadlineMs: 10000 })
    const slowRes = await slow
    assert.deepEqual(slowRes, [], "the deadline task itself skips with a disclosure")
    const innocentRes = await innocent
    assert.equal(innocentRes.length, 1, "the innocent queued run must NOT be collateral of the unrelated deadline")
    assert.ok(workers.length >= 2, "a fresh worker served the innocent run after the recycle")
  } finally { engine.terminate() }
})

test("async seams: abort during drain settles without waiting for unrelated process-budget holders (probe 2)", async () => {
  // Occupy the SHARED process-wide scan budget with 32 unrelated long jobs.
  const unrelated = createScanLimiter(32, 32)
  const releaseUnrelated = []
  const unrelatedJobs = []
  for (let i = 0; i < SEARCH_PROCESS_SCAN_BUDGET; i++) {
    unrelatedJobs.push(unrelated.run(() => new Promise(r => { releaseUnrelated.push(r) })))
  }
  await new Promise(r => setTimeout(r, 10)) // all 32 admitted, budget exhausted
  const { seams, root } = asyncFsFixture()
  const controller = new AbortController()
  let reads = 0
  const guarded = { ...seams, read: async p => { reads++; return seams.read(p) } }
  const t0 = Date.now()
  const run = authorizedSearch("grep", { pattern: "match", literal: true }, invocation, root, root, { ...guarded, signal: controller.signal })
  await new Promise(r => setTimeout(r, 20)) // the walk queued its scan; the budget is full
  controller.abort()
  const outcome = await Promise.race([
    run.then(() => "resolved", error => ({ error })),
    new Promise(r => setTimeout(() => r("still-waiting"), 500)),
  ])
  assert.notEqual(outcome, "still-waiting", "abort during drain must not wait behind unrelated budget holders")
  assert.ok(outcome.error instanceof SearchStopped, `settled as aborted (got ${outcome.error && outcome.error.name})`)
  assert.ok(Date.now() - t0 < 500, "abort settles promptly")
  assert.equal(reads, 0, "no read may happen for a queued-then-aborted scan")
  for (const r of releaseUnrelated) r()
  await unrelated.drain()
})

test("async seams: pending permission ask with abort settles independently — entered marker, releaseAsk later, no late fs (probe 2b)", async () => {
  const { seams, root, events } = asyncFsFixture()
  const controller = new AbortController()
  let releaseAsk
  let askEntered
  const entered = new Promise(resolve => { askEntered = resolve })
  const gated = {
    ...seams,
    assert: async req => {
      askEntered()
      await new Promise(r => { releaseAsk = r }) // pending until the test releases it
      return seams.assert(req)
    },
  }
  const run = authorizedSearch("grep", { pattern: "match", literal: true }, invocation, join(root, "outside"), root, { ...gated, signal: controller.signal, globalIgnore: undefined })
  await entered
  const t0 = Date.now()
  controller.abort()
  const outcome = await Promise.race([
    run.then(() => "resolved", error => ({ error })),
    new Promise(r => setTimeout(() => r("still-waiting"), 300)),
  ])
  assert.notEqual(outcome, "still-waiting", "abort must settle the search while the ask is still pending (independent settlement)")
  assert.ok(outcome.error instanceof SearchStopped, `settled as aborted (got ${outcome.error && outcome.error.name})`)
  assert.ok(Date.now() - t0 < 150, "settlement does not wait for the ask")
  // Only REAL fs operations count: the fixture's own assert wrapper resolves
  // its recorded ask after releaseAsk (that resolution must trigger no read/
  // stat/list — the walker's continuation was cancelled by the race).
  const realFsEvents = () => events.filter(([k]) => k !== "assert").length
  const fsEventsBefore = realFsEvents()
  releaseAsk()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(realFsEvents(), fsEventsBefore, "no late fs activity after the ask resolves post-abort")
})

test("async seams: scan queue has a bounded production window — the walk pauses, it never enqueues the whole tree (probe 3)", async () => {
  const N = 1000
  const root = join("C:", "fixture", "bigtree")
  const names = Array.from({ length: N }, (_, i) => `f${String(i).padStart(4, "0")}.txt`)
  const dirs = new Map([[root, names]])
  const events = []
  const releaseReads = []
  const fileStat = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 3 }
  const dirStat = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }
  const seams = {
    stat: async p => { events.push(["stat", p]); return dirs.has(p) ? dirStat : fileStat },
    realpath: async p => p,
    list: async p => { events.push(["list", p]); return dirs.get(p) ?? [] },
    read: async p => { events.push(["read", p]); await new Promise(r => releaseReads.push(r)); return Buffer.from("zzz", "utf8") },
    assert: async () => {},
  }
  const run = authorizedSearch("grep", { pattern: "qqq", literal: true }, invocation, root, root, { ...seams, grep: bytes => jsGrep(bytes, { pattern: "qqq", literal: true, limit: 100 }) })
  // Wait until the first per-call batch of reads is gated inside scanRecord.
  const readCount = () => events.filter(([k]) => k === "read").length
  const statCount = () => events.filter(([k]) => k === "stat").length
  for (let i = 0; i < 100 && readCount() < SEARCH_SCAN_CONCURRENCY; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(readCount(), SEARCH_SCAN_CONCURRENCY, "first batch gated in the reads")
  await new Promise(r => setTimeout(r, 30)) // let the walk reach its window and pause
  const visits = statCount()
  assert.ok(visits < N / 2, `the walk must stop at a small enqueue window, not visit the whole tree (visited ${visits}/${N})`)
  await new Promise(r => setTimeout(r, 30))
  assert.equal(statCount(), visits, "walk is parked at the window (no further enqueue)")
  // Release gated reads continuously: the window reopens and every file is
  // eventually scanned.
  const releaser = setInterval(() => { for (const r of releaseReads.splice(0)) r() }, 5)
  const outcome = await Promise.race([run.then(() => "ok", e => ({ e })), new Promise(r => setTimeout(() => r("timeout"), 20000))])
  clearInterval(releaser)
  assert.notEqual(outcome, "timeout")
  assert.equal(readCount(), N, "every file was eventually scanned after the window reopened")
})

// ---------------------------------------------------------------------------
// JsGrepEngine — real worker, fixed source, skip-with-disclosure failures
// ---------------------------------------------------------------------------

test("js engine worker: isolated run matches the in-process jsGrep byte-for-byte", async () => {
  const engine = new JsGrepEngine()
  try {
    const bytes = Buffer.from("alpha needle beta\nplain\nneedle again\n", "utf8")
    const input = { pattern: "needle", literal: true, limit: 100 }
    const workerMatches = await engine.run(bytes, input, {})
    const direct = jsGrep(bytes, input)
    assert.deepEqual(workerMatches, direct)
    assert.equal(workerMatches.length, 2)
    // Unicode + byte-offset parity too.
    const unicode = Buffer.from("😀😀 needle\n", "utf8")
    assert.deepEqual(await engine.run(unicode, input, {}), jsGrep(unicode, input))
  } finally { engine.terminate() }
})

test("js engine worker: invalid regex surfaces as the historical query error (no fake fallback success)", async () => {
  const engine = new JsGrepEngine()
  try {
    await assert.rejects(
      engine.run(Buffer.from("abc\n"), { pattern: "[z-a]" }, {}),
      error => error.name === "SyntaxError",
    )
  } finally { engine.terminate() }
})

test("js engine: worker unavailable SKIPS the file with a disclosure and NEVER runs the regex on-loop", async () => {
  const engine = new JsGrepEngine(() => null)
  try {
    const notices = []
    // A pathological pattern on 200KB: if any code path ran this regex
    // in-process, this test would hang (that is the isolation guarantee).
    const pathological = Buffer.from("a".repeat(200000) + "X\n", "utf8")
    const started = Date.now()
    const matches = await engine.run(pathological, { pattern: "(a+)+$", literal: false, limit: 100 }, { onNotice: n => notices.push(n) })
    assert.deepEqual(matches, [], "no in-process regex fallback — the file is skipped")
    assert.equal(notices.length, 1)
    assert.match(notices[0], /file skipped to keep the server loop responsive/)
    assert.ok(Date.now() - started < 2000, "skip is immediate (no regex execution)")
  } finally { engine.terminate() }
})

test("js engine: deadline recycles the worker — the next file runs on a fresh worker (no silent mass skip)", async () => {
  const engine = new JsGrepEngine()
  try {
    const notices = []
    const pathological = Buffer.from("a".repeat(200000) + "X\n", "utf8")
    const wedged = await engine.run(pathological, { pattern: "(a+)+$", literal: false, limit: 100 }, { workerDeadlineMs: 300, onNotice: n => notices.push(n) })
    assert.deepEqual(wedged, [])
    assert.match(notices[0], /deadline 300ms exceeded — file skipped/)
    // The NEXT (normal) file must still work: recycle, not permanent death.
    const healthy = Buffer.from("needle here\n", "utf8")
    const recovered = await engine.run(healthy, { pattern: "needle", literal: true, limit: 100 }, { onNotice: n => notices.push(n) })
    assert.equal(recovered.length, 1, "fresh worker serves the next file")
  } finally { engine.terminate() }
})

test("js engine worker: terminate() kills a wedged run (pathological regex contained off-loop)", async () => {
  const engine = new JsGrepEngine()
  const pathological = Buffer.from("a".repeat(200000) + "X\n", "utf8")
  const started = Date.now()
  const run = engine.run(pathological, { pattern: "(a+)+$", literal: false, limit: 100 }, { workerDeadlineMs: 500 })
  engine.terminate()
  const result = await run
  assert.ok(Date.now() - started < 5000, "terminate bounds the pathological run")
  assert.deepEqual(result, [])
})

test("js engine: a terminated engine skips later files WITH disclosure (no silent hollow result)", async () => {
  const engine = new JsGrepEngine()
  engine.terminate()
  const notices = []
  const result = await engine.run(Buffer.from("needle\n", "utf8"), { pattern: "needle", literal: true, limit: 100 }, { onNotice: n => notices.push(n) })
  assert.deepEqual(result, [])
  assert.equal(notices.length, 1, "each skipped file is disclosed")
  assert.match(notices[0], /file skipped/)
})

// ---------------------------------------------------------------------------
// runRg — injectable spawn; startup-failure/timeout/abort shapes
// ---------------------------------------------------------------------------

// Fake child protocol runRg relies on: "data" on stdout, "close" with the
// exit code, kill() leading to "close" (null). An ignoreKill child NEVER
// closes on its own — that is exactly the wedged shape the timeout and abort
// paths must escape.
function fakeChild({ exitCode = 0, stdout = "", ignoreKill = false } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = new EventEmitter()
  child.stdin.end = () => { child.stdin.emit("end") }
  child.kill = () => {
    if (ignoreKill) return true
    setImmediate(() => child.emit("close", null))
    return true
  }
  queueMicrotask(() => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout, "utf8"))
    if (!ignoreKill) setTimeout(() => child.emit("close", exitCode), 5)
  })
  return child
}

test("runRg: success shape (status 0, capped stdout assembled, bytes to stdin)", async () => {
  let stdinData = null
  const spawnFn = () => {
    const child = fakeChild({ exitCode: 0, stdout: "line1\nline2\n" })
    child.stdin.end = data => { stdinData = data }
    return child
  }
  const res = await runRg("rg.exe", ["--json"], Buffer.from("BYTES"), { spawnFn, timeoutMs: 5000 })
  assert.equal(res.status, 0)
  assert.equal(res.stdout, "line1\nline2\n")
  assert.equal(res.error, undefined)
  assert.equal(String(stdinData), "BYTES")
})

test("runRg: spawn failure keeps the ENOENT startupFailed shape (status null + error code)", async () => {
  const spawnFn = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    child.stdin = new EventEmitter(); child.stdin.end = () => {}
    child.kill = () => true
    queueMicrotask(() => { const e = new Error("spawn rg ENOENT"); e.code = "ENOENT"; child.emit("error", e) })
    return child
  }
  const res = await runRg("rg.exe", [], Buffer.alloc(0), { spawnFn, timeoutMs: 5000 })
  assert.equal(res.status, null)
  assert.equal(res.error.code, "ENOENT", "startupFailed gate depends on this exact shape")
})

test("runRg: timeout kills the child and reports ETIMEDOUT with status null", async () => {
  const spawnFn = () => fakeChild({ exitCode: 0, stdout: "", ignoreKill: true })
  const res = await runRg("rg.exe", [], Buffer.alloc(0), { spawnFn, timeoutMs: 50 })
  assert.equal(res.status, null)
  assert.equal(res.error.code, "ETIMEDOUT")
})

test("runRg: abort kills the child and the result carries the abort marker", async () => {
  const controller = new AbortController()
  const spawnFn = () => fakeChild({ exitCode: 0, stdout: "partial" })
  const run = runRg("rg.exe", [], Buffer.alloc(0), { spawnFn, timeoutMs: 10000, signal: controller.signal })
  controller.abort()
  const res = await run
  assert.equal(res.status, null)
  assert.equal(res.error.name, "AbortError")
})

test("runRg: kill escalation runs after the grace period when the child ignores the first kill", async () => {
  const kills = []
  const child = new EventEmitter()
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
  child.stdin = new EventEmitter(); child.stdin.end = () => {}
  child.kill = signal => { kills.push(signal ?? "default"); return true }
  queueMicrotask(() => { child.stdout.emit("data", Buffer.from("x", "utf8")) })
  const res = await runRg("rg.exe", [], Buffer.alloc(0), { spawnFn: () => child, timeoutMs: 30 })
  assert.equal(res.error.code, "ETIMEDOUT")
  await new Promise(r => setTimeout(r, 1200))
  assert.ok(kills.includes("SIGKILL"), `escalation fired (kills: ${kills.join(",")})`)
})

// ---------------------------------------------------------------------------
// readBounded — actual-size reads, loop-to-EOF, and identity checks
// ---------------------------------------------------------------------------

function openFake({ size = 10, readCap } = {}) {
  const opened = []
  return {
    opened,
    open: async (path, flags) => {
      assert.equal(flags, "r")
      opened.push(path)
      return {
        stat: async () => ({ isFile: () => true, size, ino: 1, dev: 1 }),
        read: async (buffer, offset, length, position) => {
          const available = Math.max(0, (readCap ?? size) - position)
          const n = Math.min(available, length, readCap !== undefined ? 1 : length)
          return { bytesRead: n }
        },
        close: async () => {},
      }
    },
    realpath: async p => p,
  }
}

test("readBounded: allocates the file's ACTUAL size, not the cap", async () => {
  // Probe 8: the fixture fd.read WRITES known bytes — the assertion is about
  // returned content, never about uninitialized allocUnsafe memory.
  const size = 100
  const seams = {
    open: async (path, flags) => {
      assert.equal(flags, "r")
      return {
        stat: async () => ({ isFile: () => true, size, ino: 1, dev: 1 }),
        read: async (buffer, offset, length, position) => {
          for (let i = 0; i < length; i++) buffer[offset + i] = (position + i) % 251
          return { bytesRead: length }
        },
        close: async () => {},
      }
    },
    realpath: async p => p,
  }
  const bytes = await readBounded(seams, "C:/f/a.txt", 8 * 1024 * 1024)
  assert.equal(bytes.length, size, "read returns exactly the file's bytes")
  const expected = Buffer.alloc(size)
  for (let i = 0; i < size; i++) expected[i] = i % 251
  assert.ok(Buffer.compare(bytes, expected) === 0, "buffer content is the file's bytes (fixture fills, never guessing zeroed memory)")
})

test("readBounded: loops short reads to EOF (one short read is not treated as complete)", async () => {
  // readCap returns 1 byte per call: the loop must keep reading to size.
  const seams = openFake({ size: 5, readCap: 5 })
  const bytes = await readBounded(seams, "C:/f/a.txt", 8 * 1024 * 1024)
  assert.equal(bytes.length, 5, "short reads are looped until the file is fully read")
})

test("readBounded: over-cap file returns the cap+1 sentinel (oversized skip disclosure preserved)", async () => {
  const seams = openFake({ size: 9 * 1024 * 1024 })
  const bytes = await readBounded(seams, "C:/f/a.txt", 8 * 1024 * 1024)
  assert.equal(bytes.length, 8 * 1024 * 1024 + 1)
})

test("readBounded: growth past the cap mid-read returns the sentinel (prefix never passes as complete)", async () => {
  let calls = 0
  const seams = {
    open: async () => ({
      stat: async () => { calls++; return { isFile: () => true, size: calls === 1 ? 2 : 30, ino: 1, dev: 1 } },
      read: async () => ({ bytesRead: 2 }),
      close: async () => {},
    }),
    realpath: async p => p,
  }
  // after-stat reports 30 bytes (grew), cap is 8: the 2-byte prefix must NOT
  // be returned as the whole file — the oversized sentinel does.
  const bytes = await readBounded(seams, "C:/f/a.txt", 8)
  assert.equal(bytes.length, 8 + 1, "grown-past-cap file is skipped via the sentinel, not truncated success")
})

test("readBounded: shrink mid-read fails loudly", async () => {
  let calls = 0
  const seams = {
    open: async () => ({
      stat: async () => { calls++; return { isFile: () => true, size: calls === 1 ? 4 : 2, ino: 1, dev: 1 } },
      read: async () => ({ bytesRead: 2 }),
      close: async () => {},
    }),
    realpath: async p => p,
  }
  await assert.rejects(readBounded(seams, "C:/f/a.txt", 8 * 1024 * 1024), /Search target changed/)
})

test("readBounded: identity change between before/after fstat fails loudly", async () => {
  let calls = 0
  const seams = {
    open: async () => ({
      stat: async () => { calls++; return { isFile: () => true, size: 4, ino: calls === 1 ? 1 : 2, dev: 1 } },
      read: async () => ({ bytesRead: 4 }),
      close: async () => {},
    }),
    realpath: async p => p,
  }
  await assert.rejects(readBounded(seams, "C:/f/a.txt", 8 * 1024 * 1024), /Search target changed/)
})

test("readBounded: realpath change after open fails loudly", async () => {
  let realCalls = 0
  const seams = {
    open: async () => ({
      stat: async () => ({ isFile: () => true, size: 4, ino: 1, dev: 1 }),
      read: async () => ({ bytesRead: 4 }),
      close: async () => {},
    }),
    realpath: async p => { realCalls++; return realCalls === 1 ? p : p + "/moved" },
  }
  await assert.rejects(readBounded(seams, "C:/f/a.txt", 8 * 1024 * 1024), /Search target changed/)
})

// ---------------------------------------------------------------------------
// Streaming rg output (review round 3, probe 5): byte-line splitter, UTF-8
// split safety, oversized events off-loop, real-rg 800 KiB single line
// ---------------------------------------------------------------------------

test("runRg streaming splitter: UTF-8 split across chunks and trailing line flush are never lost", async () => {
  const lines = []
  const splitter = createByteLineSplitter(line => { lines.push(line); return lines.length >= 3 })
  // "héllo" is 6 bytes; split the é (2 bytes) across two chunks (raw bytes —
  // Buffer.from(string, "utf8") would re-encode a lone \xc3 as c3 83).
  const a = Buffer.from([0x68, 0xc3]) // 'h' + first é byte
  const b = Buffer.concat([Buffer.from([0xa9]), Buffer.from("llo needle\nworl", "utf8")])
  const c = Buffer.from("d tail", "utf8") // trailing line, no newline
  assert.equal(splitter.push(a), false)
  assert.equal(splitter.push(b), false)
  assert.equal(splitter.push(c), false)
  assert.deepEqual(lines, ["héllo needle"], "the multi-byte char split across chunks survives")
  assert.equal(splitter.flush(), false)
  assert.deepEqual(lines, ["héllo needle", "world tail"], "flush delivers the trailing partial line")
})

test("runRg streaming splitter: early stop stops feeding immediately", async () => {
  const lines = []
  const splitter = createByteLineSplitter(line => { lines.push(line); return true })
  assert.equal(splitter.push(Buffer.from("one\ntwo\nthree\n", "utf8")), true)
  assert.deepEqual(lines, ["one"], "stop after the first complete line")
})

test("runRg streaming splitter: a line over the byte guard fails loudly (never silent truncation)", () => {
  const splitter = createByteLineSplitter(() => {}, { maxLineBytes: 8 })
  assert.throws(() => splitter.push(Buffer.from("123456789\n", "utf8")), /line exceeded/)
})

test("js engine parseRgLine: worker mapping mirrors the host rg --json row mapping exactly", async () => {
  const engine = new JsGrepEngine()
  try {
    // Normal event with text + submatch.
    const normal = JSON.stringify({ type: "match", data: { line_number: 3, absolute_offset: 9, lines: { text: "hello needle world\n" }, submatches: [{ match: { text: "needle" }, start: 6, end: 12 }] } })
    const row = await engine.parseRgLine(normal)
    assert.deepEqual(row, { line: 3, offset: 9, text: "hello needle world\n", submatches: [{ text: "needle", start: 6, end: 12 }] })
    // bytes variant + >100 submatches (slice) + long text (truncate).
    const subs = Array.from({ length: 300 }, (_, i) => ({ match: { text: "x" }, start: i, end: i + 1 }))
    const dense = JSON.stringify({ type: "match", data: { line_number: 1, absolute_offset: 0, lines: { bytes: Buffer.from("x".repeat(3000) + "\n", "utf8").toString("base64") }, submatches: subs } })
    const denseRow = await engine.parseRgLine(dense)
    assert.equal(denseRow.text, "x".repeat(2000) + "...", "long line text truncated exactly like the host mapping (2000 chars + 3-dot ellipsis)")
    assert.equal(denseRow.submatches.length, 100, "submatches capped at 100")
    assert.deepEqual(jsGrep(Buffer.from("x".repeat(3000) + "\n", "utf8"), { pattern: "x", literal: true, limit: 100 })[0].text, denseRow.text, "same truncation as the js engine rows")
    // Non-match events → null.
    assert.equal(await engine.parseRgLine(JSON.stringify({ type: "begin", data: {} })), null)
  } finally { engine.terminate() }
})

test("runRg streaming: real rg 800KiB all-x single line with limit 1 — no E_RANGE, line + 100 submatches + truncated text (probe 5)", async () => {
  const real = await resolveRgBinaryAsync()
  if (!real.ok) { // rg unavailable in this environment: the wiring would use
    // the js engine path (covered by the worker tests above).
    assert.ok(true, "rg not resolvable — skipped (js engine coverage applies)")
    return
  }
  const bytes = Buffer.from("x".repeat(800 * 1024) + "\n", "utf8")
  const matches = []
  const oversized = []
  // EXACTLY the wiring's streaming pipeline: small lines parse inline,
  // oversized go to the worker's off-loop JSON.parse.
  const parseHost = line => {
    try {
      const event = JSON.parse(line)
      if (!event || event.type !== "match" || !event.data) return null
      const d = event.data
      const text = d.lines?.text ?? Buffer.from(d.lines?.bytes ?? "", "base64").toString("utf8")
      return { line: d.line_number ?? 0, offset: d.absolute_offset ?? 0, text: text.length > 2000 ? text.slice(0, 2000) + "..." : text, submatches: (d.submatches ?? []).slice(0, 100).map(m => ({ text: m.match.text ?? Buffer.from(m.match.bytes ?? "", "base64").toString("utf8"), start: m.start, end: m.end })) }
    } catch { return null }
  }
  const splitter = createByteLineSplitter(line => {
    if (line.length <= 65536) {
      const row = parseHost(line)
      if (row) matches.push(row)
    } else oversized.push(line)
    return matches.length >= 1
  })
  const result = await runRg(real.binary, ["--no-config", "--no-ignore", "--json", "--max-count", "1", "--", "x", "-"], bytes, { timeoutMs: 30000, onStdoutData: chunk => splitter.push(chunk), onStdoutEnd: () => splitter.flush() })
  assert.equal(result.error, undefined, `no engine error (got ${result.error && result.error.code}) — legal dense input never trips E_RANGE`)
  const engine = new JsGrepEngine()
  try {
    for (const line of oversized) {
      const row = await engine.parseRgLine(line)
      if (row) matches.push(row)
    }
  } finally { engine.terminate() }
  assert.equal(matches.length, 1, "limit 1 row kept")
  assert.equal(matches[0].text.length, 2003, "text truncated as before (2000 chars + 3-dot ellipsis)")
  assert.ok(matches[0].submatches.length > 0, "submatches present")
})

test("js engine matchBatch: ignore semantics — negation, anchoring, directory rules — identical to host evaluation (probe 4)", async () => {
  const engine = new JsGrepEngine()
  try {
    // Rules in gitignore order: "*.log" (ignore), "!keep.log" (negate),
    // "/build/" (anchored directory rule) — compiled exactly like the
    // walker's parseIgnoreRules (strictGlobToRegExp, anchored flag).
    const rules = [
      { re: strictGlobToRegExp("*.log", false), negate: false, directory: false },
      { re: strictGlobToRegExp("keep.log", false), negate: true, directory: false },
      { re: strictGlobToRegExp("build", true), negate: false, directory: true },
    ]
    const subjects = [
      { path: "a.log", isDir: false },
      { path: "keep.log", isDir: false },
      { path: "build", isDir: true },
      { path: "build/sub", isDir: true },
      { path: "x.txt", isDir: false },
    ]
    const tests = []
    for (const s of subjects) for (const r of rules) tests.push({ src: r.re.source, flags: r.re.flags, subject: s.path })
    const workerRows = await engine.matchBatch(tests)
    // HOST evaluation (the walker's exact row consumption semantics).
    const hostRows = []
    for (const s of subjects) {
      const row = []
      for (const r of rules) row.push(r.re.test(s.path))
      hostRows.push(row)
    }
    const excluded = (row, isDir) => {
      let e = false
      for (let i = 0; i < rules.length; i++) {
        if (rules[i].directory && !isDir) continue
        if (row[i]) e = !ruleNegate(i)
      }
      return e
    }
    const ruleNegate = i => [false, true, false][i]
    const ruleDirectory = i => [false, false, true][i]
    const excluded2 = (row, isDir) => {
      let e = false
      for (let i = 0; i < rules.length; i++) {
        if (ruleDirectory(i) && !isDir) continue
        if (row[i]) e = !ruleNegate(i)
      }
      return e
    }
    for (let s = 0; s < subjects.length; s++) {
      const row = workerRows.slice(s * rules.length, (s + 1) * rules.length)
      assert.deepEqual(row, hostRows[s], `raw per-rule matches identical for ${subjects[s].path}`)
      assert.equal(excluded2(row, subjects[s].isDir), excluded2(hostRows[s], subjects[s].isDir), `ignore verdict identical for ${subjects[s].path}`)
    }
    // Spot-check the semantics themselves (negation re-includes, anchored
    // directory rule matches the top-level path only).
    assert.equal(excluded2(workerRows.slice(0 * 3, 0 * 3 + 3), false), true, "a.log excluded")
    assert.equal(excluded2(workerRows.slice(1 * 3, 1 * 3 + 3), false), false, "keep.log re-included by negation")
    assert.equal(excluded2(workerRows.slice(2 * 3, 2 * 3 + 3), true), true, "top-level build/ excluded by anchored directory rule")
    assert.equal(excluded2(workerRows.slice(3 * 3, 3 * 3 + 3), true), false, "build/sub NOT matched by the anchored top-level rule")
  } finally { engine.terminate() }
})

// ---------------------------------------------------------------------------
// Review round 4 counterexamples (red first, then fixed): F1 giant rg event
// incremental extraction, F2 worker dispatch/terminate discipline, F3 kill
// escalation + spawn-gate, F4 drain/delegate abort composition, F5 no host
// matcher fallback + bounded match matrices.
// ---------------------------------------------------------------------------

// Tiny in-memory fs fixture for walker-level counterexamples.
function tinyFs(rootDir, dirEntries, fileEntries) {
  const dirs = new Map([[rootDir, dirEntries]])
  const files = new Map(fileEntries)
  return {
    stat: async p => {
      if (dirs.has(p)) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }
      if (files.has(p)) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: (files.get(p) ?? "").length }
      const e = new Error("missing"); e.code = "ENOENT"; throw e
    },
    realpath: async p => p,
    list: async p => dirs.get(p) ?? [],
    read: async p => {
      const content = files.get(p)
      if (content === undefined) { const e = new Error("missing"); e.code = "ENOENT"; throw e }
      return Buffer.from(content, "utf8")
    },
    assert: async () => {},
  }
}

test("runRg streaming: real rg 1,400,001-byte single line (73MB event) must succeed WITHOUT raising any cap (F1)", async () => {
  const real = await resolveRgBinaryAsync()
  if (!real.ok) { assert.ok(true, "rg not resolvable — skipped (js engine coverage applies)"); return }
  const bytes = Buffer.from("x".repeat(1400001) + "\n", "utf8")
  const matches = []
  const jsEngine = new JsGrepEngine()
  try {
    // THE wiring's streaming pipeline (mirrored): small lines parse inline,
    // an oversized event is fed to the worker incrementally (bounded memory,
    // no full-event buffering, no host JSON.parse fallback).
    const { createRgJsonStream } = await import("../src/search-rgstream.ts")
    const stream = createRgJsonStream({
      openStream: () => jsEngine.openRgStream(),
      parseInline: line => {
        try {
          const event = JSON.parse(line)
          if (!event || event.type !== "match" || !event.data) return null
          const d = event.data
          const text = d.lines?.text ?? Buffer.from(d.lines?.bytes ?? "", "base64").toString("utf8")
          return { line: d.line_number ?? 0, offset: d.absolute_offset ?? 0, text: text.length > 2000 ? text.slice(0, 2000) + "..." : text, submatches: (d.submatches ?? []).slice(0, 100).map(m => ({ text: m.match.text ?? Buffer.from(m.match.bytes ?? "", "base64").toString("utf8"), start: m.start, end: m.end })) }
        } catch { return null }
      },
      extract: (id, chunk, last, open) => jsEngine.rgFeed(id, chunk, last, open),
    })
    const result = await runRg(real.binary, ["--no-config", "--no-ignore", "--json", "--max-count", "1", "--", "x", "-"], bytes, { timeoutMs: 60000, onStdoutData: (chunk, flow) => stream.push(chunk, flow), onStdoutEnd: () => stream.endStream() })
    assert.equal(result.error, undefined, `no engine error on a legal dense line (got ${result.error && result.error.message})`)
    const rows = await stream.finish()
    matches.push(...rows)
    assert.equal(matches.length, 1, "limit-1 row kept")
    assert.equal(matches[0].line, 1)
    assert.equal(matches[0].text.length, 2003, "text truncated exactly as before (2000 chars + 3-dot ellipsis)")
    assert.ok(matches[0].submatches.length > 0, "submatches present")
    assert.deepEqual(matches[0].submatches[0], { text: "x", start: 0, end: 1 }, "first submatch exact")
  } finally { jsEngine.terminate() }
})

test("js engine: a matchBatch queued behind terminate() never respawns a worker (F2)", async () => {
  let created = 0
  const makeFake = () => {
    created++
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => {}
    const held = []
    w.postMessage = m => { held.push(m) }
    w.release = () => { for (const m of held.splice(0)) w.emit("message", m.kind === "match" ? { seq: m.seq, ok: true, rows: m.tests.map(() => false) } : { seq: m.seq, ok: true, matches: [] }) }
    return w
  }
  let active
  const engine = new JsGrepEngine(() => { active = makeFake(); return active })
  try {
    // Two held batches: the first owns the worker, the second sits queued on
    // the serialization chain.
    const p1 = engine.matchBatch([{ src: "x", flags: "g", subject: "x" }]).catch(e => e)
    await new Promise(r => setImmediate(r))
    const p2 = engine.matchBatch([{ src: "x", flags: "g", subject: "x" }]).catch(e => e)
    engine.terminate()
    active.release() // releases whatever queue existed — but terminate came first
    const r1 = await p1
    assert.ok(r1 instanceof Error, "the held task was rejected by the terminate")
    const r2 = await Promise.race([p2, new Promise(resolve => setTimeout(() => resolve("STILL-PENDING"), 500))])
    assert.ok(r2 instanceof Error, `queued batch must reject after terminate (got ${String(r2)})`)
    assert.match(r2 instanceof Error ? r2.message : "", /unavailable/)
    assert.equal(created, 1, "no worker may be created after terminate (queued batch must not respawn)")
  } finally { engine.terminate() }
})

test("js engine: a synchronous postMessage throw rejects exactly once — no orphan unhandledRejection (F2)", async () => {
  const unhandled = []
  const onUnhandled = e => unhandled.push(e)
  process.on("unhandledRejection", onUnhandled)
  const engine = new JsGrepEngine(() => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => {}
    w.postMessage = () => { throw new Error("port closed") }
    return w
  })
  try {
    await assert.rejects(engine.matchBatch([{ src: "x", flags: "g", subject: "x" }]), /port closed/)
    await new Promise(r => setTimeout(r, 50))
    assert.equal(unhandled.length, 0, `no orphan unhandledRejection (got ${unhandled.map(String).join("; ")})`)
  } finally {
    process.removeListener("unhandledRejection", onUnhandled)
    engine.terminate()
  }
})

test("js engine: an abort during an in-flight grep run terminates the worker and settles immediately (F4)", async () => {
  let terminated = 0
  const controller = new AbortController()
  const engine = new JsGrepEngine(() => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = () => { terminated++ }
    w.postMessage = () => { /* never replies: the task stays in flight */ }
    return w
  })
  try {
    const p = engine.run(Buffer.from("some needle here"), { pattern: "needle", literal: true, limit: 10 }, { signal: controller.signal })
    await new Promise(r => setTimeout(r, 10))
    controller.abort()
    const result = await Promise.race([p, new Promise(resolve => setTimeout(() => resolve("TIMEOUT"), 500))])
    assert.notEqual(result, "TIMEOUT", "run must settle promptly on abort, never wait for a wedged task")
    assert.ok(terminated >= 1, "the worker was terminated immediately on abort (not only in the caller's finally)")
    assert.deepEqual(result, [])
  } finally { engine.terminate() }
})

test("runRg: a consumer engine error settles only after the killed child closed — escalation is never cleared before close (F3)", async () => {
  const signals = []
  const fakeChild = new EventEmitter()
  fakeChild.stdin = new EventEmitter(); fakeChild.stdin.end = () => {}
  fakeChild.stdout = new EventEmitter()
  fakeChild.stderr = new EventEmitter()
  fakeChild.kill = sig => {
    signals.push(sig ?? "SIGTERM")
    if (sig === "SIGKILL") setImmediate(() => fakeChild.emit("close", null, "SIGKILL"))
  }
  const t0 = Date.now()
  const run = runRg("rg", ["--json", "x", "-"], Buffer.from("x"), {
    timeoutMs: 30000,
    spawnFn: () => fakeChild,
    onStdoutData: () => { throw new Error("consumer engine error") },
  })
  await new Promise(r => setImmediate(r)) // runRg's pre-spawn yield runs first
  fakeChild.stdout.emit("data", Buffer.from('{"type":"match"}'))
  const result = await run
  const ms = Date.now() - t0
  assert.equal(result.error?.message, "consumer engine error")
  assert.ok(signals.includes("SIGKILL"), `SIGKILL escalation must fire even though the run settled early (saw ${signals})`)
  assert.ok(ms >= 240, `the run must not settle before the kill sequence completed (settled at ${ms}ms — the slot would be handed back while the child lives)`)
})

test("runRg: an abort delivered during the pre-spawn yield spawns nothing (F3)", async () => {
  let spawns = 0
  const controller = new AbortController()
  const run = runRg("rg", ["x", "-"], Buffer.from("x"), {
    signal: controller.signal,
    timeoutMs: 5000,
    spawnFn: () => { spawns++; throw new Error("must not spawn") },
  })
  controller.abort() // lands during runRg's pre-spawn setImmediate yield
  const result = await run
  assert.equal(spawns, 0, "cancel-before-spawn: the yield must re-check the signal before spawning")
  assert.equal(result.error?.name, "AbortError")
})

test("async seams: abort during drain settles while an ACTIVE scan is still parked (F4)", async () => {
  const { seams, root } = asyncFsFixture()
  const controller = new AbortController()
  let releaseScan = () => {}
  const scanGate = new Promise(resolve => { releaseScan = resolve })
  let activeScans = 0
  const gated = {
    ...seams,
    read: async p => { activeScans++; try { await scanGate; return await seams.read(p) } finally { activeScans-- } },
  }
  const run = authorizedSearch("grep", { pattern: "match", literal: true }, invocation, root, root, { ...gated, grep: (b, i) => jsGrep(b, i), signal: controller.signal })
  for (let i = 0; i < 200 && activeScans === 0; i++) await new Promise(r => setTimeout(r, 5))
  assert.ok(activeScans > 0, "a scan must be active before aborting")
  controller.abort()
  const t0 = Date.now()
  await assert.rejects(run, error => error instanceof SearchStopped)
  const ms = Date.now() - t0
  assert.ok(ms < 500, `abort must settle while the active scan is still parked (took ${ms}ms)`)
  assert.ok(activeScans >= 1, "at least one scan was still parked when the search settled (no waiting for it)")
  releaseScan()
})

test("async seams: an abort between the ignore-file identity check and its read prevents the read (F4)", async () => {
  const rootDir = join("C:", "fixture", "r4ig")
  const fixture = tinyFs(rootDir, [".gitignore", "a.txt"], [
    [join(rootDir, "a.txt"), "match here\n"],
    [join(rootDir, ".gitignore"), "a.txt\n"],
  ])
  const reads = []
  const controller = new AbortController()
  const seams = {
    ...fixture,
    realpath: async p => {
      if (p.endsWith(".gitignore")) { await new Promise(r => setTimeout(r, 15)); controller.abort() }
      return p
    },
    read: async p => { reads.push(p); return fixture.read(p) },
  }
  const run = authorizedSearch("grep", { pattern: "nomatch-anything", literal: true }, invocation, rootDir, rootDir, { ...seams, grep: (b, i) => jsGrep(b, i), signal: controller.signal })
  await assert.rejects(run, error => error instanceof SearchStopped)
  assert.ok(!reads.some(p => p.endsWith(".gitignore")), "no ignore-file read may follow an abort delivered during the identity check")
})

test("async seams: matcher failure FAILS the search loudly — never a Found-success that includes ignored paths (F5)", async () => {
  const rootDir = join("C:", "fixture", "r4mf")
  const fixture = tinyFs(rootDir, [".gitignore", "skipme.txt", "keep.txt"], [
    [join(rootDir, "skipme.txt"), "match on skipped file\n"],
    [join(rootDir, "keep.txt"), "match on kept file\n"],
    [join(rootDir, ".gitignore"), "skipme.txt\n"],
  ])
  await assert.rejects(
    authorizedSearch("grep", { pattern: "match", literal: true }, invocation, rootDir, rootDir, {
      ...fixture,
      grep: (b, i) => jsGrep(b, i),
      matcher: { matchBatch: async () => { throw new Error("search worker unavailable") } },
    }),
    /search worker unavailable/,
    "a matcher failure must surface as a query error, not a completed search",
  )
})

test("async seams: an explicit file with an include pattern evaluates off-loop; matcher failure rejects (F5)", async () => {
  const rootDir = join("C:", "fixture", "r4xi")
  const fixture = tinyFs(rootDir, [], [[join(rootDir, "target.log"), "match inside\n"]])
  const base = { ...fixture, grep: (b, i) => jsGrep(b, i) }
  const ok = await authorizedSearch("grep", { pattern: "match", literal: true, include: "*.log" }, invocation, join(rootDir, "target.log"), rootDir, {
    ...base,
    matcher: { matchBatch: async tests => tests.map(() => true) },
  })
  assert.match(ok.content, /Found 1 matches/, "include evaluated via the matcher worker")
  await assert.rejects(
    authorizedSearch("grep", { pattern: "match", literal: true, include: "*.nomatch-ext" }, invocation, join(rootDir, "target.log"), rootDir, {
      ...base,
      matcher: { matchBatch: async () => { throw new Error("search worker unavailable") } },
    }),
    /search worker unavailable/,
    "an explicit-file matcher failure is a loud query error, never a fake include",
  )
})

test("js engine: matchBatch splits into fixed-size messages (bounded postMessage payloads) (F5)", async () => {
  const sizes = []
  const engine = new JsGrepEngine(() => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => {}
    w.postMessage = m => {
      if (m.kind === "match") sizes.push((m.tests ?? []).length)
      w.emit("message", { seq: m.seq, ok: true, rows: (m.tests ?? []).map(() => true) })
    }
    return w
  })
  try {
    const tests = Array.from({ length: 1500 }, (_, i) => ({ src: "x", flags: "g", subject: String(i) }))
    const rows = await engine.matchBatch(tests)
    assert.equal(rows.length, 1500)
    assert.ok(sizes.every(n => n <= 512), `every message is bounded (got ${sizes.join(",")})`)
    assert.equal(sizes.length, 3, "1500 tests at cap 512 → 3 messages")
  } finally { engine.terminate() }
})

test("async seams: ALL ignore rules stream in ≤512-test messages with exact last-match-wins across slice boundaries (F5)", async () => {
  const rootDir = join("C:", "fixture", "r4cap")
  const entries = Array.from({ length: 40 }, (_, i) => `f${i}.txt`)
  // 909 rules (> 512 tests per message): rule 0 excludes every *.txt, the
  // LAST ten rules re-include f0..f9 (negation ACROSS the 512-test slice
  // boundary), f10..f39 stay excluded. Exact gitignore precedence must
  // survive streaming — no rule truncation, no over-inclusive approximation.
  const ruleLines = ["*.txt", ...Array.from({ length: 898 }, (_, i) => `zzz-${i}.bin`), "!f0.txt", "!f1.txt", "!f2.txt", "!f3.txt", "!f4.txt", "!f5.txt", "!f6.txt", "!f7.txt", "!f8.txt", "!f9.txt"]
  const fixture = tinyFs(rootDir, [".gitignore", ...entries], [
    [join(rootDir, ".gitignore"), ruleLines.join("\n")],
    ...entries.map((e, i) => [join(rootDir, e), `needle ${i}\n`]),
  ])
  const sizes = []
  let totalTests = 0
  const res = await authorizedSearch("grep", { pattern: "needle", literal: true }, invocation, rootDir, rootDir, {
    ...fixture,
    grep: (b, i) => jsGrep(b, i),
    matcher: { matchBatch: async tests => { sizes.push(tests.length); totalTests += tests.length; return tests.map(t => new RegExp(t.src, t.flags).test(t.subject)) } },
  })
  // Excluded files never scan, so the result carries exactly the ten
  // re-included files (excluded = ignored()'s semantics preserved exactly).
  assert.equal(res.output.length, 10, "exact last-match-wins: 10 negation re-included files, 30 excluded")
  assert.deepEqual(res.output.map(m => m.entry.path.replace(/\\/g, "/")).sort(), Array.from({ length: 10 }, (_, i) => `f${i}.txt`), "the re-included set is exactly f0..f9")
  assert.equal(totalTests, 41 * ruleLines.length, "every rule was evaluated for every entry (no truncation)")
  assert.ok(sizes.length > 1, "rules streamed across multiple messages")
  assert.ok(sizes.every(n => n <= 512), `every message ≤512 tests (got max ${Math.max(...sizes)})`)
})

test("rg stream extractor: field reorder, byte-level chunk permutation, key-like text content — row shape identical to rgParseLine (F1)", async () => {
  const engine = new JsGrepEngine()
  try {
    // Row shape MUST be bit-identical to the inline parser (rgParseLine):
    // { line, offset, text, submatches: [{ text, start, end }] }.
    const event = JSON.stringify({ data: { submatches: [{ match: { text: "x" }, start: 5, end: 6 }], absolute_offset: 9, lines: { text: "hello\n" }, line_number: 4 }, type: "match" }) + "\n"
    const rows = []
    const id = engine.openRgStream()
    const bytes = Buffer.from(event, "utf8")
    // byte-by-byte permutation: every chunk boundary in the stream
    for (let off = 0; off < bytes.length; off++) await engine.rgFeed(id, bytes.subarray(off, off + 1), false, off === 0)
    const row = await engine.rgFeed(id, null, true, false)
    rows.push(row)
    assert.deepEqual(rows[0], { line: 4, offset: 9, text: "hello\n", submatches: [{ text: "x", start: 5, end: 6 }] })
    // text containing key-like content must never be structurally mistaken
    // for keys (no indexOf false-hits): "line_number", "submatches" etc.
    // inside string values are ignored.
    const sneaky = JSON.stringify({ type: "match", data: { path: { text: "\"line_number\":7" }, lines: { text: "\"submatches\":[{\"match\":{\"text\":\"ZZZ\"}}\n" }, line_number: 11, absolute_offset: 0, submatches: [{ match: { text: "real" }, start: 0, end: 4 }] } }) + "\n"
    const id2 = engine.openRgStream()
    const sb = Buffer.from(sneaky, "utf8")
    for (let off = 0; off < sb.length; off += 3) await engine.rgFeed(id2, sb.subarray(off, Math.min(off + 3, sb.length)), false, off === 0)
    const row2 = await engine.rgFeed(id2, null, true, false)
    assert.deepEqual(row2, { line: 11, offset: 0, text: "\"submatches\":[{\"match\":{\"text\":\"ZZZ\"}}\n", submatches: [{ text: "real", start: 0, end: 4 }] })
    // non-match events (begin/end/summary) still yield null
    const id3 = engine.openRgStream()
    const nb = Buffer.from(JSON.stringify({ type: "begin", data: { path: { text: "f" } } }) + "\n", "utf8")
    for (let off = 0; off < nb.length; off += 5) await engine.rgFeed(id3, nb.subarray(off, Math.min(off + 5, nb.length)), false, off === 0)
    assert.equal(await engine.rgFeed(id3, null, true, false), null)
  } finally { engine.terminate() }
})

// ---------------------------------------------------------------------------
// Review round 5 finals: derived-promise ownership, dispose cancel semantics,
// explicit-file include subject, lease-at-close, ignore-batch abort gate,
// base64 JSON-unescape parity. (Red first, then fixed.)
// ---------------------------------------------------------------------------

test("rg stream: the worker dying before close never leaves the last-feed row pipe unhandled — rejection still surfaces via finish (F5-1)", async () => {
  const { createRgJsonStream } = await import("../src/search-rgstream.ts")
  const engine = new JsGrepEngine()
  const unhandled = []
  const onUnhandled = e => unhandled.push(e)
  process.on("unhandledRejection", onUnhandled)
  try {
    const stream = createRgJsonStream({
      openStream: () => engine.openRgStream(),
      parseInline: () => null,
      extract: (id, chunk, last, open) => engine.rgFeed(id, chunk, last, open),
    })
    stream.push(Buffer.from("{" + "a".repeat(70000), "utf8")) // oversized session opens; feed in flight
    await new Promise(r => setTimeout(r, 30))
    stream.push(Buffer.from("a}}\n", "utf8")) // the FINAL feed dispatches to the LIVE worker
    engine.terminate() // the worker dies mid-flight, before the final feed replies
    // The failure itself must stay loud (finish rejects — never a fake success).
    await assert.rejects(stream.finish())
    await new Promise(r => setTimeout(r, 50))
    assert.equal(unhandled.length, 0, `the derived last-feed promise must be handled at creation (got ${unhandled.map(String).join("; ")})`)
  } finally {
    process.removeListener("unhandledRejection", onUnhandled)
    engine.terminate()
  }
})

test("rg stream: dispose cancels an unterminated session — settles promptly and releases the worker stream context (F5-2)", async () => {
  const { createRgJsonStream } = await import("../src/search-rgstream.ts")
  const engine = new JsGrepEngine()
  try {
    const cancelled = []
    const stream = createRgJsonStream({
      openStream: () => engine.openRgStream(),
      parseInline: () => null,
      extract: (id, chunk, last, open) => engine.rgFeed(id, chunk, last, open),
      cancel: async id => { cancelled.push(id); await engine.rgStreamCancel(id) },
    })
    stream.push(Buffer.from("{" + "a".repeat(70000), "utf8")) // oversized line, NO newline ever arrives
    await new Promise(r => setTimeout(r, 30)) // the open feed settled
    await Promise.race([
      stream.dispose(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("dispose hung: the unterminated session is never cancelled")), 600)),
    ])
    assert.ok(cancelled.length >= 1, "dispose cancelled the live stream")
    assert.equal(engine.streams.size, 0, "the worker stream context is released, not just the host session")
  } finally { engine.terminate() }
})

test("async walker: an explicit single-file search applies include against the BASENAME — the original rule — never a root-relative subject (F5-3)", async () => {
  const rootDir = join("C:", "fixture", "r5file", "example.ts")
  // A FILE root: stat(rootDir) must report isFile (tinyFs always registers
  // its root as a directory, so this fixture is hand-rolled).
  const fixture = {
    stat: async p => {
      if (p === rootDir) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 13 }
      const e = new Error("missing"); e.code = "ENOENT"; throw e
    },
    realpath: async p => p,
    list: async () => [],
    read: async p => {
      if (p === rootDir) return Buffer.from("needle here\n", "utf8")
      const e = new Error("missing"); e.code = "ENOENT"; throw e
    },
    assert: async () => {},
  }
  const res = await authorizedSearch("grep", { pattern: "needle", include: "*.ts" }, invocation, rootDir, rootDir, {
    ...fixture,
    grep: (b, i) => jsGrep(b, i),
    matcher: { matchBatch: async tests => tests.map(t => new RegExp(t.src, t.flags).test(t.subject)) },
  })
  assert.equal(res.output.length, 1, `include *.ts must match the basename example.ts (got ${res.output.length}; subjects were ${res.output.length === 0 ? "root-relative (empty for the root file)" : "ok"})`)
})

test("runRg: the engine slot is released at CHILD CLOSE, not at the bounded settle — the caller never waits for the close (F5-4)", async () => {
  const signals = []
  let closeAt = 0
  const child = new EventEmitter()
  child.stdin = new EventEmitter(); child.stdin.end = () => {}
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = sig => {
    signals.push(sig ?? "SIGTERM")
    if (sig === "SIGKILL" && !closeAt) setTimeout(() => { closeAt = Date.now(); child.emit("close", null, "SIGKILL") }, 1200)
  }
  const released = []
  const t0 = Date.now()
  // timeout 30ms → TERM at ~30ms, SIGKILL at ~280ms, close at ~1480ms; the 1s
  // settle bound (~1030ms) therefore beats close.
  const result = await runRg("rg", ["x", "-"], Buffer.from("x"), {
    timeoutMs: 30,
    spawnFn: () => child,
    releaseOnClose: () => released.push(Date.now()),
  })
  const settleMs = Date.now() - t0
  assert.equal(result.error?.code, "ETIMEDOUT", "the caller settles bounded (never blocked on a close that lags)")
  await new Promise(r => setTimeout(r, 1600))
  assert.ok(closeAt > 0, "the child did close")
  assert.equal(released.length, 1, `released exactly once (got ${released.length})`)
  assert.ok(released[0] >= closeAt, `the slot must not be handed back before the child is confirmed dead (release at ${released[0] - t0}ms, close at ${closeAt - t0}ms, settle at ${settleMs}ms)`)
})

test("async walker: an abort during ignore-rule matchBatch streaming stops STARTING later batches (F5-5)", async () => {
  const rootDir = join("C:", "fixture", "r5ig")
  const entries = ["a.txt", "b.txt", "c.txt"]
  const ruleLines = Array.from({ length: 1200 }, (_, i) => `zz-${i}.bin`)
  const fixture = tinyFs(rootDir, [".gitignore", ...entries], [
    [join(rootDir, ".gitignore"), ruleLines.join("\n")],
    ...entries.map(e => [join(rootDir, e), "needle\n"]),
  ])
  const controller = new AbortController()
  let calls = 0
  const run = authorizedSearch("grep", { pattern: "needle" }, invocation, rootDir, rootDir, {
    ...fixture,
    grep: (b, i) => jsGrep(b, i),
    signal: controller.signal,
    matcher: { matchBatch: async tests => { calls++; if (calls === 1) controller.abort(); return tests.map(() => false) } },
  })
  await assert.rejects(run, error => error instanceof SearchStopped, "the abort surfaces as SearchStopped, never as a completed search")
  assert.equal(calls, 1, `no matchBatch may START after the abort landed (got ${calls} started batches; the old code ran ${calls - 1} late batches)`)
})

test("rg stream extractor: base64 fields are JSON-unescaped before decode — bit-parity with rgParseLine (F5-6)", async () => {
  const engine = new JsGrepEngine()
  try {
    // The WIRE must carry the RAW JSON escape `\u0051UJD` (single backslash
    // + u0051) — built explicitly so no JS/JSON layer expands it into plain
    // "QUJD" before the parser sees it. The parser (host JSON.parse AND the
    // extractor) must unescape \u0051 → Q BEFORE base64 (QUJD → "ABC").
    const bs = String.fromCharCode(92) // a literal backslash, unambiguous
    const line = '{"type":"match","data":{"lines":{"bytes":"' + bs + 'u0051UJD"},"line_number":1,"absolute_offset":0,"submatches":[{"match":{"bytes":"' + bs + 'u0051UJD"},"start":0,"end":3}]}}\n'
    assert.ok(line.includes(bs + "u0051UJD"), "the wire really carries the raw escape")
    const inline = await engine.parseRgLine(line)
    const id = engine.openRgStream()
    const bytes = Buffer.from(line, "utf8")
    // 2-byte chunks: the escape itself is split across feed boundaries
    // (backslash | u | 0 | 0 | 5 | 1 ...) — every escape state must survive.
    for (let off = 0; off < bytes.length; off += 2) await engine.rgFeed(id, bytes.subarray(off, Math.min(off + 2, bytes.length)), false, off === 0)
    const extracted = await engine.rgFeed(id, null, true, false)
    assert.deepEqual(extracted, inline, "extractor row must equal the JSON.parse-based row bit for bit")
    assert.equal(extracted.text, "ABC", "\\u0051UJD decodes to ABC after unescape (raw-byte accumulation would corrupt it)")
    assert.equal(extracted.submatches[0].text, "ABC", "match.bytes gets the same treatment")
  } finally { engine.terminate() }
})

// ---------------------------------------------------------------------------
// Review round 5 rework (F5-2 lifecycle only): dispose must settle locally
// and invalidate queued feeds at task start; late stdout after dispose must
// never reopen a stream; finish without endStream is the loud not-ended
// error. (Red first, then fixed.)
// ---------------------------------------------------------------------------

test("rg stream lifecycle: dispose settles locally, late stdout never reopens a stream, finish without endStream is loud (F5-2b)", async () => {
  const { createRgJsonStream } = await import("../src/search-rgstream.ts")
  const engine = new JsGrepEngine()
  try {
    let opened = 0
    const stream = createRgJsonStream({
      openStream: () => { opened++; return engine.openRgStream() },
      parseInline: () => null,
      extract: (id, chunk, last, open) => engine.rgFeed(id, chunk, last, open),
      cancel: id => engine.rgStreamCancel(id),
    })
    // (a) finish without endStream: the loud not-ended error, never a hang
    // or a partial success (this is DISTINCT from the worker-dead rejection
    // the F5-1 test exercises).
    stream.push(Buffer.from("{" + "a".repeat(70000), "utf8"))
    await new Promise(r => setTimeout(r, 30))
    await assert.rejects(stream.finish(), /not ended/)
    // (b) dispose settles even though the session can never finish.
    await Promise.race([
      stream.dispose(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("dispose hung: the cancelled session still gates settlement")), 600)),
    ])
    // (c) LATE stdout after dispose (the timeout-kill backstop delivers
    // trailing bytes): must be dropped — never a second openStream.
    const afterDispose = opened
    stream.push(Buffer.from("}}\n", "utf8"))
    stream.endStream() // exactly-once guard: already ended, must be a no-op
    await new Promise(r => setTimeout(r, 30))
    assert.equal(opened, afterDispose, `late stdout must never open a second stream after dispose (opened ${opened}, expected ${afterDispose})`)
    assert.equal(engine.streams.size, 0, "the cancelled stream context stayed released")
  } finally { engine.terminate() }
})

// ---------------------------------------------------------------------------
// Review round 5 rework 2 (F5-2 remaining two): positive task-start id check
// across worker generations, and the pending-final session must stay
// cancellable until the final feed settles. (Red first, then fixed.)
// ---------------------------------------------------------------------------

test("rg stream lifecycle: a feed queued behind a transport throw skips at task start on a fresh worker generation (F5-2d)", async () => {
  const gens = []
  const engine = new JsGrepEngine(() => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => {}
    const rec = { kinds: [], w }
    gens.push(rec)
    w.postMessage = m => {
      if (m.kind === "match") throw new Error("port closed (transport throw)")
      rec.kinds.push(m.kind)
      if (m.kind === "rgcancel") { setImmediate(() => w.emit("message", { seq: m.seq, ok: true, ack: true })); return }
      setImmediate(() => w.emit("message", { seq: m.seq, ok: true, ack: true }))
    }
    return w
  })
  try {
    const { createRgJsonStream } = await import("../src/search-rgstream.ts")
    const stream = createRgJsonStream({
      openStream: () => engine.openRgStream(),
      parseInline: () => null,
      extract: (id, chunk, last, open) => engine.rgFeed(id, chunk, last, open),
      cancel: id => engine.rgStreamCancel(id),
    })
    stream.push(Buffer.from("{" + "a".repeat(70000), "utf8")) // feed1 opens the stream on gen1
    await new Promise(r => setTimeout(r, 30))
    // Queue the transport-throw match FIRST, then the feed — synchronously,
    // so feed2's rgFeed entry check still passes and its task queues BEHIND
    // the match. The match's throw recycles the worker BEFORE feed2's task
    // starts, so feed2 must skip on the fresh generation.
    const pendingMatch = engine.matchBatch([{ src: "x", flags: "g", subject: "x" }]).catch(e => e)
    stream.push(Buffer.from("bbbb", "utf8")) // feed2 queued BEHIND the match
    const matchOutcome = await pendingMatch
    assert.ok(matchOutcome instanceof Error, "the transport throw recycled the worker")
    stream.dispose()
    await new Promise(r => setTimeout(r, 30))
    const gen2 = gens[1]
    assert.ok(gen2, "a second worker generation was created")
    assert.equal(gen2.kinds.filter(k => k === "rgfeed").length, 0, `the OLD generation's feed must never post to a fresh worker (gen2 kinds: ${gen2.kinds.join(",")})`)
    assert.equal(engine.streams.size, 0, "dispose invalidated the stream id")
  } finally { engine.terminate() }
})

test("rg stream lifecycle: dispose invalidates the pending-final session — cancel fires and queued data/final feeds never post (F5-2c)", async () => {
  const posted = []
  let pending = []
  const engine = new JsGrepEngine(() => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => {}
    w.postMessage = m => {
      if (m.kind === "rgfeed") { posted.push(m.last ? "final" : "data"); pending.push({ seq: m.seq, w }); return }
      setImmediate(() => w.emit("message", { seq: m.seq, ok: true, ack: true }))
    }
    return w
  })
  try {
    const { createRgJsonStream } = await import("../src/search-rgstream.ts")
    const cancelled = []
    const stream = createRgJsonStream({
      openStream: () => engine.openRgStream(),
      parseInline: () => null,
      extract: (id, chunk, last, open) => engine.rgFeed(id, chunk, last, open),
      cancel: id => { cancelled.push(id); engine.rgStreamCancel(id) },
    })
    stream.push(Buffer.from("{" + "a".repeat(70000), "utf8")) // held feed1 (never replies until released)
    await new Promise(r => setTimeout(r, 30))
    stream.push(Buffer.from("abc\n", "utf8")) // data feed + FINAL feed queue behind the held feed1
    const postsAtDispose = posted.length
    stream.dispose() // must invalidate the session even though its final feed is unsettled
    await new Promise(r => setTimeout(r, 10))
    assert.equal(cancelled.length, 1, `dispose must cancel the pending-final session (got ${cancelled.length} cancels)`)
    // release the held feed: the queued data+final feeds must SKIP, never post
    for (const p of pending.splice(0)) p.w.emit("message", { seq: p.seq, ok: true, ack: true })
    await new Promise(r => setTimeout(r, 30))
    assert.equal(posted.length, postsAtDispose, `no queued feed may post after dispose (late posts: ${posted.slice(postsAtDispose).join(",")})`)
    assert.equal(engine.streams.size, 0, "the stream id stayed invalidated")
  } finally { engine.terminate() }
})

// ---------------------------------------------------------------------------
// Review round 5 rework 3 (F5-2 final two): ALL pending ids must be tracked
// and invalidated by dispose, and a lost generation must reject loudly —
// never a silent 0-row success. (Red first, then fixed.)
// ---------------------------------------------------------------------------

test("rg stream lifecycle: dispose invalidates EVERY pending id — two oversized lines with queued finals both cancel, neither posts late (F5-2e)", async () => {
  const posted = []
  const pending = []
  const engine = new JsGrepEngine(() => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => {}
    w.postMessage = m => {
      if (m.kind === "rgfeed") { posted.push(m.last ? "final" : "data"); pending.push({ seq: m.seq, w }); return }
      setImmediate(() => w.emit("message", { seq: m.seq, ok: true, ack: true }))
    }
    return w
  })
  try {
    const { createRgJsonStream } = await import("../src/search-rgstream.ts")
    const ids = []
    const cancelled = []
    const stream = createRgJsonStream({
      openStream: () => { const id = engine.openRgStream(); ids.push(id); return id },
      parseInline: () => null,
      extract: (id, chunk, last, open) => engine.rgFeed(id, chunk, last, open),
      cancel: id => { cancelled.push(id); engine.rgStreamCancel(id) },
    })
    stream.push(Buffer.from("{" + "a".repeat(70000), "utf8")) // line1 opens id1; feed held
    await new Promise(r => setTimeout(r, 30))
    stream.push(Buffer.from("}\n", "utf8")) // line1 ends: data1 + final1 queued behind the held feed
    stream.push(Buffer.from("{" + "b".repeat(70000) + "}\n", "utf8")) // line2: a SECOND pending id (id2), data2 + final2 queued
    const postsAtDispose = posted.length
    stream.dispose()
    await new Promise(r => setTimeout(r, 10))
    assert.deepEqual([...cancelled].sort((a, b) => a - b), [...ids].sort((a, b) => a - b), `dispose must invalidate EVERY pending id (cancelled ${JSON.stringify(cancelled)}, open ids ${JSON.stringify(ids)})`)
    for (const p of pending.splice(0)) p.w.emit("message", { seq: p.seq, ok: true, ack: true })
    await new Promise(r => setTimeout(r, 30))
    assert.equal(posted.length, postsAtDispose, `no queued feed of ANY pending id may post after dispose (late posts: ${posted.slice(postsAtDispose).join(",")})`)
    assert.equal(engine.streams.size, 0, "every stream id stayed invalidated")
  } finally { engine.terminate() }
})

test("rg stream lifecycle: a live stream whose worker was recycled under it (no dispose) rejects finish loudly — never a silent 0-row success (F5-2f)", async () => {
  const pending = []
  let throwNextMatch = false
  const engine = new JsGrepEngine(() => {
    const w = new EventEmitter()
    w.unref = () => {}
    w.terminate = async () => {}
    w.postMessage = m => {
      if (m.kind === "match") {
        if (throwNextMatch) throw new Error("port closed (transport throw)")
        pending.push({ seq: m.seq, w })
        return
      }
      // rgfeed/rgcancel on a live generation are held — the test releases them
      pending.push({ seq: m.seq, w })
      return
    }
    return w
  })
  try {
    const { createRgJsonStream } = await import("../src/search-rgstream.ts")
    const stream = createRgJsonStream({
      openStream: () => engine.openRgStream(),
      parseInline: () => null,
      extract: (id, chunk, last, open) => engine.rgFeed(id, chunk, last, open),
    })
    const heldMatch = engine.matchBatch([{ src: "x", flags: "g", subject: "x" }]).catch(e => e) // holds the chain
    await new Promise(r => setTimeout(r, 30)) // A is POSTED and held before the flag flips (the chain is microtask-ordered)
    throwNextMatch = true
    const throwingMatch = engine.matchBatch([{ src: "y", flags: "g", subject: "y" }]).catch(e => e) // queued: transport throw → recycle
    // The legal live stream queues behind the throwing match: open feed,
    // its data and FINAL — all pending on the chain when the recycle hits.
    stream.push(Buffer.from("{" + "a".repeat(70000), "utf8"))
    stream.push(Buffer.from("}\n", "utf8"))
    for (const p of pending.splice(0)) p.w.emit("message", { seq: p.seq, ok: true, ack: true, rows: [] }) // release A → B runs → throws → recycle
    const [a, b] = await Promise.all([heldMatch, throwingMatch])
    assert.ok(!(a instanceof Error), "the held match completed normally")
    assert.ok(b instanceof Error, `the transport throw recycled the worker (got ${String(b)})`)
    // NO dispose: the stream is alive and legal, its worker is gone.
    stream.endStream() // the producer flushed — the rejection below is the LOST GENERATION, not the not-ended guard
    await assert.rejects(stream.finish(), /rg stream lost/, "a lost generation must reject finish loudly (never rows:0 success)")
  } finally { engine.terminate() }
})

// ---------------------------------------------------------------------------
// Review round 5 final: cancelled-stream MARKER lifecycle — reclaimed after
// the serial queue drained that id's old feeds (early returns and
// terminate included), never early enough to resurrect a queued feed.
// (Red first, then fixed.)
// ---------------------------------------------------------------------------

test("js engine: cancelled-stream markers are reclaimed once the serial queue drained them — zero heap across 32 cycles, survive-free after terminate (F5-2g)", async () => {
  const engine = new JsGrepEngine() // REAL worker: drain runs the actual serial chain
  try {
    for (let i = 0; i < 32; i++) {
      const id = engine.openRgStream()
      await engine.rgFeed(id, Buffer.from("x"), false, true) // one real feed per cycle
      engine.rgStreamCancel(id) // explicit cancel — the marker must not outlive its queued feeds
    }
    // A real matchBatch forces a serial drain of everything queued.
    const rows = await engine.matchBatch([{ src: "x", flags: "g", subject: "x" }])
    assert.deepEqual(rows, [true])
    assert.equal(engine.cancelledStreams.size, 0, `markers must be reclaimed after their old feeds passed the serial queue (got ${engine.cancelledStreams.size} after drain)`)
    engine.terminate()
    assert.equal(engine.cancelledStreams.size, 0, `terminate must leave no marker heap either (got ${engine.cancelledStreams.size})`)
  } finally { engine.terminate() }
})
