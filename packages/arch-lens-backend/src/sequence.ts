/**
 * Call-graph figure data for the Arch Lens backend, as a replaceable chain:
 *
 *   buildSequenceFromCalls(index)   — real static call graph (source 'code')
 *   readSeqCache(root, language)    — cached doc/LLM result
 *   extractSequenceFromDoc(root)    — verbatim doc section (source 'doc')
 *   writeStructuredCache('seq')     — LLM induction (source 'flow')
 *
 * Resolution order is FIXED: real call edges first (the only authoritative
 * source — static analysis of what the code can call), then the cached
 * doc/LLM result, then a fresh doc extraction, then LLM induction. Every
 * stage is an independent function, so the strategy can be reordered without
 * touching consumers.
 *
 * Naming note: the code-sourced figure is a STATIC CALL GRAPH — message
 * order is BFS traversal order over package-level call edges, NOT runtime
 * timing. Only doc/LLM sources describe a main-flow sequence.
 * @module @deepseek-ai/dsh-arch-lens-backend/src/sequence
 */

import type { Context } from '@deepseek-ai/cordis'
import { debug } from './log.ts'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CodeIndexResult, CodeResolver, ResolveOutcome, ResolvedCall } from '@deepseek-ai/dsh-code-index'
import { CACHE_DIR } from './cache-dir.ts'
import { readFactVersion, readStalePrior, readVersionedCache } from './fact-cache.ts'
import { writeFigure } from './figures.ts'
import { workspaceRelative } from './paths.ts'
import type { ArchLensSequenceResult, ArchLensSequenceMessage, ArchLensSequenceNode } from './types.ts'
import { DOC_READ_BYTES, HEADING_RE, resolveDocSet } from './concept.ts'
import { writeStructuredCache } from './docsgen.ts'
import { ensureAnalysisProfile } from './analysis.ts'
import { importEdges } from './mermaid.ts'
import { buildSymbolTable, normalizePath, packageOfPath, resolveCallTarget, workspaceFilesOf } from './symbols.ts'

/** Cache file base name for the sequence figure (same file as LLM writes). */
const SEQ_CACHE = '.arch-lens-sequence'

/** Keep cache file names filesystem-safe (language + method level). */
function cacheName(base: string, language: string, methods = false): string {
  const safe = language.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return `${CACHE_DIR}/${base}-${safe === '' ? 'default' : safe}${methods ? '-methods' : ''}.json`
}

/** Normalize a path for map keys (`\` → `/`, strip `./` segments anywhere). */
function norm(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/\.\//g, '/').replace(/^\.\//, '')
}

/** Whether a source file is a test file: test-directory paths (`tests/`,
 * `__tests__/`, `test/`) or test-suffixed names (`*.spec.ts`, `*.test.ts`,
 * `*_test.py`). Used to keep fixture-only call edges out of the production
 * call graph. */
function isTestFile(path: string): boolean {
  return /(^|\/)(__tests__|tests?)(\/|$)/.test(path)
    || /\.(spec|test)\.[a-z]+$/i.test(path)
    || /_test\.py$/i.test(path)
}

/** Message cap for doc/LLM figures (matches the LLM prompt's 10-16 range). */
const MESSAGE_LIMIT = 16
/** Message cap for the code-sourced call graph (one row per edge; entries
 * plus hubs need more room than a hand-written main-flow sequence). */
const CODE_MESSAGE_LIMIT = 24
/** Minimum messages before a figure is considered usable. */
const MIN_MESSAGES = 3
/** Symbols shown in the edge label; the rest stay in `syms` for explains. */
const LABEL_SYMS = 3
/** Symbols kept on the message as explain evidence. */
const SYMS_EVIDENCE = 8
/** In-degree threshold for the 'hub' (shared-service) role. */
const HUB_CITED_BY = 2
/** Out-degree threshold for the 'entry' role: an uncited package must
 * orchestrate at least this many others to read as a flow source. */
const ENTRY_CITES = 2

/**
 * Stage 1 (code): derive the call-graph figure from real source-level call
 * edges. Edges are resolved symbol → import → module → package; only
 * cross-package edges become messages, and edges from TEST files are
 * excluded (fixture calls must not inflate the production graph). Traversal
 * starts at entry packages (BFS, bounded), so the result reads as
 * "entry → … → leaf" — traversal order, NOT execution timing. Every message
 * carries the called symbols and a sample caller file as explain evidence;
 * the figure annotates each package with a role (entry / hub / leaf) and its
 * in/out degrees.
 * @param index - code index result with raw call edges.
 * @param language - role language (label wording).
 * @returns the code-sourced figure, or null when unusable.
 */
export function buildSequenceFromCalls(
  index: CodeIndexResult,
  language: string,
  resolved?: readonly ResolvedCall[],
): ArchLensSequenceResult | null {
  const calls = index.calls ?? []
  const precise = resolved !== undefined && resolved.length > 0 ? resolved : undefined
  if (precise === undefined && calls.length === 0) return null
  // Cross-file symbol resolution: aliased/default imports, barrels and
  // `export { x } from` chains, and tsconfig path aliases all resolve through
  // this table (symbols.ts). Without it a bare import-list match drops every
  // call whose local name differs from the exported name.
  const table = buildSymbolTable(index)
  // Aggregate edges caller-package → callee-package with the symbols seen and
  // the first caller file (explain evidence). Edges whose CALLER is a test
  // file are dropped: fixture-only calls would inflate the production call
  // graph with edges that never run in the product (e.g. acp → tools via
  // tests/edges.spec.ts).
  const edges = new Map<string, { to: string; syms: Set<string>; file?: string }>()
  const add = (callerPkg: string, calleePkg: string, symbol: string, fromFile: string): void => {
    if (callerPkg === calleePkg) return
    const key = `${callerPkg}\u0000${calleePkg}`
    const existing = edges.get(key)
    if (existing !== undefined) {
      existing.syms.add(symbol)
      if (existing.file === undefined) existing.file = fromFile
    } else {
      edges.set(key, { to: calleePkg, syms: new Set([symbol]), file: fromFile })
    }
  }
  if (precise !== undefined) {
    // Compiler-resolved edges: both endpoints are DECLARATION files, so the
    // package pair needs no import-binding guesswork — this is the precise
    // source when the codeResolve service produced one.
    for (const call of precise) {
      const fromFile = normalizePath(call.fromFile)
      if (isTestFile(fromFile)) continue
      const callerPkg = packageOfPath(table, fromFile)
      const calleePkg = packageOfPath(table, normalizePath(call.toFile))
      if (callerPkg === undefined || calleePkg === undefined) continue
      add(callerPkg, calleePkg, call.toSymbol ?? call.toFile, fromFile)
    }
  }
  // Syntax-level fallback (and the only path without a compiler frontend).
  if (edges.size === 0) {
    for (const edge of calls) {
      const fromFile = normalizePath(edge.fromFile)
      if (isTestFile(fromFile)) continue
      const callerPkg = packageOfPath(table, fromFile)
      if (callerPkg === undefined) continue
      // resolveCallTarget already returns undefined for same-package calls.
      const calleePkg = resolveCallTarget(table, edge)
      if (calleePkg === undefined) continue
      add(callerPkg, calleePkg, edge.to, fromFile)
    }
  }
  if (edges.size === 0) return null
  // Adjacency from entry packages (BFS, bounded, cycle-safe).
  const adjacency = new Map<string, Array<{ to: string; syms: Set<string>; file?: string }>>()
  for (const [key, info] of edges) {
    const [from] = key.split('\u0000')
    const list = adjacency.get(from!) ?? []
    const edge: { to: string; syms: Set<string>; file?: string } = { to: info.to, syms: info.syms }
    if (info.file !== undefined) edge.file = info.file
    list.push(edge)
    adjacency.set(from!, list)
  }
  const queue: string[] = []
  for (const pkg of index.packages) {
    if (pkg.entryFiles.length > 0) queue.push(pkg.id)
  }
  if (queue.length === 0) {
    // No entry packages: traverse the whole graph, most-cited packages first.
    const inDegree = new Map<string, number>()
    for (const [key] of edges) {
      const [, to] = key.split('\u0000')
      inDegree.set(to!, (inDegree.get(to!) ?? 0) + 1)
    }
    const sorted = [...index.packages].sort(
      (a, b) => (inDegree.get(b.id) ?? 0) - (inDegree.get(a.id) ?? 0))
    queue.push(...sorted.map(pkg => pkg.id))
  }
  const messages: ArchLensSequenceMessage[] = []
  const visited = new Set<string>()
  const callVerb = language === 'English' ? 'calls' : '调用'
  while (queue.length > 0 && messages.length < CODE_MESSAGE_LIMIT) {
    const pkg = queue.shift()!
    if (visited.has(pkg)) continue
    visited.add(pkg)
    for (const edge of adjacency.get(pkg) ?? []) {
      if (messages.length >= CODE_MESSAGE_LIMIT) break
      const symList = [...edge.syms]
      const shown = symList.slice(0, LABEL_SYMS)
      const more = symList.length - shown.length
      const label = `${callVerb} ${shown.map(sym => `${sym}()`).join('、')}${more > 0 ? ` 等 ${symList.length} 个` : ''}`
      const message: ArchLensSequenceMessage = { from: pkg, to: edge.to, label }
      if (symList.length > LABEL_SYMS) message.syms = symList.slice(0, SYMS_EVIDENCE)
      if (edge.file !== undefined) message.file = edge.file
      messages.push(message)
      if (!visited.has(edge.to)) queue.push(edge.to)
    }
  }
  if (messages.length < MIN_MESSAGES) return null
  // Node role metadata for every package appearing in the figure: hubs
  // (cited by ≥2 packages = shared services), entries (uncited sources that
  // orchestrate ≥2 packages = flow starts), then leaves. Order follows first
  // appearance in the messages, matching the client's lane order.
  const nodes = buildSequenceNodes(index, messages)
  return { source: 'code', messages, nodes }
}

/**
 * Fallback stage for the code view: when the static call graph yields no
 * cross-package edges (type-only imports, or calls resolved dynamically
 * through `ctx.get`), derive a package-level REFERENCE graph from the real
 * cross-package import edges instead. Still a static code fact (source
 * 'code') — it shows what the code actually references, not a runtime
 * sequence, and deliberately differs from the flow view's main-flow figure.
 * @param index - code index result.
 * @param language - role language (label wording).
 * @returns the reference figure, or null when there are no cross-package imports.
 */
export function buildSequenceFromImports(index: CodeIndexResult, language: string): ArchLensSequenceResult | null {
  const edges = importEdges(index)
  const verb = language === 'English' ? 'references' : '引用'
  const messages: ArchLensSequenceMessage[] = []
  // Deterministic order: package declaration order, targets in edge order.
  for (const pkg of index.packages) {
    const targets = edges.get(pkg.id)
    if (targets === undefined) continue
    for (const to of targets) {
      messages.push({ from: pkg.id, to, label: `${verb} ${to}` })
      if (messages.length >= CODE_MESSAGE_LIMIT) break
    }
    if (messages.length >= CODE_MESSAGE_LIMIT) break
  }
  if (messages.length < MIN_MESSAGES) return null
  const nodes = buildSequenceNodes(index, messages)
  return { source: 'code', messages, nodes }
}

/** Workspace-relative package path: entry file when available, else the
 * first source file, else the package directory. Entry files and entity
 * files are already workspace-relative in the code index. */
function packagePath(pkg: CodeIndexResult['packages'][number] | undefined, root: string): string {
  if (pkg === undefined) return ''
  const entry = pkg.entryFiles[0]
  if (entry !== undefined) return entry.replace(/\\/g, '/')
  const firstEntity = pkg.entities.find(entity => entity.file !== '')
  if (firstEntity !== undefined) return norm(firstEntity.file)
  return norm(pkg.path).replace(norm(root), '').replace(/^\/+/, '')
}

/**
 * Build per-package role metadata for the packages in the figure. Roles are
 * pure graph facts over the call edges: 'hub' = cited by ≥2 packages (the
 * shared-service signal); 'entry' = cited by nobody and orchestrating ≥2
 * packages (a flow source); 'leaf' = everything else. Entry files do NOT
 * participate — in large workspaces nearly every package has one, which
 * would flatten every node into 'entry'.
 */
function buildSequenceNodes(index: CodeIndexResult, messages: ArchLensSequenceMessage[]): ArchLensSequenceNode[] {
  const inDegree = new Map<string, number>()
  const outDegree = new Map<string, number>()
  for (const message of messages) {
    inDegree.set(message.to, (inDegree.get(message.to) ?? 0) + 1)
    outDegree.set(message.from, (outDegree.get(message.from) ?? 0) + 1)
  }
  const pkgById = new Map(index.packages.map(pkg => [pkg.id, pkg]))
  const nodes: ArchLensSequenceNode[] = []
  const seen = new Set<string>()
  const push = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    const pkg = pkgById.get(id)
    const citedBy = inDegree.get(id) ?? 0
    const cites = outDegree.get(id) ?? 0
    const role = citedBy >= HUB_CITED_BY
      ? 'hub'
      : citedBy === 0 && cites >= ENTRY_CITES
        ? 'entry'
        : 'leaf'
    nodes.push({ id, role, citedBy, cites, path: packagePath(pkg, index.root) })
  }
  for (const message of messages) {
    push(message.from)
    push(message.to)
  }
  return nodes
}

/**
 * Extract the doc's `## 时序` (sequence) section verbatim and parse it into
 * messages. Pure rule stage — zero LLM, deterministic. Supports mermaid
 * `sequenceDiagram` blocks (with `participant X as 别名` aliases) and plain
 * `A -> B: label` / `A→B: label` lines.
 * @param text - the section text (or whole doc; heading scan is cheap).
 * @returns parsed messages, possibly empty.
 */
export function parseSequenceSection(text: string): ArchLensSequenceMessage[] {
  const messages: ArchLensSequenceMessage[] = []
  const aliases = new Map<string, string>()
  const block = /```mermaid\s*\n([\s\S]*?)```/.exec(text)
  const body = block === null ? text : block[1]!
  const inDiagram = block !== null
  // Participant names may be Chinese (docs are written in the role language),
  // so the name classes exclude whitespace/arrow/colon instead of whitelisting
  // ASCII. An optional leading list marker ("1. ") is tolerated.
  const lineRe = /^\s*(?:\d+[.、]\s+)?([^\s:>\-]+)\s*(?:->>|-->>|->|-->|→)\s*([^\s:>\-]+)\s*(?::\s*(.+))?$/
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('```')) continue
    if (inDiagram) {
      const participant = /^participant\s+([A-Za-z0-9_\-./]+)(?:\s+as\s+(.+))?$/.exec(line)
      if (participant !== null) {
        if (participant[2] !== undefined) aliases.set(participant[1]!, participant[2]!.trim())
        continue
      }
      if (/^(note|activate|deactivate|loop|alt|else|opt|par|end)\b/i.test(line)) continue
    }
    const match = lineRe.exec(line)
    if (match === null) continue
    // Groups: 1=from, 2=to, 3=label (the arrow alternation is non-capturing).
    const from = aliases.get(match[1]!) ?? match[1]!
    const to = aliases.get(match[2]!) ?? match[2]!
    if (from === to) continue
    const label = (match[3] ?? '').trim().slice(0, 60)
    messages.push({ from, to, label })
    if (messages.length >= MESSAGE_LIMIT) break
  }
  return messages
}

/**
 * Stage 2 (doc): locate the architecture doc, extract its `## 时序` section,
 * and parse it verbatim into messages.
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param language - role language (doc candidate ordering).
 * @returns the doc-sourced figure, or null when no usable section exists.
 */
export async function extractSequenceFromDoc(
  fs: FileSystem,
  root: string,
  language: string,
): Promise<ArchLensSequenceResult | null> {
  // Scan the resolved doc set (whitelist + docs/ sweep + one-hop links,
  // language variants already merged to ONE read per logical doc): the first
  // doc whose「时序」section parses into a real diagram decides, so a thin
  // hub doc that only links the detail file still lands the doc chain.
  // README is excluded as a hub (usage TOC, not an architecture claim); the
  // docs/ sweep covers diagrams-style docs.
  for (const docPath of await resolveDocSet(fs, root, language, ['README.md'])) {
    const target = await fs.resolve(docPath)
    const info = await fs.stat(target)
    if (info === undefined || info.type !== 'file') continue
    const text = (await fs.readText(target)).slice(0, DOC_READ_BYTES)
    const section = sectionText(text, '时序')
    if (section === null) continue
    const messages = parseSequenceSection(section)
    if (messages.length < MIN_MESSAGES) continue
    return { source: 'doc', messages, ref: `${workspaceRelative(root, docPath)}#时序` }
  }
  return null
}

/** Extract the level-2 section with the given title (until the next ≤2 heading). */
export function sectionText(text: string, title: string): string | null {
  const lines = text.split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    const heading = HEADING_RE.exec(lines[i]!.trim())
    if (heading !== null && heading[1]!.length === 2 && heading[2]!.trim() === title) {
      start = i + 1
      break
    }
  }
  if (start < 0) return null
  const out: string[] = []
  for (let i = start; i < lines.length; i += 1) {
    const heading = HEADING_RE.exec(lines[i]!.trim())
    if (heading !== null && heading[1]!.length <= 2) break
    out.push(lines[i]!)
  }
  return out.join('\n').trim()
}

/** Read the sequence cache: object format, legacy raw arrays map to 'flow'.
 * Method-level results live under a `-methods` suffix so entity and method
 * figures never collide. Only a cache written against the CURRENT facts
 * version is served (stale → null → regenerate). */
export async function readSeqCache(fs: FileSystem, root: string, language: string, methods = false): Promise<ArchLensSequenceResult | null> {
  try {
    const target = await fs.resolve(cacheName(SEQ_CACHE, language, methods), { cwd: root })
    const factsVersion = await readFactVersion(fs, root)
    const data = await readVersionedCache<unknown>(fs, target, factsVersion)
    if (data === null) return null
    const parsed = data
    if (Array.isArray(parsed)) {
      const messages = parsed as ArchLensSequenceMessage[]
      if (messages.length === 0) return null
      return { source: 'flow', messages }
    }
    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as { source?: unknown; messages?: unknown; ref?: unknown }
      if ((obj.source === 'doc' || obj.source === 'flow') && Array.isArray(obj.messages) && obj.messages.length > 0) {
        const result: ArchLensSequenceResult = { source: obj.source, messages: obj.messages as ArchLensSequenceMessage[] }
        if (typeof obj.ref === 'string' && obj.ref !== '') result.ref = obj.ref
        return result
      }
    }
    return null
  } catch {
    return null
  }
}

/** Persist a doc-sourced figure so subsequent reads skip the doc scan.
 * 统一写入口：时序图依赖图上出现的包（from/to，规则在 figureDeps）。 */
export async function writeSeqCache(
  fs: FileSystem,
  root: string,
  language: string,
  result: ArchLensSequenceResult,
  sandboxPolicy?: SandboxExecutionPolicy,
  methods = false,
): Promise<void> {
  const factsVersion = await readFactVersion(fs, root)
  await writeFigure(fs, root, 'seq', language, factsVersion, result, { methods, policy: sandboxPolicy })
}

/**
 * READ-ONLY sequence figure: serve the versioned cache when its facts
 * version matches; null when absent/stale. NEVER generates (no code-graph
 * computation, no doc extraction, no LLM, no cache write) — generation is
 * owned by the write paths (AI 生成 / regenerate).
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param language - role language (cache key).
 * @param methods - 🔬 方法级 cache variant.
 * @returns the cached figure, or null when no matching cache exists.
 */
export async function readSequence(
  fs: FileSystem,
  root: string,
  language: string,
  methods = false,
): Promise<ArchLensSequenceResult | null> {
  const cached = await readSeqCache(fs, root, language, methods)
  if (cached !== null) debug(`[arch-lens] sequence: served from cache (read-only, lang=${language})`)
  return cached
}

/**
 * The resolution chain: code call graph → cached result → doc section →
 * LLM induction. The LLM stage writes its own cache (raw array) via
 * writeStructuredCache; the doc stage caches the parsed object here.
 * With prefer 'flow' (the main-flow sequence view), the static call-graph
 * stage is skipped: the caller wants the core main-flow sequence, so the
 * chain starts at the cache and falls through doc extraction to LLM
 * induction.
 * @param ctx - host context (llm services for the fallback stage).
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param sessionId - session whose id identifies the induction's LLM calls to
 *   the provider.
 * @param index - code index result (raw call edges for stage 1).
 * @param language - role language.
 * @param sandboxPolicy - session-scoped policy for cache writes.
 * @param prefer - 'code' (default) prefers the static call graph; 'flow'
 *   resolves the main-flow sequence only (cache → doc → LLM).
 * @param methodLevel - 🔬 方法级: skip the shared (entity-level) profile and
 *   induce from the method-level summary (methods + call edges).
 * @param force - regenerate even when the versioned cache would hit (the
 *   registry's unified force semantic; doc/profile/LLM stages still write).
 * @returns the figure, or null when no stage produced usable data.
 */
export async function resolveSequence(
  ctx: Context,
  fs: FileSystem,
  root: string,
  sessionId: SessionId | null,
  index: CodeIndexResult,
  language: string,
  sandboxPolicy?: SandboxExecutionPolicy,
  prefer: 'code' | 'flow' = 'code',
  methodLevel = false,
  force = false,
): Promise<ArchLensSequenceResult | null> {
  debug(`[arch-lens] resolveSequence: prefer=${prefer} force=${force} calls=${index.calls?.length ?? 0} packages=${index.packages.length}`)
  if (prefer === 'code') {
    // Compiler frontend first (when the codeResolve service is mounted and the
    // language has an adapter), then the syntax-level call graph, then the
    // import-reference view. Each stage is strictly a refinement of the next.
    const resolved = await preciseCalls(ctx, fs, root, index, sandboxPolicy)
    const fromCalls = buildSequenceFromCalls(index, language, resolved?.calls)
    if (fromCalls !== null) {
      debug(`[arch-lens] resolveSequence: source=code (${fromCalls.messages.length} messages${resolved === undefined ? '' : ', precise'})`)
      return fromCalls
    }
    // Fallback: no static call edges (type-only imports / dynamic wiring such
    // as ctx.get) — derive the code view from the real cross-package import
    // references instead, so it still shows a genuine code fact that differs
    // from the flow view.
    const fromImports = buildSequenceFromImports(index, language)
    if (fromImports !== null) {
      debug(`[arch-lens] resolveSequence: source=code (import references, ${fromImports.messages.length} messages)`)
      return fromImports
    }
  }
  const cached = force ? null : await readSeqCache(fs, root, language, methodLevel)
  if (cached !== null) {
    debug(`[arch-lens] resolveSequence: source=${cached.source} (cached${methodLevel ? ', method-level' : ''})`)
    return cached
  }
  const fromDoc = await extractSequenceFromDoc(fs, root, language)
  if (fromDoc !== null) {
    debug(`[arch-lens] resolveSequence: source=doc (${fromDoc.messages.length} messages)`)
    await writeSeqCache(fs, root, language, fromDoc, sandboxPolicy, methodLevel)
    return fromDoc
  }
  // Stage: shared analysis profile (consumed AFTER code/doc, BEFORE the
  // chain-own LLM induction). Messages are cross-checked against the
  // profile's validated coreIds, so the figure cannot cite invented packages.
  // Skipped in method-level mode: the shared profile is entity-level by design.
  if (!methodLevel) {
    const profile = await ensureAnalysisProfile(ctx, fs, root, sessionId, index, language, sandboxPolicy)
    if (profile.seqMessages !== undefined && profile.seqMessages.length >= MIN_MESSAGES) {
      const idSet = new Set(profile.coreIds)
      const messages = profile.seqMessages.filter(message =>
        idSet.has(message.from) && idSet.has(message.to) && message.from !== message.to && message.label !== '')
      if (messages.length >= MIN_MESSAGES) {
        debug(`[arch-lens] resolveSequence: source=flow (shared profile, ${messages.length} messages)`)
        const result: ArchLensSequenceResult = { source: 'flow', messages }
        await writeSeqCache(fs, root, language, result, sandboxPolicy, methodLevel)
        return result
      }
    }
  }
  debug(`[arch-lens] resolveSequence: no code/doc data — falling to LLM induction${methodLevel ? ' (method-level)' : ''}`)
  // Phase 1 prior draft: a stale seq cache seeds revision instead of a blank
  // induction (force skips it — 🔁 全量重建 stays the clean escape hatch).
  let priorMessages: unknown[] | null = null
  if (!force) {
    const priorTarget = await fs.resolve(cacheName(SEQ_CACHE, language, methodLevel), { cwd: root }).catch(() => null)
    if (priorTarget !== null) {
      const stale = await readStalePrior<unknown>(fs, priorTarget, await readFactVersion(fs, root))
      if (Array.isArray(stale)) priorMessages = stale
      else if (typeof stale === 'object' && stale !== null && Array.isArray((stale as { messages?: unknown }).messages)) {
        priorMessages = (stale as { messages: unknown[] }).messages
      }
    }
  }
  const generated = await writeStructuredCache(ctx, fs, root, sessionId, index, language, 'seq', sandboxPolicy, methodLevel, priorMessages)
  if (Array.isArray(generated) && generated.length > 0) {
    return { source: 'flow', messages: generated as ArchLensSequenceMessage[] }
  }
  return null
}

/**
 * Compiler-resolved call edges for this workspace, or undefined when the
 * `codeResolve` service is absent, has no adapter for the language, or fails.
 * Precision is an enhancement: every failure path degrades to the syntax-level
 * graph, and the disk cache (keyed by factsVersion) makes the second call cheap.
 * @param ctx - host context carrying the optional codeResolve service.
 * @param fs - filesystem service (cache + facts version).
 * @param root - workspace root.
 * @param index - the syntax-level index (package/file inventory).
 * @param sandboxPolicy - session-scoped policy for the resolver cache write.
 * @returns resolved calls, or undefined to keep the syntax-level graph.
 */
export async function preciseCalls(
  ctx: Context,
  fs: FileSystem,
  root: string,
  index: CodeIndexResult,
  sandboxPolicy?: SandboxExecutionPolicy,
): Promise<ResolveOutcome | undefined> {
  const language = index.language === 'typescript' || index.language === 'python' ? index.language : undefined
  if (language === undefined) return undefined
  const resolver = ctx.get('codeResolve') as CodeResolver | undefined
  if (resolver === undefined || !resolver.available(language)) return undefined
  try {
    const factsVersion = await readFactVersion(fs, root)
    const outcome = await resolver.resolve({
      root,
      language,
      packages: index.packages,
      files: workspaceFilesOf(index, language),
      factsVersion,
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
    })
    debug(`[arch-lens] precise calls: adapter=${outcome.adapter} edges=${outcome.calls.length}${outcome.notes === undefined ? '' : ` notes=${outcome.notes.join('; ')}`}`)
    return outcome.calls.length === 0 && outcome.notes === undefined ? undefined : outcome
  } catch (error) {
    debug(`[arch-lens] precise calls unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
