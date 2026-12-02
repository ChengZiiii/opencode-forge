# Design — fix-search-server-blocking

## Context

- 实测（隔离 v2.4.2 host，100 文件 20 目录，`archive/2026-12-02-search-server-stall/results/ab-fair-all-100f-20d-2026-12-01T19-32-19-370Z.json`，boundaryDisclosure：active registered execute RPC 探针，非完整 child runner）：Forge 搜索期间 server event loop 被独占——grep-no-match 5.295s、glob-no-match 1.272s、并行 wall 6.605s；并发 create 6.565s，grep-no-match 案例 create ECONNRESET；health RTT 由 ~1.5ms 劣化至数百 ms。native 同 fixture：并行 ~492ms、create ~58ms、health ~1.5ms。
- 根因：搜索全链路同步运行在 serve 主进程 event loop——`plugin.ts:5932` 每文件 `spawnSync(rg)`、`plugin.ts:5949` 每目录列表 `spawnSync(rg)`、`plugin.ts:5955-5965` 同步 FS（`readdirSync`/`lstatSync`/`realpathSync`/`openSync`/`readSync`/`fstatSync`）。
- 既有不变量（全部保留）：`src/search-authorized.ts` seams 注入（realpath/stat/list/read/assert/grep/glob/engine）；授权先于读取且 rg 只收 bytes 不收路径；read 前后 fstat/realpath 身份检查；输出 schema/limit/截断 notice/字典序 alias 去重/hidden/follow/ignore/`**/.git/**`；engine chain 与 `startupFailed` fallback 门。

## Goals / Non-Goals

Goals：搜索执行让出 server event loop；有界并发；可取消（AbortSignal）+ 超时；有界输出与读取；JS fallback regex CPU 预算或隔离；同一 fixture 上并发 create 在搜索未结束时返回。

Non-Goals：不加索引；不改 grep/glob 功能范围与输出契约；不放宽 fallback 门；不装第三方搜索依赖（竞品禁止）；不追求跨机绝对 ms 性能指标（验收为小样本 A/B 行为断言）。

## Decisions

- **D1 机制选择先探针后定（P1）**：候选 (a) 全 async——`fs/promises` + `spawn`/`execFile` 替换 sync seams；(b) 受控 worker（`worker_threads` 池，N 固定小值）承载遍历+spawn。探针在隔离 v2.4.2 host 上对比两者与现状的 event-loop RTT（搜索期间 health/create 探测）与 CPU 形态，用实测事实选型；禁止"应该可以"式编码。
- **D2 有界并发与让出**：固定小并发 cap（探针定具体值，非每文件无界并发），批间让出 event loop（`setImmediate`/`await` 边界）；engine 子进程随取消/超时 kill。
- **D3 取消与超时（无逃生口）**：host adapter 已提供 abort-signal getter，P2 探针验证真实传播（session/turn abort → 运行中搜索实际收到 signal）；接 AbortSignal 传播取消，超时仅为独立下界。无可用/未传播 signal 时不得降级为 timeout-only 替代，也不得声称取消语义已完成：必须实现 stop-the-blocker——停止派发新工作、终止搜索本体、kill 已 spawn 的 rg。取消/超时一律以 aborted/timeout 结果落定，绝不冒充 complete success 或以部分结果充当成功返回。
- **D4 有界读取与输出**：按 stat 实际大小读取（沿用 MAX_FILE_BYTES cap 与 skip 披露语义），不逐文件分配 oversized buffer；结果流式汇入既有 limit/截断管线，不无界堆积。
- **D5 JS fallback CPU 预算/隔离**：jsGrep 的 regex 在长内容/病态 pattern 下的同步 CPU 需预算（时间片检查+放弃并披露）或随 worker 方案隔离；具体按 P1 选型落地，语义不变（结果/披露格式照旧）。**P1 实测后收紧为 worker 隔离唯一分支**：预算分支只能在 regex 调用之间设界，单个病态 matchAll 仍可无限占环——这正是本 change 要消除的 stall 类，因此 worker 不可用/传输死亡/deadline 时**跳过该文件并披露**（同 oversized-skip 的可见披露契约），绝不在 server loop 上跑 regex。deadline 采用 recycle（杀 worker、下一文件重建），一个病态文件不能弄瞎整个搜索；每个跳过文件都有披露行，杜绝静默空洞结果。
- **D6 不变量保持验证**：read 前后身份检查、bytes-only、fallback 门在 async 化后逐条回归（现有单测 + 新增 cancel/permissions/link 回归）。
- **D7 进程级引擎门（review round 2 新增）**：所有 rg spawn（grep 与 glob seam）占用进程级共享 slot（上限 8），等待可被 signal 立即取消（不等无关搜索释放）；文件扫描并发为每 call 4 + 进程共享 32（`src/search-pool.ts`）。
- **D8 通知单通道（review round 2 新增）**：engine 披露（js worker 跳过/deadline）经 grep seam 第三参 onNotice 流入 walker 自身的 notice 集合，落在 engine footnote 之前——不存在写读不同数组的断连通道。
- **D9 门 slot 单一所有权（review round 3 新增）**：`engineSlots` 是空闲 slot 数；acquire 消费或排队，release 恰好一次自增并把空闲 slot **直接转移**给队首 waiter（转移即消费）——不变式 `engineSlots + 在持者 == 8` 每一时刻成立，杜绝 round-2 的 handoff 双加（释放后下一 acquire 永久 pend）。等待可被 signal 取消（"Search aborted while waiting for an engine slot"）。
- **D10 abort 独立结算（review round 3 新增）**：pending 权限 assert、drain 阶段、native delegate 全部与 abort race（每 call listener，own finally 清理）；abort 时 `limiter.stop()` 后再 drain，禁止为无关持有者等待；最后一次 realpath 检查与 read 之间补 `checkStopped`；aborted 永不伪成功。
- **D11 有界生产 + off-loop matcher（review round 3 新增，round 4 修正 matcher 失败语义）**：每 limiter 进程级 waiter 至多一个登记（flag 守卫，唤醒线性）；walker 生产窗口 `SCAN_QUEUE_WINDOW=8`——树未入队，walk 停驻等窗口（可 abort）；include-glob 与 ignore 规则经同一串行 matcher worker 批量求值（host 用自有 `strictGlobToRegExp`/`globToRegExp` 编译，仅 `(src, flags, subject)` 过界，无第二份 glob 实现可漂移）。**Round 4 修正：不存在任何 host 回退——matcher 抛错（如 worker 不可用）= 响亮查询错误向上传播，绝不折叠成包含未授权忽略路径的成功结果，绝不在 host 重跑用户 regex；全部规则按序流式分批（每消息 ≤512 tests、单一 in-flight），每条目仅保留各上下文最后命中的规则绝对序号（last-match-wins 与 host `ignored()` 逐位一致，N×R 不驻留）——不截断规则集、不过滤近似。**
- **D12 rg stdout 真流式解析（review round 3 新增，round 4 修正超长 event 机制）**：grep 带 `--max-count`（仅限匹配行数）；`createByteLineSplitter` 按字节切行（UTF-8 跨 chunk 安全、`flush()` 补尾行），≤64KiB 行内联解析；**round 4：超阈值行不再缓冲整行——原始字节流式经 `createRgJsonStream`（固定 in-flight 窗口 8、backlog 有界、child stdout 真 pause/resume 背压）送入 worker 的结构化 JSON 增量提取器（按结构位置识别 key，不依赖 rg 字段序、转义/`\uXXXX`/多字节跨 chunk 安全），增量捕获 `rgParseLine` 同形结果（line_number/absolute_offset/lines.text 前 2001 units 或 lines.bytes 解码 8KiB cap/前 100 个 submatch），任意 event 大小内存有界；全程不整存单个 event、不 host `JSON.parse` 兜底，worker 失败=响亮查询错误；死 stream 供给报 "rg stream lost"；finish 必须等全静默（in-flight=0、backlog 空、final feed 已派发）才能收行——backlog 中的 final feed 晚于 Promise.all 快照派发会导致静默丢行（组合回归实测），endStream 恰好一次，未 endStream 即 finish 响亮报错**；流式模式不整存 stdout——73,377,910B event（1,400,001B 单行，real rg 15.2.0 实测；`--max-columns` 不约束 `--json` event 大小）不再超 64MiB 守卫（无流式消费方时守卫保留）。
- **D13 worker 串行任务（review round 3 新增）**：一个 engine 同时只跑一个任务（grep/rgparse/match 同一 promise 链）；deadline 从**任务实际开跑**起算（排队时间不计），超时 recycle 只影响当任任务——无辜排队任务在新 worker 上照常完成（probe 7 实测：slow 20ms deadline 跳过，innocent 10000ms 出结果）。

## Risks / Trade-offs

- [async spawn 每文件进程开销高于 sync] → 探针实测对比；必要时降频 spawn 粒度（不改语义的批处理）而非放宽行为。
- [worker 传输字节成本（拷贝/transfer）] → 探针实测；cap 内固定池，不做动态无界扩池。
- [P2 探针发现 signal 未真实传播] → 升级为 stop-the-blocker 机制决策（禁止 timeout-only 替代、禁止声称取消完成）；真实 host 已有 signal getter，预期探到真传播。
- [async 化引入身份检查窗口变化] → 前后 fstat/realpath 检查保持在 async read 两端，回归覆盖。

## Migration Plan

单仓库单插件发布；随 thought-level change 同车 npm 升版发布（版本升、registry 未占用校验、shasum/dist-tags 汇报、官方安装终验、旧缓存隔离改名、单加载确认、本机=用户版本、用户重启确认）。回滚 = 回退版本安装。

## Open Questions

无（P1/P2 探针结论落地为 tasks 1.x 的实测记录，不改变本 design 的边界）。

## Probe Evidence & Reference Sources (tasks 1.1-1.3, recorded 2026-12-02)

全部探针与驱动在 workspace `archive/2026-12-02-search-fix-probes/`（九轴隔离含 HOME/USERPROFILE；node:http 驱动；每 case ≤20s、总预算 90s、finally 清理自启进程）。

**P1 机制选择（results/p1-mech-2026-12-01T20-20-08-046Z.json，host appVersion 2.4.2，100 文件/20 目录 fixture）**：

- 现状 sync：grep-no-match wall 5247ms；并行 grep+glob wall 7268ms，期间并发 create 失败（F0 复现，task 1.3）。
- 候选 (a) 全 async（fs/promises + async spawn）：grep-no-match wall 4954ms、create RTT 7.12ms、health p50 1.56ms、0 fail；many-hit 2458ms create 6.12ms；glob 74.58ms create 5.95ms——server 全程可用。
- 候选 (b) worker 承载遍历：与 (a) 同级可用性，但传输/生命周期成本更高、收益不增 → **D1 选 (a)**：全 async + setImmediate 让出。
- jsGrep 预算 vs 隔离：worker 臂 8MB 病态 regex contained（create 6.6ms，health p50 1.34ms）；同 regex on-loop 臂 create 被占 1201ms（health p50 543ms）——**D5 定为 worker_threads 隔离**（预算无法约束单次 matchAll）。

**P2 取消传播（results/p2-signal-2026-12-01T20-22-39-892Z.json，真实 turn + 假 provider 强制 grep tool_call）**：

- invocation keys：[sessionID, agent, messageID, id, progress, signal]；signal descriptor = getter（enumerable+configurable），v1 `abort` 属性缺席——官方 adapter 惰性 getter（bundle 偏移 180584456：`get signal(){return y(),C}`，C=AbortSignal.any([S,H.signal])，首读才挂 stop 监听）。
- 断言全真：interrupt 接受 → abort 送达运行中的 search 417ms → wrapper 1ms 内停止 → 418ms 落定 "aborted"（绝无 success body）→ abort 后 health 0.84ms。

**参考源（只读源码，不安装、不从 README 断言；克隆存于 workspace archive/2026-12-02-search-fix-probes/reference-upstream/）**：

- 官方 v2.4.2 `core/ripgrep.ts`（host exe bundle 内）+ plugin promise adapter signal getter（偏移 180584456）：signal getter 语义、rg bytes-via-stdin 协议参照。
- github.com/dhaern/better-opencode-tools @ be8182ae2983858a053b5193f2853da94102df91（packages/bettergrep、betterglob）：借鉴**模式**——rg 子进程 async 化与 per-call deadline-kill、结果行数限界、启动失败（ENOENT 系）显式降级门；其 Worker/池化与缓存路径未采纳（依赖/打包形态不兼容本仓库 bundle 约束）。
- github.com/thetechpanda/opencode-readchuck @ 2f7d6f3c22f1f32781fa3112f68b743029299f5f：借鉴**模式**——读取前后的身份/大小复验（stat→read→re-stat）与按实际大小分配 buffer；其 readchunk 协议与 stream 语义未采纳。
- **License/NOTICE 结论：未直接拷贝任何竞品代码（pattern 级借鉴 + 本仓库自有实现），无需 NOTICE 文件**；如后续引入逐字片段须回填 NOTICE 并复核双方 license。

**Review round 2（reviewer findings → 修复 + repro tests，全部落地于 tests/search-async.test.mjs）**：pool job 结算/拒绝、gate waiter 单唤醒、全局 gate 可取消、rg 缺失仍走 worker（grep seam 恒定义）、worker 失败禁同步 regex 回退（skip+披露）、deadline recycle、通知单通道、glob spawn 入 gate、权限 assert 晚到读取防、globalIgnore 委托 abort 门、readBounded 短读循环+增长超 cap 哨兵+收缩报错、rg kill 升级（SIGKILL 兜底）、config 读取 off-loop（fs/promises）、rg --json 行级流式解析并按 limit 限界（保字典序 best rows）。
