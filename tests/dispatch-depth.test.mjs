import test from "node:test"
import assert from "node:assert/strict"

// Spec: openspec/changes/catalog-driven-depth-shapes — MODIFIED "Pinned
// thoughtLevel injection keyed by agent name". Axiom: the dictionary is a
// translation dictionary, never a whitelist.
//   word channels   ladder match is case-insensitive and emits the LADDER's
//                   native casing; unmatched words pass through VERBATIM
//                   (unverified — the provider is the final judge)
//   budget          dictionary words map to the published tier table; words
//                   without a tier are a dead end (finding)
//   toggle          none -> off; any level word is a dead end (finding) —
//                   collapsing xhigh to "on" would decide for the user
// No interpolation anywhere: pass as-is or refuse with a finding.

import { translateDepth, applyDepthTranslation, resolvePinnedDepth, cleanupConflictingReasoningKeys, META_DEPTHS, BUDGET_TIERS } from "../src/dispatch-depth.ts"

test("dictionary is the seven-word community set (none..max)", () => {
  assert.deepEqual([...META_DEPTHS], ["none", "minimal", "low", "medium", "high", "xhigh", "max"])
})

test("effort channel: ladder match is case-insensitive and emits the ladder's native casing", () => {
  const t = translateDepth("low", { kind: "effort", ladder: ["low", "high", "max"] })
  assert.equal(t.kind, "verbatim")
  assert.equal(t.confirmed, true)
  assert.equal(t.word, "low")

  const mixed = translateDepth("xhigh", { kind: "effort", ladder: ["none", "low", "medium", "XHigh"] })
  assert.equal(mixed.kind, "verbatim")
  assert.equal(mixed.confirmed, true)
  assert.equal(mixed.word, "XHigh", "the catalog vouches for wire casing; the user writes lowercase")
  assert.match(mixed.disclose, /catalog-confirmed/)

  const options = {}
  applyDepthTranslation(options, mixed)
  assert.deepEqual(options, { reasoningEffort: "XHigh" })
})

test("effort channel: unmatched words (dictionary or not) pass through unverified — provider judges", () => {
  const dictionaryWord = translateDepth("high", { kind: "effort", ladder: ["none", "low", "medium", "XHigh"] })
  assert.equal(dictionaryWord.kind, "verbatim")
  assert.equal(dictionaryWord.confirmed, false)
  assert.equal(dictionaryWord.word, "high")
  assert.match(dictionaryWord.disclose, /unverified/)
  assert.match(dictionaryWord.disclose, /provider judges/)

  const novel = translateDepth("ultra", { kind: "effort", ladder: null })
  assert.equal(novel.kind, "verbatim")
  assert.equal(novel.confirmed, false)
  assert.equal(novel.word, "ultra")
  assert.match(novel.disclose, /no catalog ladder/)

  const input = translateDepth("  High ", { kind: "effort", ladder: ["high"] })
  assert.equal(input.word, "high", "input is defensively normalized (config boundary already did)")
})

test("adaptive-effort channel: the word rides the EMPIRICALLY VERIFIED effort key", () => {
  const t = translateDepth("xhigh", { kind: "adaptive-effort" })
  assert.equal(t.kind, "verbatim")
  assert.equal(t.channel, "adaptive-effort")
  assert.equal(t.confirmed, false)
  assert.equal(t.word, "xhigh")
  const options = {}
  applyDepthTranslation(options, t)
  // options.effort is the key the patched host maps to the adaptive-era
  // native wire shape output_config:{effort}; reasoningEffort is silently
  // dropped by the anthropic transport (verify/adaptive-key.md).
  assert.deepEqual(options, { effort: "xhigh" })
})

test("effort channel keeps the reasoningEffort key (host-verified for OpenAI-compatible transports)", () => {
  const t = translateDepth("ultra", { kind: "effort", ladder: null })
  const options = {}
  applyDepthTranslation(options, t)
  assert.deepEqual(options, { reasoningEffort: "ultra" })
})

test("budget channel: dictionary words get the published tiers incl. the new slots; none turns thinking off", () => {
  const t = translateDepth("high", { kind: "budget" })
  assert.equal(t.kind, "tiered")
  assert.equal(t.budgetTokens, BUDGET_TIERS.high)
  const options = {}
  applyDepthTranslation(options, t)
  assert.deepEqual(options, { thinking: { type: "enabled", budget_tokens: BUDGET_TIERS.high } })

  const off = translateDepth("none", { kind: "budget", docs: "anthropic" })
  assert.equal(off.kind, "off")
  const offOptions = {}
  applyDepthTranslation(offOptions, off)
  assert.deepEqual(offOptions, { thinking: { type: "disabled" } })
  assert.equal(translateDepth("none", { kind: "budget" }).kind, "no-mapping", "no docs evidence -> no fabricated object (review round 3)")
})

test("budget table carries the minimal floor and the xhigh half-step", () => {
  assert.deepEqual(BUDGET_TIERS, { minimal: 1024, low: 8192, medium: 16384, high: 24576, xhigh: 28672, max: 32768 })
  assert.equal(translateDepth("minimal", { kind: "budget" }).budgetTokens, 1024, "the 1024 Anthropic API minimum")
  assert.equal(translateDepth("xhigh", { kind: "budget" }).budgetTokens, 28672)
})

test("budget channel dead end: a non-dictionary word is refused with a finding naming both sides", () => {
  const t = translateDepth("ultra", { kind: "budget" })
  assert.equal(t.kind, "no-mapping")
  assert.ok(t.dictionary.includes("xhigh"))
  assert.match(t.message, /budget/)
})

test("toggle channel: docs-verified none -> off; level words are dead ends (never collapsed to on)", () => {
  const off = translateDepth("none", { kind: "toggle", docs: "anthropic" })
  assert.equal(off.kind, "off")
  const offOptions = {}
  applyDepthTranslation(offOptions, off)
  assert.deepEqual(offOptions, { thinking: { type: "disabled" } })

  for (const word of ["high", "xhigh", "ultra"]) {
    const t = translateDepth(word, { kind: "toggle" })
    assert.equal(t.kind, "no-mapping", `${word} on a toggle-only endpoint is a dead end`)
    assert.match(t.message, new RegExp(word))
  }
  assert.equal(translateDepth("high", { kind: "toggle" }).channel, "toggle")
})

test("no-mapping writes nothing to options", () => {
  const options = {}
  applyDepthTranslation(options, translateDepth("ultra", { kind: "budget" }))
  applyDepthTranslation(options, translateDepth("high", { kind: "toggle" }))
  assert.deepEqual(options, {})
})

test("resolvePinnedDepth: dead ends yield a finding naming both vocabularies; word channels never do", () => {
  const dead = resolvePinnedDepth("medium", { kind: "toggle" })
  assert.equal(dead.translation, null)
  assert.match(dead.findingMessage ?? "", /medium/)
  assert.match(dead.findingMessage ?? "", /toggle/)

  const confirmed = resolvePinnedDepth("high", { kind: "effort", ladder: ["low", "high", "max"] })
  assert.equal(confirmed.translation?.kind, "verbatim")
  assert.equal(confirmed.findingMessage, undefined)

  const unverified = resolvePinnedDepth("custom-word", { kind: "effort", ladder: null })
  assert.equal(unverified.translation?.kind, "verbatim", "unknown endpoints are pass-through territory (provider judges)")
  assert.equal(unverified.findingMessage, undefined)
})

// ---------------------------------------------------------------------------
// fix-thought-level-native-variants D1b: the explicit disable word "none" is
// docs-evidenced per wire shape (Evidence Gate G4b) — never a fake
// minimal/budget 0, never aliased to unset; max is NEVER downgraded.
// D1 cleanup: conflicting reasoning keys are removed scoped, unrelated
// options survive verbatim (probe G4a wire facts).
// ---------------------------------------------------------------------------

test("D1b effort channel (openai docs domain): none is a docs-evidenced reasoning_effort disable, never a fake level", () => {
  const t = translateDepth("none", { kind: "effort", ladder: null, docs: "openai" })
  assert.equal(t.kind, "verbatim")
  assert.equal(t.word, "none")
  assert.equal(t.confirmed, false)
  assert.equal(t.evidence, "docs", "G4b: OpenAI ReasoningEffort literal union includes \"none\" — protocol-legal disable")
  const options = { thinking: { type: "enabled", budget_tokens: 4096 }, temperature: 0.3 }
  applyDepthTranslation(options, t)
  assert.deepEqual(options, { reasoningEffort: "none", temperature: 0.3 }, "the stale thinking object is cleaned, unrelated keys survive")
  assert.equal(options.minimal, undefined)
})

test("D1b effort channel (UNKNOWN relay): none rides unverified WITHOUT the docs claim, and resolvePinnedDepth attaches a finding", () => {
  const t = translateDepth("none", { kind: "effort", ladder: null })
  assert.equal(t.kind, "verbatim")
  assert.equal(t.word, "none")
  assert.equal("evidence" in t, false, "no official docs evidence for an unknown contract family — never claims G4b")
  const { translation, findingMessage } = resolvePinnedDepth("none", { kind: "effort", ladder: null })
  assert.equal(translation?.kind, "verbatim", "the dictionary is not a whitelist — the pass-through word still rides, provider judges")
  assert.match(findingMessage ?? "", /UNVERIFIED/, "the unverified disable payload is DISCLOSED, never silent")
})

test("D1b effort channel: ladder-confirmed none keeps the catalog casing and stays docs-evidenced", () => {
  const t = translateDepth("none", { kind: "effort", ladder: ["low", "None"], docs: "openai" })
  assert.equal(t.kind, "verbatim")
  assert.equal(t.word, "None")
  assert.equal(t.confirmed, true)
  assert.equal(t.evidence, "docs")
})

test("D1b adaptive-effort channel (anthropic docs domain): none clears the effort key", () => {
  const t = translateDepth("none", { kind: "adaptive-effort", docs: "anthropic" })
  assert.equal(t.kind, "off")
  assert.equal(t.channel, "adaptive-effort")
  assert.equal(t.evidence, "docs", "G4b: the verified disable is thinking:{type:\"disabled\"}")
  const options = { effort: "high", reasoningEffort: "high", temperature: 1 }
  applyDepthTranslation(options, t)
  assert.deepEqual(options, { thinking: { type: "disabled" }, temperature: 1 }, "both word keys are cleaned — the effort word is NEVER sent as a fabricated none")
})

test("D1b adaptive-effort channel (non-docs endpoint): NO object is fabricated - refused with a finding", () => {
  const t = translateDepth("none", { kind: "adaptive-effort" })
  assert.equal(t.kind, "no-mapping", "review round 3: no docs evidence -> no thinking object")
  const { translation, findingMessage } = resolvePinnedDepth("none", { kind: "adaptive-effort" })
  assert.equal(translation, null)
  assert.ok((findingMessage ?? "").length > 0, "the refusal carries a finding")
})

test("D1b budget channel (anthropic docs domain): none disable carries the docs evidence (same Anthropic thinking union)", () => {
  const off = translateDepth("none", { kind: "budget", docs: "anthropic" })
  assert.equal(off.kind, "off")
  assert.equal(off.evidence, "docs")
  const options = { reasoningEffort: "low", topP: 0.9 }
  applyDepthTranslation(options, off)
  assert.deepEqual(options, { thinking: { type: "disabled" }, topP: 0.9 })
})

test("D1b budget channel (catalog shape, non-anthropic): NO object is fabricated - refused with a finding", () => {
  const off = translateDepth("none", { kind: "budget" })
  assert.equal(off.kind, "no-mapping", "review round 3: no docs evidence -> no thinking object")
  const { translation, findingMessage } = resolvePinnedDepth("none", { kind: "budget" })
  assert.equal(translation, null)
  assert.ok((findingMessage ?? "").length > 0, "the refusal carries a finding")
})

test("D1b: max is never downgraded to high on any word channel", () => {
  const ladder = ["minimal", "low", "medium", "high"]
  const t = translateDepth("max", { kind: "effort", ladder })
  assert.equal(t.kind, "verbatim")
  assert.equal(t.word, "max", "unmatched max passes through verbatim — the provider judges, the plugin never interpolates")
  assert.equal(t.confirmed, false)
  const adaptive = translateDepth("max", { kind: "adaptive-effort" })
  assert.equal(adaptive.kind, "verbatim")
  assert.equal(adaptive.word, "max")
})

test("D1 cleanup: cleanupConflictingReasoningKeys removes exactly the conflict keys, preserves everything else", () => {
  const options = { thinking: { type: "enabled" }, reasoning: { type: "enabled" }, reasoningEffort: "low", effort: "high", temperature: 0.2, maxTokens: 99, topP: 0.5, topK: 7, frequencyPenalty: 0.1, presencePenalty: 0.2, seed: 42, stop: ["x"] }
  const removed = cleanupConflictingReasoningKeys(options)
  assert.deepEqual(removed.sort(), ["effort", "reasoning", "reasoningEffort", "thinking"])
  assert.deepEqual(options, { temperature: 0.2, maxTokens: 99, topP: 0.5, topK: 7, frequencyPenalty: 0.1, presencePenalty: 0.2, seed: 42, stop: ["x"] }, "probe G4a: deletions of absent keys are safe and unrelated options survive untouched")
})

test("D1 cleanup: the keep-set spares exactly the stamped channel", () => {
  const options = { thinking: { type: "enabled" }, reasoningEffort: "low" }
  const removed = cleanupConflictingReasoningKeys(options, new Set(["thinking"]))
  assert.deepEqual(removed, ["reasoningEffort"])
  assert.deepEqual(options, { thinking: { type: "enabled" } })
})

test("D1 transitions: a level stamp replaces a stale disable/budget thinking object; a disable replaces a stale word key", () => {
  // effort level after a stale thinking object (bidirectional: low -> off -> low)
  const options = { thinking: { type: "disabled" }, temperature: 0.1 }
  applyDepthTranslation(options, translateDepth("high", { kind: "effort", ladder: null }))
  assert.deepEqual(options, { reasoningEffort: "high", temperature: 0.1 })
  applyDepthTranslation(options, translateDepth("none", { kind: "effort", ladder: null }))
  assert.deepEqual(options, { reasoningEffort: "none", temperature: 0.1 })
  // budget tier after a stale effort word
  const options2 = { reasoningEffort: "high", effort: "low" }
  applyDepthTranslation(options2, translateDepth("medium", { kind: "budget" }))
  assert.deepEqual(options2, { thinking: { type: "enabled", budget_tokens: BUDGET_TIERS.medium } })
  // adaptive-effort word after a stale thinking object and vice versa
  const options3 = { thinking: { type: "disabled" } }
  applyDepthTranslation(options3, translateDepth("xhigh", { kind: "adaptive-effort" }))
  assert.deepEqual(options3, { effort: "xhigh" })
  applyDepthTranslation(options3, translateDepth("none", { kind: "adaptive-effort", docs: "anthropic" }))
  assert.deepEqual(options3, { thinking: { type: "disabled" } })
})

// ---------------------------------------------------------------------------
// Review round 3: failing-test-first batch.
// ---------------------------------------------------------------------------

import { depthTurnDecision } from "../src/dispatch-depth.ts"

const FROZEN = { modelKey: "p/m", thoughtLevel: "xhigh", variant: "XHigh", translation: null, overlayAuthority: true }
const projObserved = (v) => ({ kind: "observed", variant: v })
const projUnavailable = { kind: "catalog-unavailable", reason: "no snapshot" }

test("R3-P1-1 same-pin replay stamps the FROZEN exact variant string every turn (not whatever the payload re-resolved)", () => {
  const turn = depthTurnDecision({
    frozen: FROZEN,
    pinnedKey: "p/m",
    recipeDepth: "xhigh",
    incomingVariant: undefined,
    projectionFor: () => projObserved("XHigh"),
    overlayFor: () => ({ kind: "absent" }),
    translationFor: () => ({ translation: null }),
  })
  assert.equal(turn.word, "xhigh")
  assert.deepEqual(turn.variant, { tag: "set", value: "XHigh" }, "the frozen exact casing replays — a bare/#low payload variant must be rewritten back")
  assert.equal(turn.stamp, "cleanup-only")
})

test("R4-7 a custom variant literally named \"untouched\" replays as a SET (no sentinel collision)", () => {
  const turn = depthTurnDecision({
    frozen: { modelKey: "p/m", thoughtLevel: "untouched", variant: "untouched", translation: null, overlayAuthority: true },
    pinnedKey: "p/m",
    recipeDepth: "untouched",
    incomingVariant: undefined,
    incomingIdentity: "p/m",
    projectionFor: () => projObserved("untouched"),
    overlayFor: () => ({ kind: "absent" }),
    translationFor: () => ({ translation: null }),
  })
  assert.deepEqual(turn.variant, { tag: "set", value: "untouched" }, "a legal custom variant id must never be confused with a decision sentinel")
})

test("R4-7 legacy entries replay with the KEEP tag (payload variant rides untouched)", () => {
  const turn = depthTurnDecision({
    frozen: { translation: { kind: "verbatim", channel: "effort", word: "low", confirmed: false, disclose: "" } },
    pinnedKey: "p/m",
    recipeDepth: "low",
    incomingVariant: "LOW",
    incomingIdentity: "p/m",
    projectionFor: () => projUnavailable,
    overlayFor: () => ({ kind: "absent" }),
    translationFor: () => ({ translation: null }),
  })
  assert.deepEqual(turn.variant, { tag: "keep" })
})

test("R3-P1-1 a pinned model swap re-resolves with the FROZEN word (A/high then recipe B/none keeps high, never none)", () => {
  const words = []
  const turn = depthTurnDecision({
    frozen: { modelKey: "a", thoughtLevel: "high", variant: "high", translation: null, overlayAuthority: false },
    pinnedKey: "b",
    recipeDepth: "none",
    incomingVariant: undefined,
    incomingIdentity: "b",
    projectionFor: (word) => { words.push(word); return projUnavailable },
    overlayFor: () => ({ kind: "absent" }),
    translationFor: (word) => ({ translation: { kind: "verbatim", channel: "effort", word, confirmed: false, disclose: "" } }),
  })
  assert.deepEqual(words, ["high"], "the session's frozen thoughtLevel drives the re-resolution against the NEW model")
  assert.equal(turn.word, "high")
  assert.equal(turn.entry.modelKey, "b", "the entry re-binds to the new identity atomically")
})

test("R3-P1-2 fresh offline (catalog-unavailable) with a case-fold-matching incoming variant of the SAME identity PRESERVES its casing", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "xhigh",
    incomingVariant: "xHigh",
    incomingIdentity: "p/m",
    projectionFor: () => projUnavailable,
    overlayFor: () => ({ kind: "absent" }),
    translationFor: () => ({ translation: null }),
  })
  assert.deepEqual(turn.variant, { tag: "set", value: "xHigh" }, "matched incoming casing is kept — clearing would break the host's case-sensitive variant match")
  assert.equal(turn.entry.variant, "xHigh", "the exact casing is FROZEN for replay")
})

test("R4-3 catalog-unavailable + DIFFERENT incoming identity CLEARS (A#xhigh never transfers onto B)", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "b",
    recipeDepth: "xhigh",
    incomingVariant: "xHigh",
    incomingIdentity: "a",
    projectionFor: () => projUnavailable,
    overlayFor: () => ({ kind: "absent" }),
    translationFor: () => ({ translation: null }),
  })
  assert.deepEqual(turn.variant, { tag: "clear" }, "the incoming variant belongs to model A — it must not ride pinned model B")
})

test("R4-3 UNSUPPORTED projection always CLEARS, even with a matching incoming variant of the same identity", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "xhigh",
    incomingVariant: "xHigh",
    incomingIdentity: "p/m",
    projectionFor: () => ({ kind: "unsupported", reason: "not among the observed variants" }),
    overlayFor: () => ({ kind: "absent" }),
    translationFor: () => ({ translation: null }),
  })
  assert.deepEqual(turn.variant, { tag: "clear" }, "the catalog KNOWS this model and rejects the word — negative evidence outranks the payload")
})

test("R3-P1-2 fresh offline with a NON-matching incoming variant is still cleared", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "none",
    incomingVariant: "high",
    incomingIdentity: "p/m",
    projectionFor: () => projUnavailable,
    overlayFor: () => ({ kind: "absent" }),
    translationFor: () => ({ translation: null }),
  })
  assert.deepEqual(turn.variant, { tag: "clear" }, "a stale mismatched host-resolved variant must not ride a new depth pin")
})

test("R3-P1-3 an observed overlay that ENCODES a concrete word is authoritative — the options channel never stamps over it (custom ultra, settings high)", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "ultra",
    incomingVariant: undefined,
    incomingIdentity: "p/m",
    projectionFor: () => projObserved("ultra"),
    overlayFor: () => ({ kind: "encoded", value: "high", disable: false }),
    translationFor: () => ({ translation: { kind: "verbatim", channel: "effort", word: "ultra", confirmed: false, disclose: "" } }),
  })
  assert.deepEqual(turn.variant, { tag: "set", value: "ultra" })
  assert.equal(turn.stamp, "cleanup-only", "the settings-encoded high wins — stamping verbatim ultra would OVERRIDE the authoritative overlay via G1")
  assert.equal(turn.entry.overlayAuthority, true)
  assert.equal(turn.finding, undefined, "a non-none word over a matching non-disable overlay needs no extra finding")
})

test("R4-4 word none over a variant whose overlay encodes HIGH is a SEMANTIC mismatch — cleanup-only, no authority, no disable claim", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "none",
    incomingVariant: undefined,
    incomingIdentity: "p/m",
    projectionFor: () => projObserved("none"),
    overlayFor: () => ({ kind: "encoded", value: "high", disable: false }),
    translationFor: () => ({ translation: { kind: "verbatim", channel: "effort", word: "none", confirmed: false, evidence: "docs", disclose: "" } }),
  })
  assert.deepEqual(turn.variant, { tag: "set", value: "none" })
  assert.equal(turn.stamp, "cleanup-only", "competing request-level reasoning keys ARE cleared so the catalog overlay stays the single channel")
  assert.equal(turn.entry.overlayAuthority, false, "the overlay does NOT encode the word's disable semantics — never treated as authority for none")
  assert.equal(turn.entry.translation, null)
  assert.match(turn.finding ?? "", /DISAGREE on semantics/, "the finding names the semantic mismatch")
  assert.equal(/disabled/i.test(turn.finding ?? ""), false, "no disable is claimed")
})

test("R4-4 a REAL none-encoded overlay keeps the word's per-model acceptance finding", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "none",
    incomingVariant: undefined,
    incomingIdentity: "p/m",
    projectionFor: () => projObserved("none"),
    overlayFor: () => ({ kind: "encoded", value: "none", disable: true }),
    translationFor: () => ({
      translation: { kind: "verbatim", channel: "effort", word: "none", confirmed: false, evidence: "docs", disclose: "" },
      findingMessage: 'reasoning_effort "none" is contract-legal on the official OpenAI effort shape (G4b docs); per-model acceptance for this target is UNVERIFIED — older/relayed models may reject it',
    }),
  })
  assert.equal(turn.stamp, "cleanup-only")
  assert.equal(turn.entry.overlayAuthority, true, "the overlay encodes the SAME disable semantics — genuine authority")
  assert.match(turn.finding ?? "", /per-model acceptance[^]*UNVERIFIED/, "the per-model acceptance disclosure survives an authoritative overlay")
})

test("R3-P1-3 an overlay CONFLICT (settings none vs body reasoning_effort high) injects NOTHING and claims nothing — accurate finding", () => {
  const turn = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "none",
    incomingVariant: undefined,
    projectionFor: () => projObserved("none"),
    overlayFor: () => ({ kind: "conflict", settingsValue: "none", bodyValue: "high" }),
    translationFor: () => ({ translation: { kind: "verbatim", channel: "effort", word: "none", confirmed: false, evidence: "docs", disclose: "" } }),
  })
  assert.equal(turn.stamp, "cleanup-only", "competing request-level reasoning keys are cleared so the merged catalog overlay stays the single channel")
  assert.equal(turn.entry.translation, null)
  assert.equal(turn.entry.overlayAuthority, false)
  assert.match(turn.finding ?? "", /settings encodes "none" vs body encodes "high"/, "the finding names both sides accurately")
  assert.match(turn.finding ?? "", /stamps nothing and claims no disable/, "the finding never claims a stamped translation or a disable")
})

// Review round 4 P1 (item 2): the frozen entry must carry the options
// STAMP MODE itself — a cleanup-only first turn (semantic mismatch or
// overlay conflict) must replay cleanup-only on EVERY turn. Deriving the
// stamp from overlayAuthority/translation on replay loses it (authority
// false + translation null -> "none") and a competing request-level low
// re-supplied by the host on turn 2 survives as a second authority.
const replayTurn = (entry) => depthTurnDecision({
  frozen: entry,
  pinnedKey: entry?.modelKey ?? "p/m",
  recipeDepth: "irrelevant-on-replay",
  incomingVariant: undefined,
  incomingIdentity: "p/m",
  projectionFor: () => ({ kind: "catalog-unavailable" }),
  overlayFor: () => ({ kind: "absent" }),
  translationFor: () => ({ translation: null }),
})

test("R4-P1 semantic-mismatch cleanup-only replays EVERY turn — turn 2 really clears the competing options low", () => {
  const turn1 = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "none",
    incomingVariant: undefined,
    incomingIdentity: "p/m",
    projectionFor: () => projObserved("none"),
    overlayFor: () => ({ kind: "encoded", value: "high", disable: false }),
    translationFor: () => ({ translation: { kind: "verbatim", channel: "effort", word: "none", confirmed: false, evidence: "docs", disclose: "" } }),
  })
  assert.equal(turn1.stamp, "cleanup-only")
  assert.equal(turn1.entry.overlayAuthority, false, "semantic-unverified is NEVER authority — the overlay disagrees with the word")
  // Turn 2: the host re-supplies a request-level low (any payload may carry
  // it); the frozen decision must clean it AGAIN.
  const turn2 = replayTurn(turn1.entry)
  assert.equal(turn2.stamp, "cleanup-only", `the frozen cleanup-only mode replays verbatim (got: ${turn2.stamp})`)
  assert.equal(turn2.entry.overlayAuthority, false, "still no authority claim on replay")
  assert.deepEqual(turn2.variant, { tag: "set", value: "none" }, "the variant replay is untouched by the stamp mode")
  // The consumer's exact rule: stamp cleanup-only -> the scoped cleanup
  // removes the competing key, keeps everything else.
  const options2 = { reasoningEffort: "low", temperature: 0.4 }
  cleanupConflictingReasoningKeys(options2)
  assert.deepEqual(options2, { temperature: 0.4 }, "turn 2's competing options low is REALLY cleared")
})

test("R4-P1 overlay-CONFLICT cleanup-only replays EVERY turn — turn 2 really clears the competing options low", () => {
  const turn1 = depthTurnDecision({
    frozen: undefined,
    pinnedKey: "p/m",
    recipeDepth: "none",
    incomingVariant: undefined,
    incomingIdentity: "p/m",
    projectionFor: () => projObserved("none"),
    overlayFor: () => ({ kind: "conflict", settingsValue: "none", bodyValue: "high" }),
    translationFor: () => ({ translation: { kind: "verbatim", channel: "effort", word: "none", confirmed: false, evidence: "docs", disclose: "" } }),
  })
  assert.equal(turn1.stamp, "cleanup-only")
  assert.equal(turn1.entry.overlayAuthority, false, "a settings/body conflict is unconfirmable — never authority")
  const turn2 = replayTurn(turn1.entry)
  assert.equal(turn2.stamp, "cleanup-only", `the frozen cleanup-only mode replays verbatim (got: ${turn2.stamp})`)
  assert.equal(turn2.entry.overlayAuthority, false)
  // The cleanup contract's key vocabulary (REASONING_CONFLICT_KEYS):
  // thinking / reasoning / reasoningEffort / effort.
  const options2 = { effort: "low", reasoningEffort: "low", topP: 0.9 }
  cleanupConflictingReasoningKeys(options2)
  assert.deepEqual(options2, { topP: 0.9 }, "turn 2's competing options low is REALLY cleared")
})

test("R3-P1-5 toggle/budget/adaptive none WITHOUT docs evidence fabricates NO thinking object — refused with a finding", () => {
  for (const channel of [{ kind: "toggle" }, { kind: "budget" }, { kind: "adaptive-effort" }]) {
    const { translation, findingMessage } = resolvePinnedDepth("none", channel)
    assert.equal(translation, null, `${channel.kind}: no docs evidence → no object is emitted`)
    assert.match(findingMessage ?? "", /none|disable/i, `${channel.kind}: the refusal carries a finding`)
    assert.equal(translateDepth("none", channel).kind, "no-mapping")
  }
  // docs-verified endpoints keep the disable form
  assert.equal(translateDepth("none", { kind: "toggle", docs: "anthropic" }).kind, "off")
  assert.equal(translateDepth("none", { kind: "budget", docs: "anthropic" }).kind, "off")
  assert.equal(translateDepth("none", { kind: "adaptive-effort", docs: "anthropic" }).kind, "off")
})
