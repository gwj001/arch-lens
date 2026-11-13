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
    """(call node, enclosing symbol) for every Call/New in the file."""
    class Visitor(ast.NodeVisitor):
        def __init__(self):
            self.stack = []

        def visit_ClassDef(self, node):
            self.stack.append(node.name)
            self.generic_visit(node)
            self.stack.pop()

        def visit_FunctionDef(self, node):
            self.stack.append(node.name)
            self.generic_visit(node)
            self.stack.pop()

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_Call(self, node):
            yield_holder.append((node, self.stack[-1] if self.stack else None))
            self.generic_visit(node)

    yield_holder = []
    Visitor().visit(tree)
    return yield_holder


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


def _module_map(root, packages, files):
    """Map dotted module names and package-relative paths to absolute files."""
    modules = {}
    package_dirs = [pkg["path"] for pkg in packages if pkg.get("path")]
    for rel in files:
        absolute = os.path.join(root, rel)
        for pkg_dir in package_dirs:
            try:
                inside = os.path.relpath(absolute, pkg_dir)
            except ValueError:
                continue
            if inside.startswith(".."):
                continue
            parts = inside.split(os.sep)
            if parts[-1] == "__init__.py":
                parts = parts[:-1]
            else:
                parts[-1] = parts[-1][:-3]
            if not parts:
                continue
            modules[".".join(parts)] = absolute
            modules.setdefault(parts[-1], absolute)
            break
    return modules


def resolve_with_jedi(root, files, modules, deadline):
    import jedi  # noqa: PLC0415 — optional dependency, probed here

    project = jedi.Project(root)
    calls = []
    seen = set()
    notes = []
    for rel in files:
        if time.monotonic() > deadline:
            notes.append("python: jedi time budget reached, remaining files skipped")
            break
        absolute = os.path.join(root, rel)
        try:
            with open(absolute, "r", encoding="utf-8", errors="replace") as handle:
                source = handle.read()
            tree = ast.parse(source)
        except (OSError, SyntaxError):
            continue
        script = jedi.Script(code=source, path=absolute, project=project)
        for call, enclosing in _iter_calls(tree):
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
                calls.append({
                    "fromFile": rel,
                    **({"fromSymbol": enclosing} if enclosing else {}),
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
        absolute = os.path.join(root, rel)
        try:
            with open(absolute, "r", encoding="utf-8", errors="replace") as handle:
                tree = ast.parse(handle.read())
        except (OSError, SyntaxError):
            continue
        trees[rel] = (absolute, tree)
        defs = {}
        imports = {}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                defs[node.name] = ("function", node.lineno)
            elif isinstance(node, ast.ClassDef):
                defs[node.name] = ("class", node.lineno)
                for member in node.body:
                    if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        defs[f"{node.name}.{member.name}"] = ("method", member.lineno)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    imports[alias.asname or alias.name.split(".")[0]] = (alias.name, None)
            elif isinstance(node, ast.ImportFrom):
                base = "." * node.level + (node.module or "")
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    imports[alias.asname or alias.name] = (base, alias.name)
        module_defs[rel] = defs
        module_imports[rel] = imports

    def module_file(spec):
        if spec is None:
            return None
        cleaned = spec.lstrip(".")
        return modules.get(cleaned)

    def target_of(rel, node, enclosing):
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
            # self.method() → same class method (same file).
            if isinstance(node.value, ast.Name) and node.value.id == "self" and enclosing:
                qualified = f"{enclosing}.{node.attr}"
                for cand in module_defs[rel]:
                    if cand == qualified and module_defs[rel][cand][0] == "method":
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
        for call, enclosing in _iter_calls(tree):
            target = target_of(rel, call.func, enclosing)
            if target is None:
                continue
            to_file, to_symbol = target
            key = (rel, call.lineno, to_file, to_symbol)
            if key in seen:
                continue
            seen.add(key)
            calls.append({
                "fromFile": rel,
                **({"fromSymbol": enclosing} if enclosing else {}),
                "toFile": _rel(root, to_file),
                "toSymbol": to_symbol,
                "line": call.lineno,
                "kind": "call",
            })
    return calls, []


def handle(request):
    root = os.path.abspath(request["root"])
    files = request.get("files") or []
    packages = request.get("packages") or []
    modules = _module_map(root, packages, files)
    deadline = time.monotonic() + TIME_BUDGET_S
    notes = []
    try:
        calls, jedi_notes = resolve_with_jedi(root, files, modules, deadline)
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
