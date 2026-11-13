/**
 * Shared doc/LLM plumbing for the Arch Lens backend: the bounded index
 * summary, the streaming `llmText` call (usage accounting + live status),
 * the structured seq/interaction induction, and the seq induction prompt.
 * Doc generation (V1 chapter write path) lives in docchapter.ts; the old
 * zero-LLM assembly chain (docbuild.ts) and its doc-target helpers were
 * removed with it — docs land per-chapter as `*.generated.md` there.
 * @module @deepseek-ai/dsh-arch-lens-backend/src/docsgen
 */

import type { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmRuntime, ReasoningEffortId, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { CodeIndexResult, ResolvedCall } from '@deepseek-ai/dsh-code-index'
import { CACHE_DIR } from './cache-dir.ts'
import { readFactVersion, readVersionedCache } from './fact-cache.ts'
import { writeFigure } from './figures.ts'
import { workspaceRelative } from './paths.ts'
import { importEdges } from './mermaid.ts'
import { preciseCallsIf } from './precise.ts'
import { normalizeUsage, recordLlmCall } from './llm-stats.ts'
import { ABORTED_MESSAGE, beginGenerationStage, endGenerationStage, generationSignal, reportGeneration, tailPreview } from './abort.ts'

/** Method-level summary bounds: per-class methods (6), per-package classes
 * with methods (6), total call edges (120) — detail without blowup. */
const MAX_SUMMARY_CALLS = 120

/** Cache file names for structured figure data (sequence/events). */
const SEQ_CACHE = '.arch-lens-sequence'
const EVENTS_CACHE = '.arch-lens-events'

/** Keep cache file names filesystem-safe (language + method level). */
function cacheName(base: string, language: string, methods = false): string {
  const safe = language.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return `${CACHE_DIR}/${base}-${safe === '' ? 'default' : safe}${methods ? '-methods' : ''}.json`
}

/**
 * Accounting kinds that prefer the LOWEST advertised reasoning effort.
 * Doc-chapter prose is a bounded structured-output task: measured runs burned
 * 3K–9K hidden reasoning tokens per ~500-token chapter and the thinking
 * chain dominated wall time (≈18 min for one 7-chapter round). Figure kinds
 * keep the adapter default until the quality tradeoff is measured.
 */
const LOW_EFFORT_KINDS: ReadonlySet<string> = new Set(['docs'])

/** The route's advertised reasoning capability (detached shape, testable). */
export interface ReasoningCapability {
  /** Supported efforts in adapter-preferred display order. */
  efforts: readonly { id: ReasoningEffortId; name: string }[]
  /** Adapter-configured default materialized when callers omit an effort. */
  defaultEffort?: ReasoningEffortId
}

/**
 * Pick the cheapest reasoning effort worth proposing for a bounded
 * structured-output call. ONLY ids advertised by the route are eligible:
 * dsh-llm rejects unsupported efforts before provider I/O (no clamping, no
 * aliasing), so proposing anything off-list would fail the whole call.
 * @param reasoning - the route's capability (`resolveModelInfo(...).reasoning`),
 * or undefined when the route exposes none.
 * @returns the effort id to propose, or undefined to keep the adapter
 * default (no capability / empty list / the cheapest IS the default).
 */
export function lowestReasoningEffort(reasoning: ReasoningCapability | undefined): ReasoningEffortId | undefined {
  if (reasoning === undefined || reasoning.efforts.length === 0) return undefined
  const named = reasoning.efforts.find(effort => /^(none|minimal|low|最低|低)$/i.test(effort.name.trim()))
  const picked = named ?? reasoning.efforts[0]
  if (picked === undefined) return undefined
  if (reasoning.defaultEffort !== undefined && picked.id === reasoning.defaultEffort) return undefined
  return picked.id
}

/**
 * Bilingual revision preamble for prior-draft incremental regeneration
 * (comprehension-spine phase 1). Injected BEFORE a chain's own prompt so the
 * model treats the stale cache as a draft to revise against fresh facts
 * instead of regenerating from scratch — smaller task, smaller prompt, more
 * stable output. The chain's own output-format contract still follows
 * verbatim, so parsing is unchanged. The prior is a SHAPE HINT only; the new
 * facts stay the single source of truth (this is what keeps old errors from
 * anchoring: anything the facts no longer support must be dropped, and the
 * doc-chapter hallucination gate re-checks the result anyway).
 * @param language - role language.
 * @returns the preamble text (ends with a blank line).
 */
export function priorRevisionPreamble(language: string): string {
  if (language === 'English') {
    return 'A PREVIOUS VERSION of this artifact (generated against OLDER facts) is given below as a prior draft. '
      + 'The facts have changed. Revise the prior draft against the NEW facts that follow:\n'
      + '- Keep the structure, wording and content that the new facts still support.\n'
      + '- Change only what contradicts the new facts.\n'
      + '- DELETE anything the new facts no longer contain — never keep stale names.\n'
      + '- Add what the new facts introduce and the prior draft missed.\n'
      + 'The prior draft is a shape hint, NOT a source of truth; the facts below are authoritative.\n\n'
  }
  return '下方给出一份「上一版」产物（依据更早的事实生成）作为先前稿。事实已经更新，请依据随后的【新事实】修订上一版：\n'
    + '- 保留新事实仍然支撑的结构、措辞与内容；\n'
    + '- 只修改与新事实相矛盾的部分；\n'
    + '- 删除新事实中已不存在的内容，绝不保留过时名称；\n'
    + '- 可以补充新事实引入、而上一版遗漏的内容。\n'
    + '上一版只是形态参考，不是事实来源；新事实才是唯一依据。\n\n'
}

/**
 * The AUTHORITATIVE sequence / interaction cache file names, exported for the
 * figure registry (`figures.ts`): consumers must never re-spell cache names.
 * @param language - role language.
 * @param methods - 🔬 method-level variant.
 * @returns the CACHE_DIR-relative cache file name.
 */
export function seqCacheName(language: string, methods = false): string {
  return cacheName(SEQ_CACHE, language, methods)
}

/** See `seqCacheName`. @param language - role language. @param methods - method-level variant. @returns the cache file name. */
export function eventsCacheName(language: string, methods = false): string {
  return cacheName(EVENTS_CACHE, language, methods)
}

/** Field selection for the bounded index summary (方案 B：按需裁剪摘要). */
export interface IndexSummaryOptions {
  /** Only include these package ids (unknown ids are skipped). */
  packages?: readonly string[]
  /** Per-package fields to include; each defaults to true. */
  fields?: { deps?: boolean; entities?: boolean; entryFiles?: boolean }
  /** METHOD-level detail (🔬 方法级 switch, opt-in per figure): include
   * class children (method names) and the real call edges with file:line.
   * NEVER enabled on the shared profile summary — method facts multiply
   * tokens, so they are assembled only for the figure that asked. */
  methods?: boolean
  /** Compiler-resolved call edges (`codeResolve`). When present they REPLACE
   * the syntax-level `index.calls` in the method-level edge block: both
   * endpoints are declaration files, so the model cites real symbol chains
   * instead of name-matched guesses. Callers pass this only in method-level
   * mode; without it the summary stays exactly as before. */
  resolved?: readonly ResolvedCall[]
  /** Max packages included (default 60). */
  maxPackages?: number
  /** Max deps listed per package (default 6). */
  maxDeps?: number
}

/**
 * Bounded summary lines of the code index for prompts (shared with flow.ts
 * and analysis.ts). Each caller picks only the fields its task needs —
 * e.g. core selection never reads edges, so it drops the `deps` field.
 * With `methods: true` the summary also lists per-class method names and a
 * capped block of real call edges (`from → to（file:line）`) — the fact
 * source for method-level figures.
 * @param index - code index result.
 * @param options - field / package / bound selection.
 * @returns the summary lines.
 */
export function indexSummary(index: CodeIndexResult, options: IndexSummaryOptions = {}): string {
  const wanted = options.packages === undefined ? undefined : new Set(options.packages)
  const depsOn = options.fields?.deps !== false
  const entitiesOn = options.fields?.entities !== false
  const entryOn = options.fields?.entryFiles !== false
  const maxPackages = options.maxPackages ?? 60
  const maxDeps = options.maxDeps ?? 6
  const lines: string[] = []
  for (const pkg of index.packages) {
    if (lines.length >= maxPackages) break
    if (wanted !== undefined && !wanted.has(pkg.id)) continue
    const parts: string[] = [`- ${pkg.id}（${pkg.language}）`]
    if (depsOn) parts.push(`依赖: ${pkg.deps.slice(0, maxDeps).join(', ') || '无'}`)
    if (entitiesOn) {
      const entities = pkg.entities.filter(e => e.kind !== 'method' && e.kind !== 'field').slice(0, 8).map(e => e.name)
      parts.push(`顶层实体: ${entities.join(', ') || '无'}`)
      if (options.methods === true) {
        // Per-class method names (capped): the method-level fact base.
        const methodLines: string[] = []
        for (const entity of pkg.entities) {
          if (entity.kind === 'class' && Array.isArray(entity.children)) {
            const methods = entity.children
              .filter(child => child.kind === 'method' || child.kind === 'function')
              .slice(0, 6)
              .map(child => child.name)
            if (methods.length > 0) methodLines.push(`${entity.name}{${methods.join(', ')}}`)
            if (methodLines.length >= 6) break
          }
        }
        if (methodLines.length > 0) parts.push(`方法: ${methodLines.join('；')}`)
      }
    }
    if (entryOn) parts.push(`入口: ${pkg.entryFiles.slice(0, 2).join(', ') || '无'}`)
    lines.push(parts.join('；'))
  }
  if (options.methods === true) {
    // Real call edges with caller file:line — the method-level chain facts.
    // Paths are workspace-relative; the absolute root is stated once in the
    // section header so no per-path absolute prefix leaks into the prompt.
    // Compiler-resolved edges win when the caller supplied them: they name the
    // declaration that actually runs (aliases, barrels, re-exports resolved).
    const precise = options.resolved !== undefined && options.resolved.length > 0 ? options.resolved : undefined
    const edges = precise !== undefined
      // Deduplicate by symbol pair: one call site per (caller → callee) pair is
      // enough fact for the model, and a hot helper called from 40 places would
      // otherwise eat the whole 120-edge budget with the same line repeated.
      ? ((): string[] => {
          const seen = new Set<string>()
          const out: string[] = []
          for (const call of precise) {
            const pair = `${call.fromSymbol ?? '?'} → ${call.toSymbol ?? call.toFile}`
            if (seen.has(pair)) continue
            seen.add(pair)
            out.push(`- ${pair}（${workspaceRelative(index.root, call.fromFile)}${call.line !== undefined ? `:${call.line}` : ''}）`)
            if (out.length >= MAX_SUMMARY_CALLS) break
          }
          return out
        })()
      : (index.calls ?? [])
        .filter(edge => edge.from !== undefined && edge.from !== '')
        .slice(0, MAX_SUMMARY_CALLS)
        .map(edge => `- ${edge.from} → ${edge.to}（${workspaceRelative(index.root, edge.fromFile)}${edge.line !== undefined ? `:${edge.line}` : ''}）`)
    if (edges.length > 0) {
      lines.push('')
      lines.push(precise !== undefined
        ? `真实调用边（方法级，编译器解析到声明；路径相对工作区根 ${index.root}）:`
        : `真实调用边（方法级，含调用点文件行号；路径相对工作区根 ${index.root}）:`)
      lines.push(...edges)
    }
  }
  return lines.join('\n')
}

/**
 * Verify one streamed chunk of a direct provider call: a provider that ends
 * the stream with an error finish (missing credential, quota, transport,
 * routing rejection…) must surface as that error, never as a truncated or
 * empty result the caller mistakes for a model answer. Extracted so every
 * direct call site (this module's llmText, summarize.ts, progress.ts,
 * concept.ts) reports provider failures identically.
 * @param chunk - one chunk of the provider stream.
 * @throws Error carrying the provider failure message, or `ABORTED_MESSAGE`.
 */
export function assertStreamChunk(chunk: StreamChunk): void {
  if (chunk.type !== 'finish') return
  if (chunk.reason.kind === 'error' && chunk.reason.failure !== undefined) {
    throw new Error(`llm call failed: ${chunk.reason.failure.message}`)
  }
  if (chunk.reason.kind === 'aborted') throw new Error(ABORTED_MESSAGE)
}

/**
 * One LLM generation call with the standard config contract (shared with
 * flow.ts). The output cap is optional: omitted, the request inherits the
 * adapter's Config-owned default maxTokens instead of a local literal.
 * Every call is recorded in the workspace's LLM usage accounting (see
 * llm-stats.ts; the ledger is keyed by ROOT, so concurrent workspaces never
 * mix numbers). An optional AbortSignal cancels the provider stream promptly
 * (the「⏹ 终止」button); an aborted call throws `ABORTED_MESSAGE` and is not
 * recorded.
 * @param ctx - host context carrying llm and agentDefaultModel services.
 * @param root - absolute workspace root the call is attributed to (per-root
 *   ledger; the resolved root of the chain that owns this generation).
 * @param prompt - the full prompt text.
 * @param sessionId - session whose id identifies this call to the provider.
 *   Routes that bill or reject per conversation require it (the opencode
 *   route answers an unidentified request with 400 MissingSessionID), so
 *   every host-side arch-lens generation passes the desk's target session.
 * @param temperature - sampling temperature.
 * @param maxTokens - optional output cap.
 * @param kind - accounting kind for llm-stats.ts.
 * @param signal - optional cancellation for this call.
 * @returns the model output text.
 */
export async function llmText(
  ctx: Context,
  root: string,
  sessionId: SessionId | null,
  prompt: string,
  temperature: number,
  maxTokens?: number,
  kind = 'llm',
  signal?: AbortSignal,
): Promise<string> {
  const llm = ctx.get('llm') as LlmRuntime | undefined
  const defaultModel = ctx.get('agentDefaultModel') as
    | { currentSelection(): { provider: string; model: string } }
    | undefined
  if (llm === undefined || defaultModel === undefined) throw new Error('llm or agentDefaultModel service missing')
  const selection = defaultModel.currentSelection()
  // Bounded kinds propose the cheapest advertised reasoning effort; the probe
  // is advisory (a lookup failure keeps the adapter default, never blocks).
  let reasoningEffort: ReasoningEffortId | undefined
  if (LOW_EFFORT_KINDS.has(kind)) {
    try {
      const info = await llm.resolveModelInfo(selection.provider, selection.model, signal)
      reasoningEffort = lowestReasoningEffort(info.reasoning)
    } catch {
      reasoningEffort = undefined
    }
  }
  const prepared = await llm.prepareCall({
    provider: selection.provider, model: selection.model, temperature,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }, signal)
  const cfg = prepared.config
  const started = Date.now()
  let out = ''
  let usage: TokenUsage | undefined
  const chunkTypes = new Map<string, number>()
  let finishInfo = ''
  // ⚙️ live generation status: report stage + streamed output (reasoning tail
  // while the model thinks, then the text tail) so the panel can show the
  // LLM working on the figure.
  beginGenerationStage(signal, `LLM：${kind}`)
  let textTail = ''
  let reasoningTail = ''
  try {
    for await (const chunk of prepared.stream({
      provider: cfg.provider, model: cfg.model,
      ...(cfg.reasoningEffort === undefined ? {} : { reasoningEffort: cfg.reasoningEffort }),
      ...(cfg.temperature === undefined ? {} : { temperature: cfg.temperature }),
      ...(cfg.maxTokens === undefined ? {} : { maxTokens: cfg.maxTokens }),
      ...(cfg.stop === undefined ? {} : { stop: cfg.stop }),
      ...(sessionId === null ? {} : { sessionId }),
      ...(signal === undefined ? {} : { signal }),
      messages: [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })],
    })) {
      if (signal?.aborted === true) throw new Error(ABORTED_MESSAGE)
      chunkTypes.set(chunk.type, (chunkTypes.get(chunk.type) ?? 0) + 1)
      if (chunk.type === 'text-delta') {
        out += chunk.text
        textTail = tailPreview(textTail, chunk.text)
        reportGeneration(signal, out.length, textTail)
      } else if (chunk.type === 'reasoning-delta') {
        reasoningTail = tailPreview(reasoningTail, chunk.text)
        reportGeneration(signal, out.length, `🧠 ${reasoningTail}`)
      }
      if (chunk.type === 'usage') usage = chunk.usage
      if (chunk.type === 'finish') {
        finishInfo = JSON.stringify(chunk.reason)
        // An error finish (missing credential, quota, transport…) must surface
        // as a real error, never as a misleading "empty text" result.
        assertStreamChunk(chunk)
      }
    }
    if (signal?.aborted === true) throw new Error(ABORTED_MESSAGE)
  } finally {
    endGenerationStage(signal)
  }
  const text = out.trim()
  if (text === '') {
    console.warn(
      `[arch-lens] llmText returned empty text (provider=${cfg.provider}, model=${cfg.model}, ` +
        `temperature=${cfg.temperature}, maxTokens=${cfg.maxTokens ?? 'default'}) ` +
        `chunks=${JSON.stringify([...chunkTypes])} finish=${finishInfo} — ` +
        'output budget may have been fully consumed by reasoning',
    )
  }
  recordLlmCall(root, kind, prompt, text, Date.now() - started, normalizeUsage(usage))
  return text
}

/**
 * Build the LLM induction prompt for the main-flow sequence figure: the
 * project-core main flow, entry → core loop → key capabilities → output.
 * The main line is pinned by name: entry packages (with entry files) start
 * the flow and the most-imported packages (in-degree over source imports)
 * form the core it must pass through. Every from/to must be a real package
 * id from the index summary (the anti-fabrication clause), so the figure
 * stays code-grounded.
 * @param index - code index result.
 * @param language - output language.
 * @param summary - the summary lines to embed (entity-level by default,
 *   method-level when the 🔬 switch is on — callers choose the granularity).
 * @returns the prompt text.
 */
export function seqInductionPrompt(index: CodeIndexResult, language: string, summary?: string): string {
  return `你是代码时序分析师。根据项目摘要归纳【项目核心】的一次典型主流程的调用顺序。\n${seqInductionRules(index, language, summary)}`
}

/** The sequence-induction RULE block (constraints + JSON contract + summary),
 * WITHOUT the role/instruction header. Split out so the session-figure
 * prompt can carry exactly ONE role statement (the shared header previously
 * duplicated the role and the mission for seq). */
export function seqInductionRules(index: CodeIndexResult, language: string, summary?: string): string {
  const entryIds = index.packages.filter(pkg => pkg.entryFiles.length > 0).slice(0, 8).map(pkg => pkg.id)
  const inDegree = new Map<string, number>()
  for (const targets of importEdges(index).values()) {
    for (const target of targets) inDegree.set(target, (inDegree.get(target) ?? 0) + 1)
  }
  const coreIds = [...inDegree.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id]) => id)
  const line = entryIds.length > 0 && coreIds.length > 0
    ? `主线约束：主线必须从这些入口包之一出发：${entryIds.join('、')}；并必须经过这些被依赖最多的核心包：${coreIds.join('、')}。其余包只能作为主线的前置/后续步骤出现；禁止以客户端 UI 包或测试包作为主线起点。\n`
    : ''
  return `输出语言：${language}。\n`
    + line
    + `结构要求：从入口包开始 → 核心循环/驱动（被依赖最多的包）→ 关键能力（工具/存储/LLM/会话等）→ 输出/回复结束；共 10-16 条。\n`
    + `硬性约束：每条消息的 "from" / "to" 只能是摘要中列出的包 id；"label" 写短动宾短语或「调用 xxx()」；只依据摘要事实，禁止编造摘要中不存在的包、机制或数据关系。\n`
    + `严格输出 JSON 数组：[{ "from": "...", "to": "...", "label": "..." }]，不要其他内容。\n\n${summary ?? indexSummary(index, { fields: { deps: false } })}`
}

/**
 * Structured figure data for the sequence/interaction tabs, generated by LLM
 * from the code index and cached per language.
 * @param ctx - host context.
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param sessionId - session whose id identifies the call to the provider.
 * @param index - code index result.
 * @param language - role language.
 * @param kind - 'seq' or 'interaction'.
 * @param sandboxPolicy - session-scoped policy for the cache write.
 * @param methodLevel - 🔬 方法级: feed the method-level summary (methods +
 *   real call edges with file:line) instead of the entity-level one.
 * @param prior - prior-draft messages/events from a STALE cache (phase 1):
 *   non-empty ⇒ the induction revises the draft instead of starting blank.
 * @returns the parsed structured data, or an error.
 */
export async function writeStructuredCache(
  ctx: Context,
  fs: FileSystem,
  root: string,
  sessionId: SessionId | null,
  index: CodeIndexResult,
  language: string,
  kind: 'seq' | 'interaction',
  sandboxPolicy?: SandboxExecutionPolicy,
  methodLevel = false,
  prior: unknown[] | null = null,
): Promise<unknown[] | { error: string }> {
  try {
    // Method-level prompts cite compiler-resolved chains when the resolver is
    // available; entity-level prompts never pay for it (precision is opt-in).
    const resolved = await preciseCallsIf(ctx, fs, index, methodLevel, sandboxPolicy)
    const summary = indexSummary(index, { fields: { deps: false }, methods: methodLevel, ...(resolved === undefined ? {} : { resolved }) })
    const basePrompt = kind === 'seq'
      ? seqInductionPrompt(index, language, summary)
      : `你是代码交互分析师。根据项目摘要归纳这个项目的【核心事件流】。\n`
        + `输出语言：${language}。\n`
        + `粒度要求：事件应是项目运作的核心事件流大类（如：事实构建、AI 图生成、缓存读写、进度通知、结果持久化），禁止把每个具体功能/remote 方法/接口拆成独立事件，同类调用合并为一条。\n`
        + `每条事件必须写明「消费结果」：note 里说明消费者收到该事件/数据后执行什么动作、产生什么可观察效果（如"前端据此刷新时序图缓存"）。\n`
        + `严格输出 JSON 数组：[{ "event": "...", "mode": "emit|waterfall|parallel|serial", "producers": ["..."], "consumers": ["..."], "note": "..." }]（5-8 条），不要其他内容。\n\n${summary}`
    const prompt = prior !== null && prior.length > 0
      ? priorRevisionPreamble(language) + `【上一版】\n${JSON.stringify(prior)}\n\n${basePrompt}`
      : basePrompt
    const text = await llmText(ctx, root, sessionId, prompt, 0.3, undefined, kind === 'seq' ? 'seq' : 'events', generationSignal(root))
    const start = text.indexOf('[')
    const end = text.lastIndexOf(']')
    if (start < 0 || end <= start) return { error: 'structured generation returned no JSON array' }
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown[]
    if (!Array.isArray(parsed) || parsed.length === 0) return { error: 'structured generation returned an empty array' }
    const factsVersion = await readFactVersion(fs, root)
    // 统一写入口 + 统一 seq 形态：写侧一律 { source, messages } 对象（裸数组
    // 兼容读保留在 readSeqCache，不迁移磁盘）；interaction 仍是事件数组。
    const data = kind === 'seq' ? { source: 'flow' as const, messages: parsed } : parsed
    await writeFigure(fs, root, kind, language, factsVersion, data, { methods: methodLevel, policy: sandboxPolicy })
    return parsed
  } catch (error) {
    return { error: `structured cache failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * Read the structured figure cache for a language, if present.
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param language - role language.
 * @param kind - 'seq' or 'interaction'.
 * @returns the cached array, or null.
 */
export async function readStructuredCache(
  fs: FileSystem,
  root: string,
  language: string,
  kind: 'seq' | 'interaction',
  methods = false,
): Promise<unknown[] | null> {
  try {
    const target = await fs.resolve(cacheName(kind === 'seq' ? SEQ_CACHE : EVENTS_CACHE, language, methods), { cwd: root })
    const factsVersion = await readFactVersion(fs, root)
    const parsed = await readVersionedCache<unknown>(fs, target, factsVersion)
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}
