#!/usr/bin/env python3
"""Arch Lens precise call-resolution worker (Python side of the codeResolve seam).

Protocol: one JSON request per line on stdin, one JSON response per line on
stdout. Requests are handled sequentially; anything unexpected is reported as a
response-level note rather than crashing the process.

    request  {"id": 1, "root": "D:/repo", "files": ["pkg/a.py"],
              "packages": [{"id": "pkg", "path": "D:/repo/pkg"}]}
    response {"id": 1, "adapter": "python-jedi", "calls": [...], "notes": [...]}

Two strategies, in order of precision:

1. ``jedi`` (if importable): ask the inferencer what each call target's
   declaration is — this handles attributes, re-exports, simple generics and
   ``self`` receivers, i.e. the cases the syntax layer cannot answer.
2. stdlib ``ast`` fallback: imports/aliases, module-level definitions,
   ``self.method()`` and ``Name(...)`` constructors. No type inference, so
   ``obj.method()`` on a plain variable stays unresolved.

Only declarations inside the workspace are reported: the consumer draws a
workspace-internal graph and external packages are not nodes.
"""

import ast
import json
import os
import sys
import time

MAX_CALLS = 20000
TIME_BUDGET_S = 20.0


def _rel(root, path):
    """Workspace-relative, forward-slashed path."""
    return os.path.relpath(path, root).replace(os.sep, "/").replace("\\", "/")


def _iter_calls(tree):
    """(call, enclosing function, enclosing class) for every call in the file."""

    class Visitor(ast.NodeVisitor):
        def __init__(self):
            self.functions = []
            self.classes = []
            self.found = []

        def visit_ClassDef(self, node):
            self.classes.append(node.name)
            self.generic_visit(node)
            self.classes.pop()

        def visit_FunctionDef(self, node):
            self.functions.append(node.name)
            self.generic_visit(node)
            self.functions.pop()

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_Call(self, node):
            self.found.append((
                node,
                self.functions[-1] if self.functions else None,
                self.classes[-1] if self.classes else None,
            ))
            self.generic_visit(node)

    visitor = Visitor()
    visitor.visit(tree)
    return visitor.found


def _func_position(call):
    """(line, column) of the called NAME, 1-based line / 0-based column.

    For ``obj.method()`` the attribute node starts at ``obj`` (jedi would then
    infer the receiver's type, i.e. the class, not the method), so point at the
    last character of the attribute instead.
    """
    func = call.func
    if isinstance(func, ast.Attribute):
        return func.end_lineno, max(func.end_col_offset - 1, 0)
    return func.lineno, func.col_offset


def _dotted(path_parts):
    if path_parts and path_parts[-1] == "__init__":
        path_parts = path_parts[:-1]
    return path_parts


def _module_map(root, packages, files):
    """Map dotted module names to absolute files.

    Both spellings are registered: workspace-relative (``pkg.b``) and
    package-relative (``b``, for a package whose own directory is on sys.path),
    plus the common ``src``/``lib`` layout where the prefix is stripped.
    """
    modules = {}
    for rel in files:
        if not rel.endswith(".py"):
            continue
        absolute = os.path.join(root, rel)
        base = _dotted(rel[:-3].split("/"))
        if base:
            modules.setdefault(".".join(base), absolute)
            if len(base) > 1 and base[0] in ("src", "lib", "python"):
                modules.setdefault(".".join(base[1:]), absolute)
        for package in packages:
            package_dir = package.get("path")
            if not package_dir:
                continue
            try:
                inside = os.path.relpath(absolute, package_dir)
            except ValueError:
                continue
            if inside.startswith(".."):
                continue
            parts = _dotted(inside[:-3].split(os.sep))
            if parts:
                modules.setdefault(".".join(parts), absolute)
            break
    return modules


def resolve_with_jedi(root, files, deadline):
    import jedi  # noqa: PLC0415 — optional dependency, probed here

    project = jedi.Project(root)
    calls = []
    seen = set()
    notes = []
    for rel in files:
        if not rel.endswith(".py"):
            continue
        if time.monotonic() > deadline:
            notes.append("python: jedi time budget reached, remaining files skipped")
            break
        absolute = os.path.join(root, rel)
        try:
            with open(absolute, "r", encoding="utf-8", errors="replace") as handle:
                source = handle.read()
            tree = ast.parse(source)
        except (OSError, SyntaxError, ValueError):
            continue
        script = jedi.Script(code=source, path=absolute, project=project)
        for call, function, klass in _iter_calls(tree):
            if time.monotonic() > deadline or len(calls) >= MAX_CALLS:
                notes.append("python: jedi call budget reached")
                return calls, notes
            line, column = _func_position(call)
            key = (rel, line, column)
            if key in seen:
                continue
            seen.add(key)
            try:
                inferred = script.infer(line, column)
            except Exception:  # noqa: BLE001 — jedi raises a wide range on odd code
                continue
            for name in inferred:
                module_path = getattr(name, "module_path", None)
                if not module_path:
                    continue
                try:
                    inside = os.path.commonpath([os.path.abspath(root), os.path.abspath(module_path)])
                except ValueError:
                    continue
                if inside != os.path.abspath(root):
                    continue
                caller = function or klass
                calls.append({
                    "fromFile": rel,
                    **({"fromSymbol": caller} if caller else {}),
                    "toFile": _rel(root, module_path),
                    **({"toSymbol": name.name} if getattr(name, "name", None) else {}),
                    "line": call.lineno,
                    "kind": "call",
                })
                break
    return calls, notes


def resolve_with_ast(root, files, modules, deadline):
    """Stdlib-only fallback: imports, module definitions, self/constructor calls."""
    module_defs = {}
    module_imports = {}
    trees = {}
    for rel in files:
        if not rel.endswith(".py"):
            continue
        absolute = os.path.join(root, rel)
        try:
            with open(absolute, "r", encoding="utf-8", errors="replace") as handle:
                tree = ast.parse(handle.read())
        except (OSError, SyntaxError, ValueError):
            continue
        trees[rel] = (absolute, tree)
        definitions = {}
        imports = {}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                definitions[node.name] = ("function", node.lineno)
            elif isinstance(node, ast.ClassDef):
                definitions[node.name] = ("class", node.lineno)
                for member in node.body:
                    if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        definitions[f"{node.name}.{member.name}"] = ("method", member.lineno)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    imports[alias.asname or alias.name.split(".")[0]] = (alias.name, None)
            elif isinstance(node, ast.ImportFrom):
                base = "." * node.level + (node.module or "")
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    imports[alias.asname or alias.name] = (base, alias.name)
        module_defs[rel] = definitions
        module_imports[rel] = imports

    def module_file(spec):
        if spec is None:
            return None
        return modules.get(spec.lstrip("."))

    def target_of(rel, node, function, klass):
        """Resolve one call target node to (toFile, toSymbol)."""
        if isinstance(node, ast.Name):
            name = node.id
            imported = module_imports[rel].get(name)
            if imported is not None:
                spec, symbol = imported
                target = module_file(spec)
                if target is None:
                    return None
                return target, symbol or name
            if name in module_defs[rel]:
                return trees[rel][0], name
            return None
        if isinstance(node, ast.Attribute):
            # self.method() → the enclosing class's method (same file).
            if isinstance(node.value, ast.Name) and node.value.id == "self" and klass:
                if f"{klass}.{node.attr}" in module_defs[rel]:
                    return trees[rel][0], node.attr
                return None
            # module_alias.func() → the imported module's definition.
            if isinstance(node.value, ast.Name):
                imported = module_imports[rel].get(node.value.id)
                if imported is not None:
                    spec, _symbol = imported
                    target = module_file(spec)
                    if target is not None:
                        return target, node.attr
            return None
        return None

    calls = []
    seen = set()
    for rel, (_absolute, tree) in trees.items():
        if time.monotonic() > deadline:
            return calls, ["python: ast time budget reached"]
        for call, function, klass in _iter_calls(tree):
            target = target_of(rel, call.func, function, klass)
            if target is None:
                continue
            to_file, to_symbol = target
            key = (rel, call.lineno, to_file, to_symbol)
            if key in seen:
                continue
            seen.add(key)
            caller = function or klass
            calls.append({
                "fromFile": rel,
                **({"fromSymbol": caller} if caller else {}),
                "toFile": _rel(root, to_file),
                "toSymbol": to_symbol,
                "line": call.lineno,
                "kind": "call",
            })
    return calls, []


def handle(request):
    root = os.path.abspath(request["root"])
    # Callers send workspace-relative paths; tolerate absolute ones (a provider
    # that emitted display paths) instead of building bogus joins.
    files = [_rel(root, f) if os.path.isabs(f) else f for f in (request.get("files") or [])]
    packages = request.get("packages") or []
    modules = _module_map(root, packages, files)
    deadline = time.monotonic() + TIME_BUDGET_S
    notes = []
    if os.environ.get("ARCH_LENS_PY_FALLBACK") == "1":
        # Escape hatch: a broken/undesired jedi install can be bypassed without
        # uninstalling it (tests use this to cover the ast path).
        notes.append("python: ast fallback forced by ARCH_LENS_PY_FALLBACK")
    else:
        try:
            calls, jedi_notes = resolve_with_jedi(root, files, deadline)
            notes.extend(jedi_notes)
            return {"adapter": "python-jedi", "calls": calls, "notes": notes}
        except ImportError:
            notes.append("python: jedi not installed, using the ast fallback")
    calls, ast_notes = resolve_with_ast(root, files, modules, deadline)
    notes.extend(ast_notes)
    return {"adapter": "python-ast", "calls": calls, "notes": notes}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError as error:
            sys.stdout.write(json.dumps({"id": None, "error": f"bad request: {error}"}) + "\n")
            sys.stdout.flush()
            continue
        try:
            response = handle(request)
        except Exception as error:  # noqa: BLE001 — never kill the worker on one file
            response = {"adapter": "python-ast", "calls": [], "notes": [f"python worker error: {error}"]}
        response["id"] = request.get("id")
        sys.stdout.write(json.dumps(response) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
