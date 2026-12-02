## ADDED Requirements

### Requirement: Accurate variant observation and full-depth TUI disclosure

Host registration observation during synchronization `SHALL` treat explicit
`"none"` as distinct from an unset or host-default variant sentinel:

- When the expected compiled model carries no `#variant` (bare
  `provider/model`), a host registration row whose `model.variant` is
  absent, empty, or the probe-verified host unset-default sentinel `SHALL`
  be observed as matching, whereas a row carrying explicit `"none"` (or any
  other explicit variant) `SHALL` NOT match.
- When the expected compiled model carries `#none`, the host registration
  row `SHALL` be observed as matching ONLY when the host explicitly reports
  `"none"`; an absent, empty, or unset-default sentinel `SHALL` be treated
  as unconfirmed, never as `"none"`.

TUI depth display, selection, and model-change revalidation `SHALL` handle
all seven canonical depth words (`none`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`) and existing custom words uniformly without
hardcoded three-word (`low`/`medium`/`high`) variant assumptions:

- Any word matching the target model's observed catalog variants `SHALL` be
  labelled as host-observed (natively variant-projected); for `"none"`,
  having a catalog variant named `"none"` `SHALL NOT` by itself claim
  verified thinking disablement unless disable semantics are backed by
  official provider documentation and/or authorized live API evidence
  (otherwise the UI discloses `unverified` disable semantics).
- Any word absent from the target model's observed catalog — or any word
  when catalog metadata is unavailable — `SHALL` remain preservable and
  explicitly enterable under existing Forge depth semantics, `SHALL` be
  labelled `unsupported` (when known unsupported, including `none` on a
  model that cannot disable thinking) or `unverified` (when unobserved or
  catalog-unavailable — disclosing that it rides options injection without
  native variant projection and that host/client UIs reading
  `model.variant` may show Default), `SHALL NOT` falsely claim thinking is
  disabled for `none` on unsupported/unverified models, and `SHALL` never
  be silently remapped (such as `max` to `high` or `none` to unset,
  `default`, `minimal`, or a low budget).

#### Scenario: Sync observation distinguishes explicit none from unset or default sentinel

- **WHEN** a synced worker compiles to `prov/m#none` and the host agent inventory reports an absent, empty, or unset-default sentinel variant (versus explicit `"none"`), or conversely a worker compiles to bare `prov/m` while the host reports `"none"`
- **THEN** only exact agreement (`#none` with observed `"none"`, or bare `prov/m` with unset/sentinel) confirms applied status; `"none"` and unset/default never alias each other

#### Scenario: TUI presents all depth words and custom values with accurate observed or unverified status

- **WHEN** the human opens or edits a pinned entry whose target model observes `["none", "minimal", "low", "medium", "high", "xhigh", "max"]` or a custom variant, or selects a depth absent from the observed list
- **THEN** every host-observed word (including `none`, `minimal`, `xhigh`, `max`, and observed custom names) displays as observed without a three-word restriction, while any non-observed or catalog-absent word displays as unsupported or unverified without silent remapping

#### Scenario: Unobserved depth discloses options-only boundary without remapping

- **WHEN** a pinned entry uses `max`, `none` (on a model without confirmed disable support), or a custom word `"ultra"` on a model whose observed variants do not include it
- **THEN** the TUI preserves the raw depth word, labels it unsupported or unverified / options-only (never claiming thinking is disabled for unconfirmed `none`, and noting that host/client UIs reading `model.variant` may still show Default), and never remaps `max` to `high` or `none` to unset/`minimal`
