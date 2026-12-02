## Why

Forge 的 grep/glob override 在 opencode serve 主进程 event loop 上同步执行全部搜索 IO：每文件 `spawnSync`（plugin.ts:5932）、每目录列表 `spawnSync`（plugin.ts:5949）、同步 FS 遍历与读取（plugin.ts:5955-5965 同步 realpath/lstat/readdir/open/read/fstat）。实测隔离 v2.4.2 host（100 文件 20 目录纯 src，`archive/2026-12-02-search-server-stall/results/ab-fair-all-100f-20d-2026-12-01T19-32-19-370Z.json`）：native 并行 grep+glob ~492ms、期间 create ~58ms；Forge 同路径 wall 6.605s、并发 create 6.565s（grep-no-match 案例 create 直接 ECONNRESET），搜索期间 health RTT 从 ~1.5ms 劣化到数百 ms。搜索期间整个 server 无响应，属于必须修的响应性缺陷。

## What Changes

- 新增响应性需求：搜索执行不得阻塞 host server event loop——async fs / async child spawn 或受控 worker（选择以探针实测为准）、有界并发 + 让出、AbortSignal 取消与超时、有界输出/读取（按实际大小读，不逐文件无限 buffer）、JS fallback 长 regex CPU 预算/隔离考虑。
- 不改搜索功能范围：grep/glob 语义、输出 schema、limit、字典序 alias 去重、hidden/follow 默认、ignore 语义、`**/.git/**` 排除全部保留；bytes-only 授权先于读取、realpath/fstat 读取前后身份检查、不把 paths 交给 rg 绕过——全部保留；ripgrep→JS fallback 门（startupFailed 语义）不放宽。
- 不加索引、不装竞品、不改 `forge_grep`/`forge_glob` 禁注册约束。
- 与 `fix-thought-level-native-variants` 仅共享 plugin.ts 接线与同一次 npm 发布；两个 change 的 delta 互不依赖。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `search-tools`: 新增一条非阻塞执行 requirement（ADDED，不修改既有 requirement 文本；与既有 live 场景不冲突——全部既有契约原样保留）。

## Impact

- 代码：`plugin.ts`（search override 的 execute 接线，~5900-5976 行 seams 注入）、`src/search-authorized.ts`（seams 类型与遍历）、`src/search-js.ts`（cap 常量、jsGrep）；如选 worker 方案则新增受控 worker 模块。
- 行为：搜索期间 serve 进程对其他 RPC（session create、health、其他工具调用）保持响应；搜索可取消/超时。
- 发布：与 thought-level change 同车发布到 npm（版本升级、shasum/dist-tags 汇报、官方安装终验）。
