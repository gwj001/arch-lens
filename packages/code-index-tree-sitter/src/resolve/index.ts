/**
 * Precise call-resolution service: picks the per-language adapter, caches the
 * result against the caller's facts version, and never throws past the seam —
 * a failed adapter degrades to "no precise edges", because the syntax layer
 * already produced a usable graph.
 *
 * Cache discipline mirrors the code-index disk cache: `index/.arch-lens-resolve.json`
 * is `{ v: factsVersion, s: schema, data }`, an unknown facts version (0) is
 * neither read nor written, and a foreign version/schema/language is a miss.
 * @module @deepseek-ai/dsh-code-index-tree-sitter/src/resolve
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import type { ResolveLanguage, ResolveOutcome, ResolveRequest, ResolvedCall } from '@deepseek-ai/dsh-code-index'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { resolvePython, pythonInterpreter } from './python.ts'
import { resolveTypeScript } from './ts.ts'

/** Cache file, shared with the other index artifacts under `index/`. */
const CACHE_FILE = 'index/.arch-lens-resolve.json'
/** Payload schema revision; bump when ResolvedCall gains/loses fields.
 * v2: v1 could cache an EMPTY result produced by the absolute-path bug (every
 * rootName joined to a bogus path), so those entries must not be reused. */
const CACHE_SCHEMA = 2

/** On-disk envelope. */
interface ResolveCacheEnvelope {
  v: number
  s: number
  data: {
    language: string
    adapter: string
    calls: ResolvedCall[]
    notes?: string[]
  }
}

/** One per-language adapter behind the `codeResolve` service. */
export interface LanguageAdapter {
  /** Adapter id reported in the outcome (`typescript`, `python-jedi`, ...). */
  id: string
  /** Whether this machine can run the adapter right now (cheap, synchronous). */
  available(): boolean
  /** Resolve the workspace slice into declaration-level call edges. */
  resolve(request: ResolveRequest): Promise<{ adapter: string; calls: ResolvedCall[]; notes: string[] }>
}

/**
 * The language registry: the ONLY place a new language is added. Each adapter
 * owns its carrier (TypeScript runs in-process, Python in a child interpreter)
 * and the seam contract stays untouched — the service just dispatches by
 * `request.language`. A language without an entry (e.g. Java today) simply
 * resolves to "precision unavailable" and the syntax layer answers.
 */
export const ADAPTERS: Partial<Record<ResolveLanguage, LanguageAdapter>> = {
  typescript: {
    id: 'typescript',
    available: () => true,
    resolve: resolveTypeScript,
  },
  python: {
    id: 'python',
    available: () => pythonInterpreter() !== undefined,
    resolve: resolvePython,
  },
  // java: { id: 'java', available: () => javaparserBridgeAvailable(), resolve: resolveJava },
}

/**
 * The `codeResolve` service backed by the language registry.
 *
 * NOTE: this extends cordis's `Service` directly instead of the seam's
 * `CodeResolver` class. When DSH runs from source, tsx's tsconfig `paths` map
 * every `@deepseek-ai/*` import — including the plugin's — onto the HARNESS
 * copy of the package, which may not export a symbol this independent repo
 * just added. Value-importing `CodeResolver` therefore fails to load the whole
 * plugin row; the seam type is imported type-only and this service satisfies it
 * structurally (cordis registers by service name, not by class identity).
 */
export class CodeResolveService extends Service {
  private readonly fs: FileSystem
  /** One in-flight request per (language, factsVersion, root). */
  private readonly inFlight = new Map<string, Promise<ResolveOutcome>>()

  constructor(ctx: Context, fs: FileSystem) {
    super(ctx, 'codeResolve')
    this.fs = fs
  }

  available(language: ResolveLanguage): boolean {
    return ADAPTERS[language]?.available() === true
  }

  async resolve(request: ResolveRequest): Promise<ResolveOutcome> {
    const key = `${request.language}\u0000${String(request.factsVersion ?? 0)}\u0000${request.root}`
    const running = this.inFlight.get(key)
    if (running !== undefined) return running
    const run = this.run(request).finally(() => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key)
    })
    this.inFlight.set(key, run)
    return run
  }

  private async run(request: ResolveRequest): Promise<ResolveOutcome> {
    const factsVersion = request.factsVersion ?? 0
    const cached = factsVersion > 0 ? await this.readCache(request, factsVersion) : null
    if (cached !== null) return cached
    request.signal?.throwIfAborted()

    const adapter = ADAPTERS[request.language]
    if (adapter === undefined) throw new Error(`no resolve adapter for ${request.language}`)
    const result = await adapter.resolve(request)
    const outcome: ResolveOutcome = {
      adapter: result.adapter,
      calls: result.calls,
      ...(result.notes.length === 0 ? {} : { notes: result.notes }),
    }
    if (factsVersion > 0) await this.writeCache(request, factsVersion, outcome)
    return outcome
  }

  /** Resolve the cache target under the workspace root, or null. */
  private async cacheTarget(root: string): Promise<FsTarget | null> {
    try {
      return await this.fs.resolve(CACHE_FILE, { cwd: root })
    } catch {
      return null
    }
  }

  private async readCache(request: ResolveRequest, factsVersion: number): Promise<ResolveOutcome | null> {
    const target = await this.cacheTarget(request.root)
    if (target === null) return null
    try {
      const info = await this.fs.stat(target)
      if (info === undefined || info.type !== 'file') return null
      const parsed = JSON.parse(await this.fs.readText(target)) as Partial<ResolveCacheEnvelope>
      if (parsed.v !== factsVersion || parsed.s !== CACHE_SCHEMA) return null
      const data = parsed.data
      if (data === undefined || data.language !== request.language || !Array.isArray(data.calls)) return null
      return {
        adapter: typeof data.adapter === 'string' ? data.adapter : 'cache',
        calls: data.calls,
        ...(Array.isArray(data.notes) && data.notes.length > 0 ? { notes: data.notes } : {}),
      }
    } catch {
      return null
    }
  }

  private async writeCache(request: ResolveRequest, factsVersion: number, outcome: ResolveOutcome): Promise<void> {
    const target = await this.cacheTarget(request.root)
    if (target === null) return
    const envelope: ResolveCacheEnvelope = {
      v: factsVersion,
      s: CACHE_SCHEMA,
      data: {
        language: request.language,
        adapter: outcome.adapter,
        calls: outcome.calls,
        ...(outcome.notes === undefined ? {} : { notes: outcome.notes }),
      },
    }
    try {
      await this.fs.writeText(target, JSON.stringify(envelope), undefined, undefined, request.sandboxPolicy)
    } catch (error) {
      // A cache write is an optimization: never fail the resolution over it.
      console.warn(`[code-resolve] cache write failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export default CodeResolveService
