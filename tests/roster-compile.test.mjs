import test from "node:test"
import assert from "node:assert/strict"

// native-first-roster task 5.1 — compiler core suite (design D2/D3/D6 +
// the test plan): namespacing, mode stamping, variant mapping, tools
// vocabulary, mandate baking, GENERATED header, GC, atomicity, staleness,
// and the NATIVE_TOOL_VOCAB drift mirror locked to the probe evidence
// (reports/probe-native-agent-surface.md, host 2.3.2, 2026-11-21).

import { createPoolResolver } from "../src/forge-config.ts"
import { MUTATING_TOOLS } from "../src/dispatch-tiers.ts"
import {
  NATIVE_TOOL_VOCAB,
  VARIANT_DEPTH_WORDS,
  GENERATED_MARKER,
  agentDirFor,
  compileRosterEntry,
  compileResolvedRosterEntry,
  executeRosterSync,
  modelStringFor,
  planOverrideSync,
  planRosterSync,
  staleCheckForPool,
  toolsFaceFor,
} from "../src/roster-compile.ts"

// ---------------------------------------------------------------------------
// Fake in-memory fs (posix-style paths; mtime clock is manually steppable).
// ---------------------------------------------------------------------------
function fakeFs() {
  const files = new Map() // path -> { content, mtimeMs }
  const dirs = new Set()
  let clock = 1000
  return {
    setMtime: (p, mtimeMs) => {
      const f = files.get(p)
      if (f) f.mtimeMs = mtimeMs
    },
    text: (p) => files.get(p)?.content ?? null,
    paths: () => [...files.keys()],
    stat: (p) => (files.has(p) ? { mtimeMs: files.get(p).mtimeMs, size: files.get(p).content.length } : null),
    readFile: (p) => {
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`)
      return files.get(p).content
    },
    writeFile: (p, d) => {
      files.set(p, { content: d, mtimeMs: ++clock })
    },
    rename: (from, to) => {
      if (!files.has(from)) throw new Error(`ENOENT: ${from}`)
      files.set(to, { content: files.get(from).content, mtimeMs: ++clock })
      files.delete(from)
    },
    unlink: (p) => {
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`)
      files.delete(p)
    },
    readdir: (p) => [...files.keys()].filter((f) => f.startsWith(`${p}/`)).map((f) => f.slice(p.length + 1)),
    mkdir: (p) => {
      dirs.add(p)
    },
  }
}

const GLOBAL = "C:/home/.config/opencode/forge.json"

function seedPool(fs, file, top) {
  fs.writeFile(file, JSON.stringify(top))
}

function resolveOver(fs, anchors, home = "C:/home") {
  const resolver = createPoolResolver({ homeDir: home, stat: fs.stat, readFile: fs.readFile })
  return resolver.resolve(anchors)
}

// ---------------------------------------------------------------------------
// D6 — vocabulary drift mirror (locked to the probe evidence verbatim)
// ---------------------------------------------------------------------------

test("vocab mirror: NATIVE_TOOL_VOCAB is locked to the probe evidence (host 2.3.2)", () => {
  // Probe §1/§5: the dispatch tool's REAL name is `subagent`; the
  // frontmatter key `task` is host-mapped onto it (task:false → subagent deny).
  assert.equal(NATIVE_TOOL_VOCAB.dispatchTool, "subagent")
  assert.equal(NATIVE_TOOL_VOCAB.taskKey, "task")
  // retire-plugin-runtime design D6 records the v2.4.0 native names.
  // This is a source-evidence mirror, not a live host registry check.
  assert.equal(NATIVE_TOOL_VOCAB.shell, "shell")
  assert.equal(NATIVE_TOOL_VOCAB.question, "question")
  assert.equal(NATIVE_TOOL_VOCAB.grep, "grep")
  assert.equal(NATIVE_TOOL_VOCAB.glob, "glob")
  // Probe §5: Code Mode runtime `execute` is separate from native shell.
  // The legacy bash:false → shell-deny mapping does not cover it.
  assert.equal(NATIVE_TOOL_VOCAB.shellChannel, "execute")
  assert.deepEqual([...NATIVE_TOOL_VOCAB.legacyShellKeys], ["shell", "bash"])
  // The readonly face feeds from the SAME mutating family as the v1
  // materialization (one constant, zero drift — postrelease-hardening D3).
  assert.deepEqual([...NATIVE_TOOL_VOCAB.mutatingFamily], [...MUTATING_TOOLS])
})

test("depth split: the legacy OFFLINE set is exactly low/medium/high (the 3-word capability gate is retired — catalog projection decides online)", () => {
  assert.deepEqual([...VARIANT_DEPTH_WORDS], ["low", "medium", "high"])
})

// ---------------------------------------------------------------------------
// Compile matrix (D2/D3)
// ---------------------------------------------------------------------------

test("compile: namespaced file per entry, mode ALWAYS stamped, GENERATED header names the recipe", () => {
  const fs = fakeFs()
  seedPool(fs, "C:/WsA/.opencode/forge.json", {
    pool: "alpha",
    agents: { research: { model: "zai/glm", thoughtLevel: "low", prompt: "Research role." } },
  })
  const resolution = resolveOver(fs, ["C:/WsA"])
  const plans = planRosterSync(resolution, { globalPoolFile: GLOBAL })
  assert.equal(plans.length, 1)
  assert.equal(plans[0].dir, "C:/WsA/.opencode/agent")
  assert.equal(plans[0].files.length, 1)
  const f = plans[0].files[0]
  assert.equal(f.fileName, "forge-alpha-research.md")
  const lines = f.content.split("\n")
  assert.equal(lines[0], "---")
  assert.ok(lines.includes("mode: subagent"), "mode: subagent is stamped")
  assert.ok(f.content.includes(GENERATED_MARKER), "GENERATED header present")
  assert.ok(f.content.includes("edit the recipe (C:/WsA/.opencode/forge.json)"), "header names the recipe file")
})

test("compile: variant words ride the model string; non-variant words leave it bare; Auto workers emit no model key", () => {
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "low" }), "zai/glm#low")
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "medium" }), "zai/glm#medium")
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "high" }), "zai/glm#high")
  // none/minimal/xhigh/max keep the per-spawn chat.params path (design D3)
  for (const w of ["none", "minimal", "xhigh", "max"]) {
    assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: w }), "zai/glm", `${w} stays out of the variant channel`)
  }
  assert.equal(modelStringFor({}), undefined, "Auto worker — no model key")
})

test("compile: native worker face denies recursion, question and all harness tools", () => {
  for (const shape of ["readonly", "write"]) {
    const face = toolsFaceFor(shape)
    assert.equal(face.subagent, "deny")
    assert.equal(face.question, "deny")
    assert.equal(NATIVE_TOOL_VOCAB.primaryOnly.length, 15)
    for (const tool of NATIVE_TOOL_VOCAB.primaryOnly) assert.equal(face[tool], "deny")
    for (const tool of MUTATING_TOOLS) assert.equal(face[tool], shape === "readonly" ? "deny" : undefined)
    assert.equal(face.execute, shape === "readonly" ? "deny" : undefined)
    assert.equal(face.shell, undefined)
    assert.equal(face.bash, undefined)
  }
})

test("compile: explicit effects survive except forced recursion and harness denies; either shell alias denies", () => {
  const permission = { question: "ask", task: "allow", subagent: "allow", plan_write: "allow", shell: "allow", bash: "deny", read: "ask" }
  const face = toolsFaceFor("readonly", permission)
  assert.equal(face.question, "ask")
  assert.equal(face.read, "ask")
  assert.equal(face.shell, "deny")
  assert.equal(face.subagent, "deny")
  assert.equal(face.plan_write, "deny")
  assert.equal(face.execute, "deny")
  assert.equal(toolsFaceFor("write", { shell: "deny", bash: "allow" }).shell, "deny")
  assert.equal(toolsFaceFor("write", { bash: "ask" }).shell, "ask")
  assert.equal(toolsFaceFor("write", { question: "allow" }).question, "allow")
  const compiled = compileRosterEntry({ matId: "alpha-worker", def: { permission }, provenance: { global: true } })
  assert.ok(compiled.content.includes(`action: "shell"
    resource: "*"
    effect: "deny"`))
  assert.ok(compiled.content.includes(`action: "question"
    resource: "*"
    effect: "ask"`))
})

test("compile: mandates + shape frame + role prompt + shared segment are baked into the body", () => {
  const fs = fakeFs()
  seedPool(fs, "C:/WsB/.opencode/forge.json", {
    pool: "beta",
    shared: "Shared pool preamble.",
    agents: {
      scout: { shape: "readonly", prompt: "Scout role text." },
      coder: { model: "zai/glm", thoughtLevel: "high" },
    },
  })
  const resolution = resolveOver(fs, ["C:/WsB"])
  const plans = planRosterSync(resolution, { globalPoolFile: GLOBAL })
  const byName = Object.fromEntries(plans[0].files.map((f) => [f.fileName, f.content]))
  const scout = byName["forge-beta-scout.md"]
  assert.ok(scout.includes("Mandates (non-negotiable):"), "standing mandates baked")
  assert.ok(scout.includes("a readonly worker"), "readonly shape frame baked")
  assert.ok(scout.includes("Scout role text."), "explicit role prompt baked")
  assert.ok(scout.includes("Shared pool preamble."), "pool-level shared segment rides beneath the role chain")
  assert.ok(scout.includes('mode: subagent'))
  const coder = byName["forge-beta-coder.md"]
  assert.ok(coder.includes('model: "zai/glm#high"'), "variant word compiles into the model string")
  assert.ok(coder.includes("beta-coder worker"), "generic role default for a prompt-less entry")
})

test("compile: description carries the pool provenance (workspace + global fallback)", () => {
  const fs = fakeFs()
  seedPool(fs, "C:/WsC/.opencode/forge.json", { pool: "gamma", agents: { research: {} } })
  seedPool(fs, GLOBAL, { agents: { helper: {} } })
  const resolution = resolveOver(fs, ["C:/WsC", "C:/NoPoolDir"])
  const plans = planRosterSync(resolution, { globalPoolFile: GLOBAL })
  const ws = plans.find((p) => p.family.ns === "gamma")
  assert.ok(ws.files[0].content.includes("Pool 'gamma' — origin C:/WsC/.opencode/forge.json"))
  assert.ok(ws.files[0].content.includes("dispatchable only from sessions whose workspace pool is this file"))
  const g = plans.find((p) => p.family.ns === "global")
  assert.equal(g.dir, "C:/home/.config/opencode/agent", "the global fallback family compiles into the host's global agent layer")
  assert.ok(g.files[0].content.includes("origin: the global fallback layer"))
  assert.equal(g.files[0].fileName, "forge-global-helper.md")
})

test("compile: frontmatter emits ONLY probe-proven keys (native permissions, no depth keys)", () => {
  const compiled = compileRosterEntry({
    matId: "alpha-research",
    def: { model: "zai/glm", thoughtLevel: "low", shape: "readonly" },
    provenance: { ns: "alpha", file: "C:/WsA/.opencode/forge.json" },
  })
  const fm = compiled.content.split("---")[1]
  const keys = fm.split("\n").filter((l) => l && !l.startsWith(" ")).map((l) => l.split(":")[0])
  assert.deepEqual(keys.sort(), ["description", "mode", "model", "permissions"])
})

// ---------------------------------------------------------------------------
// Execute: write / update / GC / atomicity (D4)
// ---------------------------------------------------------------------------

test("execute: creates, then reports unchanged on a byte-equal rerun", () => {
  const fs = fakeFs()
  seedPool(fs, "C:/WsD/.opencode/forge.json", { pool: "delta", agents: { research: {} } })
  const plan = () => planRosterSync(resolveOver(fs, ["C:/WsD"]), { globalPoolFile: GLOBAL })
  const first = executeRosterSync(plan(), fs)
  assert.equal(first.created.length, 1)
  assert.equal(fs.text("C:/WsD/.opencode/agent/forge-delta-research.md") !== null, true)
  const second = executeRosterSync(plan(), fs)
  assert.equal(second.created.length, 0)
  assert.equal(second.updated.length, 0)
  assert.equal(second.unchanged.length, 1)
})

test("execute: GC removes orphaned GENERATED forge files, never hand-written ones", () => {
  const fs = fakeFs()
  const recipe = { pool: "eps", agents: { research: {} } }
  seedPool(fs, "C:/WsE/.opencode/forge.json", recipe)
  // A stale generated artifact for an entry that left the recipe...
  fs.writeFile("C:/WsE/.opencode/agent/forge-eps-gone.md", `${GENERATED_MARKER} — edit the recipe, not this file. -->\nold\n`)
  // ...a hand-written forge file (no marker)... and a non-forge file.
  fs.writeFile("C:/WsE/.opencode/agent/forge-eps-handwritten.md", "---\ndescription: hand-written\n---\n")
  fs.writeFile("C:/WsE/.opencode/agent/other-agent.md", "---\ndescription: someone else's\n---\n")
  const outcome = executeRosterSync(planRosterSync(resolveOver(fs, ["C:/WsE"]), { globalPoolFile: GLOBAL }), fs)
  assert.deepEqual(outcome.gced, ["C:/WsE/.opencode/agent/forge-eps-gone.md"])
  assert.notEqual(fs.text("C:/WsE/.opencode/agent/forge-eps-handwritten.md"), null, "hand-written forge file survives GC")
  assert.notEqual(fs.text("C:/WsE/.opencode/agent/other-agent.md"), null, "non-forge file survives GC")
  assert.notEqual(fs.text("C:/WsE/.opencode/agent/forge-eps-research.md"), null, "current entry still written")
})

test("execute: a failing write leaves NO half file at the destination (atomicity)", () => {
  const fs = fakeFs()
  seedPool(fs, "C:/WsF/.opencode/forge.json", { pool: "zeta", agents: { research: {} } })
  const plan = planRosterSync(resolveOver(fs, ["C:/WsF"]), { globalPoolFile: GLOBAL })
  const breaking = {
    ...fs,
    writeFile: (p) => {
      if (p.endsWith(".new")) throw new Error("disk full")
      return fs.writeFile(p)
    },
  }
  const outcome = executeRosterSync(plan, breaking)
  assert.equal(outcome.errors.length, 1)
  assert.match(outcome.errors[0], /disk full/)
  assert.equal(fs.text("C:/WsF/.opencode/agent/forge-zeta-research.md"), null, "no artifact landed")
  assert.equal(fs.paths().some((p) => p.endsWith(".new")), false, "no temp residue")
})

test("execute: rename failure preserves old destination and still writes siblings", () => {
  const fs = fakeFs()
  const recipe = "C:/WsG/.opencode/forge.json"
  const dest = "C:/WsG/.opencode/agent/forge-eta-research.md"
  seedPool(fs, recipe, { pool: "eta", agents: { research: {} } })
  const plan = () => planRosterSync(resolveOver(fs, ["C:/WsG"]), { globalPoolFile: GLOBAL })
  executeRosterSync(plan(), fs)
  const old = fs.text(dest)
  fs.writeFile(recipe, JSON.stringify({ pool: "eta", agents: { research: { prompt: "NEW ROLE" }, sibling: {} } }))
  const refusing = {
    ...fs,
    rename: (from, to) => {
      if (to === dest) throw new Error("EPERM: rename failed")
      return fs.rename(from, to)
    },
  }
  const outcome = executeRosterSync(plan(), refusing)
  assert.equal(fs.text(dest), old)
  assert.equal(outcome.updated.length, 0)
  assert.equal(outcome.created.length, 1)
  assert.match(outcome.errors[0], /EPERM: rename failed/)
  assert.equal(fs.paths().some(p => p.endsWith(".new")), false)
})

// ---------------------------------------------------------------------------
// Staleness (D4)
// ---------------------------------------------------------------------------

test("staleness: fresh passes; recipe-newer and missing-artifact refuse; empty recipe never stale", () => {
  const fs = fakeFs()
  seedPool(fs, "C:/WsH/.opencode/forge.json", { pool: "theta", agents: { research: {} } })
  const ids = ["theta-research"]
  // Artifacts missing while the recipe has agents → stale.
  assert.equal(staleCheckForPool("C:/WsH/.opencode/forge.json", ids, fs).stale, true)
  executeRosterSync(planRosterSync(resolveOver(fs, ["C:/WsH"]), { globalPoolFile: GLOBAL }), fs)
  // Fresh after sync.
  assert.equal(staleCheckForPool("C:/WsH/.opencode/forge.json", ids, fs).stale, false)
  // Recipe newer than the newest artifact → stale (the sync round-trip gate).
  fs.setMtime("C:/WsH/.opencode/forge.json", Date.now() + 10_000)
  const verdict = staleCheckForPool("C:/WsH/.opencode/forge.json", ids, fs)
  assert.equal(verdict.stale, true)
  assert.match(verdict.reason, /newer/)
  // Empty recipe / no pool → never stale (exempt posture).
  assert.equal(staleCheckForPool("C:/WsH/.opencode/forge.json", [], fs).stale, false)
  assert.equal(staleCheckForPool(null, ids, fs).stale, false)
})

test("staleness: content-based verdict — an mtime-newer recipe with identical compiled output is NOT stale", () => {
  const fs = fakeFs()
  seedPool(fs, "C:/WsI/.opencode/forge.json", { pool: "iota", agents: { research: {} } })
  const resolution = resolveOver(fs, ["C:/WsI"])
  const plans = planRosterSync(resolution, { globalPoolFile: GLOBAL })
  executeRosterSync(plans, fs)
  // Recipe mtime jumps into the future (touch / checkout skew)...
  fs.setMtime("C:/WsI/.opencode/forge.json", Date.now() + 60_000)
  // The oracle compiles from the CURRENT recipe on every call (the same
  // freshness the plugin's rosterContentOf has — it re-resolves per gate).
  const contentOf = (matId) =>
    planRosterSync(resolveOver(fs, ["C:/WsI"]), { globalPoolFile: GLOBAL })[0].files.find((f) => f.matId === matId).content
  // ...but content identical → fresh.
  assert.equal(staleCheckForPool("C:/WsI/.opencode/forge.json", ["iota-research"], fs, contentOf).stale, false)
  // A real edit → the compiled output differs → stale, with the honest reason.
  seedPool(fs, "C:/WsI/.opencode/forge.json", { pool: "iota", agents: { research: { prompt: "CHANGED" } } })
  fs.setMtime("C:/WsI/.opencode/forge.json", Date.now() + 120_000)
  const verdict = staleCheckForPool("C:/WsI/.opencode/forge.json", ["iota-research"], fs, contentOf)
  assert.equal(verdict.stale, true)
  assert.match(verdict.reason, /differs from what it compiles to/)
})

test("staleness: differing compiled content is stale even at equal or newer artifact mtimes", () => {
  const fs = fakeFs()
  const pool = "C:/WsJ/.opencode/forge.json"
  const artifact = "C:/WsJ/.opencode/agent/forge-kappa-research.md"
  const ids = ["kappa-research"]
  seedPool(fs, pool, { pool: "kappa", agents: { research: {} } })
  const plans = planRosterSync(resolveOver(fs, ["C:/WsJ"]), { globalPoolFile: GLOBAL })
  const contentOf = (matId) => plans[0].files.find((f) => f.matId === matId).content
  const recipeMtime = fs.stat(pool).mtimeMs
  // Same recipe, older projection content, but no timestamp signal.
  fs.writeFile(artifact, "old generated content")
  for (const mtime of [recipeMtime, recipeMtime + 1]) {
    fs.setMtime(artifact, mtime)
    const verdict = staleCheckForPool(pool, ids, fs, contentOf)
    assert.equal(verdict.stale, true, `different content at artifact mtime ${mtime}: ${verdict.reason}`)
    assert.match(verdict.reason, /differs from what it compiles to/)
    assert.equal(staleCheckForPool(pool, ids, fs).stale, false)
  }
  fs.writeFile(artifact, contentOf(ids[0]))
  fs.setMtime(artifact, recipeMtime)
  assert.equal(staleCheckForPool(pool, ids, fs, contentOf).stale, false)
})

test("agentDirFor: workspace pools and the global layer both target their sibling agent directory", () => {
  assert.equal(agentDirFor("C:/Ws/.opencode/forge.json"), "C:/Ws/.opencode/agent")
  assert.equal(agentDirFor("C:/home/.config/opencode/forge.json"), "C:/home/.config/opencode/agent")
  assert.equal(agentDirFor("C:\\Ws\\.opencode\\forge.json"), "C:\\Ws\\.opencode\\agent")
})

// ---------------------------------------------------------------------------
// fix-thought-level-native-variants (D1/D3/D4): catalog-projection compile —
// the host-observed snapshot decides the exact variant, unverified words
// never fabricate a `#variant`, and the offline legacy set keeps its path.
// ---------------------------------------------------------------------------

import { catalogLookup, normalizeCatalog } from "../src/model-catalog.ts"

const CATALOG = catalogLookup(
  normalizeCatalog([
    { providerID: "zai", modelID: "glm", variants: [{ id: "Low" }, { id: "XHigh" }, { id: "none" }] },
    { providerID: "openai", modelID: "bare", variants: [] },
  ]).models,
)

test("compile D1: an OBSERVED word projects the catalog's exact casing (settings overlay authoritative, never the name spelling)", () => {
  const findings = []
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "low" }, { modelLookup: CATALOG, findings }), "zai/glm#Low")
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "xhigh" }, { modelLookup: CATALOG, findings }), "zai/glm#XHigh")
  // A variant merely NAMED none is projected as-is — semantics are the
  // catalog settings overlay's business, not the name's.
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "none" }, { modelLookup: CATALOG, findings }), "zai/glm#none")
  assert.equal(findings.length, 0, "observed projections are silent")
})

test("compile D1: an UNOBSERVED word compiles bare with a bounded finding — no fabricated #variant", () => {
  const findings = []
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "max" }, { modelLookup: CATALOG, findings }), "zai/glm")
  assert.equal(findings.length, 1)
  assert.match(findings[0], /not among the observed variants/)
  assert.match(findings[0], /"max"/)
  assert.equal(modelStringFor({ model: "openai/bare", thoughtLevel: "low" }, { modelLookup: CATALOG }), "openai/bare", "zero variant metadata is unverified for EVERY word, incl. legacy ones")
})

test("compile D4: an embedded #suffix is stripped; the pinned depth word is authoritative and warns on divergence", () => {
  const findings = []
  assert.equal(modelStringFor({ model: "zai/glm#high", thoughtLevel: "xhigh" }, { modelLookup: CATALOG, findings }), "zai/glm#XHigh", "never re-emits model#a#b")
  assert.ok(findings.some((f) => /#high/.test(f) && /authoritative/.test(f)), "the ignored suffix is disclosed")
  const findings2 = []
  assert.equal(modelStringFor({ model: "zai/glm#Low", thoughtLevel: "low" }, { modelLookup: CATALOG, findings2 }), "zai/glm#Low")
  assert.equal(findings2.length, 0, "an agreeing suffix is a silent re-projection")
})

test("compile D3 offline: without a snapshot the legacy set compiles into the string, other words ride bare (disclosed)", () => {
  const findings = []
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "low" }, { modelLookup: null, findings }), "zai/glm#low")
  assert.equal(findings.length, 0, "the offline legacy path stays silent — it is the documented compatibility contract")
  assert.equal(modelStringFor({ model: "zai/glm", thoughtLevel: "xhigh" }, { modelLookup: null, findings }), "zai/glm")
  assert.ok(findings.some((f) => /catalog unavailable/.test(f)), "the non-legacy word discloses WHY it stayed bare")
})

test("staleness D3: an ONLINE-compiled artifact keeps its catalog-cased #variant when the sync later runs offline (thoughtLevelOf oracle)", () => {
  const fs = fakeFs()
  const pool = "C:/WsA/.opencode/forge.json"
  seedPool(fs, pool, { pool: "alpha", agents: { research: { model: "zai/glm", thoughtLevel: "low", prompt: "Research role." } } })
  const resolution = resolveOver(fs, ["C:/WsA"])
  const dir = agentDirFor(pool)
  fs.mkdir("C:/WsA/.opencode/agent")
  // The artifact was compiled while ONLINE (catalog projects "low" -> "Low"):
  const onlineContent = compileResolvedRosterEntry(resolution, "alpha-research", { globalPoolFile: GLOBAL, modelLookup: CATALOG }).content
  assert.ok(onlineContent.includes('model: "zai/glm#Low"'), "precondition: the online compile carries the catalog casing")
  fs.writeFile("C:/WsA/.opencode/agent/forge-alpha-research.md", onlineContent)
  // The staleness gate now runs OFFLINE (no snapshot): the legacy recompile
  // yields lowercase #low. The case-fold-equal variant must be PRESERVED —
  // the host variant match is case-sensitive, so rewriting Low->low would
  // break model resolution the moment the catalog returns.
  const verdict = staleCheckForPool(
    pool,
    ["alpha-research"],
    fs,
    (matId) => compileResolvedRosterEntry(resolution, matId, { globalPoolFile: GLOBAL, modelLookup: null }).content,
    dir,
    (matId) => resolution.agents[matId]?.def.thoughtLevel,
    true,
  )
  assert.equal(verdict.stale, false, `online-compiled "#Low" matches the recipe's thoughtLevel "low" — model-line swap keeps it current (${verdict.reason})`)
  // An ONLINE recompile (catalog back) projects the exact casing itself —
  // the pristine artifact matches byte-exactly with no swap permitted.
  const onlineVerdict = staleCheckForPool(
    pool,
    ["alpha-research"],
    fs,
    (matId) => compileResolvedRosterEntry(resolution, matId, { globalPoolFile: GLOBAL, modelLookup: CATALOG }).content,
    dir,
    (matId) => resolution.agents[matId]?.def.thoughtLevel,
  )
  assert.equal(onlineVerdict.stale, false, "the online recompile reproduces #Low byte-exactly")
  // The swap never masks a REAL drift: change the prompt behind the artifact
  // and the same offline gate must refuse.
  fs.writeFile("C:/WsA/.opencode/agent/forge-alpha-research.md", onlineContent.replace("Research role.", "CHANGED role"))
  const drift = staleCheckForPool(
    pool,
    ["alpha-research"],
    fs,
    (matId) => compileResolvedRosterEntry(resolution, matId, { globalPoolFile: GLOBAL, modelLookup: null }).content,
    dir,
    (matId) => resolution.agents[matId]?.def.thoughtLevel,
    true,
  )
  assert.equal(drift.stale, true, "the model-line swap compares COMPLETE bytes — prompt drift still refuses")
})

test("staleness D3: an online #variant that DISAGREES with the recipe's thoughtLevel stays stale", () => {
  const fs = fakeFs()
  const pool = "C:/WsA/.opencode/forge.json"
  seedPool(fs, pool, { pool: "alpha", agents: { research: { model: "zai/glm", thoughtLevel: "xhigh", prompt: "Research role." } } })
  const resolution = resolveOver(fs, ["C:/WsA"])
  const dir = agentDirFor(pool)
  fs.mkdir("C:/WsA/.opencode/agent")
  // A generated artifact (marker present) whose model line carries #low —
  // e.g. compiled from an older recipe revision that pinned "low".
  const staleContent = compileResolvedRosterEntry(resolution, "alpha-research", { globalPoolFile: GLOBAL, modelLookup: null }).content.replace('model: "zai/glm"', 'model: "zai/glm#low"')
  assert.ok(staleContent.includes('model: "zai/glm#low"'), "precondition: the artifact model line carries #low")
  fs.writeFile("C:/WsA/.opencode/agent/forge-alpha-research.md", staleContent)
  const verdict = staleCheckForPool(
    pool,
    ["alpha-research"],
    fs,
    (matId) => compileResolvedRosterEntry(resolution, matId, { globalPoolFile: GLOBAL, modelLookup: null }).content,
    dir,
    (matId) => resolution.agents[matId]?.def.thoughtLevel,
    true,
  )
  assert.equal(verdict.stale, true, "a #low artifact under an xhigh recipe is a real divergence — the swap guard (word/variant case-fold) must not mask it")
})

// ---------------------------------------------------------------------------
// Review round 3: failing-test-first batch.
// ---------------------------------------------------------------------------

import { overrideSyncFindings, preserveOfflineVariantInPlan } from "../src/roster-compile.ts"

test("R3-P1-6 staleness offline-ness is judged PER IDENTITY (missing from a non-null lookup counts offline)", () => {
  const fs = fakeFs()
  const pool = "C:/WsA/.opencode/forge.json"
  seedPool(fs, pool, { pool: "alpha", agents: { research: { model: "zai/glm", thoughtLevel: "low", prompt: "Research role." } } })
  const resolution = resolveOver(fs, ["C:/WsA"])
  const dir = agentDirFor(pool)
  fs.mkdir("C:/WsA/.opencode/agent")
  const onlineContent = compileResolvedRosterEntry(resolution, "alpha-research", { globalPoolFile: GLOBAL, modelLookup: CATALOG }).content
  fs.writeFile("C:/WsA/.opencode/agent/forge-alpha-research.md", onlineContent)
  // A non-null lookup that simply DOESN'T KNOW this identity compiles the
  // same offline way — the per-matId flag says so and the casing swap applies.
  const lookupMissingThisModel = catalogLookup(normalizeCatalog([{ providerID: "other", modelID: "unrelated" }]).models)
  const oracle = (matId) => compileResolvedRosterEntry(resolution, matId, { globalPoolFile: GLOBAL, modelLookup: lookupMissingThisModel }).content
  const stale = staleCheckForPool(pool, ["alpha-research"], fs, oracle, dir, (matId) => resolution.agents[matId]?.def.thoughtLevel, (matId) => lookupMissingThisModel("zai", "glm") === undefined)
  assert.equal(stale.stale, false, `identity-missing lookup = offline compile for this entry; the online casing survives (${stale.reason})`)
})

test("R3-P1-6 override artifacts get the same model-line swap treatment offline (auto-sync must not strip the online casing)", () => {
  const fs = fakeFs()
  const dir = "C:/home/.config/opencode/agent"
  const onlineLookup = catalogLookup(normalizeCatalog([{ providerID: "zai", modelID: "glm", variants: [{ id: "Low" }] }]).models)
  const findings = []
  const plan = planOverrideSync({ general: { model: "zai/glm", thoughtLevel: "low", prompt: "Override role." } }, { dir, recipeFile: GLOBAL, modelLookup: onlineLookup, findings })
  const general = plan.files.find((f) => f.fileName === "general.md")
  fs.mkdir(dir)
  fs.writeFile(`${dir}/general.md`, general.content)
  // The NEXT compile runs offline (legacy lowercase #low) — the online #Low
  // artifact must survive via the model-line swap, not be flagged stale.
  const offlinePlan = planOverrideSync({ general: { model: "zai/glm", thoughtLevel: "low", prompt: "Override role." } }, { dir, recipeFile: GLOBAL, modelLookup: null })
  const offlineFindings = overrideSyncFindings(offlinePlan, fs, (id) => "low", () => true)
  assert.deepEqual(offlineFindings, [], `the online-cased override artifact survives an offline check (${offlineFindings.join("; ")})`)
})

test("R4-6 preserveOfflineVariantInPlan keeps an online-cased override artifact offline (real prompt drift still lands)", () => {
  const dir = "C:/home/.config/opencode/agent"
  const onlineLookup = catalogLookup(normalizeCatalog([{ providerID: "zai", modelID: "glm", variants: [{ id: "Low" }] }]).models)
  const plan = planOverrideSync({ general: { model: "zai/glm", thoughtLevel: "low", prompt: "Override role." } }, { dir, recipeFile: GLOBAL, modelLookup: onlineLookup })
  const fs2 = fakeFs()
  fs2.mkdir(dir)
  fs2.writeFile(`${dir}/general.md`, plan.files[0].content)
  // NEXT compile runs offline: the artifact's `#Low` must survive the write.
  const offlinePlan = planOverrideSync({ general: { model: "zai/glm", thoughtLevel: "low", prompt: "Override role." } }, { dir, recipeFile: GLOBAL, modelLookup: null })
  const preserved = preserveOfflineVariantInPlan(offlinePlan, fs2, (id) => "low", () => true)
  assert.equal(preserved.files[0].content, plan.files[0].content, "the offline write plan re-adopts the artifact's catalog casing")
  // A REAL prompt drift still lands with the fresh bytes.
  const drifted = planOverrideSync({ general: { model: "zai/glm", thoughtLevel: "low", prompt: "REVISED role." } }, { dir, recipeFile: GLOBAL, modelLookup: null })
  const kept = preserveOfflineVariantInPlan(drifted, fs2, (id) => "low", () => true)
  assert.match(kept.files[0].content, /REVISED role\./, "drift is never masked by the casing preserve")
})

test("R3-P2-8 the unsupported and offline-nonlegacy branches ALSO disclose an ignored embedded suffix", () => {
  const onlineFindings = []
  modelStringFor({ model: "zai/glm#high", thoughtLevel: "max" }, { modelLookup: CATALOG, findings: onlineFindings })
  assert.ok(onlineFindings.some((f) => /#high/.test(f)), `unsupported branch must name the ignored suffix (got: ${JSON.stringify(onlineFindings)})`)
  const offlineFindings = []
  modelStringFor({ model: "zai/glm#high", thoughtLevel: "max" }, { modelLookup: null, findings: offlineFindings })
  assert.ok(offlineFindings.some((f) => /#high/.test(f)), `offline nonlegacy branch must name the ignored suffix (got: ${JSON.stringify(offlineFindings)})`)
})
