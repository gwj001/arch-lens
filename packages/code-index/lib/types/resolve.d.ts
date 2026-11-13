/**
 * Precise call-resolution capability seam (the "compiler frontend" layer).
 *
 * `CodeIndex` (syntax) answers "where are the calls written"; this seam answers
 * "which declaration does each call reach". The two are deliberately separate
 * services: the syntax layer is fast, cross-language and always mounted, while
 * precise resolution needs a per-language frontend (TypeScript's checker, a
 * Python worker) and must be optional — when it is unavailable or too slow the
 * index layer's answer is still served.
 *
 * An implementation registers a `CodeResolver` service and dispatches to one
 * adapter per language. Adapters are swappable: the contract only fixes the
 * input (workspace packages/files) and the output (caller → callee, both inside
 * the workspace), never how a language is parsed.
 * @module @deepseek-ai/dsh-code-index/src/resolve
 */
import { Context, Service } from '@deepseek-ai/cordis';
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox';
import type { CodePackage } from './types.ts';
/** One resolved call: caller symbol → callee declaration, both inside the workspace. */
export interface ResolvedCall {
    /** Caller source file, relative to the workspace root (`/` separators). */
    fromFile: string;
    /** Enclosing function/method/class name of the call site, when resolvable. */
    fromSymbol?: string;
    /** Callee declaration file, relative to the workspace root. */
    toFile: string;
    /** Callee symbol name as declared (`launch`, `Store.open`, ...). */
    toSymbol?: string;
    /** 1-based line of the call site. */
    line?: number;
    /** Call kind: a plain call or a `new`/constructor invocation. */
    kind?: 'call' | 'new';
}
/** One resolution request: the workspace slice an adapter must resolve. */
export interface ResolveRequest {
    /** Absolute workspace root. */
    root: string;
    /** Primary language of the request; adapters are selected by it. */
    language: 'typescript' | 'python';
    /** Packages discovered by the syntax layer (paths are absolute). */
    packages: readonly CodePackage[];
    /** Source files of that language, relative to the workspace root. */
    files: readonly string[];
    /** tsconfig `compilerOptions.paths`, when the syntax layer read them. */
    pathAliases?: Record<string, string[]>;
    /** Directory the path aliases resolve against, workspace-relative. */
    baseUrl?: string;
    /** The caller's change anchor (arch-lens: the scanned graph's `generatedAt`).
     * 0/omitted = unknown ⇒ the resolver neither reads nor writes its disk cache. */
    factsVersion?: number;
    /** Session-scoped policy for the resolver's cache writes (same contract as
     * the index cache: the writable root derives from the calling session). */
    sandboxPolicy?: SandboxExecutionPolicy;
    /** Cooperative cancellation (RPC abort, workspace switch). */
    signal?: AbortSignal;
}
/** The result of one resolution request. */
export interface ResolveOutcome {
    /** Adapter that produced the result (`typescript`, `python-jedi`, `python-ast`). */
    adapter: string;
    /** Resolved calls, workspace-internal only. */
    calls: ResolvedCall[];
    /** Non-fatal diagnostics: fallbacks used, budgets hit, files skipped. */
    notes?: string[];
}
/** Languages a resolver may be asked about. */
export type ResolveLanguage = ResolveRequest['language'];
declare module '@deepseek-ai/cordis' {
    interface Context {
        codeResolve: CodeResolver;
    }
}
/**
 * Precise call-resolution service definition. Consumers must treat a missing
 * service (or a rejected promise) as "precision unavailable" and keep the
 * syntax-layer result — this layer only ever refines.
 */
export declare abstract class CodeResolver extends Service {
    constructor(ctx: Context);
    /**
     * Resolve every call site of one language inside the workspace.
     * @param request - workspace slice and cancellation signal.
     * @returns resolved calls plus the adapter that produced them.
     */
    abstract resolve(request: ResolveRequest): Promise<ResolveOutcome>;
    /**
     * Whether an adapter for this language can run on this machine right now
     * (e.g. the Python worker needs an interpreter). Cheap and synchronous.
     * @param language - language id.
     */
    abstract available(language: ResolveLanguage): boolean;
}
export default CodeResolver;
//# sourceMappingURL=resolve.d.ts.map