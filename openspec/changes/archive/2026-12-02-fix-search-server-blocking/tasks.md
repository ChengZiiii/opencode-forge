## 1. Pre-Implementation Probes & Failure Regression (Run First — Facts Before Code)

- [x] 1.1 DONE — Probe P1 (mechanism selection) on isolated v2.4.2 host. Evidence: workspace `archive/2026-12-02-search-fix-probes/results/p1-mech-2026-12-01T20-20-08-046Z.json` (appVersion 2.4.2, 9-axis isolation incl. HOME/USERPROFILE, node:http driver, case ≤20s / total 90s budget, own processes reaped). Facts: sync grep-no-match wall 5247ms; async arm grep-no-match wall 4954ms with concurrent create RTT 7.12ms, health p50 1.56ms, 0 failures; async glob 74.58ms; worker arm pathological-8MB contained (health p50 1.34ms); same pathological regex on-loop blocked a create for 1201ms (health p50 543ms). **Selection: D1 = full async (fs/promises + async spawn, per-call cap 4 + process budget 32, setImmediate yielding); D5 = worker_threads isolation for jsGrep (budget cannot bound a single matchAll).** Drivers: run-p1-mech.mjs, probe plugin `plugin/zz-search-fix-probe/`, capture-server.mjs.
- [x] 1.2 DONE — Probe P2 (real cancel propagation) via REAL turn (fake provider forced a grep tool_call), same isolation. Evidence: `results/p2-signal-2026-12-01T20-22-39-892Z.json` — invocation keys `[sessionID, agent, messageID, id, progress, signal]`; `signal` is a lazy GETTER descriptor (enumerable+configurable; first read engages the host stop listener — official v2.4.2 bundle offset 180584456 `get signal(){return y(),C}`); v1 `abort` absent; reading the getter clean; POST interrupt → abort DELIVERED to the running search in 417ms → wrapper stopped ≤1ms → settled "aborted" at 418ms (never a success body) → post-abort health 0.84ms. All assertions true. D3 implemented as AbortController forwarding (external read once in wiring; v1 `abort` fallback kept) + stop-the-blocker (children kill, limiter stop, js engine terminate).
- [x] 1.3 DONE — F0 regression baseline recorded in the P1 run itself: `forge-parallel-grep-glob` case — parallel searches wall 7268ms with concurrent session create failing (ECONNRESET), health degraded to hundreds of ms; matches the frozen workspace baseline `archive/2026-12-02-search-server-stall/results/ab-fair-all-100f-20d-*.json`. This is the before/after evidence section 5's E2E must flip (real-child E2E remains section 5's GATE, not self-checked here).

## 2. Implementation & Unit Tests (Per Probe-Selected Design)

> ROUND-3 CORRECTION: the review (section 2R) FAILed parts of this section's
> round-2 claims — the engine-gate handoff (2.1), the abort-during-drain/ask
> settlement and queued-flush ordering (2.2), the worker deadline collateral
> (2.3), and the rg output parsing limits (2.2/2.4) were defective as originally
> claimed. Section 2R is the authoritative record for those mechanisms; the
> 2.x text below is retained as the round-2 history, not as current claims.

- [x] 2.1 DONE — Non-blocking conversion per P1/D1: `plugin.ts` search wiring region — async traversal seams (`lstatAsync`/`readdirAsync`/`realpathAsync`/`openAsync`), engine child via async `runRg` (src/search-engine.ts; spawnSync result shape {status, stdout, stderr, error} preserved so the `startupFailed` gate keeps exact codes), bytes-via-stdin unchanged (rg never receives paths), config read off-loop (fs/promises). Bounded concurrency: per-call limiter 4 + process-wide budget 32 (src/search-pool.ts) + process-wide engine spawn gate 8 with abort-cancellable wait; setImmediate yields at every admission boundary. jsGrep fallback isolated in worker_threads (src/search-worker.ts, fixed literal worker source, structured data only). Identity checks preserved and tightened (read loop to EOF; growth-past-cap → sentinel; shrink/ino/dev/realpath change → "Search target changed"). `src/search-authorized.ts` seams async-tolerant (`T | Promise<T>`). Tests: tests/search-async.test.mjs (28 pass: identity ordering, cap/budget, gate, startupFailed shape).
- [x] 2.2 DONE — Cancellation + timeout per P2/D3: external signal read once (`readInvocationSignal`) → AbortController forwarding → 120s per-call timeout sets timedOut and aborts; every spawned rg child tracked and killed on abort/timeout with SIGKILL escalation (`killChild` in src/search-engine.ts); walker checks the signal between entries, before/after reads, after permission asserts, in ignore/globalIgnore discovery, and before the native delegate; queued scan jobs flush on abort (limiter.stop before drain — no waiting behind unrelated slots); engine-gate wait rejects on abort. Settlement: `SearchStopped` → wiring returns `stoppedSearchResult` (aborted/timed_out metadata, NO `Found N matches` body) — never fake success. D4: actual-size read (+1 growth detect), streaming capped stdout (32MiB), rg --json parsed line-by-line capped at `limit` rows (document order = lexicographic per file, so first-N is best-N). Tests: cancel mid-walk (reads stop at 1), pre-aborted walk does zero reads, pending-permission-ask abort does no late reads, timeout → ETIMEDOUT, abort → AbortError marker, escalation fires.
- [x] 2.3 DONE — D5 per probe selection: worker isolation ONLY (src/search-worker.ts). NO in-process regex fallback exists: worker start failure / transport death / terminated → file SKIPPED WITH DISCLOSURE ("file skipped to keep the server loop responsive") — repro test proves a pathological `(a+)+$` on 200KB with a null factory returns instantly (no hang = no on-loop regex). Worker deadline (10s default) RECYCLES the worker (next file respawns fresh — one pathological file cannot blind the search; repro test: deadline → skip notice → next normal file succeeds) and every skipped file is disclosed (test: terminated engine still emits per-file disclosure). Invalid regex keeps the exact historical SyntaxError query-error semantics. Normal searches byte-identical: worker-vs-jsGrep parity pinned on shared fixtures incl. unicode/byte offsets (tests/search-async.test.mjs).
- [x] 2.4 DONE — Semantics preservation: pre-existing suites run UNMODIFIED — search-authorized/search-behavior/search-core/search-js: 93/94 pass (2026-12-02 run). The single failure, tests/search-wiring.test.mjs, is a module-LOAD SyntaxError thrown inside the parallel change's uncommitted mid-state file `src/config-rpc-sync.ts:827` (`await` in a non-async function, "fix-thought-level-native-variants" block — outside this change's exclusive scope; blocks the whole test file at import). Same mid-state explains the one `npx tsc --noEmit` error (`src/dispatch-depth.ts:272`); all search files typecheck clean. Engine disclosures flow through ONE notice channel (grep seam 3rd arg) into the result content before the footnote (test: skip disclosure visible in content).

## 2R. Review Round 3 — Verdict FAIL, Directed Rework (2026-12-02, in progress)

Reviewer returned FAIL with 6 findings on the round-2 implementation. Rework done per finding, repro-first (each new test proven to FAIL against the reverted old logic before the fix was kept), targeted runs only (no full suite, no build, no publish). Tests: tests/search-async.test.mjs now 39/39 pass (`node --test --test-timeout=8000`); pre-existing search-authorized/behavior/core/js 93/93 unmodified; search-wiring 6/6 (loads again after the parallel change's mid-state compiled); `npx tsc --noEmit` exit 0.

- [x] 2R.1 DONE — Finding 1 (BLOCKER gate handoff double-count, search-pool release/waiter double increment; 8 holders + 8 waiters all released yet the next acquire still pended; the old test's 10-releases-for-9-acquires masked it). Rework: single-counting ownership model — `engineSlots` is the FREE-slot count; release = one increment + direct transfer that CONSUMES the slot (`engineSlots--` per admitted waiter), invariant `engineSlots + live holders == 8` at every instant. Test "engine gate exact sequence — 8 holders + 8 queued, paired releases, zero drift (review probe 1)": releases 8 holders, asserts the 8 queued enter, releases them, then 8 fresh prompt acquires + 9th pends + ONE release admits exactly one (held stays 8). Repro-first demonstrated: temporarily removing the transfer's `engineSlots--` made this test FAIL (held 9 after one release), restored → PASS.
- [x] 2R.2 DONE — Finding 2 (abort while parked on an unrelated holder — pending permission ask at search-authorized drain phase and the drain itself waited for unrelated slots before settling). Rework: abort listener raced against `seams.assert(...)` (per-call listener, own `finally` cleanup), `limiter.drain()` raced against abort-settled with `limiter.stop()` on abort before re-drain, `checkStopped()` re-inserted between the last realpath check and the read, native delegate wrapped in `raceAbort(seams.delegateNative(signal))` with a `stopped()` guard before dispatch. Tests: "abort during drain settles without waiting for unrelated process-budget holders (probe 2)" (32 unrelated budget holders; abort must settle SearchStopped + reads 0 BEFORE any unrelated release) and "pending permission ask with abort settles independently (probe 2b)" (entered-marker ask pends, abort settles <150ms, releaseAsk afterwards, zero late fs events).
- [x] 2R.3 DONE — Finding 3 (quadratic waiter registration + unbounded queueing + glob/include/ignore regex still on-loop + PATH resolution on-loop). Rework: per-limiter single flag-guarded process-waiter (`processWaiterRegistered`, release loop wakes all); bounded production window `SCAN_QUEUE_WINDOW=8` — the walk PARKS (abort-raceable) instead of enqueueing the whole tree; include-glob and ignore rules evaluated off-loop via the SAME serialized matcher worker (`seams.matcher.matchBatch`, host compiles globs with its own `strictGlobToRegExp`/`globToRegExp`, only `(src, flags, subject)` crosses — no second glob implementation); matcher throw → host fallback with disclosure (semantics unchanged); `resolveRgBinaryAsync` (fs/promises access) replaces on-loop `existsSync` for engine PATH resolution. Tests: "bounded production window (probe 3)" (1000 gated reads: visited/enqueued stops at the small window before any release), "matchBatch ignore semantics — negation, anchoring, directory rules — identical to host evaluation (probe 4)", matcher seams covered by the probe-3/probe-4 runs.
- [x] 2R.4 DONE — Finding 4 (rg invocation lacked `--max-count`; full-stdout split/JSON.parse burst on the main thread; one legal dense line could trip E_RANGE even at limit 1). Rework: `--max-count` passed when limit is a safe integer (limits matching LINES only); grep stdout parsed as a true byte-level stream — `createByteLineSplitter` (src/search-engine.ts; UTF-8 split-safe across chunks, `flush()` for the trailing partial line, >64MiB single line throws loudly) with lines ≤64KiB parsed inline and oversized `--json` events queued for the worker's off-loop `JSON.parse` (`parseRgLine` mirrors `parseRgLineHost` exactly: >2000 text → slice+`...`, submatches sliced to 100, bytes variant decoded); streaming mode retains no full stdout (no E_RANGE on legal dense input); `onStdoutEnd` flushes before settle so the last data-then-close ordering cannot drop a line. Tests: splitter UTF-8-across-chunks + trailing flush + early-stop + byte guard; "parseRgLine mirrors host mapping exactly"; "real rg 800KiB all-x single line with limit 1 — no E_RANGE, line + 100 submatches + truncated text (probe 5)" (real rg 15.2.0 binary ran, ~37MB single JSON event through splitter → worker parse; error undefined, text length 2003 = 2000 + 3-dot ellipsis).
- [x] 2R.5 DONE — Finding 5 (one worker's deadline recycle dropped ALL concurrent pending tasks — innocent files skipped). Rework: serialized worker admission — ONE task at a time via an internal promise chain; the deadline starts only when the task OWNS the worker (queued time not counted), so a slow task's recycle can never punish a queued innocent. Test "concurrent deadline isolation (probe 7)": two runs submitted before awaiting (slow 20ms deadline + innocent 10000ms deadline), only the slow one skips with disclosure, the innocent finds its needle on the fresh worker, ≥2 workers created. Repro-first demonstrated: temporarily bypassing the serial chain made this test FAIL, restored → PASS.
- [x] 2R.6 DONE — Finding 6 (readBounded test asserted zeros in an unfilled allocUnsafe buffer — fixture reported lengths without writing). Rework: the fake fd fixture FILLS the buffer (`buffer[offset + i] = (position + i) % 251`) and the test compares full content against the expected byte pattern; short-read loop, cap+1 growth sentinel, shrink/ino/realpath mismatch all re-asserted against the filled fixture (probe 8).
- [ ] 2R.7 OPEN — Not yet validated (NOT all-green; recorded honestly): wiring-level validation of the streaming pipeline against a real rg child inside the plugin wiring itself is exercised only indirectly (unit pipeline mirrors the wiring exactly; search-wiring.test.mjs 6/6 covers wiring load/shape, not the 800KiB leg); the full gate remains sections 4-5 (bundle build, real-host E2E, cancellation/permission/link regression on the real host) — dispatched by the main controller, not self-ticked here.

## 2R4. Review Round 4 — Verdict FAIL, Directed Rework (2026-12-02, in progress)

Reviewer returned FAIL with 5 findings (F1-F5) on the round-3 implementation.
All 12 counterexample tests were written FIRST and genuinely run RED (2026-12-02
run: 12 run, 0 pass, 10 fail + 2 attributed to their run legs) before any fix
landed. This section SUPERSEDES 2R.3's "matcher throw → host fallback" and
2R.4's "oversized event queued for worker JSON.parse" — both mechanisms are
GONE (host fallback removed per review: matcher failure is a loud query error;
oversized `--json` events are now incrementally EXTRACTED in the worker — the
whole event is never buffered or `JSON.parse`d anywhere).

- [x] 2R4.1 DONE — F1 (BLOCKER, real rg 15.2.0: a 1,400,001-byte single-line
  `x` match produces a 73,377,910-byte `--json` event > the 64MiB loud guard —
  probe evidence `archive/2026-12-02-search-fix-probes/tmp-r4/big.txt` +
  `colslim.json`; `--max-columns` empirically does NOT bound `--json` event
  size, identical 73,378,565-byte event with/without). Fix WITHOUT raising any
  cap: streaming line splitter with `inlineMaxBytes` switch — oversized lines
  stream their raw bytes (prefix once, then raw pieces, `(empty, true)` at the
  newline; no whole-line buffering, historical 64MiB loud guard retained when
  no streaming consumer) into `createRgJsonStream` (src/search-rgstream.ts),
  which feeds bounded chunks (fixed in-flight window 8, backlog ≤256 → loud
  failure, real `pause()`/`resume()` flow control on child stdout) to a worker
  STRUCTURAL JSON tokenizer (src/search-worker.ts `newExtractor`/
  `feedExtractor`): captures exactly what `rgParseLine` kept (line_number,
  absolute_offset, lines.text first 2001 units or lines.bytes decoded with
  8KiB cap, first 100 submatch objects `{text,start,end}`), bounded memory
  regardless of event size; never stores all oversized events to close; worker
  failure = loud query error (NO host `JSON.parse` fallback). rg field order is
  NOT a contract — keys recognized only at structural positions (escaped
  quotes/backslash, `\uXXXX`, raw UTF-8 across chunk boundaries, skip-state for
  unknown values incl. nested containers/strings). streamID isolation: dead
  stream feed → "rg stream lost" error (never re-parses half-consumed events on
  a fresh worker). Tests: "runRg streaming: real rg 1,400,001-byte single line
  (73MB event)" (real rg binary; error undefined, 1 row, text 2003, first
  submatch exact); "rg stream extractor: field reorder, byte-level chunk
  permutation, key-like text content — row shape identical to rgParseLine"
  (pure core: byte-by-byte feeds, reordered fields, sneaky key-like text, non-
  match → null); probe harness `archive/2026-12-02-search-fix-probes/tmp-r4/
  extractor-harness.cjs` 12/12 (chunk splits 1/3/5/7/11/13/23/97/65536, 800k
  submatches bounded at 100, escapes+unicode truncation, base64 variant +
  over-cap, raw truncation). During bring-up three state-machine defects were
  found and fixed by byte-level traces: missing colon skip after keys, missing
  `strOpen` reset at key close, close-quote consumed without advancing the
  index (re-fed into the after-state → dead), match-object nesting misread as
  submatch end (new MATCH_AFTER state), number-state colon choke. ONE MORE
  defect found by the combined-suite regression (F1 passed solo, 0 rows when
  run under load, twice): `finish()` snapped the tracking list at
  `Promise.all` call time while the final feed was still queued in the feed
  backlog — its row promise joined only at dispatch (after the await) and was
  never observed (silent 0 rows, no failure). Fix: `finish()`/`dispose()` now
  await FULL quiescence (in-flight 0 + backlog empty + final feed dispatched,
  settle-notification driven; a failed stream exits the wait under its loud
  error instead of hanging); `endStream()` is exactly-once (second flush would
  fire a second final feed); a `finish()` without a prior `endStream()` throws
  loudly (no partial success, no hang). Evidence: 14/14 diagnostic runs (8
  solo + 6 under concurrent suite load, chunk-boundary variance logged) all
  row-ok after the fix, previously failing configuration; deadline expiry on
  a feed task still rejects loudly (no timeout-early-success).
- [x] 2R4.2 DONE — F2 (BLOCKER, worker lifecycle). (a) postMessage synchronous
  throw: the run entry is pulled out of the pending map BEFORE recycle, the
  SAME `run` promise carries the rejection (no orphan promise → test asserts 0
  `unhandledRejection` while the caller's catch handles it). (b) a matchBatch
  queued behind `terminate()` never respawns a worker: dispatch checks
  `terminated` FIRST at task start and rejects "search worker unavailable"
  (test: two held matchBatches, terminate, both reject, worker created count
  stays 1). (c) rejection ownership is unique: recycle rejects only entries it
  pulls, never an entry already rejected elsewhere.
- [x] 2R4.3 DONE — F3 (runRg kill/settle discipline). `finish()` no longer
  clears the escalation kill — the kill sequence runs to completion; settle
  happens at child CLOSE (slot effectively released at close): consumer-throw
  settles via a bounded arm (close or 1s), the settled-guard prevents double
  flush, escalate survives until the close handler clears it. Zero-spawn abort:
  the pre-spawn `setImmediate` yield is followed by a signal check that returns
  the aborted shape without spawning (test: aborted-after-yield → error
  AbortError, zero spawn calls). Test: fake child ignores TERM, consumes
  SIGKILL → close; asserts SIGKILL fired and settle waited for close (~240ms
  floor), not for the early run return.
- [x] 2R4.4 DONE — F4 (abort/drain/delegate races). (a) drain race: the abort
  side winning no longer unconditionally awaits `allSettled(scanJobs)` first —
  the abort arm is pre-resolved when the signal is already aborted, the first
  race is `drain vs abort`, and only the clean-drain branch drains; the abort
  branch races `allSettled vs abort` and throws `SearchStopped` (test: parked
  in-flight scans, abort settles < 500ms with active scans still parked).
  (b) an ACTIVE grep worker terminates/settles immediately on its own signal
  (abort listener calls `terminate()` with its own finally cleanup — test:
  fake never replies, abort settles < 500ms, terminated count ≥ 1, result []
  with disclosure), not in a `finally` after other work. (c) `checkStopped()`
  inserted between the ignore-file realpath identity check and the read (test).
  (d) the native delegate receives the COMBINED signal (delegate signal if the
  host gave one, else the invocation signal) instead of the raw invocation
  view, and a post-return `signal.aborted` check throws `SearchStopped`.
- [x] 2R4.5 DONE — F5 (matcher semantics — CORRECTED mid-round). First attempt
  (matcher failure → filter-skip over-inclusive + rule matrix truncated at
  8192 tests keeping tail rules) was REJECTED by review as an ignore/include
  semantics change; it is GONE. Corrected implementation preserves EVERY
  rule's semantics exactly: ALL rules stream in order in messages ≤512 tests
  (`MATCH_BATCH_MESSAGE_TESTS`, one message in flight), per entry the walker
  keeps only the LAST applicable matching rule's absolute index per context
  (`lastIdx[4]`, context = anyGit×2 + isDir) and consumes it visit-time —
  bit-exact `ignored()` last-match-wins with O(entries) memory (N×R never
  retained). Matcher failure = LOUD query error propagated (worker unavailable
  surfaces as a query error; NEVER a successful result containing unauthorized
  paths, no host re-run of the user regex) — both the directory matrix and the
  explicit-file include leg (tests: matcher throw → `assert.rejects` on both
  legs). `SearchStopped` propagates unchanged. Tests: "ALL ignore rules stream
  in ≤512-test messages with exact last-match-wins across slice boundaries"
  (909 rules, 41 entries; rule 0 excludes `*.txt`, last 10 rules re-include
  f0..f9 ACROSS the 512-test slice boundary; asserts exactly 10 output files,
  `totalTests === 41 × rules`, every message ≤512) and the 512-split message
  cap test.
- [ ] 2R4.6 OPEN — Not yet validated (recorded honestly): the wiring leg of the
  F1 stream inside plugin.ts is exercised by search-wiring 6/6 (module shape)
  only; a real-host E2E of a dense-line search through the plugin remains
  section 5's gate. Bundle build (`npm run bundle`), full `npm test`, `npm
  pack` remain sections 4-6 — dispatched by the main controller.

Current targeted state (this round, 2026-12-02): combined search suites
(all six files, one runner — the configuration that exposed the finish race)
151/151 across FIVE consecutive rounds; extractor probe harness 12/12;
`npx tsc --noEmit` exit 0. These are minimum-bar results, not verification —
gates remain sections 3-5.

## 2R5. Review Round 5 Finals — 4 + 2 Directed Fixes (2026-12-02, in progress)

Reviewer finals: first batch of 4 + 2 additions. All six repro tests written
FIRST and run RED (4 fail + 2 passing-for-the-wrong-reason initially, then
scenario-corrected to genuine red: F5-1's final feed was created after
terminate — sync-rejected so handlers attached same-turn; corrected to
terminate DURING the in-flight final feed) before the fixes landed. No other
passing behavior touched.

- [x] 2R5.1 DONE — F5-1: the last-feed row pipe (`settled.then(row => …)`) is
  handled AT CREATION; the rejection still surfaces loudly via `settled` in
  tracking (finish rejects — never a fake success). Red: worker terminated
  mid-flight on the final feed → 1 unhandledRejection; green: 0.
- [x] 2R5.2 DONE — F5-2: dispose CANCELS an unterminated session instead of
  detaching: host session dropped, undispatched backlog cleared (no promises
  to orphan), and a new `cancel` seam releases the WORKER-side extractor
  context (`JsGrepEngine.rgStreamCancel` → `rgcancel` op deletes the EXTRACTS
  entry on the serial chain, after any in-flight feed). In-flight feeds still
  settle via their dispatch deadline (never hangs). Red: dispose hung forever
  (engine-error path would wait); green: dispose resolves < 600ms, engine
  streams set back to 0.
  REWORK (review confirmed 5 of 6, F5-2 lifecycle only): (a) the id is now
  invalidated SYNCHRONOUSLY into `cancelledStreams` and every queued rgfeed
  re-checks it at TASK START — a feed queued behind a held task while
  dispose ran SKIPS at dispatch (never posts a feed for a cancelled
  stream); the `rgcancel` cleanup is posted in the BACKGROUND (fire-and-
  forget, own rejection handler — a wedged worker settles at its own
  deadline without surfacing or poisoning the shared chain); dispose now
  settles LOCALLY and immediately (it never awaits in-flight feeds). (b)
  `push` drops everything after end/dispose — late stdout (the timeout-kill
  backstop delivers trailing bytes) can never reopen a second stream, and
  `runRg` also stops delivering stdout data to the consumer after settle.
  (c) two test-quality fixes: the lifecycle test now covers the loud
  not-ended finish (distinct from F5-1's worker-dead rejection), late
  stdout after dispose (red: `openStream` called twice), and the exactly-
  once endStream no-op; F5-6's wire is built explicitly
  (`String.fromCharCode(92)`) so the parser really receives the raw
  `\u0051UJD` escape — the old test's backslash had been collapsed into a
  JS unicode escape (wire carried plain "QUJD", exercising nothing) — with
  2-byte chunks splitting INSIDE the escape. Red demonstrated by temporary
  unescape bypass (raw-byte accumulation → test fails), restored → green.
  REWORK 2 (the two F5-2 remainders): (a) the task-start check is now
  POSITIVE — `streams` is a Map id → worker GENERATION, bound at
  `openRgStream` (which also ensures the worker); a queued rgfeed runs only
  when the id is registered AND the current worker is that generation. A
  recycle clears the map and bumps the generation, so a cancelled OR
  recycled stream's queued feeds skip on ANY generation — the negative
  cancel-set (which a recycle used to wipe, resurrecting cancelled queued
  feeds on the fresh worker) is GONE; `rgStreamCancel` is a plain map
  delete. Red: held feed → queued transport-throw match → queued feed →
  fresh generation RECEIVED the old feed post (`gen2 kinds: rgfeed`);
  green: gen2 kinds contain no rgfeed. (b) the session stays tracked until
  its final feed SETTLES (`done` flag instead of a null-out at dispatch; a
  later oversized line opens a fresh stream instead of feeding a finished
  tokenizer): dispose landing in the pending-final window still cancels
  the id, and the queued data+final feeds skip at task start (no late
  post). Red: 0 cancels; green: exactly 1 cancel, zero late posts.
  Tests F5-2d/F5-2c red-first (failure reasons confirmed verbatim:
  "gen2 kinds: rgfeed" / "got 0 cancels"), then green.
  REWORK 3 (the two F5-2 finals): (a) pending ids are tracked in an
  `activeIds` map from openStream until each final feed SETTLES — two
  oversized lines can have two finals in flight at once, and dispose
  invalidates EVERY one (the single-session slot let id1's queued final
  late-post after only id2 was cancelled). A done-but-unsettled session is
  closed for new lines (a later oversized line opens a fresh stream). Red:
  `cancelled [2], open ids [1,2]` + id1 posts after dispose; green: both
  cancelled, zero late posts. (b) cancel vs lost-generation are DISTINCT:
  explicitly cancelled ids keep a marker that SURVIVES a recycle (queued
  feeds skip silently, bounded per disposed stream); a LIVE stream whose
  worker was recycled under it (no dispose) has its queued feeds —
  including the final — REJECT "rg stream lost" so finish rejects loudly.
  A silent resolve(null) there would let a legal 70KB hit finish as a
  0-row success (error evidence destroyed). Red: finish resolved with 0
  rows; green: finish rejects /rg stream lost/. Tests F5-2e/F5-2f
  red-first, then green.
  REWORK 4 (F5-2d/e/f verdict 3/3, marker lifecycle): the explicit-cancel
  marker is RECLAIMED by a finalizer chained at cancel position — once
  everything queued BEFORE the cancel has passed the serial queue (this
  id's old feeds: early returns, task-start skips and terminate-rejections
  included), the marker is dropped. A feed queued after the cancel is
  impossible (the entry check rejects post-cancel callers), so the reclaim
  can never resurrect a queued feed. Red (real-worker drain regression
  F5-2g): 32 open/feed/cancel cycles + matchBatch drain left
  `cancelledStreams.size === 32` (persists after terminate); green: 0
  after drain and after terminate. Lost-generation loud failure kept
  (F5-2f green).
- [x] 2R5.3 DONE — F5-3: an explicit single-file include evaluates the
  BASENAME (the original matchGlob rule) — for the root file itself a
  root-relative subject was the empty string and `*.ts` could never match
  (silent 0 results). Red: subject was "" → 0 results; green: subject
  "example.ts" → 1.
- [x] 2R5.4 DONE — F5-4: lease release is bound to the child's CONFIRMED
  death: `runRg releaseOnClose` is invoked exactly once per run — at child
  CLOSE, or synchronously when no child was ever spawned (pre-spawn abort /
  spawn throw); the 1s bounded settle no longer releases. The caller never
  waits for a lagging close (no finally-await hang) while the gate keeps
  counting the real child (global concurrent children ≤ 8 at every instant).
  Red: slot released at the ~1s bound while the child lived until ~1.5s;
  green: release timestamp ≥ close timestamp, caller settled bounded.
- [x] 2R5.5 DONE — F5-5: every ignore-rule matchBatch re-checks the signal
  BEFORE it may start (`checkStopped()` at the inner rules-loop top): an
  abort landing inside batch 1 (3 entries × 1200 rules → 8 batches) no
  longer lets the 7 late batches start. Red: 8 batches started; green: 1
  started + SearchStopped surfaced.
- [x] 2R5.6 DONE — F5-6: base64 fields (lines.bytes, submatches[].match.bytes)
  are JSON-UNESCAPED before base64-decode in the incremental extractor
  (`b64JsonByte`: \" \\ \/ \b \f \n \r \t + \uXXXX, chunk-split-safe) —
  bit-parity with the JSON.parse-based inline path: raw JSON `\u0051UJD`
  decodes to "ABC" like "QUJD". Red: raw-byte alphabet filtering corrupted
  the text; green: extractor row deep-equals the rgParseLine row.

State after this round: combined search suites (six files, one runner)
163/163 after the marker-lifecycle fix (F5-2g); extractor probe harness
12/12; `npx tsc --noEmit` exit 0. Minimum-bar results, not verification —
gates remain sections 3-5.

## 2R5-Final. Independent Review Verdict — Search Implementation PASS (2026-12-02)

- Independent review of the search implementation: **PASS** — F5-2d/e/f 3/3
  plus an independent probe, **no remaining findings** on the search scope
  (rg streaming/extractor, worker lifecycle incl. marker reclamation,
  matcher semantics, lease-at-close, abort/drain composition).
- NOT passed / NOT claimed: real-host E2E (sections 4-5 gates) and release
  verification (section 6) remain OPEN — bundle build, real-child E2E,
  cancellation/permission/link regression on the real host, and npm
  release checks are dispatched by the main controller; none of sections
  5/6 is ticked by this change.
- Source/tests/dist untouched by this record; implementation is in
  STOP-WRITING for the main controller's gate snapshot.

## 3. Review

- [x] 3.1 Independent code review of the implementation diff against design D1-D6 and the ADDED spec requirement (no scope creep: no indexing, no rg path delegation, no fallback-gate loosening); reviewer verdict recorded here before gate. Owner approval remains reserved for spec approval and final acceptance only — this adds no per-step user review gate. Independent reviewer PASS (2026-12-02): see sections 2R through 2R5-Final for the review and rework trail; final F5-2d/f/g rerun 3/3, plus the independent 32-cancel drain and terminate-path probe (0 markers). Implementation review only; not a gate or release verdict.

## 4. Gate — Baseline Checks (Minimum, Not Verification)

- [x] 4.1 Run `npm run typecheck`, full `npm test`, `npm run bundle`, and `npm pack` dry run — all green; confirm bundle contains no unrelated changes to grep/glob scope, Paseo, or user configs.
  - DONE (2026-12-02, fresh joint gate run archive/2026-12-02-joint-gate/run-20261202-090247, shared master unified evidence with the thought change, source fully STOP-WRITING): typecheck exit 0; FULL namespace suite exit 0: 1297 tests / 1295 pass / 0 fail / 2 skipped — both skips are the same environment-capability symlink skips present in every prior round (unprivileged Windows, named in the thought change's 5.1 evidence); `bun run bundle` exit 0, dist self-contained (external imports are node: builtins ONLY across dist/index.js|tui.js|rpc.js per 3-bundle.log grep) — NOTE: self-containedness proves packaging closure ONLY, NOT absence of unrelated behavior/scope changes; scope conformance rests on the independent implementation review (3.1), not on the pack baseline; `npm pack --dry-run` exit 0 with exactly 6 packed files (dist 4 + package.json + README.md). Actual tgz (not published): sha256 217cb27b3fc41fbd94b21ea15d2ea79f9f1b32096b3407ace40f83192ace4fef / sha1 4f48f2f32c6140089b2fe7d1d2108bd2b551f2c9. BASELINE ONLY — section 5 real-child E2E remains the GATE and is NOT satisfied by this.

## 5. Isolated Real-Host E2E (Mandatory GATE — Full Child Runner, Not Skippable)

- Final versioned release vehicle 0.36.5 SHA256 `51122ab3589f7a137c4d494af486550aaaa5ab7c50f67300fee2569d676921a0`, npm shasum `9ca80c3e2e182f11c765ed1369169a502decda8f`: real `search-release-0365-51122ab3` PASS 206/206, 0 fail/skip/notverified, missingMandatory []; same-SHA depth `depth-release-0365-51122ab3-retry` PASS 345/345 and offline `offline-release-0365-51122ab3` all 20 checks/cleanup pass. First release depth attempt hit a verified sandbox port 29400 startup collision (serve exited before arms); failed result retained, fresh-run-id retry passed. Main controller reconciled all three SHA values. Earlier unchanged-product 0.36.4 candidate `search-final-20261202-3f5631b6` also PASS 206/206: rg overlap 9474ms, 1299 in-window requests all success (650 health + 1 create + 648 permission-list), max RTT 25.19ms; JS overlap 1095ms, 917 in-window successes (459 health + 1 create + 457 permission-list), max 10.93ms. Exact scoped permission rejection, compiled deny tool removal, ask-reject same-assistant interrupted completion, cancellation, junction authorization/dedupe and cleanup all passed. Driver local selftest 47/47, 238 checks; real interval boundary independently inspected, no slow/failed/cross-boundary request exclusion can wash the verdict green.

- Historical real run `search-20261202-single-8f4c731a` (0.36.4 candidate SHA256 `217cb27b3fc41fbd94b21ea15d2ea79f9f1b32096b3407ace40f83192ace4fef`): exit 1, 192 pass / 4 fail / 1 notverified. rg overlap 9282ms with 1337 in-window successful probes (max RTT 24.4ms); JS overlap 1147ms with 987 successful in-window probes (max RTT 10.57ms). Overall FAIL retained: two fast tail probes straddled window closure; scoped fixture incorrectly used a reserved forge-* name; ask-reject produced the exact aborted tool and completed `Step interrupted` assistant but no idle. These are not release evidence. Driver repairs preserve strict in-window timing/counts, separately require all cross-boundary real requests successful and bounded, use a native non-Forge scoped-deny fixture with exact structured rejection, and accept only the uniquely bound source assistant's post-reply completed interruption (or the original strict idle path). Local stub checks do not replace a fresh same-package real-host run; tasks below remain open.

- [x] 5.1 Run full child-session runner E2E on an isolated v2.4.2 host: real child agent session turns concurrently calling `grep` AND `glob` (both engines: ripgrep-resolvable and JS fallback) while independent session-create calls and health RTT sampling run in the same window. Overlap MUST be proven, not assumed: a tool-started marker gates probe sends (create/health issued only after the search's started marker and before its finished marker), and the fixture is sized in small increments so the search stays in flight across the probe window — a search that finished before the probes were sent is a failed run (re-run with a larger increment), never a pass; assert creates return success before searches finish (no ECONNRESET), health answers across the search window (F0 baseline flipped) — the archived RPC probe alone does not satisfy this task.
- [x] 5.2 Regression on the async path: cancellation (abort mid-search settles bounded, kills rg child), permissions (user deny/ask rule on `grep` still decided by host before any read; outside-workspace path/link target authorization precedes reads and discloses), and link behavior (junction dedupe/lexicographic keep, outside-target disclosure) — all pass.
- [x] 5.3 Run local sandbox verification per `../docs/sandbox-verification.md` (real-link E2E legs); any leg the sandbox cannot reach is booked per D6 with reason and make-up path.

## 6. Joint npm Release & Acceptance (Shared With `fix-thought-level-native-variants` — Execute Only After Both Changes' Gates Pass; User-Authorized Domain)

- Published exact verified 0.36.5 tgz after registry vacancy check and same-SHA three-chain pass above. npm publish exit 0; subsequent registry propagation confirmed `latest: 0.36.5` and shasum `9ca80c3e2e182f11c765ed1369169a502decda8f`, matching local tarball. Full baseline latest run 1303 total / 1301 pass / 0 fail / 2 existing Windows file-symlink capability skips; source-only version bump does not alter dist. No commit/push/archive or formal config/service change. Official isolated CLI installation is a separate acceptance leg; user restart acceptance remains open.

- [x] 6.1 Verify-before-publish: both changes' sections 4-5 green; bump version; confirm the new version is unoccupied on the npm registry.
- [x] 6.2 Publish (user-authorized) and report shasum + dist-tags for reconciliation; shared publish evidence with the thought-level change may be referenced but each change ticks only from fresh evidence (no fake ticks).
  - Isolated official npm CLI install PASS: sandbox `opencode-joint-e2e-official-0365-akSrCP`, official add exit 0, one source/one installed 0.36.5 copy, all four installed dist/schema files byte-equal to published verified build, real host session+RPC echo PASS, owned serve cleanup full/pass. Failed cold-download timeout and verifier RPC-envelope mismatch attempts retained, corrected verifier rerun PASS. Fresh sandbox had no old cache to quarantine. Existing user's formal host upgrade/config/permissions/restart not performed or claimed; official production acceptance remains open. Shared evidence: repository `archive/2026-12-02-joint-release-0365/official-install-result-*.json`.
- [ ] 6.3 Official-install acceptance: isolate old cached copy by rename (not delete), confirm single-load (no double install), formal config and permissions intact on the official install.
- [ ] 6.4 Confirm local version = user version; user restart confirmation is the closure condition — AI cannot self-confirm user acceptance; if the release notification is reported missing, treat the delivery as in doubt and investigate rather than argue.
- [x] 6.5 Close-out explicitly authorized on 2026-12-02: owner requests Git commit/push and archive now, will test independently and request a new change for discovered issues. Owner restart acceptance is no longer an archive prerequisite for this release; 6.3/6.4 remain unchecked because no formal upgrade or owner test was performed. Dated probe/evidence archives retained. Historical unrelated untracked archives and tests/_p1-boundary.batch.tmp are not part of this release commit.
