import test from "node:test"
import assert from "node:assert/strict"

// forge-tui-subagent-config — contract tests for the host model catalog
// adapter (design D3; landed src/model-catalog.ts). Spec: catalog-driven
// selection with unknown/unverified disclosure, never silent remapping.

import { normalizeCatalog, catalogLookup, levelSupportFor, isVariantDepthWord, splitModelVariant, projectVariant, overlayConfirmsWord, variantOverlayOf, overlayReasoningOf, LEGACY_OFFLINE_VARIANTS } from "../src/model-catalog.ts"

// /api/model shape: rows with providerID/modelID and variants as an array
// of {id, ...} objects.
const API_ROWS = [
  { providerID: "anthropic", modelID: "claude-opus-4-6", name: "Opus 4.6", status: "active", variants: [{ id: "low" }, { id: "high" }] },
  { providerID: "openai", modelID: "gpt-5.2", name: "GPT-5.2", status: "active", variants: ["low", "medium", "high"] },
]

test("normalizeCatalog: array rows with object variants fold to searchable identities", () => {
  const { models, findings } = normalizeCatalog(API_ROWS)
  assert.equal(models.length, 2)
  // `enabled` is a preserved wire field: present verbatim when the row
  // carries it, explicit null when absent (the disabled-row test below
  // pins enabled:false survival).
  assert.deepEqual(models[0], { providerID: "anthropic", modelID: "claude-opus-4-6", label: "Opus 4.6", variants: ["low", "high"], variantSettings: {}, variantBodies: {}, status: "active", enabled: null, availability: "unverified" })
  assert.deepEqual(models[1].variants, ["low", "medium", "high"], "string variant entries fold too")
  assert.equal(findings.length, 0)
})

test("normalizeCatalog: TUI-side object-keyed variants map accepted (wire casing preserved)", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: { Max: {}, Low: {} } }])
  assert.deepEqual(models[0].variants, ["Max", "Low"])
})

test("normalizeCatalog: every identity carries availability unverified (catalog presence never proves credentials)", () => {
  const { models } = normalizeCatalog(API_ROWS)
  assert.ok(models.every((m) => m.availability === "unverified"))
})

test("normalizeCatalog: non-array catalog is UNKNOWN, never an authoritative empty list", () => {
  for (const bad of [null, undefined, {}, "x", 42]) {
    const { models, findings } = normalizeCatalog(bad)
    assert.deepEqual(models, [])
    assert.ok(findings.length > 0, `${JSON.stringify(bad)} must produce a disclosure finding`)
    assert.match(findings[0], /catalog unavailable/)
  }
})

test("normalizeCatalog: malformed rows are skipped with findings, usable siblings survive", () => {
  const { models, findings } = normalizeCatalog([null, 7, { providerID: "p" }, { modelID: "m" }, { provider: "q", id: "n" }, { providerID: "p2", modelID: "m2" }])
  assert.deepEqual(models.map((m) => `${m.providerID}/${m.modelID}`), ["q/n", "p2/m2"], "provider/id fallback keys normalize; identity-less rows skip")
  assert.ok(findings.length >= 3)
})

test("normalizeCatalog: duplicate identities dedupe (first wins)", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", name: "first" }, { providerID: "p", modelID: "m", name: "second" }])
  assert.equal(models.length, 1)
  assert.equal(models[0].label, "first")
})

test("normalizeCatalog: zero usable rows discloses unknown rather than pretending empty", () => {
  const { models, findings } = normalizeCatalog([1, 2])
  assert.deepEqual(models, [])
  assert.ok(findings.some((f) => /no usable model rows/.test(f)))
})

test("catalogLookup: exact case-sensitive identity match", () => {
  const lookup = catalogLookup(normalizeCatalog(API_ROWS).models)
  assert.equal(lookup("anthropic", "claude-opus-4-6")?.label, "Opus 4.6")
  assert.equal(lookup("Anthropic", "claude-opus-4-6"), undefined, "lookup is case-sensitive")
  assert.equal(lookup("anthropic", "nope"), undefined)
})

test("levelSupportFor: a supported word returns the catalog's wire casing variant", () => {
  const lookup = catalogLookup(normalizeCatalog(API_ROWS).models)
  const verdict = levelSupportFor(lookup("anthropic", "claude-opus-4-6"), "high")
  assert.deepEqual(verdict, { supported: true, variant: "high" })
})

test("levelSupportFor: case-insensitive word match still returns the catalog casing", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: { High: {} } }])
  const verdict = levelSupportFor(models[0], "HIGH")
  assert.ok(verdict.supported)
  assert.equal(verdict.variant, "High", "the catalog decides wire casing")
})

test("levelSupportFor: unknown model is disclosed unverified, never remapped or rejected as forbidden", () => {
  const verdict = levelSupportFor(undefined, "medium")
  assert.equal(verdict.supported, false)
  assert.equal(verdict.unverified, true)
  assert.match(verdict.note, /absent from the observed catalog/)
})

test("levelSupportFor: absent variant metadata is unknown, not an empty authoritative list", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m" }])
  const verdict = levelSupportFor(models[0], "low")
  assert.equal(verdict.supported, false)
  assert.equal(verdict.unverified, true)
  assert.match(verdict.note, /no variant metadata/)
})

test("levelSupportFor: word outside the observed set is unverified but usable (Forge depth semantics)", () => {
  const verdict = levelSupportFor(normalizeCatalog(API_ROWS).models[0], "ultra")
  assert.equal(verdict.supported, false)
  assert.equal(verdict.unverified, true)
  assert.match(verdict.note, /not among the observed variants/)
})

test("isVariantDepthWord: exactly the compiler depth words", () => {
  assert.deepEqual(["low", "medium", "high"].filter(isVariantDepthWord), ["low", "medium", "high"])
  assert.equal(isVariantDepthWord("max"), false)
  assert.equal(isVariantDepthWord("ultra"), false)
})

test("normalizeCatalog: a disabled row (enabled:false) is PRESERVED, not dropped", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", enabled: false, status: "inactive" }])
  assert.equal(models.length, 1, "a disabled catalog row is still a known identity — it must survive normalization with its status")
  assert.equal(models[0].status, "inactive")
  assert.equal(models[0].availability, "unverified")
})

// ---------------------------------------------------------------------------
// fix-thought-level-native-variants: exact variant projection (D1) + the
// Model.Ref-safe split (D4) + the retired capability gate (D3 offline set).
// ---------------------------------------------------------------------------

test("splitModelVariant: strips the FIRST # suffix only (a second # can never be re-emitted)", () => {
  assert.deepEqual(splitModelVariant("prov/model"), { base: "prov/model" })
  assert.deepEqual(splitModelVariant("prov/model#low"), { base: "prov/model", embeddedVariant: "low" })
  assert.deepEqual(splitModelVariant("prov/model#low#xhigh"), { base: "prov/model", embeddedVariant: "low#xhigh" })
})

test("projectVariant: observed word returns the catalog's EXACT casing (never the configured spelling)", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: [{ id: "XHigh" }] }])
  const verdict = projectVariant(models[0], "xhigh")
  assert.deepEqual(verdict, { kind: "observed", variant: "XHigh" })
})

test("projectVariant: word outside the observed set compiles bare with a reason — no fabrication", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: [{ id: "low" }] }])
  const verdict = projectVariant(models[0], "none")
  assert.equal(verdict.kind, "unsupported")
  assert.match(verdict.reason, /not among the observed variants/)
  assert.match(verdict.reason, /"none"/)
})

test("projectVariant: absent variant metadata is unsupported-with-reason, never a fabricated variant", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m" }])
  const verdict = projectVariant(models[0], "high")
  assert.equal(verdict.kind, "unsupported")
  assert.match(verdict.reason, /no variant metadata/)
})

test("projectVariant: no catalog snapshot is catalog-unavailable (D3 offline degradation applies)", () => {
  const verdict = projectVariant(undefined, "low")
  assert.equal(verdict.kind, "catalog-unavailable")
})

test("projectVariant: a variant merely NAMED none is projected as-is — never assumed to disable thinking (G4a/G4b gate)", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: [{ id: "none" }] }])
  const verdict = projectVariant(models[0], "none")
  assert.deepEqual(verdict, { kind: "observed", variant: "none" }, "the projection is syntactic; the none SEMANTICS live in the dispatch-depth D1b channel translation, not the name")
})

test("LEGACY_OFFLINE_VARIANTS: exactly the three offline-compilable words (no capability gate any more)", () => {
  assert.deepEqual([...LEGACY_OFFLINE_VARIANTS], ["low", "medium", "high"])
  for (const word of ["none", "minimal", "xhigh", "max"]) {
    assert.equal(LEGACY_OFFLINE_VARIANTS.includes(word), false, `${word} rides chat.params offline — it is never fabricated into a #variant`)
  }
})

test("normalizeCatalog: v2 `id` is the REQUESTED identity and wins over a modelID alias", () => {
  const { models } = normalizeCatalog([{ providerID: "p", id: "m-requested", modelID: "m-alias" }])
  assert.equal(models[0].modelID, "m-requested", "withVariant/Model.Ref match the requested id — the alias never wins")
  const composite = normalizeCatalog([{ id: "prov/composite" }]).models
  assert.deepEqual([composite[0].providerID, composite[0].modelID], ["prov", "composite"], "a `provider/model` composite id splits into the identity")
})

test("normalizeCatalog: {id, settings} variant rows carry their settings overlay; string rows carry none", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: [{ id: "none", settings: { reasoningEffort: "none" } }, { id: "low" }] }])
  assert.deepEqual(models[0].variantSettings, { none: { reasoningEffort: "none" } })
  assert.equal(models[0].variants.includes("low"), true)
})

test("overlayConfirmsWord: STRICT — only recognized encodings count; a name is never evidence", () => {
  assert.equal(overlayConfirmsWord({ reasoningEffort: "none" }, "none"), true)
  assert.equal(overlayConfirmsWord({ thinking: { type: "disabled" } }, "none"), true)
  assert.equal(overlayConfirmsWord({ reasoning: { enabled: false } }, "none"), true)
  assert.equal(overlayConfirmsWord(undefined, "none"), false, "unobservable settings = unconfirmed")
  assert.equal(overlayConfirmsWord({ temperature: 1 }, "none"), false, "settings without any reasoning encoding = unconfirmed")
  assert.equal(overlayConfirmsWord({ reasoningEffort: "high" }, "none"), false, "a HIGH overlay must never confirm a none word (review round 2)")
  assert.equal(overlayConfirmsWord({ reasoningEffort: "xhigh" }, "xhigh"), true)
  assert.equal(overlayConfirmsWord({ reasoningEffort: "high" }, "xhigh"), false)
})

test("variantOverlayOf: the overlays (settings + body) of the case-folded variant match, or undefined", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: [{ id: "None", settings: { reasoningEffort: "none" }, body: { note: 1 } }] }])
  assert.deepEqual(variantOverlayOf(models[0], "none"), { settings: { reasoningEffort: "none" }, body: { note: 1 } })
  assert.equal(variantOverlayOf(models[0], "xhigh"), undefined)
  assert.equal(variantOverlayOf(undefined, "none"), undefined)
})

// ---------------------------------------------------------------------------
// Review round 3: failing-test-first batch.
// ---------------------------------------------------------------------------


test("R3-P1-3 normalizeCatalog keeps the variant BODY next to settings ({id, settings, body} rows)", () => {
  const { models } = normalizeCatalog([{ providerID: "p", modelID: "m", variants: [{ id: "dis", settings: { reasoningEffort: "none" }, body: { reasoning_effort: "high" } }] }])
  const ov = variantOverlayOf(models[0], "dis")
  assert.deepEqual(ov.settings, { reasoningEffort: "none" })
  assert.deepEqual(ov.body, { reasoning_effort: "high" }, "the relocated body overlay must survive — dropping it silently flips the semantic verdict")
})

test("R3-P1-3 overlayReasoningOf: agreement encodes, disagreement CONFLICTS, silence is absent", () => {
  assert.deepEqual(overlayReasoningOf({ reasoningEffort: "none" }, undefined), { kind: "encoded", value: "none", disable: true })
  assert.deepEqual(overlayReasoningOf({ reasoningEffort: "none" }, { reasoning_effort: "high" }), { kind: "conflict", settingsValue: "none", bodyValue: "high" })
  assert.deepEqual(overlayReasoningOf(undefined, { reasoning_effort: "high" }), { kind: "encoded", value: "high", disable: false })
  assert.deepEqual(overlayReasoningOf({ temperature: 1 }, undefined), { kind: "absent" })
  assert.deepEqual(overlayReasoningOf({ thinking: { type: "disabled" } }, { thinking: { type: "disabled" } }), { kind: "encoded", value: "none", disable: true })
})

test("R4-5 known nested body shapes count as encoded overlays (adaptive output_config.effort)", () => {
  // The adaptive-era anthropic body nests the effort word under
  // output_config.effort — a body carrying ONLY that nesting must classify
  // as ENCODED (previously "absent", wrongly letting a custom word stamp).
  assert.deepEqual(overlayReasoningOf(undefined, { output_config: { effort: "high" } }), { kind: "encoded", value: "high", disable: false })
  assert.deepEqual(overlayReasoningOf(undefined, { output_config: { effort: "none" } }), { kind: "encoded", value: "none", disable: true })
  // disagreement across carriers still conflicts
  assert.deepEqual(overlayReasoningOf({ reasoningEffort: "high" }, { output_config: { effort: "low" } }), { kind: "conflict", settingsValue: "high", bodyValue: "low" })
  // and a variant row's body overlay reaches variantOverlayOf
  const { models } = normalizeCatalog([{ providerID: "zai", modelID: "glm", variants: [{ id: "ultra", body: { output_config: { effort: "high" } } }] }])
  const overlay = variantOverlayOf(catalogLookup(models)("zai", "glm"), "ultra")
  assert.ok(overlay, "the body row is retained")
  assert.deepEqual(overlayReasoningOf(overlay.settings, overlay.body), { kind: "encoded", value: "high", disable: false })
})

test("R3-P2-7 a provider-qualified row keeps its FULL requested id (openrouter vendor ids are never split or deduped away)", () => {
  const { models } = normalizeCatalog([
    { providerID: "openrouter", id: "vendor/model-x", modelID: "wire-id" },
    { providerID: "openrouter", id: "vendor/a", modelID: "m1" },
    { providerID: "openrouter", id: "vendor/b", modelID: "m1" },
  ])
  assert.equal(models.length, 3, "different vendors never dedupe away")
  assert.equal(models[0].providerID, "openrouter")
  assert.equal(models[0].modelID, "vendor/model-x", "with an explicit providerID the id stays WHOLE — no composite split")
})
