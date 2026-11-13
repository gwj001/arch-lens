/**
 * TypeScript adapter: import edges, class/interface/enum/function entities,
 * class-body composition, and decorators, via tree-sitter-typescript.
 * @module @deepseek-ai/dsh-code-index-tree-sitter/src/ts-adapter
 */
import { parse } from "./parser.js";
/** Recursively collect nodes of one type. */
function collect(node, type, out = []) {
    if (node.type === type)
        out.push(node);
    for (const child of node.children)
        collect(child, type, out);
    return out;
}
/** First direct child with the given type. */
function childOf(node, type) {
    return node.children.find(candidate => candidate.type === type);
}
/** Direct children with the given type. */
function childrenOf(node, type) {
    return node.children.filter(candidate => candidate.type === type);
}
/** Text of the node's `name` field child (identifier/type_identifier/property_identifier). */
function nameOf(node) {
    const name = node.children.find(candidate => candidate.type === 'identifier'
        || candidate.type === 'type_identifier'
        || candidate.type === 'property_identifier'
        || candidate.type === 'abstract');
    return name === undefined ? '' : name.text;
}
/** Decorator names attached to a declaration (e.g. `Component` from `@Component()`). */
function decoratorsOf(node) {
    const decorators = [];
    for (const child of node.children) {
        if (child.type !== 'decorator')
            continue;
        const inner = child.children.find(candidate => candidate.type === 'identifier'
            || candidate.type === 'call_expression'
            || candidate.type === 'member_expression');
        if (inner === undefined)
            continue;
        const text = inner.text.replace(/\(.*$/, '').trim();
        if (text !== '')
            decorators.push(text);
    }
    return decorators;
}
/** Extract imports from one source file, including local-name → exported-name bindings. */
function importsOf(relPath, statements) {
    const imports = [];
    for (const statement of statements) {
        const source = childOf(statement, 'string');
        if (source === undefined)
            continue;
        const to = source.text.slice(1, -1);
        if (to === '')
            continue;
        const typeOnly = statement.text.startsWith('import type');
        const names = [];
        const bindings = [];
        const clause = childOf(statement, 'import_clause');
        if (clause !== undefined) {
            for (const child of clause.children) {
                if (child.type === 'identifier') {
                    // Default import: `import Foo from './m'`.
                    names.push(child.text);
                    bindings.push({ local: child.text, imported: 'default' });
                }
                else if (child.type === 'namespace_import') {
                    const alias = childOf(child, 'identifier');
                    if (alias !== undefined) {
                        names.push(alias.text);
                        bindings.push({ local: alias.text, imported: '*' });
                    }
                }
                else if (child.type === 'named_imports') {
                    for (const spec of childrenOf(child, 'import_specifier')) {
                        const identifiers = childrenOf(spec, 'identifier');
                        const name = identifiers[0] ?? childOf(spec, 'type_identifier');
                        if (name === undefined)
                            continue;
                        names.push(name.text);
                        // `{ foo as bar }` binds the local name `bar` to the exported `foo`.
                        const alias = identifiers[1];
                        bindings.push({ local: alias?.text ?? name.text, imported: name.text });
                    }
                }
            }
        }
        imports.push({
            from: relPath,
            to,
            names,
            ...(typeOnly ? { typeOnly: true } : {}),
            ...(bindings.length > 0 ? { bindings } : {}),
        });
    }
    return imports;
}
/** Names a declaration node contributes to the module's exports. */
function declaredNames(node) {
    if (node.type === 'lexical_declaration') {
        const names = [];
        for (const declarator of childrenOf(node, 'variable_declarator')) {
            const name = childOf(declarator, 'identifier');
            if (name !== undefined)
                names.push(name.text);
        }
        return names;
    }
    const name = nameOf(node);
    return name === '' ? [] : [name];
}
/**
 * Extract the module's export table: local declarations plus every re-export
 * form (`export { x } from`, `export * from`, `export * as ns from`), so a
 * caller can follow a barrel file to the declaration that actually owns the
 * symbol. `export default` is recorded as the name 'default'.
 * @param relPath - file path relative to the workspace root.
 * @param statements - every `export_statement` in the file.
 * @returns one entry per exported name.
 */
function exportsOf(relPath, statements) {
    const exports = [];
    for (const statement of statements) {
        const moduleNode = childOf(statement, 'string');
        const module = moduleNode === undefined ? undefined : moduleNode.text.slice(1, -1);
        const clause = childOf(statement, 'export_clause');
        const namespaceExport = childOf(statement, 'namespace_export');
        const star = statement.children.some(child => child.type === '*');
        const isDefault = statement.children.some(child => child.type === 'default');
        if (clause !== undefined) {
            for (const spec of childrenOf(clause, 'export_specifier')) {
                const identifiers = childrenOf(spec, 'identifier');
                const nameNode = identifiers[0] ?? childOf(spec, 'type_identifier');
                if (nameNode === undefined)
                    continue;
                const entry = { file: relPath, name: identifiers[1]?.text ?? nameNode.text };
                if (module !== undefined) {
                    entry.fromModule = module;
                    entry.fromName = nameNode.text;
                }
                exports.push(entry);
            }
            continue;
        }
        if (namespaceExport !== undefined) {
            const alias = childOf(namespaceExport, 'identifier');
            if (alias !== undefined && module !== undefined) {
                exports.push({ file: relPath, name: alias.text, fromModule: module, fromName: '*' });
            }
            continue;
        }
        if (star && module !== undefined) {
            exports.push({ file: relPath, name: '*', fromModule: module, fromName: '*' });
            continue;
        }
        if (isDefault) {
            exports.push({ file: relPath, name: 'default' });
            continue;
        }
        // Local declaration export: `export function f`, `export const x`, ...
        for (const child of statement.children) {
            if (child.type === 'export' || child.type === 'default' || child.type === 'type')
                continue;
            for (const name of declaredNames(child))
                exports.push({ file: relPath, name });
        }
    }
    return exports;
}
/** Extract entities (with class-body composition) from one source file. */
function entitiesOf(relPath, declarations) {
    const entities = [];
    for (const declaration of declarations) {
        const kind = declaration.type === 'class_declaration' || declaration.type === 'abstract_class_declaration'
            ? 'class'
            : declaration.type === 'interface_declaration'
                ? 'interface'
                : declaration.type === 'enum_declaration'
                    ? 'enum'
                    : declaration.type === 'type_alias_declaration'
                        ? 'type'
                        : 'function';
        const name = nameOf(declaration);
        if (name === '')
            continue;
        const entity = {
            name,
            kind,
            file: relPath,
            line: declaration.startPosition.row + 1,
        };
        const modifiers = decoratorsOf(declaration);
        if (modifiers.length > 0)
            entity.modifiers = modifiers;
        // Composition: class/interface/enum bodies contribute methods and fields.
        if (kind === 'class' || kind === 'interface' || kind === 'enum') {
            const body = childOf(declaration, 'class_body');
            if (body !== undefined) {
                const children = [];
                for (const member of body.children) {
                    if (member.type === 'method_definition' || member.type === 'abstract_method_signature') {
                        const methodName = nameOf(member);
                        if (methodName === '')
                            continue;
                        children.push({
                            name: methodName,
                            kind: 'method',
                            file: relPath,
                            line: member.startPosition.row + 1,
                        });
                    }
                    else if (member.type === 'public_field_definition' || member.type === 'field_definition') {
                        const fieldName = nameOf(member);
                        if (fieldName === '')
                            continue;
                        children.push({
                            name: fieldName,
                            kind: 'field',
                            file: relPath,
                            line: member.startPosition.row + 1,
                        });
                    }
                }
                if (children.length > 0)
                    entity.children = children;
            }
        }
        entities.push(entity);
    }
    return entities;
}
/**
 * Extract imports, entities, call edges, and the export table from a
 * TypeScript source file. One parse serves all four extractions (a second
 * parse per file roughly doubles full-workspace re-index time on large repos).
 * @param relPath - file path relative to the workspace root.
 * @param source - source text.
 * @returns imports, entities, raw call edges, and exports.
 */
export function extractTs(relPath, source) {
    const tree = parse('typescript', source);
    const root = tree.rootNode;
    return {
        imports: importsOf(relPath, collect(root, 'import_statement')),
        entities: entitiesOf(relPath, collect(root, 'class_declaration')
            .concat(collect(root, 'abstract_class_declaration'))
            .concat(collect(root, 'interface_declaration'))
            .concat(collect(root, 'enum_declaration'))
            .concat(collect(root, 'type_alias_declaration'))
            .concat(collect(root, 'function_declaration'))),
        calls: callsOf(relPath, root),
        exports: exportsOf(relPath, collect(root, 'export_statement')),
    };
}
/** Call-site symbols that carry no architecture signal (globals/stdlib). */
const GLOBAL_CALLS = new Set([
    'console', 'require', 'process', 'Object', 'Array', 'String', 'Number',
    'Boolean', 'JSON', 'Math', 'Date', 'Promise', 'RegExp', 'Map', 'Set',
    'Symbol', 'Error', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
    'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'fetch', 'structuredClone',
    'queueMicrotask', 'encodeURIComponent', 'decodeURIComponent',
]);
/** Last identifier/property in a call target (`a.b.c()` → `c`, `foo()` → `foo`). */
function calleeOf(node) {
    // call_expression children: the call target (identifier / member_expression
    // / optional_chain …) comes before `arguments`.
    const fn = node.children.find(candidate => candidate.type === 'identifier'
        || candidate.type === 'member_expression'
        || candidate.type === 'optional_chain');
    if (fn === undefined)
        return '';
    const scan = (n) => {
        if (n.type === 'identifier' || n.type === 'property_identifier')
            return n.text;
        for (let i = n.children.length - 1; i >= 0; i -= 1) {
            const text = scan(n.children[i]);
            if (text !== '')
                return text;
        }
        return '';
    };
    return scan(fn);
}
/** Root object of a call target (`a.b.c()` → `a`, `foo()` → `foo`). */
function rootOf(node) {
    const fn = node.children.find(candidate => candidate.type === 'identifier'
        || candidate.type === 'member_expression'
        || candidate.type === 'optional_chain');
    if (fn === undefined)
        return '';
    if (fn.type === 'identifier')
        return fn.text;
    const scan = (n) => {
        if (n.type === 'identifier')
            return n.text;
        for (const child of n.children) {
            const text = scan(child);
            if (text !== '')
                return text;
        }
        return '';
    };
    return scan(fn);
}
/**
 * Extract raw call edges: every `call_expression` inside a function/class
 * body, tagged with the enclosing function/class name when resolvable.
 * Bounded per file; globals and framework-level noise are skipped.
 * @param relPath - file path relative to the workspace root.
 * @param root - the already-parsed syntax tree root.
 */
function callsOf(relPath, root) {
    const out = [];
    const LIMIT = 200;
    const walk = (node, fnName, clsName) => {
        let fn = fnName;
        let cls = clsName;
        if (node.type === 'function_declaration') {
            fn = node.children.find(candidate => candidate.type === 'identifier')?.text ?? fnName;
        }
        else if (node.type === 'method_definition' || node.type === 'abstract_method_signature') {
            fn = node.children.find(candidate => candidate.type === 'property_identifier' || candidate.type === 'identifier')?.text ?? fnName;
        }
        else if (node.type === 'class_declaration' || node.type === 'abstract_class_declaration') {
            cls = node.children.find(candidate => candidate.type === 'type_identifier' || candidate.type === 'identifier')?.text ?? clsName;
        }
        if (node.type === 'call_expression') {
            const to = calleeOf(node);
            const root = rootOf(node);
            if (to !== '' && !GLOBAL_CALLS.has(to) && !GLOBAL_CALLS.has(root) && !to.startsWith('$')) {
                const edge = { fromFile: relPath, to, line: node.startPosition.row + 1 };
                const from = fn ?? cls;
                if (from !== undefined)
                    edge.from = from;
                // The root identifier (`svc` in `svc.inner.launch()`) lets the
                // sequence builder resolve namespace imports (`import * as svc`).
                // `this` is a class-self reference and '' means no identifier root.
                if (root !== '' && root !== to && root !== 'this')
                    edge.root = root;
                out.push(edge);
                if (out.length >= LIMIT)
                    return false;
            }
        }
        for (const child of node.children) {
            if (!walk(child, fn, cls))
                return false;
        }
        return true;
    };
    walk(root, undefined, undefined);
    return out;
}
//# sourceMappingURL=ts-adapter.js.map