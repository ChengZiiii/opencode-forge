// Reasoning-depth metalanguage translation (catalog-driven-depth-shapes).
//
// Canonical metalanguage: the seven-word DICTIONARY
//   none / minimal / low / medium / high / xhigh / max
// A translation dictionary, never a whitelist (the change's axiom): words the
// dictionary does not know pass through VERBATIM on word-shaped channels —
// the provider is the final judge, and a provider-side rejection surfaces as
// the request's own error (the plugin never breaks the session itself).
//
// Wire shape comes from the resolved DepthChannel (see the chat.params chain
// in plugin.ts): catalog reasoning_options first, provider-prefix fallback,
// and effort-word pass-through as the default for unknown endpoints. This
// module stays pure: data in, data out, findings as data — never a throw.
//
// Channel semantics (spec: forge-subagents "Pinned thoughtLevel injection"):
//   effort          word channel (openai chat/responses, catalog effort
//                   models): ladder match is case-insensitive and emits the
//                   LADDER's native casing; unmatched words pass through
//                   unverified.
//   adaptive-effort word channel for adaptive-era Anthropic models: the
//                   effort word rides the adaptive channel as-is.
//   budget          legacy Anthropic numeric channel: dictionary words map
//                   to the documented tier table (README publishes it
//                   verbatim); words without a tier are a dead end.
//   toggle          on/off channel: `none` maps to off; ANY other word is a
//                   dead end — the shape cannot express levels, and silently
//                   collapsing `xhigh` to "on" would decide for the user.
//
// The dead ends (budget without a tier, toggle with a level word) are the
// ONLY no-counterpart cases: inject nothing, record a bounded finding naming
// both vocabularies. No interpolation anywhere: a word passes as-is or is
// refused with a finding — it is never remapped to a different level.
//
// Pure data in, data out; no fs, no host imports.

import { overlayReasoningOf, type OverlayReasoning, type VariantProjection } from "./model-catalog.ts"

export const META_DEPTHS: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

// Published budget tier table (README documents it verbatim; it is this
// plugin's selection — there is no community-standard table, the only
// cross-project consensus number is the 1024 Anthropic API minimum).
export const BUDGET_TIERS: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 8192,
  medium: 16384,
  high: 24576,
  xhigh: 28672,
  max: 32768,
}

// The wire shape a model offers, resolved by the caller's fallback chain.
// `docs` names the OFFICIAL provider API contract family that G4b verified
// for this endpoint's disable form (openai: ReasoningEffort literal includes
// "none"; anthropic: ThinkingConfig disabled form). ABSENT on unknown relays
// and unverified families — a disable emitted there is PASS-THROUGH
// territory (provider judges), disclosed unverified, never docs-backed.
export type DepthChannel =
  | { kind: "effort"; ladder: string[] | null; docs?: "openai" } // null ladder = unknown endpoint: pass-through territory
  | { kind: "adaptive-effort"; docs?: "anthropic" }
  | { kind: "budget"; docs?: "anthropic" }
  | { kind: "toggle"; docs?: "anthropic" }

export type DepthTranslation =
  | {
      kind: "verbatim"
      channel: "effort" | "adaptive-effort"
      word: string
      confirmed: boolean
      disclose: string
      // fix-thought-level-native-variants D1b: "docs" marks a disable value
      // backed by the official provider API contract (Evidence Gate G4b) —
      // protocol-legal, with per-model acceptance still disclosed; absent =
      // provider-judged pass-through as before.
      evidence?: "docs"
    }
  | { kind: "tiered"; channel: "budget"; budgetTokens: number; disclose: string }
  | { kind: "off"; channel: "budget" | "toggle" | "adaptive-effort"; disclose: string; evidence?: "docs" }
  | {
      kind: "no-mapping"
      channel: DepthChannel["kind"]
      message: string
      shapeVocabulary: string[]
      dictionary: string[]
    }

// D1b scoped cleanup: the reasoning-channel keys the context hook may have
// to clear before stamping a DIFFERENT level or a disable. Attempt-2 G4a
// (host wire, 2026-12-02): deletions of absent keys are safe no-ops and
// unrelated keys (temperature/maxTokens/topP) must survive untouched. The
// nested `enabled` flag lives INSIDE the thinking/reasoning objects, so
// removing those objects covers it.
export const REASONING_CONFLICT_KEYS: readonly string[] = ["thinking", "reasoning", "reasoningEffort", "effort"]

// Delete ONLY the conflict keys listed above from `options`; every unrelated
// property is preserved verbatim. Returns the keys actually removed (for
// bounded disclosure).
export function cleanupConflictingReasoningKeys(options: Record<string, unknown>, keep?: ReadonlySet<string>): string[] {
  const removed: string[] = []
  for (const key of REASONING_CONFLICT_KEYS) {
    if (keep?.has(key)) continue
    if (key in options) {
      delete options[key]
      removed.push(key)
    }
  }
  return removed
}

function noMapping(depth: string, channel: DepthChannel["kind"], shapeVocabulary: string[]): DepthTranslation {
  return {
    kind: "no-mapping",
    channel,
    message: `depth "${depth}" has no channel on this shape (${channel} — the endpoint cannot express it). Shape vocabulary: ${shapeVocabulary.join(", ") || "(none)"}. Dictionary words: ${META_DEPTHS.join(", ")}. The plugin never interpolates; fix the pinned thoughtLevel or the model's wire shape.`,
    shapeVocabulary,
    dictionary: [...META_DEPTHS],
  }
}

// Case-insensitive ladder match emitting the LADDER's native casing: the user
// writes lowercase (config-boundary normalization), the catalog vouches for
// the wire casing ("xhigh" in, "XHigh" out when the ladder says so).
function ladderWord(ladder: string[] | null, depth: string): string | null {
  if (ladder === null) return null
  for (const w of ladder) if (w.toLowerCase() === depth) return w
  return null
}

export function translateDepth(depth: string, channel: DepthChannel): DepthTranslation {
  const d = depth.trim().toLowerCase()
  if (channel.kind === "effort" || channel.kind === "adaptive-effort") {
    // D1b (G4b): the explicit disable word is NOT a plain pass-through any
    // more. effort channel: "none" is a contract-legal reasoning_effort
    // value (OpenAI ReasoningEffort literal union includes "none") — emit it
    // as a docs-evidenced disable, never a fake minimal/0. adaptive-effort
    // channel: the Anthropic effort vocabulary has NO "none" member
    // (OutputConfigParam effort literal list) — the verified disable there
    // is thinking:{type:"disabled"} (ThinkingConfigDisabledParam), i.e. the
    // off translation, not a fabricated effort word.
    if (d === "none") {
      if (channel.kind === "effort") {
        const native = ladderWord(channel.ladder, d)
        // G4b discipline (review round 2): the "docs" evidence only attaches
        // when THIS endpoint's contract family is the doc-verified one. An
        // unknown relay (no ladder, no docs domain) gets the pass-through
        // word WITHOUT evidence — and resolvePinnedDepth attaches a finding
        // so the unverified payload is SEEN, never silent.
        const docsBacked = channel.docs === "openai"
        return {
          kind: "verbatim",
          channel: "effort",
          word: native ?? "none",
          confirmed: native !== null,
          ...(docsBacked ? { evidence: "docs" as const } : {}),
          disclose: native !== null
            ? `canonical none → native "${native}" (catalog-confirmed${docsBacked ? "; G4b: OpenAI contract permits reasoning_effort \"none\"" : ""})`
            : docsBacked
              ? `canonical none → reasoning_effort:"none" (G4b docs-verified: OpenAI contract ReasoningEffort literal includes "none"; per-model acceptance disclosed)`
              : `canonical none → reasoning_effort:"none" (UNVERIFIED on this endpoint — no official docs evidence for this provider family; the provider judges and may reject)`,
        }
      }
      // adaptive-effort: the Anthropic effort vocabulary has NO "none"
      // member — the verified disable there is thinking:{type:"disabled"}.
      // Without docs evidence the object is NEVER fabricated (review round
      // 3): refuse with a finding instead.
      if (channel.docs === "anthropic") {
        return {
          kind: "off",
          channel: "adaptive-effort",
          evidence: "docs",
          disclose: `canonical none → thinking:{type:"disabled"} (G4b docs-verified: Anthropic ThinkingConfig disabled form; the adaptive effort list has no "none" member, so the effort key is cleared, never sent as a word)`,
        }
      }
      return noMapping(d, "adaptive-effort", ["none (docs-unverified disable — adaptive effort shape, no official contract evidence gathered)"])
    }
    const native = channel.kind === "effort" ? ladderWord(channel.ladder, d) : null
    if (native !== null) {
      return {
        kind: "verbatim",
        channel: channel.kind,
        word: native,
        confirmed: true,
        disclose: `canonical ${d} → native "${native}" (catalog-confirmed)`,
      }
    }
    // Unmatched word on a word channel: pass through VERBATIM, disclosed as
    // unverified — the provider is the final judge (dictionary-not-whitelist).
    const why = channel.kind === "effort" && channel.ladder !== null ? `catalog ladder does not list "${d}"` : "no catalog ladder for this endpoint"
    return {
      kind: "verbatim",
      channel: channel.kind,
      word: d,
      confirmed: false,
      disclose: `verbatim (unverified — ${why}; the provider judges)`,
    }
  }
  if (channel.kind === "toggle") {
    if (d === "none") {
      // Review round 3 P1-5: without docs evidence there is NO counterparty
      // — fabricating a thinking:{type:"disabled"} object on an endpoint
      // whose provider contract was never verified violates the evidence
      // gate ("no fabricated payload"). The verbatim pass-through exception
      // covers WORD channels only, never object-emitting ones.
      if (channel.docs === "anthropic") return { kind: "off", channel: "toggle", evidence: "docs", disclose: "canonical none → native thinking:off (G4b docs-verified Anthropic disable form)" }
      return noMapping(d, "toggle", ["none (docs-unverified disable — thinking on/off shape, no official contract evidence gathered)"])
    }
    // Any level word on a toggle-only endpoint is a dead end: collapsing it
    // to "on" would silently approximate — the finding names both sides.
    return noMapping(d, "toggle", ["none (thinking on/off only)"])
  }
  // budget: legacy numeric channel. The disable is the Anthropic
  // thinking:{type:"disabled"} config (budget shapes are the
  // enabled+budget_tokens member of the same union) — emitted ONLY on the
  // doc-verified (anthropic-family) endpoint; a catalog budget shape on any
  // other provider refuses (no fabricated payload object).
  if (d === "none") {
    if (channel.docs === "anthropic") return { kind: "off", channel: "budget", evidence: "docs", disclose: "canonical none → native thinking:off (G4b docs-verified Anthropic disable form)" }
    return noMapping(d, "budget", ["none (docs-unverified disable — thinking budget shape, no official contract evidence gathered)"])
  }
  const budget = BUDGET_TIERS[d]
  if (budget !== undefined) {
    return { kind: "tiered", channel: "budget", budgetTokens: budget, disclose: `canonical ${d} → native thinking budget:${budget}` }
  }
  return noMapping(d, "budget", ["none", ...Object.keys(BUDGET_TIERS)])
}

// Stamp the translation onto the host LLM request options (the chat.params
// hook re-applies the SAME value on every request of the worker session).
// Option keys are channel-specific and EMPIRICALLY verified against the real
// host (verify/adaptive-key.md, sandbox wire capture 2026-10-09):
//   - effort channel: options.reasoningEffort — the host transports it for
//     OpenAI-compatible transports (established behavior, unchanged).
//   - adaptive-effort channel: options.effort — the patched host maps this
//     top-level key to the adaptive-era native wire shape
//     `output_config:{effort:<word>}`; `reasoningEffort` and the
//     namespaced `anthropic.output_config` form are BOTH silently dropped
//     by the anthropic transport (two-run differential capture, markers
//     low/medium/xhigh disambiguated; the host's own title-generation call
//     confirmed output_config.effort as the native adaptive vocabulary).
export function applyDepthTranslation(options: Record<string, unknown>, t: DepthTranslation): void {
  if (t.kind === "verbatim") {
    // D1b bidirectional transition safety: a stale disable/budget thinking
    // object (or a competing adaptive effort key) must not survive a level
    // stamp. Keep the key we are stamping; clean the sibling channels.
    if (t.channel === "adaptive-effort") {
      cleanupConflictingReasoningKeys(options, new Set(["effort"]))
      options.effort = t.word
    } else {
      cleanupConflictingReasoningKeys(options, new Set(["reasoningEffort"]))
      options.reasoningEffort = t.word
    }
  } else if (t.kind === "tiered") {
    cleanupConflictingReasoningKeys(options, new Set(["thinking"]))
    options.thinking = { type: "enabled", budget_tokens: t.budgetTokens }
  } else if (t.kind === "off") {
    cleanupConflictingReasoningKeys(options, new Set(["thinking"]))
    options.thinking = { type: "disabled" }
  }
  // no-mapping: intentionally write nothing.
}

// Resolve a materialized agent's pinned thoughtLevel (spec: forge-subagents —
// "Pinned thoughtLevel injection keyed by agent name"). Thin wrapper over
// translateDepth with forge-subagents semantics: the input word is normalized
// defensively (the config boundary already normalized it — double safety),
// and an untranslatable word NEVER fails a session — it injects nothing and
// yields a bounded finding message naming both vocabularies. fix-thought-
// level-native-variants (review round 2): an UNVERIFIED disable (the word
// "none" on an endpoint whose contract family G4b did not verify) yields the
// translation AND a bounded finding — the unverified payload is disclosed,
// never sent silently.
export function resolvePinnedDepth(
  thoughtLevel: string,
  channel: DepthChannel,
): { translation: DepthTranslation | null; findingMessage?: string } {
  const t = translateDepth(thoughtLevel, channel)
  if (t.kind === "no-mapping") return { translation: null, findingMessage: t.message }
  const word = thoughtLevel.trim().toLowerCase()
  if (word === "none" && !("evidence" in t)) {
    return { translation: t, findingMessage: `disable word "none" on this endpoint is UNVERIFIED (no official provider docs evidence for this contract family) — the ${t.channel} disable form is sent as pass-through and the provider may reject it` }
  }
  // Review round 3 (coordinator): docs evidence is a CONTRACT-family gate
  // only — that a model accepts `none` is a PER-MODEL fact the docs gate
  // does not certify (older o-series, shared-route relays). A docs-backed
  // effort-none emission therefore still discloses, once per agent.
  if (word === "none" && t.kind === "verbatim" && t.channel === "effort" && "evidence" in t) {
    return { translation: t, findingMessage: `reasoning_effort "none" is contract-legal on the official OpenAI effort shape (G4b docs); per-model acceptance for this target is UNVERIFIED — older/relayed models may reject it` }
  }
  return { translation: t }
}

// ---------------------------------------------------------------------------
// Per-turn freeze/decide core (fix-thought-level-native-variants, review
// round 3): the pure decision the plugin's context hook replays every
// request. The frozen entry stores the CONCRETE variant string (or null =
// cleared), the frozen word, and the overlay-authority verdict — so a
// later payload that re-resolves bare/#low is rewritten BACK to the frozen
// projection, and a pinned-model swap re-resolves with the session's
// FROZEN word (never the hot-edited recipe word).
// ---------------------------------------------------------------------------
export type DepthFreezeEntry = {
  modelKey: string
  thoughtLevel: string
  // The exact variant string stamped by the last resolution ("XHigh"), or
  // null when the decision was to carry NO variant.
  variant: string | null
  translation: DepthTranslation | null
  // True when the catalog overlay ENCODED the same disable semantics as
  // the word (settings/body confirmed) — the options channel then stays
  // authoritative-free (scoped cleanup only). Semantic-unverified states
  // (mismatch/conflict) NEVER set this (review round 4 P1: no authority
  // claim without a confirmed encoding).
  overlayAuthority: boolean
  // The options-channel MODE frozen by the resolution, replayed VERBATIM
  // every turn (review round 4 P1): cleanup-only must keep cleaning on
  // every turn — deriving the stamp from overlayAuthority/translation on
  // replay collapses a mismatch/conflict cleanup to "none" and a competing
  // request-level key re-supplied on turn 2 survives as a second authority.
  // Optional for legacy entries seeded before this field: the replay falls
  // back to the overlayAuthority/translation derivation for those.
  stampMode?: "translation" | "cleanup-only" | "none"
}

// Tagged variant decision (review round 4, item 7): a plain-string
// sentinel would collide with a legitimate custom variant NAMED like the
// sentinel ("untouched" is a legal host variant id) — the decision is a
// tagged union instead.
export type DepthVariantDecision =
  | { tag: "set"; value: string } // stamp this EXACT string
  | { tag: "clear" } // delete the payload variant key
  | { tag: "keep" } // leave the payload variant key untouched (legacy replay)

export type DepthTurn = {
  // The entry to store (null = delete any existing one).
  entry: DepthFreezeEntry | null
  // The variant decision (tagged — never a bare string).
  variant: DepthVariantDecision
  // The effective pinned word this turn.
  word: string
  // What the options channel does: stamp the translation / scoped cleanup
  // (competing request-level reasoning keys removed, catalog overlay stays
  // the single channel) / nothing.
  stamp: "translation" | "cleanup-only" | "none"
  finding?: string
}

export type DepthTurnInput = {
  frozen: DepthFreezeEntry | undefined
  // The PINNED identity key ("provider/model"), "" when the def has no
  // model pin. Deterministic per recipe — never derived from the payload.
  pinnedKey: string
  // The CURRENT recipe word (sentinel-normalized). Used only for FRESH
  // resolutions; frozen sessions replay their own word.
  recipeDepth: string
  // The payload's pre-rewrite m.variant (undefined = absent).
  incomingVariant: string | undefined
  // The payload's PRE-REWRITE model identity key ("provider/model", ""
  // unknown/malformed). The incoming variant belongs to THIS model —
  // preserving its casing for a DIFFERENT pinned identity would carry
  // another model's suffix onto the new pin (review round 4, item 3:
  // A#xhigh -> B must not transfer the old suffix).
  incomingIdentity: string
  // The pin's embedded `#suffix` (undefined = none) — legacy authoring form
  // that rides verbatim when no depth word exists.
  embeddedVariant: string | undefined
  // Lazy resolvers — the effective word is decided INSIDE (frozen word on
  // a swap, recipe word on a fresh resolution).
  projectionFor: (word: string) => VariantProjection
  overlayFor: (word: string) => OverlayReasoning
  translationFor: (word: string) => { translation: DepthTranslation | null; findingMessage?: string }
}

export function depthTurnDecision(input: DepthTurnInput): DepthTurn {
  const frozen = input.frozen
  // Legacy entries (seeded before this change / by older tests) carry no
  // modelKey — replay them untouched with their translation, exactly the
  // pre-change behavior.
  if (frozen !== undefined && frozen.modelKey === undefined) {
    return {
      entry: frozen,
      variant: { tag: "keep" },
      word: typeof frozen.thoughtLevel === "string" ? frozen.thoughtLevel : "",
      stamp: frozen.translation ? "translation" : "none",
    }
  }
  const samePin =
    frozen !== undefined && input.pinnedKey !== "" && frozen.modelKey === input.pinnedKey
  // Same pin: REPLAY (freeze discipline — mid-session recipe edits on the
  // same model never drift the session).
  if (samePin && frozen !== undefined) {
    const word = frozen.thoughtLevel
    return {
      entry: frozen,
      variant: frozen.variant === null ? { tag: "clear" } : { tag: "set", value: frozen.variant },
      word,
      stamp: frozen.stampMode ?? (frozen.overlayAuthority ? "cleanup-only" : frozen.translation ? "translation" : "none"),
    }
  }
  // Pinned-model SWAP (frozen for A, pin now B): re-resolve ATOMICALLY with
  // the session's FROZEN word against the new identity (design D5: "using
  // the session's frozen thoughtLevel") — the hot-edited recipe word must
  // not hijack a running session.
  if (frozen !== undefined && input.pinnedKey !== "" && frozen.modelKey !== input.pinnedKey) {
    return freshResolve(input, frozen.thoughtLevel)
  }
  // Frozen exists but the pin disappeared entirely (pinnedKey ""): drop the
  // frozen entry atomically; no variant decision rides (the fresh no-pin
  // path below handles the suffix form).
  if (frozen !== undefined && input.pinnedKey === "") {
    const suffix = input.embeddedVariant !== undefined && input.embeddedVariant !== "" ? input.embeddedVariant : null
    return { entry: null, variant: suffix === null ? { tag: "clear" } : { tag: "set", value: suffix }, word: "", stamp: "none" }
  }
  // FRESH resolution: the current recipe word decides.
  return freshResolve(input, input.recipeDepth)
}

function freshResolve(input: DepthTurnInput, word: string): DepthTurn {
  if (word === "") {
    // No effective pin: the suffix form (legacy `model: "prov/m#low"`
    // authoring) rides verbatim; otherwise carry NO variant.
    const suffix = input.embeddedVariant !== undefined && input.embeddedVariant !== "" ? input.embeddedVariant : null
    return { entry: null, variant: suffix === null ? { tag: "clear" } : { tag: "set", value: suffix }, word: "", stamp: "none" }
  }
  const projection = input.projectionFor(word)
  const incoming = typeof input.incomingVariant === "string" ? input.incomingVariant.trim() : ""
  const { translation, findingMessage } = input.translationFor(word)
  const base: DepthFreezeEntry = { modelKey: input.pinnedKey, thoughtLevel: word, variant: null, translation, overlayAuthority: false, stampMode: translation ? "translation" : "none" }
  const withFinding = (turn: DepthTurn): DepthTurn => (findingMessage && !turn.finding ? { ...turn, finding: findingMessage } : turn)
  if (projection.kind === "observed") {
    const overlay = input.overlayFor(word)
    if (overlay.kind === "encoded") {
      const wordDisable = word === "none"
      if (overlay.disable === wordDisable) {
        // The catalog overlay ENCODES THE SAME SEMANTICS as the word — it
        // is the single authority (the wire value is whatever the
        // settings/body say, even for a custom word whose name differs).
        // Options: scoped cleanup only — never a stamp that would
        // override it via the G1 request-wins precedence. The word's OWN
        // disclosure still rides: a real none-encoded overlay keeps the
        // per-model acceptance finding (review round 4, item 4 — docs
        // evidence is contract-level, never per-model proof).
        base.variant = projection.variant
        base.translation = null
        base.overlayAuthority = true
        base.stampMode = "cleanup-only"
        return withFinding({ entry: base, variant: { tag: "set", value: projection.variant }, word, stamp: "cleanup-only" })
      }
      // SEMANTIC mismatch (review round 4, item 4): a variant matched by
      // the word carries an overlay encoding the OPPOSITE semantics (e.g.
      // word "none" over an overlay encoding "high" — a variant merely
      // NAMED none may encode anything; the name is never evidence). The
      // plugin cannot claim disable and must not stamp the word through
      // G1; it only clears competing request-level reasoning keys so the
      // catalog overlay stays the SINGLE channel on the wire.
      base.variant = projection.variant
      base.translation = null
      // cleanup-only WITHOUT authority: the mode (which replays per turn)
      // is frozen, the authority bit stays false.
      base.stampMode = "cleanup-only"
      return {
        entry: base,
        variant: { tag: "set", value: projection.variant },
        word,
        stamp: "cleanup-only",
        finding: `catalog variant "${projection.variant}" matches pinned word "${word}" but its overlay encodes "${overlay.value}" — the recipe's word and the catalog overlay DISAGREE on semantics; the plugin stamps nothing and claims no disable: competing request-level reasoning keys are cleared so the catalog overlay stays the single channel`,
      }
    }
    if (overlay.kind === "conflict") {
      // settings and body disagree. The host DOES merge both carriers
      // (v2.4.2 src-model-resolver.ts183-190: mergeOverlay over the
      // variant's settings AND body; ai-schema-options.ts71-72: the body
      // overlay deep-merges OVER the package-built body) — but which of
      // the two conflicting values reaches THIS provider's wire is not
      // measurable from the catalog row alone. The plugin guesses NOTHING
      // and stamps NOTHING (no disable claim, no word stamp through G1);
      // it only clears competing request-level reasoning keys so the
      // merged catalog overlay stays the SINGLE channel (review round 4,
      // item 5 — a leftover options key would otherwise override the
      // catalog through the request-wins precedence as a second
      // authority).
      base.variant = projection.variant
      base.translation = null
      base.stampMode = "cleanup-only"
      return {
        entry: base,
        variant: { tag: "set", value: projection.variant },
        word,
        stamp: "cleanup-only",
        finding: `catalog variant "${projection.variant}" carries reasoning overlays on BOTH carriers (settings encodes "${overlay.settingsValue}" vs body encodes "${overlay.bodyValue}") — the host merges both layers (v2.4.2 model-resolver mergeOverlay) and the plugin cannot confirm which reaches the wire without measuring: it stamps nothing and claims no disable; competing request-level reasoning keys are cleared so the merged catalog overlay stays the single channel`,
      }
    }
    // Overlay absent: identical-value non-contradiction — stamp the
    // translation too (an unobservable overlay must not silently win).
    base.variant = projection.variant
    return withFinding({ entry: base, variant: { tag: "set", value: projection.variant }, word, stamp: translation ? "translation" : "none" })
  }
  const projectionFinding = `${projection.kind}: ${projection.reason}`
  const degradedFinding = findingMessage ? `${projectionFinding}; ${findingMessage}` : projectionFinding
  const degraded = (turn: DepthTurn): DepthTurn => ({ ...turn, finding: degradedFinding })
  // Catalog-UNAVAILABLE (review round 4, item 3: the ONLY preserve class):
  // an observed host-resolved variant that case-folds to the pinned word
  // AND belongs to the SAME pinned identity is preserved with its own
  // casing — an online-compiled .md under an offline runtime; the host
  // variant match is case-sensitive, clearing would break it, and
  // "identity missing from a non-null snapshot" is the same offline
  // class. An UNSUPPORTED projection (the catalog KNOWS this model and
  // the word is not among its variants) always CLEARS — a matching
  // incoming variant there is a mismatched host-resolved state, and the
  // preserve rule must never override the catalog's negative evidence.
  // The identity guard keeps a variant of ANOTHER model from riding onto
  // this pin (A#xhigh -> B never transfers the old suffix).
  if (
    projection.kind === "catalog-unavailable" &&
    input.pinnedKey !== "" &&
    input.incomingIdentity === input.pinnedKey &&
    incoming !== "" &&
    incoming.toLowerCase() === word.toLowerCase()
  ) {
    base.variant = input.incomingVariant!.trim()
    return degraded({ entry: base, variant: { tag: "set", value: base.variant }, word, stamp: translation ? "translation" : "none" })
  }
  // Anything else carries NO variant — never a fabricated `#word` (an
  // unverified variant FAILS host-side model resolution).
  base.variant = null
  return degraded({ entry: base, variant: { tag: "clear" }, word, stamp: translation ? "translation" : "none" })
}
