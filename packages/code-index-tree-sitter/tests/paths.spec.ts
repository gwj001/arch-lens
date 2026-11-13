/**
 * Workspace-relative path derivation. The fs service reports display paths with
 * the HOST separator while callers pass a forward-slash root, so both sides must
 * be normalized before the prefix is stripped — otherwise every file on Windows
 * keeps its absolute path and that leaks into the index, prompts and the symbol
 * table.
 */
import { describe, it, expect } from 'vitest'
import { relPath } from '../src/discover.ts'

describe('relPath', () => {
  it('strips a forward-slash root from a backslash display path', () => {
    expect(relPath('D:/repo', 'D:\\repo\\packages\\a\\src\\index.ts')).toBe('packages/a/src/index.ts')
  })

  it('strips a backslash root from a forward-slash display path', () => {
    expect(relPath('D:\\repo', 'D:/repo/packages/a/src/index.ts')).toBe('packages/a/src/index.ts')
  })

  it('keeps a path that already lives at the root', () => {
    expect(relPath('D:/repo', 'D:/repo/src/index.ts')).toBe('src/index.ts')
  })

  it('does not strip a sibling directory whose name shares the prefix', () => {
    // `/repo-other` starts with `/repo` but is NOT under it.
    expect(relPath('D:/repo', 'D:/repo-other/src/index.ts')).toBe('D:/repo-other/src/index.ts')
  })

  it('returns the path unchanged when it is outside the root', () => {
    expect(relPath('D:/repo', 'C:/elsewhere/x.ts')).toBe('C:/elsewhere/x.ts')
  })

  it('tolerates a trailing separator on the root', () => {
    expect(relPath('D:/repo/', 'D:/repo/src/x.ts')).toBe('src/x.ts')
  })
})
