// Host model catalog adapter (change forge-tui-subagent-config, design D3).
//
// Normalizes OBSERVED catalog rows (server `GET /api/model` or the TUI-side
// `data.location.model.list`) into searchable identities with level
// evidence. Hard probe findings baked in (probes REPORT §2, host 2.4.2):
//   - `variants` arrives as an ARRAY of {id, settings} on /api/model and as
//     an object-keyed map on the TUI catalog — both shapes are accepted.
//   - catalog `status: "active"` does NOT prove credentials are usable
//     (ghost models of dead providers still report active) — every identity
//     carries availability "unverified"; the UI discloses that wording.
//   - A missing/absent catalog is UNKNOWN, never an authoritative empty
//     list: normalizeCatalog returns findings instead of pretending.

export type CatalogModel = {
  providerID: string
  modelID: string
  label: string
  // Observed target-model variant ids (wire casing preserved — the catalog
  // decides casing, the config surface stays lowercase).
  variants: string[]
  // Observed per-variant SETTINGS overlays keyed by the EXACT variant id —
  // the catalog's authority on what a variant DOES (a variant named "none"
  // is only trusted as a disable when its settings ENCODE a disable; the
  // name alone is never semantic evidence — review round 2, G1).
  variantSettings: Record<string, unknown>
  // Observed per-variant BODY overlays (review round 3 / G4a attempt-1 fact:
  // the host relocates settings keys it does not recognize into a row-level
  // `body` field — dropping body silently flips the semantic verdict).
  variantBodies: Record<string, unknown>
  // Raw catalog status ("active" observed; null when absent).
  status: string | null
  // Raw catalog enabled flag (null when the catalog does not say). Rows are
  // NEVER dropped for enabled:false — the flag is carried so the UI can
  // disclose a disabled identity instead of silently skipping it.
  enabled: boolean | null
  // Always "unverified": catalog presence never proves credentials work.
  availability: "unverified"
}

export function normalizeCatalog(raw: unknown): { models: CatalogModel[]; findings: string[] } {
  const findings: string[] = []
  if (!Array.isArray(raw)) {
    return { models: [], findings: [`catalog unavailable: expected an array of model rows, got ${raw === null ? "null" : typeof raw}`] }
  }
  const models: CatalogModel[] = []
  const seen = new Set<string>()
  for (const row of raw) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      findings.push("catalog: skipped a non-object model row")
      continue
    }
    const rec = row as Record<string, unknown>
    const providerID = typeof rec.providerID === "string" && rec.providerID ? rec.providerID : typeof rec.provider === "string" && rec.provider ? (rec.provider as string) : null
    // v2 identity: `id` is the REQUESTED model id the host's Model.Ref and
    // withVariant match against; `modelID` is the alias. Prefer `id` when
    // both are present (review round 2), fall back to modelID, then to a
    // `provider/model` composite id.
    let modelID: string | null = null
    let compositeProvider: string | null = null
    if (typeof rec.id === "string" && rec.id) {
      if (rec.id.includes("/") && !providerID) {
        // NO provider field: a `provider/model` composite id splits into the
        // identity (review round 2).
        const slash = rec.id.indexOf("/")
        compositeProvider = rec.id.slice(0, slash)
        modelID = rec.id.slice(slash + 1)
      } else {
        // An explicit providerID owns the identity: the id stays WHOLE
        // (review round 3 P2-7 — an openrouter `vendor/model` id is the
        // requested id, never split into a fake provider).
        modelID = rec.id
      }
    } else if (typeof rec.modelID === "string" && rec.modelID) {
      modelID = rec.modelID
    }
    const effectiveProvider = providerID ?? compositeProvider
    if (!effectiveProvider || !modelID) {
      findings.push(`catalog: skipped a model row missing provider/model identity (${JSON.stringify(Object.keys(rec))})`)
      continue
    }
    const key = `${effectiveProvider}/${modelID}`
    if (seen.has(key)) continue
    seen.add(key)
    const { variants, settings, bodies } = normalizeVariants(rec.variants)
    models.push({
      providerID: effectiveProvider,
      modelID,
      label: typeof rec.name === "string" && rec.name ? rec.name : key,
      variants,
      variantSettings: settings,
      variantBodies: bodies,
      status: typeof rec.status === "string" ? rec.status : null,
      enabled: typeof rec.enabled === "boolean" ? rec.enabled : null,
      availability: "unverified",
    })
  }
  if (models.length === 0) findings.push("catalog: no usable model rows — treat as unknown, not as an empty authoritative list")
  return { models, findings }
}

// /api/model rows carry `variants` as an array of ids or {id,...} objects;
// the TUI-side catalog carries an object keyed by variant id. Both fold to
// the id list (original casing) PLUS the settings map ({id, settings} rows
// and object values carry the overlay the semantic checks consult).
function normalizeVariants(v: unknown): { variants: string[]; settings: Record<string, unknown>; bodies: Record<string, unknown> } {
  const settings: Record<string, unknown> = {}
  const bodies: Record<string, unknown> = {}
  if (Array.isArray(v)) {
    const variants = v
      .map((entry) => {
        if (typeof entry === "string") return entry
        if (entry !== null && typeof entry === "object") {
          const rec = entry as Record<string, unknown>
          if (typeof rec.id === "string" && rec.id) {
            if (rec.settings !== undefined) settings[rec.id] = rec.settings
            if (rec.body !== undefined) bodies[rec.id] = rec.body
            return rec.id
          }
        }
        return null
      })
      .filter((id): id is string => id !== null)
    return { variants, settings, bodies }
  }
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const variants = Object.keys(v as Record<string, unknown>)
    for (const [id, value] of Object.entries(v as Record<string, unknown>)) settings[id] = value
    return { variants, settings, bodies }
  }
  return { variants: [], settings, bodies }
}

// Semantic overlay check (review round 2): does the OBSERVED settings of a
// variant actually encode `word`? Strict — only recognized encodings count;
// anything absent/opaque is unconfirmed, and the caller then keeps the
// options channel as the verified authority instead of trusting the name.
export function overlayConfirmsWord(settings: unknown, word: string): boolean {
  if (settings === null || typeof settings !== "object") return false
  const rec = settings as Record<string, unknown>
  const thinkingDisabled = (r: Record<string, unknown>): boolean => {
    const th = r.thinking
    if (th !== null && typeof th === "object") {
      const t = th as Record<string, unknown>
      if (t.enabled === false || t.type === "disabled") return true
    }
    const rs = r.reasoning
    if (rs !== null && typeof rs === "object") {
      const t = rs as Record<string, unknown>
      if (t.enabled === false || t.type === "disabled") return true
    }
    return false
  }
  const effort = rec.reasoningEffort ?? rec.reasoning_effort ?? rec.effort
  if (typeof effort === "string") {
    const e = effort.trim().toLowerCase()
    if (word === "none") return e === "none" || thinkingDisabled(rec)
    return e === word
  }
  if (word === "none") return thinkingDisabled(rec)
  return false
}

// The overlays (settings + body) of the variant that case-folds to `word`,
// or undefined when the model/variant is unobserved.
export function variantOverlayOf(model: CatalogModel | undefined, word: string): { settings: unknown; body: unknown } | undefined {
  if (model === undefined) return undefined
  const w = word.trim().toLowerCase()
  const hit = model.variants.find((v) => v.toLowerCase() === w)
  if (hit === undefined) return undefined
  return { settings: model.variantSettings[hit], body: model.variantBodies[hit] }
}

// The full overlay semantics of ONE variant, over BOTH carrier fields
// (review round 3): the G4a-attempt-1 host fact is that settings keys the
// protocol does not recognize are RELOCATED into a row-level `body`, so the
// real overlay may live in either — and the two may DISAGREE.
//   encoded  — settings and body (whichever speak) agree on one reasoning
//              value: `value` is the effort word, `disable` marks a disable
//              encoding (value "none" or thinking/reasoning disabled).
//   conflict — settings and body name DIFFERENT words: never confirmable.
//   absent   — neither field carries a reasoning encoding.
export type OverlayReasoning =
  | { kind: "encoded"; value: string; disable: boolean }
  | { kind: "conflict"; settingsValue: string; bodyValue: string }
  | { kind: "absent" }

function reasoningValueOf(rec: unknown): string | null {
  if (rec === null || typeof rec !== "object") return null
  const r = rec as Record<string, unknown>
  const effort = r.reasoningEffort ?? r.reasoning_effort ?? r.effort
  if (typeof effort === "string" && effort.trim() !== "") return effort.trim().toLowerCase()
  // Known nested reasoning carriers (review round 4): the adaptive-era
  // anthropic shape nests the effort word under `output_config.effort`
  // (the host transports options.effort to wire output_config:{effort}) —
  // a body carrying ONLY that nesting must count as an ENCODED overlay,
  // not absent.
  const oc = r.output_config
  if (oc !== null && typeof oc === "object") {
    const nested = (oc as Record<string, unknown>).effort
    if (typeof nested === "string" && nested.trim() !== "") return nested.trim().toLowerCase()
  }
  const th = r.thinking
  if (th !== null && typeof th === "object") {
    const t = th as Record<string, unknown>
    if (t.enabled === false || t.type === "disabled") return "none"
  }
  const rs = r.reasoning
  if (rs !== null && typeof rs === "object") {
    const t = rs as Record<string, unknown>
    if (t.enabled === false || t.type === "disabled") return "none"
  }
  return null
}

export function overlayReasoningOf(settings: unknown, body: unknown): OverlayReasoning {
  const s = reasoningValueOf(settings)
  const b = reasoningValueOf(body)
  if (s === null && b === null) return { kind: "absent" }
  if (s !== null && b !== null) {
    if (s === b) return { kind: "encoded", value: s, disable: s === "none" }
    return { kind: "conflict", settingsValue: s, bodyValue: b }
  }
  const only = s ?? b!
  return { kind: "encoded", value: only, disable: only === "none" }
}

export type ModelLookup = (providerID: string, modelID: string) => CatalogModel | undefined

// Find one identity (exact ids, case-sensitive — a pinned identity is an
// exact provider/model string).
export const catalogLookup = (models: CatalogModel[]): ModelLookup => (providerID, modelID) =>
  models.find((m) => m.providerID === providerID && m.modelID === modelID)

export type LevelVerdict =
  | { supported: true; variant: string }
  | { supported: false; word: string; unverified: true; note: string }

// Level evidence for ONE target model: the word is supported only when the
// model's OBSERVED variants contain it (case-insensitive comparison; the
// catalog's original casing is the wire value). Anything else — unknown
// model, absent metadata, word outside the observed set — is disclosed as
// unverified, never silently remapped or rejected as forbidden.
export function levelSupportFor(model: CatalogModel | undefined, thoughtLevel: string): LevelVerdict {
  const word = thoughtLevel.trim()
  if (model === undefined) {
    return { supported: false, word, unverified: true, note: "this provider/model identity is absent from the observed catalog — availability unknown" }
  }
  const hit = model.variants.find((v) => v.toLowerCase() === word.toLowerCase())
  if (hit !== undefined) return { supported: true, variant: hit }
  if (model.variants.length === 0) {
    return { supported: false, word, unverified: true, note: "the catalog exposes no variant metadata for this model — the level is unverified" }
  }
  return { supported: false, word, unverified: true, note: `"${word}" is not among the observed variants [${model.variants.join(", ")}] — usable under existing Forge depth semantics, but unverified by the catalog` }
}

// Depth words that compile INTO the model string (`provider/model#low`);
// all other words ride the existing per-spawn chat.params injection.
export function isVariantDepthWord(word: string): boolean {
  return LEGACY_OFFLINE_VARIANTS.includes(word)
}

// ---------------------------------------------------------------------------
// fix-thought-level-native-variants (design D1/D3/D4): the hardcoded 3-word
// gate is RETIRED as a capability gate. What remains is the OFFLINE legacy
// fallback set only: when no host-observed catalog is available, these three
// words keep the pre-change compile-into-model-string compatibility
// (roster-compile D3); every other word — none/minimal/xhigh/max/custom —
// compiles bare and discloses, never fabricating an unverified `#variant`.
// Measured host facts baked in (attempt-2 probes, tasks 1.1-1.4):
//   - /api/agent + the context hook carry `model.variant` VERBATIM from the
//     `.md` model string; bare = the key is ABSENT (never "default"/"none").
//   - an unsupported #variant FAILS model resolution host-side
//     (VariantUnavailableError) — appending unverified words breaks agents.
//   - the host normalizes variant "default" to unset; "none" stays explicit.
// ---------------------------------------------------------------------------
export const LEGACY_OFFLINE_VARIANTS: readonly string[] = ["low", "medium", "high"]

// D4: split `provider/model#a` into base + embedded suffix (first `#` only —
// the host's Model.Ref parse rejects a second `#`, so `prov/m#a#b` can never
// be re-emitted: callers compile against `base` alone and warn on the
// ignored suffix). Mirrors the host's joinLegacyVariant direction.
export function splitModelVariant(raw: string): { base: string; embeddedVariant?: string } {
  const at = raw.indexOf("#")
  if (at < 0) return { base: raw }
  return { base: raw.slice(0, at), embeddedVariant: raw.slice(at + 1) }
}

// D1: the host-observed exact variant projection for ONE (model, word) pair.
//   observed            — the word matches an OBSERVED catalog variant
//                         (case-insensitive; the catalog's casing is the wire
//                         value). The variant's SEMANTICS are whatever its
//                         catalog settings say — a variant merely named
//                         "none" is projected as-is, never assumed to
//                         disable thinking by name (G4a/G4b gate that).
//   unsupported         — the identity is observed but the word is not among
//                         its variants: compile bare, disclose.
//   catalog-unavailable — no catalog snapshot, or the identity is absent
//                         from it: D3 offline degradation applies.
export type VariantProjection =
  | { kind: "observed"; variant: string }
  | { kind: "unsupported"; reason: string }
  | { kind: "catalog-unavailable"; reason: string }

export function projectVariant(model: CatalogModel | undefined, thoughtLevel: string): VariantProjection {
  const word = thoughtLevel.trim().toLowerCase()
  if (model === undefined) {
    return { kind: "catalog-unavailable", reason: "no observed catalog snapshot for this identity — availability unknown" }
  }
  const hit = model.variants.find((v) => v.toLowerCase() === word)
  if (hit !== undefined) return { kind: "observed", variant: hit }
  if (model.variants.length === 0) {
    return { kind: "unsupported", reason: `the catalog exposes no variant metadata for ${model.providerID}/${model.modelID} — "${word}" is unverified` }
  }
  return { kind: "unsupported", reason: `"${word}" is not among the observed variants [${model.variants.join(", ")}] of ${model.providerID}/${model.modelID}` }
}

// ---------------------------------------------------------------------------
// Per-setup host catalog states (fix-thought-level-native-variants, review
// round 3 P1-4). The v2 host runs v2Setup once PER DIRECTORY over ONE
// module; a module-global snapshot made setup A's catalog read as setup B's
// and let a failed/timed-out refresh inherit the last writer's rows. State
// is therefore an OBJECT owned by one setup instance (keyed by its observed
// location at the wiring layer), with:
//   - per-state snapshots: a failed refresh keeps ITS OWN previous snapshot
//     and never observes another location's rows;
//   - an epoch guard: a refresh that settles AFTER a newer refresh started
//     on the same state is discarded (late stale overwrite refused).
export type HostCatalogState = {
  // The setup's server-observed location (ctx.location.directory); "" when
  // the host exposed none — such a state can still serve ITS OWN closure
  // consumers, but nothing may bind another session to it.
  location: string
  lookup: ModelLookup | null
  refreshEpoch: number
}

export function createHostCatalogState(location = ""): HostCatalogState {
  return { location, lookup: null, refreshEpoch: 0 }
}

// Accepts the official ctx.model.list shapes ({data: [...]} wrapper or bare
// array); a drifted page, a throw, or a lost race keeps the PREVIOUS
// snapshot (a failed refresh never downgrades the cache to an authoritative
// empty catalog). Bounded: a hung model domain settles with whatever cache
// the state already holds.
export async function refreshHostCatalogState(
  state: HostCatalogState,
  list: (() => Promise<unknown>) | null,
  ms = 2_000,
): Promise<void> {
  if (typeof list !== "function") return
  const epoch = ++state.refreshEpoch
  const settle = (async () => {
    let rows: unknown[] | null = null
    try {
      const out = (await list()) as unknown
      rows = Array.isArray(out)
        ? out
        : out !== null && typeof out === "object" && Array.isArray((out as { data?: unknown }).data)
          ? (out as { data: unknown[] }).data
          : null
    } catch {
      return // keep the previous snapshot
    }
    if (rows === null) return
    if (epoch !== state.refreshEpoch) return // superseded by a newer refresh
    const { models } = normalizeCatalog(rows)
    state.lookup = catalogLookup(models)
  })()
  await Promise.race([settle.catch(() => {}), new Promise<void>((resolve) => setTimeout(resolve, ms))])
}
