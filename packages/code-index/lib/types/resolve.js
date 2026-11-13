/**
 * Precise call-resolution capability seam (the "compiler frontend" layer).
 *
 * `CodeIndex` (syntax) answers "where are the calls written"; this seam answers
 * "which declaration does each call reach". The two are deliberately separate
 * services: the syntax layer is fast, cross-language and always mounted, while
 * precise resolution needs a per-language frontend (TypeScript's checker, a
 * Python worker) and must be optional — when it is unavailable or too slow the
 * index layer's answer is still served.
 *
 * An implementation registers a `CodeResolver` service and dispatches to one
 * adapter per language. Adapters are swappable: the contract only fixes the
 * input (workspace packages/files) and the output (caller → callee, both inside
 * the workspace), never how a language is parsed.
 * @module @deepseek-ai/dsh-code-index/src/resolve
 */
import { Service } from '@deepseek-ai/cordis';
/**
 * Precise call-resolution service definition. Consumers must treat a missing
 * service (or a rejected promise) as "precision unavailable" and keep the
 * syntax-layer result — this layer only ever refines.
 */
export class CodeResolver extends Service {
    constructor(ctx) {
        super(ctx, 'codeResolve');
    }
}
export default CodeResolver;
//# sourceMappingURL=resolve.js.map