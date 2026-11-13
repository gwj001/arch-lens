/**
 * Best-effort `tsconfig.json` path-alias reader for the code-index provider.
 *
 * The index only needs ONE thing from the TypeScript config: the
 * `compilerOptions.paths` map (plus its `baseUrl` anchor), so an import like
 * `import { x } from '@/lib/x'` can be resolved to a real file instead of
 * being dropped as an unknown package. This is deliberately not a full tsconfig
 * implementation: JSONC comments/trailing commas are tolerated, one relative
 * `extends` chain is followed, and package-style `extends` (e.g.
 * `@tsconfig/node20`) is skipped because its resolution rules live in npm.
 * @module @deepseek-ai/dsh-code-index-tree-sitter/src/tsconfig
 */
import type { FileSystem } from '@deepseek-ai/dsh-fs';
/** Path aliases read from a workspace tsconfig. */
export interface TsconfigAliases {
    /** `compilerOptions.paths` as written (pattern → substitution targets). */
    paths: Record<string, string[]>;
    /** Directory the substitutions resolve against, workspace-relative ('.' when unset). */
    baseUrl: string;
}
/**
 * Strip JSONC comments and trailing commas so `JSON.parse` accepts a tsconfig.
 * A tiny scanner rather than regexes: `//` inside a string value (a URL, a glob)
 * must survive, and trailing commas may be separated by newlines.
 * @param text - raw config text.
 * @returns plain JSON text.
 */
export declare function stripJsonComments(text: string): string;
/**
 * Read the `compilerOptions.paths` / `baseUrl` out of one tsconfig text.
 * @param text - raw config text (JSONC).
 * @returns the alias map and baseUrl, or undefined when the config declares none.
 */
export declare function parseTsconfigAliases(text: string): TsconfigAliases | undefined;
/**
 * Read the workspace tsconfig aliases, following one relative `extends` chain.
 * The CHILD config wins: an alias declared by the workspace config overrides
 * the same alias inherited from the file it extends.
 * @param fs - filesystem service.
 * @param root - absolute workspace root.
 * @returns aliases when the config chain declares any, else undefined.
 */
export declare function readTsconfigAliases(fs: FileSystem, root: string): Promise<TsconfigAliases | undefined>;
//# sourceMappingURL=tsconfig.d.ts.map