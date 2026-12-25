#!/usr/bin/env python3
"""One-command, dependency-free portable C++20/actual-JS differential check.

Run: python3 PanelLevi/scripts/check-core.py
Requires Python 3, Node.js and g++ (or CXX=clang++/another C++20 compiler).
The native LeviLamina/BDS build remains a separate Windows-only check.
"""
import argparse
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sanitize", action="store_true", help="enable UndefinedBehaviorSanitizer")
    parser.add_argument("--baseline-ref", help="also reproduce legacy Core.cpp/JS mismatches at a git ref")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    compiler = shlex.split(os.environ.get("CXX", "g++"))
    for tool in (compiler[0], "node"):
        if not shutil.which(tool):
            raise SystemExit(f"Missing {tool}: install a C++20 compiler and Node.js, or set CXX.")
    with tempfile.TemporaryDirectory(prefix="panel-core-") as tmp:
        exe = str(Path(tmp) / "core-algorithms-test")
        command = compiler + [
            "-std=c++20", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-O1", "-g",
            "-I", str(root / "src"),
            str(root / "src/core/Algorithms.cpp"),
            str(root / "tests/core_algorithms_test.cpp"), "-o", exe,
        ]
        if args.sanitize:
            command += ["-fsanitize=undefined", "-fno-sanitize-recover=all"]
        print("+", shlex.join(command), flush=True)
        subprocess.run(command, check=True)
        subprocess.run([exe], check=True)
        subprocess.run(["node", str(root / "tests/core_algorithms_diff.cjs"), exe, str(root.parent)], check=True)
        if args.baseline_ref:
            source = subprocess.check_output(
                ["git", "show", f"{args.baseline_ref}:PanelLevi/src/core/Core.cpp"],
                cwd=root.parent, text=True,
            )
            # Compile the actual old pure function bodies, with standard-only
            # declarations instead of Core.h's unavailable Minecraft headers.
            pure = source[source.index("double num("):source.index("int64_t nowMs(")]
            pure += source[source.index("Box makeBox("):source.index("// ---- ActionBar priority queue ----")]
            prefix = r"""
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <iomanip>
#include <iostream>
#include <optional>
#include <regex>
#include <sstream>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>
std::string trim(std::string_view);
double num(std::string_view,double,double=-1e18,double=1e18);
struct Box { double minX,minY,minZ,maxX,maxY,maxZ; };
"""
            probe = r"""
int main() {
    auto floor = parseBox("-0.1 0 0, 0 0 0",false);
    auto flat = parseBox("1 2 3 4",true);
    auto strings = splitList("a;b",',');
    auto b = makeBox(0,0,0,1,1,1);
    std::cout << "{\"numHex\":" << num("0x10",37)
      << ",\"listSemicolon\":[" << std::quoted(strings.at(0)) << "]"
      << ",\"parseBoxFloor\":" << floor->minX
      << ",\"flat\":" << (flat ? "true" : "false")
      << ",\"fill\":" << std::quoted(fillText("{NAME}\\n{unknown}",{{"name","Alex"}}))
      << ",\"matcher\":" << (idMatcher("fire;cactus","minecraft:fire") ? "true" : "false")
      << ",\"durationRound\":" << parseDurationTicks("0.075")
      << ",\"durationInvalid\":" << parseDurationTicks("bad")
      << ",\"format\":" << std::quoted(formatTicks(1))
      << ",\"distance\":" << boxDistance(b,2,2,2) << "}\n";
}
"""
            baseline_cpp = Path(tmp) / "legacy-core.cpp"
            baseline_cpp.write_text(prefix + pure + probe)
            baseline_exe = str(Path(tmp) / "legacy-core-test")
            subprocess.run(compiler + ["-std=c++20", "-O1", str(baseline_cpp), "-o", baseline_exe], check=True)
            # Validate JSON here too so legacy extraction failures are clear.
            json.loads(subprocess.check_output([baseline_exe], text=True))
            subprocess.run(
                ["node", str(root / "tests/core_algorithms_diff.cjs"), baseline_exe, str(root.parent), "--baseline"],
                check=True,
            )
        runtime_test = root / "tests/runtime_state.cpp"
        if runtime_test.exists():
            runtime_exe = str(Path(tmp) / "runtime-state-test")
            runtime_command = compiler + [
                "-std=c++20", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-O1", "-g",
                "-I", str(root / "src"),
                str(runtime_test), "-o", runtime_exe,
            ]
            if args.sanitize:
                runtime_command += ["-fsanitize=undefined", "-fno-sanitize-recover=all"]
            print("+", shlex.join(runtime_command), flush=True)
            subprocess.run(runtime_command, check=True)
            subprocess.run([runtime_exe], check=True)
    print("PASS: portable core C++20 assertions and differential checks", flush=True)


if __name__ == "__main__":
    main()
