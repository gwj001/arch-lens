/**
 * Wire types for the code-index capability seam: language-aware entity,
 * import, and composition extraction over a workspace, powering precise
 * architecture graphs and code-grounded explain prompts.
 * @module @deepseek-ai/dsh-code-index/src/types
 */
/** One code entity (class/interface/function/method/field/enum/type/module). */
export interface CodeEntity {
    /** Entity name (class name, function name, method name, ...). */
    name: string;
    /** Entity kind — drives graph shape (ER entities, class trees). */
    kind: 'class' | 'interface' | 'function' | 'method' | 'field' | 'enum' | 'type' | 'module';
    /** Source file path, relative to the workspace root (`/` separators). */
    file: string;
    /** 1-based start line in the source file. */
    line: number;
    /** Directly-contained child entities (composition: class → methods/fields). */
    children?: CodeEntity[];
    /** Decorator/annotation/modifier names (Java `@Service`, Python `@app.route`). */
    modifiers?: string[];
    /** First doc-comment paragraph, trimmed (bounded). */
    doc?: string;
}
/** One local binding introduced by an import statement. */
export interface CodeImportBinding {
    /** Local name in the importing file (`bar` in `import { foo as bar }`). */
    local: string;
    /** Name as exported by the target module: a name, 'default', or '*' (namespace). */
    imported: string;
}
/** One import edge from a source file to a module. */
export interface CodeImport {
    /** Source file, relative to the workspace root (`/` separators). */
    from: string;
    /** Imported module specifier (import path, package name, module name). */
    to: string;
    /** Imported binding names (`{ Foo }` / `from x import y`); empty = whole module. */
    names: string[];
    /** Whether this is a type-only import (TypeScript `import type`). */
    typeOnly?: boolean;
    /** Local-name → exported-name pairs, for cross-file symbol resolution. */
    bindings?: CodeImportBinding[];
}
/** One symbol a source file exports (a declaration or a re-export). */
export interface CodeExport {
    /** Source file, relative to the workspace root (`/` separators). */
    file: string;
    /** Exported name; 'default' for a default export. */
    name: string;
    /** Re-export source module specifier (`export { x } from './y'`); absent for local declarations. */
    fromModule?: string;
    /** Name in the source module (`export { x as y } from './m'` → 'x'; '*' for `export * from`). */
    fromName?: string;
}
/** One discovered package/module root of the workspace. */
export interface CodePackage {
    /** Short package/module id (npm short name, python distribution, java module). */
    id: string;
    /** Absolute path to the package root. */
    path: string;
    /** Detected language. */
    language: CodeLanguage;
    /** Package-level dependencies (from the manifest: npm deps, pyproject deps, gradle deps). */
    deps: string[];
    /** Entities defined in this package, grouped per file. */
    entities: CodeEntity[];
    /** Import edges within this package. */
    imports: CodeImport[];
    /** Entry source files (index.ts / __init__.py / Main.java ...), relative to the workspace root. */
    entryFiles: string[];
    /** Raw call edges extracted from this package's sources (may be empty). */
    calls?: CallEdge[];
    /** Exported symbols per file (declarations and re-exports), for cross-file resolution. */
    exports?: CodeExport[];
}
/** Languages the seam knows how to index. */
export type CodeLanguage = 'typescript' | 'python' | 'java' | 'unknown';
/** One call edge extracted from source: the caller invokes a symbol. */
export interface CallEdge {
    /** Caller source file, relative to the workspace root (`/` separators). */
    fromFile: string;
    /** Caller entity name (function/class/method) when resolvable. */
    from?: string;
    /** Callee symbol name as written at the call site (e.g. `indexWorkspace`). */
    to: string;
    /** Root identifier of the call target (`svc.inner.launch()` → `svc`), for namespace-import resolution. */
    root?: string;
    /** 1-based line of the call site. */
    line?: number;
}
/** The full workspace index result. */
export interface CodeIndexResult {
    /** Absolute workspace root. */
    root: string;
    /** Primary detected language of the workspace. */
    language: CodeLanguage;
    /** Discovered packages. */
    packages: CodePackage[];
    /** Raw call edges extracted from source files (may be empty). */
    calls?: CallEdge[];
    /** tsconfig `compilerOptions.paths` (best-effort): pattern → substitution targets. */
    pathAliases?: Record<string, string[]>;
    /** Directory the path aliases resolve against, workspace-relative ('.' when unset). */
    baseUrl?: string;
}
//# sourceMappingURL=types.d.ts.map