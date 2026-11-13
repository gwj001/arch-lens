/**
 * Chapter-based architecture doc generation (V1 docs write path).
 *
 * One chapter per DocKind, each an independent product with its OWN versioned
 * envelope cache and its OWN landed file (`docs/architecture-<kind>.generated.md`).
 * 「一键生成文档」 is the serial loop over the seven chapters: a fresh cache is
 * skipped, everything else regenerates independently (independent envelope,
 * independent failure). A chapter's prose is ONE direct host LLM call per
 * round (llmText — same channel as duty summaries; the interactive session is
 * reserved for explains/dynamic figures), grounded in a bounded fact block
 * packed from READ-ONLY figure caches + code facts, then validated by the
 * hallucination gate (doc-hallucination.ts) with ONE repair round before the
 * envelope stamp — faithful output is the only thing that gets cached.
 *
 * Chapters are PURE CONSUMERS: they never trigger figure generation. A
 * figure-driven chapter whose figure cache is missing is skipped with an
 * actionable reason (generate the figure in its tab first).
 * @module @deepseek-ai/dsh-arch-lens-backend/src/docchapter
 */

import type { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CodeIndexResult } from '@deepseek-ai/dsh-code-index'
import { CACHE_DIR } from './cache-dir.ts'
import { readFactVersion, readStalePrior, readVersionedCache, writeVersionedCache } from './fact-cache.ts'
import { importEdges } from './mermaid.ts'
import { llmText, priorRevisionPreamble, readStructuredCache } from './docsgen.ts'
import { ABORTED_MESSAGE, generationSignal } from './abort.ts'
import { readConceptTree } from './concept.ts'
import { readFlow } from './flow.ts'
import { readSequence } from './sequence.ts'
import { readCore } from './core.ts'
import { readDutySummaries } from './summarize.ts'
import { figureDeps } from './figures.ts'
import { readExplainCache } from './explain-cache.ts'
import { coreErDiagramFromGraph, coreFlowchartFromGraph } from './mermaid.ts'
import { checkDocProse, citedPackages, formatViolations } from './doc-hallucination.ts'
import type { DocGroundTruth, DocViolation } from './doc-hallucination.ts'
import type {
  ArchLensConceptNode, ArchLensCoreGraph, ArchLensEventRow, ArchLensFlowResult,
  ArchLensGraph, ArchLensSequenceResult, DocChapterOutcome, DocChaptersOutcome, DocKind,
} from './types.ts'

/** The ONE chapter list (order = the comprehension spine, aligned with
 * FIGURE_SPECS: vocabulary → claims → skeleton → golden path → nouns →
 * reactions). Keys are the public DocKind boundary type. */
export const DOC_CHAPTER_KINDS: readonly DocKind[] = ['catalog', 'concepts', 'deps', 'seq', 'flow', 'er', 'interaction']

/** Bilingual chapter titles (migrated from the removed SECTION_TITLES). */
const CHAPTER_TITLES: Record<DocKind, { zh: string; en: string }> = {
  concepts: { zh: '概念层级', en: 'Concept Hierarchy' },
  seq: { zh: '时序', en: 'Sequence' },
  flow: { zh: '流程图', en: 'Flow' },
  interaction: { zh: '核心交互', en: 'Core Interactions' },
  deps: { zh: '依赖', en: 'Dependencies' },
  er: { zh: '实体关系', en: 'Entity Relationships' },
  catalog: { zh: '包目录职责', en: 'Package Catalog' },
}

/** Chapters whose essence IS a figure: no figure cache ⇒ skip (pure consumer).
 * The remaining chapters (deps/er/catalog) can be written from code facts alone. */
const FIGURE_DRIVEN: ReadonlySet<DocKind> = new Set(['concepts', 'seq', 'flow', 'interaction'])

/** Spine `requires` per chapter (phase 2): every cache kind whose CONTENT the
 * chapter consumes — its embedded figure(s) AND its cascade-context inputs
 * (§4.2/§3.3): er/catalog anchor on the core protagonists, flow/interaction
 * carry the golden path, er also cites the path-touched entities. Recorded in
 * the envelope so an in-place regeneration of any consumed cache cascades and
 * invalidates the chapter. Duties is deliberately NOT recorded: it is covered
 * by the facts version and recording it would over-invalidate every chapter. */
export const CHAPTER_REQUIRES: Record<DocKind, readonly string[]> = {
  concepts: ['concepts'],
  seq: ['seq'],
  flow: ['flow-event', 'flow-pipeline', 'seq'],
  interaction: ['interaction', 'seq'],
  deps: ['core'],
  er: ['core', 'seq'],
  catalog: ['core'],
}

/**
 * The explain envelope's `deps` (phase 3): the SAME fact scope the chapter
 * uses (V2① `chapterPackageDeps` subset logic), so an explain can never go
 * stale without being invalidated. Scope empty ⇒ undefined (legacy "depends
 * on every package" — any change invalidates, the safe direction).
 * Interaction/flow explains also cite the golden path, so their scope covers
 * the seq message endpoints too. No index is available at capture time, so
 * global-fact chapters (concepts/er/catalog, AI flows) degrade to undefined.
 */
export async function chapterExplainDeps(
  fs: FileSystem,
  root: string,
  kind: DocKind,
  language: string,
): Promise<string[] | undefined> {
  const pkgIds = (subset: ReadonlySet<string> | undefined): string[] | undefined =>
    subset !== undefined && subset.size > 0 ? [...subset] : undefined
  switch (kind) {
    case 'concepts':
      return undefined
    case 'seq':
      return pkgIds(seqPkgSubset(await readSequence(fs, root, language)))
    case 'flow': {
      const seqIds = seqPkgSubset(await readSequence(fs, root, language))
      if (seqIds !== undefined) return [...seqIds]
      // No golden path: doc flows are code-independent (never invalidated),
      // AI flows degrade to the conservative every-package fallback.
      const event = await readFlow(fs, root, language, 'event')
      const pipeline = await readFlow(fs, root, language, 'pipeline')
      const flat = [figureDeps('flow-event', event, undefined), figureDeps('flow-pipeline', pipeline, undefined)]
        .filter((deps): deps is string[] => deps !== undefined)
        .flat()
      return flat.length > 0 ? [...new Set(flat)] : undefined
    }
    case 'interaction': {
      const events = await readStructuredCache(fs, root, language, 'interaction') as ArchLensEventRow[] | null
      const seq = await readSequence(fs, root, language)
      return pkgIds(interactionScope(events, seq))
    }
    case 'deps':
      return pkgIds(corePkgSubset(await readCore(fs, root, language)))
    case 'er':
    case 'catalog':
      return undefined
  }
}

/** LLM sampling temperature for chapter prose (low, but not greedy). */
const CHAPTER_TEMPERATURE = 0.2

/** Fact-block bounds (same discipline as the figure prompts). */
const MAX_PACKAGE_LINES = 60
const MAX_EDGE_ROWS = 120
const MAX_CONCEPT_LINES = 60
const MAX_SEQ_LINES = 60
const MAX_FLOW_CHARS = 3500
const MAX_EVENT_LINES = 40
const MAX_ENTITY_LINES = 120
const MAX_CATALOG_LINES = 60
const MAX_LINE_CHARS = 160

/** Cache file base; chapter kind + role language appended (sanitized). */
const CHAPTER_CACHE_BASE = '.arch-lens-docchapter'

/** Keep cache/doc names filesystem-safe. */
function langSuffix(language: string): string {
  const safe = language.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return safe === '' ? 'default' : safe
}

/** The AUTHORITATIVE chapter cache file name (CACHE_DIR-relative). */
export function chapterCacheName(kind: DocKind, language: string): string {
  return `${CACHE_DIR}/${CHAPTER_CACHE_BASE}-${kind}-${langSuffix(language)}.json`
}

/** The AUTHORITATIVE landed doc path (workspace-relative). The `.generated.md`
 * suffix is the safety marker: the plugin only ever writes `*.generated.md`,
 * never the user's own `docs/*.md`. Regeneration overwrites its own file. */
export function chapterDocPath(kind: DocKind): string {
  return `docs/architecture-${kind}.generated.md`
}

/** Chapter title in the role language. */
export function chapterTitle(kind: DocKind, language: string): string {
  return language === 'English' ? CHAPTER_TITLES[kind].en : CHAPTER_TITLES[kind].zh
}

/** One chapter's cached payload. */
export interface DocChapterCache {
  markdown: string
  generatedAt: number
}

/**
 * Assemble the authoritative entity sets ONCE per round; the chapter prompt
 * and the hallucination gate must consume this SAME snapshot (re-reading
 * between the two could race a rescan).
 * @param index - code index facts.
 * @param graph - scanned graph facts.
 * @returns package/file/edge ground truth.
 */
export function buildGroundTruth(index: CodeIndexResult, graph: ArchLensGraph): DocGroundTruth {
  const packages = new Set<string>()
  for (const node of graph.nodes) {
    packages.add(node.id)
    if (node.short !== '') packages.add(node.short)
  }
  for (const pkg of index.packages) packages.add(pkg.id)

  const files = new Set<string>()
  const pushFile = (raw: string): void => {
    const path = raw.replace(/\\/g, '/')
    if (path !== '') files.add(path)
  }
  for (const pkg of index.packages) {
    for (const entity of pkg.entities) pushFile(entity.file)
    // entryFiles are package-root-relative; rebase them onto the workspace.
    const rel = pkg.path.startsWith(index.root)
      ? pkg.path.slice(index.root.length).replace(/\\/g, '/').replace(/^\/+/, '')
      : ''
    for (const entry of pkg.entryFiles) pushFile(rel === '' ? entry : `${rel}/${entry}`)
  }
  for (const call of index.calls ?? []) pushFile(call.fromFile)

  const edges = new Set<string>()
  for (const [from, targets] of importEdges(index)) {
    for (const to of targets) edges.add(`${from}\0${to}`)
  }
  return { packages, files, edges }
}

/** Bound one fact line. */
function line(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > MAX_LINE_CHARS ? `${oneLine.slice(0, MAX_LINE_CHARS)}…` : oneLine
}

/** Shared fact block: spine protagonists (when established) + package roster
 * (with duties) + real import edges. The `core` line is the comprehension
 * spine's cascade context (§4.2): the upstream core selection flows into every
 * downstream chapter prompt so prose anchors on the protagonists instead of an
 * undifferentiated roster. The protagonists themselves come from facts, and any
 * package the prose cites is still re-checked by the hallucination gate.
 * @param pkgSubset - V2① fact scoping: when given, the roster and the call-edge
 *   table are restricted to these packages (BOTH endpoints of an edge must be
 *   inside). The envelope `deps` is derived from the SAME subset (same-source,
 *   so a chapter can never go stale without being invalidated). undefined =
 *   the full roster (global-fact chapters: catalog/er/concepts/flow). */
function sharedFacts(
  index: CodeIndexResult,
  graph: ArchLensGraph,
  duties: Record<string, string> | null,
  withEdges: boolean,
  core: ArchLensCoreGraph | null = null,
  pkgSubset?: ReadonlySet<string>,
): string {
  const parts: string[] = []
  if (core !== null && core.ids.length > 0) {
    parts.push(`■ 主干核心包（上游结论，source=${core.source}）\n${core.ids.join(', ')}`)
  }
  const roster: string[] = []
  for (const node of graph.nodes.slice(0, MAX_PACKAGE_LINES)) {
    if (pkgSubset !== undefined && !pkgSubset.has(node.id)) continue
    const duty = duties?.[node.id] ?? node.blurb
    roster.push(`- ${node.id}${duty === '' ? '' : ` — ${line(duty)}`}`)
  }
  parts.push(`■ 包清单（${roster.length}）\n${roster.join('\n')}`)
  if (withEdges) {
    const rows: string[] = []
    outer: for (const [from, targets] of importEdges(index)) {
      if (pkgSubset !== undefined && !pkgSubset.has(from)) continue
      for (const to of targets) {
        if (pkgSubset !== undefined && !pkgSubset.has(to)) continue
        rows.push(`| ${from} | ${to} |`)
        if (rows.length >= MAX_EDGE_ROWS) break outer
      }
    }
    if (rows.length > 0) parts.push(`■ 调用关系（真实源码 import 边，${rows.length} 条）\n| 调用方 | 被调用方 |\n| --- | --- |\n${rows.join('\n')}`)
  }
  return parts.join('\n\n')
}

/** V2① fact-scoping helpers: the packages a chapter's facts ACTUALLY touch.
 * Every subset is derived from the figure data the chapter embeds, so the
 * envelope `deps` can be derived from the SAME subset — a scoped chapter can
 * never cite a package it was not fed (the hallucination gate enforces that),
 * so narrowing deps cannot under-invalidate. Empty subsets return undefined =
 * full roster (safe direction). */
function seqPkgSubset(seq: ArchLensSequenceResult | null): ReadonlySet<string> | undefined {
  if (seq === null) return undefined
  const ids = new Set<string>()
  for (const msg of seq.messages) {
    if (msg.from !== '') ids.add(msg.from)
    if (msg.to !== '') ids.add(msg.to)
  }
  return ids.size === 0 ? undefined : ids
}

function eventsPkgSubset(events: ArchLensEventRow[] | null): ReadonlySet<string> | undefined {
  if (events === null) return undefined
  const ids = new Set<string>()
  for (const event of events) {
    for (const list of [event.producers, event.consumers]) {
      for (const id of list) {
        if (id !== '') ids.add(id)
      }
    }
  }
  return ids.size === 0 ? undefined : ids
}

function corePkgSubset(core: ArchLensCoreGraph | null): ReadonlySet<string> | undefined {
  if (core === null || core.ids.length === 0) return undefined
  return new Set(core.ids)
}

/** The interaction chapter consumes the events AND the golden path — its scope
 * must cover both, or a seq change would leave it stale. */
function interactionScope(events: ArchLensEventRow[] | null, seq: ArchLensSequenceResult | null): ReadonlySet<string> | undefined {
  const ids = new Set<string>()
  for (const subset of [eventsPkgSubset(events), seqPkgSubset(seq)]) {
    if (subset !== undefined) for (const id of subset) ids.add(id)
  }
  return ids.size === 0 ? undefined : ids
}

/** The ER chapter's scope: the packages whose entities are ACTUALLY listed in
 * `erFacts` (same traversal, same MAX_ENTITY_LINES cap — a package beyond the
 * cap is not fed, so the prose cannot cite it), plus the core protagonists,
 * plus the golden-path endpoints (§3.3: the ER chapter cites path-touched
 * entities, so those packages must be in scope too). An entity add/remove/
 * rename lands inside this subset ⇒ invalidates the chapter; a function-body-
 * only change does not (the ER chapter never cites implementation details) —
 * both directions correct. Must stay in lockstep with `erFacts` below. */
function erPkgSubset(
  index: CodeIndexResult,
  core: ArchLensCoreGraph | null,
  seq: ArchLensSequenceResult | null = null,
): ReadonlySet<string> | undefined {
  const ids = new Set<string>()
  let lines = 0
  outer: for (const pkg of index.packages) {
    for (const entity of pkg.entities) {
      if (entity.kind === 'field' || entity.kind === 'method') continue
      ids.add(pkg.id)
      lines += 1
      if (lines >= MAX_ENTITY_LINES) break outer
    }
  }
  if (core !== null) for (const id of core.ids) ids.add(id)
  const seqIds = seqPkgSubset(seq)
  if (seqIds !== undefined) for (const id of seqIds) ids.add(id)
  return ids.size === 0 ? undefined : ids
}

/** The ER chapter's cascade-context block (§3.3): the entities TOUCHED BY THE
 * GOLDEN PATH — listed for the packages that appear as seq message endpoints.
 * Facts-derived (the seq figure came from facts); the hallucination gate
 * re-checks anything the prose cites. Empty when no seq figure exists. */
function pathEntitiesFacts(index: CodeIndexResult, seq: ArchLensSequenceResult | null): string {
  const pkgIds = seqPkgSubset(seq)
  if (pkgIds === undefined) return ''
  const lines: string[] = []
  outer: for (const pkg of index.packages) {
    if (!pkgIds.has(pkg.id)) continue
    for (const entity of pkg.entities) {
      if (entity.kind === 'field' || entity.kind === 'method') continue
      lines.push(`- ${entity.name}（${entity.kind}）@ ${pkg.id}/${entity.file}`)
      if (lines.length >= MAX_ENTITY_LINES) break outer
    }
  }
  if (lines.length === 0) return ''
  return `■ 黄金路径触及的实体（上游时序结论）\n${lines.join('\n')}`
}

/**
 * V2①: the packages a chapter's envelope depends on — the SAME packages its
 * fact block was scoped to (same-source ⇒ no under-invalidation). Chapters
 * whose facts are inherently global (catalog/concepts/flow) keep the full
 * roster: any change invalidates them, the safe direction.
 */
export function chapterPackageDeps(kind: DocKind, cache: FigureFactsCache, graph: ArchLensGraph, index?: CodeIndexResult): string[] {
  const all = graph.nodes.map(node => node.id)
  const scoped = (subset: ReadonlySet<string> | undefined): string[] | null =>
    subset !== undefined && subset.size > 0 ? [...subset] : null
  switch (kind) {
    case 'seq':
      return scoped(seqPkgSubset(cache.seq)) ?? all
    case 'interaction':
      return scoped(interactionScope(cache.interaction, cache.seq)) ?? all
    case 'deps':
      return scoped(corePkgSubset(cache.core)) ?? all
    case 'er':
      // Needs the index (entity roster); without it, fall back to the full
      // roster (safe direction).
      return index === undefined ? all : scoped(erPkgSubset(index, cache.core, cache.seq)) ?? all
    default:
      return all
  }
}

/** Concept tree → bounded outline (`name — desc`, indent = depth). */
function conceptFacts(tree: ArchLensConceptNode[]): string {
  const lines: string[] = []
  const walk = (node: ArchLensConceptNode, depth: number): void => {
    if (lines.length >= MAX_CONCEPT_LINES) return
    lines.push(`${'  '.repeat(depth)}- ${node.name}${node.desc === '' ? '' : ` — ${line(node.desc)}`}`)
    for (const child of node.children ?? []) walk(child, depth + 1)
  }
  for (const node of tree) walk(node, 0)
  return `■ 概念树（图缓存）\n${lines.join('\n')}`
}

/** Sequence figure → bounded message lines. */
function seqFacts(seq: ArchLensSequenceResult): string {
  const lines = seq.messages.slice(0, MAX_SEQ_LINES).map(msg => `- ${msg.from} → ${msg.to}：${line(msg.label)}`)
  return `■ 时序消息（图缓存，source=${seq.source}）\n${lines.join('\n')}`
}

/** Golden path (the seq figure's message sequence) as cascade context (§4.2):
 * the established request flow is handed to the chapters that sit downstream
 * of it on the spine (flow, interaction), so their prose stays consistent with
 * the canonical path. Facts-derived; any package the prose cites is still
 * re-checked by the hallucination gate. Empty when no seq figure exists. */
function goldenPathFacts(seq: ArchLensSequenceResult | null): string {
  if (seq === null || seq.messages.length === 0) return ''
  const lines = seq.messages.slice(0, MAX_SEQ_LINES).map(msg => `- ${msg.from} → ${msg.to}：${line(msg.label)}`)
  return `■ 黄金路径（上游时序结论，source=${seq.source}）\n${lines.join('\n')}`
}

/** Flow figures (both angles) → title + mermaid source (bounded). */
function flowFacts(event: ArchLensFlowResult | null, pipeline: ArchLensFlowResult | null): string {
  const parts: string[] = []
  for (const [angle, figure] of [['事件流', event], ['管道流', pipeline]] as const) {
    if (figure === null) continue
    parts.push(`■ ${angle}（图缓存，source=${figure.source}）\n标题：${figure.title}\n${figure.mermaid.slice(0, MAX_FLOW_CHARS)}`)
  }
  return parts.join('\n\n')
}

/** Interaction events → bounded rows. */
function interactionFacts(events: ArchLensEventRow[]): string {
  const lines = events.slice(0, MAX_EVENT_LINES).map(event =>
    `- ${event.event}（${event.mode}）：${event.producers.join(', ')} → ${event.consumers.join(', ')}${event.note === '' ? '' : ` · ${line(event.note)}`}`)
  return `■ 交互事件（图缓存）\n${lines.join('\n')}`
}

/** Core selection → focus line (edges already in the shared block). */
function depsFacts(core: ArchLensCoreGraph | null): string {
  if (core === null) return ''
  return `■ 核心流包（图缓存，source=${core.source}）\n${core.ids.join(', ')}`
}

/** Index entities → bounded `Entity(kind) @ file` lines. */
function erFacts(index: CodeIndexResult): string {
  const lines: string[] = []
  outer: for (const pkg of index.packages) {
    for (const entity of pkg.entities) {
      if (entity.kind === 'field' || entity.kind === 'method') continue // ER level: types, not members
      lines.push(`- ${entity.name}（${entity.kind}）@ ${pkg.id}/${entity.file}`)
      if (lines.length >= MAX_ENTITY_LINES) break outer
    }
  }
  return `■ 实体（代码索引）\n${lines.join('\n')}`
}

/** Catalog extras: manifest deps + entry files (roster already shared). */
function catalogFacts(index: CodeIndexResult): string {
  const lines: string[] = []
  for (const pkg of index.packages.slice(0, MAX_CATALOG_LINES)) {
    const deps = pkg.deps.length === 0 ? '' : `deps: ${pkg.deps.join(', ')}`
    const entry = pkg.entryFiles.length === 0 ? '' : `entry: ${pkg.entryFiles.join(', ')}`
    const extra = [deps, entry].filter(part => part !== '').join(' · ')
    lines.push(`- ${pkg.id}${extra === '' ? '' : `（${extra}）`}`)
  }
  return `■ 包明细（代码索引）\n${lines.join('\n')}`
}

/** All fact blocks the figure caches can serve (READ ONLY — never generates). */
interface FigureFactsCache {
  concepts: ArchLensConceptNode[] | null
  seq: ArchLensSequenceResult | null
  flowEvent: ArchLensFlowResult | null
  flowPipeline: ArchLensFlowResult | null
  interaction: ArchLensEventRow[] | null
  core: ArchLensCoreGraph | null
  duties: Record<string, string> | null
}

/** Load every figure cache once for the round. */
async function loadFigureFacts(fs: FileSystem, root: string, language: string): Promise<FigureFactsCache> {
  return {
    concepts: await readConceptTree(fs, root, language),
    seq: await readSequence(fs, root, language),
    flowEvent: await readFlow(fs, root, language, 'event'),
    flowPipeline: await readFlow(fs, root, language, 'pipeline'),
    interaction: await readStructuredCache(fs, root, language, 'interaction') as ArchLensEventRow[] | null,
    core: await readCore(fs, root, language),
    duties: await readDutySummaries(fs, root, language),
  }
}

/**
 * Pack one chapter's bounded fact block.
 * @returns the fact text, or null when a figure-driven chapter has no figure.
 */
export async function packChapterFacts(
  kind: DocKind,
  index: CodeIndexResult,
  graph: ArchLensGraph,
  cache: FigureFactsCache,
): Promise<string | null> {
  switch (kind) {
    case 'concepts':
      if (cache.concepts === null) return null
      return `${sharedFacts(index, graph, cache.duties, false)}\n\n${conceptFacts(cache.concepts)}`
    case 'seq':
      if (cache.seq === null) return null
      return `${sharedFacts(index, graph, cache.duties, true, undefined, seqPkgSubset(cache.seq))}\n\n${seqFacts(cache.seq)}`
    case 'flow':
      if (cache.flowEvent === null && cache.flowPipeline === null) return null
      return `${sharedFacts(index, graph, cache.duties, true)}\n\n${flowFacts(cache.flowEvent, cache.flowPipeline)}${goldenPathFacts(cache.seq) === '' ? '' : `\n\n${goldenPathFacts(cache.seq)}`}`
    case 'interaction':
      if (cache.interaction === null) return null
      return `${sharedFacts(index, graph, cache.duties, true, undefined, interactionScope(cache.interaction, cache.seq))}\n\n${interactionFacts(cache.interaction)}${goldenPathFacts(cache.seq) === '' ? '' : `\n\n${goldenPathFacts(cache.seq)}`}`
    case 'deps':
      // deps IS the core-flow chapter: it keeps its own dedicated core block
      // (depsFacts) and does not double-inject the shared protagonists line.
      return `${sharedFacts(index, graph, cache.duties, true, undefined, corePkgSubset(cache.core))}${depsFacts(cache.core) === '' ? '' : `\n\n${depsFacts(cache.core)}`}`
    case 'er':
      // Cascade context (§4.2/§3.3): the figure-less code-fact chapters anchor on the
      // upstream core protagonists AND the entities touched by the golden path
      // (seq messages). deps covers both via erPkgSubset.
      return `${sharedFacts(index, graph, cache.duties, false, cache.core, erPkgSubset(index, cache.core, cache.seq))}\n\n${erFacts(index)}${pathEntitiesFacts(index, cache.seq) === '' ? '' : `\n\n${pathEntitiesFacts(index, cache.seq)}`}`
    case 'catalog':
      return `${sharedFacts(index, graph, cache.duties, false, cache.core)}\n\n${catalogFacts(index)}`
  }
}

/** The chapter-writer prompt (role language, strict JSON contract). */
export function chapterPrompt(kind: DocKind, language: string, facts: string): string {
  const title = chapterTitle(kind, language)
  if (language === 'English') {
    return 'You are a senior software architecture writer. Using ONLY the [FACTS] below, write the '
      + `"${title}" chapter of an architecture document.\n`
      + 'Rules:\n'
      + '1. Use ONLY packages, files and call relations present in [FACTS]; never invent names outside them.\n'
      + '2. Do not describe the diagrams (arrows, boxes) — write the architecture: responsibilities, boundaries, key paths, design tradeoffs.\n'
      + '3. Write in English; structure with `##`/`###`; wrap package/file names in backticks; 300–800 words.\n'
      + '4. Call relations may only come from the [FACTS] call table (when given); never reverse a direction. If you keep a call table in the prose, its header MUST be | caller | callee | action |.\n'
      + '5. When the facts cannot support a claim, omit it rather than fabricate.\n\n'
      + `[FACTS]\n${facts}\n\n`
      + 'Your final answer must be EXACTLY one JSON object: {"markdown": "## …chapter body…"} — no explanation, no code fences, no extra text.'
  }
  return '你是资深软件架构文档撰写者。依据下方【事实】撰写架构文档的「' + title + '」一章。\n'
    + '写作规则：\n'
    + '1. 只能使用【事实】中出现的包、文件与调用关系；事实之外的名称一律不得写入。\n'
    + '2. 不要描述图形（"箭头"、"方框"、"连线"），要写架构本身：职责划分、边界、关键路径、设计取舍。\n'
    + '3. 用中文撰写；用 `##`/`###` 组织小节；包名与文件用反引号；篇幅 300–800 字。\n'
    + '4. 引用调用关系只能取自【事实】的「调用关系」表（若有），方向不得颠倒；如正文保留调用表，表头必须为 | 调用方 | 被调用方 | 动作 |。\n'
    + '5. 事实不足以支撑某个论断时，宁可不写，也不得补造。\n\n'
    + `【事实】\n${facts}\n\n`
    + '最终回答必须且只能是一个 JSON 对象，格式：{"markdown": "## …章节正文…"}，不要输出任何解释、代码块围栏或额外文字。'
}

/** One-shot repair prompt: fix ONLY the listed violations, keep everything else. */
export function chapterRepairPrompt(language: string, violations: readonly DocViolation[], markdown: string): string {
  const list = formatViolations(violations)
  if (language === 'English') {
    return 'Your previous chapter referenced entities that do not exist in the facts. Fix ONLY the violations below '
      + '(replace each with the closest real entity from the facts, or drop the sentence); do NOT change any other meaning or structure.\n'
      + `Violations:\n${list}\n\n`
      + `Previous chapter:\n${markdown}\n\n`
      + 'Your final answer must be EXACTLY one JSON object: {"markdown": "…full rewritten chapter…"}'
  }
  return '你上一轮输出的章节引用了事实之外的实体。只修正下列违规（替换为事实中最接近的真实实体，或删除该句），禁止改动其余语义与结构。\n'
    + `违规清单：\n${list}\n\n`
    + `上一轮章节：\n${markdown}\n\n`
    + '最终回答必须且只能是一个 JSON 对象：{"markdown": "…重写后的完整章节…"}'
}

/**
 * Prior-draft revision prompt (comprehension-spine phase 1): revise a STALE
 * chapter against fresh facts instead of writing from scratch. Composes the
 * shared revision preamble + the prior draft + the ordinary chapter prompt,
 * so the five writing rules and the strict JSON contract apply unchanged and
 * the hallucination gate downstream re-checks the result. The prior is a
 * shape hint only — facts stay authoritative.
 * @param kind - chapter key.
 * @param language - role language.
 * @param facts - the CURRENT ground-truth facts block.
 * @param prior - the stale chapter markdown (prior draft).
 * @returns the revision prompt.
 */
export function chapterRevisePrompt(kind: DocKind, language: string, facts: string, prior: string): string {
  const priorHeading = language === 'English'
    ? 'PRIOR DRAFT (generated against older facts — shape hint only)'
    : '【上一版章节】（依据旧事实生成，仅作形态参考）'
  return priorRevisionPreamble(language)
    + `${priorHeading}\n${prior}\n\n`
    + chapterPrompt(kind, language, facts)
}

/** Pull the markdown out of the model answer (tolerating wrapping prose). */
export function extractChapterMarkdown(text: string): string | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const markdown = (parsed as { markdown?: unknown }).markdown
  return typeof markdown === 'string' && markdown.trim() !== '' ? markdown.trim() : null
}

/** Chapter envelope cache read: only a current-version cache is served. */
export async function readChapterCache(fs: FileSystem, root: string, kind: DocKind, language: string): Promise<DocChapterCache | null> {
  const target = await fs.resolve(chapterCacheName(kind, language), { cwd: root }).catch(() => null)
  if (target === null) return null
  const factsVersion = await readFactVersion(fs, root)
  const cached = await readVersionedCache<DocChapterCache>(fs, target, factsVersion)
  if (cached !== null && typeof cached.markdown === 'string' && cached.markdown !== '') return cached
  return null
}

/** Sequence messages → mermaid sequenceDiagram (participants in first-seen order). */
function seqMermaid(seq: ArchLensSequenceResult): string {
  const messages = seq.messages.slice(0, MAX_SEQ_LINES)
  const lines = ['sequenceDiagram']
  const seen = new Set<string>()
  for (const msg of messages) {
    for (const id of [msg.from, msg.to]) {
      if (seen.has(id)) continue
      seen.add(id)
      lines.push(`  participant ${id}`)
    }
  }
  for (const msg of messages) lines.push(`  ${msg.from}->>${msg.to}: ${line(msg.label).replace(/`/g, '')}`)
  return lines.join('\n')
}

/** Concept tree → nested markdown list (the doc-form of the tree tab). */
function conceptList(tree: ArchLensConceptNode[]): string {
  const lines: string[] = []
  const walk = (node: ArchLensConceptNode, depth: number): void => {
    if (lines.length >= MAX_CONCEPT_LINES) return
    lines.push(`${'  '.repeat(depth)}- **${node.name}**${node.desc === '' ? '' : ` — ${line(node.desc)}`}`)
    for (const child of node.children ?? []) walk(child, depth + 1)
  }
  for (const node of tree) walk(node, 0)
  return lines.join('\n')
}

/** Interaction events → bounded table rows. */
function interactionTable(events: ArchLensEventRow[]): string {
  return events.slice(0, MAX_EVENT_LINES).map(event =>
    `| ${event.event} | ${event.mode} | ${event.producers.join(', ')} | ${event.consumers.join(', ')} | ${line(event.note)} |`).join('\n')
}

/**
 * Zero-LLM figure section for the landed doc: deterministic renders of the
 * SAME versioned figure caches the tabs show (flow mermaid verbatim —
 * readFlow sanitizes on read; rule-built mermaid for seq/deps/er; list/table
 * for concepts/interaction). '' when the chapter's figures are absent — the
 * prose still lands alone. Figures are cache-derived facts, so the
 * hallucination gate does not apply to them.
 */
export function chapterFigureBlocks(
  kind: DocKind,
  cache: FigureFactsCache,
  graph: ArchLensGraph,
  language: string,
): string {
  const en = language === 'English'
  const heading = en ? '## Figures' : '## 图示'
  const fence = (mermaid: string): string => `\`\`\`mermaid\n${mermaid}\n\`\`\``
  switch (kind) {
    case 'concepts':
      if (cache.concepts === null) return ''
      return `${heading}\n\n${conceptList(cache.concepts)}`
    case 'seq':
      if (cache.seq === null || cache.seq.messages.length === 0) return ''
      return `${heading}\n\n${fence(seqMermaid(cache.seq))}`
    case 'flow': {
      const parts: string[] = []
      if (cache.flowEvent !== null) {
        const title = cache.flowEvent.title === '' ? (en ? 'Event flow' : '事件流视角') : cache.flowEvent.title
        parts.push(`### ${title}\n\n${fence(cache.flowEvent.mermaid)}`)
      }
      if (cache.flowPipeline !== null) {
        const title = cache.flowPipeline.title === '' ? (en ? 'Pipeline flow' : '管道流视角') : cache.flowPipeline.title
        parts.push(`### ${title}\n\n${fence(cache.flowPipeline.mermaid)}`)
      }
      return parts.length === 0 ? '' : `${heading}\n\n${parts.join('\n\n')}`
    }
    case 'interaction':
      if (cache.interaction === null || cache.interaction.length === 0) return ''
      return `${heading}\n\n| ${en ? 'Event' : '事件'} | ${en ? 'Mode' : '模式'} | ${en ? 'Producers' : '生产者'} | ${en ? 'Consumers' : '消费者'} | ${en ? 'Note' : '说明'} |\n| --- | --- | --- | --- | --- |\n${interactionTable(cache.interaction)}`
    case 'deps':
      if (cache.core === null) return ''
      return `${heading}\n\n${fence(coreFlowchartFromGraph(graph, cache.core.ids))}`
    case 'er':
      if (cache.core === null) return ''
      return `${heading}\n\n${fence(coreErDiagramFromGraph(graph, cache.core.ids))}`
    case 'catalog':
      return ''
  }
}

/** Landed doc content: provenance header + (degraded warning) + body + figure blocks. */
function renderLandedDoc(
  kind: DocKind,
  language: string,
  markdown: string,
  degraded: { violations: DocViolation[] } | null,
  figureBlocks: string,
): string {
  const title = chapterTitle(kind, language)
  const at = new Date().toISOString()
  const header = `<!-- arch-lens generated · chapter=${kind} · language=${language} · at=${at} · 本文件由 Arch Lens 生成并整体覆盖，请勿手改 -->`
  const warning = degraded === null ? ''
    : `\n> ⚠️ 降级输出：幻觉校验后仍有 ${degraded.violations.length} 处引用未能核实（${degraded.violations.slice(0, 5).map(v => v.token).join('、')}${degraded.violations.length > 5 ? '…' : ''}），引用前请人工复核。\n`
  const figures = figureBlocks === '' ? '' : `\n${figureBlocks}\n`
  return `${header}\n\n# ${title}\n${warning}\n${markdown.trim()}\n${figures}`
}

/**
 * Generate ONE chapter end to end: facts → prompt → LLM → extract →
 * hallucination gate (one repair round) → envelope cache + landed file.
 * Faithful prose is the only prose that gets cached; a still-violating draft
 * lands with a warning but is NOT cached (the next round retries it).
 * @param sessionId - session whose id identifies the chapter's LLM calls to
 *   the provider.
 * @param priorMarkdown - phase 1 prior draft: a STALE chapter's markdown to
 *   revise instead of writing from scratch ('' = blank generation).
 * @param requires - phase 2 spine deps: figure-cache kinds this chapter
 *   embeds, recorded in the envelope for cascade invalidation.
 * @returns the chapter outcome.
 */
export async function generateDocChapter(
  ctx: Context,
  fs: FileSystem,
  root: string,
  sessionId: SessionId | null,
  kind: DocKind,
  language: string,
  facts: string,
  truth: DocGroundTruth,
  factsVersion: number,
  chapterDeps: string[],
  figureBlocks = '',
  sandboxPolicy?: SandboxExecutionPolicy,
  priorMarkdown = '',
  requires: readonly string[] = [],
): Promise<DocChapterOutcome> {
  const title = chapterTitle(kind, language)
  const signal = generationSignal(root)
  const base: DocChapterOutcome = { kind, title, state: 'failed' }
  const prompt = priorMarkdown === ''
    ? chapterPrompt(kind, language, facts)
    : chapterRevisePrompt(kind, language, facts, priorMarkdown)
  let markdown = extractChapterMarkdown(await llmText(ctx, root, sessionId, prompt, CHAPTER_TEMPERATURE, undefined, 'docs', signal))
  if (markdown === null) return { ...base, reason: '模型输出未包含 {"markdown": …} JSON' }

  let violations = checkDocProse(markdown, truth)
  const firstDraftViolations = violations.length
  if (violations.length > 0) {
    // ONE targeted repair round: fix references only, semantics untouched.
    const repaired = extractChapterMarkdown(await llmText(ctx, root, sessionId, chapterRepairPrompt(language, violations, markdown), CHAPTER_TEMPERATURE, undefined, 'docs', signal))
    if (repaired !== null) {
      const recheck = checkDocProse(repaired, truth)
      if (recheck.length < violations.length) {
        markdown = repaired
        violations = recheck
      }
    }
  }
  const degraded = violations.length > 0

  // Faithful prose lands the envelope; degraded prose lands only the file.
  if (!degraded) {
    const cacheTarget = await fs.resolve(chapterCacheName(kind, language), { cwd: root })
    const payload: DocChapterCache = { markdown, generatedAt: Date.now() }
    // V2① deps = the scoped fact packages the chapter was fed; the deps-union
    // defense folds in any REAL package the prose cites (backticked) — the
    // DELETE-gone-names contract is prompt-level, this is the deterministic
    // backstop against a prior draft keeping a stale reference (idempotent in
    // the normal case: cited ⊆ fed scope). `requires` (phase 2) records the
    // figure kinds this chapter embeds, so an in-place figure regeneration
    // cascades and invalidates this envelope.
    const deps = [...new Set([...chapterDeps, ...citedPackages(markdown, truth)])]
    await writeVersionedCache(fs, cacheTarget, payload, factsVersion, sandboxPolicy, deps, requires)
  } else {
    console.warn(`[arch-lens] docchapter ${kind}: degraded (${violations.length} violations after repair) — landed without cache`)
  }
  const docTarget = await fs.resolve(chapterDocPath(kind), { cwd: root })
  await fs.writeText(docTarget, renderLandedDoc(kind, language, markdown, degraded ? { violations } : null, figureBlocks), undefined, undefined, sandboxPolicy)
  return {
    kind, title, state: 'generated',
    path: docTarget.displayPath,
    ...(degraded ? { degraded: true } : {}),
    violations: firstDraftViolations,
  }
}

/**
 * 「一键生成文档」 V1: the serial chapter loop. Fresh caches are skipped;
 * everything else regenerates with an independent envelope and independent
 * failure. An abort between chapters stops the round cleanly.
 * @param ctx - host context (llm services).
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param sessionId - session whose id identifies every chapter's LLM calls to
 *   the provider.
 * @param index - code index facts.
 * @param graph - scanned graph facts.
 * @param language - role language.
 * @param sandboxPolicy - session-scoped write policy.
 * @returns per-chapter outcomes, or a round-level error.
 */
export async function generateDocChapters(
  ctx: Context,
  fs: FileSystem,
  root: string,
  sessionId: SessionId | null,
  index: CodeIndexResult,
  graph: ArchLensGraph,
  language: string,
  sandboxPolicy?: SandboxExecutionPolicy,
): Promise<DocChaptersOutcome> {
  const factsVersion = await readFactVersion(fs, root)
  if (factsVersion === 0) console.warn('[arch-lens] docchapters: facts version unknown (0) — chapters land without envelope caches')
  const truth = buildGroundTruth(index, graph)
  const figureCache = await loadFigureFacts(fs, root, language)
  const signal = generationSignal(root)
  const outcomes: DocChapterOutcome[] = []

  for (const kind of DOC_CHAPTER_KINDS) {
    if (signal.aborted) {
      outcomes.push({ kind, title: chapterTitle(kind, language), state: 'skipped', reason: 'aborted' })
      continue
    }
    const title = chapterTitle(kind, language)
    // V2①: the envelope depends on the SAME packages the fact block is scoped
    // to (chapterPackageDeps) — a scoped change invalidates only the chapters
    // that actually cite it; global-fact chapters keep the full roster.
    const chapterDeps = chapterPackageDeps(kind, figureCache, graph, index)
    try {
      if (await readChapterCache(fs, root, kind, language) !== null) {
        outcomes.push({ kind, title, state: 'skipped', reason: 'cache-fresh' })
        continue
      }
      // Phase 3 gradient: a FRESH explain (learned on the desk, written in
      // document register) lands the chapter with ZERO extra LLM — the doc
      // cost was already paid during learning. The prose still passes the
      // hallucination gate; a violating explain falls back to the normal
      // chain (an explain that cites a deleted package must not ship).
      const explain = await readExplainCache(fs, root, kind, language, factsVersion)
      if (explain !== null) {
        const violations = checkDocProse(explain.markdown, truth)
        if (violations.length === 0) {
          const docTarget = await fs.resolve(chapterDocPath(kind), { cwd: root })
          await fs.writeText(docTarget, renderLandedDoc(kind, language, explain.markdown, null, chapterFigureBlocks(kind, figureCache, graph, language)), undefined, undefined, sandboxPolicy)
          const cacheTarget = await fs.resolve(chapterCacheName(kind, language), { cwd: root })
          const payload: DocChapterCache = { markdown: explain.markdown, generatedAt: Date.now() }
          // An explain was written while LEARNING — it may cite any real package,
          // so the envelope deps must fold its cited packages in (deps-union
          // defense), or a change to one would never invalidate this chapter.
          const deps = [...new Set([...chapterDeps, ...citedPackages(explain.markdown, truth)])]
          await writeVersionedCache(fs, cacheTarget, payload, factsVersion, sandboxPolicy, deps, CHAPTER_REQUIRES[kind])
          outcomes.push({ kind, title, state: 'generated', path: docTarget.displayPath })
          console.log(`[arch-lens] docchapter ${kind}: generated from fresh explain (zero LLM)`)
          continue
        }
        console.warn(`[arch-lens] docchapter ${kind}: fresh explain failed the hallucination gate (${violations.length}) — falling back to LLM`)
      }
      const facts = await packChapterFacts(kind, index, graph, figureCache)
      if (facts === null) {
        outcomes.push({
          kind, title, state: 'skipped',
          reason: FIGURE_DRIVEN.has(kind) ? 'figure-missing（先在对应 tab 点「🤖 AI 生成」补图）' : 'facts unavailable',
        })
        continue
      }
      // Phase 1 prior draft: a stale chapter envelope seeds revision instead
      // of a blank generation. Deleting the envelope stays the escape hatch —
      // it removes the prior together with the cache.
      let priorMarkdown = ''
      const priorTarget = await fs.resolve(chapterCacheName(kind, language), { cwd: root }).catch(() => null)
      if (priorTarget !== null) {
        const stale = await readStalePrior<DocChapterCache>(fs, priorTarget, factsVersion)
        if (stale !== null && typeof stale.markdown === 'string' && stale.markdown !== '') priorMarkdown = stale.markdown
      }
      const outcome = await generateDocChapter(ctx, fs, root, sessionId, kind, language, facts, truth, factsVersion, chapterDeps, chapterFigureBlocks(kind, figureCache, graph, language), sandboxPolicy, priorMarkdown, CHAPTER_REQUIRES[kind])
      outcomes.push(outcome)
      console.log(`[arch-lens] docchapter ${kind}: ${outcome.state}${outcome.degraded === true ? ' (degraded)' : ''}${outcome.violations === undefined || outcome.violations === 0 ? '' : ` (first-draft violations: ${outcome.violations})`}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes(ABORTED_MESSAGE) || signal.aborted) {
        outcomes.push({ kind, title, state: 'skipped', reason: 'aborted' })
        // Fill the remaining chapters as aborted without further LLM calls.
        for (const rest of DOC_CHAPTER_KINDS.slice(DOC_CHAPTER_KINDS.indexOf(kind) + 1)) {
          outcomes.push({ kind: rest, title: chapterTitle(rest, language), state: 'skipped', reason: 'aborted' })
        }
        break
      }
      outcomes.push({ kind, title, state: 'failed', reason: message })
      console.warn(`[arch-lens] docchapter ${kind} failed: ${message}`)
    }
  }
  return { outcomes }
}
