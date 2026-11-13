/**
 * Python adapter for the code-resolution seam: runs the bundled worker
 * (`python/worker.py`) as a child process and exchanges one JSON line per
 * request. Python has no in-process frontend available to a Node host, so the
 * cost model differs from TypeScript: a one-shot interpreter start (~50 ms)
 * plus jedi inference per call site, bounded by the worker's own budget.
 *
 * The interpreter is discovered once per process. When none is found the
 * adapter reports itself unavailable and the resolver falls back to the syntax
 * layer 鈥?a missing Python must never break the desk.
 * @module @deepseek-ai/dsh-code-index-tree-sitter/src/resolve/python
 */
import type { ResolveRequest, ResolvedCall } from '@deepseek-ai/dsh-code-index';
/**
 * The interpreter command for this machine, or undefined when Python is absent.
 * Cached: probing spawns processes, and this runs on every resolution request.
 * @returns argv prefix (`['python3']` / `['py', '-3']`), or undefined.
 */
export declare function pythonInterpreter(): string[] | undefined;
/**
 * Resolve Python call sites through the worker.
 * @param request - workspace packages/files; `signal` aborts the child process.
 * @returns resolved calls plus the adapter id (`python-jedi` / `python-ast`).
 * @throws when Python is unavailable or the worker fails/times out.
 */
export declare function resolvePython(request: ResolveRequest): Promise<{
    adapter: string;
    calls: ResolvedCall[];
    notes: string[];
}>;
//# sourceMappingURL=python.d.ts.map