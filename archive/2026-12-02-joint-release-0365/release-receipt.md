# 0.36.5 release receipt

- Package: `@sorenllm/opencode-forge@0.36.5`; npm `latest=0.36.5` confirmed 2026-12-02.
- Published verified tgz SHA256: `51122ab3589f7a137c4d494af486550aaaa5ab7c50f67300fee2569d676921a0`.
- Registry/npm shasum: `9ca80c3e2e182f11c765ed1369169a502decda8f`.
- Final full namespace tests: 1303 total, 1301 pass, 0 fail, 2 Windows file-symlink capability skips. Typecheck, self-contained bundle, six-file package whitelist passed.
- Exact published tarball real-host runs: search 206 pass, depth 345 pass, offline supplement 20 checks passed. All same SHA256; process cleanup passed. Initial depth startup port collision retained separately; fresh-id retry passed.
- Official CLI isolated npm install: one source, one installed 0.36.5 copy; index/tui/rpc/schema bytes match verified build; real host session and RPC echo passed; owned host cleanup full/pass. Initial cold-install timeout and verifier output-envelope mismatch retained as failed evidence, corrected verification passed.
- Local detailed evidence: workspace `archive/2026-12-02-joint-fix-e2e/results/` (`search-release-0365-51122ab3`, `depth-release-0365-51122ab3-retry`, `offline-release-0365-51122ab3`); repository `archive/2026-12-02-joint-gate/run-20261202T153226/` and this directory. These contain machine-local diagnostics and are retained locally rather than bulk-published.
- Changes: `fix-thought-level-native-variants`, `fix-search-server-blocking`.
- Owner explicitly requested commit/push/archive on 2026-12-02 and will test independently; discovered issues go into a new change. This is NOT owner behavioral acceptance. No production config edits, production cache manipulation, or production service restart performed. Formal upgrade and owner tests remain unverified.
