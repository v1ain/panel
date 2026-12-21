import { world, system, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { setBar } from "./core.js";

// ═════════════════ PART: javamech ═════════════════
const abSet = (p, t) => setBar(p, "java", t, 4);

// Java Mechanics: Java-style attack cooldown + heal-on-eat.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.

let javamech_deps = null;
const CD_KEY = "javacd_config";
const SAT_KEY = "javasat_config";

const CD_DEFAULTS = {
    enabled: 0,
    pvpOnly: 0,        // 1 = only player-vs-player hits are weakened (mobs are NOT affected)
    minScale: 0.2,     // Java: a spam-click hit still does 20% damage
    showBar: 1,        // 0 off, 1 bar while charging + READY flash, 2 always (READY while idle)
    debug: 0,          // chat messages explaining every hit (why it was or wasn't weakened)
    showHit: 0,        // shows the damage % of each hit on the action bar (good for testing)
    resetOnSwitch: 1,
    who: "",
    fistSpeed: 4,
    overrides: ""
};
const SAT_DEFAULTS = {
    respawnSaturation: "",
    showBar: 0,
    healMode: 0,       // 0 off, 1 fixed heal when eating, 2 scaled by food points restored
    healAmount: "2",   // HP (2 = 1 heart) for mode 1
    perFood: "1",      // HP per hunger point restored for mode 2
    nonFood: "potion;milk_bucket;ominous_bottle"
};

let cd = null, sat = null;
function load(key, defaults) {
    let raw = {};
    try { raw = JSON.parse(world.getDynamicProperty(key) || "{}"); } catch (e) {}
    return { ...defaults, ...raw };
}
const getCd = () => cd || (cd = load(CD_KEY, CD_DEFAULTS));
const getSat = () => sat || (sat = load(SAT_KEY, SAT_DEFAULTS));
function javamech_num(v, d, min = -Infinity, max = Infinity) {
    const n = parseFloat(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
}
function javamech_tokens(str) {
    return String(str || "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
}

// ───────────── hunger / saturation access ─────────────
function comp(p, name) {
    for (const id of [`minecraft:${name}`, name]) {
        try { const c = p.getComponent(id); if (c) return c; } catch (e) {}
    }
    return null;
}

export function snapshotVitals(p) {
    const s = comp(p, "player.saturation");
    if (!s) return null;
    return { h: comp(p, "player.hunger")?.currentValue, s: s.currentValue, x: comp(p, "player.exhaustion")?.currentValue };
}
export function restoreVitals(p, snap) {
    if (!snap) return;
    const put = (name, v) => {
        if (v === undefined) return;
        try { const c = comp(p, name); if (c && Math.abs(c.currentValue - v) > 0.001) c.setCurrentValue(v); } catch (e) {}
    };
    put("player.hunger", snap.h);
    put("player.saturation", snap.s);
    put("player.exhaustion", snap.x);
}

// ───────────── Java attack speeds ─────────────
const TIER_AXE = { wooden: 0.8, stone: 0.8, iron: 0.9, golden: 1.0, diamond: 1.0, netherite: 1.0 };
const TIER_HOE = { wooden: 1.0, stone: 2.0, iron: 3.0, golden: 1.0, diamond: 4.0, netherite: 4.0 };

function baseSpeed(typeId, fist) {
    const id = typeId.replace("minecraft:", "");
    const [tier, kind] = id.split("_");
    if (kind === "sword") return 1.6;
    if (kind === "axe") return TIER_AXE[tier] ?? 1.0;
    if (kind === "hoe") return TIER_HOE[tier] ?? 1.0;
    if (kind === "pickaxe") return 1.2;
    if (kind === "shovel") return 1.0;
    if (id === "trident") return 1.1;
    if (id === "mace") return 0.6;
    return fist;
}

let overrideCache = { text: null, map: new Map() };
function overrides() {
    const text = getCd().overrides;
    if (overrideCache.text === text) return overrideCache.map;
    const map = new Map();
    for (const part of String(text || "").split(";")) {
        const i = part.lastIndexOf(":");
        if (i < 1) continue;
        const key = part.slice(0, i).trim().toLowerCase();
        const v = parseFloat(part.slice(i + 1));
        if (key && v > 0) map.set(key.includes(":") ? key : `minecraft:${key}`, v);
    }
    overrideCache = { text, map };
    return map;
}

function heldSpeed(player) {
    const c = getCd();
    let typeId = "";
    try { typeId = player.getComponent("inventory")?.container?.getItem(player.selectedSlotIndex)?.typeId || ""; } catch (e) {}
    if (typeId) {
        const o = overrides().get(typeId);
        if (o) return o;
    }
    return typeId ? baseSpeed(typeId, Math.max(0.1, c.fistSpeed)) : Math.max(0.1, c.fistSpeed);
}

const lastHit = new Map();   // playerId -> tick of last attack / slot switch
const lastSlot = new Map();
const readyUntil = new Map();
const readyShown = new Map(); // playerId -> the lastHit value READY was already shown for

function affected(player) {
    const list = javamech_tokens(getCd().who);
    return list.length === 0 || list.some((t) => javamech_deps.matchesToken(player, t));
}

function bar(fraction) {
    const total = 20;
    const full = Math.round(fraction * total);
    return `§e${"|".repeat(full)}§8${"|".repeat(total - full)}`;
}

function tickCooldown() {
    const c = getCd();
    if (!c.enabled) return;
    const now = system.currentTick;
    for (const p of world.getAllPlayers()) {
        try {
            const slot = p.selectedSlotIndex;
            if (lastSlot.get(p.id) !== slot) {
                if (lastSlot.has(p.id) && c.resetOnSwitch) lastHit.set(p.id, now);
                lastSlot.set(p.id, slot);
            }
            if (!c.showBar || now % 2 !== 0 || !affected(p)) continue;

            const last = lastHit.get(p.id);
            if (last === undefined) {
                if (c.showBar === 2) abSet(p, "§a▌");
                continue;
            }
            const need = Math.max(1, 20 / heldSpeed(p));
            const t = (now - last) / need;
            if (t < 1) {
                abSet(p, `${bar(t)}`);
            } else {
                // charged: flash READY for 1 second once, or keep it on in "always" mode
                if (readyShown.get(p.id) !== last) {
                    readyShown.set(p.id, last);
                    readyUntil.set(p.id, now + 20);
                }
                if (c.showBar === 2 || now < (readyUntil.get(p.id) || 0)) abSet(p, "§a▌");
            }
        } catch (e) {}
    }
}

function dbg(player, text) {
    try { player.sendMessage(`§8[Cooldown] §7${text}`); } catch (e) {}
}

// every landed hit counts as a swing, even when Bedrock's 10-tick invulnerability blocks the damage
// (in Java every click restarts the cooldown, so spam-clicking keeps you weak).
// The update is delayed 1 tick so a damage event in the same tick still sees the previous swing.
function onHitEntity(ev) {
    const c = getCd();
    if (!c.enabled) return;
    const atk = ev.damagingEntity;
    if (!atk || atk.typeId !== "minecraft:player") return;
    const now = system.currentTick;
    if (c.debug) dbg(atk, `swing registered (tick ${now})`);
    system.runTimeout(() => { lastHit.set(atk.id, now); }, 1);
}

function javamech_onHurt(ev) {
    const c = getCd();
    if (!c.enabled) return;
    const src = ev.damageSource;
    const atk = src?.damagingEntity;
    const isPlayer = atk && atk.typeId === "minecraft:player";
    if (!isPlayer) return;

    if (src.cause !== "entityAttack") { if (c.debug) dbg(atk, `ignored: damage cause is "${src.cause}", not a melee hit`); return; }
    if (c.pvpOnly && ev.hurtEntity.typeId !== "minecraft:player") { if (c.debug) dbg(atk, "ignored: 'Only player vs player' is ON and the target isn't a player"); return; }
    if (!affected(atk)) { if (c.debug) dbg(atk, "ignored: you are not in the 'who is affected' list"); return; }

    const now = system.currentTick;
    const last = lastHit.get(atk.id);
    lastHit.set(atk.id, now);

    // Fair PvP already heals this hit back completely: healing it here too would give the victim extra health
    if (ev.hurtEntity.typeId === "minecraft:player" && isShielded(atk, ev.hurtEntity)) return;

    let scale = 1;
    let need = 0;
    if (last !== undefined) {
        // Java formula: damage * (0.2 + t^2 * 0.8), t = (ticks since last + 0.5) / cooldown
        need = Math.max(1, 20 / heldSpeed(atk));
        const t = Math.min(1, Math.max(0, (now - last + 0.5) / need));
        const min = javamech_num(c.minScale, 0.2, 0, 1);
        scale = min + t * t * (1 - min);
    }

    // the API can't change damage before it lands, so the weakened part is healed back right away
    let healed = 0;
    if (scale < 0.999) {
        try {
            const h = ev.hurtEntity.getComponent("health");
            if (h && h.currentValue > 0) {
                healed = ev.damage * (1 - scale);
                h.setCurrentValue(Math.min(h.effectiveMax, h.currentValue + healed));
            }
        } catch (e) {}
    }
    if (c.debug) {
        dbg(atk, last === undefined
            ? `first hit, full damage ${ev.damage.toFixed(1)}`
            : `ticks since last swing: ${now - last} / cooldown ${need.toFixed(1)} -> strength ${Math.round(scale * 100)}%, damage ${ev.damage.toFixed(1)}, healed back ${healed.toFixed(1)}`);
    }
    if (c.showHit) {
        try { abSet(atk, `§7Hit strength: §${scale > 0.9 ? "a" : scale > 0.5 ? "e" : "c"}${Math.round(scale * 100)}%`); } catch (e) {}
    }
}

// ───────────── saturation extras ─────────────
function tickSaturationBar() {
    if (!getSat().showBar) return;
    for (const p of world.getAllPlayers()) {
        try {
            const h = comp(p, "player.hunger")?.currentValue;
            const s = comp(p, "player.saturation")?.currentValue;
            if (h === undefined || s === undefined) continue;
            abSet(p, `§6Food §f${Math.round(h)}  §eSaturation §f${s.toFixed(1)}`);
        } catch (e) {}
    }
}

// ───────────── heal when eating ─────────────
const foodSnap = new Map(); // playerId -> last tick's hunger/saturation (mode 2 only)

function tickFoodSnap() {
    if (getSat().healMode !== 2) return;
    for (const p of world.getAllPlayers()) {
        try { const s = snapshotVitals(p); if (s) foodSnap.set(p.id, s); } catch (e) {}
    }
}

function onEat(ev) {
    const s = getSat();
    if (!s.healMode) return;
    const p = ev.source;
    if (!p || p.typeId !== "minecraft:player") return;

    const typeId = ev.itemStack?.typeId || "";
    const skip = javamech_tokens(s.nonFood).map((x) => (x.includes(":") ? x : `minecraft:${x}`.toLowerCase()));
    if (skip.includes(typeId)) return;

    const before = foodSnap.get(p.id);
    system.runTimeout(() => {
        try {
            let hp = javamech_num(s.healAmount, 0, 0, 100);
            if (s.healMode === 2) {
                const now = snapshotVitals(p);
                if (now && before && now.h !== undefined && before.h !== undefined) {
                    const gained = now.h - before.h;
                    if (gained <= 0 && now.s - before.s <= 0) return; // nothing was eaten
                    hp = Math.max(0, gained) * javamech_num(s.perFood, 1, 0, 100);
                }
            }
            if (hp <= 0) return;
            const h = p.getComponent("health");
            h.setCurrentValue(Math.min(h.effectiveMax, h.currentValue + hp));
        } catch (e) {}
    }, 2);
}

// ───────────── menus ─────────────
export async function openJavaMenu(player) {
    if (!javamech_deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const res = await javamech_deps.showForm(
        new ActionFormData()
            .title("Java Mechanics")
            .body(`Attack cooldown: ${getCd().enabled ? "§aON" : "§cOFF"}§r\nHeal on eating: ${getSat().healMode ? "§aON" : "§cOFF"}§r\nHunger/saturation access: ${snapshotVitals(player) ? "§aavailable" : "§cnot exposed by this game version"}`)
            .button("Attack cooldown settings")
            .button("Eating / saturation settings")
            .button("§c<- Back"),
        player
    );
    if (res.canceled) return;
    if (res.selection === 0) return openCooldownSettings(player);
    if (res.selection === 1) return openSaturationSettings(player);
    javamech_deps.openMainMenu(player);
}

async function openCooldownSettings(player) {
    const c = getCd();
    const res = await javamech_deps.showForm(
        new ModalFormData()
            .title("Java attack cooldown")
            .toggle("Enabled", !!c.enabled)
            .toggle("Only player vs player (OFF = also weakens hits on mobs)", !!c.pvpOnly)
            .textField("Minimum damage when spam-clicking (0-1, Java = 0.2)", "0.2", String(c.minScale))
            .textField("Fist / non-weapon attack speed (Java = 4)", "4", String(c.fistSpeed))
            .textField("Custom speeds: item:speed;item2:speed (sword = 1.6, empty = Java defaults)", "iron_sword:1.6;trident:1.1", c.overrides)
            .toggle("Switching hotbar slot restarts the cooldown", !!c.resetOnSwitch)
            .dropdown("Action bar", ["Off", "Bar while charging, READY flash when done", "Always (shows READY while idle)"], Math.min(2, c.showBar))
            .toggle("Show each hit's strength % (for testing)", !!c.showHit)
            .toggle("Debug: chat message for every hit explaining what happened", !!c.debug)
            .textField("Who is affected: names or tags. Empty = everyone", "pvp", c.who),
        player
    );
    if (res.canceled) return openJavaMenu(player);
    const v = res.formValues;
    const next = {
        enabled: v[0] ? 1 : 0,
        pvpOnly: v[1] ? 1 : 0,
        minScale: javamech_num(v[2], 0.2, 0, 1),
        fistSpeed: javamech_num(v[3], 4, 0.1, 100),
        overrides: v[4].trim(),
        resetOnSwitch: v[5] ? 1 : 0,
        showBar: v[6],
        showHit: v[7] ? 1 : 0,
        debug: v[8] ? 1 : 0,
        who: v[9].trim()
    };
    world.setDynamicProperty(CD_KEY, JSON.stringify(next));
    cd = null;
    player.sendMessage(`§aAttack cooldown settings saved (${next.enabled ? "enabled" : "disabled"}${next.pvpOnly ? ", players only" : ", players + mobs"}).`);
    openJavaMenu(player);
}

async function openSaturationSettings(player) {
    const c = getSat();
    const res = await javamech_deps.showForm(
        new ModalFormData()
            .title("Eating / saturation")
            .dropdown("Heal when the player finishes eating", ["Off", "Fixed amount", "Scaled by hunger points restored (needs hunger access)"], c.healMode)
            .textField("Fixed heal in HP (2 = 1 heart)", "2", String(c.healAmount))
            .textField("Scaled heal: HP per hunger point restored (apple = 4 points)", "1", String(c.perFood))
            .textField("Items that do NOT count as food, separated by ';'", "potion;milk_bucket", c.nonFood)
            .textField("Saturation after respawn (e.g. 5 = Java). Empty = vanilla", "5", String(c.respawnSaturation))
            .toggle("Show food + saturation on the action bar", !!c.showBar),
        player
    );
    if (res.canceled) return openJavaMenu(player);
    const v = res.formValues;
    if (v[1].trim() && !(parseFloat(v[1]) >= 0)) { player.sendMessage("§cFixed heal must be a number."); return openSaturationSettings(player); }
    if (v[2].trim() && !(parseFloat(v[2]) >= 0)) { player.sendMessage("§cPer-point heal must be a number."); return openSaturationSettings(player); }
    if (v[4].trim() && !(parseFloat(v[4]) >= 0)) { player.sendMessage("§cSaturation must be a number (or empty)."); return openSaturationSettings(player); }
    world.setDynamicProperty(SAT_KEY, JSON.stringify({
        healMode: v[0], healAmount: v[1].trim() || "2", perFood: v[2].trim() || "1", nonFood: v[3].trim(),
        respawnSaturation: v[4].trim(), showBar: v[5] ? 1 : 0
    }));
    sat = null;
    player.sendMessage("§aSettings saved.");
    openJavaMenu(player);
}

// /scriptevent java:menu | java:cooldown [on|off] | java:eating [on|off] | java:status
// (no argument opens the settings form; on/off needs owner)
export function handleJavaEvent(sender, event) {
    const sub = event.id.slice("java:".length);
    const arg = String(event.message || "").trim().toLowerCase();
    if (!javamech_deps.isOwner(sender)) { sender.sendMessage("§cYou don't have permission to do this."); return; }

    const toggle = (key, current, name, flag) => {
        if (arg !== "on" && arg !== "off") return false;
        const next = { ...current, ...flag(arg === "on") };
        world.setDynamicProperty(key, JSON.stringify(next));
        if (key === CD_KEY) cd = null; else sat = null;
        sender.sendMessage(`§e${name}: ${arg === "on" ? "§aON" : "§cOFF"}`);
        return true;
    };

    if (sub === "menu") return openJavaMenu(sender);
    if (sub === "status") {
        sender.sendMessage(`§eAttack cooldown: ${getCd().enabled ? "§aON" : "§cOFF"}§e | Heal on eating: ${getSat().healMode ? "§aON" : "§cOFF"}`);
        return;
    }
    if (sub === "cooldown") {
        if (toggle(CD_KEY, getCd(), "Attack cooldown", (on) => ({ enabled: on ? 1 : 0 }))) return;
        return openCooldownSettings(sender);
    }
    if (sub === "eating") {
        if (toggle(SAT_KEY, getSat(), "Heal on eating", (on) => ({ healMode: on ? Math.max(1, getSat().healMode || 1) : 0 }))) return;
        return openSaturationSettings(sender);
    }
    sender.sendMessage("§cUse java:menu, java:cooldown [on|off], java:eating [on|off] or java:status.");
}

export function initJavaMechanics(d) {
    javamech_deps = d;

    world.afterEvents.entityHurt.subscribe((ev) => {
        try { javamech_onHurt(ev); } catch (e) { console.error("Java cooldown error:", e); }
    });

    try {
        world.afterEvents.entityHitEntity.subscribe((ev) => {
            try { onHitEntity(ev); } catch (e) { console.error("Java cooldown swing error:", e); }
        });
    } catch (e) {
        console.warn("entityHitEntity not available.");
    }

    try {
        world.afterEvents.itemCompleteUse.subscribe((ev) => {
            try { onEat(ev); } catch (e) { console.error("Heal on eat error:", e); }
        });
    } catch (e) {
        console.warn("itemCompleteUse not available, heal on eating disabled.");
    }

    world.afterEvents.playerSpawn.subscribe((ev) => {
        const v = getSat().respawnSaturation;
        if (ev.initialSpawn || v === "" || v === undefined) return;
        system.runTimeout(() => {
            try { comp(ev.player, "player.saturation")?.setCurrentValue(Math.max(0, parseFloat(v))); } catch (e) {}
        }, 5);
    });

    world.afterEvents.playerLeave.subscribe((ev) => {
        for (const m of [lastHit, lastSlot, readyUntil, readyShown, foodSnap]) m.delete(ev.playerId);
    });

    system.runInterval(tickCooldown, 1);
    system.runInterval(tickFoodSnap, 1);
    system.runInterval(tickSaturationBar, 10);
}

// ═════════════════ PART: fairpvp ═════════════════
// Fair PvP: when a player hits a clearly weaker player, run actions against the stronger one
// and/or protect the weaker one from them.
// Strength score = armor + weapon + health + hunger (each with its own weight, 0 = ignored).
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.

let fairpvp_deps = null;
const KEY = "fairpvp_config";
const fairpvp_DEFAULTS = {
    enabled: 0,
    wArmor: "1",
    wWeapon: "1",
    wHealth: "0.5",
    wHunger: "0.25",
    threshold: "8",
    projectiles: 1,
    exempt: "",
    protect: 0,        // 0 off, 1 heal back damage from the stronger player, 2 heal back + shield
    shieldRadius: "6",
    commands: "",
    runAs: 0,          // 0 stronger player, 1 weaker player (both with server rights)
    cooldown: "10",
    strongMessage: "§c[Fair PvP] {weak} is much weaker than you ({weak_score} vs {strong_score}).",
    weakMessage: "§a[Fair PvP] You are protected from {strong}.",
    debug: 0
};

let cfg = null;
const getCfg = () => {
    if (cfg) return cfg;
    let raw = {};
    try { raw = JSON.parse(world.getDynamicProperty(KEY) || "{}"); } catch (e) {}
    return (cfg = { ...fairpvp_DEFAULTS, ...raw });
};
const fairpvp_num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const fairpvp_tokens = (s) => String(s || "").split(/[,;]/).map((x) => x.trim()).filter(Boolean);
const lastAction = new Map(); // "strongId|weakId" -> tick

// ───────────── strength ─────────────
const ARMOR = {
    leather: [1, 3, 2, 1], chainmail: [2, 5, 4, 1], iron: [2, 6, 5, 2],
    golden: [2, 5, 3, 1], diamond: [3, 8, 6, 3], netherite: [3, 8, 6, 3]
};
const TOUGH = { diamond: 2, netherite: 3 };
const PIECE = { helmet: 0, chestplate: 1, leggings: 2, boots: 3 };
const SLOTS = ["Head", "Chest", "Legs", "Feet"];
const TIER = { wooden: 0, golden: 0, stone: 1, iron: 2, diamond: 3, netherite: 4 };
const TOOL_BASE = { sword: 5, axe: 4, pickaxe: 2, shovel: 2, hoe: 1 };

function equip(p, slot) {
    try { return p.getComponent("equippable")?.getEquipment(slot); } catch (e) { return undefined; }
}
function stat(p, name) {
    for (const id of [`minecraft:${name}`, name]) {
        try { const c = p.getComponent(id); if (c) return c.currentValue; } catch (e) {}
    }
    return 0;
}

function armorScore(p) {
    let s = 0;
    for (const slot of SLOTS) {
        const it = equip(p, slot);
        if (!it) continue;
        const id = it.typeId.replace("minecraft:", "");
        if (id === "turtle_helmet") s += 2;
        else {
            const [mat, piece] = id.split("_");
            if (ARMOR[mat] && PIECE[piece] !== undefined) s += ARMOR[mat][PIECE[piece]] + (TOUGH[mat] || 0) * 0.5;
        }
        s += fairpvp_deps.enchantTotal(it, "protection") * 0.5;
    }
    return s;
}

function weaponScore(p) {
    const it = equip(p, "Mainhand");
    if (!it) return 1;
    const id = it.typeId.replace("minecraft:", "");
    let d = 1;
    if (id === "trident") d = 9;
    else if (id === "mace") d = 7;
    else {
        const [tier, kind] = id.split("_");
        if (TOOL_BASE[kind] !== undefined && TIER[tier] !== undefined) d = TOOL_BASE[kind] + TIER[tier];
    }
    return d + fairpvp_deps.enchantTotal(it, "sharpness") * 1.25;
}

export function strength(p) {
    const c = getCfg();
    const parts = {
        armor: armorScore(p) * fairpvp_num(c.wArmor, 1),
        weapon: weaponScore(p) * fairpvp_num(c.wWeapon, 1),
        health: stat(p, "health") * fairpvp_num(c.wHealth, 0.5),
        hunger: stat(p, "player.hunger") * fairpvp_num(c.wHunger, 0.25)
    };
    parts.total = parts.armor + parts.weapon + parts.health + parts.hunger;
    return parts;
}

const exempt = (p) => fairpvp_tokens(getCfg().exempt).some((t) => fairpvp_deps.matchesToken(p, t));

// returns { s, w, diff } when strong is clearly stronger than weak, otherwise null
function compare(strong, weak) {
    const c = getCfg();
    if (!c.enabled || strong.id === weak.id || exempt(strong) || exempt(weak)) return null;
    const s = strength(strong), w = strength(weak);
    const diff = s.total - w.total;
    return diff >= fairpvp_num(c.threshold, 8) ? { s, w, diff } : null;
}

// used by other modules: should damage from atk to victim be cancelled?
export function isShielded(atk, victim) {
    const c = getCfg();
    if (!c.enabled || !c.protect) return false;
    try { return !!compare(atk, victim); } catch (e) { return false; }
}

// ───────────── on hit ─────────────
function fairpvp_fill(text, strong, weak, r) {
    const l = strong.location;
    return String(text)
        .replace(/\{strong\}/gi, () => strong.name)
        .replace(/\{weak\}/gi, () => weak.name)
        .replace(/\{strong_score\}/gi, () => r.s.total.toFixed(1))
        .replace(/\{weak_score\}/gi, () => r.w.total.toFixed(1))
        .replace(/\{diff\}/gi, () => r.diff.toFixed(1))
        .replace(/\{x\}/gi, () => String(Math.floor(l.x)))
        .replace(/\{y\}/gi, () => String(Math.floor(l.y)))
        .replace(/\{z\}/gi, () => String(Math.floor(l.z)));
}

function fairpvp_onHurt(ev) {
    const c = getCfg();
    if (!c.enabled) return;
    const weak = ev.hurtEntity;
    const src = ev.damageSource;
    const strong = src?.damagingEntity;
    if (!strong || strong.typeId !== "minecraft:player" || weak.typeId !== "minecraft:player") return;
    if (src.cause !== "entityAttack" && !(c.projectiles && src.cause === "projectile")) return;

    const r = compare(strong, weak);
    if (c.debug) {
        const a = strength(strong), b = strength(weak);
        setBar(strong, "fairpvp", `§7You §f${a.total.toFixed(1)} §7vs ${weak.name} §f${b.total.toFixed(1)}${r ? " §c(stronger)" : ""}`, 4);
    }
    if (!r) return;

    // protection: heal back what the stronger player did
    if (c.protect) {
        try {
            const h = weak.getComponent("health");
            if (h && h.currentValue > 0) h.setCurrentValue(Math.min(h.effectiveMax, h.currentValue + ev.damage));
        } catch (e) {}
    }

    // commands + messages, with cooldown per stronger/weaker pair
    const key = `${strong.id}|${weak.id}`;
    const cd = Math.round(Math.max(0, fairpvp_num(c.cooldown, 10)) * 20);
    const last = lastAction.get(key);
    if (last !== undefined && system.currentTick - last < cd) return;
    lastAction.set(key, system.currentTick);

    if (c.strongMessage) strong.sendMessage(fairpvp_fill(c.strongMessage, strong, weak, r));
    if (c.weakMessage && c.protect) weak.sendMessage(fairpvp_fill(c.weakMessage, strong, weak, r));
    const runner = c.runAs === 1 ? weak : strong;
    for (const raw of String(c.commands || "").split(";")) {
        const line = fairpvp_fill(raw.trim(), strong, weak, r).trim();
        if (!line) continue;
        if (!fairpvp_deps.runSlashLine(runner, line, true)) fairpvp_deps.notifyOwnersOnce(`§c[Fair PvP] command failed: ${line}`);
    }
}

// shield mode: a weaker player near a stronger one gets Resistance V (blocks even one-shot hits).
// It can't tell attackers apart, so while shielded the weak player takes no damage from anyone.
function tickShield() {
    const c = getCfg();
    if (!c.enabled || c.protect !== 2) return;
    const rad = Math.max(1, fairpvp_num(c.shieldRadius, 6));
    const players = world.getAllPlayers();
    for (const weak of players) {
        try {
            for (const strong of players) {
                if (strong.id === weak.id || strong.dimension.id !== weak.dimension.id) continue;
                const a = strong.location, b = weak.location;
                if (Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > rad) continue;
                if (!compare(strong, weak)) continue;
                weak.addEffect("resistance", 30, { amplifier: 4, showParticles: false });
                break;
            }
        } catch (e) {}
    }
}

// ───────────── menu ─────────────
export async function openFairMenu(player) {
    if (!fairpvp_deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const c = getCfg();
    const me = strength(player);
    const res = await fairpvp_deps.showForm(
        new ActionFormData()
            .title("Fair PvP")
            .body(`Status: ${c.enabled ? "§aON" : "§cOFF"}§r\nProtection: ${["off", "heal back", "heal back + shield"][c.protect]}\nYour score: §e${me.total.toFixed(1)}§r (armor ${me.armor.toFixed(1)}, weapon ${me.weapon.toFixed(1)}, health ${me.health.toFixed(1)}, hunger ${me.hunger.toFixed(1)})\nA player counts as stronger when their score is at least §e${c.threshold}§r higher.\n§7/scriptevent fair:check [player]`)
            .button("Settings")
            .button("Compare me with online players")
            .button(c.enabled ? "§cTurn OFF" : "§aTurn ON")
            .button("§c<- Back"),
        player
    );
    if (res.canceled) return;
    if (res.selection === 0) return openFairSettings(player);
    if (res.selection === 1) { showScores(player); return openFairMenu(player); }
    if (res.selection === 2) {
        save({ ...c, enabled: c.enabled ? 0 : 1 });
        player.sendMessage(`§eFair PvP: ${getCfg().enabled ? "§aON" : "§cOFF"}`);
        return openFairMenu(player);
    }
    fairpvp_deps.openMainMenu(player);
}

function save(next) {
    world.setDynamicProperty(KEY, JSON.stringify(next));
    cfg = null;
}

function showScores(player) {
    const me = strength(player).total;
    player.sendMessage(`§6[Fair PvP] §7Your score: §f${me.toFixed(1)} §7(stronger = +${getCfg().threshold})`);
    for (const p of world.getAllPlayers()) {
        if (p.id === player.id) continue;
        const s = strength(p).total;
        const d = s - me;
        player.sendMessage(`§7${p.name}: §f${s.toFixed(1)} §8(${d >= 0 ? "+" : ""}${d.toFixed(1)})`);
    }
}

async function openFairSettings(player) {
    const c = getCfg();
    const res = await fairpvp_deps.showForm(
        new ModalFormData()
            .title("Fair PvP settings")
            .toggle("Enabled", !!c.enabled)
            .textField("Armor weight (armor points + protection). 0 = ignore", "1", String(c.wArmor))
            .textField("Weapon weight (held weapon damage + sharpness). 0 = ignore", "1", String(c.wWeapon))
            .textField("Health weight (current HP). 0 = ignore", "0.5", String(c.wHealth))
            .textField("Hunger weight (food points). 0 = ignore", "0.25", String(c.wHunger))
            .textField("Stronger = score higher by at least (full diamond + diamond sword is about 30 more than nothing)", "8", String(c.threshold))
            .toggle("Also check bow / trident / projectile hits", !!c.projectiles)
            .textField("Never checked: names or tags, comma-separated", "admin,duel", c.exempt)
            .dropdown("Protect the weaker player", [
                "Off",
                "Heal back damage from the stronger player (a one-shot kill can't be undone)",
                "Heal back + shield (Resistance while a stronger player is near; also blocks others' damage)"
            ], c.protect)
            .textField("Shield radius in blocks", "6", String(c.shieldRadius))
            .textField("Commands, separated by ';'. / and your custom commands work. {strong} {weak} {strong_score} {weak_score} {diff} {x} {y} {z}", "effect \"{strong}\" weakness 5 1; say {strong} attacked weaker {weak}", c.commands)
            .dropdown("Run the commands as", ["The stronger player (server rights)", "The weaker player (server rights)"], c.runAs)
            .textField("Cooldown in seconds between actions for the same pair (stops spam). 0 = every hit", "10", String(c.cooldown))
            .textField("Message to the stronger player. Empty = none", "§cPick on someone your size!", c.strongMessage)
            .textField("Message to the weaker player (only with protection on). Empty = none", "§aYou are protected from {strong}.", c.weakMessage)
            .toggle("Debug: show both scores on the attacker's action bar on each hit", !!c.debug),
        player
    );
    if (res.canceled) return openFairMenu(player);
    const v = res.formValues;
    const bad = [[1, "Armor weight"], [2, "Weapon weight"], [3, "Health weight"], [4, "Hunger weight"], [5, "Threshold"], [9, "Shield radius"], [12, "Cooldown"]]
        .find(([i]) => !(parseFloat(v[i]) >= 0));
    if (bad) { player.sendMessage(`§c${bad[1]} must be a number of 0 or more.`); return openFairSettings(player); }
    save({
        enabled: v[0] ? 1 : 0, wArmor: v[1].trim(), wWeapon: v[2].trim(), wHealth: v[3].trim(), wHunger: v[4].trim(),
        threshold: v[5].trim(), projectiles: v[6] ? 1 : 0, exempt: v[7].trim(), protect: v[8], shieldRadius: v[9].trim(),
        commands: v[10].trim(), runAs: v[11], cooldown: v[12].trim(), strongMessage: v[13].trim(), weakMessage: v[14].trim(),
        debug: v[15] ? 1 : 0
    });
    if (v[10].trim() && parseFloat(v[12]) === 0) player.sendMessage("§eWarning: cooldown 0 runs the commands on every hit.");
    player.sendMessage("§aFair PvP settings saved.");
    openFairMenu(player);
}

// /scriptevent fair:menu | fair:check [player] | fair:on | fair:off
export function handleFairEvent(sender, event) {
    const sub = event.id.slice("fair:".length);
    if (sub === "check") {
        const name = String(event.message || "").trim().replace(/"/g, "");
        if (!name) return showScores(sender);
        const t = world.getAllPlayers().find((p) => p.name.toLowerCase() === name.toLowerCase());
        if (!t) { sender.sendMessage(`§cNo online player '${name}'.`); return; }
        const a = strength(sender), b = strength(t);
        sender.sendMessage(`§6[Fair PvP] §7You §f${a.total.toFixed(1)} §7vs ${t.name} §f${b.total.toFixed(1)}`);
        return;
    }
    if (!fairpvp_deps.isOwner(sender)) { sender.sendMessage("§cYou don't have permission to do this."); return; }
    if (sub === "menu") return openFairMenu(sender);
    if (sub === "on" || sub === "off") {
        save({ ...getCfg(), enabled: sub === "on" ? 1 : 0 });
        sender.sendMessage(`§eFair PvP: ${sub === "on" ? "§aON" : "§cOFF"}`);
        return;
    }
    sender.sendMessage("§cUse fair:menu, fair:check [player], fair:on or fair:off.");
}

export function initFairPvp(d) {
    fairpvp_deps = d;
    world.afterEvents.entityHurt.subscribe((ev) => {
        try { fairpvp_onHurt(ev); } catch (e) { console.error("Fair PvP error:", e); }
    });
    world.afterEvents.playerLeave.subscribe((ev) => {
        for (const k of [...lastAction.keys()]) if (k.includes(ev.playerId)) lastAction.delete(k);
    });
    system.runInterval(tickShield, 10);
}

// ═════════════════ PART: hearts ═════════════════
// Heart Steal: give up hearts as items, get them back, and steal them from players you kill.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.
//
// NO Health Boost is used. Each player has a stored heart count.
//  - With the player.json pack (see hearts_pack/README.md): the script fires an event "hs:hearts_N" and the
//    player's REAL max health becomes N hearts (1-40). No effect, no saturation drain.
//  - Without the pack (fallback): hearts 1-10 only. Health is capped at hearts*2 and the cap never costs food:
//    hunger / saturation / exhaustion changed by regen bumping into the cap are rolled back the same tick.

let hearts_deps = null;
const CFG_KEY = "heartsteal_config";
const HP_KEY = "hs_hearts";
const ITEM_MARK = "§8Heart Item";
const PACK_MAX = 50;    // must match --max in build_player_json.py
const VANILLA_MAX = 10; // vanilla max hearts without the pack
let packState = null;   // null = unknown, true = pack works, false = pack missing
let packWarned = false;
const applied = new Map(); // playerId -> hearts last applied through the event
const tries = new Map();

const pendingHearts = new Map(); // playerId -> hearts to apply when a killed player respawns
const lastTake = new Map();
const lastUse = new Map();
const lastSteal = new Map(); // "killer|victim" -> tick
const vitals = new Map();    // playerId -> snapshot (for hearts < 10)
let vitalsWarned = false;

const hearts_DEFAULTS = {
    enabled: 1,
    item: "minecraft:heart_of_the_sea",
    itemName: "§c❤ Heart",
    itemLore: "§7Right-click to get 1 heart back",
    keepOnDeath: 1,
    startHearts: 10,
    minHearts: 1,
    maxHearts: 10,
    takeAmount: 1,
    giveAmount: 1,
    takeCooldown: "0",
    useCooldown: "0",
    takeWho: "",
    useWho: "",
    takeCommands: "",
    useCommands: "",
    takeMessage: "§cYou gave up {amount} heart. Hearts left: {hearts}",
    useMessage: "§aYou got {amount} heart back. Hearts: {hearts}",
    broadcast: "",
    sound: "random.levelup",
    healOnUse: 1,
    protectSaturation: 1,

    // kill steal
    killEnabled: 0,
    dropChance: "100",      // percent, decimals allowed (12.5)
    dropMode: 0,            // 0 item drops on the ground, 1 item to killer, 2 hearts straight to killer
    victimLoses: 0,         // 0 always lose when killed, 1 only when the heart actually drops
    killAmount: 1,
    killCauses: 0,          // 0 only player killers, 1 any death
    immune: "",             // victims with these names/tags never lose hearts
    killerWho: "",          // only these killers can steal. Empty = everyone
    farmCooldown: "0",      // seconds before the same killer can steal from the same victim again
    killerMessage: "§aYou stole {amount} heart(s) from {victim}.",
    victimMessage: "§cYou lost {amount} heart(s). Hearts: {hearts}",
    killBroadcast: "",
    killerCommands: "",
    victimCommands: "",
    killSound: ""
};

let cfgCache = null;

// ───────────── helpers ─────────────
function int(v, d, min = -Infinity, max = Infinity) {
    const n = Math.floor(parseFloat(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
}
function secs(v) {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
function hearts_tokens(str) {
    return String(str || "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
}

export function getHeartConfig() {
    if (cfgCache) return cfgCache;
    let raw = {};
    try { raw = JSON.parse(world.getDynamicProperty(CFG_KEY) || "{}"); } catch (e) {}
    cfgCache = { ...hearts_DEFAULTS, ...raw };
    cfgCache.maxHearts = Math.min(PACK_MAX, Math.max(1, cfgCache.maxHearts));
    cfgCache.startHearts = Math.min(cfgCache.maxHearts, cfgCache.startHearts);
    return cfgCache;
}
function saveConfig(c) {
    world.setDynamicProperty(CFG_KEY, JSON.stringify(c));
    cfgCache = null;
}

function canDo(player, who) {
    const list = hearts_tokens(who);
    return hearts_deps.isOwner(player) || list.length === 0 || list.some((t) => hearts_deps.matchesToken(player, t));
}

export function getHearts(player) {
    const c = getHeartConfig();
    const v = player.getDynamicProperty(HP_KEY);
    return Math.min(typeof v === "number" ? v : c.startHearts, c.maxHearts);
}

// hearts that actually count right now (without the pack nothing above 10 is possible)
function effectiveHearts(player) {
    const n = getHearts(player);
    return packState === false ? Math.min(n, VANILLA_MAX) : n;
}

export function setHearts(player, n, extraHealHp = 0) {
    const c = getHeartConfig();
    const hearts = Math.max(1, Math.min(n, c.maxHearts));
    player.setDynamicProperty(HP_KEY, hearts);
    applyMax(player, extraHealHp);
    return hearts;
}

// fires hs:hearts_N, then checks the result a few ticks later
function applyMax(player, extraHealHp = 0) {
    const hearts = getHearts(player);
    let before = 20;
    try { before = player.getComponent("health").currentValue; } catch (e) {}
    // a dead player must never be touched: setting health on them revives them where they died with 1 hp
    if (before <= 0) return;
    let fired = true;
    try { player.triggerEvent(`hs:hearts_${hearts}`); } catch (e) { fired = false; }

    system.runTimeout(() => {
        try {
            const h = player.getComponent("health");
            if (h.currentValue <= 0) return;
            const want = hearts * 2;
            if (fired && Math.round(h.effectiveMax) === want) {
                if (want !== 20) packState = true;
                applied.set(player.id, hearts);
                h.setCurrentValue(Math.max(1, Math.min(want, before + extraHealHp)));
            } else {
                packState = false;
                applied.set(player.id, hearts);
                if (!packWarned && hearts > 0) {
                    packWarned = true;
                    hearts_deps.notifyOwners("§e[Heart Steal] The player.json pack isn't active, so hearts are limited to 10 (cap mode). See hearts_pack/README.md.");
                }
                capHealth(player);
            }
        } catch (e) {}
    }, 5);
}

// owner button: proves whether the pack works by asking for 11 hearts, then restores the real value
function checkPack(player) {
    let before = 20;
    try { before = player.getComponent("health").currentValue; } catch (e) {}
    try { player.triggerEvent("hs:hearts_11"); } catch (e) {}
    system.runTimeout(() => {
        try {
            const max = Math.round(player.getComponent("health").effectiveMax);
            if (max === 22) {
                packState = true;
                player.sendMessage("§aplayer.json pack: WORKING (max health reached 22 = 11 hearts).");
            } else {
                packState = false;
                player.sendMessage(`§cplayer.json pack: NOT active (max health stayed ${max}). Hearts are limited to 10.`);
            }
            applyMax(player);
            system.runTimeout(() => { try { const h = player.getComponent("health"); h.setCurrentValue(Math.min(h.effectiveMax, before)); } catch (e) {} }, 8);
        } catch (e) {}
    }, 6);
}

// cap-mode only: caps current health to the heart count. Returns true if it had to lower it.
function capHealth(player) {
    try {
        const cap = effectiveHearts(player) * 2;
        const h = player.getComponent("health");
        if (h && h.currentValue > cap) {
            h.setCurrentValue(cap);
            return true;
        }
    } catch (e) {}
    return false;
}

// cap mode, every tick, players below 10 hearts: cap health and undo what the regen attempt cost in food
function tickCap() {
    const c = getHeartConfig();
    if (!c.enabled || packState === true) return;
    for (const p of world.getAllPlayers()) {
        try {
            if (effectiveHearts(p) >= VANILLA_MAX) { vitals.delete(p.id); continue; }
            const snap = c.protectSaturation ? vitals.get(p.id) : null;
            if (capHealth(p)) {
                if (snap) restoreVitals(p, snap);
            }
            if (c.protectSaturation) {
                const now = snapshotVitals(p);
                if (now) vitals.set(p.id, now);
                else if (!vitalsWarned) {
                    vitalsWarned = true;
                    hearts_deps.notifyOwners("§e[Heart Steal] This game version doesn't expose hunger/saturation to scripts, so the heart cap can't protect saturation.");
                }
            }
        } catch (e) {}
    }
}

// once a second: make sure every player's real max health matches their hearts
function tickApply() {
    if (!getHeartConfig().enabled || packState === false) return;
    for (const p of world.getAllPlayers()) {
        try {
            if (applied.get(p.id) === getHearts(p)) continue;
            const t = tries.get(p.id) || 0;
            if (t >= 5) continue;
            tries.set(p.id, t + 1);
            applyMax(p);
        } catch (e) {}
    }
}

function buildHeartItem(c, amount = 1) {
    const token = String(c.item || "").trim();
    if (token && !token.includes(":")) {
        const cfg = hearts_deps.getCustomItemConfig(token);
        if (cfg) return hearts_deps.buildCustomItem(cfg, token, amount);
    }
    const id = token.includes(":") ? token.toLowerCase() : `minecraft:${token.toLowerCase() || "heart_of_the_sea"}`;
    const stack = new ItemStack(id, amount);
    if (c.itemName) stack.nameTag = c.itemName;
    const lore = [];
    for (const line of String(c.itemLore || "").replace(/\\n/g, "\n").split("\n")) {
        if (line) lore.push(line.slice(0, 50));
    }
    lore.push(ITEM_MARK);
    stack.setLore(lore.slice(0, 20));
    if (c.keepOnDeath) stack.keepOnDeath = true;
    return stack;
}

function isHeartItem(stack, c) {
    if (!stack) return false;
    const token = String(c.item || "").trim();
    if (token && !token.includes(":") && hearts_deps.getCustomItemConfig(token)) return hearts_deps.getItemIdFromStack(stack) === token;
    try { return stack.getLore().includes(ITEM_MARK); } catch (e) { return false; }
}

// n heart items, split into legal stack sizes
function stacksFor(c, n) {
    const max = buildHeartItem(c, 1).maxAmount;
    const out = [];
    let left = n;
    while (left > 0) {
        const k = Math.min(left, max);
        out.push(buildHeartItem(c, k));
        left -= k;
    }
    return out;
}

function hearts_fill(text, vars) {
    let s = String(text);
    for (const [k, v] of Object.entries(vars)) s = s.replace(new RegExp(`\\{${k}\\}`, "gi"), () => String(v));
    return s;
}

function runCommands(player, str, vars) {
    for (const raw of String(str || "").split(";")) {
        const line = hearts_fill(raw.trim(), vars).replace(/^\//, "").trim();
        if (!line) continue;
        if (!hearts_deps.runSlashLine(player, line, true)) hearts_deps.notifyOwners(`§c[Heart Steal] command failed: /${line}`);
    }
}

function cooldownLeft(map, key, player, seconds) {
    const ticks = Math.round(seconds * 20);
    if (ticks <= 0 || hearts_deps.isOwner(player)) return 0;
    const last = map.get(key);
    if (last === undefined) return 0;
    return Math.max(0, ticks - (system.currentTick - last)) / 20;
}

// ───────────── taking a heart ─────────────
export function takeHeart(player) {
    const c = getHeartConfig();
    if (!c.enabled) { player.sendMessage("§cHeart Steal is turned off."); return false; }
    if (!canDo(player, c.takeWho)) { player.sendMessage("§cYou can't take hearts."); return false; }

    const wait = cooldownLeft(lastTake, player.id, player, secs(c.takeCooldown));
    if (wait > 0) { player.sendMessage(`§cWait ${wait.toFixed(1)}s before taking another heart.`); return false; }

    const amount = Math.max(1, int(c.takeAmount, 1));
    const hearts = getHearts(player);
    if (hearts - amount < Math.max(1, c.minHearts)) {
        player.sendMessage(`§cYou can't go below ${Math.max(1, c.minHearts)} heart(s).`);
        return false;
    }

    let stacks;
    try {
        stacks = stacksFor(c, amount);
    } catch (e) {
        player.sendMessage("§cThe heart item is set up wrong. Tell an admin.");
        hearts_deps.notifyOwners("§c[Heart Steal] invalid heart item, check the Heart Steal tab.");
        return false;
    }
    for (const s of stacks) hearts_deps.giveStack(player, s);

    setHearts(player, hearts - amount);
    lastTake.set(player.id, system.currentTick);

    const vars = { player: player.name, amount, hearts: getHearts(player) };
    if (c.takeMessage) player.sendMessage(hearts_fill(c.takeMessage, vars));
    runCommands(player, c.takeCommands, vars);
    if (c.sound) { try { player.playSound(c.sound); } catch (e) {} }
    if (c.broadcast) world.sendMessage(hearts_fill(c.broadcast, vars));
    return true;
}

// ───────────── using a heart item ─────────────
function useHeart(player, stack) {
    const c = getHeartConfig();
    if (!c.enabled || !isHeartItem(stack, c)) return;
    if (!canDo(player, c.useWho)) { player.sendMessage("§cYou can't use heart items."); return; }

    const wait = cooldownLeft(lastUse, player.id, player, secs(c.useCooldown));
    if (wait > 0) { player.sendMessage(`§cWait ${wait.toFixed(1)}s.`); return; }

    const amount = Math.max(1, int(c.giveAmount, 1));
    const hearts = getHearts(player);
    if (hearts >= c.maxHearts) { player.sendMessage(`§cYou already have the maximum (${c.maxHearts}) hearts.`); return; }
    const gain = Math.min(amount, c.maxHearts - hearts);

    const container = player.getComponent("inventory")?.container;
    if (!container) return;
    const slot = container.getSlot(player.selectedSlotIndex);
    if (!slot.hasItem() || slot.typeId !== stack.typeId) return;
    if (slot.amount > 1) slot.amount -= 1;
    else slot.setItem(undefined);

    setHearts(player, hearts + gain, c.healOnUse ? gain * 2 : 0);
    lastUse.set(player.id, system.currentTick);
    const vars = { player: player.name, amount: gain, hearts: getHearts(player) };
    if (c.useMessage) player.sendMessage(hearts_fill(c.useMessage, vars));
    runCommands(player, c.useCommands, vars);
    if (c.sound) { try { player.playSound(c.sound); } catch (e) {} }
}

// ───────────── kill steal ─────────────
function handleDeath(ev) {
    const c = getHeartConfig();
    if (!c.enabled || !c.killEnabled) return;
    const victim = ev.deadEntity;
    if (victim.typeId !== "minecraft:player") return;

    const k = ev.damageSource?.damagingEntity;
    const killer = k && k.typeId === "minecraft:player" && k.id !== victim.id ? k : null;
    if (c.killCauses === 0 && !killer) return;

    if (hearts_tokens(c.immune).some((t) => hearts_deps.matchesToken(victim, t))) return;
    if (killer) {
        const who = hearts_tokens(c.killerWho);
        if (who.length && !who.some((t) => hearts_deps.matchesToken(killer, t)) && !hearts_deps.isOwner(killer)) return;
        const key = `${killer.id}|${victim.id}`;
        const wait = cooldownLeft(lastSteal, key, killer, secs(c.farmCooldown));
        if (wait > 0) { killer.sendMessage(`§cYou can't steal from ${victim.name} again for ${Math.ceil(wait)}s.`); return; }
    }

    const vh = getHearts(victim);
    const amount = Math.min(Math.max(1, int(c.killAmount, 1)), vh - Math.max(1, c.minHearts));
    if (amount < 1) return;

    const chance = Math.min(100, Math.max(0, parseFloat(c.dropChance)));
    const dropped = Number.isFinite(chance) && Math.random() * 100 < chance;
    if (!dropped && c.victimLoses === 1) return;

    let loc = null;
    let dim = victim.dimension;
    try { loc = victim.location; } catch (e) {}

    // don't touch the dead player's health now (that revived them in place with 1 hp), apply it on respawn
    pendingHearts.set(victim.id, vh - amount);
    try { victim.setDynamicProperty(HP_KEY, vh - amount); } catch (e) {}
    if (killer) lastSteal.set(`${killer.id}|${victim.id}`, system.currentTick);

    let gotHearts = false;
    let gotItems = false;
    if (dropped) {
        if (c.dropMode === 2 && killer && getHearts(killer) + amount <= c.maxHearts) {
            setHearts(killer, getHearts(killer) + amount);
            gotHearts = true;
        } else if (c.dropMode >= 1 && killer) {
            for (const s of stacksFor(c, amount)) hearts_deps.giveStack(killer, s);
            gotItems = true;
        } else if (loc) {
            for (const s of stacksFor(c, amount)) dim.spawnItem(s, loc);
        } else if (killer) {
            for (const s of stacksFor(c, amount)) hearts_deps.giveStack(killer, s);
            gotItems = true;
        }
    }

    const vars = {
        killer: killer ? killer.name : "something",
        victim: victim.name,
        amount,
        hearts: vh - amount,
        chance: c.dropChance
    };
    victim.sendMessage(hearts_fill(c.victimMessage || "", vars) || "");
    if (killer && dropped && (gotHearts || gotItems) && c.killerMessage) killer.sendMessage(hearts_fill(c.killerMessage, vars));
    if (killer && dropped && !gotHearts && !gotItems && c.killerMessage) killer.sendMessage(`§eThe heart dropped where ${victim.name} died.`);
    if (killer && !dropped) killer.sendMessage(`§7No heart dropped from ${victim.name} this time.`);
    if (c.killBroadcast) world.sendMessage(hearts_fill(c.killBroadcast, vars));
    if (killer && c.killerCommands) runCommands(killer, c.killerCommands, vars);
    if (c.victimCommands) system.runTimeout(() => { try { runCommands(victim, c.victimCommands, vars); } catch (e) {} }, 40);
    if (c.killSound && killer) { try { killer.playSound(c.killSound); } catch (e) {} }
}

// ───────────── menus ─────────────
export async function openHeartMenu(player) {
    const c = getHeartConfig();
    const owner = hearts_deps.isOwner(player);
    const form = new ActionFormData()
        .title("Heart Steal")
        .body(`§r${c.enabled ? "§aEnabled" : "§cDisabled"}§r | Kill steal: ${c.killEnabled ? `§a${c.dropChance}% chance` : "§coff"}§r\nYour hearts: §c${getHearts(player)}§r (min ${c.minHearts}, max ${c.maxHearts})\nExtra hearts pack (player.json): ${packState === true ? "§aworking" : packState === false ? "§cmissing (max 10 hearts)" : "§7not tested yet"}§r\nTaking gives you ${c.takeAmount} heart item(s).`)
        .button("§cTake a heart");
    if (owner) {
        form.button("§6General settings");
        form.button("§6Kill steal settings");
        form.button("§6Player hearts");
        form.button("§6Give me a heart item");
        form.button("§6Check player.json pack");
        form.button("§c<- Back");
    } else {
        form.button("Close");
    }

    const res = await hearts_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) { takeHeart(player); return openHeartMenu(player); }
    if (!owner) return;
    if (res.selection === 1) return openHeartConfig(player);
    if (res.selection === 2) return openKillConfig(player);
    if (res.selection === 3) return openPlayerHearts(player);
    if (res.selection === 4) {
        try { for (const s of stacksFor(c, 1)) hearts_deps.giveStack(player, s); player.sendMessage("§aGiven."); } catch (e) { player.sendMessage("§cInvalid heart item."); }
        return openHeartMenu(player);
    }
    if (res.selection === 5) { checkPack(player); player.sendMessage("§7Testing the player.json pack..."); return; }
    if (res.selection === 6) return hearts_deps.openMainMenu(player);
}

async function openPlayerHearts(player) {
    const players = world.getAllPlayers();
    const res = await hearts_deps.showForm(
        new ModalFormData()
            .title("Player hearts")
            .dropdown("Player", players.map((p) => `${p.name} (${getHearts(p)} hearts)`), 0)
            .textField("Set hearts to. Empty = reset to starting hearts", "10", ""),
        player
    );
    if (res.canceled) return openHeartMenu(player);
    const [idx, value] = res.formValues;
    const target = players[idx];
    if (!target) return openHeartMenu(player);
    const c = getHeartConfig();
    const n = value.trim() ? int(value, NaN, 1, c.maxHearts) : c.startHearts;
    if (!Number.isFinite(n)) { player.sendMessage("§cHearts must be a number."); return openPlayerHearts(player); }
    const hearts = setHearts(target, n);
    player.sendMessage(`§a${target.name} now has ${hearts} hearts.`);
    target.sendMessage(`§eYour hearts were set to ${hearts}.`);
    openHeartMenu(player);
}

async function openHeartConfig(player) {
    const c = getHeartConfig();
    const res = await hearts_deps.showForm(
        new ModalFormData()
            .title("Heart Steal: general")
            .toggle("Enabled", !!c.enabled)
            .textField("Heart item: vanilla item (diamond) or custom item ID from the Item Giver", "heart_of_the_sea or 733", c.item)
            .textField("Item name (vanilla items only). Empty = default name", "§c❤ Heart", c.itemName)
            .textField("Item lore (vanilla items only), use \\n for a new line", "§7Right-click to get 1 heart back", c.itemLore)
            .toggle("Heart item is kept on death", !!c.keepOnDeath)
            .textField("Starting hearts (1-40; above 10 needs the player.json pack)", "10", String(c.startHearts))
            .textField("Minimum hearts (1-40)", "1", String(c.minHearts))
            .textField("Maximum hearts (1-40; above 10 needs the player.json pack)", "20", String(c.maxHearts))
            .textField("Hearts taken per use (= heart items you get)", "1", String(c.takeAmount))
            .textField("Hearts given back per item used", "1", String(c.giveAmount))
            .textField("Take cooldown in seconds. 0 = none (owners ignore it)", "30", String(c.takeCooldown))
            .textField("Use cooldown in seconds. 0 = none (owners ignore it)", "5", String(c.useCooldown))
            .textField("Who can take hearts: names or tags. Empty = everyone", "vip,helper", c.takeWho)
            .textField("Who can use heart items: names or tags. Empty = everyone", "vip,helper", c.useWho)
            .textField("Commands when taking, separated by ';' (/ is fine, custom commands work) {player} {amount} {hearts}", "/effect @s speed 10 1; /spawn", c.takeCommands)
            .textField("Commands when using a heart item, separated by ';'", "/effect @s regeneration 5 1", c.useCommands)
            .textField("Message after taking ({player} {amount} {hearts}). Empty = none", "§cYou gave up a heart", c.takeMessage)
            .textField("Message after using. Empty = none", "§aHeart restored", c.useMessage)
            .textField("Broadcast after taking. Empty = none", "§e{player} gave up a heart!", c.broadcast)
            .textField("Sound. Empty = none", "random.levelup", c.sound)
            .toggle("Using a heart item also heals", !!c.healOnUse)
            .toggle("Cap mode only: heart cap never drains food/saturation", !!c.protectSaturation),
        player
    );
    if (res.canceled) return openHeartMenu(player);

    const v = res.formValues;
    const maxH = int(v[7], 10, 1, PACK_MAX);
    const minH = int(v[6], 1, 1, PACK_MAX);
    const next = {
        ...c,
        enabled: v[0] ? 1 : 0,
        item: v[1].trim(),
        itemName: v[2].trim(),
        itemLore: v[3].trim(),
        keepOnDeath: v[4] ? 1 : 0,
        startHearts: Math.min(maxH, int(v[5], 10, 1, PACK_MAX)),
        minHearts: minH,
        maxHearts: maxH,
        takeAmount: int(v[8], 1, 1, 64),
        giveAmount: int(v[9], 1, 1, 64),
        takeCooldown: String(secs(v[10])),
        useCooldown: String(secs(v[11])),
        takeWho: v[12].trim(),
        useWho: v[13].trim(),
        takeCommands: v[14].trim(),
        useCommands: v[15].trim(),
        takeMessage: v[16].trim(),
        useMessage: v[17].trim(),
        broadcast: v[18].trim(),
        sound: v[19].trim(),
        healOnUse: v[20] ? 1 : 0,
        protectSaturation: v[21] ? 1 : 0
    };

    if (!next.item) return player.sendMessage("§cHeart item can't be empty.");
    if (next.minHearts > next.maxHearts) return player.sendMessage("§cMinimum hearts can't be higher than the maximum.");
    try { buildHeartItem(next, 1); } catch (e) { return player.sendMessage(`§c"${next.item}" is not a vanilla item or a custom item ID.`); }

    saveConfig(next);
    player.sendMessage("§aHeart Steal settings saved.");
    openHeartMenu(player);
}

async function openKillConfig(player) {
    const c = getHeartConfig();
    const res = await hearts_deps.showForm(
        new ModalFormData()
            .title("Heart Steal: kill steal")
            .toggle("Kill steal enabled", !!c.killEnabled)
            .textField("Drop chance in % (0-100, decimals ok)", "25", String(c.dropChance))
            .dropdown("When the heart drops", [
                "Heart item drops on the ground where the victim died",
                "Heart item goes straight into the killer's inventory",
                "Killer gets the heart directly (item if their hearts are full)"
            ], c.dropMode)
            .dropdown("Victim loses hearts", ["Every time they are killed (even if nothing drops)", "Only when the heart actually drops"], c.victimLoses)
            .textField("Hearts per kill", "1", String(c.killAmount))
            .dropdown("Which deaths count", ["Only when a player kills them", "Any death (mobs, fall, fire...)"], c.killCauses)
            .textField("Immune victims: names or tags, never lose hearts. Empty = none", "admin,safe", c.immune)
            .textField("Who can steal: names or tags. Empty = everyone", "pvp", c.killerWho)
            .textField("Anti-farm: seconds before the same killer can steal from the same victim again. 0 = off", "300", String(c.farmCooldown))
            .textField("Message to the killer ({killer} {victim} {amount} {hearts} {chance}). Empty = none", "§aYou stole a heart from {victim}!", c.killerMessage)
            .textField("Message to the victim. Empty = none", "§cYou lost a heart.", c.victimMessage)
            .textField("Broadcast. Empty = none", "§e{killer} stole a heart from {victim}!", c.killBroadcast)
            .textField("Commands run as the killer, separated by ';' (/ is fine)", "/effect @s strength 10 1", c.killerCommands)
            .textField("Commands run as the victim (2s after death), separated by ';'", "/effect @s weakness 30 0", c.victimCommands)
            .textField("Sound for the killer. Empty = none", "random.levelup", c.killSound),
        player
    );
    if (res.canceled) return openHeartMenu(player);

    const v = res.formValues;
    const chance = parseFloat(v[1]);
    if (!(chance >= 0 && chance <= 100)) { player.sendMessage("§cDrop chance must be a number from 0 to 100."); return openKillConfig(player); }
    if (v[8].trim() && !(parseFloat(v[8]) >= 0)) { player.sendMessage("§cAnti-farm must be a positive number (or 0)."); return openKillConfig(player); }

    saveConfig({
        ...c,
        killEnabled: v[0] ? 1 : 0,
        dropChance: String(chance),
        dropMode: v[2],
        victimLoses: v[3],
        killAmount: int(v[4], 1, 1, 10),
        killCauses: v[5],
        immune: v[6].trim(),
        killerWho: v[7].trim(),
        farmCooldown: String(secs(v[8])),
        killerMessage: v[9].trim(),
        victimMessage: v[10].trim(),
        killBroadcast: v[11].trim(),
        killerCommands: v[12].trim(),
        victimCommands: v[13].trim(),
        killSound: v[14].trim()
    });
    player.sendMessage("§aKill steal settings saved.");
    openHeartMenu(player);
}

// /scriptevent heart:menu | heart:take
export function handleHeartEvent(sender, event) {
    const id = event.id.slice("heart:".length);
    const args = String(event.message || "").trim().split(/\s+/).filter(Boolean);
    const owner = hearts_deps.isOwner(sender);
    const c = getHeartConfig();

    if (id === "menu") openHeartMenu(sender);
    else if (id === "take") takeHeart(sender);
    else if (id === "use") {
        // uses the heart item in your main hand
        const stack = sender.getComponent("inventory")?.container?.getItem(sender.selectedSlotIndex);
        if (!stack || !isHeartItem(stack, c)) sender.sendMessage("§cHold a heart item in your main hand.");
        else useHeart(sender, stack);
    } else if (id === "status") {
        sender.sendMessage(`§eHearts: §c${getHearts(sender)}§e (min ${c.minHearts}, max ${c.maxHearts}) | Heart Steal: ${c.enabled ? "§aON" : "§cOFF"}§e | Kill steal: ${c.killEnabled ? `§a${c.dropChance}%` : "§coff"}`);
    } else if (id === "give" || id === "set" || id === "check") {
        if (!owner) { sender.sendMessage("§cYou don't have permission to do this."); return; }
        if (id === "give") {
            try { for (const s of stacksFor(c, Math.max(1, int(args[0], 1, 1, 64)))) hearts_deps.giveStack(sender, s); sender.sendMessage("§aGiven."); } catch (e) { sender.sendMessage("§cInvalid heart item."); }
        } else if (id === "check") {
            checkPack(sender);
            sender.sendMessage("§7Testing the player.json pack...");
        } else {
            // heart:set <player name> [hearts]   (no number = reset to starting hearts)
            const last = args[args.length - 1];
            const hasNum = args.length > 1 && /^\d+$/.test(last);
            const name = (hasNum ? args.slice(0, -1) : args).join(" ").replace(/"/g, "");
            const target = name ? world.getAllPlayers().find((p) => p.name.toLowerCase() === name.toLowerCase()) : sender;
            if (!target) { sender.sendMessage(`§cNo online player '${name}'. Usage: heart:set <player> [hearts]`); return; }
            const hearts = setHearts(target, hasNum ? int(last, c.startHearts, 1, c.maxHearts) : c.startHearts);
            sender.sendMessage(`§a${target.name} now has ${hearts} hearts.`);
            if (target.id !== sender.id) target.sendMessage(`§eYour hearts were set to ${hearts}.`);
        }
    } else sender.sendMessage("§cUnknown heart command. Use heart:menu, heart:take, heart:use, heart:status (owners: heart:give [n], heart:set <player> [hearts], heart:check).");
}

export function initHearts(d) {
    hearts_deps = d;

    world.afterEvents.itemUse.subscribe((ev) => {
        try {
            if (ev.source.typeId !== "minecraft:player") return;
            useHeart(ev.source, ev.itemStack);
        } catch (e) {
            console.error("Heart use error:", e);
        }
    });

    world.afterEvents.entityDie.subscribe((ev) => {
        try { handleDeath(ev); } catch (e) { console.error("Heart steal kill error:", e); }
    });

    world.afterEvents.playerSpawn.subscribe((ev) => {
        applied.delete(ev.player.id);
        tries.delete(ev.player.id);
        const pend = pendingHearts.get(ev.player.id);
        if (pend !== undefined) {
            pendingHearts.delete(ev.player.id);
            try { ev.player.setDynamicProperty(HP_KEY, pend); } catch (e) {}
        }
        system.runTimeout(() => { try { applyMax(ev.player, ev.initialSpawn ? 0 : 100); } catch (e) {} }, 10);
    });

    world.afterEvents.playerLeave.subscribe((ev) => {
        applied.delete(ev.playerId);
        tries.delete(ev.playerId);
        vitals.delete(ev.playerId);
        pendingHearts.delete(ev.playerId);
    });

    system.runInterval(tickCap, 1);
    system.runInterval(tickApply, 20);
}
