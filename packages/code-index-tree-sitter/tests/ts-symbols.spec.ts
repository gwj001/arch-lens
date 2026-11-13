/**
 * Unit tests for the TypeScript adapter's symbol tables: import bindings
 * (default / aliased / namespace) and the export table (declarations and every
 * re-export form). These are the raw facts `symbols.ts` resolves against.
 */
import { describe, it, expect } from 'vitest'
import { extractTs } from '../src/ts-adapter.ts'

describe('extractTs import bindings', () => {
  it('records local → exported names for default, aliased and namespace imports', () => {
    const source = [
      "import Foo, { a as b, c } from './m'",
      "import * as ns from './n'",
    ].join('\n')
    const { imports } = extractTs('src/x.ts', source)
    expect(imports[0]?.bindings).toEqual([
      { local: 'Foo', imported: 'default' },
      { local: 'b', imported: 'a' },
      { local: 'c', imported: 'c' },
    ])
    expect(imports[1]?.bindings).toEqual([{ local: 'ns', imported: '*' }])
  })

  it('keeps the imported names list for legacy consumers', () => {
    const source = "import { a as b } from './m'"
    const { imports } = extractTs('src/x.ts', source)
    expect(imports[0]?.names).toEqual(['a'])
    expect(imports[0]?.to).toBe('./m')
  })

  it('marks type-only imports without dropping their bindings', () => {
    const source = "import type { Shape } from './shapes'"
    const { imports } = extractTs('src/x.ts', source)
    expect(imports[0]?.typeOnly).toBe(true)
    expect(imports[0]?.bindings).toEqual([{ local: 'Shape', imported: 'Shape' }])
  })
})

describe('extractTs export table', () => {
  it('records declarations, defaults and every re-export form', () => {
    const source = [
      'export function f() {}',
      'export const q = 1, r = 2',
      'export default class C {}',
      "export { a, b as bee } from './x'",
      "export * from './y'",
      "export * as nsx from './z'",
      "export type { T } from './t'",
    ].join('\n')
    const { exports } = extractTs('src/e.ts', source)
    expect(exports).toEqual([
      { file: 'src/e.ts', name: 'f' },
      { file: 'src/e.ts', name: 'q' },
      { file: 'src/e.ts', name: 'r' },
      { file: 'src/e.ts', name: 'default' },
      { file: 'src/e.ts', name: 'a', fromModule: './x', fromName: 'a' },
      { file: 'src/e.ts', name: 'bee', fromModule: './x', fromName: 'b' },
      { file: 'src/e.ts', name: '*', fromModule: './y', fromName: '*' },
      { file: 'src/e.ts', name: 'nsx', fromModule: './z', fromName: '*' },
      { file: 'src/e.ts', name: 'T', fromModule: './t', fromName: 'T' },
    ])
  })

  it('does not treat a default-exported declaration as a named export', () => {
    const { exports } = extractTs('src/d.ts', 'export default function foo() {}')
    expect(exports).toEqual([{ file: 'src/d.ts', name: 'default' }])
  })
})
