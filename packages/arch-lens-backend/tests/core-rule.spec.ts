/**
 * Unit tests for the READ-path rule fallback of the core selection: the static
 * 架构概览 / 依赖图 must render from scan facts alone (zero LLM, no cache
 * write), so a freshly rescanned workspace is never blank.
 */
import { describe, it, expect } from 'vitest'
import { ruleCoreFromGraph } from '../src/core.ts'
import type { ArchLensGraph, ArchLensPackageNode } from '../src/types.ts'

/** One minimal scanned package node. */
function node(id: string): ArchLensPackageNode {
  return {
    id,
    short: id,
    group: '',
    blurb: '',
    files: [],
    deps: [],
    path: `/ws/packages/${id}`,
    detail: { id, short: id, group: '', blurb: '', files: [], deps: [], dependents: [], snippet: '', keyLines: [] },
  }
}

/** A scan graph over the given ids and edges. */
function graph(ids: string[], edges: Array<{ from: string; to: string }> = []): ArchLensGraph {
  return { root: '/ws', groups: [], nodes: ids.map(node), edges }
}

describe('ruleCoreFromGraph', () => {
  it('returns null when the scan found no package', () => {
    expect(ruleCoreFromGraph(graph([]))).toBeNull()
  })

  it('takes every package of a small workspace, in graph order', () => {
    const core = ruleCoreFromGraph(graph(['a', 'b', 'c'], [{ from: 'a', to: 'b' }]))
    expect(core).toMatchObject({ ids: ['a', 'b', 'c'], source: 'curated' })
    expect(core?.ref).toBeTruthy()
  })

  it('caps a large workspace at 25 best-connected packages, returned in graph order', () => {
    const ids = Array.from({ length: 40 }, (_, index) => `p${index}`)
    // A path over p10…p39: every one of those carries scan-edge degree, the
    // untouched p0…p9 carry none — degree ranking must win over plain slicing.
    const edges = Array.from({ length: 29 }, (_, index) => ({ from: `p${10 + index}`, to: `p${11 + index}` }))
    const core = ruleCoreFromGraph(graph(ids, edges))
    expect(core).not.toBeNull()
    expect(core!.ids).toHaveLength(25)
    expect(core!.ids).toContain('p20')
    expect(core!.ids).not.toContain('p0')
    expect(core!.ids).toEqual([...core!.ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))))
  })
})
