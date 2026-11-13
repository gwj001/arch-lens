/**
 * Unit tests for cross-file symbol resolution (symbols.ts): the resolution
 * layer that turns a written call name into a package, through aliased and
 * default imports, barrel files, `export { x } from` chains, and tsconfig
 * path aliases. All pure data — no fs, no LLM.
 */
import { describe, it, expect } from 'vitest'
import type { CodeIndexResult } from '@deepseek-ai/dsh-code-index'
import { aggregatePackageCalls, buildSymbolTable, packageOfPath, resolveCallTarget, resolveSpecifier } from '../src/symbols.ts'

/**
 * app → lib (aliased import), app → lib's re-export of core, app → shared via
 * the `@/*` path alias, plus one call with no import at all.
 */
function workspaceIndex(): CodeIndexResult {
  return {
    root: '/ws',
    language: 'typescript',
    packages: [
      {
        id: 'app', path: '/ws/packages/app', language: 'typescript', deps: ['lib'],
        entities: [{ name: 'main', kind: 'function', file: 'packages/app/src/main.ts', line: 1 }],
        imports: [
          {
            from: 'packages/app/src/main.ts', to: '@scope/lib', names: ['launch'],
            bindings: [{ local: 'go', imported: 'launch' }],
          },
          {
            from: 'packages/app/src/main.ts', to: '@scope/lib', names: ['coreFn'],
            bindings: [{ local: 'coreFn', imported: 'coreFn' }],
          },
          {
            from: 'packages/app/src/main.ts', to: '@/util', names: ['helper'],
            bindings: [{ local: 'helper', imported: 'helper' }],
          },
        ],
        entryFiles: ['packages/app/src/main.ts'],
      },
      {
        id: 'lib', path: '/ws/packages/lib', language: 'typescript', deps: ['core'],
        entities: [{ name: 'launch', kind: 'function', file: 'packages/lib/src/impl.ts', line: 1 }],
        imports: [],
        exports: [
          { file: 'packages/lib/src/index.ts', name: 'launch', fromModule: './impl', fromName: 'launch' },
          { file: 'packages/lib/src/index.ts', name: 'coreFn', fromModule: '@scope/core', fromName: 'coreFn' },
        ],
        entryFiles: ['packages/lib/src/index.ts'],
      },
      {
        id: 'core', path: '/ws/packages/core', language: 'typescript', deps: [],
        entities: [{ name: 'coreFn', kind: 'function', file: 'packages/core/src/core.ts', line: 1 }],
        imports: [],
        exports: [{ file: 'packages/core/src/core.ts', name: 'coreFn' }],
        entryFiles: ['packages/core/src/index.ts'],
      },
      {
        id: 'shared', path: '/ws/packages/shared', language: 'typescript', deps: [],
        entities: [{ name: 'helper', kind: 'function', file: 'packages/shared/src/util.ts', line: 1 }],
        imports: [],
        entryFiles: ['packages/shared/src/index.ts'],
      },
    ],
    pathAliases: { '@/*': ['packages/shared/src/*'] },
    baseUrl: '.',
  }
}

const table = buildSymbolTable(workspaceIndex())

describe('resolveSpecifier', () => {
  it('resolves a workspace package name to its id and entry file', () => {
    expect(resolveSpecifier(table, '@scope/lib', 'packages/app/src/main.ts'))
      .toEqual({ pkg: 'lib', file: 'packages/lib/src/index.ts' })
  })

  it('resolves a relative import to the owning package', () => {
    expect(resolveSpecifier(table, './impl', 'packages/lib/src/index.ts'))
      .toEqual({ pkg: 'lib', file: 'packages/lib/src/impl.ts' })
  })

  it('resolves a tsconfig path alias', () => {
    expect(resolveSpecifier(table, '@/util', 'packages/app/src/main.ts'))
      .toEqual({ pkg: 'shared', file: 'packages/shared/src/util.ts' })
  })

  it('returns undefined for an external module', () => {
    expect(resolveSpecifier(table, 'react', 'packages/app/src/main.ts')).toBeUndefined()
  })
})

describe('packageOfPath', () => {
  it('falls back to the package root prefix for files with no entities', () => {
    expect(packageOfPath(table, 'packages/core/src/index.ts')).toBe('core')
  })
})

describe('resolveCallTarget', () => {
  it('resolves an aliased import to the package that declares the symbol', () => {
    expect(resolveCallTarget(table, { fromFile: 'packages/app/src/main.ts', from: 'main', to: 'go', line: 3 }))
      .toBe('lib')
  })

  it('follows a barrel re-export across packages', () => {
    expect(resolveCallTarget(table, { fromFile: 'packages/app/src/main.ts', from: 'main', to: 'coreFn', line: 4 }))
      .toBe('core')
  })

  it('resolves through a tsconfig path alias', () => {
    expect(resolveCallTarget(table, { fromFile: 'packages/app/src/main.ts', from: 'main', to: 'helper', line: 5 }))
      .toBe('shared')
  })

  it('drops a call whose name is not imported', () => {
    expect(resolveCallTarget(table, { fromFile: 'packages/app/src/main.ts', from: 'main', to: 'localThing', line: 6 }))
      .toBeUndefined()
  })

  it('drops same-package calls', () => {
    const local: CodeIndexResult = {
      root: '/ws',
      language: 'typescript',
      packages: [{
        id: 'one', path: '/ws/one', language: 'typescript', deps: [],
        entities: [
          { name: 'a', kind: 'function', file: 'one/a.ts', line: 1 },
          { name: 'b', kind: 'function', file: 'one/b.ts', line: 1 },
        ],
        imports: [{
          from: 'one/a.ts', to: './b', names: ['b'], bindings: [{ local: 'b', imported: 'b' }],
        }],
        entryFiles: ['one/a.ts'],
      }],
    }
    expect(resolveCallTarget(buildSymbolTable(local), { fromFile: 'one/a.ts', from: 'a', to: 'b', line: 2 }))
      .toBeUndefined()
  })

  it('still resolves a legacy index that has no binding table', () => {
    const legacy: CodeIndexResult = {
      root: '/ws',
      language: 'typescript',
      packages: [{
        id: 'app', path: '/ws/app', language: 'typescript', deps: [],
        entities: [{ name: 'main', kind: 'function', file: 'app/main.ts', line: 1 }],
        imports: [{ from: 'app/main.ts', to: 'pkg-b', names: ['run'] }],
        entryFiles: ['app/main.ts'],
      }, {
        id: 'pkg-b', path: '/ws/pkg-b', language: 'typescript', deps: [],
        entities: [{ name: 'run', kind: 'function', file: 'pkg-b/run.ts', line: 1 }],
        imports: [], entryFiles: [],
      }],
    }
    expect(resolveCallTarget(buildSymbolTable(legacy), { fromFile: 'app/main.ts', from: 'main', to: 'run', line: 2 }))
      .toBe('pkg-b')
  })
})

describe('aggregatePackageCalls', () => {
  it('groups compiler-resolved calls by package pair and keeps the symbols', () => {
    const calls = [
      { fromFile: 'packages/app/src/main.ts', fromSymbol: 'main', toFile: 'packages/lib/src/impl.ts', toSymbol: 'launch', line: 3, kind: 'call' as const },
      { fromFile: 'packages/app/src/main.ts', fromSymbol: 'main', toFile: 'packages/lib/src/impl.ts', toSymbol: 'launch', line: 4, kind: 'call' as const },
      { fromFile: 'packages/app/src/main.ts', fromSymbol: 'main', toFile: 'packages/shared/src/util.ts', toSymbol: 'helper', line: 5, kind: 'call' as const },
      // Same-package call: the package graph drops it.
      { fromFile: 'packages/app/src/main.ts', fromSymbol: 'main', toFile: 'packages/app/src/other.ts', toSymbol: 'local', line: 6, kind: 'call' as const },
      // External declaration (not in the index): dropped.
      { fromFile: 'packages/app/src/main.ts', fromSymbol: 'main', toFile: 'node_modules/react/index.d.ts', toSymbol: 'useState', line: 7, kind: 'call' as const },
    ]
    const edges = aggregatePackageCalls(workspaceIndex(), calls)
    const lib = edges.find(edge => edge.from === 'app' && edge.to === 'lib')
    expect(lib).toBeDefined()
    // Duplicate (file, line, symbol) collapse into one symbol entry.
    expect(lib!.symbols).toEqual(['launch'])
    expect(lib!.files).toEqual(['packages/app/src/main.ts'])
    const shared = edges.find(edge => edge.from === 'app' && edge.to === 'shared')
    expect(shared!.symbols).toEqual(['helper'])
    expect(edges.some(edge => edge.to === 'app')).toBe(false)
    expect(edges.some(edge => edge.to.startsWith('node_modules'))).toBe(false)
  })
})
