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
import type { Context } from '@deepseek-ai/cordis';
import { Service } from '@deepseek-ai/cordis';
import type { ResolveLanguage, ResolveOutcome, ResolveRequest, ResolvedCall } from '@deepseek-ai/dsh-code-index';
import type { FileSystem } from '@deepseek-ai/dsh-fs';
/** One per-language adapter behind the `codeResolve` service. */
export interface LanguageAdapter {
    /** Adapter id reported in the outcome (`typescript`, `python-jedi`, ...). */
    id: string;
    /** Whether this machine can run the adapter right now (cheap, synchronous). */
    available(): boolean;
    /** Resolve the workspace slice into declaration-level call edges. */
    resolve(request: ResolveRequest): Promise<{
        adapter: string;
        calls: ResolvedCall[];
        notes: string[];
    }>;
}
/**
 * The language registry: the ONLY place a new language is added. Each adapter
 * owns its carrier (TypeScript runs in-process, Python in a child interpreter)
 * and the seam contract stays untouched — the service just dispatches by
 * `request.language`. A language without an entry (e.g. Java today) simply
 * resolves to "precision unavailable" and the syntax layer answers.
 */
export declare const ADAPTERS: Partial<Record<ResolveLanguage, LanguageAdapter>>;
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
export declare class CodeResolveService extends Service {
    private readonly fs;
    /** One in-flight request per (language, factsVersion, root). */
    private readonly inFlight;
    constructor(ctx: Context, fs: FileSystem);
    available(language: ResolveLanguage): boolean;
    resolve(request: ResolveRequest): Promise<ResolveOutcome>;
    private run;
    /** Resolve the cache target under the workspace root, or null. */
    private cacheTarget;
    private readCache;
    private writeCache;
}
export default CodeResolveService;
//# sourceMappingURL=index.d.ts.map