/**
 * Core-flow package selection for the Arch Lens backend: pick the packages
 * that form the project's core flow. The LLM selects ids from the index
 * summary (validated against the index — unknown ids are dropped); a
 * deterministic fallback (entry packages plus their source-import neighbors,
 * depth 1) covers LLM failure so the figure never renders empty. Edges are
 * derived by rules elsewhere (mermaid.ts importEdges); this module owns only
 * the selection and its provenance.
 * @module @deepseek-ai/dsh-arch-lens-backend/src/core
 */

import type { Context } from '@deepseek-ai/cordis'
import { debug } from './log.ts'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CodeIndexResult } from '@deepseek-ai/dsh-code-index'
import { CACHE_DIR } from './cache-dir.ts'
import { readFactVersion, readStalePrior, readVersionedCache } from './fact-cache.ts'
import { writeFigure } from './figures.ts'
import type { ArchLensCoreGraph, ArchLensGraph } from './types.ts'
import { importEdges } from './mermaid.ts'
import { preciseCallsIf } from './precise.ts'
import { indexSummary, llmText } from './docsgen.ts'
import { ensureAnalysisProfile } from './analysis.ts'
import { generationSignal } from './abort.ts'

/** Cache file base name; the role language is appended (sanitized). */
const CORE_FILE_BASE = '.arch-lens-core'

/** Keep cache file names filesystem-safe (language + method level). */
function cacheName(language: string, methods = false): string {
  const safe = language.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return `${CACHE_DIR}/${CORE_FILE_BASE}-${safe === '' ? 'default' : safe}${methods ? '-methods' : ''}.json`
}

/**
 * The AUTHORITATIVE core cache file name, exported for the figure registry
 * (`figures.ts`): consumers must never re-spell cache names.
 * @param language - role language.
 * @param methods - 🔬 method-level variant.
 * @returns the CACHE_DIR-relative cache file name.
 */
export function coreCacheName(language: string, methods = false): string {
  return cacheName(language, methods)
}

/** LLM selection bounds: small enough to read, large enough to be a graph. */
const MIN_CORE = 4
const MAX_CORE = 25

/** Validate and bound the LLM's id list against the indexed packages. */
function validateIds(index: CodeIndexResult, raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const known = new Set(index.packages.map(pkg => pkg.id))
  const ids: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    if (!known.has(item)) continue
    if (ids.includes(item)) continue
    ids.push(item)
    if (ids.length >= MAX_CORE) break
  }
  return ids
}

/** Deterministic fallback: entry packages plus their import neighbors (depth 1). */
function fallbackIds(index: CodeIndexResult): string[] {
  const picked = new Set(index.packages.filter(pkg => pkg.entryFiles.length > 0).map(pkg => pkg.id))
  const edges = importEdges(index)
  for (const [from, tos] of edges) {
    if (picked.has(from)) for (const to of tos) picked.add(to)
    if (tos.some(to => picked.has(to))) picked.add(from)
  }
  return [...picked]
}

/** Pull the `{ "core": [...] }` object out of a model answer, tolerating prose. */
function extractCoreJson(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return (parsed as Record<string, unknown>).core
  } catch {
    return undefined
  }
}

/** LLM pick: return the ids the model selects from the index summary.
 * `priorIds` (phase 1) seeds revision with the stale selection — validateIds
 * drops anything the new index no longer contains, so anchoring is bounded. */
async function llmPick(ctx: Context, index: CodeIndexResult, sessionId: SessionId | null, language: string, signal?: AbortSignal, methods = false, priorIds: readonly string[] = []): Promise<string[]> {
  const resolved = await preciseCallsIf(ctx, ctx.fs, index, methods)
  const priorLine = priorIds.length > 0
    ? `上一版核心包（依据旧事实选出，仅作参照：保留仍成立的、删去摘要中已不存在的、补上新事实需要的）：${priorIds.join('、')}\n`
    : ''
  const prompt = `你是代码架构分析师。以下是某项目的代码索引摘要（包 id / 语言 / 顶层实体 / 入口文件${methods ? '/方法/真实调用边' : ''}）。\n`
    + `请从摘要中选出构成这个项目核心流程的 ${MIN_CORE}-${MAX_CORE} 个核心包 id（如启动、请求处理、主循环涉及的关键包）。\n`
    + priorLine
    + `只能使用摘要中出现的包 id，不要编造。\n`
    + `输出语言：${language}。\n`
    + `严格按以下格式输出，不要输出其他内容：\n`
    + `{"core": ["id1", "id2", ...]}\n\n`
    + `项目摘要：\n${indexSummary(index, { fields: { deps: false }, methods, ...(resolved === undefined ? {} : { resolved }) })}`
  const out = await llmText(ctx, index.root, sessionId, prompt, 0.3, undefined, 'core', signal)
  return validateIds(index, extractCoreJson(out))
}

/** Provenance of the READ-path rule fallback, surfaced as the figure's `ref`. */
export const RULE_CORE_REF = '规则兜底：工作区自身的扫描事实（≤25 个包全取；更大的工作区按扫描依赖度取 25 个），零 LLM、不落盘'

/**
 * Deterministic core selection from the SCAN GRAPH — the "静态" side of the
 * 架构概览 / 依赖图 read path. Pure rule, zero LLM, zero I/O, NEVER written
 * back: it only projects facts the rescan already produced, so a freshly
 * rescanned workspace has a figure before any generation runs (D2 keeps
 * holding for generation — readCore still refuses stale caches and no read
 * path may call an LLM or persist a selection).
 *
 * Rule: a workspace of at most MAX_CORE packages IS its own core flow; a
 * larger one takes the best-connected packages by scan-edge degree (ties keep
 * graph order), returned in graph order so the figure is stable.
 * @param graph - scanned workspace graph.
 * @returns the rule selection, or null when the scan found no package.
 */
export function ruleCoreFromGraph(graph: ArchLensGraph): ArchLensCoreGraph | null {
  const ids = graph.nodes.map(node => node.id)
  if (ids.length === 0) return null
  if (ids.length <= MAX_CORE) return { ids, source: 'curated', ref: RULE_CORE_REF }
  const degree = new Map<string, number>()
  for (const edge of graph.edges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1)
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1)
  }
  const picked = new Set([...ids].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0)).slice(0, MAX_CORE))
  return { ids: ids.filter(id => picked.has(id)), source: 'curated', ref: RULE_CORE_REF }
}

/**
 * READ-ONLY core selection: serve the versioned cache when its facts version
 * matches; null when absent/stale. NEVER generates (no profile, no LLM pick,
 * no cache write) — generation is owned by the write paths (AI 生成 /
 * regenerate). Callers that render a figure may fall back to
 * `ruleCoreFromGraph` (pure rule over scan facts, still zero LLM and no
 * write), which is what makes 架构概览 non-empty right after a rescan.
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param language - role language (cache key).
 * @param methods - 🔬 方法级 cache variant.
 * @returns the cached selection, or null when no matching cache exists.
 */
export async function readCore(
  fs: FileSystem,
  root: string,
  language: string,
  methods = false,
): Promise<ArchLensCoreGraph | null> {
  const cacheTarget = await fs.resolve(cacheName(language, methods), { cwd: root }).catch(() => null)
  if (cacheTarget === null) return null
  const factsVersion = await readFactVersion(fs, root)
  const cached = await readVersionedCache<ArchLensCoreGraph>(fs, cacheTarget, factsVersion)
  if (cached !== null && typeof cached === 'object' && Array.isArray(cached.ids) && (cached.source === 'flow' || cached.source === 'curated')) {
    debug(`[arch-lens] core: served from cache (read-only, lang=${language})`)
    return cached
  }
  return null
}

/**
 * The full core-selection chain: cache → LLM pick (validated) → deterministic
 * fallback. `force` bypasses the cache and rebuilds the selection facts.
 * WRITE path only: reads happen through readCore().
 * @param ctx - host context.
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param sessionId - session whose id identifies the LLM calls of this chain
 *   to the provider.
 * @param index - code index result.
 * @param language - role language.
 * @param force - regenerate even when cached.
 * @returns the core selection, or an error result.
 */
export async function coreGraph(
  ctx: Context,
  fs: FileSystem,
  root: string,
  sessionId: SessionId | null,
  index: CodeIndexResult,
  language: string,
  force: boolean,
  sandboxPolicy?: SandboxExecutionPolicy,
  methods = false,
): Promise<ArchLensCoreGraph | { error: string }> {
  const cacheTarget = await fs.resolve(cacheName(language, methods), { cwd: root }).catch(() => null)
  const factsVersion = await readFactVersion(fs, root)
  if (!force && cacheTarget !== null) {
    const cached = await readVersionedCache<ArchLensCoreGraph>(fs, cacheTarget, factsVersion)
    if (cached !== null && typeof cached === 'object' && Array.isArray(cached.ids) && (cached.source === 'flow' || cached.source === 'curated')) {
      debug(`[arch-lens] core: served from cache (lang=${language}${methods ? ', method-level' : ''})`)
      return cached
    }
  }
  // 统一写入口：核心子图依赖所选核心包（deps = result.ids，规则在 figureDeps）。
  const writeCache = async (result: ArchLensCoreGraph): Promise<void> => {
    await writeFigure(fs, root, 'core', language, factsVersion, result, { methods, policy: sandboxPolicy })
  }
  // 小仓库（包数 < MIN_CORE）：「请选 4-25 个核心包」对只有 1-3 个包的仓库
  // 无意义——profile/LLM 永远凑不齐 4 个，只能落到下方『确定性兜底』，而那个
  // 分支有意不写缓存（多包场景下次重试 LLM 更有价值），于是只读侧
  // readCore() 永远读空 → 架构概览/依赖图 static 空白。小仓库里整个仓库
  // 就是核心流：确定性选取全部包并落缓存（source 'curated'），generateAll
  // 之后只读概览立即可读。大仓库（≥ MIN_CORE）不受影响，原链不变。
  const totalPackages = index.packages.length
  if (totalPackages > 0 && totalPackages < MIN_CORE) {
    const allIds = index.packages.map(pkg => pkg.id)
    debug(`[arch-lens] core: small workspace (${totalPackages} package${totalPackages === 1 ? '' : 's'}) — all packages as the core`)
    const result: ArchLensCoreGraph = { ids: allIds, source: 'curated', ref: 'small workspace: every package forms the core flow' }
    await writeCache(result)
    return result
  }
  if (totalPackages === 0) {
    return { error: 'core selection failed: the code index contains no packages' }
  }
  // Stage: shared analysis profile ids (validated the same way as the pick)
  // — consumed BEFORE the chain-own LLM pick, AFTER the cache. Skipped in
  // method-level mode (the shared profile is entity-level by design).
  if (!methods) {
    const profile = await ensureAnalysisProfile(ctx, fs, root, sessionId, index, language, sandboxPolicy)
    const profileIds = validateIds(index, profile.coreIds)
    if (profileIds.length >= MIN_CORE) {
      debug('[arch-lens] core: shared analysis profile')
      const result: ArchLensCoreGraph = { ids: profileIds, source: 'flow' }
      await writeCache(result)
      return result
    }
  }
  // LLM pick first: validated ids, source 'flow' (non-authoritative).
  // Phase 1 prior draft: a stale selection seeds revision (force skips it —
  // 🔁 全量重建 stays the clean escape hatch).
  let priorIds: readonly string[] = []
  if (!force && cacheTarget !== null) {
    const stale = await readStalePrior<ArchLensCoreGraph>(fs, cacheTarget, factsVersion)
    if (stale !== null && typeof stale === 'object' && Array.isArray(stale.ids)) priorIds = stale.ids.filter((id): id is string => typeof id === 'string')
  }
  let ids: string[] = []
  try {
    ids = await llmPick(ctx, index, sessionId, language, generationSignal(root), methods, priorIds)
  } catch (error) {
    console.warn(`[arch-lens] core: LLM pick failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (ids.length >= MIN_CORE) {
    const result: ArchLensCoreGraph = { ids, source: 'flow' }
    await writeCache(result)
    return result
  }
  // Deterministic fallback: entry packages + import neighbors. Not cached —
  // the next non-forced read retries the LLM instead of freezing on rules.
  debug('[arch-lens] core: LLM pick empty or too small — using deterministic fallback')
  const fallback = fallbackIds(index)
  if (fallback.length === 0) return { error: 'core selection failed: no entry packages in the index' }
  return { ids: fallback, source: 'curated', ref: 'entry packages plus their source-import neighbors' }
}
