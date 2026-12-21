import { world, system, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { parseLoot, rollLoot } from "./events.js";
import { setBar, applyPfdcut, parsePfdcut } from "./core.js";
import { forgetPlaced } from "./world.js";

// ═════════════════ PART: structures ═════════════════
// Structures: save an area (pos1 / pos2), respawn it by hand or on a timer, and attach chests that refill.
// Chest loot: custom list (same syntax as Events), prefilled chest preset, or a vanilla loot table.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.
//
// Areas are stored with the game's structure system, cut into tiles of max 64x64x64, so any size works.
// The chunks must be loaded for a refresh (a player nearby or a ticking area). If not, it retries every second.

let D = null;
const structures_KEY = "custom_struct_";
const PKEY = "chest_preset_";
const structures_ID_RE = /^[a-z0-9_]+$/;
const TILE = 64;
const MAX_TILES = 64;
const MAX_BLOCKS = 2000000;
const CHEST_BAR_RANGE = 6;
const TABLE_RE = /^[a-zA-Z0-9_\/.\-:]+$/;
const structures_DIMS = ["overworld", "nether", "the_end"];
const MODES = ["Custom loot list", "Prefilled chest preset", "Vanilla loot table", "PFDCUT template (double chest)"];

let cache = new Map(); // id -> structure

// ───────────── helpers ─────────────
// real-time clock, 1 unit = 1 tick (50 ms). world.getAbsoluteTime() follows the day-time counter, so it freezes
// without the daylight cycle and jumps with /time set, which broke the timers.
const now = () => Math.floor(Date.now() / 50);
const structures_dimOf = (n) => world.getDimension(n);
const dimName = (d) => d.id.replace("minecraft:", "");
const structures_floorV = (v) => ({ x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) });
const sid = (id, i) => `ss:${id}_${i}`;
const pcId = (id) => `pc:${id}`;

function blockAt(dim, loc) {
    try { return dim.getBlock(loc) || undefined; } catch (e) { return undefined; }
}
function containerAt(dim, loc) {
    try { return blockAt(dim, loc)?.getComponent("minecraft:inventory")?.container; } catch (e) { return undefined; }
}
function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}
function fmt(ticks) {
    let s = Math.max(0, Math.ceil(ticks / 20));
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); s -= m * 60;
    return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
}
// "30s", "10m", "2h", "1h30m", "90" (seconds). Empty = 0 (off). null = invalid
function parseTime(str) {
    const s = String(str || "").trim().toLowerCase();
    if (!s) return 0;
    const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
    let total = 0, any = false;
    const rest = s.replace(/(\d+(?:\.\d+)?)\s*([smhdw]?)/g, (all, n, u) => { any = true; total += parseFloat(n) * unit[u]; return ""; }).trim();
    return any && !rest ? Math.round(total) : null;
}
const timeText = (sec) => (sec > 0 ? fmt(sec * 20) : "off");

// "10 64 -20", "~ ~1 ~", "look" (the block you look at)
function parsePos(str, player) {
    const t = String(str || "").trim().toLowerCase();
    if (t === "look") {
        try {
            const hit = player.getBlockFromViewDirection({ maxDistance: 16 });
            return hit ? structures_floorV(hit.block.location) : null;
        } catch (e) { return null; }
    }
    const p = t.split(/[\s,]+/).filter(Boolean);
    if (p.length < 3) return null;
    const base = player.location;
    const out = [];
    for (let i = 0; i < 3; i++) {
        const axis = ["x", "y", "z"][i];
        if (p[i].startsWith("~")) {
            const off = p[i].length > 1 ? parseFloat(p[i].slice(1)) : 0;
            if (!Number.isFinite(off)) return null;
            out.push(base[axis] + off);
        } else {
            const n = parseFloat(p[i]);
            if (!Number.isFinite(n)) return null;
            out.push(n);
        }
    }
    return structures_floorV({ x: out[0], y: out[1], z: out[2] });
}

async function ask(player, title, body) {
    const res = await D.showForm(new ActionFormData().title(title).body(body).button("§aYes").button("Cancel"), player);
    return !res.canceled && res.selection === 0;
}

// ───────────── structure tiles (game structure system) ─────────────
function structures_sm() {
    const m = world.structureManager;
    return m && typeof m.createFromWorld === "function" ? m : null;
}
function saveTile(id, dim, a, b, ents) {
    const m = structures_sm();
    if (m) {
        try { m.delete(id); } catch (e) {}
        m.createFromWorld(id, dim, a, b, { includeBlocks: true, includeEntities: !!ents, saveMode: "World" });
        return;
    }
    dim.runCommand(`structure save "${id}" ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} ${!!ents} disk true`);
}
function placeTile(id, dim, at, ents) {
    const m = structures_sm();
    if (m) { m.place(id, dim, at, { includeBlocks: true, includeEntities: !!ents }); return; }
    dim.runCommand(`structure load "${id}" ${at.x} ${at.y} ${at.z} 0_degrees none block_by_block 0 ${!!ents} true`);
}
function delTile(id) { try { structures_sm()?.delete(id); } catch (e) {} }

function buildTiles(id, size) {
    const tiles = [];
    let i = 0;
    for (let x = 0; x < size.x; x += TILE)
        for (let y = 0; y < size.y; y += TILE)
            for (let z = 0; z < size.z; z += TILE)
                tiles.push({
                    sid: sid(id, i++), dx: x, dy: y, dz: z,
                    sx: Math.min(TILE, size.x - x), sy: Math.min(TILE, size.y - y), sz: Math.min(TILE, size.z - z)
                });
    return tiles;
}
const tileRange = (t, origin) => ({
    a: { x: origin.x + t.dx, y: origin.y + t.dy, z: origin.z + t.dz },
    b: { x: origin.x + t.dx + t.sx - 1, y: origin.y + t.dy + t.sy - 1, z: origin.z + t.dz + t.sz - 1 }
});

// ───────────── storage ─────────────
function normalize(s) {
    const o = { chests: [], refresh: 0, showBar: 1, clearEntities: 1, includeEntities: 0, nextRefresh: 0, chestSeq: 0, ...s };
    // timers saved with the old clock are tiny numbers: restart them with the new clock
    const OLD = 1e10;
    if (o.nextRefresh && o.nextRefresh < OLD) o.nextRefresh = o.refresh > 0 ? now() + o.refresh * 20 : 0;
    for (const c of o.chests) {
        if (c.nextRefresh && c.nextRefresh < OLD) c.nextRefresh = c.refresh > 0 ? now() + c.refresh * 20 : 0;
    }
    return o;
}
function rebuild() {
    cache = new Map();
    for (const k of world.getDynamicPropertyIds()) {
        if (!k.startsWith(structures_KEY)) continue;
        try { const s = normalize(JSON.parse(world.getDynamicProperty(k))); cache.set(s.id, s); } catch (e) {}
    }
}
const getS = (id) => cache.get(id) || null;
const allS = () => [...cache.values()].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
function putS(s) {
    const text = JSON.stringify(s);
    if (text.length > 30000) return false;
    world.setDynamicProperty(structures_KEY + s.id, text);
    cache.set(s.id, s);
    return true;
}

function getPreset(id) {
    const raw = world.getDynamicProperty(PKEY + id);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}
function allPresets() {
    return world.getDynamicPropertyIds()
        .filter((k) => k.startsWith(PKEY))
        .map((k) => getPreset(k.slice(PKEY.length)))
        .filter(Boolean)
        .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}
export function presetList() {
    return allPresets().map((p) => ({ id: p.id, name: p.name || p.id }));
}

// ───────────── prefilled chest presets ─────────────
// Places the saved 1x1x1 chest on the target block, copies its items, restores the original block and
// writes the items in. Works for any container and keeps the target's block type and facing.
export function applyPreset(dim, loc, presetId, done, clear = true) {
    const finish = (ok) => { try { if (done) done(ok); } catch (e) {} };
    try {
        if (!getPreset(presetId)) return finish(false);
        const block = blockAt(dim, loc);
        if (!block) return finish(false);
        const perm = block.permutation;
        placeTile(pcId(presetId), dim, loc, false);
        system.runTimeout(() => {
            try {
                const src = containerAt(dim, loc);
                if (!src) return finish(false);
                const items = [];
                for (let i = 0; i < src.size; i++) items.push(src.getItem(i));
                blockAt(dim, loc).setPermutation(perm);
                system.runTimeout(() => {
                    try {
                        const dst = containerAt(dim, loc);
                        if (!dst) return finish(false);
                        for (let i = 0; i < Math.min(items.length, dst.size); i++) {
                            if (clear) dst.setItem(i, items[i]);
                            else if (items[i] && !dst.getItem(i)) dst.setItem(i, items[i]);
                        }
                        finish(true);
                    } catch (e) { finish(false); }
                }, 1);
            } catch (e) { finish(false); }
        }, 2);
    } catch (e) { finish(false); }
}

function summarize(cont) {
    const map = new Map();
    for (let i = 0; i < cont.size; i++) {
        const it = cont.getItem(i);
        if (it) { const k = it.typeId.replace("minecraft:", ""); map.set(k, (map.get(k) || 0) + it.amount); }
    }
    return [...map].slice(0, 40).map(([k, v]) => `${v}x ${k}`);
}

// ───────────── area / chest logic ─────────────
function inside(s, l, pad = 0) {
    return l.x >= s.min.x - pad && l.x < s.min.x + s.size.x + pad &&
        l.y >= s.min.y - pad && l.y < s.min.y + s.size.y + pad &&
        l.z >= s.min.z - pad && l.z < s.min.z + s.size.z + pad;
}

function areaLoaded(s, dim, origin) {
    for (const t of s.tiles) {
        const { a, b } = tileRange(t, origin);
        if (!blockAt(dim, a) || !blockAt(dim, b)) return false;
    }
    return true;
}

function clearArea(dim, origin, size) {
    try {
        for (const e of dim.getEntities({ location: origin, volume: size })) {
            if (e.typeId === "minecraft:player") continue;
            try { e.remove(); } catch (err) {}
        }
    } catch (e) {}
}

// tiles are placed one per tick so a big structure doesn't freeze the server
function placeAll(s, dim, origin, cb) {
    forgetPlaced(dimName(dim), origin, s.size);
    let i = 0;
    let failed = 0;
    const step = () => {
        if (i >= s.tiles.length) { if (cb) cb(failed === 0); return; }
        const t = s.tiles[i++];
        try { placeTile(t.sid, dim, { x: origin.x + t.dx, y: origin.y + t.dy, z: origin.z + t.dz }, !!s.includeEntities); } catch (e) { failed++; }
        system.runTimeout(step, 1);
    };
    step();
}

function makeItem(token, amount) {
    const cfg = !token.includes(":") ? D.getCustomItemConfig(token) : null;
    if (cfg) return D.buildCustomItem(cfg, token, amount);
    return new ItemStack(token.includes(":") ? token.toLowerCase() : `minecraft:${token.toLowerCase()}`, amount);
}

function fillChest(s, c, dim, origin, report) {
    const loc = { x: origin.x + c.rel.x, y: origin.y + c.rel.y, z: origin.z + c.rel.z };
    const name = c.name || c.id;
    const cont = containerAt(dim, loc);
    if (!cont) { report(`§c[Structure ${s.id}] chest "${name}" at ${loc.x} ${loc.y} ${loc.z} is not a container right now.`); return false; }

    if (c.mode === 1) {
        if (!c.preset || !getPreset(c.preset)) { report(`§c[Structure ${s.id}] chest "${name}": the prefilled chest "${c.preset}" doesn't exist.`); return false; }
        applyPreset(dim, loc, c.preset, (ok) => { if (!ok) report(`§c[Structure ${s.id}] chest "${name}": applying the prefilled chest failed.`); }, c.clear !== 0);
        return true;
    }

    if (c.clear !== 0) for (let i = 0; i < cont.size; i++) cont.setItem(i, undefined);

    if (c.clear !== 0) for (let i = 0; i < cont.size; i++) cont.setItem(i, undefined);

    if (c.mode === 3) {
        return applyPfdcut(dim, [cont], c.pfdcut, report, `Structure ${s.id} / ${name} / PFDCUT`);
    }

    if (c.mode === 2) {
        const table = String(c.table || "").trim().replace(/^loot_tables\//, "").replace(/\.json$/, "");
        const before = [];
        for (let i = 0; i < cont.size; i++) before.push(!!cont.getItem(i));
        try { dim.runCommand(`loot insert ${loc.x} ${loc.y} ${loc.z} loot "${table}"`); } catch (e) {
            report(`§c[Structure ${s.id}] chest "${name}": loot table "${table}" failed.`);
            return false;
        }
        // /loot insert fills the first free slots in order: take the new stacks out and put each in a random free slot
        try {
            const free = [];
            const added = [];
            for (let i = 0; i < cont.size; i++) {
                if (before[i]) continue;
                free.push(i);
                const it = cont.getItem(i);
                if (it) { added.push(it.clone()); cont.setItem(i, undefined); }
            }
            shuffle(free);
            for (const it of added) {
                const idx = free.pop();
                if (idx === undefined) break;
                cont.setItem(idx, it);
            }
        } catch (e) {}
        return true;
    }

    const { entries } = parseLoot(c.loot);
    const { stacks } = rollLoot(entries, report);
    const empty = [];
    for (let i = 0; i < cont.size; i++) if (!cont.getItem(i)) empty.push(i);
    shuffle(empty);
    for (const st of stacks) {
        const idx = empty.pop();
        if (idx === undefined) break;
        try { cont.setItem(idx, makeItem(st.id, st.n)); } catch (e) {}
    }
    return true;
}

function fillAll(s, dim, origin, original, report) {
    const t = now();
    for (const c of s.chests) {
        try { fillChest(s, c, dim, origin, report); } catch (e) {}
        if (original && c.refresh > 0) c.nextRefresh = t + c.refresh * 20;
    }
    if (original) putS(s);
}

// restores the structure on the place where it was saved
function refreshOriginal(s, manual, report) {
    const rep = report || ((m) => D.notifyOwners(m));
    const dim = structures_dimOf(s.dim);
    if (!areaLoaded(s, dim, s.min)) {
        if (manual) rep("§cThe area isn't loaded. Go near it (or use a ticking area) and try again.");
        return false;
    }
    const t = now();
    if (s.refresh > 0) s.nextRefresh = t + s.refresh * 20;
    putS(s);
    if (s.clearEntities) clearArea(dim, s.min, s.size);
    placeAll(s, dim, s.min, () => system.runTimeout(() => fillAll(s, dim, s.min, true, rep), 3));
    return true;
}

// spawns a copy somewhere else (chests are filled once, copies do not refresh)
function spawnCopy(s, dimNameStr, origin, report) {
    const dim = structures_dimOf(dimNameStr);
    if (!areaLoaded(s, dim, origin)) { report("§cThe target area isn't loaded. Stand near it first."); return false; }
    if (s.clearEntities) clearArea(dim, origin, s.size);
    placeAll(s, dim, origin, () => system.runTimeout(() => fillAll(s, dim, origin, false, report), 3));
    return true;
}

// ───────────── timers + action bars ─────────────
function tickRefresh() {
    if (cache.size === 0) return;
    const t = now();
    for (const s of cache.values()) {
        try {
            if (s.refresh > 0 && !s.nextRefresh) { s.nextRefresh = t + s.refresh * 20; putS(s); }
            if (s.refresh > 0 && t >= s.nextRefresh) { refreshOriginal(s, false); continue; }

            let dirty = false;
            for (const c of s.chests) {
                if (!(c.refresh > 0)) continue;
                if (!c.nextRefresh) { c.nextRefresh = t + c.refresh * 20; dirty = true; continue; }
                if (t < c.nextRefresh) continue;
                const dim = structures_dimOf(s.dim);
                if (!blockAt(dim, { x: s.min.x + c.rel.x, y: s.min.y + c.rel.y, z: s.min.z + c.rel.z })) continue; // unloaded, retry
                c.nextRefresh = t + c.refresh * 20;
                dirty = true;
                fillChest(s, c, dim, s.min, (m) => D.notifyOwners(m));
            }
            if (dirty) putS(s);
        } catch (e) {}
    }
}

function tickBars() {
    if (cache.size === 0) return;
    const t = now();
    for (const p of world.getAllPlayers()) {
        try {
            const l = p.location;
            const pd = dimName(p.dimension);

            for (const s of cache.values()) {
                if (s.dim !== pd || !s.showBar || !(s.refresh > 0) || !inside(s, l)) continue;
                setBar(p, "struct", `§6[${s.name || s.id}] §7Refresh in: §f${fmt(s.nextRefresh - t)}`, 2, 14);
                break;
            }

            let best = null;
            let bestD = CHEST_BAR_RANGE;
            for (const s of cache.values()) {
                if (s.dim !== pd) continue;
                for (const c of s.chests) {
                    if (!c.showBar) continue;
                    const next = c.refresh > 0 ? c.nextRefresh : s.refresh > 0 ? s.nextRefresh : 0;
                    if (!next) continue;
                    const d = Math.hypot(l.x - (s.min.x + c.rel.x + 0.5), l.y - (s.min.y + c.rel.y + 0.5), l.z - (s.min.z + c.rel.z + 0.5));
                    if (d < bestD) { bestD = d; best = { c, next }; }
                }
            }
            if (best) setBar(p, "chest", `§e[${best.c.name || best.c.id}] §7Chest refreshes in: §f${fmt(best.next - t)}`, 2, 14);
        } catch (e) {}
    }
}

// ───────────── menus ─────────────
export async function openStructuresMenu(player) {
    if (!D.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const list = allS();
    const form = new ActionFormData()
        .title("Structures")
        .body(`${list.length ? "Select a structure or create a new one." : "No structures yet."}\n§7/scriptevent struct:spawn <id> [x y z] | struct:refresh <id>`)
        .button("§a+ Create Structure (pos1 / pos2)")
        .button(`§6Prefilled chests (${allPresets().length})`);
    for (const s of list) form.button(`${s.name || s.id}\n§8${s.size.x}x${s.size.y}x${s.size.z} | refresh ${timeText(s.refresh)} | ${s.chests.length} chests`);
    form.button("§c<- Back");

    const res = await D.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return createStructure(player);
    if (res.selection === 1) return openPresets(player);
    if (res.selection === list.length + 2) return D.openMainMenu(player);
    const s = list[res.selection - 2];
    if (s) openStructure(player, s.id);
}

async function createStructure(player) {
    const res = await D.showForm(
        new ModalFormData()
            .title("New Structure")
            .textField("Structure ID (lowercase letters, numbers, _)", "arena", "")
            .textField("Name. Empty = the ID", "§bArena", "")
            .textField("Pos 1: x y z, ~ ~ ~ (your position) or 'look' (block you look at)", "~ ~ ~", "~ ~ ~")
            .textField("Pos 2: x y z, ~ ~ ~ or 'look'", "~20 ~10 ~20", "")
            .textField("Refresh time: 30s, 10m, 2h, 1h30m. Empty = no auto refresh", "30m", "")
            .toggle("Also save mobs/entities inside", false)
            .toggle("Remove mobs and dropped items in the area before each refresh", true)
            .toggle("Show \"Refresh in\" action bar inside the structure", true),
        player
    );
    if (res.canceled) return openStructuresMenu(player);

    const [rawId, name, a, b, time, ents, clearEnts, showBar] = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); };
    const id = rawId.trim().toLowerCase();
    if (!structures_ID_RE.test(id)) return fail("Invalid ID! Use lowercase letters, numbers and _ only.");
    if (getS(id)) return fail("A structure with that ID already exists.");
    const p1 = parsePos(a, player), p2 = parsePos(b, player);
    if (!p1 || !p2) return fail("Pos 1 and Pos 2 must be x y z, ~ ~ ~ or 'look' (look at a block within 16 blocks).");
    const refresh = parseTime(time);
    if (refresh === null) return fail("Refresh time must look like 30s, 10m, 2h or 1h30m (or empty).");

    const min = { x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y), z: Math.min(p1.z, p2.z) };
    const max = { x: Math.max(p1.x, p2.x), y: Math.max(p1.y, p2.y), z: Math.max(p1.z, p2.z) };
    const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
    if (min.y < -64 || max.y > 319) return fail("The area is outside the world height (-64 to 319).");
    if (size.x * size.y * size.z > MAX_BLOCKS) return fail(`The area is too big (max ${MAX_BLOCKS} blocks).`);
    const tiles = buildTiles(id, size);
    if (tiles.length > MAX_TILES) return fail("The area is too big.");

    const dim = player.dimension;
    try {
        for (const t of tiles) {
            const { a: ta, b: tb } = tileRange(t, min);
            saveTile(t.sid, dim, ta, tb, !!ents);
        }
    } catch (e) {
        for (const t of tiles) delTile(t.sid);
        D.notifyOwners(`§c[Structures] save failed: ${String(e).slice(0, 120)}`);
        return fail("Saving failed. The whole area must be in loaded chunks (stand near it).");
    }

    putS(normalize({
        id, name: name.trim(), dim: dimName(dim), min, size, tiles,
        refresh, nextRefresh: refresh ? now() + refresh * 20 : 0,
        includeEntities: ents ? 1 : 0, clearEntities: clearEnts ? 1 : 0, showBar: showBar ? 1 : 0, chests: []
    }));
    player.sendMessage(`§aStructure '${id}' saved (${size.x}x${size.y}x${size.z}, ${tiles.length} tile${tiles.length === 1 ? "" : "s"}).`);
    openStructure(player, id);
}

async function openStructure(player, id) {
    const s = getS(id);
    if (!s) return openStructuresMenu(player);

    const next = s.refresh > 0 ? fmt(s.nextRefresh - now()) : "-";
    const res = await D.showForm(
        new ActionFormData()
            .title(s.name || s.id)
            .body(`ID: ${s.id}\nPlace: ${s.min.x} ${s.min.y} ${s.min.z} (${s.dim})\nSize: ${s.size.x}x${s.size.y}x${s.size.z}\nRefresh: ${timeText(s.refresh)} | next in: ${next}\nChests: ${s.chests.length}\nEntities saved: ${s.includeEntities ? "yes" : "no"}`)
            .button("§aSpawn / restore on its place now")
            .button("Spawn here (my position)")
            .button("Spawn at coordinates...")
            .button("Settings (refresh time, action bar...)")
            .button(`Connected chests (${s.chests.length})`)
            .button("Re-save from the world")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    const say = (m) => player.sendMessage(m);

    if (res.selection === 0) {
        if (refreshOriginal(s, true, say)) say("§aRestoring the structure...");
        return openStructure(player, id);
    }
    if (res.selection === 1) {
        const l = structures_floorV(player.location);
        const origin = { x: l.x - Math.floor(s.size.x / 2), y: l.y, z: l.z - Math.floor(s.size.z / 2) };
        if (spawnCopy(s, dimName(player.dimension), origin, say)) say("§aSpawning here...");
        return openStructure(player, id);
    }
    if (res.selection === 2) return structures_spawnAt(player, s);
    if (res.selection === 3) return editSettings(player, s);
    if (res.selection === 4) return openChests(player, id);
    if (res.selection === 5) {
        if (!(await ask(player, "Re-save", "Overwrite the saved snapshot with what is in the world right now?"))) return openStructure(player, id);
        const dim = structures_dimOf(s.dim);
        try {
            for (const t of s.tiles) { const { a, b } = tileRange(t, s.min); saveTile(t.sid, dim, a, b, !!s.includeEntities); }
            say("§aSnapshot updated.");
        } catch (e) { say("§cSaving failed. The whole area must be loaded."); }
        return openStructure(player, id);
    }
    if (res.selection === 6) {
        if (!(await D.confirmDelete(player, `structure "${s.id}"`))) return openStructure(player, id);
        for (const t of s.tiles) delTile(t.sid);
        world.setDynamicProperty(structures_KEY + s.id, undefined);
        cache.delete(s.id);
        say(`§cStructure '${s.id}' deleted.`);
    }
    openStructuresMenu(player);
}

async function structures_spawnAt(player, s) {
    const res = await D.showForm(
        new ModalFormData()
            .title("Spawn at coordinates")
            .textField("Lowest corner: x y z, ~ ~ ~ (you) or 'look'", "100 64 -200", "~ ~ ~")
            .dropdown("Dimension", ["Same as me", "Overworld", "Nether", "The End"], 0),
        player
    );
    if (res.canceled) return openStructure(player, s.id);
    const at = parsePos(res.formValues[0], player);
    if (!at) { player.sendMessage("§cBad coordinates."); return structures_spawnAt(player, s); }
    const d = res.formValues[1] === 0 ? dimName(player.dimension) : structures_DIMS[res.formValues[1] - 1];
    if (spawnCopy(s, d, at, (m) => player.sendMessage(m))) player.sendMessage("§aSpawning...");
    openStructure(player, s.id);
}

async function editSettings(player, s) {
    const res = await D.showForm(
        new ModalFormData()
            .title("Structure settings")
            .textField("Name", "Arena", s.name || "")
            .textField("Refresh time: 30s, 10m, 2h, 1h30m. Empty = off", "30m", s.refresh ? `${s.refresh}s` : "")
            .toggle("Show \"Refresh in\" action bar inside the structure", !!s.showBar)
            .toggle("Remove mobs and dropped items before each refresh", !!s.clearEntities)
            .toggle("Restart the timer now", false),
        player
    );
    if (res.canceled) return openStructure(player, s.id);
    const [name, time, showBar, clearEnts, restart] = res.formValues;
    const refresh = parseTime(time);
    if (refresh === null) { player.sendMessage("§cRefresh time must look like 30s, 10m, 2h or 1h30m (or empty)."); return editSettings(player, s); }
    const changed = refresh !== s.refresh;
    s.name = name.trim();
    s.refresh = refresh;
    s.showBar = showBar ? 1 : 0;
    s.clearEntities = clearEnts ? 1 : 0;
    if (refresh === 0) s.nextRefresh = 0;
    else if (changed || restart || !s.nextRefresh) s.nextRefresh = now() + refresh * 20;
    putS(s);
    player.sendMessage("§aSettings saved.");
    openStructure(player, s.id);
}

// ───────────── connected chests ─────────────
async function openChests(player, id) {
    const s = getS(id);
    if (!s) return openStructuresMenu(player);

    const form = new ActionFormData()
        .title(`Chests: ${s.name || s.id}`)
        .body(s.chests.length ? "Select a chest. They are refilled whenever the structure refreshes, or on their own timer." : "No chests connected yet. Build the structure with its chests first, then add them here.")
        .button("§a+ Add chest");
    for (const c of s.chests) form.button(`${c.name || c.id}\n§8${MODES[c.mode]} | ${c.refresh ? "every " + timeText(c.refresh) : "with structure"}`);
    form.button("<- Back");

    const res = await D.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editChest(player, s, null);
    if (res.selection === s.chests.length + 1) return openStructure(player, id);
    const c = s.chests[res.selection - 1];
    if (c) openChestActions(player, id, c.id);
}

async function openChestActions(player, sidv, cid) {
    const s = getS(sidv);
    const c = s && s.chests.find((x) => x.id === cid);
    if (!c) return openChests(player, sidv);

    const src = c.mode === 0 ? c.loot || "empty" : c.mode === 1 ? `prefilled "${c.preset}"` : c.mode === 3 ? `PFDCUT ${c.pfdcut}` : `table "${c.table}"`;
    const res = await D.showForm(
        new ActionFormData()
            .title(c.name || c.id)
            .body(`Position: ${s.min.x + c.rel.x} ${s.min.y + c.rel.y} ${s.min.z + c.rel.z}\nLoot: ${MODES[c.mode]}\n${src}\nRefresh: ${c.refresh ? timeText(c.refresh) : "with the structure"}\nClears first: ${c.clear !== 0 ? "yes" : "no"} | Action bar: ${c.showBar ? "yes" : "no"}`)
            .button("Edit")
            .button("§aFill now")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) return editChest(player, s, c);
    if (res.selection === 1) {
        const dim = structures_dimOf(s.dim);
        if (fillChest(s, c, dim, s.min, (m) => player.sendMessage(m))) player.sendMessage("§aChest filled.");
        return openChestActions(player, sidv, cid);
    }
    if (res.selection === 2) {
        if (!(await D.confirmDelete(player, `chest "${c.name || c.id}"`))) return openChestActions(player, sidv, cid);
        s.chests = s.chests.filter((x) => x.id !== cid);
        putS(s);
        player.sendMessage("§cChest removed.");
    }
    openChests(player, sidv);
}

async function editChest(player, s, ex) {
    const presets = allPresets();
    const presetNames = ["-- none --", ...presets.map((p) => p.name || p.id)];
    const presetIdx = ex && ex.preset ? Math.max(0, presets.findIndex((p) => p.id === ex.preset) + 1) : 0;
    const posDefault = ex ? `${s.min.x + ex.rel.x} ${s.min.y + ex.rel.y} ${s.min.z + ex.rel.z}` : "look";

    const res = await D.showForm(
        new ModalFormData()
            .title(ex ? "Edit chest" : "Add chest")
            .textField("Name shown in the action bar. Empty = automatic", "Treasure chest", ex ? ex.name || "" : "")
            .textField("Chest position: 'look' (block you look at), x y z or ~ ~ ~", "look", posDefault)
            .dropdown("Loot source", MODES, ex ? ex.mode : 0)
            .textField("Custom loot: item,count,chance%,split%,parts ; next item (item = vanilla id or Item Giver ID)", "diamond,1-3,25;433,1,100", ex ? ex.loot || "" : "")
            .dropdown("Prefilled chest (when the source is 'Prefilled chest preset')", presetNames, presetIdx)
            .textField("Vanilla loot table (when the source is 'Vanilla loot table')", "chests/simple_dungeon", ex ? ex.table || "" : "")
            .textField("PFDCUT template double chest (when the source is 'PFDCUT'): x1 y1 z1, x2 y2 z2 (optional dimension at the end)", "100 64 -200, 101 64 -200", ex ? ex.pfdcut || "" : "")
            .textField("Chest refresh time: 30s, 10m, 2h. Empty = only when the structure refreshes", "10m", ex && ex.refresh ? `${ex.refresh}s` : "")
            .toggle("Empty the chest before filling", ex ? ex.clear !== 0 : true)
            .toggle("Show action bar when someone is near this chest", ex ? !!ex.showBar : true),
        player
    );
    if (res.canceled) return openChests(player, s.id);

    const [name, posText, mode, loot, presetSel, table, pfdcutRaw, time, clear, showBar] = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); };
    const abs = parsePos(posText, player);
    if (!abs) return fail("Bad position. Use 'look' while looking at the chest, or x y z.");
    if (!inside(s, abs)) return fail("That position is outside the structure.");
    if (!containerAt(structures_dimOf(s.dim), abs)) return fail("There is no container (chest, barrel...) at that position right now. Spawn the structure first.");
    const rel = { x: abs.x - s.min.x, y: abs.y - s.min.y, z: abs.z - s.min.z };
    if (s.chests.some((c) => (!ex || c.id !== ex.id) && c.rel.x === rel.x && c.rel.y === rel.y && c.rel.z === rel.z)) return fail("A chest is already connected at that position.");

    const refresh = parseTime(time);
    if (refresh === null) return fail("Refresh time must look like 30s, 10m, 2h (or empty).");

    let preset = "";
    if (mode === 0) {
        const { entries, errors } = parseLoot(loot);
        if (errors.length) return fail(errors.join("\n"));
        if (entries.length === 0) return fail("Custom loot is empty.");
    } else if (mode === 1) {
        if (presetSel === 0) return fail("Choose a prefilled chest (create them in Structures > Prefilled chests).");
        preset = presets[presetSel - 1].id;
    } else if (mode === 3) {
        const pf = parsePfdcut(pfdcutRaw, structures_dimOf(s.dim));
        if (pf.empty || pf.err) return fail(`PFDCUT coordinates: ${pf.err || "empty"}. Use x1 y1 z1, x2 y2 z2.`);
    } else if (!TABLE_RE.test(table.trim())) {
        return fail("Enter a loot table like chests/simple_dungeon.");
    }

    const chest = {
        id: ex ? ex.id : `c${(s.chestSeq = (s.chestSeq || 0) + 1)}`,
        name: name.trim(), rel, mode, loot: loot.trim(), preset, table: table.trim(), pfdcut: String(pfdcutRaw || "").trim(),
        refresh, nextRefresh: refresh ? now() + refresh * 20 : 0,
        clear: clear ? 1 : 0, showBar: showBar ? 1 : 0
    };
    s.chests = ex ? s.chests.map((c) => (c.id === ex.id ? chest : c)) : [...s.chests, chest];
    if (!putS(s)) return fail("Too much data to save, shorten the loot lists.");
    player.sendMessage(`§aChest saved. It will be filled on the next refresh (or use 'Fill now').`);
    openChests(player, s.id);
}

// ───────────── prefilled chests ─────────────
async function openPresets(player) {
    const list = allPresets();
    const form = new ActionFormData()
        .title("Prefilled chests")
        .body("Save a chest with its items as a preset. Use it in structure chests and in Events.")
        .button("§a+ Save a chest as preset");
    for (const p of list) form.button(`${p.name || p.id}\n§8${p.id} | ${p.type}`);
    form.button("§c<- Back");

    const res = await D.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return savePreset(player, null);
    if (res.selection === list.length + 1) return openStructuresMenu(player);
    const p = list[res.selection - 1];
    if (p) openPreset(player, p.id);
}

async function savePreset(player, ex) {
    const res = await D.showForm(
        new ModalFormData()
            .title(ex ? "Update preset" : "Save chest as preset")
            .textField("Preset ID (lowercase letters, numbers, _)", "starter_loot", ex ? ex.id : "")
            .textField("Name. Empty = the ID", "Starter loot", ex ? ex.name || "" : "")
            .textField("Chest position: 'look' (block you look at), x y z or ~ ~ ~", "look", "look"),
        player
    );
    if (res.canceled) return ex ? openPreset(player, ex.id) : openPresets(player);

    const [rawId, name, posText] = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); };
    const id = rawId.trim().toLowerCase();
    if (!structures_ID_RE.test(id)) return fail("Invalid ID! Use lowercase letters, numbers and _ only.");
    if ((!ex || ex.id !== id) && getPreset(id)) return fail("A preset with that ID already exists.");
    const pos = parsePos(posText, player);
    if (!pos) return fail("Bad position. Use 'look' while looking at the chest.");

    const dim = player.dimension;
    const block = blockAt(dim, pos);
    const cont = containerAt(dim, pos);
    if (!block || !cont) return fail("There is no container at that position.");
    try { saveTile(pcId(id), dim, pos, pos, false); } catch (e) { return fail("Saving failed. The chest must be in a loaded chunk."); }

    if (ex && ex.id !== id) { delTile(pcId(ex.id)); world.setDynamicProperty(PKEY + ex.id, undefined); }
    world.setDynamicProperty(PKEY + id, JSON.stringify({ id, name: name.trim(), type: block.typeId.replace("minecraft:", ""), items: summarize(cont) }));
    player.sendMessage(`§aPreset '${id}' saved.`);
    openPresets(player);
}

async function openPreset(player, id) {
    const p = getPreset(id);
    if (!p) return openPresets(player);

    const res = await D.showForm(
        new ActionFormData()
            .title(p.name || p.id)
            .body(`ID: ${p.id} | ${p.type}\n\n${p.items.length ? p.items.join("\n") : "Empty"}`)
            .button("Update from a chest")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    if (res.selection === 0) return savePreset(player, p);
    if (res.selection === 1) {
        if (!(await D.confirmDelete(player, `prefilled chest "${p.id}"`))) return openPreset(player, id);
        delTile(pcId(p.id));
        world.setDynamicProperty(PKEY + p.id, undefined);
        player.sendMessage(`§cPreset '${p.id}' deleted.`);
    }
    openPresets(player);
}

// /scriptevent struct:menu | struct:spawn <id> [x y z] [dimension] | struct:refresh <id>
export function handleStructEvent(sender, event) {
    const sub = event.id.slice("struct:".length);
    if (sub === "menu") return openStructuresMenu(sender);

    const parts = String(event.message || "").trim().split(/\s+/).filter(Boolean);
    const s = getS((parts[0] || "").toLowerCase());
    if (!s) { sender.sendMessage("§cUnknown structure."); return; }
    const say = (m) => sender.sendMessage(m);

    if (sub === "save") {
        if (!D.isOwner(sender)) { say("§cYou don't have permission."); return; }
        const dim = structures_dimOf(s.dim);
        if (!areaLoaded(s, dim, s.min)) { say("§cThe area isn't loaded. Stand near it first."); return; }
        try {
            for (const t of s.tiles) { const { a, b } = tileRange(t, s.min); saveTile(t.sid, dim, a, b, !!s.includeEntities); }
            say(`§aStructure '${s.id}' overwritten with what is in the world now.`);
        } catch (e) { say("§cSaving failed. The whole area must be loaded."); }
        return;
    }
    if (sub === "refresh") { if (refreshOriginal(s, true, say)) say("§aRestoring the structure..."); return; }
    if (sub === "spawn") {
        if (parts.length >= 4) {
            const at = parsePos(parts.slice(1, 4).join(" "), sender);
            if (!at) { say("§cBad coordinates."); return; }
            const d = parts[4] && structures_DIMS.includes(parts[4]) ? parts[4] : dimName(sender.dimension);
            if (spawnCopy(s, d, at, say)) say("§aSpawning...");
        } else if (refreshOriginal(s, true, say)) say("§aRestoring the structure...");
        return;
    }
    say("§cUse struct:menu, struct:spawn <id> [x y z] or struct:refresh <id>.");
}

export function initStructures(d) {
    D = d;
    system.run(rebuild);
    system.runInterval(tickRefresh, 20);
    system.runInterval(tickBars, 10);
}

// ═════════════════ PART: entities ═════════════════
// Saved Entities: save mobs with ALL their data (NBT, armor, items, variants, name, effects...) and spawn them anywhere.
// The script API cannot read raw NBT, so the entities are stored with the game's own structure system
// (entities only, no blocks). That keeps every bit of NBT. The readable summary is just for the menus.
// Target: Minecraft Bedrock 1.21.51.

let deps = null;
const entities_KEY = "saved_entity_";
const entities_ID_RE = /^[a-z0-9_]+$/;
const lastSpawn = new Map();
const entities_DIMS = ["overworld", "nether", "the_end"];
const ROTATIONS = ["None", "Rotate90", "Rotate180", "Rotate270"];
const ROT_CMD = ["0_degrees", "90_degrees", "180_degrees", "270_degrees"];

// ───────────── helpers ─────────────
function tokens(str) {
    return String(str || "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
}
function secs(v) {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
const structId = (id) => `se:${id}`;
const entities_dimOf = (name) => world.getDimension(name);

function getEnt(id) {
    const raw = world.getDynamicProperty(entities_KEY + id);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}
function getAll() {
    return world.getDynamicPropertyIds()
        .filter((k) => k.startsWith(entities_KEY))
        .map((k) => getEnt(k.slice(entities_KEY.length)))
        .filter(Boolean)
        .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}
function putEnt(e) {
    world.setDynamicProperty(entities_KEY + e.id, JSON.stringify(e));
}

// "10 64 -20", "~ ~1 ~", "~5 ~ ~-3" (relative to base)
function parseCoords(str, base) {
    const p = String(str || "").trim().split(/[\s,]+/).filter(Boolean);
    if (p.length < 3) return null;
    const out = [];
    for (let i = 0; i < 3; i++) {
        const axis = ["x", "y", "z"][i];
        const t = p[i];
        if (t.startsWith("~")) {
            const off = t.length > 1 ? parseFloat(t.slice(1)) : 0;
            if (!Number.isFinite(off)) return null;
            out.push(base[axis] + off);
        } else {
            const n = parseFloat(t);
            if (!Number.isFinite(n)) return null;
            out.push(n);
        }
    }
    return { x: out[0], y: out[1], z: out[2] };
}

const entities_floorV = (v) => ({ x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) });

function entities_sm() {
    const m = world.structureManager;
    return m && typeof m.createFromWorld === "function" ? m : null;
}

// readable summary of an entity (what the API can see)
function describe(e) {
    const o = { type: e.typeId, name: "", tags: [], health: null, gear: {}, items: 0, effects: [] };
    try { o.name = e.nameTag || ""; } catch (err) {}
    try { o.tags = e.getTags(); } catch (err) {}
    try { const h = e.getComponent("health"); if (h) o.health = `${Math.round(h.currentValue)}/${Math.round(h.effectiveMax)}`; } catch (err) {}
    try {
        const eq = e.getComponent("equippable");
        if (eq) {
            for (const slot of ["Head", "Chest", "Legs", "Feet", "Mainhand", "Offhand"]) {
                try {
                    const it = eq.getEquipment(slot);
                    if (it) o.gear[slot] = it.typeId.replace("minecraft:", "");
                } catch (err) {}
            }
        }
    } catch (err) {}
    try {
        const inv = e.getComponent("inventory")?.container;
        if (inv) for (let i = 0; i < inv.size; i++) if (inv.getItem(i)) o.items++;
    } catch (err) {}
    try { o.effects = e.getEffects().map((x) => `${x.typeId.replace("minecraft:", "")} ${x.amplifier + 1}`); } catch (err) {}
    return o;
}

function summaryLine(d) {
    const bits = [d.type.replace("minecraft:", "")];
    if (d.name) bits.push(`"${d.name}"`);
    if (d.health) bits.push(`HP ${d.health}`);
    const gear = Object.entries(d.gear).map(([k, v]) => `${k}:${v}`);
    if (gear.length) bits.push(gear.join(" "));
    if (d.items) bits.push(`${d.items} items`);
    if (d.effects.length) bits.push(d.effects.join(","));
    return bits.join(" | ");
}

function entitiesIn(dim, a, b) {
    const min = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) };
    const max = { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) };
    return dim.getEntities({
        location: min,
        volume: { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 }
    }).filter((e) => e.typeId !== "minecraft:player" && e.typeId !== "minecraft:item");
}

function saveStructure(id, dim, a, b) {
    const m = entities_sm();
    const min = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) };
    const max = { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) };
    if (m) {
        try { m.delete(structId(id)); } catch (e) {}
        m.createFromWorld(structId(id), dim, min, max, { includeBlocks: false, includeEntities: true, saveMode: "World" });
        return;
    }
    dim.runCommand(`structure save "${structId(id)}" ${min.x} ${min.y} ${min.z} ${max.x} ${max.y} ${max.z} true disk false`);
}

function placeStructure(id, dim, at, rot) {
    const m = entities_sm();
    if (m) {
        m.place(structId(id), dim, at, { includeBlocks: false, includeEntities: true, rotation: ROTATIONS[rot] || "None" });
        return;
    }
    dim.runCommand(`structure load "${structId(id)}" ${at.x} ${at.y} ${at.z} ${ROT_CMD[rot] || "0_degrees"} none block_by_block 0 true false`);
}

function fill(text, player, ent) {
    return String(text)
        .replace(/\{player\}/gi, () => player.name)
        .replace(/\{name\}/gi, () => ent.name || ent.id);
}

// ───────────── spawning ─────────────
// opts: { at: {x,y,z}, dim: "overworld", rot: 0-3, center: bool }
export function spawnSaved(player, ent, opts) {
    const owner = deps.isOwner(player);
    const who = tokens(ent.who);
    if (!owner && !(who.length && who.some((t) => deps.matchesToken(player, t)))) {
        player.sendMessage("§cYou can't spawn this.");
        return false;
    }

    const cd = Math.round(secs(ent.cooldown) * 20);
    const ck = `${player.id}|${ent.id}`;
    if (!owner && cd > 0) {
        const last = lastSpawn.get(ck);
        if (last !== undefined && system.currentTick - last < cd) {
            player.sendMessage(`§cWait ${((cd - (system.currentTick - last)) / 20).toFixed(1)}s.`);
            return false;
        }
    }

    let at = entities_floorV(opts.at);
    if (opts.center && ent.size) {
        at = { x: at.x - Math.floor(ent.size.x / 2), y: at.y, z: at.z - Math.floor(ent.size.z / 2) };
    }

    try {
        placeStructure(ent.id, entities_dimOf(opts.dim), at, opts.rot || 0);
    } catch (e) {
        player.sendMessage("§cCouldn't spawn it. The target area must be in a loaded chunk (stand near it or use a ticking area), and the saved data must still exist.");
        deps.notifyOwners(`§c[Saved Entities] spawn of "${ent.id}" failed: ${String(e).slice(0, 120)}`);
        return false;
    }

    lastSpawn.set(ck, system.currentTick);
    if (ent.message) player.sendMessage(fill(ent.message, player, ent));
    if (ent.broadcast) world.sendMessage(fill(ent.broadcast, player, ent));
    for (const raw of String(ent.commands || "").split(";")) {
        const line = fill(raw.trim(), player, ent).replace(/^\//, "").trim();
        if (!line) continue;
        if (!deps.runSlashLine(player, line, true)) deps.notifyOwners(`§c[Saved Entity ${ent.id}] command failed: /${line}`);
    }
    return true;
}

// /scriptevent entity:spawn <id> [x y z] [overworld|nether|the_end]
export function handleEntityEvent(sender, event) {
    const sub = event.id.slice("entity:".length);
    if (sub === "menu") return openSavedEntitiesMenu(sender);
    if (sub !== "spawn") { sender.sendMessage("§cUse entity:spawn <id> [x y z] [dimension] or entity:menu."); return; }

    const parts = String(event.message || "").trim().split(/\s+/).filter(Boolean);
    const ent = getEnt((parts[0] || "").toLowerCase());
    if (!ent) { sender.sendMessage("§cUnknown saved entity."); return; }

    let at = sender.location;
    let dim = sender.dimension.id.replace("minecraft:", "");
    if (parts.length >= 4) {
        const c = parseCoords(parts.slice(1, 4).join(" "), sender.location);
        if (!c) { sender.sendMessage("§cBad coordinates."); return; }
        at = c;
    }
    if (parts[4] && entities_DIMS.includes(parts[4])) dim = parts[4];
    spawnSaved(sender, ent, { at, dim, rot: 0, center: false });
}

// ───────────── menus ─────────────
export async function openSavedEntitiesMenu(player) {
    if (!deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const list = getAll();
    const form = new ActionFormData()
        .title("Saved Entities")
        .body(`${list.length ? "Select one, or save new ones." : "Nothing saved yet."}\n§7/scriptevent entity:spawn <id> [x y z] [dimension]`)
        .button("§a+ Save entities");
    for (const e of list) form.button(`${e.name || e.id}\n§8${e.entities.length}x | ${e.dim}`);
    form.button("§c<- Back");

    const res = await deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return saveNew(player);
    if (res.selection === list.length + 1) return deps.openMainMenu(player);
    const e = list[res.selection - 1];
    if (e) openEntry(player, e.id);
}

async function openEntry(player, id) {
    const e = getEnt(id);
    if (!e) return openSavedEntitiesMenu(player);

    const lines = e.entities.slice(0, 12).map((d) => `- ${summaryLine(d)}`).join("\n");
    const more = e.entities.length > 12 ? `\n...and ${e.entities.length - 12} more` : "";
    const res = await deps.showForm(
        new ActionFormData()
            .title(e.name || e.id)
            .body(`ID: ${e.id}\n${e.description ? e.description + "\n" : ""}Saved at: ${e.origin.x} ${e.origin.y} ${e.origin.z} (${e.dim})\nGroup size: ${e.size.x}x${e.size.y}x${e.size.z}\nWho: ${e.who || "owners only"}\nCooldown: ${e.cooldown || "none"}\n\n${lines}${more}`)
            .button("§aSpawn here")
            .button("Spawn at coordinates...")
            .button("Edit settings")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) {
        spawnSaved(player, e, { at: player.location, dim: player.dimension.id.replace("minecraft:", ""), rot: 0, center: e.entities.length > 1 });
        return openEntry(player, id);
    }
    if (res.selection === 1) return entities_spawnAt(player, e);
    if (res.selection === 2) return editEntry(player, e);
    if (res.selection === 3) {
        if (!(await deps.confirmDelete(player, `saved entities "${e.id}"`))) return openEntry(player, id);
        try { entities_sm()?.delete(structId(e.id)); } catch (err) {}
        world.setDynamicProperty(entities_KEY + e.id, undefined);
        player.sendMessage(`§cDeleted '${e.id}'.`);
    }
    openSavedEntitiesMenu(player);
}

async function entities_spawnAt(player, e) {
    const res = await deps.showForm(
        new ModalFormData()
            .title("Spawn at coordinates")
            .textField("Coordinates: x y z, ~ ~ ~ (you), or 'saved' (where it was saved)", "100 64 -200", "~ ~ ~")
            .dropdown("Dimension", ["Same as me", "Overworld", "Nether", "The End", "Where it was saved"], 0)
            .dropdown("Rotation", ["0°", "90°", "180°", "270°"], 0)
            .dropdown("Coordinates point to", ["Group's lowest corner (single entity: its block)", "Center of the group"], e.entities.length > 1 ? 1 : 0),
        player
    );
    if (res.canceled) return openEntry(player, e.id);

    const [coordText, dimIdx, rot, placement] = res.formValues;
    const text = coordText.trim().toLowerCase();
    const at = text === "saved" ? e.origin : parseCoords(text, player.location);
    if (!at) { player.sendMessage("§cBad coordinates. Use x y z, ~ ~ ~ or 'saved'."); return entities_spawnAt(player, e); }

    const dim = dimIdx === 0 ? player.dimension.id.replace("minecraft:", "") : dimIdx === 4 ? e.dim : entities_DIMS[dimIdx - 1];
    if (spawnSaved(player, e, { at, dim, rot, center: placement === 1 && text !== "saved" })) player.sendMessage("§aSpawned.");
    openEntry(player, e.id);
}

async function editEntry(player, e) {
    const res = await deps.showForm(
        new ModalFormData()
            .title("Edit saved entities")
            .textField("Display name", "Boss", e.name || "")
            .textField("Description. Empty = none", "Wither skeleton with full netherite", e.description || "")
            .textField("Who can spawn: names or tags. Empty = owners only", "vip,helper", e.who || "")
            .textField("Cooldown in seconds. Empty = none (owners ignore it)", "30", e.cooldown || "")
            .textField("Commands after spawning, separated by ';' (/ is fine, custom commands work) {player} {name}", "/say {name} appeared!; /spawn", e.commands || "")
            .textField("Message to the spawner. Empty = none", "§aSpawned!", e.message || "")
            .textField("Broadcast. Empty = none", "§e{player} summoned {name}", e.broadcast || ""),
        player
    );
    if (res.canceled) return openEntry(player, e.id);
    const [name, description, who, cooldown, commands, message, broadcast] = res.formValues;
    if (cooldown.trim() && !(parseFloat(cooldown) > 0)) { player.sendMessage("§cCooldown must be a positive number (or empty)."); return editEntry(player, e); }
    putEnt({ ...e, name: name.trim(), description: description.trim(), who: who.trim(), cooldown: cooldown.trim(), commands: commands.trim(), message: message.trim(), broadcast: broadcast.trim() });
    player.sendMessage("§aSaved.");
    openEntry(player, e.id);
}

async function saveNew(player) {
    const res = await deps.showForm(
        new ModalFormData()
            .title("Save entities")
            .textField("ID (lowercase letters, numbers, _)", "boss1", "")
            .textField("Display name. Empty = the ID", "§cBoss", "")
            .dropdown("What to save", [
                "Pick ONE nearby entity",
                "Everything (not players/items) within the radius",
                "Area between two corners"
            ], 0)
            .textField("Radius in blocks (1-31) for the modes above", "8", "16")
            .textField("Corner A (area mode): x y z or ~ ~ ~", "~-5 ~ ~-5", "")
            .textField("Corner B (area mode): x y z or ~ ~ ~", "~5 ~3 ~5", "")
            .toggle("Remove the originals after saving", false)
            .textField("Who can spawn: names or tags. Empty = owners only", "vip,helper", "")
            .textField("Spawn cooldown in seconds. Empty = none", "30", "")
            .textField("Commands after spawning, separated by ';' (/ is fine, custom commands work)", "/say {name} appeared!", ""),
        player
    );
    if (res.canceled) return openSavedEntitiesMenu(player);

    const [rawId, name, mode, radiusText, cornerA, cornerB, removeOriginals, who, cooldown, commands] = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); };
    const id = rawId.trim().toLowerCase();
    if (!entities_ID_RE.test(id)) return fail("Invalid ID! Use lowercase letters, numbers and _ only.");
    if (getEnt(id)) return fail("That ID already exists.");
    if (cooldown.trim() && !(parseFloat(cooldown) > 0)) return fail("Cooldown must be a positive number (or empty).");

    const radius = Math.min(31, Math.max(1, Math.floor(parseFloat(radiusText) || 16)));
    const dim = player.dimension;
    const here = entities_floorV(player.location);
    const clampY = (y) => Math.max(-64, Math.min(319, y));

    const base = { name: name.trim(), who: who.trim(), cooldown: cooldown.trim(), commands: commands.trim() };

    if (mode === 0) {
        // list nearby entities, then save the block cell of the chosen one
        const near = dim.getEntities({ location: player.location, maxDistance: radius })
            .filter((e) => e.typeId !== "minecraft:player" && e.typeId !== "minecraft:item")
            .sort((a, b) => dist(a, player) - dist(b, player))
            .slice(0, 30);
        if (!near.length) return fail("No entities found nearby. Stand closer or raise the radius.");
        return pickAndSave(player, { id, ...base }, near, !!removeOriginals);
    }

    let a, b;
    if (mode === 1) {
        a = { x: here.x - radius, y: clampY(here.y - radius), z: here.z - radius };
        b = { x: here.x + radius, y: clampY(here.y + radius), z: here.z + radius };
    } else {
        const pa = parseCoords(cornerA, player.location);
        const pb = parseCoords(cornerB, player.location);
        if (!pa || !pb) return fail("Corners must be x y z or ~ ~ ~ coordinates.");
        a = entities_floorV(pa);
        b = entities_floorV(pb);
        const sx = Math.abs(a.x - b.x) + 1, sy = Math.abs(a.y - b.y) + 1, sz = Math.abs(a.z - b.z) + 1;
        if (sx > 64 || sy > 64 || sz > 64) return fail("The area is too big (max 64 blocks per side).");
    }
    finishSave(player, { id, ...base }, dim, a, b, !!removeOriginals);
}

const dist = (a, b) => Math.hypot(a.location.x - b.location.x, a.location.y - b.location.y, a.location.z - b.location.z);

async function pickAndSave(player, base, near, removeOriginals) {
    const labels = near.map((e) => `${summaryLine(describe(e))} (${Math.floor(e.location.x)} ${Math.floor(e.location.y)} ${Math.floor(e.location.z)})`);
    const res = await deps.showForm(
        new ModalFormData()
            .title("Pick the entity")
            .dropdown("Nearest first. Other entities standing in the same block are saved with it.", labels, 0),
        player
    );
    if (res.canceled) return openSavedEntitiesMenu(player);
    const target = near[res.formValues[0]];
    let cell;
    try { cell = entities_floorV(target.location); } catch (e) { return player.sendMessage("§cThat entity is gone."); }
    finishSave(player, base, target.dimension, cell, cell, removeOriginals);
}

function finishSave(player, base, dim, a, b, removeOriginals) {
    let found;
    try { found = entitiesIn(dim, a, b); } catch (e) { found = []; }
    if (!found.length) return player.sendMessage("§cNo entities found in that area. Nothing saved.");

    const summaries = found.map(describe);
    try {
        saveStructure(base.id, dim, a, b);
    } catch (e) {
        player.sendMessage("§cSaving failed. The area must be loaded and at most 64 blocks per side.");
        deps.notifyOwners(`§c[Saved Entities] save failed: ${String(e).slice(0, 120)}`);
        return;
    }

    const min = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) };
    const size = { x: Math.abs(a.x - b.x) + 1, y: Math.abs(a.y - b.y) + 1, z: Math.abs(a.z - b.z) + 1 };
    putEnt({
        id: base.id, name: base.name, description: "", dim: dim.id.replace("minecraft:", ""),
        origin: min, size, entities: summaries,
        who: base.who, cooldown: base.cooldown, commands: base.commands, message: "", broadcast: "",
        created: system.currentTick
    });

    if (removeOriginals) {
        for (const e of found) { try { e.remove(); } catch (err) {} }
    }
    player.sendMessage(`§aSaved ${found.length} entit${found.length === 1 ? "y" : "ies"} as '${base.id}'${removeOriginals ? " (originals removed)" : ""}.`);
    openSavedEntitiesMenu(player);
}

export function initSavedEntities(d) {
    deps = d;
}