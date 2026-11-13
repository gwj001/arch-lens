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

import type { FileSystem } from '@deepseek-ai/dsh-fs'

/** Path aliases read from a workspace tsconfig. */
export interface TsconfigAliases {
  /** `compilerOptions.paths` as written (pattern → substitution targets). */
  paths: Record<string, string[]>
  /** Directory the substitutions resolve against, workspace-relative ('.' when unset). */
  baseUrl: string
}

/** Maximum `extends` depth (a config chain, not a graph walk). */
const MAX_EXTENDS = 3

/**
 * Strip JSONC comments and trailing commas so `JSON.parse` accepts a tsconfig.
 * A tiny scanner rather than regexes: `//` inside a string value (a URL, a glob)
 * must survive, and trailing commas may be separated by newlines.
 * @param text - raw config text.
 * @returns plain JSON text.
 */
export function stripJsonComments(text: string): string {
  const out: string[] = []
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      out.push(ch)
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out.push(ch)
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out.push('\n')
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    if (ch === '}' || ch === ']') {
      // Drop a trailing comma before this closer (`[1, 2,]`, `{ "a": 1, }`).
      let j = out.length - 1
      while (j >= 0 && /\s/.test(out[j]!)) j -= 1
      if (j >= 0 && out[j] === ',') out.splice(j, 1)
    }
    out.push(ch)
  }
  return out.join('')
}

/**
 * Read the `compilerOptions.paths` / `baseUrl` out of one tsconfig text.
 * @param text - raw config text (JSONC).
 * @returns the alias map and baseUrl, or undefined when the config declares none.
 */
export function parseTsconfigAliases(text: string): TsconfigAliases | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(text))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const options = (parsed as { compilerOptions?: unknown }).compilerOptions
  if (typeof options !== 'object' || options === null) return undefined
  const record = options as { baseUrl?: unknown; paths?: unknown }
  const paths: Record<string, string[]> = {}
  if (typeof record.paths === 'object' && record.paths !== null) {
    for (const [pattern, targets] of Object.entries(record.paths as Record<string, unknown>)) {
      if (!Array.isArray(targets)) continue
      const list = targets.filter((target): target is string => typeof target === 'string')
      if (list.length > 0) paths[pattern] = list
    }
  }
  if (Object.keys(paths).length === 0) return undefined
  const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl : '.'
  return { paths, baseUrl }
}

/** Read one config file's text, or null when it is missing/unreadable. */
async function readConfig(fs: FileSystem, dir: string, name: string): Promise<string | null> {
  try {
    const target = await fs.resolve(name, { cwd: dir })
    const info = await fs.stat(target)
    if (info === undefined || info.type !== 'file') return null
    return await fs.readText(target)
  } catch {
    return null
  }
}

/**
 * Read the workspace tsconfig aliases, following one relative `extends` chain.
 * The CHILD config wins: an alias declared by the workspace config overrides
 * the same alias inherited from the file it extends.
 * @param fs - filesystem service.
 * @param root - absolute workspace root.
 * @returns aliases when the config chain declares any, else undefined.
 */
export async function readTsconfigAliases(fs: FileSystem, root: string): Promise<TsconfigAliases | undefined> {
  let text = await readConfig(fs, root, 'tsconfig.json')
  if (text === null) text = await readConfig(fs, root, 'jsconfig.json')
  let aliases: TsconfigAliases | undefined
  for (let depth = 0; text !== null && depth <= MAX_EXTENDS; depth += 1) {
    if (aliases === undefined) aliases = parseTsconfigAliases(text)
    let parent: string | undefined
    try {
      const parsed: unknown = JSON.parse(stripJsonComments(text))
      const extendsField = typeof parsed === 'object' && parsed !== null
        ? (parsed as { extends?: unknown }).extends
        : undefined
      if (typeof extendsField === 'string' && (extendsField.startsWith('./') || extendsField.startsWith('../'))) {
        parent = extendsField.replace(/^\.\//, '')
      }
    } catch {
      parent = undefined
    }
    if (parent === undefined) break
    text = await readConfig(fs, root, parent)
  }
  return aliases
}
