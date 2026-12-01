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
import type { Context } from '@deepseek-ai/cordis';
import type { FileSystem } from '@deepseek-ai/dsh-fs';
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { CodeIndexResult } from '@deepseek-ai/dsh-code-index';
import type { ArchLensCoreGraph, ArchLensGraph } from './types.ts';
/**
 * The AUTHORITATIVE core cache file name, exported for the figure registry
 * (`figures.ts`): consumers must never re-spell cache names.
 * @param language - role language.
 * @param methods - 🔬 method-level variant.
 * @returns the CACHE_DIR-relative cache file name.
 */
export declare function coreCacheName(language: string, methods?: boolean): string;
/** Provenance of the READ-path rule fallback, surfaced as the figure's `ref`. */
export declare const RULE_CORE_REF = "\u89C4\u5219\u515C\u5E95\uFF1A\u5DE5\u4F5C\u533A\u81EA\u8EAB\u7684\u626B\u63CF\u4E8B\u5B9E\uFF08\u226425 \u4E2A\u5305\u5168\u53D6\uFF1B\u66F4\u5927\u7684\u5DE5\u4F5C\u533A\u6309\u626B\u63CF\u4F9D\u8D56\u5EA6\u53D6 25 \u4E2A\uFF09\uFF0C\u96F6 LLM\u3001\u4E0D\u843D\u76D8";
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
export declare function ruleCoreFromGraph(graph: ArchLensGraph): ArchLensCoreGraph | null;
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
export declare function readCore(fs: FileSystem, root: string, language: string, methods?: boolean): Promise<ArchLensCoreGraph | null>;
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
export declare function coreGraph(ctx: Context, fs: FileSystem, root: string, sessionId: SessionId | null, index: CodeIndexResult, language: string, force: boolean, sandboxPolicy?: SandboxExecutionPolicy, methods?: boolean): Promise<ArchLensCoreGraph | {
    error: string;
}>;
//# sourceMappingURL=core.d.ts.map