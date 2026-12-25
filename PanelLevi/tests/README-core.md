# Portable core algorithm checks

From the repository root:

```sh
python3 PanelLevi/scripts/check-core.py
python3 PanelLevi/scripts/check-core.py --sanitize
python3 PanelLevi/scripts/check-core.py --baseline-ref 67aaa548
```

Requires a C++20 compiler (`g++` by default; set `CXX=clang++` to override),
Python 3 and Node.js. No npm packages, Minecraft, LeviLamina headers, or server
are needed. Builds happen in a temporary directory. The script also compiles
`tests/runtime_state.cpp` when that separately owned runtime test is present.

The C++ assertions exercise every helper in `core/Algorithms.h`, including
nonfinite values, signed zero, huge input, and native-cast safety. The Node
suite evaluates **the repository's actual** `PanelBP/scripts/core.js` and the
`readNum`/`parseLoot` functions from `events.js` with a minimal dimension stub.
It compares deterministic examples and 100 seeded geometry/duration/loot/
enchantment cases. Distances alone allow floating-point rounding tolerance;
strings, diagnostics, fields, and array ordering must match.

`--baseline-ref` additionally extracts and compiles actual legacy pure bodies
from `Core.cpp` at that ref, without its Minecraft dependencies. Ten probes
reproduce old mismatches against the original JS: hexadecimal numeric input,
semicolon lists, negative flooring, flat boxes, placeholders, matcher lists,
duration rounding/invalidity, tick formatting, and the upper-bound +1 shell.

## Portable interface contract

All types live in `panel::core::algo`; the existing `Core.h` interface is not
changed by this module. Wrappers must explicitly adapt `Box` coordinates
(`x1`/`x2`, etc.) and the JS **inner, outer** argument order of `boxInside`.
`parseBox` carries the original error text and a flat flag. `parseDuration`
returns an optional double, distinguishing valid zero from invalid syntax.
`EnchantsResult` and `LootResult` preserve input ordering and parser errors;
the enchant parser deliberately does not validate the runtime registry.

Coordinates and durations use `double`, as JS Number does. There is no
arbitrary coordinate or duration cap: an enormous accepted decimal can be
infinite, matching JS. Before converting to `BlockPos` or a native tick
integer, the runtime adapter **must check finiteness and representable range**.
Only loot/enchant integer fields are narrowed here, after the original JS
clamps (255, 64, or 2147483647).

Two runtime/type adaptations are intentional:

* Inputs and substitution values are C++ strings; JS object/boolean/null/
  undefined-to-string coercion belongs to callers.
* `parsePfdcut` returns a dimension key string rather than a world object.
  A world adapter must resolve it and report `unknown dimension` when the
  server rejects it.

Identifier/keyword lowercasing is ASCII, matching valid Minecraft IDs.
Non-ASCII identifier case mapping (e.g. `Ä` to `ä`, or Kelvin-sign `K` to
`k`) is not implemented. UTF-8 display text is preserved and ECMAScript
Unicode whitespace is recognized by trimming and whitespace separators.
The tests do not claim to verify runtime enchantment application, chest
access, loot rolling, UI/storage, or the Windows LeviLamina build.
