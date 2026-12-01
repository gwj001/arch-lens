# scripts · 脚本手册

本目录脚本只做 arch-lens 仓库的**维护动作**，不参与插件运行时。各脚本头部不再
内嵌说明（agent 懒加载），完整文档在此。

**执行方式**：先在 **arch-lens 项目根目录**（本 README 所在目录，即你 clone 本
仓库的位置）打开终端，下面的命令直接粘贴即可，无需替换任何内容。脚本以自身
位置为锚推算路径，不写死任何人本机地址；想从任意目录执行则把命令中的
`scripts\...` 换成脚本的绝对路径即可。

---

## toggle-arch-lens.ps1 — 启用 / 停用 arch-lens 插件

**什么时候用**：日常随时切换。研究代码时 `on`，平时 `off` 让 DSH 干净启动。

**行为**：只对 DSH web profile 的 `cordis.patch.yml` 做追加 / 变更——缺 arch-lens
行才补，已有则只翻转 `disabled`；**mcp-browser 及其它任何配置原样不动**。切换前
自动备份 `cordis.patch.yml.bak`。开关段带 `# >>>>>> arch-lens 开关段` 标记，脚本只
重写这一段。

**用法**（Windows，cmd 或 PowerShell 都行；在 arch-lens 项目根目录执行）：

```cmd
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\toggle-arch-lens.ps1 -Mode on
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\toggle-arch-lens.ps1 -Mode off
```

**用法**（macOS / Linux，需先装 PowerShell 7：`brew install --cask powershell`）：

```bash
pwsh -NoProfile -File scripts/toggle-arch-lens.ps1 -Mode on
pwsh -NoProfile -File scripts/toggle-arch-lens.ps1 -Mode off
```

**生效方式**：配置热生效；但浏览器端插件拉取发生在页面加载时——切换后**浏览器
Ctrl+F5 强刷**；若涉及后端（`arch-lens-backend-local` 首次挂载、typert 路由表），
或出现"切了没生效/怪报错"，**重启 `pnpm dsh web`** 兜底。机理：client bundle 的
rev 在服务启动时固定——产物变更后只刷新不会换发新 rev，需重启服务才会换。

**参数**：`-Mode on|off`（必填）；`-PatchFile`（可选，默认按平台解析 DSH 用户目录：
`$DSH_HOME` 环境变量优先，其次 Windows `%USERPROFILE%`、macOS/Linux `$HOME` 的
`~/.dsh`，即 `profiles\web\cordis.patch.yml`）。

**注意**：停用 ≠ 删除——junction、`ARCH-NOTES.md`、`index/` 缓存、已保存动态图
全保留，`on` 秒恢复；停用后旧标签页学习台 RPC 报错，Ctrl+F5 后消失，正常。

启用时脚本还会做**挂载体检**：三个包在 profile `node_modules` 缺位或缺 `lib/`
产物时给出黄字警告并指向 link-arch-lens（只提示不拦截）。

---

## link-arch-lens.ps1 — 挂载本地产物到 DSH profile

**什么时候用**：首次安装（README 安装第 2 步的自动化版）、harness/profile 重装
依赖之后、或 toggle 黄字警告"未挂载"时。

**作用**：把 `arch-lens-backend`、`client-arch-lens`、`code-index-tree-sitter`
三个包以 `link:` 依赖登记进 web profile 的 `package.json` 并执行 `pnpm add`
安装——产物落点在 `profiles/web/node_modules/@deepseek-ai/`（指向仓库本地构建，
非拷贝），`cordis.patch.yml` 里 `./node_modules/…` 行与裸包名都从这里解析。
**幂等**：spec 已一致时 pnpm 无变更；包缺 `lib/` 只警告不阻塞。

**用法**（在 arch-lens 项目根目录执行）：

```cmd
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\link-arch-lens.ps1
```

```bash
pwsh -NoProfile -File scripts/link-arch-lens.ps1
```

**参数**：`-ProfileDir`（可选，默认与 toggle 同优先级解析 `~/.dsh/profiles/web`）。

**生效方式**：脚本只负责登记 + 安装；完成后重启 `pnpm dsh web`。此后**前端**产物
变更只需浏览器 Ctrl+F5，**后端**产物变更才需要再重启。

**与 toggle 的分工**：本脚本管"包在不在"（profile 挂载），toggle 管"插件开不开"
（`cordis.patch.yml` 行与开关段）。两者互不重叠。

---

## upgrade-dsh.ps1 — DSH 升级后一键对齐基线

**什么时候用**：DSH **跨 minor 升级**（如 0.2 → 0.3）之后跑一次。同 minor 内的补丁/
预发布升级不用管——peer 范围已覆盖整条 minor 线，插件不会被停用。
判断信号：升级完 DSH 再启动，学习台打不开、报 `typert gateway: archLens/setSession:
active Service "archLens" is unavailable`——机器人图标还在（前端产物加载成功），但后端
插件行被 DSH 的兼容性判定 disable 了（启动日志里有一行
`dsh: disabling profile plugin row "arch-lens-backend-local": Plugin
@deepseek-ai/dsh-arch-lens-backend@… is incompatible with dsh …`）。

**原因**：DSH 启动时按插件 `package.json` 的 `engines.dsh`（没有则看
`@deepseek-ai/dsh*` 的 `peerDependencies` 范围）判定兼容性，不覆盖当前 DSH 版本
就整行停用。所以「升级 DSH」在插件侧 = 把编译期基线与 peer 范围对齐 + 重建产物。

**一键做的事**：

1. 解析目标 DSH 版本（`-DshVersion` > 本地 harness `package.json` > npm dist-tag）；
2. 从 harness 源码重抄 vendored `packages/typert-protocol/src`（协议随宿主演进；这个包
   **必须留在本 workspace 内**——typert 生成器只认「face 内」的协议包，换成 npm 依赖会
   直接构建失败 `publishes Remote artifacts but has no Remote method`），**并同步它的
   清单依赖**：把宿主 manifest 的 `dependencies`/`peerDependencies` 里 `workspace:*`
   映射成目标版本、把运行时用到的 peer（如 `@deepseek-ai/dsh-error`）降级为真实依赖。
   只抄 `src/` 不够——0.2.3 的协议新增了 `dsh-error` 与 `dsh-util-values` 两个导入，
   缺依赖会报 `Cannot find module`、`has no exported member`，并连带打穿客户端
   `RemoteFailure.message` 的类型；
3. 重写六处清单 + vendored 包的 `@deepseek-ai/*` 版本：`devDependencies` 固定到目标
   版本，`peerDependencies` 的 `@deepseek-ai/dsh*` 改成**整条 minor 线范围**
   （`>=0.2.0-0 <0.3.0-0` 这种）——DSH 兼容性判定读的就是这条，**0.2.x 内任何补丁/
   预发布升级都不会再停用插件，连脚本都不用重跑**，跨 minor 才需要重新对齐；
4. typert 生成器补丁按新版本改名，并同步 `pnpm-workspace.yaml` 的
   `patchedDependencies` 与 `minimumReleaseAgeExclude`；
5. `pnpm install` → `typecheck` → `build` → `test` → `peers check` → `check-contract`；
6. 调 `link-arch-lens.ps1` 重新挂载 profile（幂等）。

**脚本管不到、需要人工跟的部分**（升级后按官方 `docs/upgrade-guide/` 逐条核对）：

| 官方指引 | 对本仓库的影响 |
|---|---|
| `v0.2.3-alpha.2/react-19-client-runtime` | 客户端跑 React 19：`react`/`react-dom` → `^19.3.1`、`@types/react(-dom)` → `~19.3`（**脚本不自动改这两个包**，跨线升级时要手动改）；构建继续把 react 列为 external |
| `v0.2.3-alpha.2/client-packages-dynamic-plugins` | `ui-slots`/`ui-primitives`/`ui-dockkit` 变成 `immediately` 动态插件包；推荐按 `<包名>/client` 引用。本仓库只做 **type-only** 根导入，旧写法仍受支持，属"可现代化、非必须" |
| `v0.2.2-rc.2/client-module-metadata` | 新预设把 CSS 交给 renderer 安装、类名改为 `<hash>_<local>`；本仓库 bundle 仍自带 `<style data-plugin-css>` 注入（旧形态），**能正常显示**，但停用/热替换后样式残留到页面刷新 |
| `v0.2.3-alpha.1/node-24-22-3` | Node 门槛 24.22.3+ / 26.13.1+；`engines.node` 已收紧 |
| `v0.2.2-rc.3/cordis-loader-entry-validation` | profile 的 `cordis.patch.yml` 按 YAML 1.2 校验条目选项；本仓库由 `toggle-arch-lens.ps1` 写入的条目合法（`insert` 数组 + `id`/`name`/`config`/`disabled: false`），升级后可用 `dsh --dump-config` 复核无 `invalid entry options` |
| `v0.2.2-rc.3/profile-context-overlay-paths` | `ctx.profileContext.overlays` → `overlayPaths`；本仓库不读该字段，无影响 |
| `v0.2.2-rc.4/workspace-write-boundary-follows-root` | `workspace-write` 边界跟随 session 工作目录；本仓库只写工作区内 `index/`，无影响 |
| `v0.2.2-rc.2/package-export-cleanup` | 移除 7 个 `/brand` 等子路径；本仓库未使用 |
| `v0.2.2-rc.1/plugin-update-method`、`v0.2.3-alpha.2/bundle-row-package-selection` | 插件管理 API / bundle 行选包；本仓库用 profile patch 里**按路径**插入行，无影响 |

**升级后自检**（脚本全绿也要做）：

1. `dsh --dump-config`：确认没有 `invalid entry options` / `invalid config`，且
   `arch-lens-backend-local`、`ui-arch-lens-local`、`code-index-tree-sitter-local` 三行在；
2. 启动日志搜 `disabling profile plugin row`：不应出现 arch-lens 的三行；
3. 打开学习台：悬浮机器人能开、任一 Tab 能出图（说明 Remote 与 typert 路由都通）；
4. 后端 `@Remote` 方法集没变时 `check-contract` 应直接通过（它比对 client bundle 内联的方法表）。

**用法**（在 arch-lens 项目根目录执行）：

```cmd
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\upgrade-dsh.ps1
```

```bash
pwsh -NoProfile -File scripts/upgrade-dsh.ps1
```

**参数**：

- `-DshVersion <版本>`：目标 DSH 版本，例如 `0.2.3-alpha.3`；缺省自动解析
  （优先读本地 harness checkout，找不到才问 npm dist-tag）；
- `-HarnessDir <路径>`：DSH 源码目录；缺省依次 `$env:DSH_HARNESS_DIR`、本仓库同级
  `..\..\deepseek-harness`。找不到时不重抄 vendored 协议，只改版本号；
- `-ProfileDir <路径>`：DSH web profile 目录（同 link-arch-lens）；
- `-SkipInstall` / `-SkipBuild` / `-SkipTests`：跳过对应步骤；
- `-NoLink`：不重新挂载 profile（只想重建产物时用）。

**生效方式**：脚本结束后**重启 `pnpm dsh web`**——后端插件行在启动时按版本判定装载；
之后前端产物变更只需浏览器 Ctrl+F5。

**注意**：脚本以**本机已装的 pnpm** 为准；若仓库 `packageManager` 固定版本与本机
pnpm 不一致（corepack 会直接拒绝执行），脚本会自动加 `--pm-on-fail=ignore` 绕过。

---

## check-contract.cmd / check-contract.mjs — Remote 契约一致性校验

**什么时候用**：**改动过后端 `@Remote` 方法集（增/删/改名，含值结构变化）之后
必跑**，发布前跑一遍。

**作用**：对比 `packages/arch-lens-backend/src/index.ts` 的 `@Remote` 方法名与
**本仓库** `packages/client-arch-lens/lib/client.js`（浏览器 bundle 内联的
typert codec 表）是否一致，并抽查 `archLens_sequence` 结果 schema 是否带
`source` 字段。独立运行，**不需要 harness 路径**。

**退出码**：`0` = 同步（可放心继续）；非 `0` = 落后（LAG）/ 残留（STALE）。
**同步方式**：`pnpm build`（重新生成 typert 产物 + 内联它们的 client bundle），
然后重跑校验。重启 DSH 主服务后生效。

**用法**（双击脚本，或命令行）：

```cmd
check-contract.cmd
node scripts\check-contract.mjs
```

---

## gen-typert.mjs — 独立生成 typert 产物

**什么时候用**：需要**绕过 tsdown 集成**、单独重新生成后端的 typert 产物时
（平时 `pnpm build` 已包含该步骤，一般用不到）。

**作用**：直接在 `packages/arch-lens-backend/lib/` 写出
`typert.host.js` / `typert.host.d.ts`（含 remote-client 对）。

**用法**：

```bash
node scripts/gen-typert.mjs
```

---

## verify-dsh-web.cmd — 独立实例验证

**什么时候用**：改完 arch-lens 构建产物（`packages/*/lib`），想**不动主服务**、
先起一个独立实例冒烟验证。

**作用**：在独立端口（默认 3081，避开主服务 3080）前台启动 DSH Web，通过
`profiles/web` 补丁层加载本地 arch-lens 新产物。前台运行，**关闭窗口即停止**。

**用法**（harness 目录解析顺序：`argv > $DSH_HARNESS_DIR > 同级推断（本仓库
`..\..` 下的 deepseek-harness）> 报错`）：

```cmd
verify-dsh-web.cmd [port] [harnessDir]
:: 例：verify-dsh-web.cmd 3082
```

**验证步骤**：窗口出现 `dsh web: http://127.0.0.1:<port>` → 浏览器打开该地址 →
页面出现 🤖 悬浮机器人 = 插件加载成功 → 关窗停止 → 再重启你的主服务。
（注意：`--no-open`/浏览器交接行为与主实例相同；端口被占时先结束残留 node 进程。）