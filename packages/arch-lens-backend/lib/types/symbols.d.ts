/**
 * Cross-file symbol resolution over a code index (the "lightweight binder").
 *
 * The tree-sitter provider only records syntax: a call site knows the callee's
 * written name, and an import knows its module specifier. Linking one to the
 * other is a RESOLUTION step, and doing it with the raw import list alone
 * breaks on the common shapes:
 *
 *   import { launch as go } from './a'   →  go()        (aliased named import)
 *   import launch from './a'             →  launch()    (default import)
 *   export { launch } from './impl'      →  barrel re-export
 *   import { x } from '@/lib/x'          →  tsconfig path alias
 *
 * This module builds the tables that fix those: per-file imports with their
 * local→exported bindings, per-file export tables (including re-exports), and
 * a specifier resolver that understands relative paths, tsconfig `paths`
 * aliases, and workspace package names. Everything here is syntax-level and
 * offline — no type checker, no LSP — so `obj.method()` still needs a type to
 * resolve; that boundary is deliberate (see the seam's "semantic backends").
 * @module @deepseek-ai/dsh-arch-lens-backend/src/symbols
 */
import type { CallEdge, CodeExport, CodeImport, CodeIndexResult, CodePackage, ResolvedCall } from '@deepseek-ai/dsh-code-index';
/** Normalize a path for map keys (`\` → `/`, strip `./` segments anywhere). */
export declare function normalizePath(path: string): string;
/** The resolution tables for one workspace index. */
export interface SymbolTable {
    /** Workspace root (absolute). */
    root: string;
    /** Packages of the index. */
    packages: CodePackage[];
    /** Relative file → owning package id. */
    packageOfFile: Map<string, string>;
    /** Relative file → its import edges. */
    importsOfFile: Map<string, CodeImport[]>;
    /** Relative file → exported name → export entry. */
    exportsOfFile: Map<string, Map<string, CodeExport>>;
    /** tsconfig `paths` aliases (best-effort). */
    pathAliases: Record<string, string[]>;
    /** Workspace-relative baseUrl anchoring the aliases. */
    baseUrl: string;
}
/**
 * Build the resolution tables from an index result.
 * @param index - the workspace code index.
 * @returns the symbol table (maps are always populated; aliases may be empty).
 */
export declare function buildSymbolTable(index: CodeIndexResult): SymbolTable;
/** Owning package of a relative file: table hit, else the package whose root prefixes it. */
export declare function packageOfPath(table: SymbolTable, file: string): string | undefined;
/** Resolve a specifier to a package (and the file when it lands on one). */
export declare function resolveSpecifier(table: SymbolTable, spec: string, fromFile: string): {
    pkg: string;
    file?: string;
} | undefined;
/**
 * Workspace-relative source files of one language, derived from the index
 * (declaration files, import sites and re-export files). Used as the input set
 * for precise resolution — a file that declares nothing and imports nothing
 * cannot contain a resolvable call.
 * @param index - workspace code index.
 * @param language - language id (`typescript` / `python`).
 * @returns relative file paths, `/`-separated, unique.
 */
export declare function workspaceFilesOf(index: CodeIndexResult, language: string): string[];
/**
 * Package-level call edges aggregated from compiler-resolved calls: every
 * `(caller package, callee package)` pair with the symbols and caller files it
 * was seen in. Same-file/same-package calls are dropped (the graph is
 * package-level); an empty result means the precise pass found nothing
 * cross-package and the caller should fall back to import references.
 * @param index - workspace code index (package/file inventory).
 * @param calls - resolution output of the `codeResolve` service.
 * @returns one entry per package pair, symbols de-duplicated in first-seen order.
 */
export interface PackageCallEdge {
    /** Caller package id. */
    from: string;
    /** Callee package id. */
    to: string;
    /** Callee symbol names observed on this pair. */
    symbols: string[];
    /** Caller files that produced the pair. */
    files: string[];
}
/**
 * Aggregate resolved calls into package pairs.
 * @param index - workspace code index.
 * @param calls - compiler-resolved calls.
 * @returns package-level edges with their symbols.
 */
export declare function aggregatePackageCalls(index: CodeIndexResult, calls: readonly ResolvedCall[]): PackageCallEdge[];
/**
 * Resolve a call edge to the package that owns the callee.
 * @param table - symbol table for the workspace.
 * @param edge - one raw call edge from the index.
 * @returns the callee package id, or undefined when it cannot be linked.
 */
export declare function resolveCallTarget(table: SymbolTable, edge: CallEdge): string | undefined;
//# sourceMappingURL=symbols.d.ts.map