import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { setBar } from "./core.js";

// ═════════════════ vlAC ═════════════════
// Owners, creative, spectator and the tag "ac_bypass" are skipped, except in live test mode.
// Target: Minecraft Bedrock 1.21.51.

const NAME = "§l§cvlAC§r";
const KEY = "anticheat_cfg";
const ACTIONS = ["Alert owners only", "Alert + set back / cancel", "Alert + set back + kick"];
const CHECKS = [
    ["fly", "Fly / hover"], ["highjump", "High jump / fly up"], ["speed", "Speed"], ["nofall", "No fall damage"],
    ["jesus", "Walking on water"], ["phase", "Phase through blocks"], ["reach", "PvP reach"], ["cps", "Hit rate"],
    ["aura", "Kill aura (hits behind / many targets)"], ["nuker", "Nuker"], ["blockreach", "Block reach"], ["fastplace", "Fast place"]
];
const DEFAULTS = {
    enabled: true, action: 1, kickAt: 10,
    maxSpeed: 11, maxReach: 5, maxCps: 20, maxBreak: 25, maxPlace: 25,
    ...Object.fromEntries(CHECKS.map(([k]) => [k, true]))
};

let D = null;
let cfg = { ...DEFAULTS };
const state = new Map();   // playerId -> data
const testing = new Set(); // playerIds in live test mode
const log = [];            // newest first
let lastError = "";

const data = (p) => {
    let s = state.get(p.id);
    if (!s) state.set(p.id, (s = { last: null, safe: null, groundY: 0, peakY: 0, air: false, hover: 0, water: 0, phase: 0, moves: [], hits: [], breaks: [], places: [], flags: [], alertAt: {}, grace: 0, ice: 0, bounce: 0, fallHurt: -1000, bps: 0, lastFlag: "none" }));
    return s;
};

function guard(fn) {
    try { fn(); } catch (e) {
        const text = String(e);
        if (text !== lastError) console.warn(`[vlAC] ${text}`);
        lastError = text;
    }
}

function exemptReason(p) {
    let mode = "";
    try { mode = String(p.getGameMode()).toLowerCase(); } catch (e) {}
    if (mode === "creative" || mode === "spectator") return mode;
    if (testing.has(p.id)) return "";
    if (D.isOwner(p)) return "owner";
    return p.hasTag("ac_bypass") ? "ac_bypass" : "";
}
const active = (p, check) => (cfg.enabled || testing.has(p.id)) && cfg[check] && !exemptReason(p);

function flag(p, check, info) {
    const s = data(p);
    const now = system.currentTick;
    s.flags = s.flags.filter((t) => now - t < 1200);
    s.flags.push(now);
    s.lastFlag = `${check} (${info})`;
    const test = testing.has(p.id);
    if (now - (s.alertAt[check] ?? -1000) >= 20) {
        s.alertAt[check] = now;
        const text = `${NAME} §f${p.name}§c: ${check} §7(${info}) x${s.flags.length}`;
        log.unshift(text);
        if (log.length > 40) log.pop();
        if (test) p.sendMessage(`${text} §e[test]`);
        else D.notifyOwners(text);
    }
    if (!test && cfg.action === 2 && s.flags.length >= cfg.kickAt) {
        s.flags = [];
        D.kickPlayer(p, `vlAC: ${check}`);
    }
}
const punishing = (p) => cfg.action > 0 && !testing.has(p.id);

function setBack(p) {
    const s = data(p);
    if (!punishing(p) || !s.safe) return;
    try { p.teleport(s.safe, { keepVelocity: false }); s.last = null; } catch (e) {}
}

const blockAt = (p, x, y, z) => p.dimension.getBlock({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });
const idAt = (p, x, y, z) => (blockAt(p, x, y, z)?.typeId ?? "unloaded").replace("minecraft:", "");

// nothing but air around and below the feet
function openAir(p) {
    const l = p.location;
    for (let dy = 0; dy >= -2; dy--)
        for (let dx = -1; dx <= 1; dx++)
            for (let dz = -1; dz <= 1; dz++)
                if (idAt(p, l.x + dx * 0.6, l.y + dy, l.z + dz * 0.6) !== "air") return false;
    return true;
}

const SOFT = /water|web|slime|hay_block|powder_snow|honey|_bed$|^bed$|ladder|vine|scaffolding|sweet_berry|unloaded/;
const FULL = /^(stone|cobblestone|dirt|grass_block|deepslate|cobbled_deepslate|bedrock|obsidian|netherrack|end_stone|sandstone|brick_block|stone_bricks|iron_block|gold_block|diamond_block|emerald_block|glass|.*_planks|.*_log|.*_wool|.*_concrete|.*_terracotta)$/;

function checkPlayer(p) {
    const s = data(p);
    const now = system.currentTick;
    const l = p.location;
    const prev = s.last;
    s.last = { x: l.x, y: l.y, z: l.z, dim: p.dimension.id };
    const flat = prev ? Math.hypot(l.x - prev.x, l.z - prev.z) : 0;
    const dy = prev ? l.y - prev.y : 0;
    if (!prev || prev.dim !== p.dimension.id || flat > 8 || Math.abs(dy) > 8) { s.grace = now + 40; s.moves = []; } // teleport

    const held = p.getComponent("minecraft:equippable")?.getEquipment("Mainhand")?.typeId ?? "";
    if (/trident|mace|wind_charge/.test(held)) s.grace = Math.max(s.grace, now + 20);

    const free = now >= s.grace && !p.isGliding && !p.isFlying && !p.isInWater && !p.isSwimming && !p.isClimbing &&
        !p.getComponent("minecraft:riding") && !p.getEffect("levitation") && !p.getEffect("slow_falling");
    if (p.isGliding) s.grace = now + 30;

    const onGround = p.isOnGround;
    const under = idAt(p, l.x, l.y - 0.5, l.z);
    const feet = idAt(p, l.x, l.y + 0.1, l.z);
    if (/ice/.test(under)) s.ice = now + 40;
    if (/slime|_bed$|^bed$|honey/.test(under)) s.bounce = now + 100;

    // speed: average over half a second
    s.moves.push(flat);
    if (s.moves.length > 10) s.moves.shift();
    s.bps = s.moves.reduce((a, b) => a + b, 0) * (20 / s.moves.length);

    if (!free) {
        s.hover = s.water = s.phase = 0;
        s.moves = [];
        s.air = false;
        s.groundY = s.peakY = l.y;
        s.safe = s.last;
        return;
    }

    if (onGround) {
        if (s.air && active(p, "nofall")) checkLanding(p, s.peakY - l.y, under, feet);
        s.air = false;
        s.groundY = s.peakY = l.y;
        if (!/water|lava/.test(under)) s.safe = s.last;
    } else {
        s.air = true;
        s.peakY = Math.max(s.peakY, l.y);
        if (/water|web|ladder|vine|scaffolding/.test(feet)) s.peakY = s.groundY = l.y;
    }

    if (active(p, "speed") && s.moves.length === 10) {
        const boost = (1 + 0.2 * ((p.getEffect("speed")?.amplifier ?? -1) + 1)) * (now < s.ice ? 2.5 : 1);
        if (s.bps > cfg.maxSpeed * boost) { flag(p, "speed", `${s.bps.toFixed(1)} b/s`); s.moves = []; setBack(p); }
    }
    if (active(p, "fly")) {
        s.hover = !onGround && dy > -0.04 && openAir(p) ? s.hover + 1 : 0;
        if (s.hover >= 20) { s.hover = 0; flag(p, "fly", "hovering 1s"); setBack(p); }
    }
    if (active(p, "highjump") && !onGround && dy > 0 && now >= s.bounce) {
        const jump = (p.getEffect("jump_boost")?.amplifier ?? -1) + 1;
        const rise = l.y - s.groundY;
        if (rise > 2.2 + jump * 1.5) { flag(p, "high jump", `${rise.toFixed(1)} blocks up`); s.groundY = l.y; setBack(p); }
    }
    if (active(p, "jesus")) {
        s.water = /water/.test(under) && feet === "air" && Math.abs(dy) < 0.05 && flat > 0.05 ? s.water + 1 : 0;
        if (s.water >= 15) { s.water = 0; flag(p, "water walk", "walking on water"); setBack(p); }
    }
    if (active(p, "phase")) {
        const h = p.getHeadLocation();
        s.phase = flat > 0.05 && FULL.test(idAt(p, h.x, h.y, h.z)) ? s.phase + 1 : 0;
        if (s.phase >= 4) { s.phase = 0; flag(p, "phase", "moving inside a block"); setBack(p); }
    }
}

// a long fall on hard ground must cause fall damage
function checkLanding(p, fall, under, feet) {
    if (fall < 5 || SOFT.test(under) || SOFT.test(feet) || p.getEffect("resistance") || p.getEffect("jump_boost")) return;
    try { if (world.gameRules?.fallDamage === false) return; } catch (e) {}
    const landed = system.currentTick;
    system.runTimeout(() => guard(() => {
        if (data(p).fallHurt < landed - 3) flag(p, "no fall", `${fall.toFixed(0)} blocks, no damage`);
    }), 6);
}

function onHit({ damagingEntity: p, hitEntity: target }) {
    if (p?.typeId !== "minecraft:player" || !target) return;
    const s = data(p);
    const now = system.currentTick;
    s.hits = s.hits.filter((h) => now - h.t < 20);
    s.hits.push({ t: now, id: target.id });
    if (active(p, "cps") && s.hits.length > cfg.maxCps) flag(p, "hit rate", `${s.hits.length}/s`);

    const a = p.getHeadLocation(), b = target.location;
    const y = Math.min(Math.max(a.y, b.y), b.y + 1.8);
    const d = Math.hypot(a.x - b.x, a.y - y, a.z - b.z);
    if (active(p, "reach") && target.typeId === "minecraft:player" && d - 0.3 > cfg.maxReach) flag(p, "reach", `${(d - 0.3).toFixed(1)} blocks`);
    if (active(p, "aura")) {
        const v = p.getViewDirection();
        const flatD = Math.hypot(b.x - a.x, b.z - a.z), flatV = Math.hypot(v.x, v.z);
        if (flatD > 1.5 && flatV > 0.3 && ((b.x - a.x) * v.x + (b.z - a.z) * v.z) / (flatD * flatV) < 0) flag(p, "kill aura", "hit something behind");
        const targets = new Set(s.hits.filter((h) => now - h.t <= 3).map((h) => h.id));
        if (targets.size >= 3) flag(p, "kill aura", `${targets.size} targets at once`);
    }
}

const blockDistance = (p, l) => {
    const h = p.getHeadLocation();
    return Math.hypot(h.x - l.x - 0.5, h.y - l.y - 0.5, h.z - l.z - 0.5);
};

function onBreakBefore(ev) {
    const p = ev.player;
    if (ev.cancel) return;
    const s = data(p);
    const now = system.currentTick;
    const report = (check, info) => {
        if (punishing(p)) ev.cancel = true;
        system.run(() => guard(() => flag(p, check, info))); // messages and kicks aren't allowed inside a before event
    };
    s.breaks = s.breaks.filter((t) => now - t < 20);
    s.breaks.push(now);
    if (active(p, "nuker") && s.breaks.length > cfg.maxBreak) report("nuker", `${s.breaks.length} blocks/s`);
    const d = blockDistance(p, ev.block.location);
    if (active(p, "blockreach") && d > 8) report("block reach", `${d.toFixed(1)} blocks`);
}

function onPlace({ player: p, block }) {
    const s = data(p);
    const now = system.currentTick;
    s.places = s.places.filter((t) => now - t < 20);
    s.places.push(now);
    if (active(p, "fastplace") && s.places.length > cfg.maxPlace) flag(p, "fast place", `${s.places.length} blocks/s`);
    const d = blockDistance(p, block.location);
    if (active(p, "blockreach") && d > 8) flag(p, "block reach", `${d.toFixed(1)} blocks`);
}

function liveView(p) {
    const s = data(p);
    const now = system.currentTick;
    const count = (list) => list.filter((h) => now - (h.t ?? h) < 20).length;
    const skip = exemptReason(p);
    setBar(p, "vlac", `${NAME} §eTEST ${skip ? `§cSKIPPED: ${skip}` : now < s.grace ? "§egrace" : "§achecking"}\n` +
        `§7speed §f${s.bps.toFixed(1)}/${cfg.maxSpeed} §7air §f${p.isOnGround ? "no" : "yes"} §7hover §f${s.hover}/20 §7rise §f${Math.max(0, p.location.y - s.groundY).toFixed(1)}\n` +
        `§7hits §f${count(s.hits)}/s §7broken §f${count(s.breaks)}/s §7placed §f${count(s.places)}/s\n` +
        `§7last flag: §c${s.lastFlag}${lastError ? `\n§4error: ${lastError.slice(0, 60)}` : ""}`, 6, 10);
}

function tick() {
    for (const p of world.getAllPlayers()) {
        if (cfg.enabled || testing.has(p.id)) guard(() => checkPlayer(p));
        if (testing.has(p.id) && system.currentTick % 2 === 0) guard(() => liveView(p));
    }
}

// ───────────── panel tab ─────────────
const save = () => world.setDynamicProperty(KEY, JSON.stringify(cfg));

export async function openAntiCheatMenu(player) {
    if (!D.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const res = await D.showForm(
        new ActionFormData()
            .title(NAME)
            .body(`Status: ${cfg.enabled ? "§aON" : "§cOFF"}§r\nAction: ${ACTIONS[cfg.action]}\n§7Live test checks you even with the owner tag, shows values above the hotbar and never punishes. Use Survival.`)
            .button(cfg.enabled ? "§cTurn OFF" : "§aTurn ON")
            .button(testing.has(player.id) ? "§cStop live test" : "§eStart live test")
            .button("Checks")
            .button("Limits and action")
            .button(`Recent flags (${log.length})`)
            .button("§c<- Back"),
        player
    );
    if (res.canceled) return;
    switch (res.selection) {
        case 0: cfg.enabled = !cfg.enabled; save(); return openAntiCheatMenu(player);
        case 1:
            if (testing.delete(player.id)) player.sendMessage(`${NAME} §7live test stopped.`);
            else { testing.add(player.id); state.delete(player.id); player.sendMessage(`${NAME} §alive test started. §7Switch to Survival and close the menu.`); }
            return;
        case 2: return editChecks(player);
        case 3: return editLimits(player);
        case 4: {
            const r = await D.showForm(new ActionFormData().title("Recent flags").body(log.join("\n") || "Nothing yet.").button("<- Back"), player);
            if (!r.canceled) openAntiCheatMenu(player);
            return;
        }
        default: D.openMainMenu(player);
    }
}

async function editChecks(player) {
    const form = new ModalFormData().title(`${NAME} checks`);
    for (const [k, label] of CHECKS) form.toggle(label, !!cfg[k]);
    const res = await D.showForm(form, player);
    if (!res.canceled) {
        CHECKS.forEach(([k], i) => (cfg[k] = !!res.formValues[i]));
        save();
    }
    openAntiCheatMenu(player);
}

async function editLimits(player) {
    const res = await D.showForm(
        new ModalFormData()
            .title(`${NAME} limits`)
            .dropdown("Action", ACTIONS, cfg.action)
            .slider("Kick after this many flags in 60s", 3, 50, 1, cfg.kickAt)
            .slider("Max speed (blocks per second)", 8, 40, 1, cfg.maxSpeed)
            .slider("Max PvP reach (blocks)", 4, 10, 1, cfg.maxReach)
            .slider("Max hits per second", 8, 40, 1, cfg.maxCps)
            .slider("Max blocks broken per second", 5, 60, 1, cfg.maxBreak)
            .slider("Max blocks placed per second", 5, 60, 1, cfg.maxPlace),
        player
    );
    if (!res.canceled) {
        const [action, kickAt, maxSpeed, maxReach, maxCps, maxBreak, maxPlace] = res.formValues;
        Object.assign(cfg, { action, kickAt, maxSpeed, maxReach, maxCps, maxBreak, maxPlace });
        save();
    }
    openAntiCheatMenu(player);
}

export function initAntiCheat(deps) {
    D = deps;
    system.run(() => guard(() => { cfg = { ...DEFAULTS, ...JSON.parse(world.getDynamicProperty(KEY) || "{}") }; }));
    system.runInterval(tick, 1);
    world.afterEvents.entityHitEntity.subscribe((ev) => guard(() => onHit(ev)));
    world.afterEvents.playerPlaceBlock.subscribe((ev) => guard(() => onPlace(ev)));
    world.beforeEvents.playerBreakBlock.subscribe((ev) => guard(() => onBreakBefore(ev)));
    // knockback, respawns and fall damage
    world.afterEvents.entityHurt.subscribe(({ hurtEntity, damageSource }) => guard(() => {
        if (hurtEntity.typeId !== "minecraft:player") return;
        const s = data(hurtEntity);
        if (damageSource.cause === "fall") s.fallHurt = system.currentTick;
        else s.grace = system.currentTick + 20;
    }));
    world.afterEvents.playerSpawn.subscribe(({ player }) => { data(player).grace = system.currentTick + 60; });
    world.afterEvents.playerLeave.subscribe(({ playerId }) => { state.delete(playerId); testing.delete(playerId); });
}