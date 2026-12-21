import { world, system, BlockTypes, EffectTypes, BlockPermutation } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { list, num, dimKeyOf, DIM_KEYS, parseBox, boxText, boxVolume, inBox, boxInside, setBar, getDim, DIM_LABELS, boxDistance, fillText, parseDuration, formatTicks } from "./core.js";

// ═════════════════ PART: regions ═════════════════
// Regions: protect areas from breaking, placing, block use, interaction and attacks.
// A region can hold subregions (exceptions or stricter zones inside it). The smallest area under a position wins.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.
//
// Placing is blocked BEFORE it happens (playerInteractWithBlock), so the item never leaves the hand.
// If a block still gets placed (a case the check could not see), it is removed and the item is given back.
// Breaking is cancelled before it happens, so the block, its drops and the tool's durability stay untouched
// (the held item is also restored one tick later as a safety net).

let regions_deps = null;
const regions_KEY = "region_";
const regions_VALID_ID = /^[a-zA-Z0-9_\-]+$/;
const ACTIONS = ["break", "place", "use", "interact", "attack"];
const DEFAULT_MSG = {
    break: "§cYou can't break blocks here.",
    place: "§cYou can't place blocks here.",
    use: "§cYou can't use that here.",
    interact: "§cYou can't interact here.",
    attack: "§cYou can't attack here."
};
const DIM_CHOICES = ["overworld", "nether", "the_end", "any"];
const DIM_NAMES = ["Overworld", "Nether", "The End", "Any dimension"];

let regions = [];

// ───────────── storage ─────────────
function normProt(p, def) {
    const o = {};
    for (const a of ACTIONS) o[a] = p && p[a] !== undefined ? (p[a] ? 1 : 0) : def[a];
    return o;
}
function normMsg(m) {
    const o = {};
    for (const a of ACTIONS) o[a] = (m && m[a]) || "";
    return o;
}
const REGION_PROT = { break: 1, place: 1, use: 0, interact: 0, attack: 0 };
const SUB_PROT = { break: 0, place: 0, use: 0, interact: 0, attack: 0 };

function parseNode(raw, isSub) {
    const b = parseBox(raw.area);
    if (!b.box) return null;
    const n = {
        id: raw.id,
        name: raw.name || "",
        enabled: raw.enabled === undefined ? 1 : (raw.enabled ? 1 : 0),
        area: raw.area,
        box: b.box,
        allowed: raw.allowed || "",
        tokens: list(raw.allowed),
        prot: normProt(raw.prot, isSub ? SUB_PROT : REGION_PROT),
        msg: normMsg(raw.msg),
        placedOnly: raw.placedOnly ? 1 : 0,
        // regions saved before the Effects textbox existed keep their old attack shield as "resistance 5"
        effects: raw.effects !== undefined ? String(raw.effects) : (!isSub && raw.prot && raw.prot.attack ? "resistance 5" : ""),
        effWho: [0, 1, 2].includes(raw.effWho) ? raw.effWho : 0,
        effWhen: raw.effects !== undefined ? (raw.effWhen ? 1 : 0) : 1,
        effRange: raw.effRange || "48"
    };
    n.eff = parseEffects(n.effects).list;
    return n;
}

function loadRaw(id) {
    const raw = world.getDynamicProperty(regions_KEY + id);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

function regions_compile(raw) {
    const r = parseNode(raw, false);
    if (!r) return null;
    r.dim = DIM_CHOICES.includes(raw.dim) ? raw.dim : "overworld";
    r.subs = (raw.subs || []).map((s) => parseNode(s, true)).filter(Boolean);
    r.rawSubs = raw.subs || [];
    r.border = normBorder(raw.border);
    return r;
}

function regions_reload() {
    regions = [];
    for (const k of world.getDynamicPropertyIds()) {
        if (!k.startsWith(regions_KEY)) continue;
        const raw = loadRaw(k.slice(regions_KEY.length));
        const r = raw && regions_compile(raw);
        if (r) regions.push(r);
    }
    regions.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

function getRegion(id) {
    return regions.find((r) => r.id === id) || null;
}

// plain object that is saved (keeps the original text fields)
function toRaw(r) {
    const node = (n) => ({ id: n.id, name: n.name, enabled: n.enabled, area: n.area, allowed: n.allowed, prot: n.prot, msg: n.msg, placedOnly: n.placedOnly ? 1 : 0, effects: n.effects || "", effWho: n.effWho || 0, effWhen: n.effWhen || 0, effRange: n.effRange || "48" });
    return { ...node(r), dim: r.dim, border: r.border, subs: r.subs.map(node) };
}

function saveRegion(r) {
    world.setDynamicProperty(regions_KEY + r.id, JSON.stringify(toRaw(r)));
    regions_reload();
}

function deleteRegion(id) {
    world.setDynamicProperty(regions_KEY + id, undefined);
    regions_reload();
}

// ───────────── protection lookup ─────────────
function isAllowed(player, node, parent) {
    const tokens = node.tokens.length ? node.tokens : parent.tokens; // empty subregion list = same as the region
    return tokens.some((t) => regions_deps.matchesToken(player, t));
}

// the smallest enabled area (region or subregion) that contains the position
function areaAt(dimKey, x, y, z) {
    let best = null, bestVol = Infinity;
    for (const r of regions) {
        if (!r.enabled || (r.dim !== "any" && r.dim !== dimKey) || !inBox(r.box, x, y, z)) continue;
        let v = boxVolume(r.box);
        if (v < bestVol) { best = { node: r, parent: r }; bestVol = v; }
        for (const s of r.subs) {
            if (!s.enabled || !inBox(s.box, x, y, z)) continue;
            v = boxVolume(s.box);
            if (v <= bestVol) { best = { node: s, parent: r }; bestVol = v; }
        }
    }
    return best;
}

// null = allowed, otherwise the message to send ("" = deny silently)
function evaluate(player, dimId, loc, action) {
    if (regions.length === 0 || regions_deps.isOwner(player)) return null;
    const hit = areaAt(dimKeyOf(dimId), Math.floor(loc.x), Math.floor(loc.y), Math.floor(loc.z));
    if (!hit || !hit.node.prot[action]) return null;
    if (isAllowed(player, hit.node, hit.parent)) return null;
    const m = hit.node.msg[action] || hit.parent.msg[action] || DEFAULT_MSG[action];
    return /^off$/i.test(m) ? "" : m;
}

// used by rtp.js: is this spot inside any enabled region?
export function isInsideRegion(dimKey, x, y, z) {
    const guards = (n) => n.placedOnly || ACTIONS.some((a) => n.prot[a]) || n.eff.length;
    return regions.some((r) => r.enabled && (r.dim === "any" || r.dim === dimKey) && (
        (inBox(r.box, x, y, z) && (guards(r) || r.subs.length)) || (r.border.mode === 2 && inBorder(r, { x, y, z }))));
}

// ───────────── messages / durability ─────────────
const lastMsg = new Map(); // "playerId|action" -> tick
function tell(player, action, msg) {
    if (!msg) return;
    const k = `${player.id}|${action}`;
    const now = system.currentTick;
    if (now - (lastMsg.get(k) ?? -100) < 20) return;
    lastMsg.set(k, now);
    system.run(() => { try { player.sendMessage(msg); } catch (e) {} });
}

// remembers the held item; one tick after a cancelled action it gets its durability and amount back
function guardHeld(player, wantAmount) {
    let snap;
    try {
        const slot = player.selectedSlotIndex;
        const it = player.getComponent("inventory")?.container?.getItem(slot);
        if (!it) return;
        let dur = null;
        try { dur = it.getComponent("minecraft:durability")?.damage ?? null; } catch (e) {}
        snap = { slot, typeId: it.typeId, amount: it.amount, dur };
    } catch (e) { return; }
    system.runTimeout(() => {
        try {
            const c = player.getComponent("inventory")?.container;
            const it = c?.getItem(snap.slot);
            if (!it || it.typeId !== snap.typeId) return;
            let changed = false;
            if (snap.dur !== null) {
                const d = it.getComponent("minecraft:durability");
                if (d && d.damage > snap.dur) { d.damage = snap.dur; changed = true; }
            }
            if (wantAmount && it.amount < snap.amount) { it.amount = snap.amount; changed = true; }
            if (changed) c.setItem(snap.slot, it);
        } catch (e) {}
    }, 2);
}

// ───────────── what an item / block does ─────────────
const USABLE = /(chest|barrel|door|trapdoor|button|lever|furnace|smoker|blast_furnace|crafting_table|anvil|_bed$|^bed$|shulker_box|hopper|dropper|dispenser|enchanting_table|brewing_stand|loom|cartography_table|grindstone|smithing_table|stonecutter|beacon|jukebox|noteblock|note_block|fence_gate|repeater|comparator|cauldron|lectern|composter|bell|campfire|respawn_anchor|cake|command_block|_sign$|daylight_detector|decorated_pot|flower_pot|candle|chiseled_bookshelf|crafter|vault|trial_spawner)/;
const PLACE_ITEM = /(_bucket$|^bucket$|_sign$|_door$|_bed$|_banner$|_head$|_skull$|seeds$|^(potato|carrot|wheat|nether_wart|redstone|string|cocoa_beans|sweet_berries|glow_berries|kelp|sugar_cane|bamboo|flint_and_steel|fire_charge|lead|painting|item_frame|glow_item_frame|armor_stand|end_crystal|minecart|chest_minecart|hopper_minecart|tnt_minecart|furnace_minecart|boat|chest_boat)$|_boat$|_minecart$|spawn_egg$)/;

function isPlacer(typeId) {
    const n = typeId.replace("minecraft:", "");
    if (PLACE_ITEM.test(n)) return true;
    try { return !!BlockTypes.get(typeId); } catch (e) { return false; }
}

const FACE = {
    up: [0, 1, 0], down: [0, -1, 0], north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0]
};

// ───────────── events ─────────────
// does "only placed blocks" apply to this player at this block, and why
function placedRule(player, block) {
    const key = dimKeyOf(block.dimension.id), l = block.location;
    const hit = areaAt(key, l.x, l.y, l.z);
    if (!hit) return { on: false, hit, why: "no enabled region covers this block" };
    const exception = hit.node !== hit.parent && !hit.node.placedOnly;
    const source = hit.node.placedOnly ? hit.node : !exception && regions.find((r) => r.enabled && r.placedOnly && (r.dim === "any" || r.dim === key) && inBox(r.box, l.x, l.y, l.z));
    if (!source) return { on: false, hit, why: exception ? `subregion "${hit.node.id}" has the toggle off` : "the toggle is off in every region here" };
    if (regions_deps.isOwner(player)) return { on: false, hit, why: "you have the owner tag" };
    if (isAllowed(player, hit.node, hit.parent)) return { on: false, hit, why: `your name or tag is in the allowed list of "${hit.node.id}"` };
    return { on: true, hit, why: `turned on by "${source.id}"` };
}

function checkBlock(player) {
    const block = player.getBlockFromViewDirection({ maxDistance: 8 })?.block;
    if (!block) { player.sendMessage("§cLook at a block first."); return; }
    const l = block.location;
    const rule = placedRule(player, block);
    player.sendMessage(`§6[Check] §f${block.typeId.replace("minecraft:", "")} at ${l.x} ${l.y} ${l.z}\n§7Recorded as placed: §f${isPlaced(block) ? "yes" : "no"}\n§7Placed-only rule for you: §f${rule.on ? "ON" : "OFF"} (${rule.why})`);
}

// /scriptevent region:pos1 | region:pos2 | region:save <id> [x1 y1 z1 x2 y2 z2]
const corners = new Map(); // playerId -> { pos1, pos2 }

function setCorner(player, which) {
    const p = { x: Math.floor(player.location.x), y: Math.floor(player.location.y), z: Math.floor(player.location.z), dim: dimKeyOf(player.dimension) };
    corners.set(player.id, { ...corners.get(player.id), [which]: p });
    player.sendMessage(`§a${which} = ${p.x} ${p.y} ${p.z}`);
}

function quickSave(player, message) {
    const [id, ...coords] = String(message || "").trim().split(/\s+/);
    const say = (m) => player.sendMessage(m);
    if (!regions_VALID_ID.test(id || "")) { say("§cUse region:save <id> [x1 y1 z1 x2 y2 z2]."); return; }
    const here = [player.location.x, player.location.y, player.location.z];
    let nums;
    let dim = dimKeyOf(player.dimension);
    if (coords.length) {
        nums = coords.map((c, i) => Math.floor(c.startsWith("~") ? here[i % 3] + Number(c.slice(1) || 0) : Number(c)));
        if (nums.length !== 6 || !nums.every(Number.isFinite)) { say("§cGive 6 coordinates (~ works), or none to use pos1 and pos2."); return; }
    } else {
        const { pos1, pos2 } = corners.get(player.id) || {};
        if (!pos1 || !pos2 || pos1.dim !== pos2.dim) { say("§cSet region:pos1 and region:pos2 first (same dimension)."); return; }
        nums = [pos1.x, pos1.y, pos1.z, pos2.x, pos2.y, pos2.z];
        dim = pos1.dim;
    }
    const area = `${nums.slice(0, 3).join(" ")}, ${nums.slice(3).join(" ")}`;
    const box = parseBox(area).box;
    regions_reload();
    const old = getRegion(id);
    if (old && old.subs.some((s) => !boxInside(s.box, box))) { say("§cNot saved: some subregions would end up outside the new area."); return; }
    const next = old ? { ...old } : { id, name: "", enabled: 1, allowed: "", prot: { ...REGION_PROT }, msg: normMsg(null), subs: [], border: normBorder(null), dim };
    next.area = area;
    if (next.dim !== "any") next.dim = dim;
    world.setDynamicProperty(regions_KEY + id, JSON.stringify(toRaw(next)));
    regions_reload();
    say(`§aRegion '${id}' ${old ? "overwritten" : "created"}: ${area}`);
}

function onBreak(ev) {
    const b = ev.block;
    let msg = evaluate(ev.player, b.dimension.id, b.location, "break");
    const rule = placedRule(ev.player, b);
    if (rule.on) {
        if (!isPlaced(b)) msg = "§cYou can only break blocks placed by players.";
        else if (rule.hit.node.placedOnly) msg = null;
    }
    if (msg === null) return;
    ev.cancel = true;
    tell(ev.player, "break", msg);
    guardHeld(ev.player, false);
}

function onPlaceBefore(ev) {
    const b = ev.block;
    const msg = evaluate(ev.player, b.dimension.id, b.location, "place");
    if (msg === null) return;
    ev.cancel = true;
    tell(ev.player, "place", msg);
    guardHeld(ev.player, true);
}

function onInteractBlock(ev) {
    if (ev.isFirstEvent === false) return;
    const p = ev.player, block = ev.block, item = ev.itemStack;
    if (regions.length === 0 || regions_deps.isOwner(p)) return;
    const dimId = block.dimension.id;
    const typeName = block.typeId.replace("minecraft:", "");
    const usable = USABLE.test(typeName);
    const usingBlock = usable && !(p.isSneaking && item);

    let action = null, msg = null;
    if (typeName === "chiseled_bookshelf") {
        // taking a book out (empty hand) or putting one in: denied when EITHER "use" or "interact" is protected,
        // with any item and sneaking or not
        action = "use";
        msg = evaluate(p, dimId, block.location, "use");
        if (msg === null) {
            msg = evaluate(p, dimId, block.location, "interact");
            if (msg !== null) action = "interact";
        }
    } else if (usingBlock) {
        action = "use";
        msg = evaluate(p, dimId, block.location, "use");
    } else if (item) {
        if (isPlacer(item.typeId)) {
            const f = FACE[String(ev.blockFace).toLowerCase()] || [0, 0, 0];
            const l = block.location;
            action = "place";
            msg = evaluate(p, dimId, { x: l.x + f[0], y: l.y + f[1], z: l.z + f[2] }, "place");
        } else {
            action = "interact";
            msg = evaluate(p, dimId, block.location, "interact");
        }
    }
    if (msg === null || action === null) return;
    ev.cancel = true;
    tell(p, action, msg);
    guardHeld(p, true);
}

function onInteractEntity(ev) {
    const t = ev.target;
    // NPCs (dialogue / shop NPCs) are always allowed
    if (t.typeId === "minecraft:npc") return;
    const msg = evaluate(ev.player, t.dimension.id, t.location, "interact");
    if (msg === null) return;
    ev.cancel = true;
    tell(ev.player, "interact", msg);
}

// safety net: a block that was placed anyway is removed and the item goes back to the player
function onPlaceAfter(ev) {
    const b = ev.block, p = ev.player;
    const msg = evaluate(p, b.dimension.id, b.location, "place");
    if (msg === null) {
        if (regions_deps.isOwner(p)) markPlaced(b.dimension.id, b.location, false); // owner builds are protected like the map
        else trackPlaced(b);
        return;
    }
    let stack = null;
    try { stack = b.getItemStack(1, true); } catch (e) {}
    try { b.setType("minecraft:air"); } catch (e) { return; }
    let creative = false;
    try { creative = String(p.getGameMode()).toLowerCase() === "creative"; } catch (e) {}
    if (stack && !creative) regions_deps.giveStack(p, stack);
    tell(p, "place", msg);
}

// attacks: the damage is healed back (a one-shot kill can't be undone, see the shield below)
function onHurt(ev) {
    const atk = ev.damageSource?.damagingEntity;
    if (!atk || atk.typeId !== "minecraft:player") return;
    const victim = ev.hurtEntity;
    const msg = evaluate(atk, victim.dimension.id, victim.location, "attack");
    if (msg === null) return;
    try {
        const h = victim.getComponent("health");
        if (h && h.currentValue > 0) h.setCurrentValue(Math.min(h.effectiveMax, h.currentValue + ev.damage));
    } catch (e) {}
    tell(atk, "attack", msg);
}

// region effects: every entity standing inside a region gets the effects set in its "Effects" textbox.
// Format: "name level" separated by commas, e.g. "resistance 5, regeneration 2" (level 5 = Resistance V = no damage).
// A subregion with an empty textbox uses the region's effects; "off" = no effects there.
const NO_EFFECT_TYPES = ["minecraft:item", "minecraft:xp_orb", "minecraft:arrow", "minecraft:thrown_trident", "minecraft:snowball", "minecraft:egg", "minecraft:ender_pearl", "minecraft:fireworks_rocket", "minecraft:tnt", "minecraft:falling_block", "minecraft:painting", "minecraft:leash_knot"];

function parseEffects(text) {
    const out = [], errors = [];
    if (/^off$/i.test(String(text || "").trim())) return { list: out, errors };
    for (const part of String(text || "").split(",")) {
        const t = part.trim().split(/\s+/).filter(Boolean);
        if (!t.length) continue;
        const id = t[0].toLowerCase().replace(/^minecraft:/, "");
        const lvl = t[1] === undefined ? 1 : parseInt(t[1]);
        let ok = /^[a-z_]+$/.test(id);
        try { if (ok && EffectTypes.get(id) === undefined) ok = false; } catch (e) {}
        if (!ok || !(lvl >= 1 && lvl <= 256)) { errors.push(part.trim()); continue; }
        out.push({ id, amp: lvl - 1 });
    }
    return { list: out, errors };
}

// the node whose effect settings apply (a subregion with an empty textbox uses its region)
const effNode = (node, parent) => (String(node.effects || "").trim() ? node : parent);

function nearUnallowed(v, hit, range, players) {
    const l = v.location;
    for (const a of players) {
        if (a.id === v.id || a.dimension.id !== v.dimension.id || regions_deps.isOwner(a) || isAllowed(a, hit.node, hit.parent)) continue;
        const al = a.location;
        if (Math.hypot(al.x - l.x, al.y - l.y, al.z - l.z) <= range) return true;
    }
    return false;
}

function tickEffects() {
    const active = regions.filter((r) => r.enabled && (r.eff.length || r.subs.some((s) => s.enabled && s.eff.length)));
    if (!active.length) return;
    const players = world.getAllPlayers();
    const done = new Set();
    for (const r of active) {
        const dims = r.dim === "any" ? DIM_CHOICES.slice(0, 3) : [r.dim];
        for (const dk of dims) {
            let ents = [];
            try {
                const b = r.box;
                ents = world.getDimension(dk).getEntities({
                    location: { x: b.x1, y: b.y1, z: b.z1 },
                    volume: { x: b.x2 - b.x1 + 1, y: b.y2 - b.y1 + 1, z: b.z2 - b.z1 + 1 },
                    excludeTypes: NO_EFFECT_TYPES
                });
            } catch (e) { continue; }
            for (const v of ents) {
                if (done.has(v.id)) continue;
                try {
                    const l = v.location;
                    const hit = areaAt(dk, Math.floor(l.x), Math.floor(l.y), Math.floor(l.z));
                    if (!hit) continue;
                    const n = effNode(hit.node, hit.parent);
                    if (!n.eff.length) continue;
                    const isPlayer = v.typeId === "minecraft:player";
                    if ((n.effWho === 1 && !isPlayer) || (n.effWho === 2 && isPlayer)) continue;
                    if (n.effWhen === 1 && !nearUnallowed(v, hit, Math.max(1, num(n.effRange, 48)), players)) continue;
                    if (!v.getComponent("minecraft:health")) continue;
                    done.add(v.id);
                    for (const e of n.eff) {
                        try { v.addEffect(e.id, e.id === "night_vision" ? 260 : 30, { amplifier: e.amp, showParticles: false }); } catch (er) {}
                    }
                } catch (e) {}
            }
        }
    }
}

// ───────────── menus ─────────────
function describe(n) {
    const on = (a) => (n.prot[a] ? "§cprotected" : "§aallowed");
    return `Area: §f${boxText(n.box)}§r\nAllowed: §e${n.allowed || "(none / same as region)"}§r\nBreak: ${on("break")}§r | Place: ${on("place")}§r | Use blocks: ${on("use")}§r\nInteract: ${on("interact")}§r | Attack: ${on("attack")}§r\nOnly placed blocks breakable: ${n.placedOnly ? "§cON" : "§aOFF"}§r\nEffects: §d${n.effects || "none"}§r${n.effects && !/^off$/i.test(n.effects) ? ` (${["players and mobs", "players", "mobs"][n.effWho]}, ${n.effWhen ? `when a not-allowed player is within ${n.effRange}` : "always"})` : ""}`;
}

export async function openRegionsMenu(player) {
    if (!regions_deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    regions_reload();
    const form = new ActionFormData()
        .title("Regions")
        .body(regions.length ? "Select a region or add a new one:" : "No regions yet.")
        .button("§a+ Add new region")
        .button("§6Border settings")
        .button(`§6Zones (${zoneRawAll().length})`)
        .button("§6Structures");
    for (const r of regions) {
        form.button(`${r.enabled ? "" : "§7"}${r.name || r.id}\n§8${r.dim} | ${r.subs.length} sub | ${boxText(r.box)}`);
    }
    form.button("§c<- Back");

    const res = await regions_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editRegion(player, null);
    if (res.selection === 1) return editBorderGlobal(player);
    if (res.selection === 2) return openZonesMenu(player);
    if (res.selection === 3) return regions_deps.openStructuresMenu(player);
    if (res.selection === regions.length + 4) return regions_deps.openMainMenu(player);
    const r = regions[res.selection - 4];
    if (r) openRegionActions(player, r.id);
}

async function openRegionActions(player, id) {
    const r = getRegion(id);
    if (!r) return openRegionsMenu(player);
    const res = await regions_deps.showForm(
        new ActionFormData()
            .title(`Region: ${r.name || r.id}`)
            .body(`§7ID: ${r.id} | ${r.enabled ? "§aON" : "§cOFF"}§r | ${DIM_NAMES[DIM_CHOICES.indexOf(r.dim)]}\n${describe(r)}\nBorder: ${borderText(r)}§r\nSubregions: §e${r.subs.length}`)
            .button("Edit area, name and permission")
            .button("Edit protection (toggles and messages)")
            .button(`Subregions (${r.subs.length})`)
            .button(r.enabled ? "§cTurn OFF" : "§aTurn ON")
            .button("§cDelete")
            .button("Border (keep in / out / trap)")
            .button("Teleport me to the centre")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    switch (res.selection) {
        case 5: return editBorder(player, id);
        case 6: teleportToCentre(player, r); return;
        case 0: return editRegion(player, r);
        case 1: return editProtection(player, r.id, null);
        case 2: return openSubsMenu(player, r.id);
        case 3: r.enabled = r.enabled ? 0 : 1; saveRegion(r); return openRegionActions(player, id);
        case 4:
            if (!(await regions_deps.confirmDelete(player, `region "${r.id}" and its subregions`))) return openRegionActions(player, id);
            deleteRegion(id);
            player.sendMessage(`§cRegion '${id}' deleted.`);
            return openRegionsMenu(player);
    }
    openRegionsMenu(player);
}

async function editRegion(player, ex) {
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title(ex ? "Edit Region" : "New Region")
            .textField("Region ID (letters, numbers, _ -)", "spawn", ex ? ex.id : "")
            .textField("Name shown in the list. Empty = the ID", "§bSpawn", ex ? ex.name : "")
            .dropdown("Dimension", DIM_NAMES, ex ? Math.max(0, DIM_CHOICES.indexOf(ex.dim)) : 0)
            .toggle("Enabled", ex ? !!ex.enabled : true)
            .textField("Coordinates: x1 y1 z1, x2 y2 z2 (both corners are inside the region)", "-50 0 -50, 50 255 50", ex ? ex.area : "")
            .textField("Allowed to break/place/use here: names or tags, comma-separated. Empty = nobody (owners can always)", "builder,Steve", ex ? ex.allowed : ""),
        player
    );
    if (res.canceled) return ex ? openRegionActions(player, ex.id) : openRegionsMenu(player);

    const [id, name, dim, enabled, area, allowed] = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); return editRegion(player, ex); };
    const cleanId = id.trim();
    if (!regions_VALID_ID.test(cleanId)) return fail("Invalid ID! Use letters, numbers, _ or - only.");
    if ((!ex || ex.id !== cleanId) && getRegion(cleanId)) return fail("A region with that ID already exists!");
    const b = parseBox(area);
    if (!b.box) return fail(`Coordinates: ${b.err}`);

    const next = ex ? { ...ex } : { prot: { ...REGION_PROT }, msg: normMsg(null), subs: [], border: normBorder(null) };
    Object.assign(next, { id: cleanId, name: name.trim(), dim: DIM_CHOICES[dim], enabled: enabled ? 1 : 0, area: area.trim(), allowed: allowed.trim() });
    // subregions that no longer fit are dropped
    if (ex) {
        const kept = ex.subs.filter((s) => boxInside(s.box, b.box));
        if (kept.length !== ex.subs.length) player.sendMessage(`§e${ex.subs.length - kept.length} subregion(s) were outside the new area and were removed.`);
        next.subs = kept;
    }
    if (ex && ex.id !== cleanId) world.setDynamicProperty(regions_KEY + ex.id, undefined);
    world.setDynamicProperty(regions_KEY + cleanId, JSON.stringify(toRaw(next)));
    regions_reload();
    player.sendMessage(`§aRegion '${cleanId}' saved!`);
    openRegionActions(player, cleanId);
}

// sid = null edits the region itself, otherwise that subregion
async function editProtection(player, id, sid) {
    const r = getRegion(id);
    if (!r) return openRegionsMenu(player);
    const n = sid ? r.subs.find((s) => s.id === sid) : r;
    if (!n) return openSubsMenu(player, id);
    const back = () => (sid ? openSubActions(player, id, sid) : openRegionActions(player, id));

    const msgField = (a, label) => [label + ". Empty = default, 'off' = no message", DEFAULT_MSG[a], n.msg[a]];
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title(sid ? `Sub: ${n.name || n.id}` : `Protection: ${r.name || r.id}`)
            .toggle("Players can break ONLY blocks placed by players (turn placing protection off so they can build)", !!n.placedOnly)
            .toggle("Protect: breaking blocks", !!n.prot.break)
            .toggle("Protect: placing blocks", !!n.prot.place)
            .toggle("Protect: using blocks (doors, chests, buttons, furnaces, chiseled bookshelves...)", !!n.prot.use)
            .toggle("Protect: interaction (tilling, bone meal, buckets, spawn eggs, villagers, item frames, chiseled bookshelves...)", !!n.prot.interact)
            .toggle("Protect: attacks (damage is healed back; a hit bigger than the health still kills, use the Effects box below, e.g. resistance 5)", !!n.prot.attack)
            .textField(...msgField("break", "Message when breaking is denied"))
            .textField(...msgField("place", "Message when placing is denied"))
            .textField(...msgField("use", "Message when using a block is denied"))
            .textField(...msgField("interact", "Message when interacting is denied"))
            .textField(...msgField("attack", "Message when attacking is denied"))
            .textField(`Effects for entities inside: name level, comma-separated (resistance 5 = no damage). ${sid ? "Empty = same as the region, 'off' = none" : "Empty = none"}`, "resistance 5, regeneration 1", n.effects)
            .dropdown("Effects apply to", ["Players and mobs", "Players only", "Mobs only"], n.effWho)
            .dropdown("Effects are active", ["Always", "Only while a player who isn't allowed is nearby"], n.effWhen)
            .textField("\"Nearby\" range in blocks (for the option above)", "48", n.effRange),
        player
    );
    if (res.canceled) return back();
    const [placedOnly, ...v] = res.formValues;
    const eff = parseEffects(v[10]);
    if (eff.errors.length) { player.sendMessage(`§cUnknown effect or bad level: ${eff.errors.join(", ")}. Use "name level", e.g. resistance 5.`); return editProtection(player, id, sid); }
    if (!(parseFloat(v[13]) > 0)) { player.sendMessage("§cRange must be a number above 0."); return editProtection(player, id, sid); }
    ACTIONS.forEach((a, i) => { n.prot[a] = v[i] ? 1 : 0; n.msg[a] = String(v[5 + i]).trim(); });
    n.effects = String(v[10]).trim(); n.effWho = v[11]; n.effWhen = v[12]; n.effRange = String(v[13]).trim();
    n.placedOnly = placedOnly ? 1 : 0;
    saveRegion(r);
    player.sendMessage("§aProtection saved.");
    back();
}

// ───────────── subregions ─────────────
async function openSubsMenu(player, id) {
    const r = getRegion(id);
    if (!r) return openRegionsMenu(player);
    const form = new ActionFormData()
        .title(`Subregions: ${r.name || r.id}`)
        .body(r.subs.length ? "Select a subregion or add a new one:" : "No subregions yet. A subregion inside a region has its own rules.")
        .button("§a+ Add subregion");
    for (const s of r.subs) form.button(`${s.enabled ? "" : "§7"}${s.name || s.id}\n§8${boxText(s.box)}`);
    form.button("§c<- Back");

    const res = await regions_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editSub(player, id, null);
    if (res.selection === r.subs.length + 1) return openRegionActions(player, id);
    const s = r.subs[res.selection - 1];
    if (s) openSubActions(player, id, s.id);
}

async function openSubActions(player, id, sid) {
    const r = getRegion(id);
    const s = r && r.subs.find((x) => x.id === sid);
    if (!s) return openSubsMenu(player, id);
    const res = await regions_deps.showForm(
        new ActionFormData()
            .title(`Sub: ${s.name || s.id}`)
            .body(`§7ID: ${s.id} | in region ${r.id} | ${s.enabled ? "§aON" : "§cOFF"}§r\n${describe(s)}`)
            .button("Edit area, name and permission")
            .button("Edit protection (toggles and messages)")
            .button(s.enabled ? "§cTurn OFF" : "§aTurn ON")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    switch (res.selection) {
        case 0: return editSub(player, id, s);
        case 1: return editProtection(player, id, sid);
        case 2: s.enabled = s.enabled ? 0 : 1; saveRegion(r); return openSubActions(player, id, sid);
        case 3:
            if (!(await regions_deps.confirmDelete(player, `subregion "${s.id}"`))) return openSubActions(player, id, sid);
            r.subs = r.subs.filter((x) => x.id !== sid);
            saveRegion(r);
            player.sendMessage(`§cSubregion '${sid}' deleted.`);
    }
    openSubsMenu(player, id);
}

async function editSub(player, id, ex) {
    const r = getRegion(id);
    if (!r) return openRegionsMenu(player);
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title(ex ? "Edit Subregion" : "New Subregion")
            .textField("Subregion ID (letters, numbers, _ -)", "shop", ex ? ex.id : "")
            .textField("Name shown in the list. Empty = the ID", "§eShop", ex ? ex.name : "")
            .toggle("Enabled", ex ? !!ex.enabled : true)
            .textField(`Coordinates: x1 y1 z1, x2 y2 z2 (must be inside the region: ${boxText(r.box)})`, "-10 60 -10, 10 90 10", ex ? ex.area : "")
            .textField("Allowed names or tags, comma-separated. Empty = same as the region", "shopkeeper", ex ? ex.allowed : ""),
        player
    );
    if (res.canceled) return ex ? openSubActions(player, id, ex.id) : openSubsMenu(player, id);

    const [sid, name, enabled, area, allowed] = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); return editSub(player, id, ex); };
    const cleanId = sid.trim();
    if (!regions_VALID_ID.test(cleanId)) return fail("Invalid ID! Use letters, numbers, _ or - only.");
    if (r.subs.some((s) => s.id === cleanId && (!ex || ex.id !== cleanId))) return fail("A subregion with that ID already exists in this region!");
    const b = parseBox(area);
    if (!b.box) return fail(`Coordinates: ${b.err}`);
    if (!boxInside(b.box, r.box)) return fail(`The subregion must be fully inside the region (${boxText(r.box)}).`);

    const node = {
        id: cleanId, name: name.trim(), enabled: enabled ? 1 : 0, area: area.trim(), box: b.box,
        allowed: allowed.trim(), tokens: list(allowed),
        placedOnly: ex ? ex.placedOnly : 0, prot: ex ? ex.prot : { ...SUB_PROT }, msg: ex ? ex.msg : normMsg(null)
    };
    if (ex) r.subs = r.subs.map((s) => (s.id === ex.id ? node : s));
    else r.subs.push(node);
    saveRegion(r);
    player.sendMessage(`§aSubregion '${cleanId}' saved!`);
    if (!ex) return editProtection(player, id, cleanId); // new ones: set the rules right away
    openSubActions(player, id, cleanId);
}

// ═════════════════ PART: placed blocks ═════════════════
// Player-placed blocks, one property per 16x16x16 section so it never exceeds the property size limit.
const placedCache = new Map(); // key -> Set of local block indexes

function placedSection(dimId, sx, sy, sz) {
    const key = `placed:${dimKeyOf(dimId)}:${sx},${sy},${sz}`;
    let set = placedCache.get(key);
    if (!set) {
        const raw = world.getDynamicProperty(key);
        set = new Set(typeof raw === "string" && raw ? raw.split(";") : []);
        placedCache.set(key, set);
    }
    return { key, set };
}
const localIndex = (l) => (((l.x & 15) << 8) | ((l.y & 15) << 4) | (l.z & 15)).toString(36);
const storeSection = (s) => world.setDynamicProperty(s.key, s.set.size ? [...s.set].join(";") : undefined);

function markPlaced(dimId, l, placed) {
    const s = placedSection(dimId, l.x >> 4, l.y >> 4, l.z >> 4);
    const i = localIndex(l);
    if (s.set.has(i) === placed) return;
    if (placed) s.set.add(i); else s.set.delete(i);
    storeSection(s);
}
const hasPlaced = (dimId, l) => placedSection(dimId, l.x >> 4, l.y >> 4, l.z >> 4).set.has(localIndex(l));

// used by structures: a restored area is no longer "placed by players"
export function forgetPlaced(dimKey, min, size) {
    const max = { x: min.x + size.x - 1, y: min.y + size.y - 1, z: min.z + size.z - 1 };
    for (let sx = min.x >> 4; sx <= max.x >> 4; sx++)
        for (let sy = min.y >> 4; sy <= max.y >> 4; sy++)
            for (let sz = min.z >> 4; sz <= max.z >> 4; sz++) {
                const s = placedSection(dimKey, sx, sy, sz);
                if (!s.set.size) continue;
                for (const i of [...s.set]) {
                    const n = parseInt(i, 36);
                    const l = { x: sx * 16 + (n >> 8), y: sy * 16 + ((n >> 4) & 15), z: sz * 16 + (n & 15) };
                    if (l.x >= min.x && l.x <= max.x && l.y >= min.y && l.y <= max.y && l.z >= min.z && l.z <= max.z) s.set.delete(i);
                }
                storeSection(s);
            }
}

const TALL = /_door$|^minecraft:(sunflower|lilac|rose_bush|peony|tall_grass|large_fern|tall_seagrass|pitcher_plant)$/;
const FALLS = /^minecraft:((red_|suspicious_)?sand|(suspicious_)?gravel|.*_concrete_powder|.*anvil|dragon_egg)$/;

// doors, tall plants and beds are two blocks but only one of them is recorded
function isPlaced(block) {
    const l = block.location, dimId = block.dimension.id, type = block.typeId;
    if (hasPlaced(dimId, l)) return true;
    let offsets = [];
    if (TALL.test(type)) offsets = [[0, 1, 0], [0, -1, 0]];
    else if (type === "minecraft:bed") offsets = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
    return offsets.some(([x, y, z]) => {
        const p = { x: l.x + x, y: l.y + y, z: l.z + z };
        try { return block.dimension.getBlock(p)?.typeId === type && hasPlaced(dimId, p); } catch (e) { return false; }
    });
}

// recorded inside every region, so switching the toggle on later also covers earlier blocks
function trackPlaced(block) {
    const dim = block.dimension, loc = block.location, type = block.typeId;
    const key = dimKeyOf(dim.id);
    if (!regions.some((r) => (r.dim === "any" || r.dim === key) && inBox(r.box, loc.x, loc.y, loc.z))) return;
    markPlaced(dim.id, loc, true);
    if (!FALLS.test(type)) return;
    system.runTimeout(() => { // follow sand, gravel etc. to where it lands
        try {
            if (dim.getBlock(loc)?.typeId === type) return;
            markPlaced(dim.id, loc, false);
            for (let y = loc.y - 1; y >= -64; y--) {
                const p = { x: loc.x, y, z: loc.z };
                if (dim.getBlock(p)?.typeId === type) return markPlaced(dim.id, p, true);
            }
        } catch (e) {}
    }, 40);
}

function onBroken(ev) {
    const dimId = ev.block.dimension.id, l = ev.block.location;
    markPlaced(dimId, l, false);
    if (TALL.test(ev.brokenBlockPermutation.type.id)) {
        markPlaced(dimId, { x: l.x, y: l.y + 1, z: l.z }, false);
        markPlaced(dimId, { x: l.x, y: l.y - 1, z: l.z }, false);
    }
}

// ═════════════════ PART: borders ═════════════════
const BORDER_MODES = ["Off", "Keep players INSIDE", "Keep players OUTSIDE", "Trap (players inside can't leave, outsiders ignored)"];
const BORDER_MSG_TYPES = ["actionbar", "title", "chat", "none"];
const BORDER_SOUNDS = ["", "mob.endermen.portal", "mob.villager.no", "random.anvil_land", "note.bass", "mob.shulker.teleport"];
const BORDER_SOUND_NAMES = ["None", "Enderman teleport", "Villager no", "Anvil land", "Bass note", "Shulker teleport"];
const BORDER_INTERVALS = [1, 2, 4, 5, 10, 20];
const BORDER_CFG_KEY = "bordercfg";
const BORDER_CFG = { enabled: 1, interval: 1, cooldown: 20, ownersBypass: 0, debug: 0 };

let borderCfg = { ...BORDER_CFG };
const lastSafe = new Map();   // playerId -> { x, y, z, dim }
const borderMsgAt = new Map(); // playerId -> tick
const trapped = new Set();     // "playerId|regionId"
const lastPos = new Map();     // playerId -> { x, y, z, dim } at the previous border check

function normBorder(b) {
    return {
        mode: 0, radius: "", yLimit: 1, point: "", safeFall: 1, damage: 0, msgType: "actionbar",
        msg: "§cYou can't go past the border!", sound: "", command: "", bypassTag: "border_bypass", onlyTag: "", ...(b || {})
    };
}

// the region box, or a cylinder around its centre when a radius is set
function inBorder(r, p) {
    const b = r.box;
    if (r.border.yLimit && (p.y < b.y1 || p.y >= b.y2 + 1)) return false;
    const radius = num(r.border.radius, 0);
    if (radius > 0) return Math.hypot(p.x - (b.x1 + b.x2 + 1) / 2, p.z - (b.z1 + b.z2 + 1) / 2) <= radius;
    return p.x >= b.x1 && p.x < b.x2 + 1 && p.z >= b.z1 && p.z < b.z2 + 1;
}

// nearest point just inside, so trap mode feels like a wall
function clampInside(r, l, e = 0.05) {
    const b = r.box;
    let { x, y, z } = l;
    const radius = num(r.border.radius, 0);
    if (radius > 0) {
        const cx = (b.x1 + b.x2 + 1) / 2, cz = (b.z1 + b.z2 + 1) / 2;
        const d = Math.hypot(x - cx, z - cz);
        if (d > radius - e) { x = cx + ((x - cx) / d) * (radius - e); z = cz + ((z - cz) / d) * (radius - e); }
    } else {
        x = Math.min(Math.max(x, b.x1 + e), b.x2 + 1 - e);
        z = Math.min(Math.max(z, b.z1 + e), b.z2 + 1 - e);
    }
    if (r.border.yLimit) y = Math.min(Math.max(y, b.y1 + e), b.y2 + 1 - e);
    return { x, y, z };
}

function parsePoint(text) {
    const n = String(text || "").trim().split(/[\s,]+/).map(Number);
    return n.length === 3 && n.every(Number.isFinite) && String(text).trim() ? { x: n[0], y: n[1], z: n[2] } : null;
}

function centreOf(r, y) {
    const b = r.box;
    return { x: Math.floor((b.x1 + b.x2 + 1) / 2) + 0.5, y: r.border.yLimit ? Math.min(Math.max(y, b.y1 + 1), b.y2) : y, z: Math.floor((b.z1 + b.z2 + 1) / 2) + 0.5 };
}

function teleportToCentre(player, r) {
    try {
        player.teleport(centreOf(r, player.location.y), { dimension: r.dim === "any" ? player.dimension : world.getDimension(r.dim) });
    } catch (e) { player.sendMessage("§cCouldn't teleport there."); }
}

function punish(player, r, loc, dimKey) {
    const b = r.border;
    const dim = r.dim === "any" ? dimKey : r.dim;
    let dest;
    const point = parsePoint(b.point);
    if (point) dest = { ...point, dim };
    else if (b.mode === 3) dest = { ...clampInside(r, loc, 0.8), dim: dimKey };
    else dest = lastSafe.get(player.id);
    if (!dest) { // joined on the wrong side: centre for keep-in, world spawn for keep-out
        if (b.mode === 1) dest = { ...centreOf(r, loc.y), dim };
        else { const s = world.getDefaultSpawnLocation(); dest = { x: s.x + 0.5, y: s.y < 320 ? s.y : 100, z: s.z + 0.5, dim: "overworld" }; }
    }
    try {
        player.teleport({ x: dest.x, y: dest.y, z: dest.z }, { dimension: world.getDimension(dest.dim), rotation: player.getRotation(), keepVelocity: false });
    } catch (e) { return; }
    if (b.safeFall) { try { player.addEffect("slow_falling", 60, { amplifier: 0, showParticles: false }); } catch (e) {} }
    if (b.damage > 0) { try { player.applyDamage(b.damage, { cause: "void" }); } catch (e) {} }

    const vars = { player: player.name, border: r.name || r.id, x: Math.floor(loc.x), y: Math.floor(loc.y), z: Math.floor(loc.z) };
    const now = system.currentTick;
    if (now - (borderMsgAt.get(player.id) ?? -1e9) >= borderCfg.cooldown) {
        borderMsgAt.set(player.id, now);
        const text = fillText(b.msg, vars);
        try {
            if (b.msgType === "actionbar") setBar(player, "border", text, 5);
            else if (b.msgType === "title") player.onScreenDisplay.setTitle(" ", { subtitle: text, fadeInDuration: 0, stayDuration: 30, fadeOutDuration: 10 });
            else if (b.msgType === "chat") player.sendMessage(text);
            if (b.sound) player.playSound(b.sound);
        } catch (e) {}
    }
    if (b.command) { try { player.runCommand(fillText(b.command, vars)); } catch (e) {} }
    if (borderCfg.debug) console.warn(`[Border] ${player.name} breached "${r.name || r.id}" at ${vars.x} ${vars.y} ${vars.z}`);
}

function enforceBorders() {
    if (!borderCfg.enabled || system.currentTick % borderCfg.interval !== 0) return;
    const active = regions.filter((r) => r.enabled && r.border.mode);
    if (!active.length) return;
    for (const player of world.getAllPlayers()) {
        try {
            if (borderCfg.ownersBypass && regions_deps.isOwner(player)) continue;
            const dimKey = dimKeyOf(player.dimension);
            const loc = player.location;
            // a teleport (big jump or another dimension) releases the trap instead of counting as an escape
            const prev = lastPos.get(player.id);
            lastPos.set(player.id, { x: loc.x, y: loc.y, z: loc.z, dim: dimKey });
            if (prev) {
                const jump = Math.hypot(loc.x - prev.x, loc.y - prev.y, loc.z - prev.z);
                if (prev.dim !== dimKey || jump > 6 + borderCfg.interval * 2) {
                    for (const k of [...trapped]) if (k.startsWith(`${player.id}|`)) trapped.delete(k);
                }
            }
            let broken = null;
            for (const r of active) {
                const b = r.border;
                if (r.dim !== "any" && r.dim !== dimKey) continue;
                if (b.bypassTag && player.hasTag(b.bypassTag)) continue;
                if (b.onlyTag && !player.hasTag(b.onlyTag)) continue;
                const inside = inBorder(r, loc);
                if (b.mode === 3) {
                    const k = `${player.id}|${r.id}`;
                    if (inside) { trapped.add(k); softWall(player, r, loc); }
                    else if (trapped.has(k)) { broken = r; break; }
                } else if (inside === (b.mode === 2)) { broken = r; break; }
            }
            if (broken) punish(player, broken, loc, dimKey);
            else lastSafe.set(player.id, { x: loc.x, y: loc.y, z: loc.z, dim: dimKey });
        } catch (e) {}
    }
}
// trap mode: push a player who is running into the wall back inward, so they rarely cross it at all
function softWall(player, r, loc) {
    const b = r.box, zone = 1.5;
    const radius = num(r.border.radius, 0);
    let nx = 0, nz = 0, edge;
    if (radius > 0) {
        const cx = (b.x1 + b.x2 + 1) / 2, cz = (b.z1 + b.z2 + 1) / 2;
        const d = Math.hypot(loc.x - cx, loc.z - cz) || 0.001;
        edge = radius - d;
        nx = (cx - loc.x) / d; nz = (cz - loc.z) / d;
    } else {
        const dx1 = loc.x - b.x1, dx2 = b.x2 + 1 - loc.x, dz1 = loc.z - b.z1, dz2 = b.z2 + 1 - loc.z;
        edge = Math.min(dx1, dx2, dz1, dz2);
        if (edge === dx1) nx = 1; else if (edge === dx2) nx = -1; else if (edge === dz1) nz = 1; else nz = -1;
    }
    if (edge > zone) return;
    let v = { x: 0, z: 0 };
    try { v = player.getVelocity(); } catch (e) {}
    if (v.x * nx + v.z * nz > -0.02) return; // not moving toward the wall
    try { player.applyKnockback(nx, nz, 0.6 + (zone - edge) * 0.5, 0); } catch (e) {}
}

// the border from the old Borders pack (its saved data can't be read from another pack)
function seedMainBorder() {
    if (world.getDynamicProperty("border_seeded")) return;
    if (!world.getDynamicProperty(regions_KEY + "main_border")) {
        const off = { break: 0, place: 0, use: 0, interact: 0, attack: 0 };
        world.setDynamicProperty(regions_KEY + "main_border", JSON.stringify({
            id: "main_border", name: "Main Border", enabled: 1, dim: "overworld", area: "-37 -64 -184, 446 500 -680",
            allowed: "", prot: off, subs: [], border: normBorder({ mode: 1 })
        }));
    }
    world.setDynamicProperty("border_seeded", true);
    regions_reload();
}

function initBorders() {
    system.run(() => {
        try { borderCfg = { ...BORDER_CFG, ...JSON.parse(world.getDynamicProperty(BORDER_CFG_KEY) || "{}") }; } catch (e) {}
        seedMainBorder();
    });
    system.runInterval(enforceBorders, 1);
    world.afterEvents.playerLeave.subscribe(({ playerId }) => {
        lastPos.delete(playerId);
        lastSafe.delete(playerId);
        borderMsgAt.delete(playerId);
        for (const k of [...trapped]) if (k.startsWith(`${playerId}|`)) trapped.delete(k);
    });
}

function borderText(r) {
    const b = r.border;
    if (!b.mode) return "§7off";
    return `§e${BORDER_MODES[b.mode]}§r, ${num(b.radius, 0) > 0 ? `circle radius ${b.radius}` : "box"}${b.yLimit ? "" : ", any height"}`;
}

async function editBorder(player, id) {
    const r = getRegion(id);
    if (!r) return openRegionsMenu(player);
    const b = r.border;
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title(`Border: ${r.name || r.id}`)
            .dropdown("Mode", BORDER_MODES, b.mode)
            .textField("Circle radius around the region centre. Empty = use the region box", "100", String(b.radius || ""))
            .toggle("Limit height (use the region's Y)", !!b.yLimit)
            .textField("Teleport point x y z. Empty = last safe position", "0 64 0", b.point)
            .toggle("Slow falling for 3s after teleport", !!b.safeFall)
            .slider("Damage per breach (HP)", 0, 20, 1, b.damage)
            .dropdown("Message type", ["Action bar", "Title", "Chat", "None"], Math.max(0, BORDER_MSG_TYPES.indexOf(b.msgType)))
            .textField("Message ({player} {border} {x} {y} {z})", "You can't go past the border!", b.msg)
            .dropdown("Sound", BORDER_SOUND_NAMES, Math.max(0, BORDER_SOUNDS.indexOf(b.sound)))
            .textField("Command run as the player (no slash)", "effect @s blindness 2 1", b.command)
            .textField("Bypass tag (players with it ignore this border)", "border_bypass", b.bypassTag)
            .textField("Only players with this tag (empty = everyone)", "prisoner", b.onlyTag),
        player
    );
    if (res.canceled) return openRegionActions(player, id);
    const [mode, radius, yLimit, point, safeFall, damage, msgType, msg, sound, command, bypassTag, onlyTag] = res.formValues;
    if (radius.trim() && !(Number(radius) > 0)) { player.sendMessage("§cRadius must be above 0 (or empty)."); return editBorder(player, id); }
    if (point.trim() && !parsePoint(point)) { player.sendMessage("§cTeleport point must be x y z (or empty)."); return editBorder(player, id); }
    r.border = {
        mode, radius: radius.trim(), yLimit: yLimit ? 1 : 0, point: point.trim(), safeFall: safeFall ? 1 : 0, damage,
        msgType: BORDER_MSG_TYPES[msgType], msg, sound: BORDER_SOUNDS[sound], command: command.trim().replace(/^\//, ""),
        bypassTag: bypassTag.trim(), onlyTag: onlyTag.trim()
    };
    for (const k of [...trapped]) if (k.endsWith(`|${id}`)) trapped.delete(k);
    saveRegion(r);
    player.sendMessage("§aBorder saved.");
    openRegionActions(player, id);
}

async function editBorderGlobal(player) {
    const c = borderCfg;
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title("Border settings")
            .toggle("Borders enabled (master switch)", !!c.enabled)
            .dropdown("Check every", ["1 tick", "2 ticks", "4 ticks", "5 ticks", "10 ticks", "20 ticks"], Math.max(0, BORDER_INTERVALS.indexOf(c.interval)))
            .slider("Message cooldown (ticks, 20 = 1s)", 0, 200, 5, c.cooldown)
            .toggle("Owners ignore all borders", !!c.ownersBypass)
            .toggle("Log breaches to console", !!c.debug),
        player
    );
    if (!res.canceled) {
        const [enabled, iv, cooldown, ownersBypass, debug] = res.formValues;
        borderCfg = { enabled: enabled ? 1 : 0, interval: BORDER_INTERVALS[iv], cooldown, ownersBypass: ownersBypass ? 1 : 0, debug: debug ? 1 : 0 };
        world.setDynamicProperty(BORDER_CFG_KEY, JSON.stringify(borderCfg));
    }
    openRegionsMenu(player);
}

// ═════════════════ PART: zones ═════════════════
// Zones: areas where something happens when a player enters, stays in or leaves,
// or where something appears (particles, structures, effects, texts).
const ZONE_KEY = "zone_";
const ZONE_DEFAULT = {
    id: "", name: "", enabled: 1, dim: "overworld", area: "", who: "", exclude: "", ownersToo: 1,
    onEnter: "", onInside: "", insideEvery: "5", onLeave: "", runAs: 0,
    enterText: "", leaveText: "", textType: 2, insideBar: "", sound: "",
    effects: "", particles: "", structure: "", structAt: "", structEmpty: "", cooldown: "0"
};
const ZONE_TEXT = ["Chat", "Title", "Action bar"];

let zonesList = [];
const zonePlayers = new Map(); // playerId -> Set(zoneId)
const zoneLast = new Map();    // "playerId|zoneId|kind" -> tick
const zoneOcc = new Map();     // zoneId -> players inside last time

function zoneRaw(id) {
    const raw = world.getDynamicProperty(ZONE_KEY + id);
    if (!raw) return null;
    try { return { ...ZONE_DEFAULT, ...JSON.parse(raw) }; } catch (e) { return null; }
}
function zoneRawAll() {
    return world.getDynamicPropertyIds().filter((k) => k.startsWith(ZONE_KEY))
        .map((k) => zoneRaw(k.slice(ZONE_KEY.length))).filter(Boolean)
        .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}
function zoneSave(z) {
    const o = {};
    for (const k of Object.keys(ZONE_DEFAULT)) o[k] = z[k];
    world.setDynamicProperty(ZONE_KEY + o.id, JSON.stringify(o));
    zonesReload();
}
function zoneCompile(r) {
    const b = parseBox(r.area);
    if (!b.box) return null;
    const z = { ...r, box: b.box };
    z.eff = parseEffects(r.effects).list;
    z.parts = String(r.particles || "").split(";").map((s) => s.trim()).filter(Boolean).map((s) => {
        const [n, rate] = s.split(",").map((x) => x.trim());
        return { name: n.includes(":") ? n : `minecraft:${n}`, rate: Math.max(1, Math.min(200, num(rate, 10))) };
    });
    return z;
}
function zonesReload() {
    zonesList = zoneRawAll().map(zoneCompile).filter(Boolean);
}

function zoneAffected(p, z) {
    if (!z.ownersToo && regions_deps.isOwner(p)) return false;
    if (list(z.exclude).some((t) => regions_deps.matchesToken(p, t))) return false;
    const who = list(z.who);
    return who.length === 0 || who.some((t) => regions_deps.matchesToken(p, t));
}
const zoneVars = (p, z) => {
    const l = p.location;
    return { player: p.name, zone: z.name || z.id, id: z.id, x: Math.floor(l.x), y: Math.floor(l.y), z: Math.floor(l.z) };
};
function zoneCmds(p, z, text) {
    const v = zoneVars(p, z);
    for (const raw of String(text || "").split(";")) { // split BEFORE placeholders
        const line = fillText(raw.trim(), v).replace(/^\//, "").trim();
        if (!line) continue;
        if (!regions_deps.runSlashLine(p, line, z.runAs !== 1)) regions_deps.notifyOwnersOnce(`§c[Zone ${z.id}] command failed: /${line}`);
    }
}
function zoneShow(p, z, text) {
    if (!text) return;
    const t = fillText(text, zoneVars(p, z));
    try {
        if (z.textType === 1) {
            const [title, ...sub] = t.split("\n");
            p.onScreenDisplay.setTitle(title, { subtitle: sub.join(" ") || undefined, fadeInDuration: 5, stayDuration: 40, fadeOutDuration: 10 });
        } else if (z.textType === 2) setBar(p, `zone_${z.id}`, t, 3, 40);
        else p.sendMessage(t);
    } catch (e) {}
}
function zoneEnter(p, z, now) {
    const cd = Math.round(Math.max(0, num(z.cooldown, 0)) * 20);
    const key = `${p.id}|${z.id}|enter`;
    const last = zoneLast.get(key);
    if (cd > 0 && last !== undefined && now - last < cd) return;
    zoneLast.set(key, now);
    zoneShow(p, z, z.enterText);
    if (z.sound) { try { p.playSound(z.sound); } catch (e) {} }
    zoneCmds(p, z, z.onEnter);
}
function zoneInside(p, z, now) {
    for (const e of z.eff) {
        try { p.addEffect(e.id, e.id === "night_vision" ? 260 : 30, { amplifier: e.amp, showParticles: false }); } catch (er) {}
    }
    if (z.insideBar) { try { setBar(p, `zonein_${z.id}`, fillText(z.insideBar, zoneVars(p, z)), 3, 12); } catch (e) {} }
    if (z.onInside) {
        const every = Math.max(1, num(z.insideEvery, 5)) * 20;
        const key = `${p.id}|${z.id}|in`;
        if (now - (zoneLast.get(key) ?? -1e9) >= every) { zoneLast.set(key, now); zoneCmds(p, z, z.onInside); }
    }
}
function zoneLeave(p, z) {
    zoneShow(p, z, z.leaveText);
    zoneCmds(p, z, z.onLeave);
}
function zoneStructure(z, name) {
    if (!name) return;
    try {
        const dim = getDim(z.dim === "any" ? "overworld" : z.dim);
        const n = String(z.structAt || "").trim().split(/[\s,]+/).map(Number);
        const at = n.length === 3 && n.every(Number.isFinite) ? { x: n[0], y: n[1], z: n[2] } : { x: z.box.x1, y: z.box.y1, z: z.box.z1 };
        world.structureManager.place(name, dim, at);
    } catch (e) { regions_deps.notifyOwnersOnce(`§c[Zone ${z.id}] structure "${name}" could not be placed.`); }
}
function zoneParticles(z) {
    if (!z.parts.length) return;
    const dim = getDim(z.dim === "any" ? "overworld" : z.dim);
    if (!dim) return;
    const b = z.box;
    for (const p of z.parts) {
        const raw = (p.rate * 5) / 20;
        let n = Math.floor(raw);
        if (Math.random() < raw - n) n++;
        for (let i = 0; i < n; i++) {
            try {
                dim.spawnParticle(p.name, {
                    x: b.x1 + Math.random() * (b.x2 - b.x1 + 1),
                    y: b.y1 + Math.random() * (b.y2 - b.y1 + 1),
                    z: b.z1 + Math.random() * (b.z2 - b.z1 + 1)
                });
            } catch (e) { break; }
        }
    }
}

function tickZones() {
    if (!zonesList.length) { zonePlayers.clear(); zoneOcc.clear(); return; }
    const now = system.currentTick;
    const occ = new Map();
    for (const p of world.getAllPlayers()) {
        try {
            const dk = dimKeyOf(p.dimension);
            const l = p.location;
            const x = Math.floor(l.x), y = Math.floor(l.y), zz = Math.floor(l.z);
            let set = zonePlayers.get(p.id);
            if (!set) { set = new Set(); zonePlayers.set(p.id, set); }
            for (const z of zonesList) {
                const inside = z.enabled && (z.dim === "any" || z.dim === dk) && inBox(z.box, x, y, zz) && zoneAffected(p, z);
                const was = set.has(z.id);
                if (inside) {
                    occ.set(z.id, (occ.get(z.id) || 0) + 1);
                    if (!was) { set.add(z.id); zoneEnter(p, z, now); }
                    zoneInside(p, z, now);
                } else if (was) { set.delete(z.id); zoneLeave(p, z); }
            }
        } catch (e) {}
    }
    for (const z of zonesList) {
        const n = occ.get(z.id) || 0, prev = zoneOcc.get(z.id) || 0;
        zoneOcc.set(z.id, n);
        if (prev === 0 && n > 0) zoneStructure(z, z.structure);
        if (prev > 0 && n === 0) zoneStructure(z, z.structEmpty);
        if (n > 0) zoneParticles(z);
    }
}

// ───────────── zone menus ─────────────
export async function openZonesMenu(player) {
    if (!regions_deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const all = zoneRawAll();
    const form = new ActionFormData()
        .title("Zones")
        .body(all.length ? "Select a zone or add a new one:" : "No zones yet. A zone runs commands, shows texts, gives effects, spawns particles or places a structure when players enter, stay in or leave an area.")
        .button("§a+ Add zone");
    for (const z of all) form.button(`${z.enabled ? "" : "§7"}${z.name || z.id}\n§8${z.dim} | ${z.area}`);
    form.button("§c<- Back");
    const res = await regions_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editZoneArea(player, null);
    if (res.selection === all.length + 1) return openRegionsMenu(player);
    const z = all[res.selection - 1];
    if (z) openZoneMenu(player, z.id);
}

async function openZoneMenu(player, id) {
    const z = zoneRaw(id);
    if (!z) return openZonesMenu(player);
    const valid = !!zoneCompile(z);
    const res = await regions_deps.showForm(
        new ActionFormData()
            .title(`Zone: ${z.name || z.id}`)
            .body(`§7ID: ${z.id} | ${z.enabled ? "§aON" : "§cOFF"}§r | ${z.dim}${valid ? "" : " | §cinvalid area"}\nArea: §f${z.area}§r\nWho: §e${z.who || "everyone"}§r | except: §e${z.exclude || "-"}§r\nOn enter: §f${z.onEnter || "-"}§r\nInside (every ${z.insideEvery}s): §f${z.onInside || "-"}§r\nOn leave: §f${z.onLeave || "-"}§r\nEffects: §d${z.effects || "none"}§r | Particles: §d${z.particles || "none"}§r\nStructure: §f${z.structure || "-"}§r / empty: §f${z.structEmpty || "-"}§r`)
            .button("Edit area and who")
            .button("Edit commands and texts")
            .button("Edit effects and things that appear")
            .button(z.enabled ? "§cTurn OFF" : "§aTurn ON")
            .button("Teleport me to the zone")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    switch (res.selection) {
        case 0: return editZoneArea(player, z);
        case 1: return editZoneActions(player, z);
        case 2: return editZoneAppear(player, z);
        case 3: zoneSave({ ...z, enabled: z.enabled ? 0 : 1 }); return openZoneMenu(player, id);
        case 4: {
            const c = zoneCompile(z);
            if (c) { try { player.teleport({ x: (c.box.x1 + c.box.x2) / 2 + 0.5, y: c.box.y2 + 1, z: (c.box.z1 + c.box.z2) / 2 + 0.5 }, { dimension: getDim(z.dim === "any" ? dimKeyOf(player.dimension) : z.dim) }); } catch (e) {} }
            return;
        }
        case 5:
            if (!(await regions_deps.confirmDelete(player, `zone "${z.id}"`))) return openZoneMenu(player, id);
            world.setDynamicProperty(ZONE_KEY + id, undefined);
            zonesReload();
            player.sendMessage(`§cZone '${id}' deleted.`);
    }
    openZonesMenu(player);
}

async function editZoneArea(player, ex, isNew = !ex) {
    const z = ex || ZONE_DEFAULT;
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title(isNew ? "New Zone" : "Zone: area and who")
            .textField("Zone ID (letters, numbers, _ -)", "arena_gate", z.id)
            .textField("Name shown in the list and {zone}. Empty = the ID", "§bArena gate", z.name)
            .toggle("Enabled", !!z.enabled)
            .dropdown("Dimension", DIM_NAMES, Math.max(0, DIM_CHOICES.indexOf(z.dim)))
            .textField("Area: x1 y1 z1, x2 y2 z2", "0 60 0, 20 80 20", z.area)
            .textField("Affected players: names or tags, comma-separated. Empty = everyone", "pvp", z.who)
            .textField("Never affected: names or tags, comma-separated", "admin", z.exclude)
            .toggle("Owners trigger it too (turn off to ignore owners)", !!z.ownersToo),
        player
    );
    if (res.canceled) return isNew ? openZonesMenu(player) : openZoneMenu(player, ex.id);
    const [id, name, enabled, dim, area, who, exclude, ownersToo] = res.formValues;
    const draft = { ...z, id: id.trim(), name, enabled: enabled ? 1 : 0, dim: DIM_CHOICES[dim], area, who, exclude, ownersToo: ownersToo ? 1 : 0 };
    const fail = (m) => { player.sendMessage(`§c${m}`); return editZoneArea(player, draft, isNew); };
    const clean = id.trim();
    if (!regions_VALID_ID.test(clean)) return fail("Invalid ID! Use letters, numbers, _ or - only.");
    if ((isNew || (ex && ex.id !== clean)) && zoneRaw(clean)) return fail("A zone with that ID already exists!");
    if (!parseBox(area).box) return fail("Area needs 2 positions: x1 y1 z1, x2 y2 z2");
    if (!isNew && ex.id !== clean) world.setDynamicProperty(ZONE_KEY + ex.id, undefined);
    zoneSave({ ...z, id: clean, name: name.trim(), enabled: enabled ? 1 : 0, dim: DIM_CHOICES[dim], area: area.trim(), who: who.trim(), exclude: exclude.trim(), ownersToo: ownersToo ? 1 : 0 });
    player.sendMessage(`§aZone '${clean}' saved.`);
    if (isNew) return editZoneActions(player, zoneRaw(clean));
    openZoneMenu(player, clean);
}

async function editZoneActions(player, z) {
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title("Zone: commands and texts")
            .textField("Commands when a player ENTERS, separated by ';' ({player} {zone} {id} {x} {y} {z}; custom commands work)", "say {player} entered {zone}; effect @s speed 5 1", z.onEnter)
            .textField("Commands while INSIDE, repeated", "particle minecraft:heart_particle ~ ~2 ~", z.onInside)
            .textField("Repeat the 'inside' commands every N seconds", "5", z.insideEvery)
            .textField("Commands when a player LEAVES", "say {player} left", z.onLeave)
            .dropdown("Run commands as", ["Server (works for non-ops, @s = the player)", "The player itself"], z.runAs === 1 ? 1 : 0)
            .textField("Text on enter. Empty = off (\\n = new line, title: first line is the title)", "§aWelcome to {zone}", z.enterText)
            .textField("Text on leave. Empty = off", "§7You left {zone}", z.leaveText)
            .dropdown("Show the texts as", ZONE_TEXT, Math.min(2, z.textType))
            .textField("Action bar while inside (updates live). Empty = off", "§6{zone} §7- {player}", z.insideBar)
            .textField("Sound on enter. Empty = off", "random.levelup", z.sound),
        player
    );
    if (res.canceled) return openZoneMenu(player, z.id);
    const v = res.formValues.map((s) => (typeof s === "string" ? s.trim() : s));
    if (!(parseFloat(v[2]) > 0)) { player.sendMessage("§cRepeat time must be a number above 0."); return editZoneActions(player, z); }
    zoneSave({ ...z, onEnter: v[0], onInside: v[1], insideEvery: v[2], onLeave: v[3], runAs: v[4], enterText: v[5], leaveText: v[6], textType: v[7], insideBar: v[8], sound: v[9] });
    player.sendMessage("§aSaved.");
    openZoneMenu(player, z.id);
}

async function editZoneAppear(player, z) {
    const res = await regions_deps.showForm(
        new ModalFormData()
            .title("Zone: effects and appearing things")
            .textField("Effects while inside: name level, comma-separated", "speed 2, night_vision 1", z.effects)
            .textField("Particles inside the area: particle,per-second ; particle2,per-second", "minecraft:totem_particle,20;minecraft:villager_happy,5", z.particles)
            .textField("Structure that appears when the FIRST player enters (name of a saved structure)", "gate_open", z.structure)
            .textField("Structure position x y z. Empty = lowest corner of the zone", "0 60 0", z.structAt)
            .textField("Structure that appears when the zone becomes EMPTY again (e.g. the closed version)", "gate_closed", z.structEmpty)
            .textField("Cooldown in seconds before the enter actions run again for the same player (0 = none)", "0", z.cooldown),
        player
    );
    if (res.canceled) return openZoneMenu(player, z.id);
    const v = res.formValues.map((s) => String(s).trim());
    const eff = parseEffects(v[0]);
    if (eff.errors.length) { player.sendMessage(`§cBad effect: ${eff.errors.join(", ")}. Use "name level".`); return editZoneAppear(player, z); }
    if (v[5] && !(parseFloat(v[5]) >= 0)) { player.sendMessage("§cCooldown must be a number."); return editZoneAppear(player, z); }
    for (const n of [v[2], v[4]]) {
        if (!n) continue;
        let ok = false;
        try { ok = !!world.structureManager.get(n); } catch (e) {}
        if (!ok) player.sendMessage(`§eWarning: structure "${n}" doesn't exist yet.`);
    }
    zoneSave({ ...z, effects: v[0], particles: v[1], structure: v[2], structAt: v[3], structEmpty: v[4], cooldown: v[5] || "0" });
    player.sendMessage("§aSaved.");
    openZoneMenu(player, z.id);
}

function initZones() {
    zonesReload();
    system.run(zonesReload);
    system.runInterval(tickZones, 5);
    world.afterEvents.playerLeave.subscribe(({ playerId }) => {
        zonePlayers.delete(playerId);
        for (const k of [...zoneLast.keys()]) if (k.startsWith(`${playerId}|`)) zoneLast.delete(k);
    });
}

// ───────────── scriptevents ─────────────
// /scriptevent region:menu (owner) | region:zones (owner) | region:here | region:list (owner) | region:reload (owner)
export function handleRegionEvent(sender, event) {
    const sub = event.id.slice("region:".length);
    if (sub === "check") return checkBlock(sender);
    if (sub === "here") {
        const l = sender.location;
        const hit = areaAt(dimKeyOf(sender.dimension), Math.floor(l.x), Math.floor(l.y), Math.floor(l.z));
        if (!hit) { sender.sendMessage("§7No region here."); return; }
        const n = hit.node;
        sender.sendMessage(`§6[Region] §f${n.name || n.id}${n !== hit.parent ? ` §7(sub of ${hit.parent.name || hit.parent.id})` : ""}`);
        sender.sendMessage(describe(n).replace(/\n/g, "\n§r"));
        return;
    }
    if (!regions_deps.isOwner(sender)) { sender.sendMessage("§cYou don't have permission to do this."); return; }
    if (sub === "menu") return openRegionsMenu(sender);
    if (sub === "zones") return openZonesMenu(sender);
    if (sub === "pos1" || sub === "pos2") return setCorner(sender, sub);
    if (sub === "save") return quickSave(sender, event.message);
    if (sub === "reload") { regions_reload(); zonesReload(); sender.sendMessage(`§aReloaded ${regions.length} region(s) and ${zonesList.length} zone(s).`); return; }
    if (sub === "list") {
        regions_reload();
        if (!regions.length) { sender.sendMessage("§7No regions."); return; }
        for (const r of regions) sender.sendMessage(`§e${r.id} §7- ${r.dim} - ${boxText(r.box)} - ${r.subs.length} sub - ${r.enabled ? "ON" : "OFF"}`);
        return;
    }
    sender.sendMessage("§cUse region:menu, zones, here, check, list, reload, pos1, pos2 or save <id>.");
}

export function initRegions(d) {
    regions_deps = d;
    regions_reload();
    const w = world.beforeEvents;
    try { w.playerBreakBlock.subscribe((ev) => { try { onBreak(ev); } catch (e) { console.error("Regions break error:", e); } }); } catch (e) { console.warn("playerBreakBlock not available, region breaking protection disabled."); }
    try { w.playerInteractWithBlock.subscribe((ev) => { try { onInteractBlock(ev); } catch (e) { console.error("Regions interact error:", e); } }); } catch (e) { console.warn("playerInteractWithBlock not available, region placing/use protection disabled."); }
    try { if (w.playerInteractWithEntity) w.playerInteractWithEntity.subscribe((ev) => { try { onInteractEntity(ev); } catch (e) {} }); } catch (e) {}
    try { if (w.playerPlaceBlock) w.playerPlaceBlock.subscribe((ev) => { try { onPlaceBefore(ev); } catch (e) {} }); } catch (e) {}
    try { world.afterEvents.playerPlaceBlock.subscribe((ev) => { try { onPlaceAfter(ev); } catch (e) { console.error("Regions place error:", e); } }); } catch (e) {}
    try { world.afterEvents.entityHurt.subscribe((ev) => { try { onHurt(ev); } catch (e) {} }); } catch (e) {}
    system.runInterval(tickEffects, 10);
    try { world.afterEvents.playerBreakBlock.subscribe(onBroken); } catch (e) {}
    try { world.afterEvents.blockExplode.subscribe((ev) => markPlaced(ev.block.dimension.id, ev.block.location, false)); } catch (e) {}
    initBorders();
    initZones();
}

// ═════════════════ PART: automine ═════════════════
// Auto-Mine: a box (like /fill) that refills itself with random blocks on a timer, so players can mine it again and again.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.
//
// The refill runs in small batches (blocks per tick), so a big zone never freezes the server.
// Safety: blocks are never placed inside / right next to a player (margin), cells that were skipped are filled
// as soon as the player moves away, and players who still end up inside a block are moved to the nearest free spot.

let automine_deps = null;
const automine_KEY = "automine_";
const automine_VALID_ID = /^[a-zA-Z0-9_\-]+$/;
const MAX_VOLUME = 2000000;
const MODES = ["Replace everything in the area", "Only replace air (mined holes)", "Replace air + the blocks listed above"];
const TEXT_TYPES = ["Chat (players near the zone)", "Title (players near the zone)", "Action bar (players near the zone)", "Chat (everyone online)"];
const DEF_BAR = "§6{zone} §8| §eRefresh in §f{time} §8| {bar}";
const DEF_RESCUE = "§eYou were moved so you wouldn't get stuck in the blocks.";

export const PLACEHOLDERS = [
    "{zone} name   {id}   {dim}   {status} Idle/Refreshing/Paused",
    "{time} m:ss left   {seconds}   {minutes}   {hours}   {total} interval m:ss",
    "{percent} elapsed %   {bar} progress bar   {progress} refill % (while refreshing)   {left_blocks}",
    "{count} refreshes since start   {players} players inside   {online} players online",
    "{volume} blocks   {size} 10x5x10   {entries} number of block types   {mode}   {chance}",
    "{top} most likely block   {rare} rarest block   {entries_list} e.g. stone 70%, diamond_ore 5%",
    "{x1} {y1} {z1} {x2} {y2} {z2} corners   {cx} {cy} {cz} center",
    "{player} {px} {py} {pz} (the player who sees the text)   {distance} to the zone",
    "{tick} server tick"
];

let zones = new Map();       // id -> compiled zone
const state = new Map();     // id -> runtime state
const permCache = new Map(); // block id -> permutation

// ───────────── storage / compile ─────────────
function normalize(r) {
    return {
        id: r.id,
        name: r.name || "",
        enabled: r.enabled === undefined ? 1 : (r.enabled ? 1 : 0),
        dim: DIM_KEYS.includes(r.dim) ? r.dim : "overworld",
        area: r.area || "",
        blocks: r.blocks || "",
        blocks2: r.blocks2 || "",
        mode: r.mode || 0,
        chance: r.chance === undefined || r.chance === "" ? "100" : String(r.chance),
        interval: r.interval || "300",
        onStart: r.onStart ? 1 : 0,
        barText: r.barText === undefined ? DEF_BAR : r.barText,
        range: r.range === undefined ? "0" : String(r.range),
        text: r.text || "",
        textType: r.textType || 0,
        sound: r.sound || "",
        vol: r.vol === undefined ? "1" : String(r.vol),
        pitch: r.pitch === undefined ? "1" : String(r.pitch),
        warn: r.warn || "",
        warnText: r.warnText || "",
        warnSound: r.warnSound || "",
        skipPlayers: r.skipPlayers === undefined ? 1 : (r.skipPlayers ? 1 : 0),
        margin: r.margin === undefined ? "1" : String(r.margin),
        rescue: r.rescue === undefined ? 1 : (r.rescue ? 1 : 0),
        rescueMsg: r.rescueMsg === undefined ? DEF_RESCUE : r.rescueMsg,
        perTick: r.perTick || "300",
        near: r.near || "0",
        waitEmpty: r.waitEmpty ? 1 : 0,
        commands: r.commands || ""
    };
}

function getRaw(id) {
    const raw = world.getDynamicProperty(automine_KEY + id);
    if (!raw) return null;
    try { return normalize(JSON.parse(raw)); } catch (e) { return null; }
}

function getAllRaw() {
    return world.getDynamicPropertyIds()
        .filter((k) => k.startsWith(automine_KEY))
        .map((k) => getRaw(k.slice(automine_KEY.length)))
        .filter(Boolean)
        .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

function perm(id) {
    if (permCache.has(id)) return permCache.get(id);
    const p = BlockPermutation.resolve(id); // throws when the block does not exist
    permCache.set(id, p);
    return p;
}

// "stone,70;diamond_ore,5;air,25" -> { entries: [{ id, w, perm }], errors }
function parseBlocks(text) {
    const entries = [], errors = [];
    for (const raw of String(text || "").split(";")) {
        const e = raw.trim();
        if (!e) continue;
        const i = e.lastIndexOf(",");
        const name = (i === -1 ? e : e.slice(0, i)).trim().toLowerCase();
        const wStr = i === -1 ? "1" : e.slice(i + 1).trim();
        const w = parseFloat(wStr);
        if (!name) { errors.push(`empty block name in "${e}"`); continue; }
        if (!(w > 0)) { errors.push(`bad chance "${wStr}" in "${e}" (use a number above 0)`); continue; }
        const id = name.includes(":") ? name : `minecraft:${name}`;
        try { entries.push({ id, w, perm: perm(id) }); } catch (err) { errors.push(`unknown block "${name}"`); }
    }
    return { entries, errors };
}

function automine_compile(cfg) {
    const b = parseBox(cfg.area);
    if (!b.box) return null;
    const { entries } = parseBlocks(`${cfg.blocks};${cfg.blocks2}`);
    if (!entries.length) return null;
    const total = entries.reduce((s, e) => s + e.w, 0);
    for (const e of entries) e.pct = (e.w / total) * 100;
    const interval = parseDuration(cfg.interval);
    return {
        cfg,
        box: b.box,
        volume: boxVolume(b.box),
        entries,
        total,
        listed: new Set(entries.map((e) => e.id)),
        interval: Math.max(20, interval || 6000),
        warnTicks: parseDuration(cfg.warn) || 0,
        chance: Math.min(100, Math.max(0, num(cfg.chance, 100))),
        margin: Math.max(0, Math.floor(num(cfg.margin, 1))),
        perTick: Math.max(10, Math.floor(num(cfg.perTick, 300))),
        range: Math.floor(num(cfg.range, 0)),
        near: Math.max(0, num(cfg.near, 0))
    };
}

function automine_reload() {
    const old = zones;
    zones = new Map();
    for (const cfg of getAllRaw()) {
        const z = automine_compile(cfg);
        if (z) zones.set(cfg.id, z);
    }
    for (const id of [...state.keys()]) if (!zones.has(id)) state.delete(id);
    // a zone whose settings changed gets a fresh timer
    for (const [id, z] of zones) {
        const st = state.get(id);
        const was = old.get(id);
        if (st && was && was.interval !== z.interval && !st.job) st.next = system.currentTick + z.interval;
    }
}

function getState(z) {
    let st = state.get(z.cfg.id);
    if (!st) {
        st = { next: system.currentTick + (z.cfg.onStart ? 60 : z.interval), job: null, count: 0, warned: false, lastBar: 0, rescueUntil: 0 };
        state.set(z.cfg.id, st);
    }
    return st;
}

// used by rtp.js: is this spot inside an Auto-Mine zone?
export function insideZone(dimKey, x, y, z) {
    for (const zone of zones.values()) {
        if (zone.cfg.dim === dimKey && inBox(zone.box, x, y, z)) return true;
    }
    return false;
}

// ───────────── placeholders / display ─────────────
function vars(z, st, p) {
    const b = z.box, now = system.currentTick;
    const left = st.job ? 0 : Math.max(0, st.next - now);
    const pct = st.job ? 100 : Math.min(100, Math.max(0, Math.round((1 - left / z.interval) * 100)));
    const seg = Math.round(pct / 10);
    const sorted = [...z.entries].sort((a, c) => c.w - a.w);
    const nice = (e) => e.id.replace("minecraft:", "");
    const dim = getDim(z.cfg.dim);
    let inside = 0;
    try { inside = world.getAllPlayers().filter((q) => dimKeyOf(q.dimension) === z.cfg.dim && boxDistance(b, q.location.x, q.location.y, q.location.z) === 0).length; } catch (e) {}
    const v = {
        zone: z.cfg.name || z.cfg.id, id: z.cfg.id, dim: DIM_LABELS[DIM_KEYS.indexOf(z.cfg.dim)] || z.cfg.dim,
        status: !z.cfg.enabled ? "Paused" : st.job ? "Refreshing" : "Idle",
        time: formatTicks(left), seconds: Math.ceil(left / 20), minutes: Math.ceil(left / 1200), hours: (left / 72000).toFixed(1),
        total: formatTicks(z.interval),
        percent: pct, bar: `§a${"|".repeat(seg)}§7${"|".repeat(10 - seg)}§r`,
        progress: st.job ? Math.floor((st.job.i / st.job.total) * 100) : 100,
        left_blocks: st.job ? st.job.total - st.job.i + Math.floor(st.job.pending.length / 3) : 0,
        count: st.count, players: inside, online: world.getAllPlayers().length,
        volume: z.volume, size: `${b.x2 - b.x1 + 1}x${b.y2 - b.y1 + 1}x${b.z2 - b.z1 + 1}`, entries: z.entries.length,
        mode: MODES[z.cfg.mode] || "", chance: z.chance,
        top: nice(sorted[0]), rare: nice(sorted[sorted.length - 1]),
        entries_list: sorted.map((e) => `${nice(e)} ${e.pct.toFixed(e.pct < 1 ? 2 : 0)}%`).join(", "),
        x1: b.x1, y1: b.y1, z1: b.z1, x2: b.x2, y2: b.y2, z2: b.z2,
        cx: Math.floor((b.x1 + b.x2) / 2), cy: Math.floor((b.y1 + b.y2) / 2), cz: Math.floor((b.z1 + b.z2) / 2),
        tick: now
    };
    if (p) {
        const l = p.location;
        Object.assign(v, { player: p.name, px: Math.floor(l.x), py: Math.floor(l.y), pz: Math.floor(l.z), distance: Math.round(boxDistance(b, l.x, l.y, l.z)) });
    }
    return v;
}

function playersNear(z) {
    const out = [];
    for (const p of world.getAllPlayers()) {
        try {
            if (dimKeyOf(p.dimension) !== z.cfg.dim) continue;
            if (z.range < 0) { out.push(p); continue; }
            const l = p.location;
            if (boxDistance(z.box, l.x, l.y, l.z) <= z.range) out.push(p);
        } catch (e) {}
    }
    return out;
}

function show(p, text, type, key) {
    if (!text) return;
    try {
        if (type === 1) {
            const [title, ...sub] = text.split("\n");
            p.onScreenDisplay.setTitle(title, { subtitle: sub.join(" ") || undefined, fadeInDuration: 5, stayDuration: 50, fadeOutDuration: 15 });
        } else if (type === 2) {
            setBar(p, key, text, 3, 80);
        } else {
            p.sendMessage(text);
        }
    } catch (e) {}
}

function announce(z, st, template, type, sound) {
    if (!template && !sound) return;
    const targets = type === 3 ? world.getAllPlayers() : playersNear(z);
    if (type === 3 && template) world.sendMessage(fillText(template, vars(z, st, null)));
    for (const p of targets) {
        if (template && type !== 3) show(p, fillText(template, vars(z, st, p)), type, `mine_msg_${z.cfg.id}`);
        if (sound) { try { p.playSound(sound, { volume: num(z.cfg.vol, 1), pitch: num(z.cfg.pitch, 1) }); } catch (e) {} }
    }
}

function runCommands(z, st) {
    const players = playersNear(z);
    const dim = getDim(z.cfg.dim);
    for (const raw of String(z.cfg.commands).split(";")) {
        const line = fillText(raw.trim(), vars(z, st, null)).replace(/^\//, "").trim();
        if (!line) continue;
        let ok = false;
        const who = players[0] || world.getAllPlayers()[0];
        if (who) ok = automine_deps.runSlashLine(who, line, true);
        else if (dim) { try { dim.runCommand(line); ok = true; } catch (e) {} }
        if (!ok) automine_deps.notifyOwners(`§c[Auto-Mine ${z.cfg.id}] command failed: /${line}`);
    }
}

// ───────────── refilling ─────────────
function roll(z) {
    let r = Math.random() * z.total;
    for (const e of z.entries) { r -= e.w; if (r < 0) return e; }
    return z.entries[z.entries.length - 1];
}

// the cells around every player (feet to head plus a margin) where no block may be placed
function playerBoxes(players, dimId, margin) {
    const out = [];
    for (const p of players) {
        try {
            if (p.dimension.id !== dimId) continue;
            const l = p.location;
            out.push({
                x1: Math.floor(l.x - 0.35) - margin, x2: Math.floor(l.x + 0.35) + margin,
                y1: Math.floor(l.y) - (margin > 0 ? 1 : 0), y2: Math.floor(l.y + 1.8) + margin,
                z1: Math.floor(l.z - 0.35) - margin, z2: Math.floor(l.z + 0.35) + margin
            });
        } catch (e) {}
    }
    return out;
}
const blockedByPlayer = (boxes, x, y, z) => boxes.some((b) => inBox(b, x, y, z));

function placeAt(z, job, dim, x, y, zz) {
    let blk;
    try { blk = dim.getBlock({ x, y, z: zz }); } catch (e) {}
    if (!blk) { job.unloaded++; return; }
    const mode = z.cfg.mode;
    if (mode === 1 && !blk.isAir) return;
    if (mode === 2 && !blk.isAir && !z.listed.has(blk.typeId)) return;
    if (z.chance < 100 && Math.random() * 100 >= z.chance) return;
    const e = roll(z);
    if (e.id === blk.typeId) return;
    try { blk.setPermutation(e.perm); job.placed++; } catch (err) {}
}

function startJob(z, st) {
    const b = z.box;
    st.job = { i: 0, total: z.volume, sx: b.x2 - b.x1 + 1, sz: b.z2 - b.z1 + 1, pending: [], pendStart: 0, placed: 0, unloaded: 0 };
    st.warned = false;
}

function stepJob(z, st, players, now) {
    const job = st.job, b = z.box, dim = getDim(z.cfg.dim);
    if (!dim) { st.job = null; st.next = now + z.interval; return; }
    const boxes = z.cfg.skipPlayers ? playerBoxes(players, dim.id, z.margin) : [];
    const budget = z.perTick * 2; // this runs every 2 ticks
    let n = 0;

    while (job.i < job.total && n < budget) {
        const i = job.i++;
        n++;
        const x = b.x1 + (i % job.sx);
        const zz = b.z1 + (Math.floor(i / job.sx) % job.sz);
        const y = b.y1 + Math.floor(i / (job.sx * job.sz));
        if (boxes.length && blockedByPlayer(boxes, x, y, zz)) {
            if (job.pending.length < 30000) job.pending.push(x, y, zz);
            continue;
        }
        placeAt(z, job, dim, x, y, zz);
    }

    // cells that were next to a player are filled as soon as the player is gone (max 30 s)
    if (job.i >= job.total && job.pending.length) {
        if (!job.pendStart) job.pendStart = now;
        const keep = [];
        const p = job.pending;
        let k = 0;
        for (; k < p.length && n < budget; k += 3) {
            n++;
            if (blockedByPlayer(boxes, p[k], p[k + 1], p[k + 2])) keep.push(p[k], p[k + 1], p[k + 2]);
            else placeAt(z, job, dim, p[k], p[k + 1], p[k + 2]);
        }
        for (; k < p.length; k += 3) keep.push(p[k], p[k + 1], p[k + 2]);
        job.pending = now - job.pendStart > 600 ? [] : keep;
    }

    if (job.i >= job.total && job.pending.length === 0) finishJob(z, st, now);
}

function finishJob(z, st, now) {
    st.job = null;
    st.next = now + z.interval;
    st.count++;
    st.rescueUntil = now + 60;
    rescuePlayers(z);
    announce(z, st, z.cfg.text, z.cfg.textType, z.cfg.sound);
    if (z.cfg.commands) runCommands(z, st);
}

// ───────────── anti-stuck ─────────────
function blockAt(dim, x, y, z) {
    try { return dim.getBlock({ x, y, z }); } catch (e) { return undefined; }
}

function unstick(z, p) {
    const dim = p.dimension;
    const l = p.location;
    const x = Math.floor(l.x), y = Math.floor(l.y), zz = Math.floor(l.z);
    const feet = blockAt(dim, x, y, zz), head = blockAt(dim, x, y + 1, zz);
    if (!(feet && feet.isSolid) && !(head && head.isSolid)) return false;

    let target = null;
    for (let dy = 1; dy <= 80; dy++) {
        const a = blockAt(dim, x, y + dy, zz), c = blockAt(dim, x, y + dy + 1, zz);
        if (!a || !c) break;
        if (!a.isSolid && !c.isSolid) { target = y + dy; break; }
    }
    if (target === null) {
        try { const t = dim.getTopmostBlock({ x, z: zz }); if (t) target = t.y + 1; } catch (e) {}
    }
    if (target === null) return false;
    try {
        p.teleport({ x: x + 0.5, y: target, z: zz + 0.5 }, { dimension: dim });
        if (z.cfg.rescueMsg) p.sendMessage(fillText(z.cfg.rescueMsg, vars(z, getState(z), p)));
        return true;
    } catch (e) { return false; }
}

function rescuePlayers(z) {
    if (!z.cfg.rescue) return;
    const grown = { x1: z.box.x1 - 1, y1: z.box.y1 - 1, z1: z.box.z1 - 1, x2: z.box.x2 + 1, y2: z.box.y2 + 1, z2: z.box.z2 + 1 };
    for (const p of world.getAllPlayers()) {
        try {
            if (dimKeyOf(p.dimension) !== z.cfg.dim) continue;
            const l = p.location;
            if (!inBox(grown, Math.floor(l.x), Math.floor(l.y), Math.floor(l.z))) continue;
            unstick(z, p);
        } catch (e) {}
    }
}

// ───────────── main loop ─────────────
function tick() {
    if (zones.size === 0) return;
    const now = system.currentTick;
    const players = world.getAllPlayers();

    for (const z of zones.values()) {
        try {
            const st = getState(z);
            if (!z.cfg.enabled) continue;

            if (st.job) {
                stepJob(z, st, players, now);
            } else if (now >= st.next) {
                const dimPlayers = players.filter((p) => dimKeyOf(p.dimension) === z.cfg.dim);
                const nearOk = z.near <= 0 || dimPlayers.some((p) => boxDistance(z.box, p.location.x, p.location.y, p.location.z) <= z.near);
                const inside = z.cfg.waitEmpty && dimPlayers.some((p) => boxDistance(z.box, p.location.x, p.location.y, p.location.z) === 0);
                if (!nearOk) st.next = now + 40;       // nobody around: wait (also avoids unloaded chunks)
                else if (inside) st.next = now + 100;  // a player is mining inside: wait 5 s and ask again
                else startJob(z, st);
            } else if (z.warnTicks > 0 && !st.warned && st.next - now <= z.warnTicks) {
                st.warned = true;
                announce(z, st, z.cfg.warnText, z.cfg.textType, z.cfg.warnSound);
            }

            if (now - st.lastBar >= 10) {
                st.lastBar = now;
                if (z.cfg.barText) {
                    for (const p of playersNear(z)) setBar(p, `mine_${z.cfg.id}`, fillText(z.cfg.barText, vars(z, st, p)), 2, 25);
                }
                if (st.job || now < st.rescueUntil) rescuePlayers(z);
            }
        } catch (e) {
            console.error(`Auto-Mine ${z.cfg.id} error:`, e);
        }
    }
}

// ───────────── menus ─────────────
export async function openAutoMineMenu(player) {
    if (!automine_deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const all = getAllRaw();
    const form = new ActionFormData()
        .title("Auto-Mine")
        .body(all.length ? "Select a zone or create a new one:" : "No zones yet.")
        .button("§a+ Create Zone");
    for (const c of all) {
        const z = zones.get(c.id);
        form.button(`${c.enabled ? "" : "§7"}${c.name || c.id}\n§8${c.dim} | every ${z ? formatTicks(z.interval) : "?"}${z ? "" : " | §cinvalid"}`);
    }
    form.button("§c<- Back");

    const res = await automine_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editArea(player, null);
    if (res.selection === all.length + 1) return automine_deps.openMainMenu(player);
    const c = all[res.selection - 1];
    if (c) openZoneActions(player, c.id);
}

async function openZoneActions(player, id) {
    const c = getRaw(id);
    if (!c) return openAutoMineMenu(player);
    const z = zones.get(id);
    const st = z ? getState(z) : null;
    const body = z
        ? `§7ID: ${c.id} | ${c.enabled ? "§aON" : "§cOFF"}§r\nDimension: §f${c.dim}§r\nArea: §f${boxText(z.box)}§r (${z.volume} blocks)\nMode: §f${MODES[c.mode]}§r\nBlocks: §e${vars(z, st, null).entries_list}§r\nNext refresh in: §e${st.job ? "refreshing now" : formatTicks(Math.max(0, st.next - system.currentTick))}§r | refreshes: §e${st.count}`
        : `§cThis zone is invalid (bad area or no valid blocks). Edit it to fix it.`;
    const res = await automine_deps.showForm(
        new ActionFormData()
            .title(`Zone: ${c.name || c.id}`)
            .body(body)
            .button("Edit area and blocks")
            .button("Edit timing and text")
            .button("Edit safety and more")
            .button("§6Refresh now")
            .button("Reset timer")
            .button(c.enabled ? "§cTurn OFF" : "§aTurn ON")
            .button("Teleport me to the zone")
            .button("Placeholder list")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    const save = (patch) => { world.setDynamicProperty(automine_KEY + id, JSON.stringify({ ...c, ...patch })); automine_reload(); };

    switch (res.selection) {
        case 0: return editArea(player, c);
        case 1: return editTiming(player, c);
        case 2: return editSafety(player, c);
        case 3:
            if (!z) { player.sendMessage("§cThe zone is invalid."); break; }
            if (!st.job) { startJob(z, st); player.sendMessage("§aRefresh started."); }
            else player.sendMessage("§eIt is already refreshing.");
            return openZoneActions(player, id);
        case 4:
            if (z) { st.next = system.currentTick + z.interval; st.warned = false; player.sendMessage("§aTimer reset."); }
            return openZoneActions(player, id);
        case 5: save({ enabled: c.enabled ? 0 : 1 }); return openZoneActions(player, id);
        case 6:
            if (z) {
                const d = getDim(c.dim);
                if (d) player.teleport({ x: (z.box.x1 + z.box.x2) / 2 + 0.5, y: z.box.y2 + 2, z: (z.box.z1 + z.box.z2) / 2 + 0.5 }, { dimension: d });
            }
            return;
        case 7: return showPlaceholders(player, id);
        case 8:
            if (!(await automine_deps.confirmDelete(player, `zone "${c.id}"`))) return openZoneActions(player, id);
            world.setDynamicProperty(automine_KEY + id, undefined);
            automine_reload();
            player.sendMessage(`§cZone '${id}' deleted.`);
    }
    openAutoMineMenu(player);
}

async function showPlaceholders(player, id) {
    await automine_deps.showForm(
        new ActionFormData()
            .title("Placeholders")
            .body("Work in the action bar text, refresh text, warning text and commands:\n\n§f" + PLACEHOLDERS.join("\n") + "\n\n§7Use \\n for a new line.")
            .button("<- Back"),
        player
    );
    openZoneActions(player, id);
}

// page 1: area, blocks
async function editArea(player, ex, isNew = !ex) {
    const f = (k, d = "") => (ex ? ex[k] : d);
    const res = await automine_deps.showForm(
        new ModalFormData()
            .title(ex ? "Zone: area and blocks" : "New Zone")
            .textField("Zone ID (letters, numbers, _ -)", "mine1", f("id"))
            .textField("Name shown in the list and {zone}. Empty = the ID", "§bDiamond Mine", f("name"))
            .toggle("Enabled", ex ? !!ex.enabled : true)
            .dropdown("Dimension", DIM_LABELS, Math.max(0, DIM_KEYS.indexOf(f("dim", "overworld"))))
            .textField("Area like /fill: x1 y1 z1, x2 y2 z2", "100 10 100, 120 30 120", f("area"))
            .textField("Blocks and chances: block,chance;block,chance (chances are weights: stone,70;diamond_ore,5;air,25)", "stone,70;diamond_ore,25;", f("blocks"))
            .textField("Blocks, continued (added to the box above, for longer lists). Optional", "deepslate,50;gold_ore,3", f("blocks2"))
            .dropdown("What may be replaced", MODES, f("mode", 0))
            .textField("Chance in % that a cell gets a new block at all (others stay as they are)", "100", f("chance", "100")),
        player
    );
    if (res.canceled) return isNew ? openAutoMineMenu(player) : openZoneActions(player, ex.id);

    const [id, name, enabled, dim, area, blocks, blocks2, mode, chance] = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); return editArea(player, { ...(ex || {}), id: isNew ? id.trim() : ex.id, name, enabled: enabled ? 1 : 0, dim: DIM_KEYS[dim], area, blocks, blocks2, mode, chance }, isNew); };
    const cleanId = id.trim();
    if (!automine_VALID_ID.test(cleanId)) return fail("Invalid ID! Use letters, numbers, _ or - only.");
    if ((isNew || ex.id !== cleanId) && getRaw(cleanId)) return fail("A zone with that ID already exists!");
    const b = parseBox(area);
    if (!b.box) return fail(`Area: ${b.err}`);
    if (boxVolume(b.box) > MAX_VOLUME) return fail(`The area is too big (${boxVolume(b.box)} blocks, max ${MAX_VOLUME}).`);
    const pb = parseBlocks(`${blocks};${blocks2}`);
    if (pb.errors.length) return fail(pb.errors.join("\n"));
    if (!pb.entries.length) return fail("Add at least one block, e.g. stone,70;diamond_ore,5");
    if (!(parseFloat(chance) >= 0 && parseFloat(chance) <= 100)) return fail("The chance must be 0-100.");

    const base = isNew ? normalize({ id: cleanId }) : { ...ex };
    if (!isNew && ex.id !== cleanId) world.setDynamicProperty(automine_KEY + ex.id, undefined);
    Object.assign(base, { id: cleanId, name: name.trim(), enabled: enabled ? 1 : 0, dim: DIM_KEYS[dim], area: area.trim(), blocks: blocks.trim(), blocks2: blocks2.trim(), mode, chance: chance.trim() });
    world.setDynamicProperty(automine_KEY + cleanId, JSON.stringify(base));
    automine_reload();
    const total = pb.entries.reduce((s, e) => s + e.w, 0);
    player.sendMessage(`§aZone '${cleanId}' saved! §7${pb.entries.map((e) => `${e.id.replace("minecraft:", "")} ${((e.w / total) * 100).toFixed(1)}%`).join(", ")}`);
    if (isNew) return openTimingFor(player, cleanId);
    openZoneActions(player, cleanId);
}

function openTimingFor(player, id) {
    const c = getRaw(id);
    if (c) editTiming(player, c);
}

// page 2: timing, texts, sounds
async function editTiming(player, c) {
    const res = await automine_deps.showForm(
        new ModalFormData()
            .title("Zone: timing and text")
            .textField("Refresh every (30 = seconds, or 30s 5m 2h 1d)", "5m", c.interval)
            .toggle("Also refresh once ~3 s after the server starts / scripts reload", !!c.onStart)
            .textField("Action bar text while players are near. Empty = off. Placeholders: see the list in the zone menu", DEF_BAR, c.barText)
            .textField("Show texts/bar to players within N blocks of the zone (0 = inside only, -1 = every player in the dimension)", "0", c.range)
            .textField("Text when the zone refreshes. Empty = off", "§aThe mine has been refilled!", c.text)
            .dropdown("Show the refresh/warning text as", TEXT_TYPES, c.textType)
            .textField("Sound when the zone refreshes (e.g. random.levelup, note.pling). Empty = off", "random.levelup", c.sound)
            .textField("Sound volume", "1", c.vol)
            .textField("Sound pitch", "1", c.pitch)
            .textField("Warn this long before the refresh (e.g. 10s, 1m). Empty = no warning", "10s", c.warn)
            .textField("Warning text. Empty = off", "§e{zone} refreshes in {seconds}s!", c.warnText)
            .textField("Warning sound. Empty = off", "note.pling", c.warnSound),
        player
    );
    if (res.canceled) return openZoneActions(player, c.id);

    const v = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); return editTiming(player, c); };
    if (parseDuration(v[0]) === null || parseDuration(v[0]) < 20) return fail("Refresh time must be at least 1 second (e.g. 30, 5m, 2h).");
    if (v[9].trim() && parseDuration(v[9]) === null) return fail("Warning time is invalid (e.g. 10s).");
    if (!Number.isFinite(parseFloat(v[3]))) return fail("The range must be a number (0, -1, 20...).");
    if (!(parseFloat(v[7]) >= 0) || !(parseFloat(v[8]) >= 0)) return fail("Volume and pitch must be numbers.");

    save(c, {
        interval: v[0].trim(), onStart: v[1] ? 1 : 0, barText: v[2].trim(), range: v[3].trim(), text: v[4].trim(), textType: v[5],
        sound: v[6].trim(), vol: v[7].trim(), pitch: v[8].trim(), warn: v[9].trim(), warnText: v[10].trim(), warnSound: v[11].trim()
    });
    player.sendMessage("§aTiming and text saved.");
    openZoneActions(player, c.id);
}

// page 3: safety, speed, commands
async function editSafety(player, c) {
    const res = await automine_deps.showForm(
        new ModalFormData()
            .title("Zone: safety and more")
            .toggle("Never place blocks inside or next to players (they can't get trapped)", !!c.skipPlayers)
            .textField("Safety margin around players in blocks (0-5)", "1", c.margin)
            .toggle("Move players who still end up inside blocks to the nearest free spot", !!c.rescue)
            .textField("Message to a moved player. Empty = off", DEF_RESCUE, c.rescueMsg)
            .textField("Blocks placed per tick (lower = smoother for big zones)", "300", c.perTick)
            .textField("Only refresh when a player is within N blocks of the zone. 0 = always (unloaded chunks can't be refilled)", "0", c.near)
            .toggle("Wait while a player is inside the zone (asks again every 5 s)", !!c.waitEmpty)
            .textField("Commands on refresh, separated by ';' ({zone} {id} {cx} {cy} {cz} {count}...). Empty = none", "say {zone} refilled; give @a[r=30] ...", c.commands),
        player
    );
    if (res.canceled) return openZoneActions(player, c.id);

    const v = res.formValues;
    const fail = (m) => { player.sendMessage(`§c${m}`); return editSafety(player, c); };
    if (!(parseFloat(v[1]) >= 0 && parseFloat(v[1]) <= 5)) return fail("Margin must be 0-5.");
    if (!(parseFloat(v[4]) >= 10)) return fail("Blocks per tick must be at least 10.");
    if (!(parseFloat(v[5]) >= 0)) return fail("The near distance must be 0 or more.");

    save(c, {
        skipPlayers: v[0] ? 1 : 0, margin: v[1].trim(), rescue: v[2] ? 1 : 0, rescueMsg: v[3].trim(), perTick: v[4].trim(),
        near: v[5].trim(), waitEmpty: v[6] ? 1 : 0, commands: v[7].trim()
    });
    player.sendMessage("§aSafety settings saved.");
    openZoneActions(player, c.id);
}

function save(c, patch) {
    world.setDynamicProperty(automine_KEY + c.id, JSON.stringify({ ...c, ...patch }));
    automine_reload();
}

// ───────────── scriptevents ─────────────
// /scriptevent mine:menu | mine:list | mine:info <id> | mine:refresh <id|all> | mine:reset <id|all> | mine:on <id> | mine:off <id> | mine:time <id> <time>
export function handleMineEvent(sender, event) {
    if (!automine_deps.isOwner(sender)) { sender.sendMessage("§cYou don't have permission to do this."); return; }
    const sub = event.id.slice("mine:".length);
    const args = String(event.message || "").trim().split(/\s+/).filter(Boolean);
    const target = (arg) => (arg === "all" ? [...zones.values()] : [zones.get(arg)].filter(Boolean));

    if (sub === "menu") return openAutoMineMenu(sender);
    if (sub === "list") {
        if (!zones.size) { sender.sendMessage("§7No zones."); return; }
        for (const z of zones.values()) {
            const st = getState(z);
            sender.sendMessage(`§e${z.cfg.id} §7- ${z.cfg.dim} - ${z.cfg.enabled ? "ON" : "OFF"} - ${st.job ? "refreshing" : "next in " + formatTicks(st.next - system.currentTick)}`);
        }
        return;
    }
    if (!args[0]) { sender.sendMessage("§eUsage: mine:<info|refresh|reset|on|off|time> <zone id|all> [time]"); return; }
    const found = target(args[0]);
    if (!found.length) { sender.sendMessage(`§cNo zone '${args[0]}'.`); return; }

    if (sub === "info") {
        const z = found[0];
        const v = vars(z, getState(z), sender);
        sender.sendMessage(`§6[Auto-Mine] §f${v.zone} §7| ${v.status} | next ${v.time} | ${v.size} (${v.volume} blocks) | ${v.entries_list}`);
    } else if (sub === "refresh") {
        for (const z of found) { const st = getState(z); if (!st.job) startJob(z, st); }
        sender.sendMessage(`§aRefreshing ${found.length} zone(s).`);
    } else if (sub === "reset") {
        for (const z of found) { const st = getState(z); st.next = system.currentTick + z.interval; st.warned = false; }
        sender.sendMessage("§aTimer reset.");
    } else if (sub === "on" || sub === "off") {
        for (const z of found) save(getRaw(z.cfg.id), { enabled: sub === "on" ? 1 : 0 });
        sender.sendMessage(`§eAuto-Mine: ${sub === "on" ? "§aON" : "§cOFF"}`);
    } else if (sub === "time") {
        const t = args[1];
        if (parseDuration(t) === null || parseDuration(t) < 20) { sender.sendMessage("§eUsage: mine:time <id> <30s|5m|2h>"); return; }
        for (const z of found) save(getRaw(z.cfg.id), { interval: t });
        sender.sendMessage(`§aRefresh time set to ${t}.`);
    } else {
        sender.sendMessage("§cUse mine:menu, list, info, refresh, reset, on, off or time.");
    }
}

export function initAutoMine(d) {
    automine_deps = d;
    system.run(automine_reload);
    system.runInterval(tick, 2);
}