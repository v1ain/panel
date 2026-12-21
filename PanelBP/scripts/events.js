import { world, system, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { setBar, applyPfdcut, parsePfdcut } from "./core.js";

// ═════════════════ PART: events ═════════════════
const abSet = (p, t) => setBar(p, "events", t, 3);

// Events module for the Panel. Lives next to main.js (scripts/events.js).
// main.js passes in the helpers this module needs via initEvents().
// Manage-current-event + scheduling live in eventmgr.js and use the exported helpers at the bottom of the
// "LIVE EVENTS" section.

let events_D = null;

const EVENT_PREFIX = "custom_event_";
const VALID_ID = /^[a-zA-Z0-9_\-]+$/;
const SOUND_NAME = /^[a-zA-Z0-9_.:\-]+$/;
const MAX_PROP_LENGTH = 32000;

// Every 1x1 block container offered in the form. Add/remove ids here freely.
const SHULKER_COLORS = [
    "white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray",
    "light_gray", "cyan", "purple", "blue", "brown", "green", "red", "black"
];
const CONTAINER_TYPES = [
    "minecraft:chest",
    "minecraft:trapped_chest",
    "minecraft:barrel",
    "minecraft:hopper",
    "minecraft:dropper",
    "minecraft:dispenser",
    "minecraft:crafter",
    "minecraft:furnace",
    "minecraft:blast_furnace",
    "minecraft:smoker",
    "minecraft:brewing_stand",
    "minecraft:decorated_pot",
    "minecraft:chiseled_bookshelf",
    "minecraft:undyed_shulker_box",
    ...SHULKER_COLORS.map((c) => `minecraft:${c}_shulker_box`)
];
const SIZE_LABELS = ["Normal (single)", "Double (2 wide, chests only)"];
const DOUBLE_CAPABLE = new Set(["minecraft:chest", "minecraft:trapped_chest"]);

// Items waiting to disappear: { dimId, loc, idx, typeId, expire, tries }
const pending = [];

// Containers nobody may open/break yet: "dimId|x,y,z" -> { inst }  (the unlock time lives on the live event)
const locked = new Map();

// Live (currently running) events. See the LIVE EVENTS section.
const active = [];
let uidSeq = 0;
const BAR_RANGE = 24; // players within this many blocks of the container see the action bar

export function fmtTime(ticks) {
    const s = Math.max(0, Math.ceil(ticks / 20));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    return m > 0 ? `${m}:${String(s % 60).padStart(2, "0")}` : `${s}s`;
}

// Minecraft time of day (0-23999, 0 = 6:00) as a clock text
export function mcClock(tod) {
    const t = ((Math.floor(tod) % 24000) + 24000) % 24000;
    const h = (Math.floor(t / 1000) + 6) % 24;
    const m = Math.floor(((t % 1000) * 60) / 1000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
function currentMcClock() {
    try { return mcClock(world.getTimeOfDay()); } catch (e) { return "?"; }
}

// Shows "LOCKED - opens in .." / "OPEN - disappears in .." to players near the container.
function updateBars() {
    if (active.length === 0) return;
    const now = system.currentTick;

    for (const inst of active) {
        if (inst.ended || !inst.locs || inst.ev.showBar === false) continue;

        let text;
        if (!inst.opened && now < inst.unlockAt) {
            text = `§6[${inst.name}] §cLOCKED §7- opens in §f${fmtTime(inst.unlockAt - now)}`;
        } else if (inst.removeAt && now < inst.removeAt) {
            text = `§6[${inst.name}] §aOPEN §7- disappears in §f${fmtTime(inst.removeAt - now)}`;
        } else {
            continue; // nothing left to count down
        }
        try {
            const dim = world.getDimension(inst.dimId);
            for (const p of dim.getPlayers({ location: inst.cpos, maxDistance: BAR_RANGE })) {
                abSet(p, text);
            }
        } catch (e) {}
    }
}

function lockKey(dimId, loc) {
    return `${dimId}|${loc.x},${loc.y},${loc.z}`;
}

// returns the lock if this block is a locked event container
function getLock(block) {
    try {
        const key = lockKey(block.dimension.id, block.location);
        const l = locked.get(key);
        if (!l) return null;
        const inst = l.inst;
        if (inst.ended || inst.opened || system.currentTick >= inst.unlockAt) { locked.delete(key); return null; }
        return { until: inst.unlockAt };
    } catch (e) {
        return null;
    }
}

// ───────────────────────── SMALL HELPERS ─────────────────────────
function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

export function parseVec(str) {
    if (!str || typeof str !== "string") return null;
    const parts = str.trim().replace(/,/g, " ").split(/\s+/);
    if (parts.length < 3) return null;
    const x = parseFloat(parts[0]);
    const y = parseFloat(parts[1]);
    const z = parseFloat(parts[2]);
    if (isNaN(x) || isNaN(y) || isNaN(z)) return null;
    return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

// returns { v } or { err: true }
function readNum(raw, def, lo, hi) {
    if (raw === undefined || raw === "") return { v: def };
    const n = Number(raw);
    if (!Number.isFinite(n)) return { err: true };
    return { v: Math.min(hi, Math.max(lo, n)) };
}

// ───────────────────────── STORAGE ─────────────────────────
export function getEvent(id) {
    const raw = world.getDynamicProperty(`${EVENT_PREFIX}${id}`);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

export function getEvents() {
    return world.getDynamicPropertyIds()
        .filter((k) => k.startsWith(EVENT_PREFIX))
        .map((k) => getEvent(k.slice(EVENT_PREFIX.length)))
        .filter(Boolean);
}

// ───────────────────────── PARSING ─────────────────────────
// Loot syntax:  item,count,chance,splitChance,splitParts,lifetimeTicks ; item2,...
//   item          minecraft item id OR an Item Giver custom item ID (e.g. 432)
//   count         "4" or "1-4" (0-64, picked randomly)
//   chance        0-100 % to get the item at all (every item is rolled on its own)
//   splitChance   0-100 % to split the item into several stacks
//   splitParts    into how many parts (limited by the count itself)
//   lifetimeTicks how long it stays in the container, 0 = forever
export function parseLoot(str) {
    const entries = [];
    const errors = [];

    for (const raw of String(str || "").split(";")) {
        const entry = raw.trim();
        if (!entry) continue;

        const f = entry.split(",").map((s) => s.trim());
        const id = f[0];
        if (!id) { errors.push(`Loot: empty item in "${entry}"`); continue; }
        if (f.length > 6) { errors.push(`Loot: too many fields in "${entry}" (max 6)`); continue; }

        let min = 1;
        let max = 1;
        if (f[1] !== undefined && f[1] !== "") {
            const range = f[1].match(/^(\d+)\s*-\s*(\d+)$/);
            const single = f[1].match(/^(\d+)$/);
            if (range) { min = parseInt(range[1]); max = parseInt(range[2]); }
            else if (single) { min = max = parseInt(single[1]); }
            else { errors.push(`Loot: bad count "${f[1]}" for ${id} (use 4 or 1-4)`); continue; }
        }
        min = Math.min(64, Math.max(0, min));
        max = Math.min(64, Math.max(0, max));
        if (min > max) [min, max] = [max, min];

        const chance = readNum(f[2], 100, 0, 100);
        const splitChance = readNum(f[3], 0, 0, 100);
        const splitParts = readNum(f[4], 2, 1, 64);
        const life = readNum(f[5], 0, 0, 2147483647);
        if (chance.err || splitChance.err || splitParts.err || life.err) {
            errors.push(`Loot: a number is invalid in "${entry}"`);
            continue;
        }

        entries.push({
            id,
            min,
            max,
            chance: chance.v,
            splitChance: splitChance.v,
            splitParts: Math.floor(splitParts.v),
            life: Math.floor(life.v)
        });
    }
    return { entries, errors };
}

// Structure syntax:  name,integrity[,dx,dy,dz] ; name2,integrity ...
//   integrity 0-100 (default 100). dx,dy,dz = optional offset from the origin point.
export function parseStructures(str) {
    const entries = [];
    const errors = [];

    for (const raw of String(str || "").split(";")) {
        const entry = raw.trim();
        if (!entry) continue;

        const f = entry.split(",").map((s) => s.trim());
        const name = f[0];
        if (!name) { errors.push(`Structures: empty name in "${entry}"`); continue; }
        if (f.length !== 1 && f.length !== 2 && f.length !== 5) {
            errors.push(`Structures: "${entry}" must be name,integrity or name,integrity,dx,dy,dz`);
            continue;
        }

        const integrity = readNum(f[1], 100, 0, 100);
        const dx = readNum(f[2], 0, -30000000, 30000000);
        const dy = readNum(f[3], 0, -30000000, 30000000);
        const dz = readNum(f[4], 0, -30000000, 30000000);
        if (integrity.err || dx.err || dy.err || dz.err) {
            errors.push(`Structures: a number is invalid in "${entry}"`);
            continue;
        }

        entries.push({ name, integrity: integrity.v, dx: Math.floor(dx.v), dy: Math.floor(dy.v), dz: Math.floor(dz.v) });
    }
    return { entries, errors };
}

// Sound syntax:  sound[,volume[,pitch]] ; sound2 ...      e.g.  random.levelup,1,1 ; note.pling
//   volume 1 = heard within ~16 blocks, 4 = ~64 blocks
//   optional 4th field "all" = played at every player's own position in every dimension (heard by everyone)
export function parseSounds(str) {
    const entries = [];
    const errors = [];

    for (const raw of String(str || "").split(";")) {
        const entry = raw.trim();
        if (!entry) continue;

        const f = entry.split(",").map((s) => s.trim());
        if (!SOUND_NAME.test(f[0])) { errors.push(`Sound: bad name "${f[0]}"`); continue; }
        if (f.length > 4) { errors.push(`Sound: too many fields in "${entry}" (sound,volume,pitch,all)`); continue; }
        if (f[3] !== undefined && f[3].toLowerCase() !== "all") { errors.push(`Sound: 4th field must be "all" in "${entry}"`); continue; }

        const volume = readNum(f[1], 1, 0, 1000);
        const pitch = readNum(f[2], 1, 0, 2);
        if (volume.err || pitch.err) { errors.push(`Sound: a number is invalid in "${entry}"`); continue; }

        // Bedrock sound ids have no namespace, so a typed "minecraft:" prefix is dropped
        entries.push({ name: f[0].replace(/^minecraft:/, ""), volume: volume.v, pitch: pitch.v, all: f[3] !== undefined });
    }
    return { entries, errors };
}

// Plays through the player API (more reliable than the /playsound command) for everyone in the dimension.
function playSounds(dim, pos, sounds) {
    if (!sounds || sounds.length === 0) return;
    const location = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    for (const p of world.getAllPlayers()) {
        try {
            for (const snd of sounds) {
                if (snd.all) p.playSound(snd.name, { volume: snd.volume, pitch: snd.pitch }); // at the player's own position, any dimension
                else if (p.dimension.id === dim.id) p.playSound(snd.name, { location, volume: snd.volume, pitch: snd.pitch });
            }
        } catch (e) {}
    }
}

// ───────────────────────── CONTAINER FACING ─────────────────────────
// "default" keeps the old behavior (chests face north, everything else has no state).
export const FACING_KEYS = ["default", "up", "down", "north", "east", "west", "south"];
const FACING_LABELS = ["Default", "Up", "Down", "North", "East", "West", "South"];
const FD = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
const FACING_DIRECTION_TYPES = new Set(["minecraft:barrel", "minecraft:dropper", "minecraft:dispenser", "minecraft:hopper"]);
const CARDINAL_TYPES = new Set(["minecraft:chest", "minecraft:trapped_chest", "minecraft:furnace", "minecraft:blast_furnace", "minecraft:smoker", "minecraft:decorated_pot"]);
const CRAFTER_ORIENT = { down: "down_north", up: "up_north", north: "north_up", south: "south_up", east: "east_up", west: "west_up" };

// block-state text, "" for none, or null if this container can't face that way
export function facingState(type, facing) {
    if (!facing || facing === "default") {
        return DOUBLE_CAPABLE.has(type) ? ` ["minecraft:cardinal_direction"="north"]` : "";
    }
    if (FACING_DIRECTION_TYPES.has(type)) {
        if (type === "minecraft:hopper" && facing === "up") return null;
        return ` ["facing_direction"=${FD[facing]}]`;
    }
    if (CARDINAL_TYPES.has(type)) {
        if (facing === "up" || facing === "down") return null;
        return ` ["minecraft:cardinal_direction"="${facing}"]`;
    }
    if (type === "minecraft:crafter") return ` ["orientation"="${CRAFTER_ORIENT[facing]}"]`;
    return null;
}

function setBlockSafe(dim, l, id, state) {
    try {
        const r = dim.runCommand(`setblock ${l.x} ${l.y} ${l.z} ${id}${state} replace`);
        return !r || r.successCount === undefined || r.successCount > 0;
    } catch (e) {
        return false;
    }
}

// true when every part of the container is loaded and none of them is the container block any more
export function containerGone(w) {
    try {
        const dim = world.getDimension(w.dimId);
        for (const l of w.locs) {
            const b = dim.getBlock(l);
            if (!b) return false; // unloaded: can't tell
            if (b.typeId === w.blockId) return false;
        }
        return w.locs.length > 0;
    } catch (e) {
        return false;
    }
}

// ───────────────────────── PARTICLES & BEAMS ─────────────────────────
const BEAM_TARGET_LABELS = ["None", "Container", "Event position", "Coordinates (textbox below)"];
const BEAM_TARGET_KEYS = ["none", "container", "event", "coords"];
export { BEAM_TARGET_LABELS, BEAM_TARGET_KEYS };
const EVENT_AREA_SCALE = 0.25;        // particles "around the event" use only this fraction of the HxV area
const PULSE_TICKS = 5;                // emitters fire 4 times a second
const MAX_BEAM_HEIGHT = 64;
const DEFAULT_PARTICLE_SECONDS = 60;  // used when the container has no limited stay time
const DEFAULT_AREA = { h: 4, v: 3 };

// Active particle/beam emitters: { dimId, parts, beams, beamPos, size, center, eventPos, endAt }
const emitters = [];

function fullParticleName(n) {
    return n.includes(":") ? n : `minecraft:${n}`;
}

// Particle syntax:  particle[,perSecond[,where]] ; particle2 ...
//   perSecond 1-400 (default 8)
//   where     c = around the container (full area), e = small area around the event, b = both (default c)
//   e.g.  minecraft:totem_particle,20,c ; minecraft:villager_happy,6,e
export function parseParticles(str) {
    const entries = [];
    const errors = [];

    for (const raw of String(str || "").split(";")) {
        const entry = raw.trim();
        if (!entry) continue;

        const f = entry.split(",").map((s) => s.trim());
        if (!SOUND_NAME.test(f[0])) { errors.push(`Particle: bad name "${f[0]}"`); continue; }
        if (f.length > 3) { errors.push(`Particle: too many fields in "${entry}" (particle,perSecond,where)`); continue; }

        const amount = readNum(f[1], 8, 1, 400);
        if (amount.err) { errors.push(`Particle: a number is invalid in "${entry}"`); continue; }

        const w = (f[2] || "c").toLowerCase();
        const where = { c: "c", container: "c", e: "e", event: "e", b: "b", both: "b" }[w];
        if (!where) { errors.push(`Particle: bad target "${f[2]}" in "${entry}" (use c, e or b)`); continue; }

        entries.push({ name: fullParticleName(f[0]), amount: Math.floor(amount.v), where });
    }
    return { entries, errors };
}

// Beam syntax:  particle[,height] ; particle2,height     (vertical column of particles, height 1-64)
export function parseBeams(str) {
    const entries = [];
    const errors = [];

    for (const raw of String(str || "").split(";")) {
        const entry = raw.trim();
        if (!entry) continue;

        const f = entry.split(",").map((s) => s.trim());
        if (!SOUND_NAME.test(f[0])) { errors.push(`Beam: bad particle name "${f[0]}"`); continue; }
        if (f.length > 2) { errors.push(`Beam: too many fields in "${entry}" (particle,height)`); continue; }

        const height = readNum(f[1], 20, 1, MAX_BEAM_HEIGHT);
        if (height.err) { errors.push(`Beam: height is invalid in "${entry}"`); continue; }

        entries.push({ name: fullParticleName(f[0]), height: Math.floor(height.v) });
    }
    return { entries, errors };
}

// Area syntax:  "16x16" = horizontal radius x vertical height in blocks ("16" = 16x16, empty = default)
export function parseSize(str) {
    const s = String(str || "").trim();
    if (!s) return { ...DEFAULT_AREA };
    const m = s.match(/^(\d+(?:\.\d+)?)\s*[xX*]\s*(\d+(?:\.\d+)?)$/) || s.match(/^(\d+(?:\.\d+)?)$/);
    if (!m) return { err: true };
    const h = parseFloat(m[1]);
    const v = m[2] !== undefined ? parseFloat(m[2]) : h;
    return { h: Math.min(64, Math.max(0, h)), v: Math.min(64, Math.max(0, v)) };
}

function containerCenter(ev, cpos) {
    const dbl = ev.containerSize === "double" && DOUBLE_CAPABLE.has(ev.containerType);
    const alongZ = ev.facing === "east" || ev.facing === "west";
    return { x: cpos.x + (dbl && !alongZ ? 1 : 0.5), y: cpos.y, z: cpos.z + (dbl && alongZ ? 1 : 0.5) };
}

// amount is per second; a pulse fires every PULSE_TICKS, the fraction is rolled so rates stay accurate
function pulseCount(perSecond) {
    const raw = (perSecond * PULSE_TICKS) / 20;
    let n = Math.floor(raw);
    if (Math.random() < raw - n) n++;
    return n;
}

function scatter(dim, name, c, h, v, n) {
    for (let i = 0; i < n; i++) {
        const r = h * Math.sqrt(Math.random());
        const a = Math.random() * Math.PI * 2;
        try {
            dim.spawnParticle(name, { x: c.x + Math.cos(a) * r, y: c.y + Math.random() * v, z: c.z + Math.sin(a) * r });
        } catch (e) {
            return; // unloaded chunk or unknown particle: skip the rest of this burst
        }
    }
}

function pulseEmitters() {
    if (emitters.length === 0) return;
    const now = system.currentTick;

    for (let i = emitters.length - 1; i >= 0; i--) {
        const em = emitters[i];
        if (now >= em.endAt) { emitters.splice(i, 1); continue; }

        let dim;
        try { dim = world.getDimension(em.dimId); } catch (e) { continue; }

        const small = { h: em.size.h * EVENT_AREA_SCALE, v: em.size.v * EVENT_AREA_SCALE };

        for (const p of em.parts) {
            const n = pulseCount(p.amount);
            if (n <= 0) continue;

            if (p.where === "c" || p.where === "b") {
                if (em.center) scatter(dim, p.name, em.center, em.size.h, em.size.v, n);
                else if (p.where === "c") scatter(dim, p.name, em.eventPos, em.size.h, em.size.v, n); // no container: use the event point
            }
            if (p.where === "e" || p.where === "b") {
                scatter(dim, p.name, em.eventPos, small.h, small.v, p.where === "b" ? Math.max(1, Math.ceil(n * 0.25)) : n);
            }
        }

        if (em.beamPos) {
            for (const b of em.beams) {
                for (let y = 0; y < b.height; y++) {
                    try {
                        dim.spawnParticle(b.name, { x: em.beamPos.x, y: em.beamPos.y + y, z: em.beamPos.z });
                    } catch (e) { break; }
                }
            }
        }
    }
}

// cpos = container position or null. lockTicks/stayTicks decide how long the visuals run
// (ticksOverride > 0 forces the duration, used when the particles are reconfigured on a live event).
function startVisuals(dim, ev, base, cpos, lockTicks, stayTicks, report, ticksOverride = 0) {
    const { entries: parts, errors: pErr } = parseParticles(ev.particles);
    const { entries: beams, errors: bErr } = parseBeams(ev.beams);
    for (const err of [...pErr, ...bErr]) report(`§c[Event] ${err}`);

    let size = parseSize(ev.particleSize);
    if (size.err) {
        report(`§c[Event] Particle area "${ev.particleSize}" is invalid (use e.g. 16x16), using ${DEFAULT_AREA.h}x${DEFAULT_AREA.v}.`);
        size = { ...DEFAULT_AREA };
    }

    const eventPos = { x: base.x + 0.5, y: base.y, z: base.z + 0.5 };
    const center = cpos ? containerCenter(ev, cpos) : null;

    let beamPos = null;
    const target = ev.beamTarget || "none";
    if (beams.length > 0) {
        if (target === "container") {
            beamPos = center ? { x: center.x, y: center.y + 1, z: center.z } : eventPos;
        } else if (target === "event") {
            beamPos = eventPos;
        } else if (target === "coords") {
            const v = parseVec(ev.beamCoords);
            if (v) beamPos = { x: v.x + 0.5, y: v.y, z: v.z + 0.5 };
            else report(`§c[Event] Beam coordinates "${ev.beamCoords}" are invalid, beam skipped.`);
        }
    }

    if (parts.length === 0 && !beamPos) return null;

    let ticks = ticksOverride > 0 ? ticksOverride : Math.round((Number(ev.particleSeconds) || 0) * 20);
    if (ticks <= 0) {
        ticks = cpos && stayTicks > 0 ? lockTicks + stayTicks : DEFAULT_PARTICLE_SECONDS * 20;
    }

    const em = {
        dimId: dim.id,
        parts,
        beams,
        beamPos,
        size,
        center,
        eventPos,
        endAt: system.currentTick + ticks
    };
    emitters.push(em);
    return em;
}

// ───────────────────────── LOOT LOGIC ─────────────────────────
function makeItem(token, amount) {
    const cfg = events_D.getCustomItemConfig(token);
    if (cfg) return events_D.buildCustomItem(cfg, token, amount);
    const id = token.includes(":") ? token : `minecraft:${token}`;
    return new ItemStack(id.toLowerCase(), amount);
}

// Decides how many stacks an amount is split into. Never exceeds the max stack size.
export function planStacks(amount, maxStack, splitChance, splitParts) {
    let parts = [amount];
    if (splitParts > 1 && amount > 1 && Math.random() * 100 < splitChance) {
        const n = Math.min(splitParts, amount); // can't split into more parts than items
        const base = Math.floor(amount / n);
        const rem = amount % n;
        parts = [];
        for (let i = 0; i < n; i++) parts.push(base + (i < rem ? 1 : 0));
    }

    const out = [];
    for (let p of parts) {
        while (p > maxStack) { out.push(maxStack); p -= maxStack; }
        if (p > 0) out.push(p);
    }
    return out;
}

// PHASE 1+2: every configured item is rolled on its own (chance %), the winners get a random count,
// and are split into stacks if the split roll succeeds. Returns the stacks to place + a log.
export function rollLoot(entries, report) {
    const stacks = [];
    const log = [];

    for (const e of entries) {
        const roll = Math.random() * 100; // 0 <= roll < 100, so chance 100 always wins
        if (roll >= e.chance) {
            log.push(`§7${e.id}: rolled ${Math.floor(roll)} (needs < ${e.chance}) -> not given`);
            continue;
        }

        const amount = randInt(e.min, e.max);
        if (amount <= 0) {
            log.push(`§7${e.id}: won the roll but the count rolled 0`);
            continue;
        }

        let maxStack;
        try {
            maxStack = makeItem(e.id, 1).maxAmount;
        } catch (err) {
            report(`§c[Event] Item "${e.id}" was not found, skipped.`);
            continue;
        }

        const parts = planStacks(amount, maxStack, e.splitChance, e.splitParts);
        for (const n of parts) stacks.push({ id: e.id, n, life: e.life });
        log.push(`§a${e.id}: x${amount} -> ${parts.length} stack${parts.length === 1 ? "" : "s"} [${parts.join(", ")}]`);
    }

    return { stacks, log };
}

// Finds the inventory container(s) at the given block locations.
function collectSpaces(dim, locs) {
    const found = [];
    for (const loc of locs) {
        try {
            const block = dim.getBlock(loc);
            const c = block?.getComponent("minecraft:inventory")?.container;
            if (c) found.push({ c, loc });
        } catch (e) {}
    }
    if (found.length === 0) return null;
    // If one half already exposes the whole 54-slot double chest, use only that
    if (found[0].c.size >= 54) return [found[0]];
    return found;
}

// "x y z" with an optional dimension word at the end (overworld / nether / the_end)
function parseLootSource(raw, defDim) {
    const str = String(raw || "").trim();
    const m = str.match(/^(.*?)[\s,]+(overworld|nether|the_end|end)$/i);
    let dimId = defDim.id;
    let coords = str;
    if (m) {
        coords = m[1];
        const d = m[2].toLowerCase();
        dimId = d === "overworld" ? "minecraft:overworld" : d === "nether" ? "minecraft:nether" : "minecraft:the_end";
    }
    const pos = parseVec(coords);
    if (!pos) return null;
    let dim = defDim;
    if (dimId !== defDim.id) {
        try { dim = world.getDimension(dimId); } catch (e) { return null; }
    }
    return { dim, pos };
}

// Copies the contents of an already filled container into the event container, then calls done().
function copyLootFrom(dim, destLocs, raw, report, done, tries = 0) {
    try {
        const src = parseLootSource(raw, dim);
        if (!src) {
            report(`§c[Event] Loot source "${raw}" is invalid (use x y z).`);
            return done();
        }
        const block = src.dim.getBlock(src.pos);
        if (!block) {
            if (tries < 5) {
                system.runTimeout(() => copyLootFrom(dim, destLocs, raw, report, done, tries + 1), 10);
                return;
            }
            report(`§c[Event] Loot source ${src.pos.x} ${src.pos.y} ${src.pos.z} is in an unloaded area.`);
            return done();
        }
        const sc = block.getComponent("minecraft:inventory")?.container;
        if (!sc) {
            report(`§c[Event] No container at the loot source ${src.pos.x} ${src.pos.y} ${src.pos.z}.`);
            return done();
        }
        const spaces = collectSpaces(dim, destLocs);
        if (!spaces) {
            if (tries < 10) {
                system.runTimeout(() => copyLootFrom(dim, destLocs, raw, report, done, tries + 1), 2);
                return;
            }
            report("§c[Event] The event container has no inventory, loot source was not copied.");
            return done();
        }
        // snapshot first (the source may be the same kind of block)
        const items = [];
        for (let i = 0; i < sc.size; i++) {
            const it = sc.getItem(i);
            items.push(it ? it.clone() : undefined);
        }
        let idx = 0;
        let lost = 0;
        for (const sp of spaces) {
            for (let s = 0; s < sp.c.size; s++) {
                sp.c.setItem(s, idx < items.length ? items[idx] : undefined);
                idx++;
            }
        }
        for (let i = idx; i < items.length; i++) if (items[i]) lost++;
        if (lost > 0) report(`§e[Event] The loot source is bigger than the event container, ${lost} stack(s) did not fit.`);
    } catch (e) {
        report(`§c[Event] Could not copy the loot source: ${e}`);
    }
    done();
}

// opts = { endSounds: [], debug: bool }
function fillContainer(dim, locs, entries, report, wantDouble, tries, opts) {
    const spaces = collectSpaces(dim, locs);
    if (!spaces) {
        if (tries < 10) {
            system.runTimeout(() => fillContainer(dim, locs, entries, report, wantDouble, tries + 1, opts), 2);
            return;
        }
        report("§c[Event] The container block has no inventory (unsupported block, or the area is not loaded).");
        return;
    }

    const total = spaces.reduce((n, s) => n + s.c.size, 0);
    if (wantDouble && total < 54) {
        report("§e[Event] The two chests did not merge into a double chest on this version; loot was spread over both.");
    }

    // PHASE 1+2: roll everything first
    const { stacks, log } = rollLoot(entries, report);
    if (opts.debug) for (const line of log) report(`§8[Loot] ${line}`);

    // PHASE 3: every empty slot of the whole container, shuffled -> each stack goes to its own random slot
    const slots = [];
    for (const s of spaces) {
        for (let i = 0; i < s.c.size; i++) {
            if (!s.c.getItem(i)) slots.push({ c: s.c, loc: s.loc, idx: i });
        }
    }
    shuffle(slots);

    const dimId = dim.id;
    let placed = 0;
    let skipped = 0;

    for (const st of stacks) {
        const slot = slots.pop();
        if (!slot) { skipped++; continue; }
        try {
            const item = makeItem(st.id, st.n);
            slot.c.setItem(slot.idx, item);
            placed++;
            if (st.life > 0) {
                pending.push({
                    dimId,
                    loc: slot.loc,
                    idx: slot.idx,
                    typeId: item.typeId,
                    expire: system.currentTick + st.life,
                    tries: 0
                });
            }
        } catch (err) {
            report(`§c[Event] Could not place "${st.id}".`);
        }
    }

    if (skipped > 0) report(`§e[Event] The container ran out of space, ${skipped} stack${skipped === 1 ? "" : "s"} left out.`);
    report(`§a[Event] Container filled (${placed} stack${placed === 1 ? "" : "s"}).`);
}

// Removes items whose lifetime ran out, if they are still in the slot they were placed in.
function processExpiry() {
    if (pending.length === 0) return;
    const now = system.currentTick;

    for (let i = pending.length - 1; i >= 0; i--) {
        const p = pending[i];
        if (now < p.expire) continue;

        let done = true;
        try {
            const block = world.getDimension(p.dimId).getBlock(p.loc);
            if (!block) throw new Error("not loaded");
            const cont = block.getComponent("minecraft:inventory")?.container;
            if (cont) {
                const it = cont.getItem(p.idx);
                if (it && it.typeId === p.typeId) cont.setItem(p.idx, undefined);
            }
        } catch (e) {
            p.tries++;
            if (p.tries < 60) { p.expire = now + 100; done = false; } // chunk unloaded, try again later
        }
        if (done) pending.splice(i, 1);
    }
}

// ───────────────────────── PLACEHOLDERS ─────────────────────────
// Usable in the broadcast text of an event:
//   (all prefixed with e., e.g. [e.event] [e.id] [e.x]; list in PLACEHOLDER_HELP)
//   [player.used] [event] [event.id] [coordinates] [x] [y] [z] [dimension]
//   [container] [container.type] [container.coordinates] [container.size]
//   [countdown] [stay] [structures] [container.structures] [loot]
//   [active] (names of all running events) [active.count] [time.mc] [time.real]
export const PLACEHOLDER_HELP = "[e.player.used] [e.event] [e.id] [e.coordinates] [e.x] [e.y] [e.z] [e.dimension] [e.container] [e.container.coordinates] [e.countdown] [e.stay] [e.structures] [e.container.structures] [e.loot] [e.active] [e.active.count] [time.mc] [time.real] [date.real] [e.name] [e.uid] [e.structures.count] [e.loot.count] [e.container.state] [e.container.opens] [e.container.disappears] [players] [players.list] [world.day]";

function fillPlaceholders(text, inst) {
    const ev = inst.ev;
    const b = inst.base;
    const names = getActive().map((i) => i.name);
    const structs = ev.useEventStructures ? parseStructures(ev.eventStructures).entries.map((s) => s.name).join(", ") : "";
    const cstructs = ev.useContainerStructures ? parseStructures(ev.containerStructures).entries.map((s) => s.name).join(", ") : "";
    const loot = ev.useChest ? parseLoot(ev.loot).entries.map((e) => e.id.replace(/^minecraft:/, "")).join(", ") : "";
    const type = ev.useChest ? String(ev.containerType).replace("minecraft:", "") : "none";
    const now = new Date();
    const map = {
        "player.used": inst.by,
        "coordinates": `${b.x}, ${b.y}, ${b.z}`,
        "x": b.x, "y": b.y, "z": b.z,
        "event": inst.name,
        "event.id": ev.id,
        "dimension": inst.dimId.replace("minecraft:", ""),
        "container": type,
        "container.type": type,
        "container.coordinates": inst.cpos ? `${inst.cpos.x}, ${inst.cpos.y}, ${inst.cpos.z}` : "none",
        "container.size": ev.useChest ? (ev.containerSize === "double" ? "double" : "single") : "none",
        "countdown": Number(ev.countdown) > 0 ? `${ev.countdown}s` : "none",
        "stay": Number(ev.stay) > 0 ? `${ev.stay}s` : "infinite",
        "structures": structs || "none",
        "container.structures": cstructs || "none",
        "loot": loot || "none",
        "active": names.join(", ") || "none",
        "active.count": names.length,
        "time.mc": currentMcClock(),
        "time.real": `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`,
        "date.real": `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
        "event.name": inst.name,
        "event.uid": inst.uid,
        "structures.count": structs ? structs.split(", ").length : 0,
        "loot.count": loot ? loot.split(", ").length : 0,
        "container.state": !inst.locs ? "not placed" : (!inst.opened && system.currentTick < inst.unlockAt ? "locked" : "open"),
        "container.opens": inst.locs && !inst.opened ? fmtTime(inst.unlockAt - system.currentTick) : "now",
        "container.disappears": inst.locs && inst.removeAt ? fmtTime(inst.removeAt - system.currentTick) : "never",
        "players": world.getAllPlayers().length,
        "players.list": world.getAllPlayers().map((p) => p.name).join(", ") || "none",
        "world.day": (() => { try { return world.getDay(); } catch (e) { return "?"; } })()
    };
    // every event placeholder starts with "e." so it never clashes with other [..] text
    const emap = {};
    // global (not event-specific) placeholders keep their plain names
    const GLOBAL = ["time.mc", "time.real", "date.real", "players", "players.list", "world.day"];
    for (const k of Object.keys(map)) {
        if (GLOBAL.includes(k)) emap[k] = map[k];
        else emap[k === "event" ? "e.event" : "e." + k.replace(/^event\./, "")] = map[k];
    }
    return String(text).replace(/\\n/g, "\n").replace(/\[([a-zA-Z_.]+)\]/g, (m, k) => {
        const v = emap[k.toLowerCase()];
        return v === undefined ? m : String(v);
    });
}

// event placeholders outside an event (admin chat, broadcasts): they use the newest running event.
// [e.name:ID] / [e.x:ID] etc. picks a running event by its ID or live number. No running event = "none".
export function fillEventText(text) {
    let out = String(text);
    if (!/\[(e\.[a-zA-Z_.]+(:[a-zA-Z0-9_\-]+)?|time\.mc|time\.real|date\.real|players|players\.list|world\.day)\]/i.test(out)) return out;
    const live = getActive();
    // [e.key:ID] -> that event
    out = out.replace(/\[(e\.[a-zA-Z_.]+):([a-zA-Z0-9_\-]+)\]/g, (m, k, id) => {
        const inst = findActive(id)[0];
        return inst ? fillPlaceholders(`[${k}]`, inst) : "none";
    });
    const newest = live[live.length - 1];
    if (newest) out = fillPlaceholders(out, newest);
    else {
        // no event running: global ones still work, event ones say "none"
        out = fillPlaceholders(out.replace(/\[e\.[a-zA-Z_.]+\]/g, "none"), { ev: {}, base: { x: 0, y: 0, z: 0 }, name: "", dimId: "", by: "" });
    }
    return out;
}

// ───────────────────────── ACTIVATION ─────────────────────────
function placeStructures(dim, base, list, report) {
    let any = false;
    for (const s of list) {
        try {
            const struct = world.structureManager.get(s.name);
            if (!struct) { report(`§c[Event] Structure "${s.name}" not found.`); continue; }
            world.structureManager.place(
                struct,
                dim,
                { x: base.x + s.dx, y: base.y + s.dy, z: base.z + s.dz },
                { integrity: s.integrity }
            );
            any = true;
        } catch (e) {
            report(`§c[Event] Could not place structure "${s.name}" (is the area loaded?).`);
        }
    }
    return any;
}

function placeContainerBlocks(dim, pos, ev, report) {
    const wantDouble = ev.containerSize === "double" && DOUBLE_CAPABLE.has(ev.containerType);
    if (ev.containerSize === "double" && !DOUBLE_CAPABLE.has(ev.containerType)) {
        report("§e[Event] Only chests can be double, using a single container.");
    }

    const facing = ev.facing || "default";
    let state = facingState(ev.containerType, facing);
    if (state === null) {
        report(`§e[Event] ${String(ev.containerType).replace("minecraft:", "")} can't face "${facing}", using the default facing.`);
        state = facingState(ev.containerType, "default");
    }

    // the second chest sits beside the first one, across the direction the chests face
    const locs = [pos];
    if (wantDouble) {
        const alongZ = facing === "east" || facing === "west";
        locs.push(alongZ ? { x: pos.x, y: pos.y, z: pos.z + 1 } : { x: pos.x + 1, y: pos.y, z: pos.z });
    }

    for (const l of locs) {
        if (setBlockSafe(dim, l, ev.containerType, state)) continue;
        if (state && setBlockSafe(dim, l, ev.containerType, "")) {
            report("§e[Event] The facing could not be applied on this version, placed with the default facing.");
            continue;
        }
        report("§c[Event] Could not place the container (is the area loaded?).");
        return null;
    }
    return { locs, wantDouble };
}

// Removes the container block(s) (and everything inside) when the stay time is over.
function removeContainer(dim, locs, tries) {
    try {
        for (const l of locs) {
            if (!dim.getBlock(l)) throw new Error("not loaded");
        }
        for (const l of locs) {
            dim.runCommand(`setblock ${l.x} ${l.y} ${l.z} air replace`);
            locked.delete(lockKey(dim.id, l));
        }
    } catch (e) {
        if (tries < 60) system.runTimeout(() => removeContainer(dim, locs, tries + 1), 100); // chunk unloaded, retry
    }
}

// ctx = { dimension, location, player? }  ("here" = ctx.location). Returns the live event (or null on a bad position).
export function activateEvent(ev, ctx) {
    const report = (msg) => {
        try {
            if (ctx.player) ctx.player.sendMessage(msg);
            else events_D.notifyOwners(msg);
        } catch (e) {}
    };

    const dim = ctx.dimension;
    let base;
    if (!ev.position || ev.position.trim().toLowerCase() === "here") {
        base = { x: Math.floor(ctx.location.x), y: Math.floor(ctx.location.y), z: Math.floor(ctx.location.z) };
    } else {
        base = parseVec(ev.position);
        if (!base) { report(`§c[Event] "${ev.name || ev.id}": bad position "${ev.position}".`); return null; }
    }

    // the live event: everything the manager menu can change lives on this object
    const inst = {
        uid: ++uidSeq,
        evId: ev.id,
        name: ev.name || ev.id,
        ev: { ...ev },
        dimId: dim.id,
        base,
        cpos: null,
        locs: null,
        wantDouble: false,
        blockId: ev.containerType,
        unlockAt: 0,
        removeAt: 0,
        stayTicks: 0,
        opened: true,
        ended: false,
        pending: false,
        emitter: null,
        endSounds: [],
        nextCheck: system.currentTick + 20,
        by: ctx.player ? ctx.player.name : "Server",
        report
    };
    active.push(inst);

    let cpos = null;
    if (ev.useChest) {
        const off = parseVec(ev.containerOffset) || { x: 0, y: 0, z: 0 };
        cpos = { x: base.x + off.x, y: base.y + off.y, z: base.z + off.z };
        inst.cpos = cpos;
    }

    // broadcast to everyone
    if (ev.useBroadcast && ev.broadcast) {
        try { world.sendMessage(fillPlaceholders(ev.broadcast, inst)); } catch (e) {}
    }

    // sounds
    if (ev.useActivationSound) {
        const { entries, errors } = parseSounds(ev.activationSound);
        for (const err of errors) report(`§c[Event] ${err}`);
        playSounds(dim, base, entries);
    }
    let endSounds = [];
    if (ev.useEndSound) {
        const { entries, errors } = parseSounds(ev.endSound);
        for (const err of errors) report(`§c[Event] ${err}`);
        endSounds = entries;
    }
    inst.endSounds = endSounds;

    let spawnSounds = [];
    if (ev.useSpawnSound) {
        const { entries, errors } = parseSounds(ev.spawnSound);
        for (const err of errors) report(`§c[Event] ${err}`);
        spawnSounds = entries;
    }

    // 1) structures for the event itself
    if (ev.useEventStructures) {
        const { entries, errors } = parseStructures(ev.eventStructures);
        for (const err of errors) report(`§c[Event] ${err}`);
        placeStructures(dim, base, entries, report);
    }

    // 2) container (+ its own structures, placed first so the container block is never overwritten)
    const visLock = Math.round((Number(ev.countdown) || 0) * 20);
    const visStay = Math.round((Number(ev.stay) || 0) * 20);
    if (ev.useChest) {
        inst.pending = true;

        let placedStructure = false;
        if (ev.useContainerStructures) {
            const { entries, errors } = parseStructures(ev.containerStructures);
            for (const err of errors) report(`§c[Event] ${err}`);
            placedStructure = placeStructures(dim, cpos, entries, report);
        }

        const { errors: lootErrors } = parseLoot(ev.loot);
        for (const err of lootErrors) report(`§c[Event] ${err}`);

        system.runTimeout(() => {
            inst.pending = false;
            if (inst.ended) return;
            const placed = placeContainerBlocks(dim, cpos, ev, report);
            if (!placed) {
                if (ev.removeWithContainer) endInstance(inst, false); // no container -> no particles
                return;
            }
            playSounds(dim, cpos, spawnSounds);

            inst.locs = placed.locs;
            inst.wantDouble = placed.wantDouble;
            inst.stayTicks = visStay;
            inst.unlockAt = system.currentTick + visLock;
            inst.removeAt = visStay > 0 ? inst.unlockAt + visStay : 0;
            inst.opened = visLock <= 0;
            if (!inst.opened) lockInstance(inst); // countdown: nobody can open/break the container until it ends

            system.runTimeout(() => { if (!inst.ended) populate(inst, false); }, 3);
        }, placedStructure ? 4 : 0);
    }

    // 3) particles + beams (around the container and/or the event point)
    inst.emitter = startVisuals(dim, ev, base, cpos, visLock, visStay, report);

    report(`§a[Event] "${ev.name || ev.id}" activated.`);
    return inst;
}

// ───────────────────────── LIVE EVENTS ─────────────────────────
// Helpers used by the "Manage current events" menu, the scriptevents and the scheduler (eventmgr.js).
const tickNow = () => system.currentTick;
const dimOfInst = (inst) => world.getDimension(inst.dimId);

export function getActive() {
    return active.filter((i) => !i.ended);
}

// key = "all", a live event number (uid) or an event ID
export function findActive(key) {
    const k = String(key || "").trim().toLowerCase();
    const list = getActive();
    if (!k) return [];
    if (k === "all") return list;
    if (/^\d+$/.test(k)) return list.filter((i) => i.uid === parseInt(k));
    return list.filter((i) => String(i.evId).toLowerCase() === k);
}

function lockInstance(inst) {
    if (!inst.locs) return;
    for (const l of inst.locs) locked.set(lockKey(inst.dimId, l), { inst });
}

function unlockInstance(inst) {
    if (!inst.locs) return;
    for (const l of inst.locs) locked.delete(lockKey(inst.dimId, l));
}

function stopVisuals(inst) {
    if (inst.emitter) {
        inst.emitter.endAt = 0;
        inst.emitter = null;
    }
}

// keeps the particles running exactly as long as the container (unless a fixed particle time is set)
function syncVisuals(inst) {
    if (inst.emitter && !(Number(inst.ev.particleSeconds) > 0) && inst.removeAt) inst.emitter.endAt = inst.removeAt;
}

// fills (or refills) the container of a live event. clear = empty it first.
function populate(inst, clear) {
    if (!inst.locs) return false;
    let dim;
    try { dim = dimOfInst(inst); } catch (e) { return false; }
    const ev = inst.ev;
    const report = inst.report;

    const go = () => fillContainer(dim, inst.locs, parseLoot(ev.loot).entries, report, inst.wantDouble, 0, { debug: !!ev.debugLoot });
    const withPfdcut = () => {
        if (!ev.pfdcut) return go();
        const tryPf = (n) => {
            const sp = collectSpaces(dim, inst.locs);
            if (!sp) {
                if (n < 10) return system.runTimeout(() => tryPf(n + 1), 2);
                report("§c[PFDCUT] The event container has no inventory.");
                return go();
            }
            try { applyPfdcut(dim, sp.map((x) => x.c), ev.pfdcut, report, "PFDCUT"); } catch (e) { report(`§c[PFDCUT] ${e}`); }
            go();
        };
        tryPf(0);
    };

    if (clear) {
        const sp = collectSpaces(dim, inst.locs);
        if (sp) for (const s of sp) for (let i = 0; i < s.c.size; i++) s.c.setItem(i, undefined);
    }
    if (ev.lootSource) copyLootFrom(dim, inst.locs, ev.lootSource, report, withPfdcut);
    else withPfdcut();
    return true;
}

// Ends a live event. removeBlock = also delete the container block(s).
export function endInstance(inst, removeBlock = false) {
    if (inst.ended) return;
    inst.ended = true;
    stopVisuals(inst);
    unlockInstance(inst);
    if (removeBlock && inst.locs) {
        try { removeContainer(dimOfInst(inst), inst.locs, 0); } catch (e) {}
    }
    const i = active.indexOf(inst);
    if (i >= 0) active.splice(i, 1);
}

function openInstance(inst) {
    inst.opened = true;
    unlockInstance(inst);
    try { playSounds(dimOfInst(inst), inst.cpos, inst.endSounds); } catch (e) {}
    inst.report(`§a[Event] "${inst.name}": the container can be opened now!`);
}

// skips the countdown. The stay time starts counting from now.
export function openNow(inst) {
    if (inst.ended) return "§cThat event already ended.";
    if (!inst.locs) return "§cThe container isn't placed (yet).";
    if (inst.opened) return "§eThe container is already open.";
    const t = tickNow();
    inst.unlockAt = t;
    if (inst.stayTicks > 0) inst.removeAt = t + inst.stayTicks;
    openInstance(inst);
    syncVisuals(inst);
    return "§aThe container is open now.";
}

// delta in ticks (negative = shorten). Changes the countdown while locked, otherwise the disappear timer.
export function adjustTimer(inst, delta) {
    if (inst.ended) return "§cThat event already ended.";
    const t = tickNow();
    if (inst.locs && !inst.opened) {
        const nu = Math.max(t, inst.unlockAt + delta);
        const d = nu - inst.unlockAt;
        inst.unlockAt = nu;
        if (inst.removeAt) inst.removeAt += d;
        syncVisuals(inst);
        if (nu <= t) { openInstance(inst); return "§aThe countdown is over, the container is open."; }
        return `§aThe countdown now ends in ${fmtTime(nu - t)}.`;
    }
    if (inst.locs && inst.removeAt) {
        inst.removeAt = Math.max(t, inst.removeAt + delta);
        syncVisuals(inst);
        return inst.removeAt <= t ? "§eThe container disappears now." : `§aThe container now disappears in ${fmtTime(inst.removeAt - t)}.`;
    }
    if (inst.locs && delta > 0) {
        inst.removeAt = t + delta;
        syncVisuals(inst);
        return `§aIt had no disappear timer, now it disappears in ${fmtTime(delta)}.`;
    }
    return "§cThis event has no timer to change.";
}

// (re)locks the container for N seconds from now. 0 = open now.
export function setLockTime(inst, seconds) {
    if (inst.ended) return "§cThat event already ended.";
    if (!inst.locs) return "§cThe container isn't placed (yet).";
    if (!(seconds > 0)) return openNow(inst);
    const t = tickNow();
    const nu = t + Math.round(seconds * 20);
    const from = inst.opened ? t : inst.unlockAt; // an open container pauses its stay time while locked
    const d = nu - from;
    inst.unlockAt = nu;
    if (inst.removeAt) inst.removeAt += d;
    inst.opened = false;
    lockInstance(inst);
    syncVisuals(inst);
    return `§aThe container is locked for ${fmtTime(nu - t)}.`;
}

// the container disappears N seconds from now. 0 = never.
export function setDisappear(inst, seconds) {
    if (inst.ended) return "§cThat event already ended.";
    if (!inst.locs) return "§cThe container isn't placed (yet).";
    const t = tickNow();
    if (!(seconds > 0)) {
        inst.removeAt = 0;
        inst.stayTicks = 0;
        return "§aThe container will stay forever.";
    }
    inst.removeAt = t + Math.round(seconds * 20);
    inst.stayTicks = Math.max(20, inst.removeAt - Math.max(t, inst.unlockAt));
    syncVisuals(inst);
    return `§aThe container disappears in ${fmtTime(inst.removeAt - t)}.`;
}

// patch can hold: particles, beams, beamTarget, beamCoords, particleSize, particleSeconds
export function setParticles(inst, patch) {
    if (inst.ended) return "§cThat event already ended.";
    Object.assign(inst.ev, patch);
    stopVisuals(inst);
    const t = tickNow();
    const secs = Number(inst.ev.particleSeconds) || 0;
    const ticks = secs > 0 ? Math.round(secs * 20) : inst.removeAt ? Math.max(20, inst.removeAt - t) : DEFAULT_PARTICLE_SECONDS * 20;
    try {
        inst.emitter = startVisuals(dimOfInst(inst), inst.ev, inst.base, inst.cpos, 0, 0, inst.report, ticks);
    } catch (e) {
        return "§cCould not start the particles.";
    }
    return inst.emitter ? "§aParticles and beams updated." : "§eNo particles or beams are running now.";
}

export function refillInstance(inst) {
    if (inst.ended) return "§cThat event already ended.";
    if (!inst.locs) return "§cThe container isn't placed (yet).";
    return populate(inst, true) ? "§aRefilling the container..." : "§cCould not refill it (is the area loaded?).";
}

// every 5 ticks: opens containers whose countdown ended, removes the ones whose time is up, cleans up ended events
function processInstances() {
    if (active.length === 0) return;
    const now = system.currentTick;

    for (let i = active.length - 1; i >= 0; i--) {
        const inst = active[i];
        try {
            if (inst.ended) { active.splice(i, 1); continue; }

            if (inst.locs) {
                if (!inst.opened && now >= inst.unlockAt) openInstance(inst);
                if (inst.removeAt && now >= inst.removeAt) { endInstance(inst, true); continue; }
                if (now >= inst.nextCheck) {
                    inst.nextCheck = now + 20;
                    if (inst.ev.removeWithContainer && containerGone({ dimId: inst.dimId, locs: inst.locs, blockId: inst.blockId })) {
                        endInstance(inst, false); // the container was broken: remove bar, particles and beams too
                        continue;
                    }
                }
            } else if (!inst.pending && (!inst.emitter || now >= inst.emitter.endAt)) {
                endInstance(inst, false); // nothing left running
            }
        } catch (e) {}
    }
}

// ───────────────────────── VALIDATION ─────────────────────────
function validateEvent(ev, player) {
    const problems = [];

    // particles + beams
    {
        const p = parseParticles(ev.particles);
        const b = parseBeams(ev.beams);
        problems.push(...p.errors, ...b.errors);
        if (parseSize(ev.particleSize).err) problems.push(`Particle area "${ev.particleSize}" must look like 16x16`);
        const target = ev.beamTarget || "none";
        if (target === "coords" && !parseVec(ev.beamCoords)) problems.push("Beam target is Coordinates but the coordinates are invalid (use x y z)");
        if (target === "container" && !ev.useChest) problems.push("Beam target is Container but the event has no container, the event position is used");
        if (target !== "none" && b.entries.length === 0) problems.push("A beam target is set but the beam list is empty");
        if (target === "none" && b.entries.length > 0) problems.push("The beam list is filled but the beam target is None, no beam will show");

        // test-spawn each particle once at the editor so unknown names are caught
        if (player) {
            const names = new Set([...p.entries.map((e) => e.name), ...b.entries.map((e) => e.name)]);
            for (const n of names) {
                try {
                    const l = player.location;
                    player.dimension.spawnParticle(n, { x: l.x, y: l.y + 2, z: l.z });
                } catch (e) {
                    problems.push(`Particle "${n}" was not found`);
                }
            }
        }
    }

    if (ev.useChest) {
        const { entries, errors } = parseLoot(ev.loot);
        problems.push(...errors);
        for (const e of entries) {
            try { makeItem(e.id, 1); } catch (err) { problems.push(`Loot: item "${e.id}" was not found`); }
        }
        if (ev.containerSize === "double" && !DOUBLE_CAPABLE.has(ev.containerType)) {
            problems.push("Only chests can be double, others will be single");
        }
    }

    const checkStructures = (str) => {
        const { entries, errors } = parseStructures(str);
        problems.push(...errors);
        for (const s of entries) {
            let ok = false;
            try { ok = !!world.structureManager.get(s.name); } catch (e) {}
            if (!ok) problems.push(`Structure "${s.name}" was not found`);
        }
    };
    if (ev.useEventStructures) checkStructures(ev.eventStructures);
    if (ev.useContainerStructures) checkStructures(ev.containerStructures);

    if (ev.lootSource && !parseLootSource(ev.lootSource, world.getDimension("overworld"))) problems.push(`Loot source "${ev.lootSource}" is invalid (use x y z, optional dimension at the end)`);
    if (ev.pfdcut) { const pf = parsePfdcut(ev.pfdcut, world.getDimension("overworld")); if (pf.err) problems.push(`PFDCUT: ${pf.err}`); }
    if (ev.useActivationSound) problems.push(...parseSounds(ev.activationSound).errors);
    if (ev.useSpawnSound) problems.push(...parseSounds(ev.spawnSound).errors);
    if (ev.useEndSound) problems.push(...parseSounds(ev.endSound).errors);

    return problems;
}

// ───────────────────────── MENUS ─────────────────────────
export async function openEventsMenu(player) {
    try {
        const events = getEvents();
        const live = getActive().length;
        const scheduled = events_D.scheduleCount ? events_D.scheduleCount() : 0;
        const form = new ActionFormData()
            .title("Events")
            .body(`${events.length ? "Select an event or create a new one:" : "No events yet."}\n§7Running now: ${live} | Scheduled: ${scheduled}\n/scriptevent event:menu | event:active | event:run <id>`)
            .button("§a+ Add Event")
            .button(`§6Manage current events (${live})`)
            .button(`§6Scheduled events (${scheduled})`);
        for (const e of events) {
            form.button(`${e.name || e.id}\n§8ID: ${e.id} | ${e.useChest ? String(e.containerType).replace("minecraft:", "") : "no container"}`);
        }
        form.button("§c<- Back");

        const res = await events_D.showForm(form, player);
        if (res.canceled) return;
        if (res.selection === 0) return editEvent(player, null);
        if (res.selection === 1) return events_D.openEventManager ? events_D.openEventManager(player) : undefined;
        if (res.selection === 2) return events_D.openScheduleMenu ? events_D.openScheduleMenu(player) : undefined;
        if (res.selection === events.length + 3) return events_D.openMainMenu(player);
        const ev = events[res.selection - 3];
        if (ev) openEventActions(player, ev.id);
    } catch (e) {
        console.error(e);
    }
}

async function openEventActions(player, id) {
    try {
        const ev = getEvent(id);
        if (!ev) return openEventsMenu(player);

        const res = await events_D.showForm(
            new ActionFormData()
                .title(`Event: ${ev.id}`)
                .body(`Name: ${ev.name || ev.id}\nPosition: ${ev.position || "here"}\nContainer: ${ev.useChest ? String(ev.containerType).replace("minecraft:", "") : "none"}\nRun anywhere: /scriptevent event:run ${ev.id}\nSchedule: /scriptevent event:schedule ${ev.id} <time> [repeat]`)
                .button("Activate here (my position)")
                .button("Edit")
                .button("Schedule this event")
                .button("§cDelete Event")
                .button("<- Back"),
            player
        );
        if (res.canceled) return;

        if (res.selection === 0) {
            activateEvent(ev, { dimension: player.dimension, location: player.location, player });
        } else if (res.selection === 1) {
            editEvent(player, ev);
        } else if (res.selection === 2) {
            if (events_D.openScheduleForm) events_D.openScheduleForm(player, ev.id);
        } else if (res.selection === 3) {
            world.setDynamicProperty(`${EVENT_PREFIX}${ev.id}`, undefined);
            player.sendMessage(`§cEvent '${ev.id}' deleted.`);
            openEventsMenu(player);
        } else {
            openEventsMenu(player);
        }
    } catch (e) {
        console.error(e);
    }
}

async function editEvent(player, ex) {
    try {
        const typeNames = CONTAINER_TYPES.map((t) => t.replace("minecraft:", ""));
        const typeIdx = ex ? Math.max(0, CONTAINER_TYPES.indexOf(ex.containerType)) : 0;
        const sizeIdx = ex && ex.containerSize === "double" ? 1 : 0;
        const beamIdx = ex ? Math.max(0, BEAM_TARGET_KEYS.indexOf(ex.beamTarget)) : 0;
        const facingIdx = ex ? Math.max(0, FACING_KEYS.indexOf(ex.facing)) : 0;

        const res = await events_D.showForm(
            new ModalFormData()
                .title(ex ? "Edit Event" : "New Event")
                .textField("Event ID (letters, numbers, _ -)", "treasure", ex ? ex.id : "")
                .textField("Event name", "Treasure drop", ex ? ex.name || "" : "")
                .textField("Event position ('here' = where it is activated, or x y z)", "here", ex ? ex.position || "here" : "here")
                .toggle("Use container in this event", ex ? !!ex.useChest : false)
                .dropdown("Container type", typeNames, typeIdx)
                .dropdown("Container size", SIZE_LABELS, sizeIdx)
                .dropdown("Container facing (Default = chests north)", FACING_LABELS, facingIdx)
                .textField("Container offset from event position (x y z)", "1 0 0", ex ? ex.containerOffset || "1 0 0" : "1 0 0")
                .textField(
                    "Loot: item,count,chance%,split%,parts,ticks ; next item (item = minecraft id or Item Giver ID, ticks 0 = stays)",
                    "minecraft:diamond,1-4,25,50,5,60;432,4-5,54,95,3,0",
                    ex ? ex.loot || "" : ""
                )
                .textField("Countdown in seconds: nobody can open/break the container until it ends (0 = no lock)", "30", ex ? String(ex.countdown || 0) : "0")
                .textField("How long the container stays, in seconds, counted after the countdown (0 = infinite)", "120", ex ? String(ex.stay || 0) : "0")
                .toggle("Show action bar with the countdown and container state", ex ? ex.showBar !== false : true)
                .toggle("Load structures on event activation", ex ? !!ex.useEventStructures : false)
                .textField("Event structures: name,integrity ; name2,integrity (optional ,dx,dy,dz)", "ruins,80;camp,100", ex ? ex.eventStructures || "" : "")
                .toggle("Use custom structure along with container", ex ? !!ex.useContainerStructures : false)
                .textField("Container structures: name,integrity ; name2,integrity (optional ,dx,dy,dz)", "altar,100", ex ? ex.containerStructures || "" : "")
                .toggle("Play sound on event activation", ex ? !!ex.useActivationSound : false)
                .textField("Activation sound: sound,volume,pitch,all ; sound2 (volume 1 = ~16 blocks, 'all' = everyone hears it)", "random.levelup,1,1", ex ? ex.activationSound || "" : "")
                .toggle("Play sound when the container spawns", ex ? !!ex.useSpawnSound : false)
                .textField("Container spawn sound: sound,volume,pitch,all ; sound2", "random.pop,1,1", ex ? ex.spawnSound || "" : "")
                .toggle("Play sound when the countdown ends (container unlocks)", ex ? !!ex.useEndSound : false)
                .textField("Countdown-end sound: sound,volume,pitch,all ; sound2", "random.break,1,1", ex ? ex.endSound || "" : "")
                .toggle("Broadcast a message to all players on activation", ex ? !!ex.useBroadcast : false)
                .textField(`Broadcast text, \\n = new line. Placeholders: ${PLACEHOLDER_HELP}`, "§6[e.player.used] started §e[e.event] §6at [e.coordinates] §7([e.container.coordinates]) Active: [e.active.count]", ex ? ex.broadcast || "" : "")
                .dropdown("Beam target (vertical particle beam)", BEAM_TARGET_LABELS, beamIdx)
                .textField("Beam coordinates x y z (only used when Beam target = Coordinates)", "100 64 -200", ex ? ex.beamCoords || "" : "")
                .textField("Beams: particle,height ; particle2,height (height 1-64)", "minecraft:end_rod,30;minecraft:villager_happy,12", ex ? ex.beams || "" : "")
                .textField("Particles: particle,per-second,where ; ... (where: c = container, e = small area at event, b = both)", "minecraft:totem_particle,20,c;minecraft:villager_happy,6,e", ex ? ex.particles || "" : "")
                .textField("Particle area, horizontal x vertical in blocks (e.g. 16x16)", "16x16", ex ? ex.particleSize || "" : "")
                .textField("Particle time in seconds (0 = while the container stays, or 60s if it stays forever / no container)", "0", ex ? String(ex.particleSeconds || 0) : "0")
                .toggle("If the container disappears, remove everything (action bar, particles, beams)", ex ? !!ex.removeWithContainer : true)
                .toggle("Show loot roll log when activated (debug)", ex ? !!ex.debugLoot : false)
                .textField("Loot from an already filled container: its coordinates (x y z, optional dimension at the end). Copied first, then the loot list fills empty slots. Empty = off", "100 64 -200", ex ? ex.lootSource || "" : "")
                .textField("PFDCUT template: a filled double chest, x1 y1 z1, x2 y2 z2 (optional dimension at the end). Empty = off", "100 64 -200, 101 64 -200", ex ? ex.pfdcut || "" : ""),
            player
        );
        if (res.canceled) return openEventsMenu(player);

        const [
            idRaw, nameRaw, posRaw, useChest, typeSel, sizeSel, facingSel, offRaw, loot, countdownRaw, stayRaw, showBar,
            useEventStructures, eventStructures, useContainerStructures, containerStructures,
            useActivationSound, activationSound, useSpawnSound, spawnSound, useEndSound, endSound, useBroadcast, broadcast,
            beamSel, beamCoordsRaw, beamsRaw, particlesRaw, particleSizeRaw, particleSecondsRaw, removeWithContainer, debugLoot, lootSourceRaw, pfdcutRaw
        ] = res.formValues;

        const id = String(idRaw).trim();
        if (!VALID_ID.test(id)) { player.sendMessage("§cInvalid ID! Use letters, numbers, _ or - only."); return; }
        if ((!ex || ex.id !== id) && getEvent(id)) { player.sendMessage("§cAn event with that ID already exists!"); return; }

        const position = String(posRaw).trim() || "here";
        if (position.toLowerCase() !== "here" && !parseVec(position)) {
            player.sendMessage("§cBad event position. Use 'here' or three numbers like: 100 64 -200");
            return;
        }
        const containerOffset = String(offRaw).trim() || "0 0 0";
        if (!parseVec(containerOffset)) {
            player.sendMessage("§cBad container offset. Use three numbers like: 1 0 0");
            return;
        }

        const countdown = readNum(String(countdownRaw).trim(), 0, 0, 10000000);
        const stay = readNum(String(stayRaw).trim(), 0, 0, 10000000);
        if (countdown.err || stay.err) {
            player.sendMessage("§cCountdown and stay time must be numbers of seconds (0 = off / infinite).");
            return;
        }

        const particleSeconds = readNum(String(particleSecondsRaw).trim(), 0, 0, 10000000);
        if (particleSeconds.err) {
            player.sendMessage("§cParticle time must be a number of seconds (0 = automatic).");
            return;
        }

        const ev = {
            id,
            name: String(nameRaw).trim() || id,
            position: position.toLowerCase() === "here" ? "here" : position,
            useChest,
            containerType: CONTAINER_TYPES[typeSel] || CONTAINER_TYPES[0],
            containerSize: sizeSel === 1 ? "double" : "single",
            facing: FACING_KEYS[facingSel] || "default",
            containerOffset,
            loot: String(loot).trim(),
            countdown: countdown.v,
            stay: stay.v,
            showBar,
            useEventStructures,
            eventStructures: String(eventStructures).trim(),
            useContainerStructures,
            containerStructures: String(containerStructures).trim(),
            useActivationSound,
            activationSound: String(activationSound).trim(),
            useSpawnSound,
            spawnSound: String(spawnSound).trim(),
            useEndSound,
            endSound: String(endSound).trim(),
            useBroadcast,
            broadcast: String(broadcast).trim(),
            beamTarget: BEAM_TARGET_KEYS[beamSel] || "none",
            beamCoords: String(beamCoordsRaw).trim(),
            beams: String(beamsRaw).trim(),
            particles: String(particlesRaw).trim(),
            particleSize: String(particleSizeRaw).trim(),
            particleSeconds: particleSeconds.v,
            removeWithContainer,
            debugLoot,
            lootSource: String(lootSourceRaw || "").trim(),
            pfdcut: String(pfdcutRaw || "").trim()
        };

        if (JSON.stringify(ev).length > MAX_PROP_LENGTH) {
            player.sendMessage("§cThis event is too large to save, shorten the loot or structure lists.");
            return;
        }

        if (ex && ex.id !== id) world.setDynamicProperty(`${EVENT_PREFIX}${ex.id}`, undefined);
        world.setDynamicProperty(`${EVENT_PREFIX}${id}`, JSON.stringify(ev));
        player.sendMessage(`§aEvent '${id}' saved.`);

        for (const p of validateEvent(ev, player)) player.sendMessage(`§c[Event check] ${p}`);

        openEventsMenu(player);
    } catch (e) {
        console.error(e);
    }
}

// ───────────────────────── INIT ─────────────────────────
export function initEvents(deps) {
    events_D = deps;

    system.runInterval(processExpiry, 5);
    system.runInterval(updateBars, 10);
    system.runInterval(pulseEmitters, PULSE_TICKS);
    system.runInterval(processInstances, 5);

    // while the countdown runs: no opening, using or breaking the container
    const denyIfLocked = (ev) => {
        const lock = getLock(ev.block);
        if (!lock) return;
        ev.cancel = true;
        const left = Math.max(1, Math.ceil((lock.until - system.currentTick) / 20));
        const player = ev.player;
        system.run(() => {
            try { abSet(player, `§cLocked! It can be opened in ${left}s`); } catch (e) {}
        });
    };
    try { world.beforeEvents.playerInteractWithBlock.subscribe(denyIfLocked); } catch (e) { console.warn("playerInteractWithBlock not available, container lock disabled."); }
    try { world.beforeEvents.playerBreakBlock.subscribe(denyIfLocked); } catch (e) { console.warn("playerBreakBlock not available."); }

    // /scriptevent event:run <id>  -> works from players, NPCs, command blocks (uses their position as "here")
    system.afterEvents.scriptEventReceive.subscribe((e) => {
        try {
            if (e.id !== "event:run") return;
            const id = (e.message || "").trim();
            if (!id) return;

            const ev = getEvent(id);
            let player = null;
            let dimension;
            let location;

            if (e.sourceEntity) {
                dimension = e.sourceEntity.dimension;
                location = e.sourceEntity.location;
                if (e.sourceEntity.typeId === "minecraft:player") player = e.sourceEntity;
            } else if (e.sourceBlock) {
                dimension = e.sourceBlock.dimension;
                location = e.sourceBlock.location;
            } else {
                return;
            }

            if (!ev) {
                const msg = `§c[Event] No event with ID '${id}'.`;
                if (player) player.sendMessage(msg); else events_D.notifyOwners(msg);
                return;
            }
            activateEvent(ev, { dimension, location, player });
        } catch (err) {
            console.error("event:run error:", err);
        }
    });
}

export const __test = { facingState, containerGone, emitters, bars: active, active, parseParticles, parseBeams, parseSize, parseLoot, parseStructures, parseSounds, planStacks, rollLoot, parseVec, processExpiry, pending };

// ═════════════════ PART: eventmgr ═════════════════
// Event manager (running events) + event scheduler.
//  - "Manage current events": destroy, add/shorten time, open now, lock again, disappear time, particles, refill, teleport
//  - Schedules: Minecraft time ("13000", "night") or real time ("30s", "10m", "2h", "1h30m")
// Scriptevents: event:menu | active | list | destroy | open | add | shorten | lock | disappear | refill |
//               schedule | unschedule | schedules   (see handleEventManagerScriptEvent)

let eventmgr_D = null;
const SCHED_KEY = "event_schedules";
let schedules = [];
let lastTod = null;

// ───────────── time parsing ─────────────
// real time: 30s, 10m, 2h, 1d, 1h30m (also decimals). plain number = seconds. Returns seconds or null.
export function parseSeconds(str) {
    const s = String(str || "").trim().toLowerCase();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
    const unit = { s: 1, m: 60, h: 3600, d: 86400 };
    let total = 0;
    const rest = s.replace(/(\d+(?:\.\d+)?)\s*([smhd])/g, (all, n, u) => { total += parseFloat(n) * unit[u]; return ""; }).trim();
    return rest || total <= 0 ? null : total;
}

const MC_WORDS = { sunrise: 23000, day: 1000, noon: 6000, sunset: 12000, night: 13000, midnight: 18000 };

// Schedule time: "13000" / "night" = Minecraft time (no unit), "30s" "10m" "2h" = real time from now.
// Returns { kind: "mc", tod } | { kind: "real", seconds } | null
export function parseScheduleTime(str) {
    const s = String(str || "").trim().toLowerCase();
    if (!s) return null;
    if (MC_WORDS[s] !== undefined) return { kind: "mc", tod: MC_WORDS[s] };
    if (/^\d+$/.test(s)) return { kind: "mc", tod: parseInt(s) % 24000 };
    const sec = parseSeconds(s);
    return sec && sec > 0 ? { kind: "real", seconds: sec } : null;
}

function fmtSeconds(sec) {
    return fmtTime(Math.round(sec * 20));
}

// ───────────── schedule storage ─────────────
function loadSchedules() {
    try { schedules = JSON.parse(world.getDynamicProperty(SCHED_KEY) || "[]"); } catch (e) { schedules = []; }
    if (!Array.isArray(schedules)) schedules = [];
}
function saveSchedules() {
    world.setDynamicProperty(SCHED_KEY, JSON.stringify(schedules));
}
export function scheduleCount() {
    return schedules.length;
}

let sidSeq = 0;
function addSchedule(eventId, timeText, repeat, dimId, loc, by) {
    const t = parseScheduleTime(timeText);
    if (!t) return { err: `Bad time "${timeText}". Minecraft time: 13000 or day/noon/sunset/night/midnight/sunrise. Real time: 30s, 10m, 2h.` };
    if (!getEvent(eventId)) return { err: `No event with ID '${eventId}'.` };
    sidSeq = Math.max(sidSeq, ...schedules.map((s) => s.sid), 0) + 1;
    const s = {
        sid: sidSeq,
        eventId,
        kind: t.kind,
        tod: t.tod ?? 0,
        every: t.seconds ? Math.round(t.seconds * 1000) : 0,
        fireAt: t.seconds ? Date.now() + Math.round(t.seconds * 1000) : 0,
        repeat: repeat ? 1 : 0,
        dim: dimId,
        loc: { x: Math.floor(loc.x), y: Math.floor(loc.y), z: Math.floor(loc.z) },
        by: by || "Server",
        text: String(timeText).trim()
    };
    schedules.push(s);
    saveSchedules();
    return { s };
}

function describeSchedule(s) {
    const rep = s.repeat ? " | repeats" : "";
    if (s.kind === "mc") {
        let tod = 0;
        try { tod = world.getTimeOfDay(); } catch (e) {}
        const wait = ((s.tod - tod + 24000) % 24000) || 24000;
        return `MC time ${s.tod} (${mcClock(s.tod)}) | in ${fmtTime(wait)}${rep}`;
    }
    return `in ${fmtSeconds(Math.max(0, (s.fireAt - Date.now()) / 1000))}${s.repeat ? ` | every ${fmtSeconds(s.every / 1000)}` : ""}`;
}

function fireSchedule(s) {
    const ev = getEvent(s.eventId);
    if (!ev) { eventmgr_D.notifyOwners(`§c[Schedule] Event '${s.eventId}' no longer exists, schedule removed.`); return false; }
    let dim;
    try { dim = world.getDimension(s.dim); } catch (e) { eventmgr_D.notifyOwners(`§c[Schedule] Unknown dimension for '${s.eventId}'.`); return false; }
    activateEvent(ev, { dimension: dim, location: s.loc });
    return true;
}

function tickSchedules() {
    if (schedules.length === 0) { try { lastTod = world.getTimeOfDay(); } catch (e) {} return; }
    let tod = null;
    try { tod = world.getTimeOfDay(); } catch (e) {}
    const now = Date.now();
    let changed = false;

    for (const s of [...schedules]) {
        try {
            let fire = false;
            if (s.kind === "real") {
                if (now >= s.fireAt) {
                    fire = true;
                    if (s.repeat) s.fireAt = now + s.every;
                }
            } else if (tod !== null && lastTod !== null && tod !== lastTod) {
                // fires when the clock passes the target (also across midnight and /time set)
                fire = lastTod < tod
                    ? s.tod > lastTod && s.tod <= tod
                    : s.tod > lastTod || s.tod <= tod;
            }
            if (!fire) continue;
            const ok = fireSchedule(s);
            if (!ok || !s.repeat) schedules = schedules.filter((x) => x.sid !== s.sid);
            changed = true;
        } catch (e) {}
    }
    if (changed) saveSchedules();
    if (tod !== null) lastTod = tod;
}

// ───────────── manage current events ─────────────
function statusText(inst) {
    const t = system.currentTick;
    const parts = [];
    if (!inst.locs) parts.push(inst.pending ? "placing container" : "no container");
    else if (!inst.opened) parts.push(`§cLOCKED§8 ${fmtTime(inst.unlockAt - t)}`);
    else parts.push("§aOPEN§8");
    if (inst.locs) parts.push(inst.removeAt ? `gone in ${fmtTime(inst.removeAt - t)}` : "stays forever");
    return parts.join(" | ");
}

function detailText(inst) {
    const t = system.currentTick;
    const b = inst.base;
    const lines = [
        `Event: ${inst.name} (ID ${inst.evId}, #${inst.uid})`,
        `Started by: ${inst.by}`,
        `Position: ${b.x} ${b.y} ${b.z} (${inst.dimId.replace("minecraft:", "")})`
    ];
    if (inst.cpos) lines.push(`Container: ${String(inst.blockId).replace("minecraft:", "")} at ${inst.cpos.x} ${inst.cpos.y} ${inst.cpos.z}`);
    if (inst.locs) {
        lines.push(inst.opened ? "State: open" : `State: locked, opens in ${fmtTime(inst.unlockAt - t)}`);
        lines.push(inst.removeAt ? `Disappears in: ${fmtTime(inst.removeAt - t)}` : "Disappears: never");
    } else {
        lines.push("Container: none / not placed");
    }
    lines.push(`Particles: ${inst.emitter ? "running" : "off"}`);
    return lines.join("\n");
}

export async function openEventManager(player) {
    const list = getActive();
    const form = new ActionFormData()
        .title("Current events")
        .body(list.length ? "Select a running event:" : "No events are running right now.");
    for (const i of list) form.button(`${i.name}\n§8${statusText(i)}`);
    if (list.length) form.button(`§cDestroy all (${list.length})`);
    form.button("§c<- Back");

    const res = await eventmgr_D.showForm(form, player);
    if (res.canceled) return;
    if (res.selection < list.length) return openInstanceMenu(player, list[res.selection].uid);
    if (list.length && res.selection === list.length) {
        if (!(await eventmgr_D.confirmDelete(player, `all ${list.length} running events`))) return openEventManager(player);
        for (const i of list) endInstance(i, true);
        player.sendMessage("§cAll running events were destroyed.");
        return openEventManager(player);
    }
    openEventsMenu(player);
}

const byUid = (uid) => getActive().find((i) => i.uid === uid) || null;

async function openInstanceMenu(player, uid) {
    const inst = byUid(uid);
    if (!inst) { player.sendMessage("§eThat event is over."); return openEventManager(player); }

    const res = await eventmgr_D.showForm(
        new ActionFormData()
            .title(inst.name)
            .body(`${detailText(inst)}\n\n§7/scriptevent event:destroy ${inst.evId}`)
            .button("Teleport to it")
            .button("§aOpen now (skip countdown)")
            .button("Add time...")
            .button("Shorten time...")
            .button("Lock / set countdown...")
            .button("Disappear time...")
            .button("Particles and beams...")
            .button("Refill loot now")
            .button("Refresh this screen")
            .button("§cDestroy (remove container, stop everything)")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    const say = (m) => player.sendMessage(m);
    switch (res.selection) {
        case 0: {
            if (!inst.cpos && !inst.base) break;
            const p = inst.cpos || inst.base;
            try { player.teleport({ x: p.x + 0.5, y: p.y + 1, z: p.z + 0.5 }, { dimension: world.getDimension(inst.dimId) }); } catch (e) { say("§cCould not teleport (area not loaded?)."); }
            break;
        }
        case 1: say(openNow(inst)); break;
        case 2: return timeForm(player, inst, 1);
        case 3: return timeForm(player, inst, -1);
        case 4: return lockForm(player, inst);
        case 5: return disappearForm(player, inst);
        case 6: return particlesForm(player, inst);
        case 7: say(refillInstance(inst)); break;
        case 8: break;
        case 9:
            if (!(await eventmgr_D.confirmDelete(player, `the running event "${inst.name}"`))) break;
            endInstance(inst, true);
            say(`§cEvent "${inst.name}" destroyed.`);
            return openEventManager(player);
        default: return openEventManager(player);
    }
    openInstanceMenu(player, uid);
}

async function timeForm(player, inst, sign) {
    const res = await eventmgr_D.showForm(
        new ModalFormData()
            .title(sign > 0 ? "Add time" : "Shorten time")
            .textField(`${sign > 0 ? "Add" : "Remove"} time: 30 (seconds), 30s, 5m, 1h. Changes the countdown while locked, otherwise the disappear timer`, "30s", ""),
        player
    );
    if (res.canceled) return openInstanceMenu(player, inst.uid);
    const sec = parseSeconds(res.formValues[0]);
    if (!sec) { player.sendMessage("§cBad time. Use 30, 30s, 5m or 1h."); return timeForm(player, inst, sign); }
    if (inst.ended) return openEventManager(player);
    player.sendMessage(adjustTimer(inst, sign * Math.round(sec * 20)));
    openInstanceMenu(player, inst.uid);
}

async function lockForm(player, inst) {
    const res = await eventmgr_D.showForm(
        new ModalFormData()
            .title("Lock / countdown")
            .textField("Lock the container for this long from now (30s, 5m, 1h). 0 = open it now", "60s", ""),
        player
    );
    if (res.canceled) return openInstanceMenu(player, inst.uid);
    const raw = res.formValues[0].trim();
    const sec = raw === "0" ? 0 : parseSeconds(raw);
    if (sec === null) { player.sendMessage("§cBad time."); return lockForm(player, inst); }
    player.sendMessage(setLockTime(inst, sec));
    openInstanceMenu(player, inst.uid);
}

async function disappearForm(player, inst) {
    const res = await eventmgr_D.showForm(
        new ModalFormData()
            .title("Disappear time")
            .textField("The container disappears this long from now (30s, 5m, 1h). 0 = never", "5m", ""),
        player
    );
    if (res.canceled) return openInstanceMenu(player, inst.uid);
    const raw = res.formValues[0].trim();
    const sec = raw === "0" ? 0 : parseSeconds(raw);
    if (sec === null) { player.sendMessage("§cBad time."); return disappearForm(player, inst); }
    player.sendMessage(setDisappear(inst, sec));
    openInstanceMenu(player, inst.uid);
}

async function particlesForm(player, inst) {
    const ev = inst.ev;
    const beamIdx = Math.max(0, BEAM_TARGET_KEYS.indexOf(ev.beamTarget));
    const res = await eventmgr_D.showForm(
        new ModalFormData()
            .title("Particles and beams")
            .toggle("Stop all particles and beams", false)
            .textField("Particles: particle,per-second,where ; ... (where: c, e, b)", "minecraft:totem_particle,20,c", ev.particles || "")
            .textField("Beams: particle,height ; ...", "minecraft:end_rod,30", ev.beams || "")
            .dropdown("Beam target", BEAM_TARGET_LABELS, beamIdx)
            .textField("Beam coordinates x y z (target = Coordinates)", "100 64 -200", ev.beamCoords || "")
            .textField("Particle area, e.g. 16x16", "16x16", ev.particleSize || "")
            .textField("Particle time in seconds from now (0 = until the container is gone, or 60s)", "0", String(ev.particleSeconds || 0)),
        player
    );
    if (res.canceled) return openInstanceMenu(player, inst.uid);

    const [stop, particles, beams, target, coords, area, secs] = res.formValues;
    const n = Number(String(secs).trim() || 0);
    if (!Number.isFinite(n) || n < 0) { player.sendMessage("§cParticle time must be a number of seconds."); return particlesForm(player, inst); }
    if (coords.trim() && BEAM_TARGET_KEYS[target] === "coords" && !parseVec(coords)) { player.sendMessage("§cBad beam coordinates."); return particlesForm(player, inst); }
    if (inst.ended) return openEventManager(player);

    if (stop) {
        player.sendMessage(setParticles(inst, { particles: "", beams: "", beamTarget: "none" }));
    } else {
        player.sendMessage(setParticles(inst, {
            particles: particles.trim(), beams: beams.trim(), beamTarget: BEAM_TARGET_KEYS[target] || "none",
            beamCoords: coords.trim(), particleSize: area.trim(), particleSeconds: n
        }));
    }
    if (inst.ended) return openEventManager(player);
    openInstanceMenu(player, inst.uid);
}

// ───────────── schedule menus ─────────────
export async function openScheduleMenu(player) {
    const form = new ActionFormData()
        .title("Scheduled events")
        .body(`${schedules.length ? "Select a schedule:" : "Nothing scheduled."}\n§7Minecraft time: 13000 / night | Real time: 30s, 10m, 2h\n/scriptevent event:schedule <id> <time> [repeat]`)
        .button("§a+ Schedule an event");
    for (const s of schedules) form.button(`${s.eventId}\n§8${describeSchedule(s)}`);
    form.button("<- Back");

    const res = await eventmgr_D.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return openScheduleForm(player, null);
    if (res.selection === schedules.length + 1) return openEventsMenu(player);
    const s = schedules[res.selection - 1];
    if (s) openScheduleActions(player, s.sid);
}

export async function openScheduleForm(player, eventId) {
    const events = getEvents();
    if (!events.length) { player.sendMessage("§cCreate an event first."); return openEventsMenu(player); }
    const idx = eventId ? Math.max(0, events.findIndex((e) => e.id === eventId)) : 0;

    const res = await eventmgr_D.showForm(
        new ModalFormData()
            .title("Schedule event")
            .dropdown("Event", events.map((e) => `${e.name || e.id} (${e.id})`), idx)
            .textField("Time. Minecraft time: just a number (0-23999) or day/noon/sunset/night/midnight/sunrise. Real time from now: add s, m or h (30s, 10m, 2h, 1h30m)", "13000  or  30m", "")
            .toggle("Repeat (Minecraft time: every day, real time: every time that interval passes)", false)
            .toggle("Run at my current position (for events whose position is 'here')", true),
        player
    );
    if (res.canceled) return eventId ? undefined : openScheduleMenu(player);

    const [evIdx, time, repeat] = res.formValues;
    const ev = events[evIdx];
    const out = addSchedule(ev.id, time, repeat, player.dimension.id, player.location, player.name);
    if (out.err) { player.sendMessage(`§c${out.err}`); return openScheduleForm(player, ev.id); }
    player.sendMessage(`§aScheduled '${ev.id}': ${describeSchedule(out.s)}.`);
    openScheduleMenu(player);
}

async function openScheduleActions(player, sid) {
    const s = schedules.find((x) => x.sid === sid);
    if (!s) return openScheduleMenu(player);

    const res = await eventmgr_D.showForm(
        new ActionFormData()
            .title(`Schedule: ${s.eventId}`)
            .body(`${describeSchedule(s)}\nTime text: ${s.text}\nRepeat: ${s.repeat ? "yes" : "no"}\nPlace: ${s.loc.x} ${s.loc.y} ${s.loc.z} (${s.dim.replace("minecraft:", "")})\nBy: ${s.by}`)
            .button("Run now")
            .button("Change time")
            .button(s.repeat ? "Turn repeat OFF" : "Turn repeat ON")
            .button("§cCancel schedule")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) { fireSchedule(s); return openScheduleActions(player, sid); }
    if (res.selection === 1) {
        const r = await eventmgr_D.showForm(
            new ModalFormData().title("Change time").textField("Minecraft time: 13000 / night. Real time from now: 30s, 10m, 2h", "13000  or  30m", s.text),
            player
        );
        if (!r.canceled) {
            const t = parseScheduleTime(r.formValues[0]);
            if (!t) player.sendMessage("§cBad time.");
            else {
                s.kind = t.kind; s.text = r.formValues[0].trim();
                s.tod = t.tod ?? 0; s.every = t.seconds ? Math.round(t.seconds * 1000) : 0;
                s.fireAt = t.seconds ? Date.now() + s.every : 0;
                saveSchedules();
                player.sendMessage("§aTime changed.");
            }
        }
        return openScheduleActions(player, sid);
    }
    if (res.selection === 2) { s.repeat = s.repeat ? 0 : 1; saveSchedules(); return openScheduleActions(player, sid); }
    if (res.selection === 3) {
        schedules = schedules.filter((x) => x.sid !== sid);
        saveSchedules();
        player.sendMessage("§cSchedule cancelled.");
    }
    openScheduleMenu(player);
}

// ───────────── scriptevents ─────────────
// event:menu | event:active | event:list | event:destroy <id|uid|all> | event:open <id|all>
// event:add <id|all> <time> | event:shorten <id|all> <time> | event:lock <id|all> <time>
// event:disappear <id|all> <time|0> | event:refill <id|all>
// event:schedule <eventId> <time> [repeat] | event:unschedule <eventId|all> | event:schedules
export function handleEventManagerScriptEvent(e) {
    const sub = e.id.slice("event:".length);
    if (sub === "run") return; // handled in events.js

    const sender = e.sourceEntity && e.sourceEntity.typeId === "minecraft:player" ? e.sourceEntity : null;
    const src = e.sourceEntity || e.sourceBlock;
    if (!src) return;
    if (sender && !eventmgr_D.isOwner(sender)) { sender.sendMessage("§cYou don't have permission to do this."); return; }
    const say = (m) => { if (sender) sender.sendMessage(m); else eventmgr_D.notifyOwners(m); };

    const parts = String(e.message || "").trim().split(/\s+/).filter(Boolean);
    const key = parts[0] || "";

    if (sub === "menu") { if (sender) openEventsMenu(sender); return; }
    if (sub === "active" || sub === "manage") { if (sender) openEventManager(sender); return; }
    if (sub === "schedules") { if (sender) openScheduleMenu(sender); return; }
    if (sub === "list") {
        const list = getActive();
        if (!list.length) return say("§7No events are running.");
        for (const i of list) say(`§e#${i.uid} §f${i.name} §7(${i.evId}) §8${statusText(i)}`);
        return;
    }

    if (sub === "schedule") {
        if (parts.length < 2) return say("§eUsage: event:schedule <eventId> <time> [repeat]   (time: 13000 | night | 30s | 10m | 2h)");
        const repeat = /^(repeat|true|yes|1)$/i.test(parts[2] || "");
        const out = addSchedule(parts[0], parts[1], repeat, src.dimension.id, src.location, sender ? sender.name : "Command");
        return say(out.err ? `§c${out.err}` : `§aScheduled '${parts[0]}': ${describeSchedule(out.s)}.`);
    }
    if (sub === "unschedule") {
        if (!key) return say("§eUsage: event:unschedule <eventId|all>");
        const before = schedules.length;
        schedules = schedules.filter((s) => key.toLowerCase() !== "all" && s.eventId.toLowerCase() !== key.toLowerCase());
        saveSchedules();
        return say(before === schedules.length ? `§cNo schedule for '${key}'.` : `§aRemoved ${before - schedules.length} schedule(s).`);
    }

    const targets = findActive(key);
    if (!["destroy", "open", "add", "shorten", "lock", "disappear", "refill"].includes(sub)) {
        return say("§cUnknown event command. Use event:menu, active, list, run, destroy, open, add, shorten, lock, disappear, refill, schedule, unschedule or schedules.");
    }
    if (!key) return say(`§eUsage: event:${sub} <event id | number | all>${["add", "shorten", "lock", "disappear"].includes(sub) ? " <time>" : ""}`);
    if (!targets.length) return say(`§cNo running event '${key}'. Use event:list.`);

    let sec = 0;
    if (["add", "shorten", "lock", "disappear"].includes(sub)) {
        const raw = parts[1] || "";
        sec = raw === "0" ? 0 : parseSeconds(raw);
        if (sec === null || (["add", "shorten"].includes(sub) && !sec)) return say(`§eUsage: event:${sub} <event> <time like 30s, 5m, 1h>`);
    }
    for (const inst of targets) {
        if (sub === "destroy") { endInstance(inst, true); say(`§cEvent "${inst.name}" destroyed.`); }
        else if (sub === "open") say(openNow(inst));
        else if (sub === "add") say(adjustTimer(inst, Math.round(sec * 20)));
        else if (sub === "shorten") say(adjustTimer(inst, -Math.round(sec * 20)));
        else if (sub === "lock") say(setLockTime(inst, sec));
        else if (sub === "disappear") say(setDisappear(inst, sec));
        else if (sub === "refill") say(refillInstance(inst));
    }
}

export function initEventManager(d) {
    eventmgr_D = d;
    system.run(loadSchedules);
    system.runInterval(tickSchedules, 20);
    system.afterEvents.scriptEventReceive.subscribe((e) => {
        try {
            if (e.id.startsWith("event:")) handleEventManagerScriptEvent(e);
        } catch (err) {
            console.error("event manager scriptevent error:", err);
        }
    });
}
