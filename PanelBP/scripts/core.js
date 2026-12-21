import { world, system } from "@minecraft/server";
import * as MC from "@minecraft/server";

// ═════════════════ PART: actionbar ═════════════════
// One shared action bar per player so modules never overwrite each other.
// Every module calls setBar(player, key, text, priority). Each flush shows only the highest priority
// entries; entries with the same priority are joined on one line.
// Priorities: 5 teleport/closed dimension, 4 Java cooldown, 3 events, 2 structures.

const bars = new Map();  // playerId -> Map(key -> { text, prio, until })
const last = new Map();  // playerId -> { text, tick }
const DEFAULT_TTL = 40;

export function setBar(player, key, text, prio = 1, ttl = DEFAULT_TTL) {
    start();
    let m = bars.get(player.id);
    if (!m) { m = new Map(); bars.set(player.id, m); }
    m.set(key, { text, prio, until: system.currentTick + ttl });
}

export function clearBar(player, key) {
    const m = bars.get(player.id);
    if (m) m.delete(key);
}

function flush() {
    if (bars.size === 0) return;
    const now = system.currentTick;
    const players = world.getAllPlayers();

    for (const [id, m] of bars) {
        const p = players.find((x) => x.id === id);
        if (!p) { bars.delete(id); last.delete(id); continue; }

        let top = -Infinity;
        const live = [];
        for (const [k, e] of m) {
            if (e.until <= now) { m.delete(k); continue; }
            live.push(e);
            if (e.prio > top) top = e.prio;
        }
        if (live.length === 0) { bars.delete(id); last.delete(id); continue; }

        const text = live.filter((e) => e.prio === top).map((e) => e.text).join(" \u00a7r\u00a78| ");
        const prev = last.get(id);
        if (prev && prev.text === text && now - prev.tick < 10) continue; // unchanged: resend only to keep it visible
        last.set(id, { text, tick: now });
        try { p.onScreenDisplay.setActionBar(text); } catch (e) {}
    }
}

let started = false;
function start() {
    if (started) return;
    started = true;
    system.runInterval(flush, 2);
}

// ═════════════════ PART: areautil ═════════════════
// Small helpers shared by rtp.js, automine.js and regions.js.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.

export const DIM_KEYS = ["overworld", "nether", "the_end"];
export const DIM_LABELS = ["Overworld", "Nether", "The End"];

export const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
export const list = (s) => String(s || "").split(/[,;]/).map((x) => x.trim()).filter(Boolean);
export const sleep = (ticks) => new Promise((r) => system.runTimeout(r, Math.max(1, ticks)));

// "minecraft:the_end" -> "the_end"
export const dimKeyOf = (dimOrId) => String(typeof dimOrId === "string" ? dimOrId : dimOrId.id).replace("minecraft:", "");

export function getDim(key) {
    try { return world.getDimension(key); } catch (e) { return null; }
}

// ───────────── boxes ─────────────
export function makeBox(a, b, c, d, e, f) {
    return {
        x1: Math.min(a, d), y1: Math.min(b, e), z1: Math.min(c, f),
        x2: Math.max(a, d), y2: Math.max(b, e), z2: Math.max(c, f)
    };
}

// "x1 y1 z1, x2 y2 z2" (6 numbers, any separators). With allowFlat, 4 numbers "x1 z1 x2 z2" are accepted too (y1 = y2 = 0).
export function parseBox(text, allowFlat = false) {
    const str = String(text || "").trim();
    if (!str) return { err: "empty" };
    const nums = (str.match(/-?\d+(?:\.\d+)?/g) || []).map((n) => Math.floor(Number(n)));
    if (nums.length === 6) return { box: makeBox(...nums) };
    if (allowFlat && nums.length === 4) return { box: makeBox(nums[0], 0, nums[1], nums[2], 0, nums[3]), flat: true };
    return { err: `needs 2 positions "x1 y1 z1, x2 y2 z2" (got ${nums.length} numbers)` };
}

export const boxText = (b) => `${b.x1} ${b.y1} ${b.z1}, ${b.x2} ${b.y2} ${b.z2}`;
export const boxVolume = (b) => (b.x2 - b.x1 + 1) * (b.y2 - b.y1 + 1) * (b.z2 - b.z1 + 1);
export const inBox = (b, x, y, z) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2 && z >= b.z1 && z <= b.z2;
export const boxInside = (inner, outer) =>
    inner.x1 >= outer.x1 && inner.x2 <= outer.x2 && inner.y1 >= outer.y1 && inner.y2 <= outer.y2 && inner.z1 >= outer.z1 && inner.z2 <= outer.z2;

// distance from a point to a box (0 inside)
export function boxDistance(b, x, y, z) {
    const dx = Math.max(b.x1 - x, 0, x - (b.x2 + 1));
    const dy = Math.max(b.y1 - y, 0, y - (b.y2 + 1));
    const dz = Math.max(b.z1 - z, 0, z - (b.z2 + 1));
    return Math.hypot(dx, dy, dz);
}

// ───────────── text ─────────────
// {name} placeholders (case-insensitive) and "\n" for a new line. Unknown placeholders stay as written.
export function fillText(text, vars) {
    return String(text || "")
        .replace(/\\n/g, "\n")
        .replace(/\{([a-z0-9_]+)\}/gi, (m, k) => {
            const v = vars[k.toLowerCase()];
            return v === undefined ? m : String(v);
        });
}

// Matcher for block ids typed by the user: "fire, cactus, *_leaves" (minecraft: prefix optional, * wildcard)
export function idMatcher(str) {
    const pats = list(str).map((s) => s.toLowerCase().replace(/^minecraft:/, ""));
    const exact = new Set(pats.filter((p) => !p.includes("*")));
    const wild = pats.filter((p) => p.includes("*")).map((p) => new RegExp("^" + p.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$"));
    return (id) => {
        const n = String(id).replace("minecraft:", "").toLowerCase();
        return exact.has(n) || wild.some((r) => r.test(n));
    };
}

// "30", "30s", "5m", "2h", "1d" -> ticks (bare number = seconds). null when invalid.
export function parseDuration(str) {
    const m = String(str || "").trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([smhd]?)$/);
    if (!m) return null;
    const mult = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
    return Math.round(parseFloat(m[1]) * mult * 20);
}

export function formatTicks(ticks) {
    const s = Math.max(0, Math.ceil(ticks / 20));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const two = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}

// ═════════════════ PART: enchants ═════════════════
// Enchantments for custom items (Item Giver / Item Manager).
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.
//
// Syntax in the textbox:  sharpness 5, unbreaking 3, fire_aspect 2   (like /enchant, also "sharpness:5")
//   "none" = remove every enchantment from the item. Empty = leave the item's enchantments alone.
//
// Vanilla rules only: a level above the enchant's max is lowered to the max, and enchants the item
// can't hold (wrong item type or incompatible with another enchant) are skipped.

const MAX_LEVEL = 255;

// returns { list: [{ id, level }], none: bool, errors: [] }
export function parseEnchants(str) {
    const text = String(str || "").trim();
    const out = { list: [], none: false, errors: [] };
    if (!text) return out;
    if (/^(none|clear|remove)$/i.test(text)) { out.none = true; return out; }
    for (const raw of text.split(/[,;]/)) {
        const entry = raw.trim();
        if (!entry) continue;
        const parts = entry.replace(/:/g, " ").split(/\s+/);
        let level = 1;
        if (parts.length > 1 && /^\d+$/.test(parts[parts.length - 1])) level = parseInt(parts.pop());
        // "minecraft sharpness" (from "minecraft:sharpness") or "fire aspect"
        if (parts[0].toLowerCase() === "minecraft" && parts.length > 1) parts.shift();
        const id = parts.join("_").toLowerCase();
        if (!/^[a-z_]+$/.test(id)) { out.errors.push(`Enchant: bad name "${entry}"`); continue; }
        if (level < 1) { out.errors.push(`Enchant: level must be at least 1 in "${entry}"`); continue; }
        out.list.push({ id, level: Math.min(MAX_LEVEL, level) });
    }
    return out;
}

export function enchType(id) {
    try { const t = MC.EnchantmentTypes?.get(id); if (t) return t; } catch (e) {}
    try { if (MC.EnchantmentType) return new MC.EnchantmentType(id); } catch (e) {}
    return null;
}

function enchComp(stack) {
    try { return stack?.getComponent("minecraft:enchantable") || null; } catch (e) { return null; }
}

function maxOf(type, level) {
    try { return Math.min(level, type.maxLevel || level); } catch (e) { return level; }
}

// Puts the enchantments on the stack (vanilla limits). Returns nothing to add to the lore.
export function applyEnchants(stack, cfg) {
    const p = parseEnchants(cfg && cfg.enchants);
    const comp = enchComp(stack);
    if (!comp) return [];
    if (p.none) { try { comp.removeAllEnchantments(); } catch (e) {} return []; }
    if (p.list.length === 0) return [];

    try { comp.removeAllEnchantments(); } catch (e) {}
    for (const e of p.list) {
        const type = enchType(e.id);
        if (!type) continue;
        const ench = { type, level: maxOf(type, e.level) };
        try { if (comp.canAddEnchantment(ench)) comp.addEnchantment(ench); } catch (err) {}
    }
    return [];
}

// real level of one enchantment on a stack (used by Fair PvP)
export function totalLevel(stack, id) {
    const comp = enchComp(stack);
    if (!comp) return 0;
    try { return comp.getEnchantment(id)?.level || 0; } catch (e) {}
    try { const t = enchType(id); return (t && comp.getEnchantment(t)?.level) || 0; } catch (e) {}
    return 0;
}

// held item's enchants as text, to prefill the form when editing a held item
export function enchantText(stack) {
    const comp = enchComp(stack);
    if (!comp) return "";
    try {
        return comp.getEnchantments().map((e) => `${String(e.type.id).replace("minecraft:", "")} ${e.level}`).join(", ");
    } catch (e) { return ""; }
}

// warnings shown after saving an item
export function checkEnchants(cfg) {
    const p = parseEnchants(cfg.enchants);
    const msgs = [...p.errors];
    if (!p.list.length) return msgs;
    let stack = null;
    try { stack = new MC.ItemStack(cfg.item, 1); } catch (e) {}
    const comp = enchComp(stack);
    if (!comp) { msgs.push("§eThis item can't be enchanted, the enchantments are ignored."); return msgs; }

    // test them in order on a scratch item, so incompatible pairs (sharpness + smite) are caught too
    for (const e of p.list) {
        const type = enchType(e.id);
        if (!type) { msgs.push(`§cEnchant "${e.id}" doesn't exist.`); continue; }
        const lvl = maxOf(type, e.level);
        const ench = { type, level: lvl };
        let ok = false;
        try { ok = comp.canAddEnchantment(ench); if (ok) comp.addEnchantment(ench); } catch (err) {}
        if (!ok) msgs.push(`§e${e.id}: this item can't have it (wrong item or clashes with another enchant), skipped.`);
        else if (lvl < e.level) msgs.push(`§e${e.id} ${e.level}: the max is ${lvl}, so it was set to ${lvl}.`);
    }
    return msgs;
}

export function initEnchants() {}

// ═════════════════ PART: pfdcut ═════════════════
// PFDCUT = Pre-Filled Double Chests Used as Templates.
// A filled double chest (54 slots, numbered 1-54 left to right, row by row) is read as pairs of sub slots:
//   sub slot 1 = minimum amount, sub slot 2 = maximum amount (must be the same item).
// Pairs and drop chances:
//   1-2, 3-4, 5-6, 7-8 = 100%      (slot 9 is skipped)
//   10-11 = 95%, 12-13 = 90% ... -5% per pair ... 44-45 = 10%, 46-47 = 5%
//   48-49 = 4%, 50-51 = 3%, 52-53 = 2%   (slot 54 is skipped)

function buildPairs() {
    const out = [];
    for (let s = 1; s <= 7; s += 2) out.push({ a: s, b: s + 1, chance: 100 });
    for (let s = 10; s <= 52; s += 2) {
        const n = (s - 10) / 2; // pairs after the first one
        const chance = n <= 18 ? 95 - n * 5 : 4 - (n - 19); // 46-47 = 5, then 4, 3, 2
        out.push({ a: s, b: s + 1, chance });
    }
    return out;
}
export const PFDCUT_PAIRS = buildPairs();

// "x1 y1 z1, x2 y2 z2" (or only one half "x y z"), optional dimension word at the end
export function parsePfdcut(raw, defDim) {
    const str = String(raw || "").trim();
    if (!str) return { empty: true };
    const dm = str.match(/(overworld|nether|the_end|end)\s*$/i);
    let dim = defDim;
    if (dm) {
        const d = dm[1].toLowerCase();
        try { dim = world.getDimension(d === "overworld" ? "overworld" : d === "nether" ? "nether" : "the_end"); } catch (e) { return { err: "unknown dimension" }; }
    }
    const nums = (str.replace(dm ? dm[0] : "", "").match(/-?\d+(?:\.\d+)?/g) || []).map((n) => Math.floor(Number(n)));
    if (nums.length !== 3 && nums.length !== 6) return { err: `needs 2 positions "x1 y1 z1, x2 y2 z2" (got ${nums.length} numbers)` };
    const locs = [];
    for (let i = 0; i < nums.length; i += 3) locs.push({ x: nums[i], y: nums[i + 1], z: nums[i + 2] });
    return { dim, locs };
}

// returns { slots: [ItemStack|undefined x N] } or { err }
export function readTemplate(dim, locs) {
    const conts = [];
    for (const l of locs) {
        let block;
        try { block = dim.getBlock(l); } catch (e) {}
        if (!block) return { err: `the area at ${l.x} ${l.y} ${l.z} is not loaded` };
        const c = block.getComponent("minecraft:inventory")?.container;
        if (!c) return { err: `no container at ${l.x} ${l.y} ${l.z}` };
        conts.push(c);
    }
    const slots = [];
    const take = conts[0].size >= 54 ? [conts[0]] : conts; // a half may already expose all 54 slots
    for (const c of take) for (let i = 0; i < c.size; i++) slots.push(c.getItem(i));
    if (slots.length < 54) return { err: `it is not a double chest (${slots.length} slots, 54 needed)` };
    return { slots };
}

function sameItem(a, b) {
    if (a.typeId !== b.typeId) return false;
    if (a.nameTag !== b.nameTag) return false;
    try { if ((a.getLore() || []).join("\n") !== (b.getLore() || []).join("\n")) return false; } catch (e) {}
    try {
        const ia = a.getDynamicPropertyIds().sort();
        const ib = b.getDynamicPropertyIds().sort();
        if (ia.join("|") !== ib.join("|")) return false;
        for (const k of ia) if (a.getDynamicProperty(k) !== b.getDynamicProperty(k)) return false;
    } catch (e) {}
    return true;
}

// rolls every pair, returns { stacks: ItemStack[], warns: string[] }
export function rollTemplate(slots) {
    const stacks = [];
    const warns = [];
    for (const p of PFDCUT_PAIRS) {
        const a = slots[p.a - 1];
        const b = slots[p.b - 1];
        const lab = `slots ${p.a}-${p.b}`;
        if (!a && !b) continue;
        if (!a || !b) { warns.push(`${lab}: the ${a ? "second" : "first"} sub slot is empty, skipped`); continue; }
        if (!sameItem(a, b)) { warns.push(`${lab}: sub slots hold different items (${a.typeId.replace("minecraft:", "")} / ${b.typeId.replace("minecraft:", "")}), skipped`); continue; }
        if (Math.random() * 100 >= p.chance) continue;
        const lo = Math.min(a.amount, b.amount);
        const hi = Math.max(a.amount, b.amount);
        let left = lo + Math.floor(Math.random() * (hi - lo + 1));
        const max = Math.max(1, a.maxAmount || 64);
        while (left > 0) {
            const n = Math.min(max, left);
            const st = a.clone();
            st.amount = n;
            stacks.push(st);
            left -= n;
        }
    }
    return { stacks, warns };
}

// Reads the template and puts the rolled stacks into random empty slots of the given containers.
// Returns true when it worked.
export function applyPfdcut(dim, containers, raw, report, label = "PFDCUT") {
    const p = parsePfdcut(raw, dim);
    if (p.empty) return true;
    if (p.err) { report(`§c[${label}] Bad template coordinates: ${p.err}.`); return false; }
    const t = readTemplate(p.dim, p.locs);
    if (t.err) { report(`§c[${label}] Template: ${t.err}.`); return false; }
    const { stacks, warns } = rollTemplate(t.slots);
    for (const w of warns) report(`§e[${label}] ${w}`);

    const free = [];
    containers.forEach((c, ci) => { for (let i = 0; i < c.size; i++) if (!c.getItem(i)) free.push([ci, i]); });
    for (let i = free.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [free[i], free[j]] = [free[j], free[i]]; }
    let lost = 0;
    for (const st of stacks) {
        const f = free.pop();
        if (!f) { lost++; continue; }
        try { containers[f[0]].setItem(f[1], st); } catch (e) { lost++; }
    }
    if (lost) report(`§e[${label}] ${lost} stack(s) did not fit in the container.`);
    return true;
}
