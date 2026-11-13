# 精确调用图（② 编译器前端）实施规划

> 目标读者：后续实现者（含 agent）。本文只决定「怎么做、先做什么、验收标准」，
> 不含实现细节代码；实测数据均在本仓库（114 个 `.ts`、1.3 MB）上跑出。

## 0. 实施状态（2026-11-13）

| 项 | 状态 |
|---|---|
| seam `CodeResolver` / `ResolvedCall` / `ResolveRequest` | ✅ 已落地（`packages/code-index/src/resolve.ts`） |
| TypeScript 适配器（进程内，自定义 host + `noLib`） | ✅ 已落地（`packages/code-index-tree-sitter/src/resolve/ts.ts`） |
| Python 适配器（子进程 worker：jedi 优先 + `ast` 回退） | ✅ 已落地（`src/resolve/python.ts` + `python/worker.py`） |
| 服务 `codeResolve` + 侧车缓存 `index/.arch-lens-resolve.json` | ✅ 已落地（`src/resolve/index.ts`） |
| 调用图链接入（精确边优先，L1/import 回退） | ✅ 后端链路已接（`sequence.ts` 的 `prefer='code'` 分支 + `callGraph` RPC） |
| UI 展示（「调用关系图」页签 + 徽章 + 讲解引用文案） | ✅ 已切精确边（`source: 'precise' \| 'imports'` 驱动徽章） |
| 方法级等待/进度条 | ✅ 等待秒表 + 超预算提示（`partial`）；进度条未做 |
| 方法级事实（🔬 图 / 追问 / 悬停下钻） | ✅ 已接入（`indexSummary({resolved})` + 5 处调用点） |
| Java 适配器 | ⏳ 未做（等需求） |

**运行期约束（踩过的坑）**：provider 里**不能 value-import** seam 新增的类。DSH 从源码
启动时 tsx 的 `paths` 会把 `@deepseek-ai/*` 解析到 harness 树上那份旧副本；新符号不存在
会让整行插件加载失败（`does not provide an export named 'CodeResolver'`）。服务因此本地
继承 cordis `Service`，seam 类型只做 type-only 引用。

## 1. 为什么做

现状是 tree-sitter 语法树 + 符号表（①，`symbols.ts`）：能解决别名/默认导入/
barrel/tsconfig 别名，但**没有类型**，所以这几类永远断链：

- `obj.method()`：不知道 `obj` 的类型，也就不知道方法属于谁；
- 接口实现分派、泛型、重载：静态语法层无解；
- 回调/高阶函数、DI 装配（`ctx.get('codeIndex')`）：语法层不可达。

② 的收益不是「边更多」，而是**边更准 + 粒度到符号**：可以拿到
「`A.run()` 调用 `B.launch()`」这样的 caller→callee 符号边，供方法级时序图、
hover 下钻、讲解证据使用；同时**删掉**语法层猜错的边。

本仓库实测（同一个仓库，两种解析器）：

| 指标 | ① tree-sitter + 符号表 | ② TS 编译器前端（spike） |
|---|---|---|
| 可解析调用点数 | 7283 条原始调用边 | 3459 个可解析签名 |
| 跨包边 | 20 条（含猜错） | 5 个包对（全部可追溯） |
| 同包边 | 被丢弃（包级图不需要） | 2440+769+160（可用于符号级图） |
| 结论 | 边多但精度未知 | 边少但每条都有声明来源 |

## 2. 成本实测（决定架构的关键）

同一份 114 文件 / 1.3 MB 的仓库，`ts.createProgram` + `getTypeChecker` + 遍历所有
调用点取 `getResolvedSignature`：

| 方案 | 载入 sourceFile | 耗时 |
|---|---|---|
| 默认 options（带 lib + node_modules 类型） | 702 | **44.8 s** |
| 自定义 host：只解析工作区模块 | 207 | **9.6 s** |
| 自定义 host + `noLib: true` | 114 | **2.0 s** |

结论：

1. **必须自定义 `CompilerHost.resolveModuleNames`**：相对路径与工作区包名解析到
   源码，其余一律返回 `undefined`（外部依赖不加载 `.d.ts`）。工作区内的符号解析
   不受影响——我们只关心仓库内部的调用边。
2. **`noLib: true` 是最大的一刀**（9.6 s → 2.0 s）。代价是内建类型（`Array.map`
   等）的调用解析不到，正好不是我们要的边。
3. 2 s / 1.3 MB 仍会随仓库线性增长：10 倍仓库约 15–20 s，**会顶穿现有 20 s 索引
   时间盒**。所以必须：按包分片 + 后台构建 + 结果落盘缓存。

## 3. 架构

```
tree-sitter 索引（全量、快，已有）             ← L0：实体/导入/调用点/导出
        ↓ CodeImport.bindings / exports        ← L1：符号表（已有）
        ↓
TS 编译器前端（按包、后台、可取消、可缓存）      ← L2：精确调用边（本文）
        ↓
调用图 / 方法级时序 / hover 下钻 / 讲解证据
```

- **新包 `packages/code-index-tsc`**：实现新的能力缝 `CodeResolver`
  （放在 `packages/code-index` 里，与 `CodeIndex` 并列），注册服务名 `codeResolve`。
  不替换 `codeIndex`：L0 仍是默认数据源，L2 是**增强**，失败即降级。
- **输入**：L0 的索引（包、文件、tsconfig 别名）+ 工作区根 + `AbortSignal`。
- **输出**：`ResolvedCall[]`：`{ fromFile, fromSymbol, toFile, toSymbol, line, kind }`
  以及 `ResolvedExport[]`（可选）。包级图由 `toFile` 归包得到，符号级图直接用。
- **存储**：`index/.arch-lens-resolve.json`，信封 `{ v: factsVersion, s: 2, data }`，
  按包存 `{ pkgId → { calls, builtAt } }`，支持单包失效（代码只改了 A 包就只重解 A）。

## 4. 关键决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 是否替换 L0 | 否，作为可选增强 | L0 快且跨语言；L2 只覆盖 TS |
| 是否用 LSP | 否 | 每语言一个 server、进程管理、冷启动；② 要的是进程内库 |
| 是否全仓库一个 Program | 否，按包建 | 单包 Program 只载入该包文件 + 依赖包入口，内存与耗时都可控 |
| 是否要完整类型检查 | 否 | 只要符号解析；`noLib` + `types: []` + 自定义 host |
| 外部依赖类型 | 不解析（返回 undefined） | 外部调用不在图里，加载它们的 `.d.ts` 是纯浪费 |
| 工作区包名解析 | 不依赖 node_modules 链接，用 L0 的 `packages/*/package.json` 合成 `paths` | 用户仓库未必装过依赖，也能解析跨包 import |
| 触发时机 | 后台预热 + 按需等待 | 打开学习台即后台跑；用户点「方法级」/下钻时若未就绪则等待（带进度） |
| 降级 | 超时 / 无 tsconfig / Program 失败 → 用 L1 结果 | 插件不能因为精确解析失败而不可用 |
| 取消 | `AbortSignal` 贯穿（RPC 取消、切换工作区） | 复用现有 generation-activity |

## 5. 里程碑与验收

**M0 · 可行性 spike（0.5 天）**
在 `code-index-tsc` 里落地自定义 host + 按包 Program，输出 `ResolvedCall[]`。
验收：本仓库 5 个包全部解析完成 ≤ 3 s；跨包边与手工抽查一致
（`backend → typert-protocol` 的 `Remote(...)` 装饰器与 `super(ctx, ...)` 必须出现）。

**M1 · seam + 缓存（1 天）**
`CodeResolver` 契约、服务注册、`index/.arch-lens-resolve.json` 读写与失效；
`refreshIndex` 同时清空 L2 缓存。
验收：二次打开命中缓存 ≤ 200 ms；改一个包只重解该包（日志可证）。

**M2 · 接入调用图（1–2 天）**
`buildSequenceFromCalls` 优先用 `ResolvedCall`（按 `toFile` 归包），无则回落 L1；
方法级时序图与 hover 下钻改用符号边。
验收：`sequence` 的 `source='code'` 消息可追溯到「符号 → 文件:行」；上下文行/
标签里出现真实方法名；关闭 L2 时行为与 ① 完全一致（回归测试）。

**M3 · 后台化与 UX（1 天）**
后台预热任务、进度事件、「精确解析中」徽章、失败降级提示（不弹错）。
验收：切换工作区不卡 UI；解析中打开图仍可用（显示 L1 数据 + 待精确徽章）。

**M4 · 多语言与收尾（可选）**
Java：`javaparser-symbol-solver`（JVM 子进程）；Python：`jedi`（Python 子进程）。
验收：各自有 spike 数据再决定是否纳入。

## 6. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 大仓库耗时超预算 | 首开慢 | 按包分片 + 后台 + 单包缓存；上限（如 60 s）后停止并保留已完成包 |
| `typescript` 体积（~9 MB） | 安装包变大 | 仅 TS 需要；provider 单独成包，按需挂载 |
| TS 版本漂移 | 解析行为变化 | 固定 provider 依赖的 TS 版本；与宿主 DSH 无关 |
| JS/JSX、装饰器、project references | 解析失败或漏边 | 先只支持 TS/TSX；`allowJs` 留作后续；引用项目按包各自建 Program |
| 内存峰值 | 大仓库 OOM | 单包 Program 用完即弃；不保留 AST |
| 与 L1 结果不一致 | 图抖动 | 明确优先级：L2 有则用 L2，同包边不回填；缓存带 schema 版本 |

## 7. 测试策略

- 单元：自定义 host 的模块解析（相对 / 工作区包 / 子路径 / 外部 → undefined）；
- 夹具工程（`tests/fixtures/tsc-workspace/`）：别名、barrel、默认导入、重载、
  泛型、接口实现、循环依赖；
- 快照：同一夹具的 `ResolvedCall[]` 与预期完全一致（顺序稳定）；
- 回归：关闭 L2 时，① 的所有用例保持通过；
- 性能门槛：夹具 ≤ 1 s，本仓库 ≤ 3 s（CI 里跳过大数据集，仅本地）。

## 8. 明确不做

- 不做类型检查/诊断（不实现 IDE 的「红波浪线」）；
- 不做 LSP、不做增量 watch（每次按 factsVersion 重建即可）；
- 不解析外部依赖内部调用（`node_modules` 里的边一律不入图）；
- 不支持 JS（后续视需求，`allowJs` 打开即可）。
