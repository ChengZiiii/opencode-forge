import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Review round 4 production seams (items 1/2/6): the catalog binding for a
// forge_sync invocation is resolved through the ADAPTED session walk, bound
// PER FAMILY LOCATION (never the caller's snapshot across families), and an
// OFFLINE write-plan preserves an untouched artifact's online `#variant`
// casing instead of stripping it. These ride the REAL forge_sync tool of a
// real v2Setup — pure-core green cannot excuse a wiring regression here.

process.env.FORGE_TEST_FORGE_HOME = mkdtempSync(join(tmpdir(), "forge-v2-catalog-home-"))
process.env.FORGE_TEST_NO_FENCE = "1"
// search-domain gates: keep the run local + non-networked like the other suites
process.env.FORGE_TEST_NO_SEARCH_NATIVE = "1"

const { createV2MockContext } = await import("./lib/v2-mock-context.mjs")
const { v2WiringSeam, v2Setup } = await import("../plugin.ts")
const { compileResolvedRosterEntry } = await import("../src/roster-compile.ts")

const ONLINE_MODEL = { list: async () => [{ providerID: "zai", modelID: "glm", variants: [{ id: "Low" }] }] }

function recipe(dir, pool, agents) {
  mkdirSync(join(dir, ".opencode"), { recursive: true })
  writeFileSync(join(dir, ".opencode", "forge.json"), JSON.stringify({ pool, agents }))
  return dir
}

function artifact(dir, matId) {
  return join(dir, ".opencode", "agent", `forge-${matId}.md`)
}

test("R4-1 the forge_sync CALLER binding resolves through the ADAPTED anchor client (a raw {path:{id}} probe must not silently fail)", async (t) => {
  v2WiringSeam.resetHostAnchors()
  // The CALLER binding governs the invocation's own domain: the GLOBAL
  // recipe family (override channel). Its compilation therefore needs the
  // session's host location walk to work on v2 — the walk speaks the v1
  // {path:{id}} shape and MUST go through the v2AnchorClient adapter (the
  // v2 session domain is strictly flat {sessionID}).
  const home = process.env.FORGE_TEST_FORGE_HOME
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(join(home, ".config", "opencode", "forge.json"), JSON.stringify({ override: { general: { model: "zai/glm", thoughtLevel: "low", prompt: "Override role." } } }))
  const ws = mkdtempSync(join(tmpdir(), "forge-v2-cb-walk-"))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  const m = createV2MockContext({ location: { directory: ws }, model: ONLINE_MODEL })
  await v2Setup(m.ctx, { anchors: [ws] })
  // The mock session.get is STRICTLY flat ({sessionID}) — the production
  // adapter must translate before probing.
  m.state.sessionRecords.set("sA", { directory: ws })
  const tool = m.state.tools.get("forge_sync")
  assert.ok(tool, "forge_sync registered on the v2 tool domain")
  await tool.execute({}, { sessionID: "sA", agent: "forge" })
  const compiled = readFileSync(join(home, ".config", "opencode", "agent", "general.md"), "utf8")
  assert.match(compiled, /model: "zai\/glm#Low"/, `the online catalog casing proves the caller binding resolved through the adapted walk (got: ${compiled.match(/model: "[^"]+"/)?.[0]})`)
})

test("R4-2 families bind their OWN location's state: a caller over an offline location still compiles another location's family ONLINE, and an ambiguous directory binds NOTHING", async (t) => {
  v2WiringSeam.resetHostAnchors()
  const wsA = mkdtempSync(join(tmpdir(), "forge-v2-cb-a-"))
  const wsB = mkdtempSync(join(tmpdir(), "forge-v2-cb-b-"))
  t.after(() => {
    rmSync(wsA, { recursive: true, force: true })
    rmSync(wsB, { recursive: true, force: true })
  })
  recipe(wsA, "alpha", { research: { model: "zai/glm", thoughtLevel: "low", prompt: "A role." } })
  recipe(wsB, "beta", { worker: { model: "zai/glm", thoughtLevel: "low", prompt: "B role." } })
  const a = createV2MockContext({ location: { directory: wsA }, model: ONLINE_MODEL })
  const b = createV2MockContext({ location: { directory: wsB } }) // no model domain — B's own snapshot stays null
  await v2Setup(a.ctx, { anchors: [wsA] })
  await v2Setup(b.ctx, { anchors: [wsB] })
  b.state.sessionRecords.set("sB", { directory: wsB })
  // Sync INVOKED from location B: B's family must compile OFFLINE (B has no
  // snapshot), A's family with A's OWN state (online casing) — the caller's
  // null lookup must never blanket every family, and A's snapshot must
  // never blanket B's.
  await b.state.tools.get("forge_sync").execute({}, { sessionID: "sB", agent: "forge" })
  assert.match(readFileSync(artifact(wsB, "beta-worker"), "utf8"), /model: "zai\/glm#low"/, "B's family compiled OFFLINE from its own (null) state")
  assert.match(readFileSync(artifact(wsA, "alpha-research"), "utf8"), /model: "zai\/glm#Low"/, "A's family compiled ONLINE from A's OWN state — the caller's offline-ness never crosses")

  // Ambiguity: two states under the SAME directory with different
  // workspaceIDs — a directory-only match is ambiguous and binds NOTHING
  // (offline), never an arbitrary workspace's snapshot.
  v2WiringSeam.resetHostAnchors()
  const wsC = mkdtempSync(join(tmpdir(), "forge-v2-cb-c-"))
  t.after(() => rmSync(wsC, { recursive: true, force: true }))
  recipe(wsC, "gamma", { research: { model: "zai/glm", thoughtLevel: "low", prompt: "C role." } })
  const c1 = createV2MockContext({ location: { directory: wsC, workspaceID: "ws-1" }, model: ONLINE_MODEL })
  const c2 = createV2MockContext({ location: { directory: wsC, workspaceID: "ws-2" }, model: ONLINE_MODEL })
  await v2Setup(c1.ctx, { anchors: [wsC] })
  await v2Setup(c2.ctx, { anchors: [wsC] })
  const c1b = createV2MockContext({ location: { directory: wsC, workspaceID: "ws-1" } })
  await v2Setup(c1b.ctx, { anchors: [wsC] })
  c1b.state.sessionRecords.set("sC", { directory: wsC })
  await c1b.state.tools.get("forge_sync").execute({}, { sessionID: "sC", agent: "forge" })
  assert.match(readFileSync(artifact(wsC, "gamma-research"), "utf8"), /model: "zai\/glm#low"/, "an ambiguous directory compiles OFFLINE — no workspace's snapshot is chosen")
})

test("R4-6 an OFFLINE write-plan preserves an untouched artifact's online casing when a SIBLING's real drift triggers the sync", async (t) => {
  v2WiringSeam.resetHostAnchors()
  const ws = mkdtempSync(join(tmpdir(), "forge-v2-cb-preserve-"))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  const agents = { one: { model: "zai/glm", thoughtLevel: "low", prompt: "One role." }, two: { model: "zai/glm", thoughtLevel: "low", prompt: "Two role." } }
  recipe(ws, "alpha", agents)
  const m = createV2MockContext({ location: { directory: ws } }) // offline invocation domain
  await v2Setup(m.ctx, { anchors: [ws] })
  // Seed BOTH artifacts with the ONLINE catalog casing (as an earlier
  // online compile would have written them): take the offline compile and
  // re-case its model line.
  const globalPoolFile = join(process.env.FORGE_TEST_FORGE_HOME, "forge.json")
  const forgeConfig = await import("../src/forge-config.ts")
  const rf = (p) => readFileSync(p, "utf8")
  const resolver = forgeConfig.createPoolResolver({ homeDir: process.env.FORGE_TEST_FORGE_HOME, stat: (p) => { try { rf(p); return { mtimeMs: 1 } } catch { return null } }, readFile: rf })
  const res = resolver.resolve([ws])
  assert.ok(res.agents["alpha-one"] && res.agents["alpha-two"], `both agents materialize (${Object.keys(res.agents).join(", ")})`)
  mkdirSync(join(ws, ".opencode", "agent"), { recursive: true })
  for (const matId of ["alpha-one", "alpha-two"]) {
    const offline = compileResolvedRosterEntry(res, matId, { globalPoolFile, modelLookup: null }).content
    writeFileSync(artifact(ws, matId), offline.replace(/model: "zai\/glm#low"/, 'model: "zai/glm#Low"'))
  }
  // REAL drift: agent "two" changes its prompt (byte compare must refuse).
  agents.two.prompt = "Two role, REVISED."
  writeFileSync(join(ws, ".opencode", "forge.json"), JSON.stringify({ pool: "alpha", agents }))
  m.state.sessionRecords.set("sW", { directory: ws })
  await m.state.tools.get("forge_sync").execute({}, { sessionID: "sW", agent: "forge" })
  const one = readFileSync(artifact(ws, "alpha-one"), "utf8")
  const two = readFileSync(artifact(ws, "alpha-two"), "utf8")
  assert.match(one, /model: "zai\/glm#Low"/, `the untouched sibling keeps its online casing — the write plan must not strip it (got: ${one.match(/model: "[^"]+"/)?.[0]})`)
  assert.match(one, /One role\./, "the untouched sibling's content is otherwise intact")
  assert.match(two, /Two role, REVISED\./, "the drifted sibling gets the fresh compile")
})


test("R4-1b the REVERSE direction: an ONLINE caller must not blanket an unbound family — that family compiles BARE", async (t) => {
  v2WiringSeam.resetHostAnchors()
  const wsA = mkdtempSync(join(tmpdir(), "forge-v2-cb-rb-a-"))
  const wsB = mkdtempSync(join(tmpdir(), "forge-v2-cb-rb-b-"))
  t.after(() => {
    rmSync(wsA, { recursive: true, force: true })
    rmSync(wsB, { recursive: true, force: true })
  })
  recipe(wsA, "alpha", { research: { model: "zai/glm", thoughtLevel: "low", prompt: "A role." } })
  recipe(wsB, "beta", { worker: { model: "zai/glm", thoughtLevel: "low", prompt: "B role." } })
  // Caller runs at the ONLINE location A (max support — the caller's own
  // snapshot is present). B IS initialized as a workspace (registered
  // anchor, materialized agent dir) but with NO model domain: its OWN
  // catalog state stays empty — never bound to A's snapshot.
  const a = createV2MockContext({ location: { directory: wsA }, model: ONLINE_MODEL })
  const bInit = createV2MockContext({ location: { directory: wsB } })
  await v2Setup(a.ctx, { anchors: [wsA] })
  await v2Setup(bInit.ctx, { anchors: [wsB] })
  a.state.sessionRecords.set("sA", { directory: wsA })
  await a.state.tools.get("forge_sync").execute({}, { sessionID: "sA", agent: "forge" })
  assert.match(readFileSync(artifact(wsA, "alpha-research"), "utf8"), /model: "zai\/glm#Low"/, "the caller's OWN family rides the online catalog casing")
  const b = readFileSync(artifact(wsB, "beta-worker"), "utf8")
  assert.match(b, /model: "zai\/glm#low"/, `an UNBOUND family must compile BARE offline — the caller's online lookup must never blanket it (got: ${b.match(/model: "[^"]+"/)?.[0]})`)
})
