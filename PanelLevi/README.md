# PanelLL — LeviLamina C++20 Port (MCBE BDS 1.21.51)

Full architectural port of **Panel** (`PanelBP` by vlain) from Minecraft Bedrock Script API (`@minecraft/server` 1.17.0-beta / `@minecraft/server-ui` 1.3.0) to a native **LeviLamina 1.0.1** C++20 server mod targeting **Bedrock Dedicated Server 1.21.51**.

## Build Requirements
- Windows x64
- Visual Studio 2022 (MSVC with C++20/23 support)
- [xmake](https://xmake.io/) (with `levimc-repo` configured in `xmake.lua`)
- LeviLamina `1.0.1` server SDK (resolved automatically by xmake)

## Build Steps
```powershell
xmake f -y -p windows -a x64 -m release
xmake
```
The compiled mod package is output under `bin/PanelLL/` (`PanelLL.dll` + `manifest.json`). Copy the `PanelLL` folder into your BDS server's `mods/` directory.

## Key Architectural Improvements Over PanelBP
- **No custom `player.json` required**: HeartSteal/Lifesteal modifies player max health directly via the BDS `SharedAttributes::HEALTH` attribute instance instead of hundreds of `hs:hearts_*` component groups.
- **No 32 KB dynamic-property limit**: All configs, bans, mutes, regions, events, shops, crafts, custom commands, structures, and schedules persist in LevelDB via `ll::data::KeyValueDB` under `mods/PanelLL/data/panel_db`.
- **Native coroutine scheduling**: Replaces `system.runInterval` / `system.runTimeout` with LeviLamina 1.0.x coroutines (`ll::coro::keepThis`, `ll::chrono::ticks`, `ll::thread::ServerThreadExecutor`).
- **Native commands & forms**: Uses `ll::command::CommandRegistrar` (`/panel`, `/rtp`, `/help`, `/ban`, `/unban`, `/kick`, `/mute`, `/unmute`, `/shop`, `/craft`, `/events`, `/ac`) plus the `!` chat prefix, and `ll::form::SimpleForm` / `CustomForm` / `ModalForm`.

## Module Map
| Original `PanelBP` File | `PanelLL` C++20 Module | Subsystems |
| --- | --- | --- |
| `scripts/core.js` | `src/core/` | Priority ActionBar queue, `KeyValueDB` store, AABB geometry, placeholders, durations, ID matcher, command runner |
| `scripts/anticheat.js` | `src/anticheat/` | Fly, Speed, Reach, NoFall, FastBreak, FastPlace, Scaffold, Killaura checks, exemptions, setback, VL tracking |
| `scripts/combat.js` + `entities/player.json` | `src/combat/` | Java Combat Cooldown & Saturation, Fair PvP scoring/shields, HeartSteal (native health attribute) |
| `scripts/commands.js` | `src/commands/` | Dynamic custom commands, paginated Help menu, RTP profiles & safe column scanning |
| `scripts/economy.js` | `src/economy/` | Custom Crafts & scoreboard-objective Shops with buy/sell buttons |
| `scripts/events.js` | `src/events/` | Timed Events (loot, locks, expiry, visuals), Event Schedules, Manager UI |
| `scripts/structures.js` | `src/structures/` | Custom Structures (auto-refresh, chest presets, spawn copies) & Saved Entities |
| `scripts/world.js` | `src/world/` | Regions/Sub-regions, World Borders, Zones, AutoMine reset jobs & rescue |
| `scripts/main.js` | `src/admin/` | Main Menu, World Settings, Broadcasts, Custom Items/Effects, Custom Forms, Closed Dimensions, Bans/Mutes/Kicks, Delayed Teleports |

## Notes on Verification
This project was authored against the LeviLamina `1.0.1` (BDS `1.21.51`) C++ API docs. Because this sandbox environment runs Linux without MSVC or the BDS 1.21.51 symbol SDK, run `xmake` on Windows x64 to compile and verify any minor BDS header signature adjustments if your installed LeviLamina patch version differs from `1.0.1`.
