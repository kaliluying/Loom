"""Every name a pi_host module uses must resolve inside that module.

A pure move between files drops the module-level import along with the
code, and nothing else catches it: python-host has no linter, and a test
that never reaches the branch stays green. This walks each module and
reports names that are read but never bound.
"""

import ast
import builtins
from pathlib import Path

MODULES = sorted((Path(__file__).resolve().parent.parent / "pi_host").glob("*.py"))


def deferred_annotations(tree: ast.Module) -> bool:
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module == "__future__":
            if any(alias.name == "annotations" for alias in node.names):
                return True
    return False


def annotation_names(tree: ast.AST) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(tree):
        annotation = None
        if isinstance(node, ast.arg):
            annotation = node.annotation
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            annotation = node.returns
        elif isinstance(node, ast.AnnAssign):
            annotation = node.annotation
        if annotation is not None:
            names |= {item.id for item in ast.walk(annotation) if isinstance(item, ast.Name)}
    return names


def unresolved_names(path: Path) -> list[str]:
    tree = ast.parse(path.read_text())
    bound: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bound.add(node.name)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            bound.add(node.id)
        elif isinstance(node, ast.arg):
            bound.add(node.arg)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            bound |= {(alias.asname or alias.name).split(".")[0] for alias in node.names}
        elif isinstance(node, ast.ExceptHandler) and node.name:
            bound.add(node.name)
        elif isinstance(node, (ast.MatchAs, ast.MatchStar)) and node.name:
            bound.add(node.name)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            bound |= set(node.names)

    read = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)}
    if deferred_annotations(tree):
        read -= annotation_names(tree)
    return sorted(name for name in read - bound if not hasattr(builtins, name))


def test_pi_host_modules_use_only_names_they_bind() -> None:
    offenders = {path.name: unresolved_names(path) for path in MODULES}
    assert {name: found for name, found in offenders.items() if found} == {}, (
        "these pi_host modules read names they never bind"
    )
