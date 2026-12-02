## Context

See `proposal.md` for motivation. Key codebase and host facts shaping this design:

- **Current Forge bottlenecks**:
  - `src/roster-compile.ts:75`: `VARIANT_DEPTH_WORDS = ["low", "medium", "high"]`; `modelStringFor` (`:107-113`) appends `#${def.thoughtLevel}` only for those three words.
  - `plugin.ts:4592-4653`: `v2ContextInjection` keeps `m.variant` untouched whenever `identityEquals` (even if `forge.json` hot-edited `thoughtLevel` before re-sync), derives `m.variant` on model swap only if `VARIANT_DEPTH_WORDS.includes(recipeDepth)` (otherwise deletes `m.variant`), and separately freezes/injects `options` via `sessionDepths`.
  - `src/model-catalog.ts:115-117`: exports `isVariantDepthWord` backed by `VARIANT_DEPTH_WORDS`, while `levelSupportFor` (`:100-111`) already checks `model.variants` case-insensitively and preserves catalog casing.
  - `src/config-rpc-sync.ts:520-544`: `modelObserved` compares `provider/model` + `variant`; treats empty string as `undefined` (`rowVariant`) but does not explicitly guard against a host `"default"` unset sentinel vs explicit `"none"`.
- **Verified host v2.4.2 & Paseo facts**:
  - Upstream `runner/model.ts`: validates model identity only (does not validate `variant`); request primary delegates to the `context` hook.
  - Upstream `session/model-request.ts`: pipeline is initial `options` → `context` hook → `GENERATION_KEYS` split (`generation` vs `providerOptions`) → `ai.request` → `model-request` hook (endpoint/headers only). Final variant overlay merge happens in the AI layer; its exact precedence against `context`-hook `options` has **not** been live-probed yet and is gated below (Gate G1).
  - Subagent dispatch with explicit `model` validates catalog variants; legacy markdown `joinLegacyVariant` emits `model#variant` verbatim — arbitrarily appending unverified `#variant` words can break agent loading or dispatch.
  - Paseo `subagent-presentation.ts` reads host `model.variant` and maps `xhigh` → `Extra High`; displaying `Default` can happen solely because Forge omitted `model.variant`, without proving reasoning injection failed.

## Goals / Non-Goals

**Goals:**
- Project `model#variant` and runtime `model.variant` from host-observed exact model variants across `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` and custom words.
- Keep `src/roster-compile.ts` pure (no network/config IO) by injecting an optional read-only catalog lookup snapshot from server callers.
- Prevent double-channel contradictions, stale same-model variants, frozen-session vs hot-edit drift, embedded `model#a#b` collisions, and `"none"` vs unset/`default` aliasing.
- Preserve all existing provider shapes (`effort`, legacy `budget`, `toggle`, Anthropic adaptive/legacy matrix) without regression.

- **Non-Goals**:
- No modifications to grep/glob/search tools (`src/search-core.ts` untouched).
- No modifications to Paseo; when a model has no native variant for a configured depth, Forge cannot guarantee Paseo's subtitle displays that depth word.
- No edits to real user configuration files or running host services; no version bump or npm release.
- No speculative assumptions about unprobed AI-layer merge precedence or per-provider `none` disable wire shapes (handled via explicit Probe Gates before coding).

## Decisions

### D1. Host-observed exact variant resolver & explicit `none` disable semantics
Introduce a pure helper (shared between `src/model-catalog.ts`, `src/roster-compile.ts`, and `plugin.ts`), e.g.:

```ts
export type VariantProjection =
  | { kind: "observed"; variant: string }         // exact catalog variant ID casing
  | { kind: "unsupported"; reason: string }       // model observed in catalog, word absent
  | { kind: "catalog-unavailable"; fallbackVariant?: string; reason: string }
```

- Match `thoughtLevel` (already trimmed/lowercased at config boundary) case-insensitively against `CatalogModel.variants`; on hit return `{ kind: "observed", variant: exactCatalogId }`.
- `none` means explicit **disable-thinking** intent — NEVER unset, `default`, `minimal`, or a low non-zero token budget. Furthermore, a catalog variant merely named `"none"` MUST NOT be assumed by name alone to disable thinking: Probe G4a (catalog `variants[].settings` and host serialization) plus Evidence Gate G4b (official provider API docs and/or authorized live API evidence) must confirm disable semantics before treating `"none"` as verified disable-thinking support; otherwise it stays disclosed as `unverified`. `max` is never mapped to `high`.
- Retire `VARIANT_DEPTH_WORDS` as a capability gate; retain a private/internal legacy fallback set `LEGACY_OFFLINE_VARIANTS = ["low", "medium", "high"]` strictly for D3 offline degradation.
- *Alternative rejected*: Hardcoding all 7 words into `VARIANT_DEPTH_WORDS` — rejected because host subagent dispatch validates catalog variants and legacy markdown emits `model#variant` verbatim, so blindly emitting `#xhigh`/`#none`/`#max` on models lacking those variants can break agent loading/dispatch.

### D1b. Provider-shape translation for `none` (disable thinking) & conflicting-field cleanup — Gated by Probe G4a + Evidence Gate G4b
- Retain `none` as a first-class disable-thinking intent across all four provider shapes (`effort`, `adaptive`, `budget`, `toggle`).
- **Evidence boundary (strict separation — Gate G4a vs G4b)**:
  - **Local isolated v2.4.2 capture (G4a)** proves ONLY **host-side** serialization, catalog `variants[].settings` inspection, pre-existing host `options` keys, and scoped conflict-key cleanup. A local mock/capture endpoint **NEVER** proves that a real upstream provider API accepts a disable payload.
  - **Provider API disable legality (G4b)** MUST be established strictly by **official provider API documentation** for that provider/model family and/or **authorized live real-provider API evidence**. Any provider/model lacking both MUST be treated and disclosed as **`unverified`** (never claiming confirmed disablement).
- Per-shape outcomes (never blindly applying `reasoningEffort: "none"` to every effort model, and never blindly applying `budget: 0` to every budget model):
  - **Verified supported disable (per G4b)**: emit the exact official-doc / live-API verified disable representation (plus `#none` only if observed AND semantically verified by G4a/G4b).
  - **Known unsupported disable (per G4b)**: inject no fabricated disable payload, never downgrade to `minimal` or a low non-zero budget, and emit a bounded `unsupported` finding (explicitly NOT claiming thinking was disabled).
  - **No official-doc or live-API evidence (unknown/unverified)**: disclose `unverified` (never claiming confirmed disablement).
- **Scoped cleanup of conflicting reasoning fields**: in `applyDepthTranslation` (and `v2ContextInjection` when `none` or a level transition applies), remove ONLY the known conflicting reasoning keys belonging to the active/host channel (e.g. `thinking`, `reasoning`, `reasoningEffort`, `effort`, `thinkingBudget`, `budgetTokens`, `enabled` inside reasoning/thinking sub-objects — exact host keys locked by Probe G1/G4a) while preserving every unrelated `options` property (`temperature`, `maxTokens`, `topP`, unrelated `providerOptions`, etc.).
- **Bidirectional transition safety (`high`/`max` ↔ `none`)**:
  - New sessions after switching `high`/`max` → `none` start with a fresh `sessionDepths` entry, clear any stale `#high`/`#max` variant when `#none` is unsupported (or replace with verified `#none`), and clean any host-default/stale `enabled`/`thinking`/`effort` fields on `options`.
  - New sessions after switching `none` → `high`/`max` start with a fresh `sessionDepths` entry, replace/clear any stale `#none` variant, and clean any stale disable-thinking fields (`enabled: false`, `thinking.type: "disabled"`, etc.) before stamping the new level.
  - Already-running sessions keep their frozen first-turn `{ modelKey, thoughtLevel, translation, variantDecision }` untouched across same-model edits — zero cross-session bleed and zero mid-session drift (while a mid-session model identity swap re-resolves atomically per D5).

### D2. Pure compiler snapshot injection (zero new IO in `roster-compile.ts`)
- Thread an optional read-only `modelLookup?: ModelLookup` (and optional findings sink or structured result) through `modelStringFor`, `compileRosterEntry`, `compileOverrideEntry`, `compileResolvedRosterEntry`, `planRosterSync`, `planOverrideSync`, and `staleCheckForPool`.
- `src/roster-compile.ts` performs **zero** HTTP calls, zero SDK calls, and zero reads of user config files (`opencode.json` / `~/.config/opencode`).
- Server callers (`plugin.ts`, `src/config-rpc-sync.ts`) obtain a read-only normalized catalog snapshot via the existing host client `/api/model` adapter (`normalizeCatalog` + `catalogLookup` in `src/model-catalog.ts`), cached in memory and refreshed opportunistically on sync/RPC calls (gated on Probe G3).
- *Alternative rejected*: Reading host config or models.dev cache directly inside `roster-compile.ts` — rejected because models.dev does not authoritatively define host-configured custom/provider variants and expanding compiler IO violates the pure compiler contract and testability.

### D3. Offline / missing-catalog degradation and staleness safety
When `modelLookup` is omitted, the catalog snapshot has not loaded, or the target `provider/model` is absent from the snapshot (`kind: "catalog-unavailable"`):
- **Fresh compilation (`modelStringFor`)**: Emit `#${thoughtLevel}` only for `LEGACY_OFFLINE_VARIANTS` (`low`/`medium`/`high`) to preserve pre-change offline compatibility; emit bare `provider/model` for `none`/`minimal`/`xhigh`/`max`/custom words (never fabricating newly unverified `#variant` suffixes) and record one bounded disclosure naming catalog unavailability.
- **Staleness adjudication (`staleCheckForPool`)**: When `kind === "catalog-unavailable"`, if the existing generated `.md` already carries `#<existingVariant>` whose lowercased value equals the recipe's normalized `thoughtLevel`, compare against that preserved `#<existingVariant>` instead of stripping it to bare `provider/model`. That prevents an offline staleness check from falsely rejecting a valid `#xhigh`/`#none`/`#max` artifact that was compiled while online.
- *Alternative rejected*: Stripping all `#variant` offline — rejected because it would break existing committed `low`/`medium`/`high` workspaces and cause false staleness offline.

### D4. Embedded `#variant` normalization and conflict handling
- Extract a shared helper `splitModelVariant(raw: string): { base: string; embeddedVariant?: string }` used across `modelStringFor`, `parseIdentity` / `v2ContextInjection`, and `modelObserved`.
- Always compile and rewrite against `base` (`provider/model`) so chained `provider/model#a#b` can never occur.
- If a recipe entry specifies `model: "prov/m#foo"` alongside `thoughtLevel: "xhigh"`: `thoughtLevel` remains authoritative for the atomic pair; emit a bounded warning disclosing the ignored embedded suffix and project `#variant` purely from `(base, thoughtLevel, catalog)`.

### D5. Unified per-session freeze & same-model vs swapped-model consistency (`plugin.ts`)
- Expand `sessionDepths` value from `{ translation }` to `{ modelKey, thoughtLevel, translation, variantDecision }`, frozen atomically on the session's first `v2ContextInjection` turn:
  - `kind: "observed"` → `{ mode: "set", variant }`
  - `kind: "unsupported"` → `{ mode: "clear" }` (deletes stale `m.variant`, even when `identityEquals`!)
  - `kind: "catalog-unavailable"` →
    - if `identityEquals` and incoming `m.variant` case-insensitively matches `recipeDepth` → `{ mode: "set", variant: m.variant }`;
    - if `identityEquals` and incoming `m.variant` does **NOT** match `recipeDepth` (e.g. hot-edited depth before re-sync while offline) → `{ mode: "clear" }` (explicitly clear mismatched stale variant; never retain it or fabricate an unverified replacement);
    - on a model switch offline (`!identityEquals`) → if `LEGACY_OFFLINE_VARIANTS.includes(recipeDepth)`, `{ mode: "set", variant: recipeDepth }`; else `{ mode: "clear" }`.
- On every subsequent turn of that session, after applying the hot-applied `providerID`/`id`/`modelID` identity pin:
  - **Same model identity (`modelKey` unchanged)**: keep the frozen `{ translation, variantDecision }` tuple intact (mid-session `thoughtLevel` edits on the same model never cause drift between `m.variant` and `options`, while new sessions resolve fresh — fixing the same-model stale-variant bug at `plugin.ts:4614-4615`).
  - **Hot-applied model identity swap (`modelKey` changed mid-session)**: consistent with the hot-apply model-pin contract, atomically re-resolve **both** `variantDecision` AND `translation` against the new `(providerID, modelID)` (using the session's frozen `thoughtLevel` and cleaning any prior-model reasoning keys) and store the new atomic resolution for the new `modelKey` — never sending the old model's frozen budget/effort translation or variant to a different model.

#### Real-host correction: resolve before context (2026-12-02)
The earlier assumption that mutating the context model reference re-resolves the provider transport is false on the measured v2.4.2 pipeline. `session/model-request.ts` builds from the pre-context resolved `input.model.model`; the CE1 real run showed context xhigh but wire low. The isolated `probe-native-resolve.mjs` subsequently proved, on one real child across two turns, that `experimental.model.resolve` changes low to xhigh in context, assistant records, and wire without redundant options stamping. Resolve primary requests through that native hook, staging a candidate from the existing pure depth decision; commit the frozen tuple only after successful host resolution reaches context. The candidate includes a value snapshot of the actual output provider/id/exact variant. Context verifies this against its actual resolved model before consuming it, so a later resolver's model change cannot receive the wrong model's options. A mismatched model skips depth mutation for that request without re-reading the recipe or changing the existing freeze; system injection continues. Recipe edits between resolve and context affect the next request only. Failed candidates are replaced on the next primary attempt and released on session deletion or registration disposal. Context retains options cleanup/translation and system injection. Title/generate/compaction must not pre-freeze primary depth. Replace `event.model` with a fresh reference rather than mutating the original: the host retains the original ref as its equality baseline before deciding to re-resolve. The host only reroutes within the selected provider. Even without a pin, resolve stages the current decision and original identity snapshot, so adding a pin between resolve and context cannot rewrite an already selected transport. A cross-provider selection stages an explicit skip: matching context consumes it without rewriting model/options, committing a freeze, or falling back to a newly read recipe. A wrong agent does not consume another agent's candidate. Cross-provider transport is not certified by this probe. This is a correction to implementation placement, not a change to the approved freeze/variant semantics.

### D6. Dual-channel (`model.variant` + `options`) coordination — Gated by Probe G1
Because v2.4.2's AI-layer variant overlay merge precedence against `context`-hook `options` is not yet live-probed, `v2ContextInjection` coordination is explicitly parameterized by Probe G1's measured outcome into one of two objectively testable invariants:
- **Single-authority branch**: When `variantDecision.mode === "set"` from an `observed` catalog match (and for `"none"`, confirmed semantically via G4a + G4b), suppress redundant `options`-channel reasoning injection whenever the host AI-layer variant overlay deterministically emits the target reasoning payload on its own, **except** where Probe G1/G4a shows a provider shape (such as Anthropic adaptive/legacy budget, toggle, or `"none"` conflict-key cleanup) requires explicit `options` mutation/cleanup alongside `variant`.
- **Identical-value non-contradiction branch**: Where the host AI-layer variant overlay does not populate the required provider wire key or requires paired `options`, emit only `options`-channel reasoning parameters semantically identical to `variantDecision` (never emitting a conflicting, stale, or downgraded level) and document exact wire behavior.
- When `variantDecision.mode === "clear"` (no native variant projected), the existing `resolveDepthChannel` + `resolvePinnedDepth` + `applyDepthTranslation` chain remains regression-free for non-`none` shapes (`effort`, legacy `budget`, `toggle`, and the Anthropic verified transport matrix), **except** that `none` uses D1b's explicit disable-thinking translation and scoped conflict-key cleanup rather than legacy pass-through/omission.

### D7. Sync `modelObserved` unset/`default` sentinel (`src/config-rpc-sync.ts`) — Gated by Probe G2
- Normalize host row variant in `modelObserved`:
  - Treat `undefined`, `null`, `""`, and the Probe-G2-confirmed unset sentinel (if host emits `"default"` for unset) as `undefined` (unset).
  - NEVER normalize `"none"` to `undefined`.
  - Compare `expectedVariant` vs normalized `rowVariant` case-sensitively (or matching compiled catalog casing) so `#none` matches ONLY explicit `"none"`, and bare `provider/model` fails confirmation if the host still holds `"none"` or any other explicit variant.

### D8. Minimal TUI & `model-catalog.ts` consistency
- Remove `isVariantDepthWord`'s 3-word coupling from UI/catalog logic; `levelSupportFor` already uses exact case-insensitive lookup against `model.variants`.
- Ensure TUI level selectors/badges and `levelVerdictAfterModelChange` treat all 7 canonical depth words (`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`) + custom words uniformly:
  - Observed in `model.variants` → labelled observed (native variant projected).
  - Not observed / catalog unavailable → labelled unverified (options-only; host/client UIs reading `model.variant` may show Default), raw value preserved, never remapped.

## Unresolved Technical Probe & Evidence Gates (Must Run Before Implementation)

Implementation (`apply`) MUST resolve these gates before editing production code, and record measured facts/citations in `tasks.md`:

| Gate | Question to Verify | Concrete Verification Method | Branch Impact |
| --- | --- | --- | --- |
| **G1** | Precedence & interaction between `model.variant` overlay in AI layer and `options` mutated in `context` hook across effort, Anthropic adaptive/legacy, and toggle shapes | Isolated v2.4.2 host with local HTTP capture endpoint (proves host-side merge only); send requests with (1) `model.variant="xhigh"` + `options.reasoningEffort="low"`, (2) `model.variant="xhigh"` + no `options`, (3) `model.variant="none"` + no `options` vs `options` | Locks D6 (`single-authority` vs `identical-value non-contradiction` branch) |
| **G2** | Exact wire representation of `Agent.Info.model.variant` on `/api/agent` when `.md` has (a) bare `prov/m`, (b) `prov/m#none`, (c) `prov/m#xhigh`, (d) unsupported `prov/m#bogus` (load/dispatch behavior) | Isolated v2.4.2 host loading fixture `.md` files and inspecting `/api/agent` + attempting `subagent` dispatch | Locks D7 sentinel list (`""`/`undefined`/`"default"`) and validates strict catalog gating |
| **G3** | Availability, latency, and shape of server-side `/api/model` catalog snapshot during plugin setup, `forge_sync`, staleness check, and `v2ContextInjection` | Isolated v2.4.2 host exercising plugin boot → `forge_sync` → child dispatch → catalog reload | Locks D2 snapshot caching/refresh trigger without blocking hot-path hooks |
| **G4a** | Host-side v2.4.2 wire serialization, catalog `variants[].settings` for `"none"`, pre-existing host `options` reasoning keys (`enabled`/`thinking`/`effort`/`reasoningEffort`) prior to `context` hook, and cleanup isolation | Isolated v2.4.2 host + local request-capture endpoint inspecting catalog `variants[].settings` and capturing `options` before/after `context` hook + outgoing host HTTP payloads across `none`, `high`→`none`, `none`→`high`/`max` (**proves host mechanics only, NOT upstream provider API legality**) | Locks exact host `options` cleanup key list and confirms catalog `"none"` `settings` contents |
| **G4b** | Upstream **provider API legality** for disabling thinking (`none`) across `effort`, Anthropic `adaptive`, legacy `budget`, and `toggle` shapes (which shapes permit disable, exact permitted wire syntax, which models reject disable) | **Official provider API documentation** citations for each target provider/model family and/or **authorized live real-provider API calls** (local capture/mock is strictly forbidden as proof). Any provider/shape lacking official docs and authorized live API evidence MUST remain classified **`unverified`** | Locks D1/D1b per-shape verified disable forms, `unsupported` classifications, and `unverified` fallbacks |

## Risks / Trade-offs

- **[Risk] Unmodified Paseo UI still shows `Default` for options-only depths** → Mitigation: Explicitly disclose in TUI copy, findings, and spec boundary; never fabricate unsupported `#variant` values just to manipulate external UI labels.
- **[Risk] Catalog snapshot unavailable at early boot or offline sync** → Mitigation: D3 deterministic offline degradation preserves legacy `low`/`medium`/`high` compatibility and avoids false staleness on previously compiled `#xhigh`/`#none`/`#max` files, with explicit disclosure.
- **[Risk] Stale catalog cache after provider/model changes on a long-running host** → Mitigation: Refresh snapshot explicitly during `forge_sync` and TUI RPC sync/open; keep bounded TTL/opportunistic refresh in server runtime.
- **[Risk] Regressing Anthropic adaptive/legacy budget or toggle shapes via dual-channel interaction** → Mitigation: Gate G1 explicitly tests those shapes before coding D6, and existing shape unit + isolated E2E matrices must pass.

## Implemented Conventions (Post-Probe + Review-Round-2 Refinements)

### D6 outcome (G1-locked, refined by review round 2)
- G1 MEASURED (attempt 2, tasks 1.1): the request-level `options` key overrides the variant overlay key-by-key (`resolveRequestOptions`, "the request wins"). **The `options` channel stays the authoritative depth transport in the implementation**:
  - **Settings-confirmed overlay** (`overlayConfirmsWord` on the catalog's observed `variantSettings` — recognized encodings only; the variant NAME is never semantic evidence, and a HIGH overlay can never confirm a `none` word): suppress the stamp to a scoped cleanup only — the overlay is the single authority.
  - **Unconfirmed overlay** (name match without settings evidence, or no catalog): stamp the translation TOO — identical-value non-contradiction. Rationale: a leftover request-level `reasoningEffort:"low"` would otherwise override an xhigh/none overlay through the very G1 precedence the variant relies on.
- **D1b docs gating**: `DepthChannel.docs` carries the G4b-verified contract family ("openai" / "anthropic"); `evidence:"docs"` attaches ONLY there. Unknown relays and catalog-only shapes emit the disable form as UNVERIFIED pass-through WITH a `resolvePinnedDepth` finding — never a silent docs claim.
- **D5 freeze mechanics**: the freeze/swap key is the PINNED identity (deterministic per recipe), not the payload's per-request identity. Frozen sessions replay `m.variant` untouched; fresh resolutions re-derive (project exact casing / clear mismatched); a pinned-model swap re-resolves atomically (one set/delete).

### D3 staleness swap (review round 2)
The offline staleness tolerance is a model-LINE substitution (`offlineModelLineSwap`) gated on `expectedCompiledOffline`, followed by a COMPLETE byte compare — never a family-wide early return (which skipped the remaining agents' prompt/permission checks). The artifact variant must case-fold to the recipe word or the expected compile's variant.

### v2 plugin reference (borrowable / not-copy ledger)
- **Official v2.4.2 source snapshots** (`archive/2026-12-02-v242-src-ref/`): `Model.Ref.parse` (rejects empty/`#`-embedded variants — our splitModelVariant compiles against the BASE so `model#a#b` can never be re-emitted — borrowable as a contract, mirrored not copied); `joinLegacyVariant` (joins only a non-`#` model with a `^[^#]+$` variant — our legacy offline compile respects the same restriction); `withVariant` (normalizes `"default"`→unset, case-SENSITIVE unknown-variant failure `VariantUnavailableError` — the reason we NEVER fabricate an unverified `#word`); `resolveRequestOptions` + `schema/options.ts:174` ("the request wins") — the G1 precedence our D6 builds on; `anthropic-messages.ts` `isThinkingOff` gating (effort updates off when thinking disabled — the reason the adaptive none translation clears the effort key).
- **Peer plugin check (opencode-courier v0.18.4, host v2.3.2-era)**: pre-dispatch model/variant validation exists there as a same-generation precedent for refusing unknown variants BEFORE dispatch; NOT isomorphic-copied — our catalog projection + host `withVariant` failure semantics already cover the invariant, and the courier snapshot is an OLDER host generation (treat as historical reference, never as current source truth; historical probe reports likewise — measured facts only re-usable when re-verified against the current generation).
- **Not borrowed**: the host's title-generation path (`reasoning_effort:"none"` emission) is HOST behavior, not a provider-legality proof (G4b boundary kept); no upstream API calls were made this change.

## Implemented Conventions (Review-Round-3 Refinements)

- **P1-1 frozen turn state machine** (`depthTurnDecision` in `src/dispatch-depth.ts`; the plugin's context hook is thin wiring): the freeze entry stores the CONCRETE state `{modelKey, thoughtLevel, variant (exact string|null), translation, overlayAuthority}`. Same pinned identity → the EXACT variant string replays verbatim every turn (a second turn whose payload arrives bare/#low is rewritten BACK); a pinned-model swap re-resolves with the FROZEN word (a hot edit A/high → B/none never lets the new word hijack a running session); fresh resolutions decide per word via projection + settings/body overlay + channel translation. Legacy entries (no `modelKey`) replay untouched. Options stamps follow the decision: `translation` / `cleanup-only` (overlay authority) / `none` (inject nothing, claim nothing).
- **P1-3 both overlay carriers are REAL** (G4a host fact + official source: v2.4.2 `src-model-resolver.ts` `withVariant` mergeOverlay over the variant's settings AND body; `ai-schema-options.ts:71-72` documents the body overlay as deep-merged OVER the package-built body): catalog rows keep `variantSettings` AND `variantBodies`; `overlayReasoningOf` classifies encoded / conflict / absent. ENCODED → the overlay is the wire authority (options = scoped cleanup only; a custom word over an encoded high keeps high — the word is never written to the wire). CONFLICT (settings says A, body says B) → the plugin guesses NOTHING and double-writes NOTHING: it stamps nothing, claims no disable, and discloses accurately (the host merges both layers; which value reaches this provider's wire is not measurable from the catalog row alone). Only a G4b-proven disable channel may ever clear a conflicting variant — no such measurement exists this change, so the refusal stands.
- **P1-4 per-setup catalog states**: NO module-global snapshot. Each setup owns a `HostCatalogState` (`src/model-catalog.ts`) keyed by directory+workspaceID (v2.4.0 `Location.Info` — same directory under different workspaces is ambiguous); a failed refresh keeps its OWN previous snapshot; a late stale refresh is epoch-guarded (`refreshHostCatalogState`). Consumers bind the CURRENT invocation only: context hook → its own closure state; forge_sync → the session's HOST location via the registering client's session-record walk (toolCtx carries only a reliable sessionID; never hostWorktree/cwd/first-last-instance); RPC sync → this registration's `ctx.location.directory` (probe-proven per-location dispatch). Directory-only matches resolve only when EXACTLY ONE state is registered under that directory — otherwise (none or ambiguous) the consumer gets catalog-unavailable + the standard disclosure, never another location's data.
- **P1-2/P1-6 identity-missing is the offline class**: a NON-null lookup that does not know the target identity is judged PER IDENTITY — the runtime hook preserves an incoming variant that case-folds to the pinned word (original casing), and the staleness gates accept `boolean | ((matId) => boolean)` offline flags (`staleCheckForPool`, `overrideSyncFindings` with the same model-line swap) so an online-compiled casing is never cleared by an identity-missing recompile.
- **P1-5 docs literal + per-model honesty**: `docs:"openai"` is restricted to the officially verified contract family literal (groq/openrouter/deepseek shared-route relays get no docs claim); toggle/budget/adaptive `none` without `docs:"anthropic"` produces NO mapping and NO fabricated object (task 1.5 boundary — the verbatim exception covers word channels only). Docs evidence remains a CONTRACT-family gate: per-model `none` acceptance (older o-series etc.) is disclosed at dispatch (`resolvePinnedDepth` finding on the docs-backed effort-none path) — fixture labels are gating inputs, never legality proof.
- **P2-7 identity keeps explicit ids whole**: with an explicit `providerID`, the row's `id` is the modelID verbatim (composite `provider/model` splitting only when no providerID exists) — `openrouter` + `vendor/model` never truncates, and different vendors never dedupe away.
- **P2-8 suffix hygiene end-to-end**: the TUI's manual-input catalog lookups (`pickLevel`, pinned-identity prompt) split the embedded `#suffix` before lookup, and the compile unsupported/offline-nonlegacy disclosures name an ignored suffix.
