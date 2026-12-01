# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与
[语义化版本](https://semver.org/lang/zh-CN/)（预发布期以 `-rc.N` 递增）。

> **精简说明**：本文件只保留「用户可感知的变更 / 破坏与迁移 / 删除裁定及理由」；
> 精简前的逐条完整记录（含测试明细与实现细节）已固化在 git 历史——全文最后一版见
> commit `0b10706` 的 `CHANGELOG.md`（`git show 0b10706:CHANGELOG.md`）。

## [Unreleased]

### Added
- **精确调用解析（编译器前端）能力缝 `codeResolve` + TypeScript / Python 适配器**：
  - seam 定义在 `@deepseek-ai/dsh-code-index`（`CodeResolver` / `ResolvedCall` /
    `ResolveRequest`），实现为 provider 里的 `codeResolve` 服务，**按语言挂适配器**：
    TypeScript 走进程内编译器（自定义 `CompilerHost` 只解析工作区模块 + `noLib`，
    本仓库 114 文件约 2 s；默认配置要 44.8 s），Python 走 `python/worker.py` 子进程
    （jedi 优先，未装 jedi 时回退 stdlib `ast`，无第三方依赖也能跑）；
  - 输出是**符号级**调用边（`fromSymbol → toSymbol` + 双方文件 + 行号），精度覆盖
    别名/默认导入/barrel/重导出/tsconfig 别名，以及 `new`/构造器；
  - 结果按 `factsVersion` 落盘到 `index/.arch-lens-resolve.json`（`{v,s,data}` 信封，
    schema 版本 + 单请求去重），未知版本不读不写；适配器缺失/超时/异常一律降级为
    语法层结果，绝不阻塞学习台；
  - 调用图链（`prefer='code'`）优先用精确边，无精确边时回落 L1 符号表，再回落
    import 引用视图；**「调用关系图」页签**同样优先精确边（按包聚合、边标签带被调
    符号，如「调用 Remote, TypertRemoteService」），徽章区分「🎯 精确调用图（编译器
    解析）」与「🔍 import 引用边」，讲解引用文案随 `source` 切换；首次解析有带秒表
    的等待态，超出预算时提示「当前展示已解析的部分」（`partial` 标记）。
  - 运行期注意：provider **不能** value-import seam 的新类（DSH 从源码启动时 tsx 的
    `paths` 会把 `@deepseek-ai/*` 解析到 harness 旧副本，缺符号会让整行插件装不起来），
    因此服务本地继承 cordis `Service`，seam 类型仅作 type-only 引用。
  - **方法级（🔬）事实也走精确边**：`indexSummary` 新增可选 `resolved`，在方法级模式下
    用编译器解析的 `符号 → 符号（file:line）` 替换名字匹配的调用边（按符号对去重，
    预算仍为 120 条，体积 +6% 但每条都指向真实声明）；接入点：`writeStructuredCache`
    （时序/事件归纳）、`core` 核心包选择、`flow` 流程归纳、`followup` 追问、以及
    `buildFigurePrompt` / 悬停下钻 `buildDynamicFigurePrompt`。实体级路径不付这份开销。
  - `preciseCalls` 抽到独立模块 `precise.ts`（避免 `sequence → docsgen` 循环依赖），
    并新增 `preciseCallsIf` 便捷入口（仅方法级才解析）。
- `scripts/upgrade-dsh.ps1`：**DSH 升级后一键对齐基线**。一条命令完成
  「解析目标版本 → 重抄 vendored typert-protocol → 重写五处清单（dev 固定版本 /
  peer 改 `^<版本>`）→ 同步 typert 生成器补丁与 `pnpm-workspace.yaml` →
  install / typecheck / build / test / peers check / check-contract → 重新挂载
  profile」；用法见 [scripts/scripts.md](scripts/scripts.md)。
- **代码索引的符号表层（轻量 binder，纯语法、零新依赖）**：tree-sitter 侧新增
  `CodeImport.bindings`（默认导入 / 别名 / 命名空间）与 `CodePackage.exports`
  （本地导出 + `export { x } from` / `export *` / `export * as ns` 全部重导出形式），
  索引结果新增 tsconfig `paths` 别名；backend 侧新增 `symbols.ts` 统一解析
  「本地名 → 模块 → 文件 → 重导出链 → 包」。**调用链路与依赖图都改走这一层**，
  修复了此前会断链的四类常见写法：
  - `import { launch as go }` 后调 `go()`（别名导入，旧实现按原名匹配，必断）；
  - `import Foo from './x'` 后调 `Foo()`（默认导入，旧实现压根没抽）；
  - barrel 文件 `export { x } from './impl'` / `export * from`（旧实现只到模块，不追链）；
  - `import { x } from '@/lib/x'`（tsconfig paths 别名，旧实现当外部包丢弃）。

### Changed
- **编译期基线迁移到 DSH 0.2.3-alpha.3**（cordis `4.2.0-alpha.2`）：`scripts/upgrade-dsh.ps1`
  一条命令完成，本次同时补上三处 0.2.3 的新要求：
  - vendored typert-protocol 的**清单依赖**也要跟随源码同步（0.2.3 的协议新依赖
    `@deepseek-ai/dsh-error` 与 `@deepseek-ai/dsh-util-values`，只抄 `src/` 会让类型检查
    报缺模块、并连带打穿客户端 `RemoteFailure.message`）；脚本现在把 host manifest 的
    `dependencies`/`peerDependencies` 的 `workspace:*` 映射成目标版本，运行时用到的 peer
    降级为真实依赖；
  - typert 生成器新增发布校验：发布 Remote 的包 `files` 必须含
    `lib/typert.remote-client.d.ts.map`（后端已补）；
  - 客户端运行在 **React 19**：peer/dev 升到 `react`/`react-dom` `^19.3.1`、
    `@types/react`/`@types/react-dom` `~19.3`（构建仍把 react 列为 external）；
  - `engines.node` 收紧为 `^24.22.3 || >=26.13.1`（0.2.3-alpha.1 起的硬门槛）。
  peer 范围不变（`>=0.2.0-0 <0.3.0-0`），0.2.x 内后续升级不再需要重跑脚本。
- **编译期基线迁移到 DSH 0.2.2-alpha.3**（cordis `4.0.6-alpha.2`、schemastery
  `3.18.6-alpha.2`）；`peerDependencies` 的 `@deepseek-ai/dsh-llm` 改为**整条 minor 线
  范围** `>=0.2.0-0 <0.3.0-0`——DSH 启动的兼容性判定读这条，所以 **0.2.x 内任何补丁/
  预发布升级都不会再停用插件，也不用改仓库**；只有跨 minor（0.3）才需要重新对齐。
- **索引磁盘缓存加 schema 版本**（信封 `{ v, s, data }`，当前 `s=2`）：旧缓存（无 `s`）
  一律视为 miss 并自动重建，避免升级后仍读到没有符号表字段的旧索引。
- vendored `dsh-typert-protocol` 重抄自 harness `0.2.2-alpha.3`（resource 声明改为
  `field | resolve` 二选一，新增 `TypertResourceResolveInput`）。

### Fixed
- **「架构概览」静态图在重扫后空白**：静态页原来只认 `core` 缓存，而核心包选择只由
  `🤖 AI 生成 / 🔁 全量重建` 写入（读/写分离 D2 下读路径从不生成），所以重新扫描后
  `index/` 里没有 `.arch-lens-core-*.json` → `overviewFigure` 返回 null → 只剩一行
  「暂无数据」（早前只补了空态文案，见下方该条）。现在读路径在无匹配 core 缓存时用
  **扫描事实的确定性规则兜底** `ruleCoreFromGraph`：≤25 个包全取（工作区本身就是核心
  流），更大的工作区按扫描依赖度取前 25，按图形顺序返回；零 LLM、零 I/O、**不落盘**
  （不把规则选择固化成缓存），徽章标 `🧭 规则兜底（零 LLM）`，`source:'flow'` 的 AI
  选择仍可覆盖。依赖/ER 页（`mermaidCore`）同样兜底，`readCore` 的只读契约与
  `read-only.spec` 不变；空态只剩「扫描结果里一个包都没有」这一种。
- **Windows 上索引路径未相对化**（`discover.relPath` 只规范化了 root 一侧）：fs 服务给出
  的 display path 用反斜杠、调用方传的 root 用正斜杠，前缀比对必然失败 → 索引里每个文件的
  `entity.file` / `imports.from` / `entryFiles` 都保留成 `D:/…` 绝对路径，进而让精确解析把
  `join(root, file)` 拼成非法路径、**一条调用边都解析不出来**（`index/.arch-lens-resolve.json`
  里就是 `calls: []`）。现在两侧都规范化并按 `root + /` 边界比对；`workspaceFilesOf` 会把历史
  绝对路径索引归一成相对，TS 适配器与 Python worker 也对绝对入参做了防御。
- 「架构概览」静态图在重扫后为空时，空态文案说明原因（AI 选出的核心包被清空）与恢复动作，
  不再只显示通用的「暂无数据」。
- 升级 DSH 到 `0.2.2-alpha.3` 后学习台打不开、报
  `typert gateway: archLens/setSession: active Service "archLens" is unavailable`：
  后端插件行因 peer 版本不覆盖新宿主，在 profile 启动时被 DSH 停用
  （启动日志：`disabling profile plugin row "arch-lens-backend-local"`）。

## [0.1.0] - 2026-09-07

### Added
- **「📄 一键生成文档」V1 章节管线（重做回归，替代早前的开关式下线）**：host 侧按认知
  主干顺序串行生成 7 章（目录 / 概念 / 依赖 / 时序 / 流程 / ER / 交互），每章独立 LLM
  调用、独立版本化信封缓存、独立失败重试：
  - **同一份事实快照同时喂 prompt 与零 LLM 幻觉门禁**：拦截编造的带 scope 包名（给最近
    真包建议）、不存在的文件路径、调用边表中的虚构/反向边；违规退回恰好一轮修复，仍不过
    关的章节带 ⚠️ 落地但**不写缓存**（下次重试）；
  - **图驱动章节是纯消费者**：概念/时序/流程/交互四章缺图即跳过并提示先补图，从不暗中
    触发出图（一次点击的费用面完全确定）；依赖/ER/目录三章只靠代码事实即可写；
  - **落地与复用**：每章独立写 `docs/architecture-<章>.generated.md`（带 `.generated`
    后缀，永不覆盖手写文档），正文后附零 LLM 的「## 图示」一节（从对应图缓存确定性渲染）；
    版本化缓存与图缓存同一套 `factsVersion` 机制——代码没变时重复点击只补缺、只重试
    失败章（幂等）。
- **V2 演进清单（记录后续方向，非本次实现）**：① 每章细粒度 `deps` 失效（已落地，见
  Changed）；② 提示词编辑器接入文档风格（当前章节 prompt 内置）；③ 逐章 diff/合并的
  落盘交互（当前直接覆盖）；④ `withDescriptions` 图说明作为章节可选增强；⑤ 隔离会话
  生成选项（当前宿主直连，不进会话历史）；⑥ 裸标识符/短名实体白名单校验（V1 已知放行
  面）；⑦ 图驱动章节缺图时可选"顺手补图"模式；⑧（探讨中）**章节来源演进——全图讲解
  版本化**：讲解回答埋令牌、宿主捕获落版本信封（deps=该图 deps，图失效连带讲解失效），
  章节优先消费新鲜讲解（零二次 LLM），缺失回落宿主直连；把出文档成本摊进学习时间；
  ⑨ docs 类调用思考档下调/并行化（⑨已落地下调，见 Changed；并行化与⑧正交可叠加）
- `scripts/toggle-arch-lens.ps1`：DSH profile 挂载开关（on/off 重写 cordis.patch.yml，
  自动备份、保留无关行）；`scripts/scripts.md` 脚本手册；`pnpm typecheck:tests` 收编
  测试类型检查（vitest 只转译不查类型，此前 tests 从不被 tsc 审查）

### Changed
- **图与章节生成顺序重排为认知序**（设计备忘 `docs/design-comprehension-spine.md`）：
  图 = 职责（词汇表）→ 概念 → 核心（主角）→ 时序 → 流程×2 → 交互；章节 = 目录 → 概念
  → 依赖 → 时序 → 流程 → ER → 交互。缓存文件名与失效只认文件名不认顺序，重排仅改
  生成顺序，消除"词汇表没建、图提示词先造句"的历史错位。
- **过期缓存降级为「先前稿」的增量修订链**：代码变动后章节/时序/交互/流程/核心/概念
  六条归纳链不再整篇重写——旧产物作为底稿喂回，只修订与新事实不符的部分（更快、更稳，
  门禁照常复审防"旧错误锚定"）。逃生门不变：🔁 全量重建（force）永远跳过 prior；章节
  侧删除信封文件即同时移除缓存与 prior。
- **`requires` 信封账 + 级联失效**：章节信封记录其消费的图缓存种类；图**就地重生**
  （事实版本未变）时级联失效嵌入它的章节信封，杜绝"新鲜缓存服务过时正文"。
- **级联语境**：上游结论作为事实段注入下游章节——主干核心包进 ER/目录章、黄金路径
  （时序消息序列）进流程/交互章，照受幻觉门禁复核；消费即依赖（注入即扩 `requires`，
  账实相符）；黄金路径触及的实体同步注入 ER 章。
- **讲解版本化（学习过的章节，文档白得）**：学习桌六入口的讲解按文档语体撰写并落章节
  信封（deps 随对应图失效）；一键生成时新鲜且过门禁的讲解**零二次 LLM** 直接落地，
  过期/缺失/违规一律回落宿主直连链。
- **章节细粒度包依赖（V2①，替代"任何代码变动使全部章节失效"的粗粒度）**：章节事实块
  与信封 `deps` 同源收窄（时序→消息端点包、交互→事件∪黄金路径包、依赖→核心 ids、
  ER→实体所属包∪核心），无关包变动只**重盖章保留**正文；正文引用的真实包一律并入
  `deps`（确定性防欠失效兜底）。
- **文档声称 → 合成**：概念树 doc 阶段只认文档明写的「概念层级」节逐字提取（零 LLM）；
  声称类文档（design/overview/architecture 等中英关键词）的标题大纲作【文档声称】注入
  概念树与架构概览归纳（预期非结论、代码事实为准），声称存在即跳过共享档案；概念/
  流程/时序三链统一排除 `README.md`（使用目录≠架构声称；其链接的图文档作为额外候选
  显式加入，doc 能力不丢）。
- **流程图 n×n 交叉视角修正**：文档声称的流程只锚定**实体×事件**一格，实体×管道走共享
  档案 pipeline 投影（零额外 LLM）、方法级走各自归纳——不再所有格子渲染同一张 doc 图。
- **docs 类调用思考档下调**：一键文档的 LLM 调用提案路由广告的最低思考档（实测思考
  token 占墙钟约九成）；探测失败回落默认、绝不阻塞；图类保留默认档。
- **旧「一键生成文档」零 LLM 组装链整体删除（非屏蔽）**：`docbuild.ts`、单节 RPC、
  `DOCS_FEATURE_OFF` 开关一并移除——模板正文达不到可交付质量是当年下线裁定，V1 章节
  管线回归后该链无存在意义。笔记系 `NOTES_FEATURE_OFF` 维持退役（裁定：会话记录即笔记）。
- **职责事实 LEGACY 兜底移除**：出图职责段唯一来源为 host 侧磁盘态，客户端不再填洞
  （双数据路径归一）。
- **编译期依赖解耦本机 DSH checkout**：harness `paths` 换 npm `@deepseek-ai/*` 固定
  版本线（运行时仍由宿主 external 提供，不产生双份实例）。
- **⚡ LLM 用量账本按工作区隔离**：账本从进程级单例改为按 workspace root 键控——此前
  任一工作区查用量都会把**混合了所有工作区**的快照写进自己的账本文件。会话驱动的调用按
  回答会话 cwd 归账（与图缓存写入同一解析规则），无法归属的调用一律不记。迁移：隔离前
  的旧文件可能含混合历史，按文件归属原样折叠、不回溯拆分；干净起点 = 删除
  `index/.arch-lens-llm-stats.json`（gitignored）。
- **⚡ 面板「🔬 全部开启 / 全部关闭」语义打通**：一次统一翻转三个粒度状态源（时序
  `methodLevels` / 流程 `flowView` / 交互 `eventsView`，各自持久化，与各 tab 自己的
  开关同源），聚合态按钮高亮 + 切换提示；**不重拉当前图**——开关是「下次」的粒度（重新
  进入页签 / 重新扫描 / AI 生成 / 追问重画时按新粒度取数，读缓存零 LLM），默认实体级。

### Fixed
- **浮动面板「放大/缩小」改为调整窗口尺寸**：右下角/边缘可拖拽拉伸，按钮按比例调窗口大小；内容保持自然尺寸重排（原为内容 CSS 缩放，放大后文字与图溢出窗口）。
- **「⏹ 终止」停不下来修复**：会话驱动生成以 `queue` 排队，而平台 cancel 只停当前回合、队列 FIFO 续跑——终止后进入 20s「武装窗口」自动续掐每个续跑回合直到排空，会话忙碌期间新的图/讲解请求拒绝入队并提示（原可无限堆积，停止后仍逐条继续执行）。
- **🎨 动态出图场景按工作区隔离**：场景内存表此前是进程级 `Map<figureId>`，A 工作区画的
  图会出现在 B 工作区的面板与场景列表里（内存读取优先于按 root 的磁盘路径）。现按 root
  嵌套键控（`Map<root, Map<figureId>>`），`dynamic-N` 内存 id 也不再跨工作区碰撞；暂存
  槽从单槽改为按 figId 注册（场景归属在暂存时确定），两个工作区并发出图不再互相踩掉
  暂存（此前后画的会顶掉先暂存的槽，导致先画的图丢失捕获）。磁盘保存路径本就按 root
  隔离，不受影响。
- **讲解暂存与会话图缓存同样按会话/工作区隔离**：讲解暂存（notePending）此前是进程级
  单槽——任一会话暂存讲解后，另一会话再暂存即顶掉前者，先暂存会话的回答丢失讲解信封
  捕获与用量归账；现按会话 id 键控（带 30 分钟 TTL）。一次工作区的重新扫描此前会清掉
  **所有**工作区的内存图缓存（`graphCaches.clear()`），现只失效本 root。其余状态经全量
  审计确认本就按 root/figId 键控（图暂存、生成活动、追问中断、索引/文档 in-flight），
  各 tab 图的磁盘缓存读写始终按 root 隔离。
- 宿主漂移导致的 client bot 编译断裂（改消费结构性镜像，运行时行为不变）；typert 边界
  分析要求的 wire 类型外移（`DocChapter*Outcome` 迁入公共 `./types`）。
- mermaid 渲染三连：dense 多子图互相压叠（nodeSpacing/rankSpacing 放宽至 110/170）、
  节点/子图文字被裁（foreignObject overflow 放开）、最右子图框右缘外文字不可见（根视口
  overflow 放开）。
- 重扫收尾墓碑清扫：物理删除 `index/` 下无版本封套、任何读写路径都够不到的缓存残留
  （用户资产与受管墓碑不动）。
- 编辑器里 tests 对 `@deepseek-ai/*` 的误报红（tests 纳入 tsconfig 项目后消除）。

## [0.1.0-rc.5] - 2026-08-27

### Added
- 讲解按钮族扩展：追问重画对话框与动态出图动作行新增「🗣 AI 讲解」；同会话同图源脏检（不重复发全文）
- 学习进度实时徽章（`已讲解 N/M · x%`，零 LLM 纯算术，讲解回合结束即刷新）；缓存命中时提示生成时间与强刷指引
- 「💾 保存当前图（锁定图号）」旁新增讲解入口；已保存图支持回看/删除
- 一键生成文档：正文零 LLM 的图缓存组装 + 缺图按需补建 + 可选 `withDescriptions` 批量图说明
- 「⏹ 停止」：per-root AbortController 挂到全部 LLM 调用点，真中断
- ⚡ LLM 用量面板：本工作区账本（累计 + 最近明细，provider 实数优先）

### Changed
- 学习进度总结并入版本信封缓存：重扫后旧总结不再误发
- LLM 统计改为以文件为账本（进程重启历史不丢、折叠加性、写入前防覆盖）
- mermaid flowchart 全局 basis→linear + 加宽间距；调用关系图平行边合并（×N）与双向 `<-->` 归一
- 子图 hover 几何命中 + 浮动按钮 150ms 宽限（遮挡不再干扰）
- 概念树节点文字按框宽截断 + 悬停全文；画布宽随实际层级自适应

### Fixed
- 流程图边标签/曲线遮挡节点文字
- 「⚡ 变动更新」在手动重扫后早退（看似无反应）
- 讲解队列手动清空后脏检引用失同步

## [0.1.0-rc.1] - 2026-08（初始整合）

### Added
- pnpm workspace 五包骨架：typert-protocol（vendored）/ code-index（能力缝）/
  code-index-tree-sitter（TS·Python·Java 离线解析）/ arch-lens-backend / client-arch-lens
- 8 Tab 学习台：⚡ 总览 · 概念树 · 时序 · 流程图 · 交互 · 依赖 · ER · 目录
- 事实脊柱：`factsVersion` + `{v, deps, data}` 版本信封 + 图注册表统一写路径 + 两段式级联失效
- 文档优先链、共享分析档案（冷启动两次串行 LLM）、会话图生成（figId 协议）、
  动态下钻/自定义出图/追问重画、笔记管线（去重/截断/上限）
