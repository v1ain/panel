#!/usr/bin/env python3
"""Compile/run actual Text.cpp and DynamicProperties.cpp through deterministic seams.

Linux prerequisites: a C++20 compiler and nlohmann-json3-dev (or equivalent headers).
    python3 PanelLevi/tests/test_text_properties.py
Optional: CXX=clang++ and CXXFLAGS='-fsanitize=address,undefined'.
This is NOT a replacement for the Windows/MSVC/LL 1.0.1 native build or BDS tests.
"""

import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile


def main():
    tests = Path(__file__).resolve().parent
    source = tests.parent / "src"
    production = [source / "core/Text.cpp", source / "core/DynamicProperties.cpp"]
    compiler = os.environ.get("CXX", "g++")
    flags = shlex.split(os.environ.get("CXXFLAGS", ""))
    if not shutil.which(compiler):
        sys.exit("C++ compiler missing: install g++/clang++ or set CXX to a C++20 compiler.")
    probe = subprocess.run(
        [compiler, "-std=c++20", *flags, "-x", "c++", "-fsyntax-only", "-"],
        input="#include <nlohmann/json.hpp>\n",
        text=True, capture_output=True,
    )
    if probe.returncode:
        sys.exit(
            "C++20/nlohmann headers unavailable: install nlohmann-json3-dev and a C++20 compiler, "
            "or supply its include path in CXXFLAGS='-I/path/to/include'.\n" + probe.stderr
        )
    with tempfile.TemporaryDirectory(prefix="panel-text-property-") as directory:
        temporary = Path(directory)
        # Shadow only native dependencies; compile the real production adapters.
        native_headers = {"core/Core.h"}
        for path in production:
            native_headers.update(re.findall(r'#include "((?:ll|mc)/[^"]+)"', path.read_text()))
        for header in native_headers:
            path = temporary / header
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('#pragma once\n#include "text_property_native_fakes.h"\n')
        binary = temporary / "text_property_tests"
        command = [
            compiler,
            "-std=c++20", "-Wall", "-Wextra", "-Werror", "-pedantic",
            *flags,
            "-I", str(temporary), "-I", str(tests), "-I", str(source),
            *(str(path) for path in production),
            str(tests / "text_property_tests.cpp"),
            "-o", str(binary),
        ]
        subprocess.run(command, check=True)
        subprocess.run([str(binary)], check=True)


if __name__ == "__main__":
    main()
