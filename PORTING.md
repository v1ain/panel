# PanelBP → PanelLevi: parity contract and work inventory

This is the foundation contract for the **complete native port**, not a claim that
existing partial C++ implementations are equivalent. The immutable behavioural
reference is [`67aaa54888a295ef534d375db845b06587463fca`](https://github.com/v1ain/panel/tree/67aaa54888a295ef534d375db845b06587463fca)
(2026-12-21), specifically `PanelBP/scripts/main.js` and its eight imported local
modules. Source lines below refer to that commit, never to a guessed C++ match.

The native compatibility target is **Windows x64, C++20, LeviLamina tag 1.0.1,
BDS 1.21.50.10**, as established by that SDK's dependency target. The original
Script API pack targets BDS 1.21.51 (`@minecraft/server` 1.17.0-beta and
`@minecraft/server-ui` 1.3.0); that does **not** change the native SDK target.
Older README/manifest descriptions saying the LL port targets BDS 1.21.51 are
not compatibility proof. Do not silently upgrade the SDK to make an API compile.

## Scope and ownership

Eight module owners work independently; the coordinator alone owns the shared
foundation and integration. Owners may edit their directory, update their own
parity records here, and submit tests belonging to their module. No owner may
edit another owner's implementation or shared files without coordination.

| Owner / source module | Owned native directory | Responsibilities |
| --- | --- | --- |
| Anticheat / `anticheat.js` | `PanelLevi/src/anticheat/` | All source checks, exemptions, settings, enforcement, UI and handlers |
| Combat / `combat.js` | `PanelLevi/src/combat/` | Java mechanics, HeartSteal, Fair PvP, shields and associated UI/handlers |
| Commands / `commands.js` | `PanelLevi/src/commands/` | Custom commands, slash/chat dispatch, Help, RTP and all source menus |
| Economy / `economy.js` | `PanelLevi/src/economy/` | Crafts, shops, inventory/currency rules and source menus/handlers |
| Events / `events.js` | `PanelLevi/src/events/` | Event runtime, manager, schedules, loot, locks, text and UI |
| Structures / `structures.js` | `PanelLevi/src/structures/` | Structures, refresh jobs, chest presets, saved entities and UI |
| World / `world.js` | `PanelLevi/src/world/` | Regions/subregions, zones, borders, AutoMine, resets/rescue and UI |
| Admin / `main.js` | `PanelLevi/src/admin/` | Main/admin UI, settings, items/effects, forms, broadcasts, bans/mutes, dimensions and teleports |
| Coordinator / `core.js` | `PanelLevi/src/core/` | Shared algorithms, state/persistence, forms and native adapters |
| Coordinator / native-only | `src/mod/PanelMod.*`, `src/memory/`, `src/scripting/`, `PanelLevi/xmake.lua`, workflows | Integration, lifecycle order, build, ABI/memory, existing Lua engine and proof |

Paths in the last row are under `PanelLevi/` unless already qualified. The root
workflow directory is coordinator-owned too. The **Lua engine must remain**: it
has no JS counterpart and is not a missing-JS-inventory row. No agent should
remove it to simplify compilation. Files containing ` - Copy` are stale backup
candidates, are not imported by this graph, and are explicitly **not port inputs**.

### Integration conventions

1. Each module exposes public `init` / `shutdown` lifecycle entry points and
   the event handlers it needs. Initialization receives shared dependencies or
   registers callbacks; shutdown unregisters listeners and stops owned jobs.
   No delayed callback may use a player/entity handle after it becomes invalid.
   The coordinator wires order, shared event subscriptions and cross-module calls.
2. Include another module's **public header only**, never its private `.cpp`
   implementation. Avoid copied private state and circular module includes.
   Register shared callbacks for cross-module commands, forms, item creation,
   event text and other dependencies; do not invent replacement shared APIs in
   an owner's directory. Report unresolved contracts to the coordinator.
3. Source JS dynamic-property **keys and exact JSON shapes are authoritative**:
   field names, nesting, list-vs-object, defaults, optional fields, units and
   serialization behaviour all matter. Existing C++-invented types or storage
   keys do not become authoritative because code already uses them. Any storage
   backend adapter must preserve those source-visible semantics. A schema
   conversion needs an explicit reviewed migration, never silent data loss.
4. Preserve owner/admin restrictions, input validation, UI actions and ordering,
   placeholders, matching rules, cooldowns, cancellation, inventory leftovers,
   scoreboard effects and saved-state round trips. Follow source-specific time
   units: game ticks and wall-clock expiry are not interchangeable. A shared
   helper may serve many table rows only if each source behaviour is tested.
5. Runtime form wrappers live in
   `panel::formutil::{SimpleForm, CustomForm, ModalForm}` and retain the same
   native form result types. Busy-form handling retries after **4 ticks**, with
   the source-compatible **150-retry** policy. Do not substitute invented
   response variants. Exact signatures and native item API adapters are
   coordinator-owned and intentionally deferred to the shared API section.
6. Pure, platform-independent algorithms live in **`panel::core::algo`** in
   **`Algorithms.h`**. Keep backward-compatible wrappers in the core public
   header (`core.h` in the planned interface; respect the repository's actual
   header casing when integrating). Do not introduce a second algorithm copy
   in module code or change public includes independently.
7. Implement the imported source behaviour first. **No arbitrary quality-of-life
   changes belong in parity work.** Foundation changes for reliable operation
   (bounded form retries, safe task/listener shutdown, valid handle checks,
   honest failure reporting and correct persistence) are reliability work, not
   permission to redesign menus, permissions, gameplay or schemas. These are
   requirements, not claims that any existing implementation already meets them.

## Shared API and integration record — coordinator only

<!-- SHARED-API:BEGIN -->
**PLACEHOLDER — coordinator fills after combining owner branches.**

Record the exact shared header paths, namespaces, signatures, result types,
callback-registration contracts, lifecycle order, event ownership, persistence
adapter, native item APIs and concrete module integration symbols here. The
conventions above are binding; unstated function signatures are not promised.
No owner should infer an API from this placeholder or edit shared files to fit it.
<!-- SHARED-API:END -->

## How to read and maintain the inventory

Every named source function is listed inline below. The AST-based inventory
includes function declarations; `const`/`let` (and any `var`) bindings initialized
with functions/arrows; logical/conditional fallback function bindings; named
function expressions; and named object callback/method properties. Thus local
helpers are not omitted merely because they are not exported. Nested names are
qualified by their containing function. `callback@line:column` labels identify
anonymous containing scopes; `object@line.property` disambiguates object callback
properties. Lines identify the declaration/function node (a same-line binding
shares that line). Function-expression self-names do not create a second row
when a binding already names the same function.

Comments, strings and anonymous callbacks are **not extra named functions**.
Nevertheless top-level initialization, anonymous subscription/interval/form
callbacks, constants and their side effects are mandatory behavioural scope;
passing the inventory checker alone does not prove they were ported. Module
owners must cover their event and timer paths in tests/smoke evidence too.

- **TODO**: no parity assertion. All initial rows, including core, start here;
  an existing partial C++ implementation is not evidence.
- **IN_PROGRESS**: an owner is implementing/reviewing the mapping.
- **IMPLEMENTED**: concrete C++ symbol recorded; parity evidence still incomplete.
- **VERIFIED**: concrete symbol and reproducible test evidence recorded, reviewed
  against this exact source function. An approved intentional deviation must be
  stated explicitly in the evidence, not hidden by dropping the row.

Use concrete qualified C++ symbols (and file paths for ambiguous overloads).
Evidence should name a reproducible test/case or smoke procedure and its result
at a commit/build, not just say "done". Several JS functions may map to one
native helper; do not delete the individual rows. The coordinator fills core
mappings. Other owners fill only their own module's C++ symbol/status/evidence
cells. Keep the script/function/source-line identities and marker pair intact.

### Inventory totals

| Script | Named functions |
| --- | ---: |
| [`core.js`](PanelBP/scripts/core.js) | 36 |
| [`anticheat.js`](PanelBP/scripts/anticheat.js) | 25 |
| [`combat.js`](PanelBP/scripts/combat.js) | 77 |
| [`commands.js`](PanelBP/scripts/commands.js) | 92 |
| [`economy.js`](PanelBP/scripts/economy.js) | 70 |
| [`events.js`](PanelBP/scripts/events.js) | 98 |
| [`structures.js`](PanelBP/scripts/structures.js) | 91 |
| [`world.js`](PanelBP/scripts/world.js) | 136 |
| [`main.js`](PanelBP/scripts/main.js) | 102 |
| **Total** | **727** |

<!-- PARITY-TABLE:BEGIN -->
| Script | Function | Source line | C++ symbol | Status | Test evidence |
| --- | --- | --- | --- | --- | --- |
| `core.js` | `setBar` | 14 | — | TODO | — |
| `core.js` | `clearBar` | 21 | — | TODO | — |
| `core.js` | `flush` | 26 | — | TODO | — |
| `core.js` | `start` | 53 | — | TODO | — |
| `core.js` | `num` | 66 | — | TODO | — |
| `core.js` | `list` | 67 | — | TODO | — |
| `core.js` | `sleep` | 68 | — | TODO | — |
| `core.js` | `dimKeyOf` | 71 | — | TODO | — |
| `core.js` | `getDim` | 73 | — | TODO | — |
| `core.js` | `makeBox` | 78 | — | TODO | — |
| `core.js` | `parseBox` | 86 | — | TODO | — |
| `core.js` | `boxText` | 95 | — | TODO | — |
| `core.js` | `boxVolume` | 96 | — | TODO | — |
| `core.js` | `inBox` | 97 | — | TODO | — |
| `core.js` | `boxInside` | 98 | — | TODO | — |
| `core.js` | `boxDistance` | 102 | — | TODO | — |
| `core.js` | `fillText` | 111 | — | TODO | — |
| `core.js` | `idMatcher` | 121 | — | TODO | — |
| `core.js` | `parseDuration` | 132 | — | TODO | — |
| `core.js` | `formatTicks` | 139 | — | TODO | — |
| `core.js` | `formatTicks.two` | 142 | — | TODO | — |
| `core.js` | `parseEnchants` | 159 | — | TODO | — |
| `core.js` | `enchType` | 180 | — | TODO | — |
| `core.js` | `enchComp` | 186 | — | TODO | — |
| `core.js` | `maxOf` | 190 | — | TODO | — |
| `core.js` | `applyEnchants` | 195 | — | TODO | — |
| `core.js` | `totalLevel` | 213 | — | TODO | — |
| `core.js` | `enchantText` | 222 | — | TODO | — |
| `core.js` | `checkEnchants` | 231 | — | TODO | — |
| `core.js` | `initEnchants` | 254 | — | TODO | — |
| `core.js` | `buildPairs` | 265 | — | TODO | — |
| `core.js` | `parsePfdcut` | 278 | — | TODO | — |
| `core.js` | `readTemplate` | 295 | — | TODO | — |
| `core.js` | `sameItem` | 312 | — | TODO | — |
| `core.js` | `rollTemplate` | 326 | — | TODO | — |
| `core.js` | `applyPfdcut` | 354 | — | TODO | — |
| `anticheat.js` | `data` | 30 | — | TODO | — |
| `anticheat.js` | `guard` | 36 | — | TODO | — |
| `anticheat.js` | `exemptReason` | 44 | — | TODO | — |
| `anticheat.js` | `active` | 52 | — | TODO | — |
| `anticheat.js` | `flag` | 54 | — | TODO | — |
| `anticheat.js` | `punishing` | 74 | — | TODO | — |
| `anticheat.js` | `setBack` | 76 | — | TODO | — |
| `anticheat.js` | `blockAt` | 82 | — | TODO | — |
| `anticheat.js` | `idAt` | 83 | — | TODO | — |
| `anticheat.js` | `openAir` | 86 | — | TODO | — |
| `anticheat.js` | `checkPlayer` | 98 | — | TODO | — |
| `anticheat.js` | `checkLanding` | 171 | — | TODO | — |
| `anticheat.js` | `onHit` | 180 | — | TODO | — |
| `anticheat.js` | `blockDistance` | 201 | — | TODO | — |
| `anticheat.js` | `onBreakBefore` | 206 | — | TODO | — |
| `anticheat.js` | `onBreakBefore.report` | 211 | — | TODO | — |
| `anticheat.js` | `onPlace` | 222 | — | TODO | — |
| `anticheat.js` | `liveView` | 232 | — | TODO | — |
| `anticheat.js` | `liveView.count` | 235 | — | TODO | — |
| `anticheat.js` | `tick` | 243 | — | TODO | — |
| `anticheat.js` | `save` | 251 | — | TODO | — |
| `anticheat.js` | `openAntiCheatMenu` | 253 | — | TODO | — |
| `anticheat.js` | `editChecks` | 285 | — | TODO | — |
| `anticheat.js` | `editLimits` | 296 | — | TODO | — |
| `anticheat.js` | `initAntiCheat` | 317 | — | TODO | — |
| `combat.js` | `abSet` | 6 | — | TODO | — |
| `combat.js` | `load` | 37 | — | TODO | — |
| `combat.js` | `getCd` | 42 | — | TODO | — |
| `combat.js` | `getSat` | 43 | — | TODO | — |
| `combat.js` | `javamech_num` | 44 | — | TODO | — |
| `combat.js` | `javamech_tokens` | 48 | — | TODO | — |
| `combat.js` | `comp` | 53 | — | TODO | — |
| `combat.js` | `snapshotVitals` | 60 | — | TODO | — |
| `combat.js` | `restoreVitals` | 65 | — | TODO | — |
| `combat.js` | `restoreVitals.put` | 67 | — | TODO | — |
| `combat.js` | `baseSpeed` | 80 | — | TODO | — |
| `combat.js` | `overrides` | 94 | — | TODO | — |
| `combat.js` | `heldSpeed` | 109 | — | TODO | — |
| `combat.js` | `affected` | 125 | — | TODO | — |
| `combat.js` | `bar` | 130 | — | TODO | — |
| `combat.js` | `tickCooldown` | 136 | — | TODO | — |
| `combat.js` | `dbg` | 170 | — | TODO | — |
| `combat.js` | `onHitEntity` | 177 | — | TODO | — |
| `combat.js` | `javamech_onHurt` | 187 | — | TODO | — |
| `combat.js` | `tickSaturationBar` | 238 | — | TODO | — |
| `combat.js` | `tickFoodSnap` | 253 | — | TODO | — |
| `combat.js` | `onEat` | 260 | — | TODO | — |
| `combat.js` | `openJavaMenu` | 290 | — | TODO | — |
| `combat.js` | `openCooldownSettings` | 307 | — | TODO | — |
| `combat.js` | `openSaturationSettings` | 344 | — | TODO | — |
| `combat.js` | `handleJavaEvent` | 373 | — | TODO | — |
| `combat.js` | `handleJavaEvent.toggle` | 378 | — | TODO | — |
| `combat.js` | `initJavaMechanics` | 403 | — | TODO | — |
| `combat.js` | `getCfg` | 471 | — | TODO | — |
| `combat.js` | `fairpvp_num` | 477 | — | TODO | — |
| `combat.js` | `fairpvp_tokens` | 478 | — | TODO | — |
| `combat.js` | `equip` | 492 | — | TODO | — |
| `combat.js` | `stat` | 495 | — | TODO | — |
| `combat.js` | `armorScore` | 502 | — | TODO | — |
| `combat.js` | `weaponScore` | 518 | — | TODO | — |
| `combat.js` | `strength` | 532 | — | TODO | — |
| `combat.js` | `exempt` | 544 | — | TODO | — |
| `combat.js` | `compare` | 547 | — | TODO | — |
| `combat.js` | `isShielded` | 556 | — | TODO | — |
| `combat.js` | `fairpvp_fill` | 563 | — | TODO | — |
| `combat.js` | `fairpvp_onHurt` | 576 | — | TODO | — |
| `combat.js` | `tickShield` | 619 | — | TODO | — |
| `combat.js` | `openFairMenu` | 639 | — | TODO | — |
| `combat.js` | `save` | 664 | — | TODO | — |
| `combat.js` | `showScores` | 669 | — | TODO | — |
| `combat.js` | `openFairSettings` | 680 | — | TODO | — |
| `combat.js` | `handleFairEvent` | 724 | — | TODO | — |
| `combat.js` | `initFairPvp` | 745 | — | TODO | — |
| `combat.js` | `int` | 829 | — | TODO | — |
| `combat.js` | `secs` | 833 | — | TODO | — |
| `combat.js` | `hearts_tokens` | 837 | — | TODO | — |
| `combat.js` | `getHeartConfig` | 841 | — | TODO | — |
| `combat.js` | `saveConfig` | 850 | — | TODO | — |
| `combat.js` | `canDo` | 855 | — | TODO | — |
| `combat.js` | `getHearts` | 860 | — | TODO | — |
| `combat.js` | `effectiveHearts` | 867 | — | TODO | — |
| `combat.js` | `setHearts` | 872 | — | TODO | — |
| `combat.js` | `applyMax` | 881 | — | TODO | — |
| `combat.js` | `checkPack` | 913 | — | TODO | — |
| `combat.js` | `capHealth` | 934 | — | TODO | — |
| `combat.js` | `tickCap` | 947 | — | TODO | — |
| `combat.js` | `tickApply` | 970 | — | TODO | — |
| `combat.js` | `buildHeartItem` | 983 | — | TODO | — |
| `combat.js` | `isHeartItem` | 1002 | — | TODO | — |
| `combat.js` | `stacksFor` | 1010 | — | TODO | — |
| `combat.js` | `hearts_fill` | 1022 | — | TODO | — |
| `combat.js` | `runCommands` | 1028 | — | TODO | — |
| `combat.js` | `cooldownLeft` | 1036 | — | TODO | — |
| `combat.js` | `takeHeart` | 1045 | — | TODO | — |
| `combat.js` | `useHeart` | 1082 | — | TODO | — |
| `combat.js` | `handleDeath` | 1111 | — | TODO | — |
| `combat.js` | `openHeartMenu` | 1182 | — | TODO | — |
| `combat.js` | `openPlayerHearts` | 1215 | — | TODO | — |
| `combat.js` | `openHeartConfig` | 1237 | — | TODO | — |
| `combat.js` | `openKillConfig` | 1306 | — | TODO | — |
| `combat.js` | `handleHeartEvent` | 1362 | — | TODO | — |
| `combat.js` | `initHearts` | 1398 | — | TODO | — |
| `commands.js` | `abSet` | 8 | — | TODO | — |
| `commands.js` | `positive` | 20 | — | TODO | — |
| `commands.js` | `words` | 24 | — | TODO | — |
| `commands.js` | `names` | 27 | — | TODO | — |
| `commands.js` | `normalize` | 31 | — | TODO | — |
| `commands.js` | `loadAll` | 53 | — | TODO | — |
| `commands.js` | `prefixList` | 64 | — | TODO | — |
| `commands.js` | `rebuildCache` | 69 | — | TODO | — |
| `commands.js` | `fill` | 80 | — | TODO | — |
| `commands.js` | `execute` | 92 | — | TODO | — |
| `commands.js` | `setSlashHook` | 112 | — | TODO | — |
| `commands.js` | `runSlashLine` | 114 | — | TODO | — |
| `commands.js` | `finish` | 137 | — | TODO | — |
| `commands.js` | `isCustomCommand` | 142 | — | TODO | — |
| `commands.js` | `matchCustomChat` | 148 | — | TODO | — |
| `commands.js` | `runCustomCommand` | 159 | — | TODO | — |
| `commands.js` | `tickWarmups` | 207 | — | TODO | — |
| `commands.js` | `openCommandsCreator` | 236 | — | TODO | — |
| `commands.js` | `openCommandActions` | 256 | — | TODO | — |
| `commands.js` | `editCommand` | 283 | — | TODO | — |
| `commands.js` | `editCommand.f` | 284 | — | TODO | — |
| `commands.js` | `editCommand.fail` | 309 | — | TODO | — |
| `commands.js` | `initCustomCommands` | 360 | — | TODO | — |
| `commands.js` | `H` | 372 | — | TODO | — |
| `commands.js` | `join` | 373 | — | TODO | — |
| `commands.js` | `pages` | 375 | — | TODO | — |
| `commands.js` | `pages.object@378.body` | 380 | — | TODO | — |
| `commands.js` | `pages.object@423.body` | 425 | — | TODO | — |
| `commands.js` | `pages.object@432.body` | 434 | — | TODO | — |
| `commands.js` | `pages.object@440.body` | 442 | — | TODO | — |
| `commands.js` | `pages.object@464.body` | 466 | — | TODO | — |
| `commands.js` | `pages.object@468.body` | 470 | — | TODO | — |
| `commands.js` | `pages.object@486.body` | 488 | — | TODO | — |
| `commands.js` | `pages.object@508.body` | 510 | — | TODO | — |
| `commands.js` | `pages.object@542.body` | 544 | — | TODO | — |
| `commands.js` | `openHelpMenu` | 565 | — | TODO | — |
| `commands.js` | `openPage` | 577 | — | TODO | — |
| `commands.js` | `initHelp` | 586 | — | TODO | — |
| `commands.js` | `getCfg` | 685 | — | TODO | — |
| `commands.js` | `save` | 698 | — | TODO | — |
| `commands.js` | `getProfiles` | 709 | — | TODO | — |
| `commands.js` | `saveProfiles` | 715 | — | TODO | — |
| `commands.js` | `cfgFor` | 722 | — | TODO | — |
| `commands.js` | `rebuildTriggers` | 737 | — | TODO | — |
| `commands.js` | `rebuildTriggers.add` | 741 | — | TODO | — |
| `commands.js` | `matchRtpChat` | 756 | — | TODO | — |
| `commands.js` | `rtpSlash` | 768 | — | TODO | — |
| `commands.js` | `allowed` | 778 | — | TODO | — |
| `commands.js` | `find` | 779 | — | TODO | — |
| `commands.js` | `send` | 780 | — | TODO | — |
| `commands.js` | `usageCmd` | 782 | — | TODO | — |
| `commands.js` | `parseArgs` | 788 | — | TODO | — |
| `commands.js` | `heightOf` | 805 | — | TODO | — |
| `commands.js` | `resolveArea` | 811 | — | TODO | — |
| `commands.js` | `getBlock` | 829 | — | TODO | — |
| `commands.js` | `isLava` | 830 | — | TODO | — |
| `commands.js` | `isWater` | 831 | — | TODO | — |
| `commands.js` | `checkSpot` | 834 | — | TODO | — |
| `commands.js` | `makeChecker` | 908 | — | TODO | — |
| `commands.js` | `makeChecker.opt` | 910 | — | TODO | — |
| `commands.js` | `scanColumn` | 926 | — | TODO | — |
| `commands.js` | `probe` | 948 | — | TODO | — |
| `commands.js` | `loadColumn` | 954 | — | TODO | — |
| `commands.js` | `dropArea` | 966 | — | TODO | — |
| `commands.js` | `acquire` | 974 | — | TODO | — |
| `commands.js` | `release` | 975 | — | TODO | — |
| `commands.js` | `adjustForPlayers` | 979 | — | TODO | — |
| `commands.js` | `targetDim` | 1008 | — | TODO | — |
| `commands.js` | `placeholders` | 1013 | — | TODO | — |
| `commands.js` | `runLines` | 1019 | — | TODO | — |
| `commands.js` | `afterActions` | 1028 | — | TODO | — |
| `commands.js` | `doRtp` | 1036 | — | TODO | — |
| `commands.js` | `doRtp.P` | 1040 | — | TODO | — |
| `commands.js` | `doRtp.object@1046.add` | 1046 | — | TODO | — |
| `commands.js` | `sendUsage` | 1119 | — | TODO | — |
| `commands.js` | `runRtpCommand` | 1125 | — | TODO | — |
| `commands.js` | `runRtpCommand.P` | 1128 | — | TODO | — |
| `commands.js` | `tickWarmup` | 1161 | — | TODO | — |
| `commands.js` | `openRtpMenu` | 1186 | — | TODO | — |
| `commands.js` | `bad` | 1218 | — | TODO | — |
| `commands.js` | `openCommand` | 1221 | — | TODO | — |
| `commands.js` | `openArea` | 1261 | — | TODO | — |
| `commands.js` | `openSafety` | 1284 | — | TODO | — |
| `commands.js` | `openNearby` | 1326 | — | TODO | — |
| `commands.js` | `openMessages` | 1347 | — | TODO | — |
| `commands.js` | `openProfiles` | 1381 | — | TODO | — |
| `commands.js` | `openProfileActions` | 1397 | — | TODO | — |
| `commands.js` | `editProfile` | 1424 | — | TODO | — |
| `commands.js` | `editProfile.f` | 1425 | — | TODO | — |
| `commands.js` | `editProfile.fail` | 1449 | — | TODO | — |
| `commands.js` | `handleRtpEvent` | 1477 | — | TODO | — |
| `commands.js` | `initRtp` | 1504 | — | TODO | — |
| `economy.js` | `names` | 11 | — | TODO | — |
| `economy.js` | `parseItems` | 16 | — | TODO | — |
| `economy.js` | `prep` | 33 | — | TODO | — |
| `economy.js` | `label` | 41 | — | TODO | — |
| `economy.js` | `crafts_matches` | 50 | — | TODO | — |
| `economy.js` | `countIngredient` | 55 | — | TODO | — |
| `economy.js` | `removeIngredient` | 64 | — | TODO | — |
| `economy.js` | `makeStacks` | 80 | — | TODO | — |
| `economy.js` | `makeStacks.make` | 82 | — | TODO | — |
| `economy.js` | `checkItems` | 94 | — | TODO | — |
| `economy.js` | `crafts_normalize` | 103 | — | TODO | — |
| `economy.js` | `getCraft` | 116 | — | TODO | — |
| `economy.js` | `getAllCrafts` | 122 | — | TODO | — |
| `economy.js` | `canUse` | 130 | — | TODO | — |
| `economy.js` | `fill` | 135 | — | TODO | — |
| `economy.js` | `runCommands` | 141 | — | TODO | — |
| `economy.js` | `tryCraft` | 150 | — | TODO | — |
| `economy.js` | `openCraftMenu` | 187 | — | TODO | — |
| `economy.js` | `openCraftDetail` | 215 | — | TODO | — |
| `economy.js` | `openCraftsMenu` | 254 | — | TODO | — |
| `economy.js` | `openCraftActions` | 273 | — | TODO | — |
| `economy.js` | `editCraft` | 299 | — | TODO | — |
| `economy.js` | `editCraft.f` | 300 | — | TODO | — |
| `economy.js` | `editCraft.fail` | 317 | — | TODO | — |
| `economy.js` | `handleCraftEvent` | 347 | — | TODO | — |
| `economy.js` | `initCrafts` | 369 | — | TODO | — |
| `economy.js` | `shop_normalize` | 414 | — | TODO | — |
| `economy.js` | `getShop` | 423 | — | TODO | — |
| `economy.js` | `saveShop` | 429 | — | TODO | — |
| `economy.js` | `getShops` | 433 | — | TODO | — |
| `economy.js` | `newUid` | 441 | — | TODO | — |
| `economy.js` | `allowed` | 442 | — | TODO | — |
| `economy.js` | `posInt` | 443 | — | TODO | — |
| `economy.js` | `nonNeg` | 444 | — | TODO | — |
| `economy.js` | `pretty` | 447 | — | TODO | — |
| `economy.js` | `resolveItem` | 450 | — | TODO | — |
| `economy.js` | `makeStack` | 461 | — | TODO | — |
| `economy.js` | `shop_matches` | 465 | — | TODO | — |
| `economy.js` | `container` | 472 | — | TODO | — |
| `economy.js` | `countItem` | 474 | — | TODO | — |
| `economy.js` | `removeItem` | 482 | — | TODO | — |
| `economy.js` | `capacity` | 494 | — | TODO | — |
| `economy.js` | `giveItem` | 508 | — | TODO | — |
| `economy.js` | `objectiveOf` | 518 | — | TODO | — |
| `economy.js` | `currencyName` | 526 | — | TODO | — |
| `economy.js` | `balance` | 532 | — | TODO | — |
| `economy.js` | `pay` | 539 | — | TODO | — |
| `economy.js` | `earn` | 547 | — | TODO | — |
| `economy.js` | `limitKey` | 556 | — | TODO | — |
| `economy.js` | `used` | 557 | — | TODO | — |
| `economy.js` | `addUse` | 558 | — | TODO | — |
| `economy.js` | `vars` | 561 | — | TODO | — |
| `economy.js` | `buttonLabel` | 578 | — | TODO | — |
| `economy.js` | `openShop` | 586 | — | TODO | — |
| `economy.js` | `openShop.gp` | 592 | — | TODO | — |
| `economy.js` | `openShop.again` | 605 | — | TODO | — |
| `economy.js` | `runLines` | 615 | — | TODO | — |
| `economy.js` | `trade` | 624 | — | TODO | — |
| `economy.js` | `openShopCreator` | 690 | — | TODO | — |
| `economy.js` | `createShop` | 707 | — | TODO | — |
| `economy.js` | `openShopActions` | 726 | — | TODO | — |
| `economy.js` | `duplicateShop` | 759 | — | TODO | — |
| `economy.js` | `editSettings` | 771 | — | TODO | — |
| `economy.js` | `editMessages` | 804 | — | TODO | — |
| `economy.js` | `openShopButtons` | 827 | — | TODO | — |
| `economy.js` | `editShopButton` | 843 | — | TODO | — |
| `economy.js` | `editShopButton.f` | 847 | — | TODO | — |
| `economy.js` | `editShopButton.again` | 880 | — | TODO | — |
| `economy.js` | `handleShopEvent` | 908 | — | TODO | — |
| `economy.js` | `initShop` | 941 | — | TODO | — |
| `events.js` | `abSet` | 6 | — | TODO | — |
| `events.js` | `fmtTime` | 56 | — | TODO | — |
| `events.js` | `mcClock` | 65 | — | TODO | — |
| `events.js` | `currentMcClock` | 71 | — | TODO | — |
| `events.js` | `updateBars` | 76 | — | TODO | — |
| `events.js` | `lockKey` | 100 | — | TODO | — |
| `events.js` | `getLock` | 105 | — | TODO | — |
| `events.js` | `randInt` | 119 | — | TODO | — |
| `events.js` | `shuffle` | 123 | — | TODO | — |
| `events.js` | `parseVec` | 131 | — | TODO | — |
| `events.js` | `readNum` | 143 | — | TODO | — |
| `events.js` | `getEvent` | 151 | — | TODO | — |
| `events.js` | `getEvents` | 157 | — | TODO | — |
| `events.js` | `parseLoot` | 172 | — | TODO | — |
| `events.js` | `parseStructures` | 222 | — | TODO | — |
| `events.js` | `parseSounds` | 255 | — | TODO | — |
| `events.js` | `playSounds` | 279 | — | TODO | — |
| `events.js` | `facingState` | 302 | — | TODO | — |
| `events.js` | `setBlockSafe` | 318 | — | TODO | — |
| `events.js` | `containerGone` | 328 | — | TODO | — |
| `events.js` | `fullParticleName` | 355 | — | TODO | — |
| `events.js` | `parseParticles` | 363 | — | TODO | — |
| `events.js` | `parseBeams` | 388 | — | TODO | — |
| `events.js` | `parseSize` | 409 | — | TODO | — |
| `events.js` | `containerCenter` | 419 | — | TODO | — |
| `events.js` | `pulseCount` | 426 | — | TODO | — |
| `events.js` | `scatter` | 433 | — | TODO | — |
| `events.js` | `pulseEmitters` | 445 | — | TODO | — |
| `events.js` | `startVisuals` | 485 | — | TODO | — |
| `events.js` | `makeItem` | 535 | — | TODO | — |
| `events.js` | `planStacks` | 543 | — | TODO | — |
| `events.js` | `rollLoot` | 563 | — | TODO | — |
| `events.js` | `collectSpaces` | 597 | — | TODO | — |
| `events.js` | `parseLootSource` | 613 | — | TODO | — |
| `events.js` | `copyLootFrom` | 633 | — | TODO | — |
| `events.js` | `fillContainer` | 686 | — | TODO | — |
| `events.js` | `processExpiry` | 746 | — | TODO | — |
| `events.js` | `fillPlaceholders` | 780 | — | TODO | — |
| `events.js` | `fillEventText` | 837 | — | TODO | — |
| `events.js` | `placeStructures` | 856 | — | TODO | — |
| `events.js` | `placeContainerBlocks` | 876 | — | TODO | — |
| `events.js` | `removeContainer` | 909 | — | TODO | — |
| `events.js` | `activateEvent` | 924 | — | TODO | — |
| `events.js` | `activateEvent.report` | 925 | — | TODO | — |
| `events.js` | `tickNow` | 1054 | — | TODO | — |
| `events.js` | `dimOfInst` | 1055 | — | TODO | — |
| `events.js` | `getActive` | 1057 | — | TODO | — |
| `events.js` | `findActive` | 1062 | — | TODO | — |
| `events.js` | `lockInstance` | 1071 | — | TODO | — |
| `events.js` | `unlockInstance` | 1076 | — | TODO | — |
| `events.js` | `stopVisuals` | 1081 | — | TODO | — |
| `events.js` | `syncVisuals` | 1089 | — | TODO | — |
| `events.js` | `populate` | 1094 | — | TODO | — |
| `events.js` | `populate.go` | 1101 | — | TODO | — |
| `events.js` | `populate.withPfdcut` | 1102 | — | TODO | — |
| `events.js` | `populate.withPfdcut.tryPf` | 1104 | — | TODO | — |
| `events.js` | `endInstance` | 1127 | — | TODO | — |
| `events.js` | `openInstance` | 1139 | — | TODO | — |
| `events.js` | `openNow` | 1147 | — | TODO | — |
| `events.js` | `adjustTimer` | 1160 | — | TODO | — |
| `events.js` | `setLockTime` | 1186 | — | TODO | — |
| `events.js` | `setDisappear` | 1203 | — | TODO | — |
| `events.js` | `setParticles` | 1219 | — | TODO | — |
| `events.js` | `refillInstance` | 1234 | — | TODO | — |
| `events.js` | `processInstances` | 1241 | — | TODO | — |
| `events.js` | `validateEvent` | 1268 | — | TODO | — |
| `events.js` | `validateEvent.checkStructures` | 1308 | — | TODO | — |
| `events.js` | `openEventsMenu` | 1330 | — | TODO | — |
| `events.js` | `openEventActions` | 1359 | — | TODO | — |
| `events.js` | `editEvent` | 1395 | — | TODO | — |
| `events.js` | `initEvents` | 1538 | — | TODO | — |
| `events.js` | `initEvents.denyIfLocked` | 1547 | — | TODO | — |
| `events.js` | `parseSeconds` | 1611 | — | TODO | — |
| `events.js` | `parseScheduleTime` | 1625 | — | TODO | — |
| `events.js` | `fmtSeconds` | 1634 | — | TODO | — |
| `events.js` | `loadSchedules` | 1639 | — | TODO | — |
| `events.js` | `saveSchedules` | 1643 | — | TODO | — |
| `events.js` | `scheduleCount` | 1646 | — | TODO | — |
| `events.js` | `addSchedule` | 1651 | — | TODO | — |
| `events.js` | `describeSchedule` | 1674 | — | TODO | — |
| `events.js` | `fireSchedule` | 1685 | — | TODO | — |
| `events.js` | `tickSchedules` | 1694 | — | TODO | — |
| `events.js` | `statusText` | 1726 | — | TODO | — |
| `events.js` | `detailText` | 1736 | — | TODO | — |
| `events.js` | `openEventManager` | 1755 | — | TODO | — |
| `events.js` | `byUid` | 1776 | — | TODO | — |
| `events.js` | `openInstanceMenu` | 1778 | — | TODO | — |
| `events.js` | `openInstanceMenu.say` | 1801 | — | TODO | — |
| `events.js` | `timeForm` | 1827 | — | TODO | — |
| `events.js` | `lockForm` | 1842 | — | TODO | — |
| `events.js` | `disappearForm` | 1857 | — | TODO | — |
| `events.js` | `particlesForm` | 1872 | — | TODO | — |
| `events.js` | `openScheduleMenu` | 1908 | — | TODO | — |
| `events.js` | `openScheduleForm` | 1924 | — | TODO | — |
| `events.js` | `openScheduleActions` | 1948 | — | TODO | — |
| `events.js` | `handleEventManagerScriptEvent` | 1998 | — | TODO | — |
| `events.js` | `handleEventManagerScriptEvent.say` | 2006 | — | TODO | — |
| `events.js` | `initEventManager` | 2059 | — | TODO | — |
| `structures.js` | `now` | 32 | — | TODO | — |
| `structures.js` | `structures_dimOf` | 33 | — | TODO | — |
| `structures.js` | `dimName` | 34 | — | TODO | — |
| `structures.js` | `structures_floorV` | 35 | — | TODO | — |
| `structures.js` | `sid` | 36 | — | TODO | — |
| `structures.js` | `pcId` | 37 | — | TODO | — |
| `structures.js` | `blockAt` | 39 | — | TODO | — |
| `structures.js` | `containerAt` | 42 | — | TODO | — |
| `structures.js` | `shuffle` | 45 | — | TODO | — |
| `structures.js` | `fmt` | 52 | — | TODO | — |
| `structures.js` | `parseTime` | 59 | — | TODO | — |
| `structures.js` | `timeText` | 67 | — | TODO | — |
| `structures.js` | `parsePos` | 70 | — | TODO | — |
| `structures.js` | `ask` | 97 | — | TODO | — |
| `structures.js` | `structures_sm` | 103 | — | TODO | — |
| `structures.js` | `saveTile` | 107 | — | TODO | — |
| `structures.js` | `placeTile` | 116 | — | TODO | — |
| `structures.js` | `delTile` | 121 | — | TODO | — |
| `structures.js` | `buildTiles` | 123 | — | TODO | — |
| `structures.js` | `tileRange` | 135 | — | TODO | — |
| `structures.js` | `normalize` | 141 | — | TODO | — |
| `structures.js` | `rebuild` | 151 | — | TODO | — |
| `structures.js` | `getS` | 158 | — | TODO | — |
| `structures.js` | `allS` | 159 | — | TODO | — |
| `structures.js` | `putS` | 160 | — | TODO | — |
| `structures.js` | `getPreset` | 168 | — | TODO | — |
| `structures.js` | `allPresets` | 173 | — | TODO | — |
| `structures.js` | `presetList` | 180 | — | TODO | — |
| `structures.js` | `applyPreset` | 187 | — | TODO | — |
| `structures.js` | `applyPreset.finish` | 188 | — | TODO | — |
| `structures.js` | `summarize` | 218 | — | TODO | — |
| `structures.js` | `inside` | 228 | — | TODO | — |
| `structures.js` | `areaLoaded` | 234 | — | TODO | — |
| `structures.js` | `clearArea` | 242 | — | TODO | — |
| `structures.js` | `placeAll` | 252 | — | TODO | — |
| `structures.js` | `placeAll.step` | 256 | — | TODO | — |
| `structures.js` | `makeItem` | 265 | — | TODO | — |
| `structures.js` | `fillChest` | 271 | — | TODO | — |
| `structures.js` | `fillAll` | 332 | — | TODO | — |
| `structures.js` | `refreshOriginal` | 342 | — | TODO | — |
| `structures.js` | `refreshOriginal.rep` | 343 | — | TODO | — |
| `structures.js` | `spawnCopy` | 358 | — | TODO | — |
| `structures.js` | `tickRefresh` | 367 | — | TODO | — |
| `structures.js` | `tickBars` | 391 | — | TODO | — |
| `structures.js` | `openStructuresMenu` | 423 | — | TODO | — |
| `structures.js` | `createStructure` | 443 | — | TODO | — |
| `structures.js` | `createStructure.fail` | 460 | — | TODO | — |
| `structures.js` | `openStructure` | 498 | — | TODO | — |
| `structures.js` | `openStructure.say` | 518 | — | TODO | — |
| `structures.js` | `structures_spawnAt` | 552 | — | TODO | — |
| `structures.js` | `editSettings` | 568 | — | TODO | — |
| `structures.js` | `openChests` | 596 | — | TODO | — |
| `structures.js` | `openChestActions` | 615 | — | TODO | — |
| `structures.js` | `editChest` | 648 | — | TODO | — |
| `structures.js` | `editChest.fail` | 672 | — | TODO | — |
| `structures.js` | `openPresets` | 711 | — | TODO | — |
| `structures.js` | `savePreset` | 728 | — | TODO | — |
| `structures.js` | `savePreset.fail` | 740 | — | TODO | — |
| `structures.js` | `openPreset` | 759 | — | TODO | — |
| `structures.js` | `handleStructEvent` | 784 | — | TODO | — |
| `structures.js` | `handleStructEvent.say` | 791 | — | TODO | — |
| `structures.js` | `initStructures` | 816 | — | TODO | — |
| `structures.js` | `tokens` | 838 | — | TODO | — |
| `structures.js` | `secs` | 841 | — | TODO | — |
| `structures.js` | `structId` | 845 | — | TODO | — |
| `structures.js` | `entities_dimOf` | 846 | — | TODO | — |
| `structures.js` | `getEnt` | 848 | — | TODO | — |
| `structures.js` | `getAll` | 853 | — | TODO | — |
| `structures.js` | `putEnt` | 860 | — | TODO | — |
| `structures.js` | `parseCoords` | 865 | — | TODO | — |
| `structures.js` | `entities_floorV` | 885 | — | TODO | — |
| `structures.js` | `entities_sm` | 887 | — | TODO | — |
| `structures.js` | `describe` | 893 | — | TODO | — |
| `structures.js` | `summaryLine` | 917 | — | TODO | — |
| `structures.js` | `entitiesIn` | 928 | — | TODO | — |
| `structures.js` | `saveStructure` | 937 | — | TODO | — |
| `structures.js` | `placeStructure` | 949 | — | TODO | — |
| `structures.js` | `fill` | 958 | — | TODO | — |
| `structures.js` | `spawnSaved` | 966 | — | TODO | — |
| `structures.js` | `handleEntityEvent` | 1009 | — | TODO | — |
| `structures.js` | `openSavedEntitiesMenu` | 1030 | — | TODO | — |
| `structures.js` | `openEntry` | 1048 | — | TODO | — |
| `structures.js` | `entities_spawnAt` | 1082 | — | TODO | — |
| `structures.js` | `editEntry` | 1104 | — | TODO | — |
| `structures.js` | `saveNew` | 1125 | — | TODO | — |
| `structures.js` | `saveNew.fail` | 1148 | — | TODO | — |
| `structures.js` | `saveNew.clampY` | 1157 | — | TODO | — |
| `structures.js` | `dist` | 1187 | — | TODO | — |
| `structures.js` | `pickAndSave` | 1189 | — | TODO | — |
| `structures.js` | `finishSave` | 1204 | — | TODO | — |
| `structures.js` | `initSavedEntities` | 1234 | — | TODO | — |
| `world.js` | `normProt` | 32 | — | TODO | — |
| `world.js` | `normMsg` | 37 | — | TODO | — |
| `world.js` | `parseNode` | 45 | — | TODO | — |
| `world.js` | `loadRaw` | 69 | — | TODO | — |
| `world.js` | `regions_compile` | 75 | — | TODO | — |
| `world.js` | `regions_reload` | 85 | — | TODO | — |
| `world.js` | `getRegion` | 96 | — | TODO | — |
| `world.js` | `toRaw` | 101 | — | TODO | — |
| `world.js` | `toRaw.node` | 102 | — | TODO | — |
| `world.js` | `saveRegion` | 106 | — | TODO | — |
| `world.js` | `deleteRegion` | 111 | — | TODO | — |
| `world.js` | `isAllowed` | 117 | — | TODO | — |
| `world.js` | `areaAt` | 123 | — | TODO | — |
| `world.js` | `evaluate` | 139 | — | TODO | — |
| `world.js` | `isInsideRegion` | 149 | — | TODO | — |
| `world.js` | `isInsideRegion.guards` | 150 | — | TODO | — |
| `world.js` | `tell` | 157 | — | TODO | — |
| `world.js` | `guardHeld` | 167 | — | TODO | — |
| `world.js` | `isPlacer` | 197 | — | TODO | — |
| `world.js` | `placedRule` | 209 | — | TODO | — |
| `world.js` | `checkBlock` | 221 | — | TODO | — |
| `world.js` | `setCorner` | 232 | — | TODO | — |
| `world.js` | `quickSave` | 238 | — | TODO | — |
| `world.js` | `quickSave.say` | 240 | — | TODO | — |
| `world.js` | `onBreak` | 267 | — | TODO | — |
| `world.js` | `onPlaceBefore` | 281 | — | TODO | — |
| `world.js` | `onInteractBlock` | 290 | — | TODO | — |
| `world.js` | `onInteractEntity` | 329 | — | TODO | — |
| `world.js` | `onPlaceAfter` | 340 | — | TODO | — |
| `world.js` | `onHurt` | 358 | — | TODO | — |
| `world.js` | `parseEffects` | 376 | — | TODO | — |
| `world.js` | `effNode` | 393 | — | TODO | — |
| `world.js` | `nearUnallowed` | 395 | — | TODO | — |
| `world.js` | `tickEffects` | 405 | — | TODO | — |
| `world.js` | `describe` | 445 | — | TODO | — |
| `world.js` | `describe.on` | 446 | — | TODO | — |
| `world.js` | `openRegionsMenu` | 450 | — | TODO | — |
| `world.js` | `openRegionActions` | 476 | — | TODO | — |
| `world.js` | `editRegion` | 510 | — | TODO | — |
| `world.js` | `editRegion.fail` | 525 | — | TODO | — |
| `world.js` | `editProtection` | 548 | — | TODO | — |
| `world.js` | `editProtection.back` | 553 | — | TODO | — |
| `world.js` | `editProtection.msgField` | 555 | — | TODO | — |
| `world.js` | `openSubsMenu` | 590 | — | TODO | — |
| `world.js` | `openSubActions` | 608 | — | TODO | — |
| `world.js` | `editSub` | 637 | — | TODO | — |
| `world.js` | `editSub.fail` | 653 | — | TODO | — |
| `world.js` | `placedSection` | 678 | — | TODO | — |
| `world.js` | `localIndex` | 688 | — | TODO | — |
| `world.js` | `storeSection` | 689 | — | TODO | — |
| `world.js` | `markPlaced` | 691 | — | TODO | — |
| `world.js` | `hasPlaced` | 698 | — | TODO | — |
| `world.js` | `forgetPlaced` | 701 | — | TODO | — |
| `world.js` | `isPlaced` | 721 | — | TODO | — |
| `world.js` | `trackPlaced` | 734 | — | TODO | — |
| `world.js` | `onBroken` | 752 | — | TODO | — |
| `world.js` | `normBorder` | 776 | — | TODO | — |
| `world.js` | `inBorder` | 784 | — | TODO | — |
| `world.js` | `clampInside` | 793 | — | TODO | — |
| `world.js` | `parsePoint` | 809 | — | TODO | — |
| `world.js` | `centreOf` | 814 | — | TODO | — |
| `world.js` | `teleportToCentre` | 819 | — | TODO | — |
| `world.js` | `punish` | 825 | — | TODO | — |
| `world.js` | `enforceBorders` | 859 | — | TODO | — |
| `world.js` | `softWall` | 896 | — | TODO | — |
| `world.js` | `seedMainBorder` | 918 | — | TODO | — |
| `world.js` | `initBorders` | 931 | — | TODO | — |
| `world.js` | `borderText` | 945 | — | TODO | — |
| `world.js` | `editBorder` | 951 | — | TODO | — |
| `world.js` | `editBorderGlobal` | 987 | — | TODO | — |
| `world.js` | `zoneRaw` | 1024 | — | TODO | — |
| `world.js` | `zoneRawAll` | 1029 | — | TODO | — |
| `world.js` | `zoneSave` | 1034 | — | TODO | — |
| `world.js` | `zoneCompile` | 1040 | — | TODO | — |
| `world.js` | `zonesReload` | 1051 | — | TODO | — |
| `world.js` | `zoneAffected` | 1055 | — | TODO | — |
| `world.js` | `zoneVars` | 1061 | — | TODO | — |
| `world.js` | `zoneCmds` | 1065 | — | TODO | — |
| `world.js` | `zoneShow` | 1073 | — | TODO | — |
| `world.js` | `zoneEnter` | 1084 | — | TODO | — |
| `world.js` | `zoneInside` | 1094 | — | TODO | — |
| `world.js` | `zoneLeave` | 1105 | — | TODO | — |
| `world.js` | `zoneStructure` | 1109 | — | TODO | — |
| `world.js` | `zoneParticles` | 1118 | — | TODO | — |
| `world.js` | `tickZones` | 1139 | — | TODO | — |
| `world.js` | `openZonesMenu` | 1171 | — | TODO | — |
| `world.js` | `openZoneMenu` | 1188 | — | TODO | — |
| `world.js` | `editZoneArea` | 1225 | — | TODO | — |
| `world.js` | `editZoneArea.fail` | 1243 | — | TODO | — |
| `world.js` | `editZoneActions` | 1255 | — | TODO | — |
| `world.js` | `editZoneAppear` | 1279 | — | TODO | — |
| `world.js` | `initZones` | 1307 | — | TODO | — |
| `world.js` | `handleRegionEvent` | 1319 | — | TODO | — |
| `world.js` | `initRegions` | 1346 | — | TODO | — |
| `world.js` | `normalize` | 1397 | — | TODO | — |
| `world.js` | `getRaw` | 1431 | — | TODO | — |
| `world.js` | `getAllRaw` | 1437 | — | TODO | — |
| `world.js` | `perm` | 1445 | — | TODO | — |
| `world.js` | `parseBlocks` | 1453 | — | TODO | — |
| `world.js` | `automine_compile` | 1470 | — | TODO | — |
| `world.js` | `automine_reload` | 1495 | — | TODO | — |
| `world.js` | `getState` | 1511 | — | TODO | — |
| `world.js` | `insideZone` | 1521 | — | TODO | — |
| `world.js` | `vars` | 1529 | — | TODO | — |
| `world.js` | `vars.nice` | 1535 | — | TODO | — |
| `world.js` | `playersNear` | 1563 | — | TODO | — |
| `world.js` | `show` | 1576 | — | TODO | — |
| `world.js` | `announce` | 1590 | — | TODO | — |
| `world.js` | `runCommands` | 1600 | — | TODO | — |
| `world.js` | `roll` | 1615 | — | TODO | — |
| `world.js` | `playerBoxes` | 1622 | — | TODO | — |
| `world.js` | `blockedByPlayer` | 1637 | — | TODO | — |
| `world.js` | `placeAt` | 1639 | — | TODO | — |
| `world.js` | `startJob` | 1652 | — | TODO | — |
| `world.js` | `stepJob` | 1658 | — | TODO | — |
| `world.js` | `finishJob` | 1696 | — | TODO | — |
| `world.js` | `blockAt` | 1707 | — | TODO | — |
| `world.js` | `unstick` | 1711 | — | TODO | — |
| `world.js` | `rescuePlayers` | 1735 | — | TODO | — |
| `world.js` | `tick` | 1749 | — | TODO | — |
| `world.js` | `openAutoMineMenu` | 1787 | — | TODO | — |
| `world.js` | `openZoneActions` | 1808 | — | TODO | — |
| `world.js` | `openZoneActions.save` | 1833 | — | TODO | — |
| `world.js` | `showPlaceholders` | 1864 | — | TODO | — |
| `world.js` | `editArea` | 1876 | — | TODO | — |
| `world.js` | `editArea.f` | 1877 | — | TODO | — |
| `world.js` | `editArea.fail` | 1895 | — | TODO | — |
| `world.js` | `openTimingFor` | 1918 | — | TODO | — |
| `world.js` | `editTiming` | 1924 | — | TODO | — |
| `world.js` | `editTiming.fail` | 1945 | — | TODO | — |
| `world.js` | `editSafety` | 1960 | — | TODO | — |
| `world.js` | `editSafety.fail` | 1977 | — | TODO | — |
| `world.js` | `save` | 1990 | — | TODO | — |
| `world.js` | `handleMineEvent` | 1997 | — | TODO | — |
| `world.js` | `handleMineEvent.target` | 2001 | — | TODO | — |
| `world.js` | `initAutoMine` | 2039 | — | TODO | — |
| `main.js` | `abSet` | 12 | — | TODO | — |
| `main.js` | `getSetting` | 56 | — | TODO | — |
| `main.js` | `num` | 61 | — | TODO | — |
| `main.js` | `toTicks` | 66 | — | TODO | — |
| `main.js` | `isOwner` | 70 | — | TODO | — |
| `main.js` | `notifyOwners` | 74 | — | TODO | — |
| `main.js` | `notifyOwnersOnce` | 82 | — | TODO | — |
| `main.js` | `prettyId` | 92 | — | TODO | — |
| `main.js` | `placeholderValue` | 96 | — | TODO | — |
| `main.js` | `placeholderValue.pad` | 98 | — | TODO | — |
| `main.js` | `formatPlaceholders` | 140 | — | TODO | — |
| `main.js` | `parseCoords` | 156 | — | TODO | — |
| `main.js` | `showForm` | 170 | — | TODO | — |
| `main.js` | `confirmDelete` | 187 | — | TODO | — |
| `main.js` | `getItemIdFromStack` | 199 | — | TODO | — |
| `main.js` | `getCustomItemConfig` | 207 | — | TODO | — |
| `main.js` | `buildLore` | 214 | — | TODO | — |
| `main.js` | `applyCustomization` | 230 | — | TODO | — |
| `main.js` | `buildCustomItem` | 251 | — | TODO | — |
| `main.js` | `giveStack` | 258 | — | TODO | — |
| `main.js` | `hasCustomItem` | 271 | — | TODO | — |
| `main.js` | `giveCustomItemToPlayer` | 289 | — | TODO | — |
| `main.js` | `isAlive` | 304 | — | TODO | — |
| `main.js` | `cancelTeleports` | 313 | — | TODO | — |
| `main.js` | `parseTokens` | 327 | — | TODO | — |
| `main.js` | `matchesToken` | 331 | — | TODO | — |
| `main.js` | `matchesList` | 337 | — | TODO | — |
| `main.js` | `anyOnlinePlayerMatches` | 341 | — | TODO | — |
| `main.js` | `parseKillItems` | 345 | — | TODO | — |
| `main.js` | `killItemMaker` | 385 | — | TODO | — |
| `main.js` | `parseKillEffects` | 394 | — | TODO | — |
| `main.js` | `validateKillSettings` | 418 | — | TODO | — |
| `main.js` | `handleKillItems` | 453 | — | TODO | — |
| `main.js` | `runKillEffects` | 482 | — | TODO | — |
| `main.js` | `handlePanelScriptEvent` | 599 | — | TODO | — |
| `main.js` | `handlePanelScriptEvent.owner` | 600 | — | TODO | — |
| `main.js` | `openMenuList` | 628 | — | TODO | — |
| `main.js` | `openMainMenu` | 640 | — | TODO | — |
| `main.js` | `openMainMenu.sub` | 647 | — | TODO | — |
| `main.js` | `openWorldSettingsMenu` | 688 | — | TODO | — |
| `main.js` | `readAutoBroadcast` | 755 | — | TODO | — |
| `main.js` | `runAutoBroadcast` | 766 | — | TODO | — |
| `main.js` | `openBroadcastMenu` | 794 | — | TODO | — |
| `main.js` | `openAutoBroadcastMenu` | 820 | — | TODO | — |
| `main.js` | `openBroadcastSend` | 869 | — | TODO | — |
| `main.js` | `handleEditHeldItem` | 900 | — | TODO | — |
| `main.js` | `openCreateMenu` | 950 | — | TODO | — |
| `main.js` | `openManageMenu` | 1074 | — | TODO | — |
| `main.js` | `getCustomForm` | 1143 | — | TODO | — |
| `main.js` | `saveCustomForm` | 1149 | — | TODO | — |
| `main.js` | `getCustomForms` | 1153 | — | TODO | — |
| `main.js` | `runCommandList` | 1160 | — | TODO | — |
| `main.js` | `openFormCreator` | 1171 | — | TODO | — |
| `main.js` | `createNewForm` | 1188 | — | TODO | — |
| `main.js` | `openFormActions` | 1207 | — | TODO | — |
| `main.js` | `openFormButtons` | 1253 | — | TODO | — |
| `main.js` | `editFormButton` | 1269 | — | TODO | — |
| `main.js` | `openCustomForm` | 1315 | — | TODO | — |
| `main.js` | `openCustomForm.ph` | 1320 | — | TODO | — |
| `main.js` | `processTeleports` | 1570 | — | TODO | — |
| `main.js` | `applyHeldEffects` | 1635 | — | TODO | — |
| `main.js` | `runAutoGive` | 1660 | — | TODO | — |
| `main.js` | `isDimClosed` | 1682 | — | TODO | — |
| `main.js` | `sendToWorldSpawn` | 1686 | — | TODO | — |
| `main.js` | `sendToPlayerSpawn` | 1699 | — | TODO | — |
| `main.js` | `enforceDimensions` | 1709 | — | TODO | — |
| `main.js` | `handleClosedDimensions` | 1725 | — | TODO | — |
| `main.js` | `object@1774.reserved` | 1786 | — | TODO | — |
| `main.js` | `isAdmin` | 1822 | — | TODO | — |
| `main.js` | `alertAdmins` | 1832 | — | TODO | — |
| `main.js` | `loadBans` | 1844 | — | TODO | — |
| `main.js` | `saveBans` | 1850 | — | TODO | — |
| `main.js` | `purgeExpiredBans` | 1854 | — | TODO | — |
| `main.js` | `parseDuration` | 1861 | — | TODO | — |
| `main.js` | `formatDuration` | 1870 | — | TODO | — |
| `main.js` | `banMessage` | 1886 | — | TODO | — |
| `main.js` | `kickPlayer` | 1891 | — | TODO | — |
| `main.js` | `performBan` | 1899 | — | TODO | — |
| `main.js` | `performKick` | 1924 | — | TODO | — |
| `main.js` | `performUnban` | 1938 | — | TODO | — |
| `main.js` | `splitTarget` | 1951 | — | TODO | — |
| `main.js` | `runAdminCommand` | 1961 | — | TODO | — |
| `main.js` | `handleAdminChat` | 1987 | — | TODO | — |
| `main.js` | `handleAdminScriptEvent` | 1996 | — | TODO | — |
| `main.js` | `openAdminMenu` | 2002 | — | TODO | — |
| `main.js` | `openBanForm` | 2034 | — | TODO | — |
| `main.js` | `openKickForm` | 2061 | — | TODO | — |
| `main.js` | `openBanList` | 2081 | — | TODO | — |
| `main.js` | `openBanDetails` | 2099 | — | TODO | — |
| `main.js` | `enforceBans` | 2171 | — | TODO | — |
| `main.js` | `loadMutes` | 2198 | — | TODO | — |
| `main.js` | `saveMutes` | 2204 | — | TODO | — |
| `main.js` | `purgeExpiredMutes` | 2208 | — | TODO | — |
| `main.js` | `findMute` | 2216 | — | TODO | — |
| `main.js` | `isMutedCached` | 2222 | — | TODO | — |
| `main.js` | `muteMessage` | 2226 | — | TODO | — |
| `main.js` | `performMute` | 2233 | — | TODO | — |
| `main.js` | `performUnmute` | 2260 | — | TODO | — |
| `main.js` | `runMuteCommand` | 2275 | — | TODO | — |
| `main.js` | `openMuteForm` | 2295 | — | TODO | — |
| `main.js` | `openMuteList` | 2322 | — | TODO | — |
| `main.js` | `openMuteDetails` | 2340 | — | TODO | — |
<!-- PARITY-TABLE:END -->

## Acceptance gates

Run the portable record gate from any working directory (Python 3.9+; no packages,
Node installation, network, Windows SDK or BDS process required):

```sh
python3 PanelLevi/scripts/check-parity.py
```

It checks all nine source-byte hashes against the immutable baseline, exact
per-module row counts and identity fingerprints, duplicate/missing/extra rows,
source lines, table shape, status vocabulary and required symbol/evidence cells.
A missing row fails immediately with exit 1. It does **not** parse JS with regexes,
trust a count alone, infer mappings or claim semantic equivalence. Source changes
fail closed: consciously review/rebaseline both source and inventory rather than
blindly updating a hash. `--document PATH` supports negative tests of a candidate
document without editing this file.

To independently reproduce the AST inventory, use **Acorn 8.15.0** to emit
ECMAScript 2022 module ASTs with locations, then compare them with the checker.
This optional developer audit needs Node/npm/network; the ordinary gate does not.
Run in the repository root:

```sh
mkdir -p /tmp/panel-parity-ast
for module in core anticheat combat commands economy events structures world main; do
  npx --yes --package=acorn@8.15.0 acorn --ecma2022 --module --locations \
    "PanelBP/scripts/$module.js" > "/tmp/panel-parity-ast/$module.json" || exit 1
done
python3 PanelLevi/scripts/check-parity.py --ast-dir /tmp/panel-parity-ast
```

`extract_inventory` in the checker is the reproducible AST walker used for this
table. The initial manifest was generated from these ASTs, not guessed from
existing C++ names. Its fingerprints pin all identities, not the mutable mapping
or evidence cells. Updating a mapping therefore does not require regeneration.
The checker is record validation, not a C++ compiler, integration test, security
proof or judgement that prose evidence is sufficient.

Before the complete port is accepted:

1. **Inventory completeness:** ordinary checker succeeds; mutation tests show a
   removed/duplicated/renamed/re-lined row and changed source fail. AST re-audit
   agrees on every module, including nested helpers and named properties.
2. **Per-function parity:** every row has its C++ mapping and reproducible evidence;
   `python3 PanelLevi/scripts/check-parity.py --require-complete` succeeds. Initially
   this command is **expected to fail**, because every row is TODO.
3. **Algorithm and persistence correctness:** run portable source-derived fixtures
   for pure logic and the exact dynamic-property keys/JSON shapes; cover defaults,
   invalid input, edge cases and round trips, not just native happy paths.
4. **Native build:** a recorded passing Windows x64 build against **LL 1.0.1 /
   BDS 1.21.50.10**, including all modules and the retained Lua engine. A Linux
   syntax check or a passing record gate is not this proof.
5. **BDS smoke:** run the actual mod on that server/loader target. Exercise owner
   entry, menus/forms including busy retry/cancel, commands/chat/scriptevents,
   relevant gameplay events and timers, persistence reload and clean shutdown.
   Record module-specific paths and failures; compile success alone is not parity.
6. **Integration review:** no private `.cpp` includes, duplicate shared subsystems,
   silent schema changes, dropped anonymous callbacks, unresolved module stubs or
   unrelated QoL additions; confirm callbacks are registered once and cleaned up.

## Build and BDS proof — coordinator only

<!-- PORT-PROOF:BEGIN -->
**PLACEHOLDER — coordinator fills after combining and verifying owner branches.**

- Exact combined commit / build artifact: **not recorded**.
- Windows CI run URL, configuration, pinned SDK/dependency revisions and result:
  **not recorded**.
- Portable algorithm/schema fixture commands and results: **not recorded**.
- Final inventory and `--require-complete` output: **not recorded**.
- LL/BDS runtime versions, install path actually used, world setup, smoke steps,
  per-module results and relevant logs: **not recorded**.
- Reload/shutdown and retained Lua-engine checks: **not recorded**.
- Approved deviations and outstanding limitations: **not recorded**.

No build success, server run or full parity is claimed by this documentation.
<!-- PORT-PROOF:END -->

## Future quality-of-life proposals — outside this port

Keep optional changes separate, after parity and explicit review: menu redesign,
new permissions/commands, altered gameplay/balance, new convenience defaults,
and new persistence schemas or migrations. This list is a boundary, **not an
approved implementation backlog**. Reliability fixes needed to preserve source
behaviour belong to the foundation and must carry their own regression evidence.
