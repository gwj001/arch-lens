/**
 * Precise call-resolution adapters: a TypeScript workspace resolved through the
 * in-process compiler frontend, and a Python workspace through the worker
 * (jedi when installed, ast fallback otherwise). Fixtures are real files on disk
 * because both adapters read from the filesystem by design.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { CodePackage, ResolveRequest } from '@deepseek-ai/dsh-code-index'
import { resolveTypeScript } from '../src/resolve/ts.ts'
import { pythonInterpreter, resolvePython } from '../src/resolve/python.ts'

/** One package descriptor with the fields the adapters read. */
function pkg(id: string, path: string): CodePackage {
  return { id, path, language: 'typescript', deps: [], entities: [], imports: [], entryFiles: [] }
}

describe('resolveTypeScript', () => {
  let root = ''

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'arch-lens-ts-'))
    mkdirSync(join(root, 'packages/b/src'), { recursive: true })
    mkdirSync(join(root, 'packages/a/src'), { recursive: true })
    writeFileSync(join(root, 'packages/b/package.json'), JSON.stringify({ name: '@ws/b' }))
    // Barrel: the entry re-exports from the implementation file, so a call to
    // `launch()` must resolve through the re-export, not stop at the barrel.
    writeFileSync(join(root, 'packages/b/src/index.ts'), "export { launch } from './impl'\nexport { Widget } from './impl'\n")
    writeFileSync(join(root, 'packages/b/src/impl.ts'), 'export function launch(): number { return 1 }\nexport class Widget {}\n')
    writeFileSync(join(root, 'packages/a/package.json'), JSON.stringify({ name: '@ws/a' }))
    writeFileSync(join(root, 'packages/a/src/util.ts'), 'export function helper(): number { return 2 }\n')
    writeFileSync(join(root, 'packages/a/src/index.ts'), [
      "import { launch, Widget } from '@ws/b'",
      "import { helper } from '@/util'",
      'export function run(): void {',
      '  launch()',
      '  new Widget()',
      '  helper()',
      '}',
    ].join('\n'))
  })

  afterAll(() => { rmSync(root, { recursive: true, force: true }) })

  it('resolves aliased/default imports and re-exports to declaration files', async () => {
    const request: ResolveRequest = {
      root,
      language: 'typescript',
      packages: [pkg('a', join(root, 'packages/a')), pkg('b', join(root, 'packages/b'))],
      files: ['packages/a/src/index.ts', 'packages/a/src/util.ts', 'packages/b/src/index.ts', 'packages/b/src/impl.ts'],
      pathAliases: { '@/*': ['packages/a/src/*'] },
      baseUrl: '.',
    }
    const outcome = await resolveTypeScript(request)
    expect(outcome.adapter).toBe('typescript')
    const edges = outcome.calls.map(call => `${call.fromFile}:${call.line} ${call.toSymbol} -> ${call.toFile}`)
    expect(edges).toContain('packages/a/src/index.ts:4 launch -> packages/b/src/impl.ts')
    expect(edges).toContain('packages/a/src/index.ts:5 Widget -> packages/b/src/impl.ts')
    expect(edges).toContain('packages/a/src/index.ts:6 helper -> packages/a/src/util.ts')
    // Caller context is captured for symbol-level figures.
    expect(outcome.calls.find(call => call.toSymbol === 'launch')?.fromSymbol).toBe('run')
  })

  it('marks constructor calls as `new`', async () => {
    const outcome = await resolveTypeScript({
      root,
      language: 'typescript',
      packages: [pkg('a', join(root, 'packages/a')), pkg('b', join(root, 'packages/b'))],
      files: ['packages/a/src/index.ts'],
    })
    expect(outcome.calls.find(call => call.toSymbol === 'Widget')?.kind).toBe('new')
  })
})

const python = pythonInterpreter()

describe.skipIf(python === undefined)('resolvePython', () => {
  let root = ''

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'arch-lens-py-'))
    mkdirSync(join(root, 'pkg'), { recursive: true })
    writeFileSync(join(root, 'pkg/__init__.py'), '')
    writeFileSync(join(root, 'pkg/b.py'), 'def launch():\n    return 1\n\n\nclass Widget:\n    pass\n')
    writeFileSync(join(root, 'pkg/a.py'), [
      'from pkg.b import launch',
      '',
      '',
      'class Runner:',
      '    def run(self):',
      '        launch()',
      '        self.helper()',
      '',
      '    def helper(self):',
      '        return 2',
      '',
      '',
      'def top():',
      '    launch()',
    ].join('\n'))
  })

  afterAll(() => { rmSync(root, { recursive: true, force: true }) })

  it('resolves imported functions to their declaration file', async () => {
    const outcome = await resolvePython({
      root,
      language: 'python',
      packages: [pkg('pkg', join(root, 'pkg'))],
      files: ['pkg/__init__.py', 'pkg/a.py', 'pkg/b.py'],
    })
    expect(outcome.adapter.startsWith('python-')).toBe(true)
    const edges = outcome.calls.map(call => `${call.fromFile}:${call.line} ${call.toSymbol} -> ${call.toFile}`)
    expect(edges).toContain('pkg/a.py:6 launch -> pkg/b.py')
    expect(edges).toContain('pkg/a.py:7 helper -> pkg/a.py')
    expect(edges).toContain('pkg/a.py:14 launch -> pkg/b.py')
    // Interpreter start + jedi inference is seconds on a cold cache; the
    // default 5 s vitest budget is too tight under a parallel suite.
  }, 30_000)

  it('never reports declarations outside the workspace', async () => {
    const outcome = await resolvePython({
      root,
      language: 'python',
      packages: [pkg('pkg', join(root, 'pkg'))],
      files: ['pkg/a.py'],
    })
    expect(outcome.calls.every(call => call.toFile.startsWith('pkg/'))).toBe(true)
  }, 30_000)

  it('falls back to the stdlib ast resolver when jedi is unavailable', async () => {
    process.env.ARCH_LENS_PY_FALLBACK = '1'
    try {
      const outcome = await resolvePython({
        root,
        language: 'python',
        packages: [pkg('pkg', join(root, 'pkg'))],
        files: ['pkg/__init__.py', 'pkg/a.py', 'pkg/b.py'],
      })
      expect(outcome.adapter).toBe('python-ast')
      const edges = outcome.calls.map(call => `${call.fromFile}:${call.line} ${call.toSymbol} -> ${call.toFile}`)
      expect(edges).toContain('pkg/a.py:6 launch -> pkg/b.py')
    } finally {
      delete process.env.ARCH_LENS_PY_FALLBACK
    }
  }, 30_000)
})
