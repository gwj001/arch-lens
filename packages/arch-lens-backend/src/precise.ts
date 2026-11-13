/**
 * Bridge between the syntax-level index and the compiler-frontend resolver:
 * one function every consumer (figures, prompts, call graph) calls to obtain
 * declaration-level call edges, with the "precision is an enhancement" contract
 * enforced in exactly one place.
 *
 * Kept in its own module (not `sequence.ts`) so prompt builders can import it
 * without a cycle: `sequence.ts` → `docsgen.ts` would otherwise close a loop.
 * @module @deepseek-ai/dsh-arch-lens-backend/src/precise
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CodeIndexResult, CodeResolver, ResolveOutcome } from '@deepseek-ai/dsh-code-index'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { readFactVersion } from './fact-cache.ts'
import { debug } from './log.ts'
import { workspaceFilesOf } from './symbols.ts'

/**
 * Compiler-resolved call edges for this workspace, or undefined when the
 * `codeResolve` service is absent, has no adapter for the language, or fails.
 * Precision is an enhancement: every failure path degrades to the syntax-level
 * graph, and the disk cache (keyed by factsVersion) makes the second call cheap.
 * @param ctx - host context carrying the optional codeResolve service.
 * @param fs - filesystem service (cache + facts version).
 * @param root - workspace root.
 * @param index - the syntax-level index (package/file inventory).
 * @param sandboxPolicy - session-scoped policy for the resolver cache write.
 * @returns resolved calls, or undefined to keep the syntax-level graph.
 */
export async function preciseCalls(
  ctx: Context,
  fs: FileSystem,
  root: string,
  index: CodeIndexResult,
  sandboxPolicy?: SandboxExecutionPolicy,
): Promise<ResolveOutcome | undefined> {
  const language = index.language === 'typescript' || index.language === 'python' ? index.language : undefined
  if (language === undefined) return undefined
  const resolver = ctx.get('codeResolve') as CodeResolver | undefined
  if (resolver === undefined || !resolver.available(language)) return undefined
  try {
    const factsVersion = await readFactVersion(fs, root)
    const outcome = await resolver.resolve({
      root,
      language,
      packages: index.packages,
      files: workspaceFilesOf(index, language),
      factsVersion,
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
    })
    debug(`[arch-lens] precise calls: adapter=${outcome.adapter} edges=${outcome.calls.length}${outcome.notes === undefined ? '' : ` notes=${outcome.notes.join('; ')}`}`)
    return outcome.calls.length === 0 && outcome.notes === undefined ? undefined : outcome
  } catch (error) {
    debug(`[arch-lens] precise calls unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * Method-level convenience: resolve only when the caller asked for precision,
 * and hand back just the edges (the common prompt-building case).
 * @param ctx - host context.
 * @param fs - filesystem service.
 * @param index - syntax-level index.
 * @param enabled - whether the caller is in method-level mode.
 * @param sandboxPolicy - optional cache-write policy.
 * @returns resolved calls, or undefined (fall back to `index.calls`).
 */
export async function preciseCallsIf(
  ctx: Context,
  fs: FileSystem,
  index: CodeIndexResult,
  enabled: boolean,
  sandboxPolicy?: SandboxExecutionPolicy,
): Promise<ResolveOutcome['calls'] | undefined> {
  if (!enabled) return undefined
  const outcome = await preciseCalls(ctx, fs, index.root, index, sandboxPolicy)
  return outcome === undefined || outcome.calls.length === 0 ? undefined : outcome.calls
}
