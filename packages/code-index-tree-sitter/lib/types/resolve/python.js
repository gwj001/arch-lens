/**
 * Python adapter for the code-resolution seam: runs the bundled worker
 * (`python/worker.py`) as a child process and exchanges one JSON line per
 * request. Python has no in-process frontend available to a Node host, so the
 * cost model differs from TypeScript: a one-shot interpreter start (~50 ms)
 * plus jedi inference per call site, bounded by the worker's own budget.
 *
 * The interpreter is discovered once per process. When none is found the
 * adapter reports itself unavailable and the resolver falls back to the syntax
 * layer — a missing Python must never break the desk.
 * @module @deepseek-ai/dsh-code-index-tree-sitter/src/resolve/python
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
/** Hard wall-clock limit for one worker exchange. */
const TIMEOUT_MS = 60000;
/** Bytes of worker stderr kept for failure notes. */
const STDERR_TAIL = 2000;
/** Candidate interpreters, in preference order (`py -3` is the Windows launcher). */
const INTERPRETERS = [['python3'], ['python'], ['py', '-3']];
/** The bundled worker, probed in built and source layouts. */
function workerPath() {
    const candidates = [
        new URL('../python/worker.py', import.meta.url), // built: lib/index.js → <pkg>/python/worker.py
        new URL('../../python/worker.py', import.meta.url), // source: src/resolve/*.ts → <pkg>/python/worker.py
    ];
    for (const candidate of candidates) {
        const path = fileURLToPath(candidate);
        if (existsSync(path))
            return path;
    }
    return undefined;
}
let interpreterCache;
/**
 * The interpreter command for this machine, or undefined when Python is absent.
 * Cached: probing spawns processes, and this runs on every resolution request.
 * @returns argv prefix (`['python3']` / `['py', '-3']`), or undefined.
 */
export function pythonInterpreter() {
    if (interpreterCache !== undefined)
        return interpreterCache ?? undefined;
    const override = process.env.ARCH_LENS_PYTHON;
    const candidates = override !== undefined && override !== ''
        ? [[override], ...INTERPRETERS]
        : INTERPRETERS;
    for (const candidate of candidates) {
        try {
            const probe = spawnSync(candidate[0], [...candidate.slice(1), '-c', 'import sys; sys.exit(0)'], {
                timeout: 5000,
                windowsHide: true,
                stdio: 'ignore',
            });
            if (probe.status === 0) {
                interpreterCache = [...candidate];
                return interpreterCache;
            }
        }
        catch {
            // try the next candidate
        }
    }
    interpreterCache = null;
    return undefined;
}
/**
 * Resolve Python call sites through the worker.
 * @param request - workspace packages/files; `signal` aborts the child process.
 * @returns resolved calls plus the adapter id (`python-jedi` / `python-ast`).
 * @throws when Python is unavailable or the worker fails/times out.
 */
export async function resolvePython(request) {
    const interpreter = pythonInterpreter();
    if (interpreter === undefined)
        throw new Error('python interpreter not found');
    const worker = workerPath();
    if (worker === undefined)
        throw new Error('python worker script not found');
    const payload = JSON.stringify({
        id: 1,
        root: request.root,
        files: request.files,
        packages: request.packages.map(pkg => ({ id: pkg.id, path: pkg.path })),
    });
    return await new Promise((resolve, reject) => {
        const child = spawn(interpreter[0], [...interpreter.slice(1), '-u', worker], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (error, value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            request.signal?.removeEventListener('abort', onAbort);
            child.kill();
            if (error !== undefined || value === undefined)
                reject(error ?? new Error('python worker returned no response'));
            else
                resolve({ adapter: value.adapter ?? 'python-ast', calls: value.calls ?? [], notes: value.notes ?? [] });
        };
        const onAbort = () => finish(new Error('python resolution aborted'));
        request.signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => finish(new Error(`python worker timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
        child.on('error', error => finish(error));
        child.stderr?.on('data', (chunk) => {
            stderr = `${stderr}${chunk.toString()}`.slice(-STDERR_TAIL);
        });
        child.stdout?.on('data', (chunk) => {
            stdout += chunk.toString();
            let newline = stdout.indexOf('\n');
            while (newline !== -1) {
                const line = stdout.slice(0, newline).trim();
                stdout = stdout.slice(newline + 1);
                if (line !== '') {
                    try {
                        const parsed = JSON.parse(line);
                        if (parsed.id === 1 || parsed.id === null || parsed.id === undefined) {
                            if (parsed.error !== undefined)
                                finish(new Error(parsed.error));
                            else
                                finish(undefined, parsed);
                        }
                    }
                    catch {
                        // Ignore non-JSON noise on stdout (a stray print in user code).
                    }
                }
                newline = stdout.indexOf('\n');
            }
        });
        child.on('close', code => {
            if (settled)
                return;
            finish(new Error(`python worker exited (code ${String(code)})${stderr === '' ? '' : `: ${stderr.trim()}`}`));
        });
        child.stdin?.on('error', () => { });
        child.stdin?.end(`${payload}\n`);
    });
}
//# sourceMappingURL=python.js.map