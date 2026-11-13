/**
 * TypeScript adapter for the code-resolution seam: runs the TypeScript
 * compiler in-process and turns every call site into "which declaration does
 * this reach".
 *
 * Two measured facts shape this file (see docs/design-precise-call-graph.md):
 *  - a default `ts.createProgram` over a 1.3 MB repo took 44.8 s, almost all of
 *    it loading `node_modules/**\/*.d.ts` the graph never needs; a host that
 *    resolves ONLY workspace modules brings that to 9.6 s;
 *  - `noLib: true` removes the remaining standard-library parse and lands at
 *    ~2 s, because calls into built-ins (`Array.map`) are not edges we keep.
 *
 * Module resolution is ours (not node's): relative paths and workspace package
 * names (read from each package's manifest, plus tsconfig `paths` aliases) map
 * to source files; everything else resolves to `undefined` and is therefore
 * never loaded. `typescript` itself is imported lazily so a missing/odd install
 * degrades this adapter instead of taking the whole provider down.
 * @module @deepseek-ai/dsh-code-index-tree-sitter/src/resolve/ts
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
/** Extension probes in resolution order (mirrors TS's own preferences). */
const FILE_SUFFIXES = ['.ts', '.tsx', '.mts', '.cts', '.d.ts'];
/** Barrel probes appended after a direct file miss. */
const INDEX_SUFFIXES = ['/index.ts', '/index.tsx', '/index.d.ts'];
/** Entries probed when a workspace manifest names none. */
const ENTRY_CANDIDATES = ['src/index.ts', 'src/index.tsx', 'index.ts', 'index.tsx'];
/** Hard cap on resolved calls (pathological repos must not blow up the cache). */
const MAX_CALLS = 20000;
/** Wall-clock budget; the caller falls back to syntax-level edges when exceeded. */
const TIME_BUDGET_MS = 20000;
let typescriptModule;
/** Load the compiler once per process (kept lazy: ~9 MB, unused by Python). */
function loadTypeScript() {
    typescriptModule ??= import('typescript');
    return typescriptModule;
}
function normalize(path) {
    return path.replace(/\\/g, '/');
}
/** Probe a base path for a real source file. */
function resolveFile(base) {
    if (/\.(ts|tsx|mts|cts)$/.test(base) && existsSync(base))
        return base;
    for (const suffix of FILE_SUFFIXES) {
        const candidate = `${base}${suffix}`;
        if (existsSync(candidate))
            return candidate;
    }
    for (const suffix of INDEX_SUFFIXES) {
        const candidate = `${base}${suffix}`;
        if (existsSync(candidate))
            return candidate;
    }
    return undefined;
}
/** Read a package manifest's name and entry without trusting its shape. */
function readManifest(dir) {
    try {
        const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        const name = typeof meta.name === 'string' ? meta.name : undefined;
        let entry;
        for (const field of ['types', 'typings', 'module', 'main']) {
            const value = meta[field];
            if (typeof value !== 'string' || value === '')
                continue;
            const resolved = resolveFile(join(dir, value));
            if (resolved !== undefined) {
                entry = resolved;
                break;
            }
        }
        return { ...(name === undefined ? {} : { name }), ...(entry === undefined ? {} : { entry }) };
    }
    catch {
        return {};
    }
}
/** Workspace packages keyed by manifest name, short name and directory id. */
function buildModules(request) {
    const modules = new Map();
    for (const pkg of request.packages) {
        const manifest = readManifest(pkg.path);
        const dirId = normalize(pkg.path).split('/').filter(Boolean).at(-1) ?? pkg.id;
        const entry = manifest.entry ?? ENTRY_CANDIDATES
            .map(candidate => join(pkg.path, candidate))
            .find(candidate => existsSync(candidate));
        const module = {
            dir: pkg.path,
            ...(manifest.name === undefined ? {} : { name: manifest.name }),
            ...(entry === undefined ? {} : { entry }),
        };
        modules.set(dirId, module);
        modules.set(pkg.id, module);
        if (manifest.name !== undefined) {
            modules.set(manifest.name, module);
            const short = manifest.name.replace(/^@[^/]+\//, '');
            modules.set(short, module);
            modules.set(short.replace(/^dsh-/, ''), module);
        }
    }
    return modules;
}
/** Substitute one tsconfig `paths` pattern; null when it does not match. */
function substituteAlias(pattern, spec) {
    const star = pattern.indexOf('*');
    if (star === -1)
        return pattern === spec ? '' : null;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!spec.startsWith(prefix) || !spec.endsWith(suffix) || spec.length < prefix.length + suffix.length)
        return null;
    return spec.slice(prefix.length, spec.length - suffix.length);
}
/** Symbol name a declaration introduces (`launch`, `Store`, `constructor` 鈫?class). */
function declarationName(tsc, declaration) {
    if (tsc.isConstructorDeclaration(declaration)) {
        const parent = declaration.parent;
        return tsc.isClassDeclaration(parent) && parent.name !== undefined ? parent.name.text : undefined;
    }
    const name = declaration.name;
    if (name === undefined)
        return undefined;
    if (tsc.isIdentifier(name) || tsc.isStringLiteral(name))
        return name.text;
    return name.getText();
}
/** Innermost function/method/class name enclosing a node. */
function enclosingSymbol(tsc, node) {
    let current = node.parent;
    while (current !== undefined) {
        if (tsc.isMethodDeclaration(current) || tsc.isFunctionDeclaration(current)) {
            return current.name !== undefined && tsc.isIdentifier(current.name) ? current.name.text : undefined;
        }
        if (tsc.isConstructorDeclaration(current))
            return 'constructor';
        if (tsc.isClassDeclaration(current))
            return current.name?.text;
        current = current.parent;
    }
    return undefined;
}
/**
 * Resolve every call site of a TypeScript workspace.
 * @param request - workspace packages/files plus tsconfig aliases.
 * @returns resolved calls (workspace-internal only) and non-fatal notes.
 */
export async function resolveTypeScript(request) {
    const tsc = await loadTypeScript();
    const notes = [];
    const modules = buildModules(request);
    // Accept both forms: callers normally pass workspace-relative files, but a
    // provider that emitted absolute display paths must not silently produce an
    // empty program (every rootName joins into a bogus path and nothing resolves).
    const absoluteFiles = request.files.map(file => (isAbsolute(file) ? file : join(request.root, file)));
    // A file belongs to the workspace when it lives under the root and outside
    // node_modules. Both the callers and the callees use this test: a barrel or
    // implementation file pulled in through an import is a legitimate target
    // even when the caller's file list did not name it.
    const rootPrefix = `${normalize(request.root).replace(/\/$/, '')}/`;
    const inWorkspace = (file) => {
        const normalized = normalize(file);
        return normalized.startsWith(rootPrefix) && !normalized.includes('/node_modules/');
    };
    const aliases = request.pathAliases ?? {};
    const aliasPatterns = Object.keys(aliases).sort((a, b) => b.length - a.length);
    const baseUrl = request.baseUrl === undefined || request.baseUrl === '.' ? '' : `${normalize(request.baseUrl)}/`;
    const resolveSpecifier = (spec, containingFile) => {
        if (spec.startsWith('.') || spec.startsWith('/')) {
            return resolveFile(resolve(dirname(containingFile), spec));
        }
        for (const pattern of aliasPatterns) {
            const matched = substituteAlias(pattern, spec);
            if (matched === null)
                continue;
            for (const target of aliases[pattern] ?? []) {
                const found = resolveFile(resolve(request.root, `${baseUrl}${normalize(target.replace('*', matched))}`));
                if (found !== undefined)
                    return found;
            }
        }
        const segments = spec.split('/');
        const packageName = spec.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
        const rest = spec.startsWith('@') ? segments.slice(2) : segments.slice(1);
        const module = modules.get(packageName);
        if (module === undefined)
            return undefined;
        return rest.length === 0 ? module.entry : resolveFile(join(module.dir, ...rest));
    };
    const options = {
        noEmit: true,
        noLib: true,
        skipLibCheck: true,
        target: tsc.ScriptTarget.ESNext,
        module: tsc.ModuleKind.ESNext,
        moduleResolution: tsc.ModuleResolutionKind.Bundler,
        allowImportingTsExtensions: true,
        types: [],
    };
    const host = tsc.createCompilerHost(options, false);
    host.resolveModuleNames = (names, containingFile) => names.map(name => {
        const resolved = resolveSpecifier(name, containingFile);
        return resolved === undefined
            ? undefined
            : { resolvedFileName: resolved, extension: tsc.Extension.Ts, isExternalLibraryImport: false };
    });
    const program = tsc.createProgram(absoluteFiles, options, host);
    const checker = program.getTypeChecker();
    const started = Date.now();
    const calls = [];
    const seen = new Set();
    let truncated = false;
    for (const sourceFile of program.getSourceFiles()) {
        if (!inWorkspace(sourceFile.fileName))
            continue;
        const fromFile = normalize(relative(request.root, sourceFile.fileName));
        const visit = (node) => {
            if (truncated)
                return;
            if (tsc.isCallExpression(node) || tsc.isNewExpression(node)) {
                if (calls.length >= MAX_CALLS || Date.now() - started > TIME_BUDGET_MS) {
                    truncated = true;
                    return;
                }
                const signature = checker.getResolvedSignature(node);
                let declaration = signature?.declaration;
                if (declaration === undefined && tsc.isNewExpression(node)) {
                    // A constructor-less class yields no call signature; resolve the
                    // class symbol itself so `new Widget()` still maps to its file.
                    const symbol = checker.getSymbolAtLocation(node.expression);
                    const target = symbol !== undefined && (symbol.flags & tsc.SymbolFlags.Alias) !== 0
                        ? checker.getAliasedSymbol(symbol)
                        : symbol;
                    declaration = target?.declarations?.[0];
                }
                const targetFile = declaration === undefined ? undefined : normalize(declaration.getSourceFile().fileName);
                if (declaration !== undefined && targetFile !== undefined && inWorkspace(targetFile)) {
                    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
                    const toSymbol = declarationName(tsc, declaration);
                    const parent = enclosingSymbol(tsc, node);
                    const key = `${fromFile}\u0000${line}\u0000${targetFile}\u0000${toSymbol ?? ''}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        calls.push({
                            fromFile,
                            ...(parent === undefined ? {} : { fromSymbol: parent }),
                            toFile: normalize(relative(request.root, declaration.getSourceFile().fileName)),
                            ...(toSymbol === undefined ? {} : { toSymbol }),
                            line,
                            kind: tsc.isNewExpression(node) ? 'new' : 'call',
                        });
                    }
                }
            }
            tsc.forEachChild(node, visit);
        };
        visit(sourceFile);
        if (truncated)
            break;
    }
    if (truncated)
        notes.push(`TypeScript resolution stopped at its budget (${MAX_CALLS} calls / ${TIME_BUDGET_MS} ms)`);
    return { adapter: 'typescript', calls, notes };
}
//# sourceMappingURL=ts.js.map