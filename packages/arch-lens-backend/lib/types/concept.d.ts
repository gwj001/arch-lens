/**
 * Concept-hierarchy generation for the Arch Lens backend, as a replaceable
 * one-way chain:
 *
 *   resolveDocSet(root) → extractDocTree(each doc in the set)
 *                      ↘ (no usable doc) generateFromFlow(index)
 *   every stage writes/reads the per-language cache (.arch-lens-concept-<lang>.json)
 *
 * Doc extraction is VERBATIM (no LLM enhancement): nodes carry the original
 * section text and a source anchor so explains can cite evidence. The chain
 * order is FIXED today (docs first, LLM-from-flow as fallback) but each stage
 * is an independent function, so the strategy can be reordered or swapped
 * without touching consumers.
 * @module @deepseek-ai/dsh-arch-lens-backend/src/concept
 */
import type { Context } from '@deepseek-ai/cordis';
import type { FileSystem } from '@deepseek-ai/dsh-fs';
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { CodeIndexResult } from '@deepseek-ai/dsh-code-index';
import type { ArchLensConceptNode } from './types.ts';
/** One concept-tree node (wire type from types.ts). */
export type ConceptTreeNode = ArchLensConceptNode;
/** Markdown heading levels that become tree depth (shared with flow.ts). */
export declare const HEADING_RE: RegExp;
/**
 * The AUTHORITATIVE concept cache file name, exported for the figure
 * registry (`figures.ts`): consumers must never re-spell cache names.
 * @param language - role language.
 * @param methods - 🔬 method-level variant.
 * @returns the CACHE_DIR-relative cache file name.
 */
export declare function conceptCacheName(language: string, methods?: boolean): string;
/**
 * Verbatim read window every doc chain applies per doc (extractDocTree /
 * flow block / sequence section). The ONE source: chains must never re-spell
 * the number.
 */
export declare const DOC_READ_BYTES = 262144;
/**
 * Resolve the ordered doc set every doc-first chain reads (deterministic,
 * zero LLM): the whitelist candidates (zh-ordered) PLUS one hop of inline
 * markdown links found inside those docs (workspace-relative `.md` targets
 * only). Language variants are MERGED — `docs/x.md`, `docs/x.zh.md` and
 * `docs/zh/x.md` are ONE logical doc and only the role-language variant is
 * read, exactly once; links to another language of an already-listed doc
 * (README language-switch rows) collapse into the same group instead of
 * double-reading. Links inside FOLLOWED docs are not expanded (one hop,
 * loop-proof) and the set is capped at {@link DOC_SET_LIMIT} logical docs.
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param language - role language (variant pick + candidate ordering).
 * @param excludeRel - workspace-relative doc paths to EXCLUDE as hubs: a
 *   chain that must not read a doc's claims (e.g. the concept tree skipping
 *   the README's usage-oriented hierarchy) drops the hub BEFORE its links
 *   are followed, so nothing it links to enters the set either.
 * @param extraCandidates - additional workspace-relative candidate paths
 *   registered AFTER the whitelist (as hubs, links followed): lets a chain
 *   that excluded the README hub still reach docs the README used to link
 *   (e.g. the flow chain reaching a diagrams doc for doc flows).
 * @returns chosen display paths: hubs first, followed refs in link order.
 */
export declare function resolveDocSet(fs: FileSystem, root: string, language?: string, excludeRel?: readonly string[], extraCandidates?: readonly string[]): Promise<string[]>;
/**
 * Stage 2: extract a concept tree from a Markdown doc by its heading
 * hierarchy. Pure rule stage — zero LLM, deterministic. Every node carries
 * its source anchor (`ref`: doc path + heading) and the section's full
 * original text (`sourceText`, bounded) so explains can cite verbatim
 * evidence instead of paraphrase.
 * @param fs - filesystem service.
 * @param docPath - display path of the doc.
 * @param root - workspace root (refs are workspace-relative).
 * @returns the extracted tree (may be empty when the doc has no headings).
 */
export declare function extractDocTree(fs: FileSystem, docPath: string, root: string): Promise<ConceptTreeNode[]>;
/** Whether a doc's file name claims architecture semantics (design/overview/
 * architecture/concept/层级…). Usage docs (usage/README/交接) never match. */
export declare function isClaimDoc(rel: string): boolean;
/** A claim doc's heading outline (bounded) — the「文档声称」fact block injected
 * into the concept induction: the project's OWN claimed layering, read as an
 * expectation (not a conclusion). */
export declare function docClaimOutline(fs: FileSystem, root: string, docPath: string): Promise<string>;
/** Collect the【文档声称】block shared by the concept-tree induction AND the
 * 架构概览 induction: every claim doc (design/overview/architecture/concept/
 * 层级…, bilingual keywords) in the resolved doc set contributes its heading
 * outline. README is excluded (usage TOC). '' when no claim docs exist. */
export declare function collectClaimOutlines(fs: FileSystem, root: string, language: string): Promise<string>;
/** Extract a「概念层级」section (中文 / English section titles) from a doc
 * and turn ITS OWN heading hierarchy into a tree — a doc that explicitly
 * writes a concept hierarchy stays zero-LLM verbatim; a doc that merely has
 * deep headings does NOT qualify anymore (that was the README/diagrams
 * mis-extraction: a usage TOC is not a concept tree). */
export declare function extractConceptSection(fs: FileSystem, docPath: string, root: string): Promise<ConceptTreeNode[]>;
/**
 * Fallback stage: LLM induces a concept tree from the run-flow metadata
 * (entry files, imports, entities) — the "no architecture doc" path. Output
 * is the role language; the tree is bounded to keep the request small.
 * @param ctx - host context.
 * @param index - code index result.
 * @param sessionId - session whose id identifies the call to the provider.
 * @param language - role language.
 * @param signal - optional cancellation (⏹ 终止).
 * @param methods - 🔬 方法级: append per-class method names so concept
 *   descriptions can cite real functions.
 * @param prior - prior-draft tree from a STALE cache (phase 1): non-empty ⇒
 *   the induction revises that draft instead of starting blank.
 * @param claims - 声称类文档的标题大纲（claim docs, bilingual keywords）:
 *   the project's OWN claimed layering, injected as an expectation — not a
 *   conclusion; code facts stay authoritative. '' = no claims available.
 * @returns the induced tree (empty on failure).
 */
export declare function generateFromFlow(ctx: Context, index: CodeIndexResult, sessionId: SessionId | null, language: string, signal?: AbortSignal, methods?: boolean, prior?: readonly ConceptTreeNode[] | null, claims?: string): Promise<ConceptTreeNode[]>;
/**
 * READ-ONLY concept tree: serve the versioned cache when its facts version
 * matches; null when absent/stale. NEVER generates (no doc extraction, no
 * LLM, no cache write) — generation is owned by the write paths (AI 生成 /
 * rescan-dependent regenerate).
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param language - role language (cache key).
 * @param methods - 🔬 方法级 cache variant.
 * @returns the cached tree, or null when no matching cache exists.
 */
export declare function readConceptTree(fs: FileSystem, root: string, language: string, methods?: boolean): Promise<ConceptTreeNode[] | null>;
/**
 * The full concept-tree chain: cache → detect doc → extract (verbatim, with
 * source anchors) → shared profile → (no doc) generate from flow. No LLM
 * enhancement — nodes carry the document's original text so explains can cite
 * evidence. Every successful stage writes the language cache; `force`
 * bypasses it. WRITE path only: reads happen through readConceptTree().
 * @param ctx - host context.
 * @param fs - filesystem service.
 * @param root - workspace root.
 * @param sessionId - session whose id identifies the LLM calls of this chain
 *   to the provider.
 * @param index - code index result (for the flow fallback).
 * @param language - role language.
 * @param force - regenerate even when cached.
 * @param sandboxPolicy - session-scoped policy for the cache write.
 * @param methods - 🔬 方法级: skip the shared (entity-level) profile and
 *   induce from the method-level summary (methods + call edges).
 * @returns the concept tree, or an error result.
 */
export declare function conceptTree(ctx: Context, fs: FileSystem, root: string, sessionId: SessionId | null, index: CodeIndexResult, language: string, force: boolean, sandboxPolicy?: SandboxExecutionPolicy, methods?: boolean): Promise<ConceptTreeNode[] | {
    error: string;
}>;
/**
 * Whether an extracted doc tree is a usable hierarchy: at least two roots,
 * or at least one node with children. A single flat heading is not a
 * "concept hierarchy" — the figure would show one isolated box.
 * @param tree - the extracted doc tree.
 * @returns whether the tree is worth rendering as the doc authority.
 */
export declare function isUsableDocTree(tree: readonly ConceptTreeNode[]): boolean;
//# sourceMappingURL=concept.d.ts.map