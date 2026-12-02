# search-tools Delta

## ADDED Requirements

### Requirement: Non-blocking search execution on the host server

The overridden `grep` and `glob` SHALL execute each search without blocking the host server's event loop for the duration of the search: filesystem traversal, file reads, and engine subprocess execution SHALL use asynchronous or off-loop mechanisms (per Design probe selection), with a bounded, fixed concurrency cap — never unbounded per-file parallelism — and periodic yielding so other server work interleaves. A search SHALL be cancelable and bounded in time: cancellation of the calling session or agent turn, and a per-call timeout, SHALL stop the search's further traversal, reads, and engine subprocesses (termination propagated to spawned engine processes); a canceled or timed-out search SHALL settle as aborted or timed-out and SHALL NOT be reported as a completed successful search (no partial results masquerading as success). Output and buffering SHALL stay bounded: files SHALL be read by their actual size (within the existing per-file size cap), results SHALL be emitted within the existing limit and truncation semantics, and no search SHALL buffer unbounded per-file or per-call content on the server heap. The JavaScript fallback engine's regex work SHALL run under an explicit CPU budget or in isolation from the server event loop, so a pathological pattern cannot stall the server. Every existing search contract stands unchanged while this holds: the permission/authorization-before-read ordering (bytes-only, no search paths handed to the engine binary), the before-and-after read identity checks, the output schema, limit, truncation notice, lexicographic alias dedupe, hidden/follow defaults, ignore semantics, engine-chain selection, and the ripgrep→JS fallback gate all keep their current requirements; this requirement adds responsiveness constraints only and SHALL NOT be satisfied by weakening any of them (no indexing, no scope change, no alternate search tool names).

#### Scenario: A concurrent session create returns while a search runs

- **WHEN** a small-sample same-path A/B check drives a `grep` search over the fixture and, while the search is still executing, issues a session-create call on the same server
- **THEN** the create completes with a success response before the search finishes (no connection reset, no wait-until-search-ends), whereas the pre-fix behavior leaves the create unanswered until the search completes or drops the connection

#### Scenario: Health probes stay responsive during a search

- **WHEN** the same A/B check samples the server health endpoint at its regular interval for the duration of a running search
- **THEN** every probe answers promptly during the search window (no multi-second stalls across the sample), instead of the pre-fix degradation while the search occupies the server

#### Scenario: Cancellation stops a running search

- **WHEN** the calling session/agent turn is aborted (or the per-call timeout elapses) while a search is mid-traversal
- **THEN** the search stops issuing new traversal/reads/engine work within a bounded grace period, spawned engine processes are terminated, the call settles (aborted/timed-out result), and the server responds to subsequent calls without waiting for the would-have-been full traversal

#### Scenario: A canceled or timed-out search does not report success

- **WHEN** a search is aborted mid-traversal or hits its per-call timeout
- **THEN** the call settles as aborted or timed-out with no results presented as a completed search output — no `Found N matches` success body, no partial results rendered as a finished search — and the cancellation is visible as such to the caller

#### Scenario: A pathological pattern cannot stall the server through the JS fallback

- **WHEN** a pathological (catastrophically backtracking or extremely long-matching) pattern drives the bundled JS engine over large capped content
- **THEN** the regex work is contained by the explicit CPU budget (bounded and disclosed) or isolated off the server event loop, and the server keeps answering concurrent calls while the attempt runs or is abandoned

#### Scenario: Buffering stays bounded on a large fixture

- **WHEN** a search traverses a fixture whose total content far exceeds any single in-memory accumulation (many files within the per-file cap)
- **THEN** each file is read at its actual size within the per-file cap, in-flight buffered content stays within the fixed bounded allowance, and results flow through the existing limit/truncation pipeline — with no unbounded heap growth attributable to the search

#### Scenario: All prior search contracts hold on the async path

- **WHEN** the existing live scenarios of this spec (dedupe, disclosure, engine chain, anchored output, override defaults, permissions, readonly availability) are re-run against the non-blocking implementation
- **THEN** each passes unchanged — same result sets, same text format, same authorization ordering, same fallback disclosure — with the concurrency cap, yielding, cancellation and bounded buffering in place
