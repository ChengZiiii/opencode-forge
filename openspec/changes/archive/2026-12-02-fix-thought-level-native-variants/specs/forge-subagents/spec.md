## MODIFIED Requirements

### Requirement: Pinned thoughtLevel injection keyed by agent name

For any session running a `forge-<id>` agent, the plugin SHALL translate that agent's pinned `thoughtLevel` to the provider's native parameter and stamp it onto the LLM request via the `chat.params` / v2 `context` hook, keyed by the agent name (stable across sessions and spawn paths — no per-dispatch session table). The meta vocabulary SHALL be the seven-word dictionary `none / minimal / low / medium / high / xhigh / max` — a translation dictionary, never a whitelist. The pinned word SHALL be normalized at the configuration boundary (trimmed and lowercased — `High` and `XHigh` behave exactly as `high` and `xhigh`) with a warn finding recorded when normalization changed the value. Wire-shape resolution SHALL be data-driven in a fallback chain: when the models.dev catalog carries `reasoning_options` for the model, the shape (effort word list / toggle / token budget) SHALL come from that data for every provider family EXCEPT anthropic, with the ladder matched case-insensitively and the catalog's native casing emitted on the wire; for the anthropic family the shape SHALL instead be resolved from the empirically verified transport matrix — adaptive-era models receive the adaptive effort channel, legacy-era models receive the budget tier table — regardless of what the catalog carries, because the current host generation's anthropic transport silently drops the effort-word key a catalog effort shape would select. A model the catalog is silent on SHALL fall back to the provider-prefix family map; a provider absent from both SHALL be treated as an effort-word channel by default. A non-`none` word that matches neither the dictionary nor the model's ladder SHALL pass through VERBATIM on word-shaped channels, disclosed as unverified — the provider is the final judge, and a provider-side rejection surfaces as the request's own error, never swallowed by the plugin.

Explicit disable-thinking (`thoughtLevel: "none"`): `none` SHALL denote explicit intent to disable thinking — never unset, provider default, `minimal`, or a low non-zero token budget. Whether a provider/model shape (`effort`, `adaptive`, `budget`, or `toggle`) permits disabling thinking and which wire representation is valid SHALL be established strictly from official provider API documentation and/or authorized live real-provider API evidence (never inferred solely from a local capture mock or merely because a catalog variant is named `"none"`). Where disable-thinking is verified supported for the target model's shape, the plugin SHALL emit that shape's verified API-permitted disable representation (neither blindly emitting `reasoningEffort: "none"` for every effort model nor blindly emitting `budget: 0` for every budget model) and SHALL selectively clean conflicting pre-existing reasoning keys (`enabled`, `thinking`, `effort` / `reasoningEffort`, and shape counterparts) while preserving all unrelated request options. Where the target model is known NOT to support disabling thinking, the plugin SHALL inject nothing for thinking disablement, SHALL NOT remap `none` to `minimal` or a low budget, SHALL NOT claim thinking is disabled, and SHALL record a bounded `unsupported` finding. Where official provider documentation or authorized live API evidence is absent for a model's disable-thinking support, the plugin SHALL disclose `unverified` and SHALL NOT claim confirmed disablement.

No-counterpart cases for non-`none` words remain legacy budget-only models and toggle-only endpoints (the shapes with no word channel): there the plugin SHALL inject nothing and record a bounded finding naming both vocabularies (the worker session itself must never be broken by the plugin). Budget-tier translation on legacy budget models SHALL use the documented tier table per non-`none` meta word (the table carries tiers for `minimal` and `xhigh`), while `none` on legacy budget models follows the verified disable-thinking rule above rather than a low non-zero budget. Adaptive-era Anthropic models SHALL receive non-`none` effort words on the empirically verified adaptive effort key; the plugin does not own transport-layer capability probing, so the patched-host presumption (a host generation whose anthropic transport maps the adaptive key onto the wire) is a documented limitation in the README, not a runtime-detectable condition. The verbatim-first and no-interpolation rules SHALL govern every translation (a word passes as-is or is refused with a finding — it is never remapped to a different level, and `max` is never downgraded to `high`). When a host-observed native `model.variant` is projected for the session, `options`-channel injection SHALL coordinate with it per 'Dual-channel variant and options coordination'. An agent without `thoughtLevel` SHALL inject nothing. The session's first depth resolution (including a no-mapping / dead-end / `unsupported` resolution) SHALL freeze atomically for that session's active model identity across same-model recipe edits: neither the injected value nor the absence of injection is rewritten mid-session on the same model, and same-model configuration edits affect only sessions created afterwards; however, if a hot-applied recipe edit swaps the pinned **model identity** itself mid-session, the plugin SHALL atomically re-resolve both `model.variant` and `options`-channel translation for the new model identity (and clean prior-model conflicting reasoning keys) so the old model's budget or effort parameters are never sent to a different model.

#### Scenario: The pinned depth reaches the provider request

- **WHEN** a session runs `forge-research` pinned `thoughtLevel: "low"` on an effort-style family provider (without a suppressing native variant overlay, or via matching single-authority/identical-value coordination)
- **THEN** that session's effective request parameters carry `low` (`options.reasoningEffort = "low"` on options-only paths) and stay stable across turns

#### Scenario: Absent thoughtLevel injects nothing

- **WHEN** an agent defines no `thoughtLevel`
- **THEN** the provider's default applies and no reasoning option is injected

#### Scenario: An untranslatable word degrades to a finding, not a broken session

- **WHEN** a pinned word has no counterpart on a shape with no word channel — a legacy budget-only model offered a word outside the tier table, or a toggle-only endpoint offered `xhigh` — or `none` is configured on a model known not to support disabling thinking
- **THEN** nothing is injected, the session runs without being broken by the plugin, thinking is not claimed disabled, and a bounded finding naming the unsupported condition / vocabularies is recorded once

#### Scenario: Case variants normalize at the boundary

- **WHEN** forge.json pins `thoughtLevel: "High"` (or `"XHigh"`) and the entry loads
- **THEN** the pinned word normalizes to `high` (or `xhigh`), injection behaves exactly as the lowercase word, and a warn finding records the normalization once

#### Scenario: An unknown word passes through on word channels

- **WHEN** an agent pins `thoughtLevel: "ultra"` on an effort-word channel and the model's ladder does not list it
- **THEN** the word is injected verbatim with an unverified disclosure, and any provider-side rejection surfaces as the request's own error — the plugin neither swallows it nor breaks the session itself

#### Scenario: The catalog decides the shape, with prefix fallback

- **WHEN** the models.dev catalog carries `reasoning_options` for the model (effort values / toggle / budget), is silent for another model on a known provider, and absent for a custom provider
- **THEN** the first model translates by its catalog shape (ladder matched case-insensitively, catalog casing emitted), the second falls back to the provider-prefix family, and the third defaults to effort-word pass-through

#### Scenario: Catalog effort metadata does not override the verified anthropic matrix

- **WHEN** the models.dev catalog carries `reasoning_options` of type effort for `anthropic/claude-opus-4-7` and `anthropic/claude-opus-4-6` (as the production catalog does) and agents pin `thoughtLevel: "xhigh"` on each
- **THEN** the adaptive-era model translates on the empirically verified adaptive effort key (never the effort-word key the current host generation's anthropic transport silently drops), and the legacy-era model translates on the budget tier table — the catalog's effort claim for the anthropic family is not consulted for shape selection

#### Scenario: Adaptive-era Anthropic models receive the effort word

- **WHEN** an adaptive-era Anthropic model is pinned `thoughtLevel: "xhigh"` on a host whose anthropic transport maps the adaptive effort key onto the wire
- **THEN** the effort word reaches the wire on that key as-is; the patched-host presumption is documented in the README (the plugin performs no transport-layer capability probing)

#### Scenario: Budget tiers cover the seven-word dictionary

- **WHEN** a legacy budget-tier model is pinned `minimal` or `xhigh` (or `none` where disable-thinking is verified supported)
- **THEN** the documented tier table resolves `minimal` (including the 1024 API-minimum tier) and `xhigh` with the README table as the verbatim source, while `none` uses the provider-verified disable form rather than a low non-zero budget

#### Scenario: A dead-end resolution freezes like any other

- **WHEN** a session's first depth resolution is a dead end (no-counterpart shape or `unsupported` disable-thinking) on its active model and the user then edits `thoughtLevel` in forge.json mid-session on the SAME model in a way that would make the pinned word translatable
- **THEN** nothing is injected for the remainder of that session on that model and the bounded finding is not re-recorded; a session created after the edit resolves fresh and injects

#### Scenario: Mid-session model identity swap re-resolves depth translation atomically

- **WHEN** a running session's recipe hot-edits the pinned `model` identity itself (for example from a legacy budget model to an effort-shaped model)
- **THEN** the next turn atomically re-resolves both `model.variant` and `options`-channel translation against the new model identity and cleans prior-model reasoning keys rather than sending the old model's frozen budget or effort translation to the new model

### Requirement: Runtime model pin on v2 hosts

On a v2 host, a forge-family agent whose pool def pins `model`
(`"provider/model"`) `SHALL` serve every request on the pinned model:
the context-injection path `SHALL` rewrite the payload's `model`
(providerID + id/modelID spellings) to the pinned identity, resolved fresh
per request (hot-apply contract). The variant field `SHALL` reflect
host-observed exact variant capability rather than a hardcoded three-word
list (`low`/`medium`/`high`): across the seven-word depth dictionary
(`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) and existing
custom words, when the target model's observed host catalog declares a
case-insensitive match for the session's pinned depth, the rewrite `SHALL`
set `variant` to that exact catalog variant ID casing — including on model
switches and on same-identity requests after a recipe depth hot-edit for a
new session. Explicit `"none"` `SHALL` be treated as an explicit
disable-thinking depth word (never as unset), and `"max"` `SHALL` never be
downgraded to `"high"`. When the target model's observed catalog does not
declare a matching variant for the pinned depth, the rewrite `SHALL` drop
any stale `variant` (rather than fabricating an unsupported variant or
retaining an outdated variant from a prior model or stale compiled file)
and rely on the options-channel translation with disclosure. When no
observed host catalog snapshot is available for the target model: on
same-identity requests, if the host-resolved `variant` case-insensitively
matches the session's pinned depth it `SHALL` be preserved, and if the
host-resolved `variant` does NOT match the session's pinned depth it
`SHALL` be explicitly cleared (never retaining a stale mismatched variant);
on model switches, stale variants from the prior model `SHALL` be dropped
and no unverified variants `SHALL` be fabricated beyond proven legacy
compatibility, with catalog unavailability disclosed. A session's
resolved variant projection and depth translation `SHALL` freeze
atomically on its first request for the active model identity so that
mid-session `thoughtLevel` edits on the same model never desynchronize
`model.variant` from the session's frozen depth; sessions created after
the edit resolve fresh. If a hot-applied recipe edit swaps the pinned
model identity itself mid-session, the plugin `SHALL` atomically
re-resolve both `variant` and options-channel translation against the new
model identity (never sending the prior model's frozen budget or effort
translation to a different model). The agent draft `SHALL` still omit
`model` (the host encoder rejects it).

#### Scenario: Pinned pool agent serves on the pinned model

- GIVEN a pool def pinning `model: "glm-coding-worker/glm-5.3"` on a v2
  host whose default model differs
- WHEN the pinned agent's session builds a request
- THEN the served request uses the pinned model
- AND the assistant message record names the pinned model

#### Scenario: Unpinned agents keep the resolved model

- WHEN a forge-family agent's def has no `model` pin
- THEN the context path leaves the payload model untouched

#### Scenario: Malformed pin skips silently

- WHEN a def's `model` does not parse as `"provider/model"`
- THEN no rewrite happens and no error surfaces

#### Scenario: Same-identity pin preserves the variant channel

- GIVEN a compiled worker whose `.md` model string carries an observed
  variant matching its recipe depth (e.g. `prov/m#low` or `prov/m#xhigh`)
  and whose recipe pins the same model and depth
- WHEN the pinned agent's session builds a request
- THEN the payload model keeps the observed `variant` (`"low"` or `"xhigh"`)
  so the host receives the real depth instead of default

#### Scenario: Model switch derives the variant from the pinned depth

- GIVEN a recipe pinning a different model with a `thoughtLevel` (such as
  `"high"`, `"xhigh"`, `"none"`, or `"max"`)
- WHEN the context path rewrites the payload model to the pinned identity
- THEN `variant` is set to the target model's exact observed catalog
  variant ID when matched; when the target model does not observe a
  matching variant (or no depth word is pinned), any stale variant is
  dropped instead of fabricated or downgraded

#### Scenario: A native call cannot unpin a pinned worker

- **WHEN** a session calls the native `subagent` tool for a pinned `forge-*`
  worker and passes a `model` of its own
- **THEN** the child runs that worker agent and every request it builds is
  rewritten to the pinned model, exactly as for a call that passed no model

#### Scenario: Same-identity hot-edit updates or clears stale variant for new sessions

- **WHEN** a recipe changes `thoughtLevel` on the same pinned model (for
  example `low` to `xhigh` on a model observing `xhigh`, or `low` to `max`
  on a model without `max`) before native artifacts are re-synced, and a new
  session runs that agent
- **THEN** the new session projects the newly observed variant (`"xhigh"`)
  or clears the stale `"low"` variant when unsupported, rather than keeping
  the stale compiled variant

#### Scenario: Frozen session keeps variant aligned across mid-session edits

- **WHEN** an already-running session has frozen its first-turn depth and
  variant projection and the user then edits `thoughtLevel` in `forge.json`
- **THEN** subsequent turns of that running session keep the frozen variant
  and frozen depth unchanged, while a new session created after the edit
  resolves the updated recipe fresh

#### Scenario: Offline mismatched host-resolved variant is explicitly cleared

- **WHEN** no host catalog snapshot is available for a pinned model, a
  compiled `.md` file resolves a stale host `variant` (such as `"low"`) on
  the same model identity, and a new session's recipe pins a different
  `thoughtLevel` (such as `"xhigh"` or `"none"`)
- **THEN** the context path explicitly clears `model.variant` rather than
  keeping the mismatched `"low"` variant or fabricating an unverified
  variant, and discloses catalog unavailability

## ADDED Requirements

### Requirement: Host-observed native variant projection

Native roster compilation, built-in override compilation, and artifact
staleness checks `SHALL` project `#<variant>` onto a pinned agent's
compiled `model` string based on a read-only host model-catalog snapshot
supplied by the caller — never via a hardcoded `low`/`medium`/`high`
whitelist and never by adding network IO or direct host-config file reads
to the pure compiler. Across the full seven-word depth dictionary (`none`,
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) and existing custom
words:

- When the target model is present in the observed catalog snapshot and
  exposes an exact case-insensitive variant match for the normalized
  `thoughtLevel`, compilation `SHALL` emit `<provider/model>#<variantId>`
  preserving the catalog's exact variant ID casing.
- Explicit `"none"` `SHALL` be treated as an explicit disable-thinking
  depth word (emitting `#none` when observed in the target model's
  catalog, never treated as unset; a catalog variant merely named `"none"`
  `SHALL NOT` by name alone be claimed as verified thinking disablement
  absent semantic/provider verification per 'Explicit disable-thinking
  semantics for none').
- `"max"` `SHALL` never be remapped or downgraded to `"high"`; if `"max"`
  is not in the target model's observed variants, compilation `SHALL` emit
  the bare `<provider/model>` identity.
- When the target model's observed catalog does not list a matching
  variant, compilation `SHALL` emit bare `<provider/model>` (never
  fabricating an unsupported `#variant` that could break subagent
  validation or agent loading), leaving depth injection to the runtime
  options channel with disclosure.
- If a recipe `model` field itself contains an embedded `#<suffix>`
  alongside `thoughtLevel`, normalization `SHALL` extract the bare
  `provider/model` base identity so compilation and runtime rewrites
  `SHALL` never produce chained suffixes (`provider/model#a#b`); any
  embedded suffix conflicting with `thoughtLevel` `SHALL` emit a bounded
  warning and defer to the normalized `thoughtLevel` projection rule.
- When no host catalog snapshot is available (offline invocation or target
  model absent from the snapshot), compilation `SHALL` degrade safely with
  a bounded disclosure: it `SHALL NOT` fabricate newly unverified
  `#variant` suffixes, `SHALL` retain proven legacy compatibility
  (`low`/`medium`/`high`) where no observed catalog contradicts it, and
  staleness adjudication `SHALL NOT` mark an already-compiled artifact
  stale solely because its `#<variant>` matches the recipe's normalized
  depth while the live catalog snapshot is unavailable.
- Client UI presentation boundary: projecting a host-supported native
  variant enables client UIs that read `model.variant` (such as Paseo's
  `xhigh` → `Extra High` display) to show that variant; when a target model
  exposes no supported native variant for the configured depth, Forge
  `SHALL NOT` fabricate a variant for display and makes no guarantee that
  unmodified external UIs display the configured depth word rather than
  `Default`.

#### Scenario: Observed xhigh, none, max, and custom variants compile with catalog casing

- **WHEN** the injected host catalog snapshot reports variants `["none", "low", "xHigh", "max", "custom-deep"]` for `prov/m` and pinned entries configure `xhigh`, `none`, `max`, or `custom-deep`
- **THEN** compilation emits `prov/m#xHigh`, `prov/m#none`, `prov/m#max`, and `prov/m#custom-deep` respectively using the catalog's exact casing

#### Scenario: None is explicit and max is never downgraded to high

- **WHEN** a pinned entry sets `thoughtLevel: "none"` on a model observing `"none"`, and another entry sets `thoughtLevel: "max"` on a model observing only `["low", "medium", "high"]`
- **THEN** the first entry compiles `prov/m#none` (never treated as unset) and the second compiles bare `prov/m` without downgrading `"max"` to `#high`

#### Scenario: Unsupported variant compiles bare without fabricating unknown suffixes

- **WHEN** a pinned entry sets `thoughtLevel: "xhigh"` or a custom word `"ultra"` for a model whose observed catalog variants are `["low", "medium", "high"]`
- **THEN** compilation emits bare `provider/model` with no `#variant` suffix and records a bounded disclosure that depth rides the runtime options channel rather than a native variant

#### Scenario: Embedded model variant suffix never produces chained double variants

- **WHEN** a recipe entry supplies `model: "prov/m#low"` together with `thoughtLevel: "xhigh"`
- **THEN** the base identity `prov/m` is extracted, a bounded warning discloses the embedded suffix, and compilation emits at most one `#variant` (`prov/m#xhigh` if observed, else bare `prov/m`) — never `prov/m#low#xhigh`

#### Scenario: Offline or missing catalog degrades safely with disclosure

- **WHEN** compilation or staleness checking runs without a host catalog snapshot (or for a model absent from the snapshot)
- **THEN** catalog unavailability is disclosed, no new unverified `#variant` suffix is fabricated, legacy `low`/`medium`/`high` compatibility is retained, and an existing generated artifact already carrying `#xhigh` matching the recipe's `thoughtLevel: "xhigh"` is not falsely rejected as stale solely due to the missing catalog

### Requirement: Dual-channel variant and options coordination

When a pinned `forge-*` session runs on a v2 host, native `model.variant`
projection and runtime `options`-channel depth injection `SHALL` be
coordinated under one of two objectively testable invariants selected by
the live v2.4.2 host merge probe (Gate G1), while every existing non-`none`
provider shape (`effort`, legacy `budget`, `toggle`, and the Anthropic
adaptive vs legacy budget matrix) `SHALL` remain free of regression:

- **Single-authority branch**: where the host AI-layer variant overlay
  deterministically emits the target reasoning payload from `model.variant`
  alone, the plugin `SHALL` treat `model.variant` as the single authority
  and suppress redundant `options`-channel reasoning injection for that
  depth (applying scoped conflict-key cleanup only where pre-existing host
  defaults or `none` disable-thinking require it).
- **Identical-value non-contradiction branch**: where the host AI-layer
  variant overlay does not populate the required provider wire key or
  requires paired `options`, the plugin `SHALL` emit only `options`-channel
  reasoning parameters semantically identical to the projected
  `model.variant` — never a conflicting, stale, or downgraded level.

When no native `model.variant` is projected for the session, existing
`options`-channel translation (including verbatim word pass-through with
unverified disclosure, legacy budget tiers, toggle no-counterpart findings,
and Anthropic transport routing) `SHALL` execute unchanged for non-`none`
depths, while `none` `SHALL` apply explicit disable-thinking translation
and scoped conflict-key cleanup per 'Explicit disable-thinking semantics
for none'.

#### Scenario: Native-projected variant enforces single authority or identical-value non-contradiction

- **WHEN** a pinned `forge-*` session projects a host-observed native variant such as `xhigh`, `none`, or `max` onto `model.variant`
- **THEN** the outgoing request either relies on `model.variant` as the single reasoning authority (no redundant conflicting `options` reasoning keys) or carries paired `options` parameters semantically identical to the projected depth — never overwriting or downgrading it

#### Scenario: Non-projected depth keeps existing provider-shape options injection intact

- **WHEN** a pinned `forge-*` session has a non-`none` `thoughtLevel` that is not projected as a native variant on its target model (on effort, legacy budget, toggle, or Anthropic adaptive/legacy shapes)
- **THEN** existing `options`-channel translation, findings, and per-session freezing run unchanged without regression; for `none`, explicit disable-thinking translation and scoped conflict-key cleanup govern instead

### Requirement: Explicit disable-thinking semantics for none

`thoughtLevel: "none"` `SHALL` represent explicit intent to **disable
thinking**, retained as a first-class supported value in the translation
layer even when few models currently support disabling thinking. `none`
`SHALL` never be treated as unset, provider default, `"minimal"`, or a low
non-zero token budget.

- Provider API allowance for disabling thinking `SHALL` be established
  strictly by **official provider API documentation and/or authorized live
  real-provider API evidence** — NEVER by a local request-capture mock
  alone and NEVER merely because a catalog variant is named `"none"`.
- When a target model is verified to support disabling thinking — via a
  semantically verified native `"none"` variant and/or an official-doc /
  authorized-API verified disable form for its provider shape (`effort`,
  `adaptive`, `budget`, or `toggle`) — the plugin `SHALL` emit that exact
  API-permitted disable form rather than hardcoding a single uniform
  payload (neither blindly emitting `reasoningEffort: "none"` for every
  effort provider nor blindly emitting `budget: 0` for every budget
  provider).
- When applying `none` (or switching between thinking-enabled levels such
  as `high`/`max` and `none` in either direction), the plugin `SHALL`
  clear conflicting reasoning keys (`enabled`, `thinking`, `effort` /
  `reasoningEffort`, or shape-specific counterparts) from the outgoing
  options payload so no contradictory thinking-enabled or thinking-disabled
  residue remains, while `SHALL NOT` deleting unrelated request options
  (such as temperature, token limits, or unrelated provider options).
- When a target model is known NOT to support disabling thinking, the
  plugin `SHALL` disclose the level explicitly as `unsupported` (and
  `SHALL NOT` fabricate a `#none` variant, downgrade `none` to `minimal`
  or a low budget, or claim that thinking has been disabled).
- When neither official provider API documentation nor authorized live
  API evidence establishes disable-thinking support for a target model or
  custom provider, the plugin `SHALL` disclose the level explicitly as
  `unverified` and `SHALL NOT` claim confirmed disablement.
- Bidirectional transitions (`high`/`max` → `none` and `none` →
  `high`/`max`) `SHALL` preserve explicit session-freeze semantics:
  already-running sessions retain their frozen first-turn depth and
  variant on the same model without leaking newly edited state (and
  atomically re-resolve both `variant` and `options` translation if the
  pinned model identity itself swaps mid-session), while newly created
  sessions after a hot-edit or re-sync start clean with zero stale
  `enabled`, `thinking`, `effort`, or `#variant` residue from the prior
  configuration.

#### Scenario: Model supporting disable-thinking receives its API-permitted disable form

- **WHEN** a pinned worker configures `thoughtLevel: "none"` on a model whose provider shape (`effort`, `adaptive`, `budget`, or `toggle`) has verified disable-thinking support (from official provider documentation and/or authorized real API evidence)
- **THEN** the plugin projects `#none` if observed and semantically verified in the model's catalog, emits the verified API-permitted disable representation for that provider shape, clears conflicting `enabled`/`thinking`/`effort` fields on `options`, and leaves unrelated request options intact

#### Scenario: Model not supporting disable-thinking discloses unsupported without claiming disabled

- **WHEN** a pinned worker configures `thoughtLevel: "none"` on a model that does not support disabling thinking
- **THEN** the plugin does not fabricate `#none`, does not map `none` to `minimal` or a low non-zero budget, does not claim thinking is disabled, and records an explicit `unsupported` disclosure without breaking the session

#### Scenario: Model without official-doc or live-API disable evidence discloses unverified

- **WHEN** a pinned worker configures `thoughtLevel: "none"` on a model whose disable-thinking legality lacks both official provider documentation and authorized live API evidence (including a catalog variant named `"none"` whose disable semantics are unverified)
- **THEN** the plugin discloses `unverified` rather than claiming thinking was confirmed disabled, and preserves unrelated request options

#### Scenario: Bidirectional switch between high or max and none leaves no stale residue

- **WHEN** a worker recipe changes from `high` or `max` to `none` (or from `none` back to `high` or `max`)
- **THEN** any already-running session retains its first-turn frozen depth and variant on the same model without mid-session drift, and every session created after the change resolves fresh with zero stale `enabled`/`thinking`/`effort` fields or stale `#variant` carried over from the previous setting
