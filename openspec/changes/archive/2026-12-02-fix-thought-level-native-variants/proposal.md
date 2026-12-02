## Why

Forge currently hardcodes `VARIANT_DEPTH_WORDS = ["low", "medium", "high"]` in `src/roster-compile.ts` (and reuses it in `plugin.ts` and `src/model-catalog.ts`), so depth values outside those three words — including `xhigh`, `none`, `minimal`, `max`, and model-native custom variant names — are never projected onto the host's native `model.variant` channel. When a model natively supports `xhigh`, `none`, or `max`, omitting `model.variant` leaves host/client UIs (such as Paseo, which maps host `model.variant: "xhigh"` to `Extra High`) displaying `Default` even while Forge's `options` injection may still be active, and creates stale-variant or mis-observed sync states across hot-edits and `"none"` vs unset comparisons.

## What Changes

- Replace the hardcoded three-word `VARIANT_DEPTH_WORDS` gate with host-observed exact variant projection across compilation (`modelStringFor` / roster & override compilers), v2 runtime context rewrite (`plugin.ts`), and TUI/catalog helpers (`src/model-catalog.ts`).
- Cover the full seven-word depth dictionary (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) plus existing custom words: project `model#variant` / `model.variant` when and only when the target model's observed host catalog declares a case-insensitive exact match (emitting the catalog's exact variant ID casing); treat `none` as an explicit **disable-thinking** intent (never unset, `default`, `minimal`, or a low token budget), never silently downgrade `max` to `high`, and never fabricate unsupported variants for display.
- Make `none` translation accurate across provider shapes (`effort`, `adaptive`, `budget`, `toggle`): establish each shape's API-permitted disable form strictly from **official provider API documentation and/or authorized live real-provider API evidence** (never from a local mock/capture endpoint, and never blindly emitting `reasoningEffort: "none"` or `budget: 0`), cleanly remove conflicting pre-existing `enabled`/`thinking`/`effort` reasoning keys without touching unrelated request options, and explicitly disclose `unsupported` (when known not to support disable) or `unverified` (whenever official docs or authorized live API evidence is absent — never claiming thinking is disabled).
- Cover bidirectional transitions (`high`/`max` ↔ `none`) cleanly across new and running sessions: no stale `enabled`/`thinking`/`effort`/`#variant` residue on new sessions after switching; already-running sessions keep explicit frozen-session semantics on same-model edits while atomically re-resolving both `variant` and `options` translation if a hot-edit swaps the pinned model identity.
- Keep `src/roster-compile.ts` pure (no direct network/config IO) by injecting an optional read-only host catalog snapshot from callers, with explicit degraded behavior and disclosure when the catalog is absent/offline or a model is missing.
- Prevent double-channel contradictions and stale-variant drift: freeze each session's variant decision alongside its frozen depth resolution, update same-model variant projection cleanly for new sessions after recipe hot-edits, handle embedded `#variant` suffixes in recipe `model` safely without producing malformed `model#a#b` strings, and gate variant-vs-`options` precedence on a live host probe.
- Fix sync host-observation matching (`modelObserved` in `src/config-rpc-sync.ts`) so host unset/`default` sentinels never alias explicit `"none"`, and keep minimal TUI level display consistent for all seven words and custom/observed-unverified states.
- Explicit non-goals / boundaries: no changes to grep/glob/search tools, no Paseo changes (when a model exposes no native variant for a configured depth, Forge cannot guarantee Paseo's subtitle shows that word), no edits to real user configs or running services, and no release/publish work.

## Capabilities

### New Capabilities
<!-- None: this change refines existing subagent depth/variant projection and TUI/sync observation behaviors. -->

### Modified Capabilities
- `forge-subagents`: Replace the hardcoded `low`/`medium`/`high` variant restriction in runtime model pinning, add host-observed native variant projection (compilation, offline/missing-catalog fallback, embedded `#variant` conflict handling), and define dual-channel variant/`options` coordination and per-session variant freezing.
- `forge-tui-subagent-config`: Refine sync host-observation variant matching (`none` vs unset/`default` sentinel) and minimal TUI depth/custom/observed-unverified disclosure consistency without hardcoded three-word assumptions.

## Impact

- Affected code: `src/roster-compile.ts`, `plugin.ts` (`v2ContextInjection`, roster sync/staleness callers, catalog snapshot plumbing), `src/model-catalog.ts`, `src/config-rpc-sync.ts` (`modelObserved`, sync projection lookup), minimal TUI level presentation helpers (`src/tui/`).
- Existing provider shapes (`effort`, legacy `budget`, `toggle`, Anthropic adaptive vs legacy matrix) remain preserved without regression.
- Verification separates host-side isolated v2.4.2 probe gates (AI-layer variant overlay vs `context`-hook `options` merge precedence; `/api/agent` unset vs `"none"` wire shape; `/api/model` snapshot; host `options` cleanup) from provider API disable-thinking legality (which requires official provider documentation and/or authorized real-provider API evidence, marking unverified shapes `unverified` rather than treating local capture as provider proof), plus isolated real-host E2E runs; unit tests and typecheck are baseline checks only.
