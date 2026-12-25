#!/usr/bin/env python3
"""Check the immutable PanelBP named-function inventory in root PORTING.md.

Python 3.9+ standard library only. --ast-dir optionally independently checks Acorn
JSON ASTs; see PORTING.md for the exact extraction command. This checks coverage
records, not C++ semantic equivalence or runtime behaviour.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

BASELINE = "67aaa54888a295ef534d375db845b06587463fca"
MODULES = ("core", "anticheat", "combat", "commands", "economy", "events",
           "structures", "world", "main")
# Generated from Acorn 8.15.0, ECMAScript 2022 module ASTs at BASELINE.
# Per module: SHA-256(source bytes), named-function count, SHA-256(identity JSON).
BASELINES = {'core': ('037a9bd881ce6648d5578a4a045d68b1e257fffb780fa6c4d8227402e981b4ad',
          36,
          '9836ae2a3ff83a99bc4ded149902e3656cc1ef2f5f7afdb2cddffb047d48c8d2'),
 'anticheat': ('dae7b669e4a9c322d6d129c89e1a0b4020fe0b6ed54ba0a3f56e093d6c140e4b',
               25,
               'be89b1cdedd8675afff54c4c9746c933d202d0e63fddf44cec38733795a046de'),
 'combat': ('e7e50de5f8911dd8a2d769ee21a667e3026f62661b8248cd72c14ee8773d54d2',
            77,
            '9324a428ca60353815ad93559d907cdfa34f3bfdbef55d83ae7d8595c2e55010'),
 'commands': ('7504557a9e35f589ea623ea4d077fa420b5f20e7867fcac13b1025179ba33129',
              92,
              '98969e8c9697d3ba48e1c9581a19333a07a393e1a1c751d3c310b96d42a910a1'),
 'economy': ('94c37b77a83584af02af27fdee1fb3d9863d4cd8b4d0b3601da54029441e7a92',
             70,
             '0f0086c51e45bd03d560b2d033e602c80562930c807bad62eb5b11e8e0d5cf82'),
 'events': ('782b4487b4a561a42c5aa18d6eba72c3e1ffe0ceac86878ed746dc408da26d7b',
            98,
            '0a799fccb6b2049b69b86b32fcef86b8eafe688252f201e2f3b7249daeab4a72'),
 'structures': ('69fef270ec5c153b0308085e49b772d9639ca5862885bcfea2d3d9b11b273263',
                91,
                '5aa4113d4a9d60c9eae067d1cabeab93f539d0569a6356a60d36e5e49f53577f'),
 'world': ('1718794e2b7799d14f649be103b40204121878bda69369cfea7f57a992512713',
           136,
           '3d7937872476d15fd1a21d8e5cdf8336c039dcef11dbbc6df33eb53c824c7e4c'),
 'main': ('32b21843808f2c1447a5652bb5755456f9bbdda76a20a5eba5718b6b961c8e64',
          102,
          'fe4c61761dd5e0eb89e62da121a85f70cd45fc0ca773692b12e33064e5f1f15f')}
START = "<!-- PARITY-TABLE:BEGIN -->"
END = "<!-- PARITY-TABLE:END -->"
HEADER = "| Script | Function | Source line | C++ symbol | Status | Test evidence |"
STATUSES = {"TODO", "IN_PROGRESS", "IMPLEMENTED", "VERIFIED"}
PLACEHOLDERS = {"", "-", "—", "todo", "tbd", "pending", "none", "n/a"}


def digest_inventory(rows):
    """Hash stable (qualified name, declaration line) identities, not port claims."""
    data = json.dumps(sorted(rows), ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def extract_inventory(ast):
    """AST-only extraction: no comment/string regexes or guessed source parsing.

    Include declarations, variable-bound functions/arrows (including logical or
    conditional fallbacks), named expressions, and named object callback/method
    properties. Anonymous callbacks are scope labels only, not separate rows.
    """
    rows = []
    function_types = {"FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"}

    def walk(node, ancestors=(), scope=()):
        if not isinstance(node, dict) or "type" not in node:
            return
        new_scope = scope
        if node["type"] in function_types:
            line = node["loc"]["start"]["line"]
            name = None
            if node["type"] == "FunctionDeclaration":
                name = node["id"]["name"]
            else:
                # Traverse expression wrappers only, never claim a function used
                # as another expression's argument is the variable itself.
                wrappers = {"LogicalExpression", "ConditionalExpression", "ChainExpression"}
                for parent in reversed(ancestors):
                    kind = parent["type"]
                    if kind == "VariableDeclarator":
                        if parent["id"]["type"] == "Identifier":
                            name = parent["id"]["name"]
                        break
                    if kind == "Property":
                        key = parent["key"]
                        if not parent.get("computed") and key["type"] in {"Identifier", "Literal"}:
                            key_name = key.get("name", str(key.get("value")))
                            # Object line disambiguates repeated help-page body callbacks.
                            obj = next((a for a in reversed(ancestors) if a["type"] == "ObjectExpression"), parent)
                            name = "object@{}.{}".format(obj["loc"]["start"]["line"], key_name)
                        break
                    if kind not in wrappers:
                        break
                if name is None and node.get("id"):
                    name = node["id"]["name"]
            label = name or "callback@{}:{}".format(line, node["loc"]["start"]["column"] + 1)
            if name:
                rows.append((".".join((*scope, name)), line))
            new_scope = (*scope, label)
        for key, value in node.items():
            if key in {"loc", "start", "end"}:
                continue
            if isinstance(value, list):
                for child in value:
                    walk(child, (*ancestors, node), new_scope)
            elif isinstance(value, dict):
                walk(value, (*ancestors, node), new_scope)

    walk(ast)
    return sorted(rows, key=lambda row: (row[1], row[0]))


def placeholder(value):
    return value.strip("` ").lower() in PLACEHOLDERS


def check(root, document, require_complete=False, ast_dir=None):
    errors = []
    counts = dict.fromkeys(MODULES, 0)
    identities = {module: [] for module in MODULES}
    if document.count(START) != 1 or document.count(END) != 1:
        return ["PORTING.md must have exactly one complete PARITY-TABLE marker pair"], counts
    if document.index(START) > document.index(END):
        return ["PARITY-TABLE markers are reversed"], counts
    section = document.split(START, 1)[1].split(END, 1)[0]
    if section.count(HEADER) != 1:
        errors.append("Parity table header missing or duplicated")
    for doc_line, text in enumerate(section.splitlines(), 1):
        if not text.strip() or text == HEADER or text.startswith("| ---"):
            continue
        if not (text.startswith("| ") and text.endswith(" |")):
            errors.append(f"Unexpected text in table at section line {doc_line}")
            continue
        cells = [cell.strip().strip("`") for cell in text.strip("|").split("|")]
        if len(cells) != 6:
            errors.append(f"Expected six cells at section line {doc_line}")
            continue
        script, function, line, symbol, status, evidence = cells
        if script not in {f"{module}.js" for module in MODULES}:
            errors.append(f"Unknown script {script!r}")
            continue
        module = script[:-3]
        if not line.isdigit() or int(line) < 1:
            errors.append(f"Invalid source line for {script}/{function}")
            continue
        identity = (function, int(line))
        if identity in identities[module]:
            errors.append(f"Duplicate function row: {script}/{function}:{line}")
        identities[module].append(identity)
        counts[module] += 1
        if status not in STATUSES:
            errors.append(f"Unknown status {status!r}: {script}/{function}")
        if status in {"IMPLEMENTED", "VERIFIED"} and placeholder(symbol):
            errors.append(f"{status} requires a concrete C++ symbol: {script}/{function}")
        if status == "VERIFIED" and placeholder(evidence):
            errors.append(f"VERIFIED requires concrete test evidence: {script}/{function}")
        if require_complete and status != "VERIFIED":
            errors.append(f"Not VERIFIED: {script}/{function}")
    for module in MODULES:
        source = root / "PanelBP" / "scripts" / f"{module}.js"
        expected_source, expected_count, expected_inventory = BASELINES[module]
        if not source.is_file():
            errors.append(f"Missing baseline source: {source}")
        elif hashlib.sha256(source.read_bytes()).hexdigest() != expected_source:
            errors.append(f"Source changed from immutable {BASELINE}: {source}; review and rebaseline explicitly")
        if counts[module] != expected_count or digest_inventory(identities[module]) != expected_inventory:
            errors.append(f"{module}.js inventory mismatch: {counts[module]} rows, expected {expected_count}; missing, extra or changed identity")
        if ast_dir:
            ast_file = ast_dir / f"{module}.json"
            try:
                ast_rows = extract_inventory(json.loads(ast_file.read_text(encoding="utf-8")))
                if digest_inventory(ast_rows) != expected_inventory or len(ast_rows) != expected_count:
                    errors.append(f"Independent AST inventory mismatch: {module}.js")
            except (OSError, ValueError, KeyError, TypeError) as exc:
                errors.append(f"Cannot check {ast_file}: {exc}")
    return errors, counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--document", type=Path, help="Alternative parity document for negative tests")
    parser.add_argument("--ast-dir", type=Path, help="Directory of independent Acorn module.json ASTs")
    parser.add_argument("--require-complete", action="store_true", help="Also require every row VERIFIED")
    args = parser.parse_args()
    document = args.document or args.root / "PORTING.md"
    try:
        errors, counts = check(args.root, document.read_text(encoding="utf-8"), args.require_complete, args.ast_dir)
    except (OSError, KeyError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    for module, count in counts.items():
        print(f"{module}.js: {count}")
    if errors:
        for error in errors[:20]:
            print(f"FAIL: {error}", file=sys.stderr)
        if len(errors) > 20:
            print(f"... {len(errors) - 20} more failures", file=sys.stderr)
        return 1
    print(f"PASS: {sum(counts.values())} exact inventory rows; "
          + ("all rows VERIFIED (record gate only)" if args.require_complete else "coverage records intact; parity NOT asserted"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
