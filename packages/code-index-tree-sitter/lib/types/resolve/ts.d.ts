/**
 * TypeScript adapter for the code-resolution seam: runs the TypeScript
 * compiler in-process and turns every call site into "which declaration does
 * this reach".
 *
 * Two measured facts shape this file (see docs/design-precise-call-graph.md):
 *  - a default `ts.createProgram` over a 1.3 MB repo took 44.8 s, almost all of
 *    it loading `node_modules/**\/*.d.ts` the graph never needs; a host that
 *    resolves ONLY workspace modules brings that to 9.6 s;
 *  - `noLib: true` removes the remaining standard-library parse and lands at
 *    ~2 s, because calls into built-ins (`Array.map`) are not edges we keep.
 *
 * Module resolution is ours (not node's): relative paths and workspace package
 * names (read from each package's manifest, plus tsconfig `paths` aliases) map
 * to source files; everything else resolves to `undefined` and is therefore
 * never loaded. `typescript` itself is imported lazily so a missing/odd install
 * degrades this adapter instead of taking the whole provider down.
 * @module @deepseek-ai/dsh-code-index-tree-sitter/src/resolve/ts
 */
import type { ResolveRequest, ResolvedCall } from '@deepseek-ai/dsh-code-index';
/**
 * Resolve every call site of a TypeScript workspace.
 * @param request - workspace packages/files plus tsconfig aliases.
 * @returns resolved calls (workspace-internal only) and non-fatal notes.
 */
export declare function resolveTypeScript(request: ResolveRequest): Promise<{
    adapter: string;
    calls: ResolvedCall[];
    notes: string[];
}>;
//# sourceMappingURL=ts.d.ts.map