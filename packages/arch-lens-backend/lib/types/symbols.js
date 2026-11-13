/**
 * Cross-file symbol resolution over a code index (the "lightweight binder").
 *
 * The tree-sitter provider only records syntax: a call site knows the callee's
 * written name, and an import knows its module specifier. Linking one to the
 * other is a RESOLUTION step, and doing it with the raw import list alone
 * breaks on the common shapes:
 *
 *   import { launch as go } from './a'   →  go()        (aliased named import)
 *   import launch from './a'             →  launch()    (default import)
 *   export { launch } from './impl'      →  barrel re-export
 *   import { x } from '@/lib/x'          →  tsconfig path alias
 *
 * This module builds the tables that fix those: per-file imports with their
 * local→exported bindings, per-file export tables (including re-exports), and
 * a specifier resolver that understands relative paths, tsconfig `paths`
 * aliases, and workspace package names. Everything here is syntax-level and
 * offline — no type checker, no LSP — so `obj.method()` still needs a type to
 * resolve; that boundary is deliberate (see the seam's "semantic backends").
 * @module @deepseek-ai/dsh-arch-lens-backend/src/symbols
 */
/** Extension probes for a relative/aliased module specifier (import order). */
const FILE_SUFFIXES = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
/** Maximum re-export hops before giving up (a chain, not a graph walk). */
const MAX_REEXPORT_DEPTH = 6;
/** Normalize a path for map keys (`\` → `/`, strip `./` segments anywhere). */
export function normalizePath(path) {
    return path.replace(/\\/g, '/').replace(/\/\.\//g, '/').replace(/^\.\//, '');
}
/**
 * Build the resolution tables from an index result.
 * @param index - the workspace code index.
 * @returns the symbol table (maps are always populated; aliases may be empty).
 */
export function buildSymbolTable(index) {
    const packageOfFile = new Map();
    const importsOfFile = new Map();
    const exportsOfFile = new Map();
    for (const pkg of index.packages) {
        for (const entity of pkg.entities) {
            packageOfFile.set(normalizePath(entity.file), pkg.id);
        }
        for (const imp of pkg.imports) {
            const file = normalizePath(imp.from);
            packageOfFile.set(file, pkg.id);
            const list = importsOfFile.get(file);
            if (list === undefined)
                importsOfFile.set(file, [imp]);
            else
                list.push(imp);
        }
        for (const exp of pkg.exports ?? []) {
            const file = normalizePath(exp.file);
            packageOfFile.set(file, pkg.id);
            const table = exportsOfFile.get(file);
            if (table === undefined)
                exportsOfFile.set(file, new Map([[exp.name, exp]]));
            else if (!table.has(exp.name))
                table.set(exp.name, exp);
        }
    }
    return {
        root: index.root,
        packages: index.packages,
        packageOfFile,
        importsOfFile,
        exportsOfFile,
        pathAliases: index.pathAliases ?? {},
        baseUrl: index.baseUrl ?? '.',
    };
}
/** Owning package of a relative file: table hit, else the package whose root prefixes it. */
export function packageOfPath(table, file) {
    const known = table.packageOfFile.get(file);
    if (known !== undefined)
        return known;
    const absolute = `${table.root.replace(/\\/g, '/').replace(/\/$/, '')}/${file}`;
    let best;
    for (const pkg of table.packages) {
        const base = pkg.path.replace(/\\/g, '/').replace(/\/$/, '');
        if (absolute === base || absolute.startsWith(`${base}/`)) {
            if (best === undefined || base.length > best.length)
                best = { id: pkg.id, length: base.length };
        }
    }
    return best?.id;
}
/** Join a relative specifier onto a directory, collapsing `.` and `..` segments. */
function joinPath(dir, spec) {
    const out = [];
    for (const part of `${dir}${spec}`.split('/')) {
        if (part === '' || part === '.')
            continue;
        if (part === '..') {
            out.pop();
            continue;
        }
        out.push(part);
    }
    return out.join('/');
}
/** Candidate relative paths a specifier may resolve to (file or index barrel). */
function candidatesFor(spec, fromFile) {
    const dir = fromFile.slice(0, fromFile.lastIndexOf('/') + 1);
    const base = joinPath(dir, spec);
    return [
        base,
        ...FILE_SUFFIXES.map(extension => `${base}${extension}`),
        ...FILE_SUFFIXES.map(extension => `${base}/index${extension}`),
    ];
}
/** Whether a candidate names a file: a known indexed file, or one with a source extension. */
function isFileCandidate(table, candidate) {
    if (table.packageOfFile.has(candidate))
        return true;
    // A real file that declares nothing (an entry barrel) is still a file; the
    // extension check keeps the extensionless base path from matching by prefix.
    return FILE_SUFFIXES.some(extension => candidate.endsWith(extension));
}
/** Substitute a tsconfig path pattern; null when the pattern does not match. */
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
/** Resolve a specifier to a package (and the file when it lands on one). */
export function resolveSpecifier(table, spec, fromFile) {
    const raw = spec.replace(/\\/g, '/');
    // 1) Relative import: resolve to a file, then to its package.
    if (raw.startsWith('.')) {
        for (const candidate of candidatesFor(raw, fromFile)) {
            if (!isFileCandidate(table, candidate))
                continue;
            const pkg = packageOfPath(table, candidate);
            if (pkg !== undefined)
                return { pkg, file: candidate };
        }
        return undefined;
    }
    const clean = normalizePath(raw);
    // 2) tsconfig path alias: substitute, then resolve against baseUrl.
    const patterns = Object.keys(table.pathAliases).sort((a, b) => b.length - a.length);
    for (const pattern of patterns) {
        const matched = substituteAlias(pattern, clean);
        if (matched === null)
            continue;
        for (const target of table.pathAliases[pattern] ?? []) {
            const substituted = normalizePath(target.replace('*', matched));
            const base = table.baseUrl === '.' ? '' : `${normalizePath(table.baseUrl)}/`;
            const candidateBase = normalizePath(`${base}${substituted}`);
            for (const candidate of [candidateBase, ...FILE_SUFFIXES.map(extension => `${candidateBase}${extension}`),
                ...FILE_SUFFIXES.map(extension => `${candidateBase}/index${extension}`)]) {
                if (!isFileCandidate(table, candidate))
                    continue;
                const pkg = packageOfPath(table, candidate);
                if (pkg !== undefined)
                    return { pkg, file: candidate };
            }
        }
    }
    // 3) Workspace package name: match the id, its scope-stripped form, its last
    // segment, and the `dsh-`-stripped form (package ids are directory short
    // names while imports use npm names). The entry file is returned too, so a
    // barrel that re-exports from ANOTHER package still follows the chain.
    const stripped = clean.replace(/^@[^/]+\//, '');
    const names = new Set([clean, stripped, clean.split('/').at(-1) ?? clean, stripped.replace(/^dsh-/, '')]);
    for (const pkg of table.packages) {
        if (!names.has(pkg.id))
            continue;
        const entry = pkg.entryFiles[0];
        return entry === undefined ? { pkg: pkg.id } : { pkg: pkg.id, file: normalizePath(entry) };
    }
    return undefined;
}
/** Find the import edge that binds a local name in a file. */
function importBindingOf(table, file, local) {
    for (const imp of table.importsOfFile.get(file) ?? []) {
        const binding = imp.bindings?.find(candidate => candidate.local === local);
        if (binding !== undefined)
            return { imp, imported: binding.imported };
        // Legacy index (no binding table): the imported name IS the local name.
        if (imp.bindings === undefined && imp.names.includes(local))
            return { imp, imported: local };
    }
    return undefined;
}
/** Every `export *` edge of a file (fallback lookup when the name is not named). */
function starExportsOf(table, file) {
    return [...(table.exportsOfFile.get(file)?.values() ?? [])].filter(exp => exp.fromModule !== undefined && exp.fromName === '*');
}
/**
 * Follow one exported name to the file that declares it (through barrels and
 * `export { x } from` chains). Returns undefined when the chain leaves the
 * indexed workspace or loops.
 */
function followExport(table, file, name, depth, seen) {
    if (file === undefined || depth > MAX_REEXPORT_DEPTH)
        return undefined;
    const key = `${file}\u0000${name}`;
    if (seen.has(key))
        return undefined;
    seen.add(key);
    const entry = table.exportsOfFile.get(file)?.get(name);
    if (entry === undefined) {
        // A `export *` barrel forwards names it does not list.
        for (const star of starExportsOf(table, file)) {
            if (star.fromModule === undefined)
                continue;
            const target = resolveSpecifier(table, star.fromModule, file);
            if (target?.file === undefined)
                continue;
            const forwarded = followExport(table, target.file, name, depth + 1, seen);
            if (forwarded !== undefined)
                return forwarded;
        }
        return undefined;
    }
    if (entry.fromModule === undefined) {
        const pkg = packageOfPath(table, file);
        return pkg === undefined ? undefined : { pkg, file };
    }
    const target = resolveSpecifier(table, entry.fromModule, file);
    if (target === undefined)
        return undefined;
    const fromName = entry.fromName;
    if (fromName === undefined || fromName === '*' || target.file === undefined)
        return target;
    return followExport(table, target.file, fromName, depth + 1, seen) ?? target;
}
/**
 * Workspace-relative source files of one language, derived from the index
 * (declaration files, import sites and re-export files). Used as the input set
 * for precise resolution — a file that declares nothing and imports nothing
 * cannot contain a resolvable call.
 * @param index - workspace code index.
 * @param language - language id (`typescript` / `python`).
 * @returns relative file paths, `/`-separated, unique.
 */
export function workspaceFilesOf(index, language) {
    const files = new Set();
    // Index entries are workspace-relative by contract, but a provider running
    // on Windows historically emitted absolute display paths; normalize both
    // forms here because the resolver joins these against the workspace root.
    const rootPrefix = `${normalizePath(index.root).replace(/\/$/, '')}/`;
    const toRelative = (file) => {
        const normalized = normalizePath(file);
        return normalized.startsWith(rootPrefix) ? normalized.slice(rootPrefix.length) : normalized;
    };
    for (const pkg of index.packages) {
        if (pkg.language !== language)
            continue;
        for (const entity of pkg.entities)
            files.add(toRelative(entity.file));
        for (const imp of pkg.imports)
            files.add(toRelative(imp.from));
        for (const exp of pkg.exports ?? [])
            files.add(toRelative(exp.file));
    }
    return [...files];
}
/**
 * Aggregate resolved calls into package pairs.
 * @param index - workspace code index.
 * @param calls - compiler-resolved calls.
 * @returns package-level edges with their symbols.
 */
export function aggregatePackageCalls(index, calls) {
    const table = buildSymbolTable(index);
    const pairs = new Map();
    for (const call of calls) {
        const fromFile = normalizePath(call.fromFile);
        const callerPkg = packageOfPath(table, fromFile);
        const calleePkg = packageOfPath(table, normalizePath(call.toFile));
        if (callerPkg === undefined || calleePkg === undefined || callerPkg === calleePkg)
            continue;
        const key = `${callerPkg}\u0000${calleePkg}`;
        const entry = pairs.get(key);
        const symbol = call.toSymbol ?? normalizePath(call.toFile);
        if (entry === undefined) {
            pairs.set(key, { from: callerPkg, to: calleePkg, symbols: new Set([symbol]), files: new Set([fromFile]) });
        }
        else {
            entry.symbols.add(symbol);
            entry.files.add(fromFile);
        }
    }
    return [...pairs.values()].map(entry => ({
        from: entry.from,
        to: entry.to,
        symbols: [...entry.symbols],
        files: [...entry.files],
    }));
}
/**
 * Resolve a call edge to the package that owns the callee.
 * @param table - symbol table for the workspace.
 * @param edge - one raw call edge from the index.
 * @returns the callee package id, or undefined when it cannot be linked.
 */
export function resolveCallTarget(table, edge) {
    const fromFile = normalizePath(edge.fromFile);
    const callerPkg = packageOfPath(table, fromFile);
    if (callerPkg === undefined)
        return undefined;
    // `svc.inner.launch()` binds through the root object (`svc`); a plain
    // `launch()` binds through its own name.
    const local = edge.root ?? edge.to;
    const bound = importBindingOf(table, fromFile, local);
    if (bound === undefined)
        return undefined;
    const target = resolveSpecifier(table, bound.imp.to, fromFile);
    if (target === undefined)
        return undefined;
    // Namespace imports (`import * as svc`) cannot name the symbol; the module
    // itself is the best available target.
    const resolved = bound.imported === '*' || target.file === undefined
        ? target
        : followExport(table, target.file, bound.imported, 0, new Set()) ?? target;
    return resolved.pkg === callerPkg ? undefined : resolved.pkg;
}
//# sourceMappingURL=symbols.js.map