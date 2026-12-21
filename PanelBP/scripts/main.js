import { world, system, ItemStack, EquipmentSlot, ItemLockMode } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { initEvents, openEventsMenu, fillEventText, initEventManager, openEventManager, openScheduleMenu, openScheduleForm, scheduleCount } from "./events.js";
import { initCustomCommands, openCommandsCreator, isCustomCommand, runCustomCommand, matchCustomChat, runSlashLine, setSlashHook, initRtp, openRtpMenu, handleRtpEvent, matchRtpChat, runRtpCommand, rtpSlash, initHelp, openHelpMenu } from "./commands.js";
import { initCrafts, openCraftsMenu, openCraftMenu, handleCraftEvent, initShop, openShopCreator, handleShopEvent } from "./economy.js";
import { initJavaMechanics, openJavaMenu, handleJavaEvent, initHearts, openHeartMenu, handleHeartEvent, initFairPvp, openFairMenu, handleFairEvent, isShielded } from "./combat.js";
import { initSavedEntities, openSavedEntitiesMenu, handleEntityEvent, initStructures, openStructuresMenu, handleStructEvent, applyPreset, presetList } from "./structures.js";
import { setBar, initEnchants, applyEnchants, checkEnchants, enchantText, totalLevel } from "./core.js";
import { initAutoMine, openAutoMineMenu, handleMineEvent, initRegions, openRegionsMenu, handleRegionEvent } from "./world.js";
import { initAntiCheat, openAntiCheatMenu } from "./anticheat.js";

const abSet = (p, t) => setBar(p, "main", t, 5);

// Target: Minecraft Bedrock 1.21.51 (@minecraft/server 1.16/1.17 stable, @minecraft/server-ui 1.3.0)

// ───────────────────────── CONFIG ─────────────────────────
const OWNER_TAG = "owner";
const REQUIRE_OWNER_FOR_PANEL = true;      // only players with the owner tag can open the panel
const KILL_REWARDS_PLAYERS_ONLY = true;    // kill items/effects only trigger when a PLAYER is killed by a player
const CHAT_PREFIX = "!";                   // "!spawn" in chat (needs chatSend beforeEvent, see notes)
const SCRIPTEVENT_CMD = "cmd";             // /scriptevent cmd:spawn  (replacement for slash commands)
const PANEL_ITEM_NAME = "Customizer";      // item with this name opens the panel
const TELEPORT_DELAY_TICKS = 7 * 20;
const MAX_LORE_LINE = 50;                  // Bedrock limit per lore line
const MAX_LORE_LINES = 20;                 // Bedrock limit of lore lines

const CUSTOM_TP_COORDS = { x: 0, y: 64, z: 0 };
const OTHER_TP_POINTS = [
    { x: -836.5, y: 180.0, z: 448.5 },
    { x: -824.5, y: 180.0, z: 518.5 },
    { x: -751.5, y: 180.0, z: 511.5 },
    { x: -756.5, y: 180.0, z: 451.5 },
    { x: -801.5, y: 180.0, z: 477.5 }
];

const SK = {
    itemsEnabled: "settings_killitems_enabled",
    itemsList: "settings_killitems_list",
    disableEnabled: "settings_killitems_disable_enabled",
    disableList: "settings_killitems_disable_list",
    effectsEnabled: "settings_killeffects_enabled",
    effectsList: "settings_killeffects_list",
    autoGive: "settings_auto_give_item_id",
    allowNether: "settings_allow_nether",
    allowEnd: "settings_allow_end"
};

// All timers use game ticks (system.currentTick), NOT Date.now(), so lag cannot break cooldowns.
const hitCooldowns = new Map();          // key -> tick of last hit action
const activeTeleports = new Map();       // key -> teleport state
const teleportItemCooldowns = new Map(); // key -> tick of last teleport use
const reportedIssues = new Set();
let commandNameCache = new Set();        // slash/chat command names, cached so before-events never read properties

// ───────────────────────── HELPERS ─────────────────────────
function getSetting(key, fallback) {
    const v = world.getDynamicProperty(key);
    return v === undefined ? fallback : v;
}

function num(v, fallback) {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : fallback;
}

function toTicks(seconds) {
    return Math.round(seconds * 20);
}

function isOwner(player) {
    return player.hasTag(OWNER_TAG);
}

function notifyOwners(message) {
    for (const p of world.getAllPlayers()) {
        if (isOwner(p)) {
            try { p.sendMessage(message); } catch (e) {}
        }
    }
}

function notifyOwnersOnce(message) {
    if (reportedIssues.has(message)) return;
    reportedIssues.add(message);
    notifyOwners(message);
}

// Placeholders for admin chat and panel texts (broadcast, broadcast:say, auto broadcast).
// {name} and [name] both work. {score:objective} = the player's score, e.g. {score:money}.
const CHAT_PLACEHOLDERS = "{player} {x} {y} {z} {coords} {dim} {health} {max_health} {level} {gamemode} {held} {online} {players} {time} {day} {real_time} {real_date} {score:objective} {balance}  (also [player.used] [coordinates]; event ones: [e.name] [e.countdown]... from the newest running event, [e.name:ID] for one event)";

function prettyId(id) {
    return String(id || "").replace(/^minecraft:/, "").split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function placeholderValue(key, player) {
    const k = key.toLowerCase();
    const pad = (n) => String(n).padStart(2, "0");
    if (k.startsWith("score:")) {
        if (!player) return "0";
        try { return String(world.scoreboard.getObjective(key.slice(6))?.getScore(player) ?? 0); } catch (e) { return "0"; }
    }
    const players = world.getAllPlayers();
    switch (k) {
        case "online": return String(players.length);
        case "players": return players.map((p) => p.name).join(", ");
        case "time": { const t = world.getTimeOfDay(); const h = Math.floor(t / 1000 + 6) % 24, m = Math.floor((t % 1000) * 0.06); return `${pad(h)}:${pad(m)}`; }
        case "day": return String(world.getDay());
        case "real_time": { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
        case "real_date": { const d = new Date(); return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`; }
    }
    if (!player) {
        if (k === "player" || k === "player.used") return "Server";
        if (k === "coordinates" || k === "coords") return "0, 0, 0";
        return null;
    }
    const l = player.location;
    switch (k) {
        case "player": case "player.used": return player.name;
        case "x": return String(Math.floor(l.x));
        case "y": return String(Math.floor(l.y));
        case "z": return String(Math.floor(l.z));
        case "coords": case "coordinates": return `${Math.floor(l.x)}, ${Math.floor(l.y)}, ${Math.floor(l.z)}`;
        case "dim": return prettyId(player.dimension.id);
        case "health": try { return String(Math.ceil(player.getComponent("health").currentValue)); } catch (e) { return "?"; }
        case "max_health": try { return String(Math.ceil(player.getComponent("health").effectiveMax)); } catch (e) { return "?"; }
        case "level": try { return String(player.level); } catch (e) { return "0"; }
        case "gamemode": try { return prettyId(String(player.getGameMode())); } catch (e) { return "?"; }
        case "held": {
            try {
                const it = player.getComponent("inventory").container.getItem(player.selectedSlotIndex);
                return it ? (it.nameTag || prettyId(it.typeId)) : "Hand";
            } catch (e) { return "Hand"; }
        }
        case "balance": try { return String(world.scoreboard.getObjective("money")?.getScore(player) ?? 0); } catch (e) { return "0"; }
    }
    return null;
}

function formatPlaceholders(text, player = null) {
    if (!text) return "";
    // event placeholders ([e.name] [e.countdown]...) use the newest running event, [e.name:ID] a specific one
    try { text = fillEventText(text); } catch (e) {}
    // function replacers so "$&" etc. in a player name can't break the text; unknown placeholders stay as written
    return String(text)
        .replace(/\\n/g, "\n")
        .replace(/\{([a-zA-Z0-9_.:\-]+)\}|\[([a-zA-Z0-9_.:\-]+)\]/g, (m, a, b) => {
            const key = a || b;
            if (b && !/^(player\.used|coordinates|coords|player|x|y|z|dim|health|max_health|level|gamemode|held|online|players|time|day|real_time|real_date|balance|score:.+)$/i.test(key)) return m;
            const v = placeholderValue(key, player);
            return v === null ? m : v;
        });
}


function parseCoords(str, fallback = { x: 0, y: 64, z: 0 }) {
    if (!str || typeof str !== "string") return fallback;
    const parts = str.trim().replace(/,/g, " ").split(/\s+/);
    if (parts.length >= 3) {
        const x = parseFloat(parts[0]);
        const y = parseFloat(parts[1]);
        const z = parseFloat(parts[2]);
        if (!isNaN(x) && !isNaN(y) && !isNaN(z)) return { x, y, z };
    }
    return fallback;
}

// Shows a form and retries while the player has chat/another UI open.
// Compares the reason as lowercase text so it works whether the enum is "UserBusy" or "userBusy".
async function showForm(form, player, retries = 150) {
    for (let i = 0; i <= retries; i++) {
        let res;
        try {
            res = await form.show(player);
        } catch (e) {
            return { canceled: true };
        }
        if (res.canceled && String(res.cancelationReason).toLowerCase() === "userbusy") {
            await new Promise((resolve) => system.runTimeout(resolve, 4));
            continue;
        }
        return res;
    }
    return { canceled: true };
}

async function confirmDelete(player, what) {
    const res = await showForm(
        new ActionFormData()
            .title("§cConfirm Delete")
            .body(`Are you sure you want to delete ${what}?\n§cThis cannot be undone.`)
            .button("§cYes, delete")
            .button("Cancel"),
        player
    );
    return !res.canceled && res.selection === 0;
}

function getItemIdFromStack(item) {
    if (!item) return null;
    const lore = item.getLore();
    if (!lore || lore.length === 0) return null;
    const line = lore.find((l) => l.startsWith("§8ID:"));
    return line ? line.slice(5).trim() : null;
}

function getCustomItemConfig(id) {
    const raw = world.getDynamicProperty(`custom_item_${id}`);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

// Lore lines longer than 50 chars or more than 20 lines make setLore() throw, so we split/limit them.
function buildLore(cfg, id, enchantLines = []) {
    const raw = cfg.lore ? String(cfg.lore).replace(/\\n/g, "\n").split("\n") : [];
    const lines = [...enchantLines.map((l) => l.slice(0, MAX_LORE_LINE))];
    for (const line of raw) {
        let rest = line;
        while (rest.length > MAX_LORE_LINE) {
            lines.push(rest.slice(0, MAX_LORE_LINE));
            rest = rest.slice(MAX_LORE_LINE);
        }
        lines.push(rest);
    }
    const trimmed = lines.slice(0, MAX_LORE_LINES - 1);
    trimmed.push(`§8ID:${id}`);
    return trimmed;
}

function applyCustomization(stack, cfg, id) {
    const wantName = cfg.name ? String(cfg.name) : "";
    if ((stack.nameTag || "") !== wantName) {
        stack.nameTag = wantName || undefined; // undefined clears the name
    }

    // enchantments from the Item Giver (vanilla limits)
    let enchantLines = [];
    try { enchantLines = applyEnchants(stack, cfg); } catch (e) {}
    stack.setLore(buildLore(cfg, id, enchantLines));

    // only touch these when they actually change, otherwise the item gets flagged as custom
    if (cfg.keepOnDeath) stack.keepOnDeath = true;
    else if (stack.keepOnDeath) stack.keepOnDeath = false;

    const wantLock = cfg.lockInInventory ? ItemLockMode.inventory : ItemLockMode.none;
    if (stack.lockMode !== wantLock) {
        try { stack.lockMode = wantLock; } catch (e) {}
    }
}

function buildCustomItem(cfg, id, amount = 1) {
    const stack = new ItemStack(cfg.item, amount);
    applyCustomization(stack, cfg, id);
    return stack;
}

// Returns true if everything fit in the inventory. If dropLeftover is false nothing is dropped on the ground.
function giveStack(player, stack, dropLeftover = true) {
    const inventory = player.getComponent("inventory")?.container;
    if (!inventory) return false;
    const leftover = inventory.addItem(stack);
    if (!leftover) return true;
    if (dropLeftover) {
        try { player.dimension.spawnItem(leftover, player.location); } catch (e) {}
    }
    return false;
}

const EXTRA_SLOTS = [EquipmentSlot.Offhand, EquipmentSlot.Head, EquipmentSlot.Chest, EquipmentSlot.Legs, EquipmentSlot.Feet];

function hasCustomItem(player, id) {
    const inventory = player.getComponent("inventory")?.container;
    if (!inventory) return false;
    for (let i = 0; i < inventory.size; i++) {
        if (getItemIdFromStack(inventory.getItem(i)) === id) return true;
    }
    // offhand + armor are NOT part of the inventory container
    const equippable = player.getComponent("equippable");
    if (equippable) {
        for (const slot of EXTRA_SLOTS) {
            try {
                if (getItemIdFromStack(equippable.getEquipment(slot)) === id) return true;
            } catch (e) {}
        }
    }
    return false;
}

function giveCustomItemToPlayer(player, customItemId, silent = false, dropLeftover = true) {
    const cfg = getCustomItemConfig(customItemId);
    if (!cfg) {
        if (!silent) player.sendMessage(`§cError: Custom item with ID '${customItemId}' not found!`);
        return;
    }
    try {
        const ok = giveStack(player, buildCustomItem(cfg, customItemId, 1), dropLeftover);
        if (!silent) player.sendMessage(`§aGiven custom item: ${cfg.name || cfg.item} (ID: ${customItemId})`);
        if (!ok && !dropLeftover && !silent) player.sendMessage("§eInventory full.");
    } catch (e) {
        if (!silent) player.sendMessage(`§cFailed to give custom item ID: ${customItemId}`);
    }
}

function isAlive(player) {
    try {
        const health = player.getComponent("health");
        return !health || health.currentValue > 0;
    } catch (e) {
        return false;
    }
}

function cancelTeleports(player, reason) {
    let any = false;
    for (const [key, tp] of activeTeleports.entries()) {
        if (tp.playerId === player.id && tp.moveCheck !== false) {
            activeTeleports.delete(key);
            any = true;
        }
    }
    if (any) {
        try { abSet(player, reason); } catch (e) {}
    }
}

// ───────────────────────── KILL SETTINGS PARSING ─────────────────────────
function parseTokens(str) {
    return String(str || "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
}

function matchesToken(player, token) {
    const t = token.toLowerCase();
    if (player.name.toLowerCase() === t) return true;
    return player.getTags().some((tag) => tag.toLowerCase() === t);
}

function matchesList(player, listStr) {
    return parseTokens(listStr).some((token) => matchesToken(player, token));
}

function anyOnlinePlayerMatches(token) {
    return world.getAllPlayers().some((p) => matchesToken(p, token));
}

function parseKillItems(str) {
    const items = [];
    const errors = [];
    for (const rawEntry of String(str || "").split(";")) {
        const entry = rawEntry.trim();
        if (!entry) continue;

        const commaIdx = entry.indexOf(",");
        const token = (commaIdx === -1 ? entry : entry.slice(0, commaIdx)).trim();
        const countStr = commaIdx === -1 ? "1" : entry.slice(commaIdx + 1).trim();

        if (!token) { errors.push(`Kill items: empty item name in "${entry}"`); continue; }
        // a custom item ID from the Item Giver (e.g. 733) wins over a vanilla name
        const custom = !token.includes(":") && !!getCustomItemConfig(token);
        let id = custom ? token : token.toLowerCase();
        if (!custom && !id.includes(":")) id = `minecraft:${id}`;

        let min, max;
        const range = countStr.match(/^(\d+)\s*-\s*(\d+)$/);
        const single = countStr.match(/^(\d+)$/);
        if (range) {
            min = parseInt(range[1]);
            max = parseInt(range[2]);
        } else if (single) {
            min = max = parseInt(single[1]);
        } else {
            errors.push(`Kill items: bad count "${countStr}" for ${id} (use 5 or 5-9)`);
            continue;
        }

        min = Math.min(64, Math.max(0, min));
        max = Math.min(64, Math.max(0, max));
        if (min > max) [min, max] = [max, min];

        items.push({ id, min, max, custom });
    }
    return { items, errors };
}

// kill item -> function that makes a stack of n
function killItemMaker(entry) {
    if (entry.custom) {
        const cfg = getCustomItemConfig(entry.id);
        if (!cfg) throw new Error("custom item gone");
        return (n) => buildCustomItem(cfg, entry.id, n);
    }
    return (n) => new ItemStack(entry.id, n);
}

function parseKillEffects(str) {
    const entries = [];
    for (const rawEntry of String(str || "").split(";")) {
        const entry = rawEntry.trim();
        if (!entry) continue;

        const commaIdx = entry.indexOf(",");
        if (commaIdx === -1) {
            entries.push({ target: entry, commands: [] });
            continue;
        }

        const target = entry.slice(0, commaIdx).trim();
        const rest = entry.slice(commaIdx + 1);
        const commands = rest
            .split(/,\s*(?=\/)/)
            .map((c) => c.trim().replace(/^\//, ""))
            .filter(Boolean);

        entries.push({ target, commands });
    }
    return entries;
}

function validateKillSettings(itemsEnabled, itemsList, disableEnabled, disableList, effectsEnabled, effectsList) {
    const problems = [];

    if (itemsEnabled) {
        const { items, errors } = parseKillItems(itemsList);
        problems.push(...errors);
        for (const it of items) {
            try { killItemMaker(it)(1); } catch (e) { problems.push(`Kill items: "${it.id}" is not a vanilla item or a custom item ID`); }
        }
    }

    // Offline players / tags nobody has yet are legit, so these are only warnings.
    if (disableEnabled) {
        for (const token of parseTokens(disableList)) {
            if (!anyOnlinePlayerMatches(token)) {
                problems.push(`Warning, disable kill-items: nobody online has name/tag "${token}" right now`);
            }
        }
    }

    if (effectsEnabled) {
        for (const e of parseKillEffects(effectsList)) {
            if (!anyOnlinePlayerMatches(e.target)) {
                problems.push(`Warning, kill effects: nobody online has name/tag "${e.target}" right now`);
            }
            if (e.commands.length === 0) {
                problems.push(`Kill effects: "${e.target}" has no commands`);
            }
        }
    }

    for (const p of problems) notifyOwners(`§c[World Settings] ${p}`);
}

// ───────────────────────── KILL HANDLING ─────────────────────────
function handleKillItems(killer) {
    if (!String(getSetting(SK.itemsList, "")).trim()) return;

    if (matchesList(killer, getSetting(SK.disableList, ""))) {
        return;
    }

    const { items, errors } = parseKillItems(getSetting(SK.itemsList, ""));
    for (const err of errors) notifyOwnersOnce(`§c[Kill Items] ${err}`);

    for (const entry of items) {
        const amount = Math.floor(Math.random() * (entry.max - entry.min + 1)) + entry.min;
        if (amount <= 0) continue;

        try {
            const make = killItemMaker(entry);
            const maxStack = make(1).maxAmount;
            let remaining = amount;
            while (remaining > 0) {
                const n = Math.min(remaining, maxStack);
                giveStack(killer, make(n));
                remaining -= n;
            }
        } catch (e) {
            notifyOwnersOnce(`§c[Kill Items] Item "${entry.id}" was not found`);
        }
    }
}

function runKillEffects(killer, pos) {
    if (!String(getSetting(SK.effectsList, "")).trim()) return;

    const entries = parseKillEffects(getSetting(SK.effectsList, ""));
    for (const entry of entries) {
        if (!matchesToken(killer, entry.target)) continue;

        for (const cmd of entry.commands) {
            // a custom command (e.g. /spawn) runs as the killer instead of being wrapped in "execute positioned"
            if (isCustomCommand(cmd.split(/\s+/)[0]) || matchCustomChat(cmd) !== null) { runSlashLine(killer, cmd); continue; }
            const full = `execute positioned ${pos.x.toFixed(2)} ${pos.y.toFixed(2)} ${pos.z.toFixed(2)} run ${cmd}`;
            try {
                killer.runCommand(full);
            } catch (e) {
                notifyOwnersOnce(`§c[Kill Effects] Command failed for "${entry.target}": /${cmd}`);
            }
        }
    }
}

world.afterEvents.entityDie.subscribe((ev) => {
    try {
        const victim = ev.deadEntity;
        const killer = ev.damageSource?.damagingEntity;

        if (!killer || killer.typeId !== "minecraft:player") return;
        if (KILL_REWARDS_PLAYERS_ONLY && victim.typeId !== "minecraft:player") return;
        if (killer.id === victim.id) return;

        let pos;
        try { pos = victim.location; } catch (e) { pos = killer.location; }

        handleKillItems(killer);
        runKillEffects(killer, pos);
    } catch (e) {
        console.error("entityDie handler error:", e);
    }
});

// ───────────────────────── SCRIPT EVENTS ─────────────────────────
// /scriptevent ui:open | ui:edit | item:give <id> | form:open <formId> | cmd:<name>
// NOTE: /scriptevent needs operator/cheats. Regular players can trigger it through a command block,
// an NPC command, or `execute as @p run scriptevent ...`.
system.afterEvents.scriptEventReceive.subscribe((event) => {
    try {
        const sender = event.sourceEntity && event.sourceEntity.typeId === "minecraft:player" ? event.sourceEntity : null;
        if (!sender) return;
		if (event.id.startsWith("adm:")) { handleAdminScriptEvent(sender, event); return; }
		
        if (event.id === "ui:open") {
            openMainMenu(sender);
        } else if (event.id === "ui:edit") {
            if (REQUIRE_OWNER_FOR_PANEL && !isOwner(sender)) {
                sender.sendMessage("§cYou don't have permission to do this.");
                return;
            }
            handleEditHeldItem(sender);
        } else if (event.id === "item:give" && event.message) {
            giveCustomItemToPlayer(sender, event.message.trim());
        } else if (event.id.startsWith("heart:")) {
            handleHeartEvent(sender, event);
        } else if (event.id.startsWith("struct:")) {
            handleStructEvent(sender, event);
        } else if (event.id.startsWith("entity:")) {
            handleEntityEvent(sender, event);
        } else if (event.id.startsWith("craft:")) {
            handleCraftEvent(sender, event);
        } else if (event.id === "form:open" && event.message) {
            openCustomForm(sender, event.message.trim());
        } else if (event.id.startsWith(`${SCRIPTEVENT_CMD}:`)) {
            const cmdName = event.id.slice(SCRIPTEVENT_CMD.length + 1).toLowerCase();
            if (isCustomCommand(cmdName)) runCustomCommand(sender, `${cmdName} ${event.message || ""}`);
            else sender.sendMessage("§cUnknown custom command.");
        } else if (event.id.startsWith("java:")) {
            handleJavaEvent(sender, event);
        } else if (event.id.startsWith("fair:")) {
            handleFairEvent(sender, event);
        } else if (event.id.startsWith("rtp:")) {
            handleRtpEvent(sender, event);
        } else if (event.id.startsWith("mine:")) {
            handleMineEvent(sender, event);
        } else if (event.id.startsWith("shop:")) {
            handleShopEvent(sender, event);
        } else if (event.id.startsWith("region:")) {
            handleRegionEvent(sender, event);
        } else if (event.id === "ac:menu") {
            openAntiCheatMenu(sender);
        } else if (handlePanelScriptEvent(sender, event)) {
            // handled
        }
    } catch (e) {
        console.error(`Error handling script event '${event.id}':`, e);
    }
});

// ───────────────────────── MORE SCRIPT EVENTS (menus) ─────────────────────────
// Owner-only panel menus and helpers. Returns true when the id was handled.
const SCRIPTEVENT_HELP = [
    "§6Scriptevents §7(/scriptevent <id> [message])",
    "§eui:open §7| ui:edit | ui:help | item:give <id> | item:menu | item:manage",
    "§eform:open <id> | form:creator | cmd:<name> [args] | cmds:menu",
    "§ebroadcast:menu | broadcast:say <text> | world:menu | admin:menu | adm:ban/kick/unban/mute/unmute",
    "§eheart:menu | take | use | status | give [n] | set <player> [n] | check",
    "§ecraft:open | do <id> | list | manage | crafts:menu",
    "§ejava:menu | cooldown [on|off] | eating [on|off] | status",
    "§efair:menu | fair:check [player] | fair:on | fair:off",
    "§ertp:go [x1 y1 z1 x2 y2 z2] [true|false] | rtp:menu | safety | on | off | player <name> [args]",
    "§emine:menu | list | info <id> | refresh <id|all> | reset <id|all> | on <id> | off <id> | time <id> <time>",
    "§eregion:menu | region:zones | region:here | region:check | region:list | region:reload | pos1 | pos2 | save <id>",
    "§eshop:open <id> | shop:menu | shop:list | shop:player <name> <id> | shop:money <name> [amount] [shop]",
    "§estruct:menu | spawn <id> [x y z] | refresh <id> | entity:menu | entity:spawn <id> [x y z]",
    "§eevents:menu | event:run <id> | event:active | list | destroy <id|all> | open | add <id> <time>",
    "§eevent:shorten <id> <time> | lock <id> <time> | disappear <id> <time|0> | refill <id>",
    "§eevent:schedule <id> <time> [repeat] | event:schedules | event:unschedule <id|all>",
    "§7Time: 30s 10m 2h (real) | 13000 or night (Minecraft time, schedules only)"
];

function handlePanelScriptEvent(sender, event) {
    const owner = () => {
        if (isOwner(sender)) return true;
        sender.sendMessage("§cYou don't have permission to do this.");
        return false;
    };
    switch (event.id) {
        case "ui:help": for (const l of SCRIPTEVENT_HELP) sender.sendMessage(l); return true;
        case "help:menu": if (owner()) openHelpMenu(sender); return true;
        case "item:menu": if (owner()) openCreateMenu(sender); return true;
        case "item:manage": if (owner()) openManageMenu(sender); return true;
        case "form:creator": if (owner()) openFormCreator(sender); return true;
        case "cmds:menu": if (owner()) openCommandsCreator(sender); return true;
        case "events:menu": if (owner()) openEventsMenu(sender); return true;
        case "crafts:menu": openCraftsMenu(sender); return true;
        case "broadcast:menu": if (owner()) openBroadcastMenu(sender); return true;
        case "world:menu": if (owner()) openWorldSettingsMenu(sender); return true;
        case "admin:menu": openAdminMenu(sender); return true;
        case "broadcast:say":
            if (!owner()) return true;
            if (!event.message || !event.message.trim()) { sender.sendMessage("§eUsage: broadcast:say <text> ([player.used] [coordinates] work)"); return true; }
            world.sendMessage(formatPlaceholders(event.message.trim(), sender));
            return true;
    }
    return false;
}

// ───────────────────────── MAIN MENU ─────────────────────────
// A list of [label, action] pairs. The root menu ("Panel") has a Close button, sub menus a Back button.
async function openMenuList(player, title, items) {
    const root = title === "Panel";
    const form = new ActionFormData().title(title).body(root ? "Choose a category:" : "Choose an option:");
    for (const it of items) form.button(it[0]);
    form.button(root ? "Close" : "§c<- Back");
    const res = await showForm(form, player);
    if (res.canceled) return;
    const it = items[res.selection];
    if (it) return it[1]();
    if (!root) openMainMenu(player);
}

async function openMainMenu(player) {
    if (REQUIRE_OWNER_FOR_PANEL && !isOwner(player)) {
        player.sendMessage("§cYou don't have permission to open this panel.");
        return;
    }

    try {
        const sub = (title, items) => () => openMenuList(player, title, items);
        await openMenuList(player, "Panel", [
            // the important ones are always first
            ["§2Help (placeholders, commands, formats)", () => openHelpMenu(player)],
            ["§l§cvlAC", () => openAntiCheatMenu(player)],
            // one category per script file
            ["§6Items, Forms, Admin", sub("Items, Forms, Admin", [
                ["Item Giver", () => openCreateMenu(player)],
                ["Item Manager", () => openManageMenu(player)],
                ["Item Customizer (Held Item)", () => handleEditHeldItem(player)],
                ["Form UI Creator", () => openFormCreator(player)],
                ["Broadcast", () => openBroadcastMenu(player)],
                ["World Settings", () => openWorldSettingsMenu(player)],
                ["Administration", () => openAdminMenu(player)]
            ])],
            ["§6Commands", sub("Commands", [
                ["Custom Commands", () => openCommandsCreator(player)],
                ["RTP", () => openRtpMenu(player)]
            ])],
            ["§6Combat", sub("Combat", [
                ["Heart Steal", () => openHeartMenu(player)],
                ["Java Mechanics", () => openJavaMenu(player)],
                ["Fair PvP", () => openFairMenu(player)]
            ])],
            ["§6Economy", sub("Economy", [
                ["Crafts", () => openCraftsMenu(player)],
                ["Shop Creator", () => openShopCreator(player)]
            ])],
            ["§6Events", () => openEventsMenu(player)],
            ["§6World", sub("World", [
                ["Regions, Zones & Structures", () => openRegionsMenu(player)],
                ["Auto-Mine", () => openAutoMineMenu(player)],
                ["Saved Entities", () => openSavedEntitiesMenu(player)]
            ])]
        ]);
    } catch (e) {
        console.error(e);
    }
}

// ───────────────────────── WORLD SETTINGS ─────────────────────────
async function openWorldSettingsMenu(player) {
    const itemsList = getSetting(SK.itemsList, "");
    const disableList = getSetting(SK.disableList, "");
    const effectsList = getSetting(SK.effectsList, "");
    const autoGive = getSetting(SK.autoGive, "");
    const allowNether = getSetting(SK.allowNether, true) === true;
    const allowEnd = getSetting(SK.allowEnd, true) === true;

    try {
        const res = await showForm(
            new ModalFormData()
                .title("World Settings")
                .textField(
                    "Kill items: item or custom item ID,min-max separated by ';' (count 0-64). Empty = off",
                    "minecraft:diamond,5-9;733,1;golden_apple,0-2",
                    itemsList
                )
                .textField(
                    "Disable giving kill-items for players (names or tags, comma-separated). Empty = off",
                    "Player1,tag1",
                    disableList
                )
                .textField(
                    "Kill effects: name or tag,/command,/command;name2,/command (your custom commands work too). Empty = off",
                    "aibek5560,/summon lightning_bolt ~ ~3 ~,/particle minecraft:particle_fire ~ ~1 ~;warriors,/summon zombie ~ ~1 ~,/effect @p[r=5] speed 1 1 true",
                    effectsList
                )
                .textField(
                    "Auto-give Custom Item IDs (comma-separated, every 10s if missing). Empty = off",
                    "733, 734",
                    autoGive
                )
                .toggle("Allow Nether", allowNether)
                .toggle("Allow End", allowEnd),
            player
        );
        if (res.canceled) return;

        const [iList, dList, eList, auto, nether, end] = res.formValues;

        world.setDynamicProperty(SK.itemsList, iList.trim());
        world.setDynamicProperty(SK.disableList, dList.trim());
        world.setDynamicProperty(SK.effectsList, eList.trim());
        world.setDynamicProperty(SK.autoGive, auto.trim());
        world.setDynamicProperty(SK.allowNether, nether);
        world.setDynamicProperty(SK.allowEnd, end);

        reportedIssues.clear();
        player.sendMessage("§aWorld settings successfully updated!");

        validateKillSettings(iList.trim() !== "", iList, dList.trim() !== "", dList, eList.trim() !== "", eList);
    } catch (e) {
        console.error(e);
    }
}

// ───────────────────────── BROADCAST ─────────────────────────
const AB = {
    messages: "autobc_messages",
    interval: "autobc_interval",
    sound: "autobc_sound",
    order: "autobc_order"
};
let autoBcCounter = 0; // seconds since the last auto broadcast
let autoBcIndex = 0;
let autoBcLast = -1;

function readAutoBroadcast() {
    const interval = parseFloat(getSetting(AB.interval, ""));
    return {
        interval: Number.isFinite(interval) && interval > 0 ? interval : 0,
        messages: String(getSetting(AB.messages, "")).split("|").map((s) => s.trim()).filter(Boolean),
        sound: String(getSetting(AB.sound, "")).trim(),
        random: getSetting(AB.order, 0) === 1
    };
}

// called once per second from the main loop
function runAutoBroadcast() {
    const cfg = readAutoBroadcast();
    if (!cfg.interval || cfg.messages.length === 0) { autoBcCounter = 0; return; } // empty = off

    autoBcCounter++;
    if (autoBcCounter < cfg.interval) return;
    autoBcCounter = 0;

    const players = world.getAllPlayers();
    if (players.length === 0) return;

    let msg;
    if (cfg.random) {
        let i = Math.floor(Math.random() * cfg.messages.length);
        if (cfg.messages.length > 1 && i === autoBcLast) i = (i + 1) % cfg.messages.length; // no repeat in a row
        autoBcLast = i;
        msg = cfg.messages[i];
    } else {
        msg = cfg.messages[autoBcIndex % cfg.messages.length];
        autoBcIndex++;
    }

    world.sendMessage(formatPlaceholders(msg, null));
    if (cfg.sound) {
        for (const p of players) { try { p.playSound(cfg.sound); } catch (e) {} }
    }
}

async function openBroadcastMenu(player) {
    const cfg = readAutoBroadcast();
    const status = cfg.interval && cfg.messages.length
        ? `§aON§r: every ${cfg.interval}s, ${cfg.messages.length} message(s), ${cfg.random ? "random" : "in order"}`
        : "§cOFF";

    try {
        const res = await showForm(
            new ActionFormData()
                .title("Broadcast")
                .body(`Auto broadcast: ${status}`)
                .button("Send Message Now")
                .button("Auto Broadcast")
                .button("<- Back"),
            player
        );
        if (res.canceled) return;

        if (res.selection === 0) openBroadcastSend(player);
        else if (res.selection === 1) openAutoBroadcastMenu(player);
        else openMainMenu(player);
    } catch (e) {
        console.error(e);
    }
}

async function openAutoBroadcastMenu(player) {
    try {
        const res = await showForm(
            new ModalFormData()
                .title("Auto Broadcast")
                .textField(
                    `Messages separated by '|', \\n = new line. Placeholders (no player here): {online} {players} {time} {day} {real_time} {real_date}. Empty = off`,
                    "§eJoin our Discord!|§aPlayers online: {online}|§bRead the rules with !rules",
                    String(getSetting(AB.messages, ""))
                )
                .textField(
                    "Cooldown between broadcasts in seconds (minimum 5). Empty = off",
                    "300",
                    String(getSetting(AB.interval, ""))
                )
                .textField(
                    "Sound for each broadcast, e.g. note.pling. Empty = no sound",
                    "note.pling",
                    String(getSetting(AB.sound, ""))
                )
                .dropdown("Order", ["In order", "Random"], getSetting(AB.order, 0)),
            player
        );
        if (res.canceled) return openBroadcastMenu(player);

        const [messages, interval, sound, order] = res.formValues;
        const iv = interval.trim();

        if (iv && !(parseFloat(iv) >= 5)) {
            player.sendMessage("§cCooldown must be a number of at least 5 seconds (or empty = off).");
            return openAutoBroadcastMenu(player);
        }

        world.setDynamicProperty(AB.messages, messages.trim());
        world.setDynamicProperty(AB.interval, iv);
        world.setDynamicProperty(AB.sound, sound.trim());
        world.setDynamicProperty(AB.order, order);
        autoBcCounter = 0;
        autoBcIndex = 0;
        autoBcLast = -1;

        if (!iv || !messages.trim()) player.sendMessage("§eSaved. Auto broadcast is OFF (it needs both messages and a cooldown).");
        else player.sendMessage(`§aSaved. Auto broadcast is ON: every ${parseFloat(iv)}s.`);
        openBroadcastMenu(player);
    } catch (e) {
        console.error(e);
    }
}

async function openBroadcastSend(player) {
    try {
        const res = await showForm(
            new ModalFormData()
                .title("Broadcast Message")
                .textField(
                    `Message to send to all players. Placeholders: ${CHAT_PLACEHOLDERS}`,
                    "Hello [player.used] at [coordinates]!",
                    ""
                )
                .textField("Sound to play (e.g. note.pling). Empty = no sound", "note.pling", ""),
            player
        );
        if (res.canceled) return;

        const [message, soundName] = res.formValues;
        if (!message || message.trim() === "") return;

        world.sendMessage(formatPlaceholders(message, player));

        if (soundName && soundName.trim() !== "") {
            for (const p of world.getAllPlayers()) {
                try { p.playSound(soundName.trim()); } catch (e) {}
            }
        }
    } catch (e) {
        console.error(e);
    }
}

// ───────────────────────── ITEM CUSTOMIZER (HELD ITEM) ─────────────────────────
function handleEditHeldItem(player) {
    const equippable = player.getComponent("equippable");
    if (!equippable) {
        player.sendMessage("§cYou cannot equip items.");
        return;
    }

    const mainhandItem = equippable.getEquipment(EquipmentSlot.Mainhand);
    if (!mainhandItem) {
        player.sendMessage("§cYou are not holding any item in your main hand!");
        return;
    }

    // The panel is opened by the "Customizer" item, so the held item would be the Customizer itself.
    if (mainhandItem.nameTag === PANEL_ITEM_NAME) {
        player.sendMessage("§eHold the item you want to edit, then run §f/scriptevent ui:edit§e (you are holding the panel item).");
        return;
    }

    const lore = mainhandItem.getLore() || [];
    const id = getItemIdFromStack(mainhandItem);
    let existingData = id ? getCustomItemConfig(id) : null;

    if (!existingData) {
        existingData = {
            id: "",
            item: mainhandItem.typeId,
            name: mainhandItem.nameTag || "",
            // text fields can't hold real line breaks, so use the literal \n the form expects
            lore: lore.filter((l) => !l.startsWith("§8ID:")).join("\\n"),
            enchants: enchantText(mainhandItem),
            keepOnDeath: mainhandItem.keepOnDeath || false,
            lockInInventory: false,
            effect: "",
            effectLvl: "1",
            hitAction: 0,
            cooldown: 0,
            useAction: "None",
            customCommand: "",
            tpCoords: { x: -830, y: 95, z: 64 },
            tpCooldown: 1,
            moveCheck: true
        };
    }
    existingData.isEditingHeld = true;

    openCreateMenu(player, existingData);
}

// ───────────────────────── ITEM GIVER / CREATE / EDIT ─────────────────────────
async function openCreateMenu(player, existingData = null) {
    const customForms = getCustomForms();
    const useActions = ["None", "Tp to spawn", "Teleport to place", "Teleport to other", "Custom Command String", ...customForms.map((f) => `Form: ${f.title}`)];
    const useActionKeys = ["None", "tp_spawn", "tp_place", "tp_other", "custom_cmd", ...customForms.map((f) => `form_${f.id}`)];

    let defaultUseIndex = 0;
    if (existingData && existingData.useAction) {
        const idx = useActionKeys.indexOf(existingData.useAction);
        if (idx !== -1) defaultUseIndex = idx;
    }

    const isEditingHeld = !!(existingData && existingData.isEditingHeld);
    const onlinePlayers = world.getAllPlayers();
    const playerOptions = ["-- Don't give --", ...onlinePlayers.map((p) => p.name)];
    const selfIndex = onlinePlayers.findIndex((p) => p.id === player.id);
    const defaultPlayerIndex = existingData ? 0 : (selfIndex !== -1 ? selfIndex + 1 : 0);

    const defaultTpStr = existingData && existingData.tpCoords
        ? `${existingData.tpCoords.x} ${existingData.tpCoords.y} ${existingData.tpCoords.z}`
        : "-830 95 64";

    try {
        const res = await showForm(
            new ModalFormData()
                .title(isEditingHeld ? "Edit Held Item" : (existingData ? "Edit Custom Item" : "Item Giver / Create"))
                .textField("Base Item (e.g., minecraft:breeze_rod)", "minecraft:stick", existingData ? existingData.item : "minecraft:stick")
                .textField("Unique ID (e.g., 733) - Must set to apply!", "733", existingData ? existingData.id : "")
                .textField("Item Name", "Epic Sword", existingData ? existingData.name : "")
                .textField("Custom Lore (use \\n for new lines, max 50 chars/line)", "Line 1\\nLine 2", existingData ? existingData.lore : "")
                .textField("Enchantments like /enchant: name level, name2 level (vanilla max levels). 'none' = remove all", "sharpness 10, unbreaking 3, fire_aspect 2", existingData && existingData.enchants ? existingData.enchants : "")
                .toggle("Keep on Death", existingData ? !!existingData.keepOnDeath : false)
                .toggle("Lock in Inventory (Prevent dropping)", existingData ? !!existingData.lockInInventory : false)
                .textField("Held Effects (Comma separated, e.g. strength, speed)", "strength, speed", existingData ? existingData.effect : "")
                .textField("Effect Level(s) (Comma separated, e.g. 1, 2)", "1", existingData ? String(existingData.effectLvl) : "1")
                .dropdown("On-Hit Action", ["None", "Strike with Lightning", "Fire up", "Freeze", "Acid"], existingData ? (existingData.hitAction || 0) : 0)
                .textField("On-Hit Cooldown (in seconds)", "0", existingData ? String(existingData.cooldown || 0) : "0")
                .dropdown("On-Use Action (Right Click / Hold)", useActions, defaultUseIndex)
                .textField("Custom Command (if 'Custom Command String' selected, / is fine, custom commands work)", "say Hello", existingData && existingData.customCommand ? existingData.customCommand : "")
                .textField("Teleport Target Coords", "-830 95 64", defaultTpStr)
                .textField("Teleport Use Cooldown (in seconds)", "1", existingData && existingData.tpCooldown !== undefined ? String(existingData.tpCooldown) : "1")
                .toggle("Move Check during Teleport (Cancel if moved)", existingData && existingData.moveCheck !== undefined ? existingData.moveCheck : true)
                .dropdown("Give item to player: (Ignored if editing held)", playerOptions, defaultPlayerIndex),
            player
        );
        if (res.canceled) return;

        const [
            item, id, name, lore, enchants, keepOnDeath, lockInInventory, effect, effectLvl, hitAction,
            cooldown, useActionIdx, customCommand, tpCoordsStr, tpCooldown, moveCheck, targetPlayerIdx
        ] = res.formValues;

        if (!item || !item.trim() || !id || !id.trim()) {
            player.sendMessage("§cItem and Unique ID are strictly required to save changes!");
            return;
        }

        const data = {
            id: id.trim(),
            item: item.trim().toLowerCase().includes(":") ? item.trim().toLowerCase() : `minecraft:${item.trim().toLowerCase()}`,
            name: name,
            lore: lore,
            enchants: String(enchants || "").trim(),
            keepOnDeath: keepOnDeath,
            lockInInventory: lockInInventory,
            effect: effect,
            effectLvl: effectLvl,
            hitAction: hitAction,
            cooldown: Math.max(0, num(cooldown, 0)),
            useAction: useActionKeys[useActionIdx] || "None",
            customCommand: customCommand ? customCommand.trim() : "",
            tpCoords: parseCoords(tpCoordsStr, { x: -830, y: 95, z: 64 }),
            tpCooldown: Math.max(0, num(tpCooldown, 1)), // 0 is allowed now
            moveCheck: moveCheck
        };

        try {
            new ItemStack(data.item, 1);
        } catch (e) {
            player.sendMessage(`§cInvalid base item: ${data.item}`);
            return;
        }

        world.setDynamicProperty(`custom_item_${data.id}`, JSON.stringify(data));
        player.sendMessage(`§aSuccessfully saved custom item configuration with ID: ${data.id}`);
        try { for (const m of checkEnchants(data)) player.sendMessage(m); } catch (e) {}

        try {
            if (isEditingHeld) {
                const equippable = player.getComponent("equippable");
                const heldItem = equippable?.getEquipment(EquipmentSlot.Mainhand);
                if (!heldItem) {
                    player.sendMessage("§eConfig saved, but you are no longer holding an item.");
                } else if (heldItem.typeId !== data.item) {
                    // an existing stack can't change its type, so it is replaced (enchants are lost)
                    equippable.setEquipment(EquipmentSlot.Mainhand, buildCustomItem(data, data.id, heldItem.amount));
                    player.sendMessage("§aBase item changed, so your held item was replaced with a new one.");
                } else {
                    applyCustomization(heldItem, data, data.id);
                    equippable.setEquipment(EquipmentSlot.Mainhand, heldItem);
                    player.sendMessage("§aYour held item has been successfully updated with the new settings!");
                }
            } else if (targetPlayerIdx > 0) {
                const recipient = onlinePlayers[targetPlayerIdx - 1];
                if (recipient) {
                    giveStack(recipient, buildCustomItem(data, data.id, 1));
                    if (recipient.id === player.id) {
                        player.sendMessage("§aItem given to your inventory!");
                    } else {
                        player.sendMessage(`§aItem successfully given to §e${recipient.name}§a!`);
                        recipient.sendMessage(`§aПолучен предмет: §e${data.name || data.item}`);
                    }
                }
            }
        } catch (err) {
            player.sendMessage("§cError updating item stack (check lore: max 50 chars per line).");
        }

        if (existingData && !isEditingHeld) openManageMenu(player);
    } catch (e) {
        console.error(e);
    }
}

// ───────────────────────── ITEM MANAGER ─────────────────────────
async function openManageMenu(player) {
    const ids = world.getDynamicPropertyIds().filter((prop) => prop.startsWith("custom_item_"));
    const parsedData = [];
    for (const prop of ids) {
        try { parsedData.push(JSON.parse(world.getDynamicProperty(prop))); } catch (e) {}
    }

    try {
        const form = new ActionFormData().title("Item Manager");

        if (parsedData.length === 0) {
            form.body("No custom items found in database.");
            form.button("§c<- Back to Main Menu");
            const res = await showForm(form, player);
            if (!res.canceled && res.selection === 0) openMainMenu(player);
            return;
        }

        form.body("Select an item to edit, give or delete:");
        for (const data of parsedData) {
            form.button(`ID: ${data.id}\n§8${data.name || data.item}`);
        }
        form.button("§c<- Back to Main Menu");

        const res = await showForm(form, player);
        if (res.canceled) return;
        if (res.selection === parsedData.length) {
            openMainMenu(player);
            return;
        }

        const selected = parsedData[res.selection];
        if (!selected) return;

        const actionRes = await showForm(
            new ActionFormData()
                .title(`Manage: ID ${selected.id}`)
                .body(`Selected: ${selected.name || selected.item}\nWhat would you like to do?`)
                .button("Edit Item")
                .button("Give to Myself")
                .button("§cDelete Item From Database")
                .button("§b<- Back"),
            player
        );
        if (actionRes.canceled) return;

        if (actionRes.selection === 0) {
            openCreateMenu(player, selected);
        } else if (actionRes.selection === 1) {
            giveCustomItemToPlayer(player, selected.id);
            openManageMenu(player);
        } else if (actionRes.selection === 2) {
			if (!(await confirmDelete(player, `item "${selected.id}"`))) return openManageMenu(player);
            world.setDynamicProperty(`custom_item_${selected.id}`, undefined);
            player.sendMessage(`§cCustom item with ID ${selected.id} has been deleted from database.`);
            openManageMenu(player);
        } else {
            openManageMenu(player);
        }
    } catch (e) {
        console.error(e);
    }
}

// ───────────────────────── FORM UI CREATOR ─────────────────────────
const VALID_ID = /^[a-zA-Z0-9_\-]+$/;
const BUTTON_ACTIONS = ["Run command(s)", "Open another form", "Just close"];
const BUTTON_ACTION_KEYS = ["commands", "form", "none"];

function getCustomForm(id) {
    const raw = world.getDynamicProperty(`custom_form_${id}`);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

function saveCustomForm(f) {
    world.setDynamicProperty(`custom_form_${f.id}`, JSON.stringify(f));
}

function getCustomForms() {
    return world.getDynamicPropertyIds()
        .filter((k) => k.startsWith("custom_form_"))
        .map((k) => getCustomForm(k.slice(12)))
        .filter(Boolean);
}

function runCommandList(player, str) {
    for (const raw of String(str || "").split(";")) {
        // split on ";" first, then fill placeholders, so a placeholder value can't add extra commands
        let cmd = raw.trim();
        try { cmd = formatPlaceholders(cmd, player); } catch (e) {}
        cmd = cmd.replace(/^\//, "").trim();
        if (!cmd) continue;
        if (!runSlashLine(player, cmd)) player.sendMessage(`§cCommand failed: /${cmd}`);
    }
}

async function openFormCreator(player) {
    const forms = getCustomForms();
    const form = new ActionFormData()
        .title("Form UI Creator")
        .body(forms.length ? "Select a form or create a new one:" : "No forms yet.")
        .button("§a+ Create New Form");
    for (const f of forms) form.button(`${f.title}\n§8ID: ${f.id} | ${f.buttons.length} buttons`);
    form.button("§c<- Back");

    const res = await showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return createNewForm(player);
    if (res.selection === forms.length + 1) return openMainMenu(player);
    const f = forms[res.selection - 1];
    if (f) openFormActions(player, f.id);
}

async function createNewForm(player) {
    const res = await showForm(
        new ModalFormData()
            .title("New Form")
            .textField("Unique Form ID (letters, numbers, _ -)", "shop")
            .textField("Title", "My Menu")
            .textField("Body text", "Choose an option:"),
        player
    );
    if (res.canceled) return;
    const [id, title, body] = res.formValues;
    if (!VALID_ID.test(id.trim())) { player.sendMessage("§cInvalid ID! Use letters, numbers, _ or - only."); return; }
    if (getCustomForm(id.trim())) { player.sendMessage("§cA form with that ID already exists!"); return; }

    saveCustomForm({ id: id.trim(), title: title || id.trim(), body: body || "", sound: "", buttons: [] });
    player.sendMessage(`§aForm '${id.trim()}' created! Now add buttons.`);
    openFormButtons(player, id.trim());
}

async function openFormActions(player, id) {
    const f = getCustomForm(id);
    if (!f) return openFormCreator(player);

    const res = await showForm(
        new ActionFormData()
            .title(`Form: ${f.id}`)
            .body(`Title: ${f.title}\nButtons: ${f.buttons.length}\nOpen: /scriptevent form:open ${f.id}`)
            .button("Preview / Open")
            .button("Edit Title / Body / Sound")
            .button("Edit Buttons")
            .button("§cDelete Form")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) {
        return openCustomForm(player, id, () => openFormActions(player, id));
    } else if (res.selection === 1) {
        const r = await showForm(
            new ModalFormData()
                .title("Form Details")
                .textField("Title", "My Menu", f.title)
                .textField("Body text (placeholders work, see the Help tab: {player} {coords} [e.name] [e.container.opens]...)", "Choose an option:", f.body)
                .textField("Sound when opened (optional)", "random.pop", f.sound || ""),
            player
        );
        if (!r.canceled) {
            f.title = r.formValues[0] || f.id;
            f.body = r.formValues[1] || "";
            f.sound = (r.formValues[2] || "").trim();
            saveCustomForm(f);
            player.sendMessage("§aForm details saved.");
        }
        return openFormActions(player, id);
    } else if (res.selection === 2) {
        return openFormButtons(player, id);
    } else if (res.selection === 3) {
		if (!(await confirmDelete(player, `form "${id}"`))) return openFormActions(player, id);
        world.setDynamicProperty(`custom_form_${id}`, undefined);
        player.sendMessage(`§cForm '${id}' deleted.`);
    }
    openFormCreator(player);
}

async function openFormButtons(player, id) {
    const f = getCustomForm(id);
    if (!f) return openFormCreator(player);

    const form = new ActionFormData().title(`Buttons: ${f.id}`).body("Select a button to edit, or add a new one:");
    form.button("§a+ Add Button");
    f.buttons.forEach((b, i) => form.button(`${i + 1}. ${b.text}\n§8${b.action}`));
    form.button("<- Back");

    const res = await showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editFormButton(player, id, -1);
    if (res.selection === f.buttons.length + 1) return openFormActions(player, id);
    editFormButton(player, id, res.selection - 1);
}

async function editFormButton(player, id, index) {
    const f = getCustomForm(id);
    if (!f) return;
    const ex = index >= 0 ? f.buttons[index] : null;

    const formIds = getCustomForms().map((x) => x.id);
    const formOptions = ["-- none --", ...formIds];
    const exActionIdx = ex ? Math.max(0, BUTTON_ACTION_KEYS.indexOf(ex.action)) : 0;
    const exFormIdx = ex && ex.formId ? Math.max(0, formIds.indexOf(ex.formId) + 1) : 0;

    const modal = new ModalFormData()
        .title(ex ? "Edit Button" : "Add Button")
        .textField("Button text", "Heal", ex ? ex.text : "")
        .textField("Icon path (optional, e.g. textures/items/diamond)", "textures/items/diamond", ex ? ex.icon || "" : "")
        .dropdown("Action", BUTTON_ACTIONS, exActionIdx)
        .textField("Commands (separate with ';', no need for /)", "effect @s regeneration 5 1; say Healed!", ex ? ex.commands || "" : "")
        .dropdown("Form to open (only if action = Open another form)", formOptions, exFormIdx)
        .textField("Sound on click (optional)", "random.click", ex ? ex.sound || "" : "")
        .textField(`Position (1-${ex ? f.buttons.length : f.buttons.length + 1})`, "1", String(ex ? index + 1 : f.buttons.length + 1));
    if (ex) modal.toggle("§cDelete this button", false);

    const res = await showForm(modal, player);
    if (res.canceled) return openFormButtons(player, id);

    const [text, icon, actionIdx, commands, formIdx, sound, posStr, del] = res.formValues;
	 if (ex && del && !(await confirmDelete(player, `button "${ex.text}"`))) return openFormButtons(player, id);

    if (ex) f.buttons.splice(index, 1);
    if (!del) {
        const btn = {
            text: text.trim() || "Button",
            icon: icon.trim(),
            action: BUTTON_ACTION_KEYS[actionIdx],
            commands: commands.trim(),
            formId: formIdx > 0 ? formIds[formIdx - 1] : "",
            sound: sound.trim()
        };
        let pos = (parseInt(posStr) || f.buttons.length + 1) - 1;
        pos = Math.max(0, Math.min(f.buttons.length, pos));
        f.buttons.splice(pos, 0, btn);
    }
    saveCustomForm(f);
    player.sendMessage(del ? "§cButton deleted." : "§aButton saved.");
    openFormButtons(player, id);
}

async function openCustomForm(player, id, onBack = null) {
    const f = getCustomForm(id);
    if (!f) { player.sendMessage(`§cForm '${id}' not found.`); return; }

    // placeholders ({player} {coords} [e.name] [e.container.opens]...) are filled when the form opens
    const ph = (t) => { try { return formatPlaceholders(String(t || ""), player); } catch (e) { return String(t || ""); } };
    const form = new ActionFormData().title(ph(f.title)).body(ph(f.body));
    const empty = f.buttons.length === 0;

    if (empty) form.button(onBack ? "<- Back" : "Close"); // Minecraft rejects forms with 0 buttons
    else for (const b of f.buttons) b.icon ? form.button(ph(b.text), b.icon) : form.button(ph(b.text));

    if (f.sound) { try { player.playSound(f.sound); } catch (e) {} }

    const res = await showForm(form, player);
    if (res.canceled) return;

    if (empty) {
        if (onBack) onBack();
        return;
    }

    const btn = f.buttons[res.selection];
    if (!btn) return;

    if (btn.sound) { try { player.playSound(btn.sound); } catch (e) {} }

    if (btn.action === "commands") runCommandList(player, btn.commands);
    else if (btn.action === "form" && btn.formId) {
        // an empty form opened from here goes back to THIS form
        openCustomForm(player, btn.formId, () => openCustomForm(player, id, onBack));
    }
}


// Chat commands ("!spawn"). beforeEvents.chatSend may be a Beta-API-only feature on 1.21.51; if it is missing we say so.
let chatCommandsAvailable = false;
try {
    const chatEvent = world.beforeEvents && world.beforeEvents.chatSend;
        if (chatEvent && typeof chatEvent.subscribe === "function") {
        chatEvent.subscribe((ev) => {
            const msg = ev.message.trim();
            // custom commands first (any prefix set in the creator); muted players may use them too
            // RTP chat command (prefix and name are set in the RTP tab)
            const rtpArgs = matchRtpChat(msg);
            if (rtpArgs !== null) {
                ev.cancel = true;
                const rtpSender = ev.sender;
                system.run(() => runRtpCommand(rtpSender, rtpArgs.text, { profile: rtpArgs.profile }));
                return;
            }
            const customText = matchCustomChat(msg);
            if (customText !== null) {
                ev.cancel = true;
                const customSender = ev.sender;
                system.run(() => runCustomCommand(customSender, customText));
                return;
            }

            // muted players can't send normal chat (debug line, remove later)
            if (!msg.startsWith(CHAT_PREFIX) && isMutedCached(ev.sender)) {
                ev.cancel = true;
                const mutedSender = ev.sender;
                const mutedText = msg.slice(0, 100);
                system.run(() => {
                    mutedSender.sendMessage(muteMessage(mutedSender));
                    alertAdmins("mute", mutedSender.name, `§e[Muted] §f${mutedSender.name} §7tried to say: §f${mutedText}`);
                });
                return;
            }

            // admins (owner tag) can use placeholders in normal chat: "I'm at {coords}" -> "I'm at 10, 64, -5"
            if (!msg.startsWith(CHAT_PREFIX) && isAdmin(ev.sender) && /[{\[][a-zA-Z0-9_.:\-]+[}\]]/.test(msg)) {
                const chatSender = ev.sender;
                const raw = ev.message;
                ev.cancel = true;
                system.run(() => {
                    let out = raw;
                    try { out = formatPlaceholders(raw, chatSender); } catch (e) {}
                    world.sendMessage(`<${chatSender.name}> ${out}`);
                });
                return;
            }

            if (!msg.startsWith(CHAT_PREFIX)) return;
            const name = msg.slice(CHAT_PREFIX.length).split(" ")[0].toLowerCase();
            if (ADMIN_CHAT_COMMANDS.includes(name)) {
                ev.cancel = true;
                const adminSender = ev.sender;
                system.run(() => handleAdminChat(adminSender, msg));
                return;
            }
        });
        chatCommandsAvailable = true;
    }
} catch (e) {
    console.warn("chatSend before-event not available, chat commands disabled.");
}


world.afterEvents.playerSpawn.subscribe((ev) => {
    if (!ev.initialSpawn || chatCommandsAvailable) return;
    if (isOwner(ev.player)) {
        system.runTimeout(() => {
            try {
                ev.player.sendMessage(`§e[Panel] Chat commands (${CHAT_PREFIX}name) are unavailable on this version/settings. Use §f/scriptevent ${SCRIPTEVENT_CMD}:name§e instead.`);
            } catch (e) {}
        }, 60);
    }
});

// ───────────────────────── ITEM USE (PANEL / TELEPORT / COMMAND / FORM) ─────────────────────────
world.afterEvents.itemUse.subscribe((ev) => {
    const player = ev.source;
    const stack = ev.itemStack;
    if (!stack) return;

    // item named "Customizer" opens the panel
    if (stack.nameTag === PANEL_ITEM_NAME) {
        system.run(() => openMainMenu(player));
        return;
    }

    const id = getItemIdFromStack(stack);
    if (!id) return;

    const data = getCustomItemConfig(id);
    if (!data || !data.useAction || data.useAction === "None") return;

    try {
        if (data.useAction === "tp_spawn" || data.useAction === "tp_place" || data.useAction === "tp_other") {
            const mapKey = `${player.id}_tp_${id}`;
            const nowTick = system.currentTick;

            const lastUse = teleportItemCooldowns.get(mapKey);
            const cooldownTicks = toTicks(data.tpCooldown !== undefined ? data.tpCooldown : 1);

            if (lastUse !== undefined && nowTick - lastUse < cooldownTicks) {
                const remainingSecs = ((cooldownTicks - (nowTick - lastUse)) / 20).toFixed(1);
                abSet(player, `§cТелепорт cooldown: ${remainingSecs}s`);
                return;
            }

            if (activeTeleports.has(mapKey)) {
                player.sendMessage("§cТелепорт уже идет!");
                return;
            }

            teleportItemCooldowns.set(mapKey, nowTick);

            const loc = player.location;
            activeTeleports.set(mapKey, {
                playerId: player.id,
                itemId: id,
                endTick: nowTick + TELEPORT_DELAY_TICKS,
                targetDim: player.dimension,
                startX: Math.floor(loc.x),
                startY: Math.floor(loc.y),
                startZ: Math.floor(loc.z),
                actionType: data.useAction,
                customCoords: data.tpCoords,
                moveCheck: data.moveCheck !== undefined ? data.moveCheck : true
            });

            if (data.moveCheck !== false) {
                player.sendMessage("§eTeleporting in 7 seconds. Не двигайся, не получай урон, не бей, и не переключай слот!");
            } else {
                player.sendMessage("§eТелепорт через 7 секунд...");
            }
        } else if (data.useAction === "custom_cmd" && data.customCommand) {
            if (!runSlashLine(player, data.customCommand)) {
                player.sendMessage(`§cFailed to execute command: ${data.customCommand}`);
            }
        } else if (data.useAction.startsWith("form_")) {
            const formId = data.useAction.slice(5);
            system.run(() => openCustomForm(player, formId));
        }
    } catch (e) {
        console.error(e);
    }
});

// ───────────────────────── COMBAT (TP CANCEL + ON-HIT ACTIONS) ─────────────────────────
world.afterEvents.entityHurt.subscribe((ev) => {
    const victim = ev.hurtEntity;
    if (victim && victim.typeId === "minecraft:player") {
        cancelTeleports(victim, "§cTeleportation cancelled: Ты получил урон!");
    }
});

world.afterEvents.entityHitEntity.subscribe((ev) => {
    const damager = ev.damagingEntity;
    const target = ev.hitEntity;

    if (damager && damager.typeId === "minecraft:player") {
        cancelTeleports(damager, "§cTeleportation cancelled: Ты ударил кого-то!");
    }
    if (target && target.typeId === "minecraft:player") {
        cancelTeleports(target, "§cTeleportation cancelled: Тебя ударили!");
    }

    if (!damager || damager.typeId !== "minecraft:player") return;

    const mainhandItem = damager.getComponent("equippable")?.getEquipment(EquipmentSlot.Mainhand);
    const id = getItemIdFromStack(mainhandItem);
    if (!id) return;

    const data = getCustomItemConfig(id);
    if (!data || !data.hitAction || data.hitAction === 0) return;
    // Fair PvP: a protected weaker player is immune to the stronger player's on-hit item actions too
    if (target && target.typeId === "minecraft:player" && isShielded(damager, target)) return;

    try {
        if (data.cooldown && data.cooldown > 0) {
            const mapKey = `${damager.id}__${id}`;
            const nowTick = system.currentTick;
            const lastHit = hitCooldowns.get(mapKey);
            const cooldownTicks = toTicks(data.cooldown);

            if (lastHit !== undefined && nowTick - lastHit < cooldownTicks) {
                const remainingSecs = ((cooldownTicks - (nowTick - lastHit)) / 20).toFixed(1);
                abSet(damager, `§cCooldown active: ${remainingSecs}s`);
                return;
            }
            hitCooldowns.set(mapKey, nowTick);
        }

        if (data.hitAction === 1) {
            const loc = target.location;
            target.dimension.spawnEntity("minecraft:lightning_bolt", { x: loc.x, y: loc.y + 1, z: loc.z });
        } else if (data.hitAction === 2) {
            target.setOnFire(5);
        } else if (data.hitAction === 3) {
            target.addEffect("slowness", 80, { amplifier: 4, showParticles: true });
            target.addEffect("mining_fatigue", 80, { amplifier: 2, showParticles: false });
        } else if (data.hitAction === 4) {
            target.addEffect("poison", 200, { amplifier: 0, showParticles: true });
        }
    } catch (e) {}
});

world.afterEvents.playerLeave.subscribe((ev) => {
    const prefix = `${ev.playerId}_`;
    for (const key of [...activeTeleports.keys()]) {
        if (key.startsWith(prefix)) activeTeleports.delete(key);
    }
    for (const key of [...teleportItemCooldowns.keys()]) {
        if (key.startsWith(prefix)) teleportItemCooldowns.delete(key);
    }
    for (const key of [...hitCooldowns.keys()]) {
        if (key.startsWith(`${ev.playerId}__`)) hitCooldowns.delete(key);
    }
});

// ───────────────────────── MAIN LOOP ─────────────────────────
function processTeleports() {
    if (activeTeleports.size === 0) return;

    const nowTick = system.currentTick;
    const playersById = new Map(world.getAllPlayers().map((p) => [p.id, p]));

    for (const [mapKey, tp] of [...activeTeleports.entries()]) {
        const player = playersById.get(tp.playerId);
        if (!player) {
            activeTeleports.delete(mapKey);
            continue;
        }

        try {
            const mainhandItem = player.getComponent("equippable")?.getEquipment(EquipmentSlot.Mainhand);
            if (getItemIdFromStack(mainhandItem) !== tp.itemId) {
                abSet(player, "§cTeleportation cancelled: Переключен слот!");
                activeTeleports.delete(mapKey);
                continue;
            }

            if (tp.moveCheck !== false) {
                const l = player.location;
                if (Math.floor(l.x) !== tp.startX || Math.floor(l.y) !== tp.startY || Math.floor(l.z) !== tp.startZ) {
                    abSet(player, "§cTeleportation cancelled: Ты двинулся!");
                    activeTeleports.delete(mapKey);
                    continue;
                }
            }

            const remainingTicks = tp.endTick - nowTick;

            if (remainingTicks > 0) {
                // refresh the action bar 4 times a second, not every tick
                if (nowTick % 5 === 0) {
                    const remaining = Math.ceil(remainingTicks / 20);
                    abSet(player, 
                        tp.moveCheck !== false
                            ? `§eТелепортирую через: §c${remaining}s §8(Не двигайся)`
                            : `§eТелепортирую через: §c${remaining}s`
                    );
                }
            } else {
                let dest = CUSTOM_TP_COORDS;
                if (tp.actionType === "tp_place" && tp.customCoords) {
                    dest = tp.customCoords;
                } else if (tp.actionType === "tp_other") {
                    const base = OTHER_TP_POINTS[Math.floor(Math.random() * OTHER_TP_POINTS.length)];
                    dest = {
                        x: base.x + (Math.random() * 20 - 10),
                        y: base.y,
                        z: base.z + (Math.random() * 20 - 10)
                    };
                }
                player.teleport(dest, { dimension: tp.targetDim });
                abSet(player, "§aУспешно телепортирован!");
                activeTeleports.delete(mapKey);
            }
        } catch (e) {
            try { player.sendMessage("§cОшибка телепортации."); } catch (e2) {}
            activeTeleports.delete(mapKey);
        }
    }
}

function applyHeldEffects() {
    for (const player of world.getAllPlayers()) {
        try {
            const mainhandItem = player.getComponent("equippable")?.getEquipment(EquipmentSlot.Mainhand);
            const id = getItemIdFromStack(mainhandItem);
            if (!id) continue;

            const data = getCustomItemConfig(id);
            if (!data || !data.effect || !String(data.effect).trim()) continue;

            const effects = String(data.effect).split(",").map((s) => s.trim().toLowerCase().replace(/^minecraft:/, "")).filter(Boolean);
            const levels = String(data.effectLvl || "1").split(",").map((s) => parseInt(s.trim()) || 1);

            effects.forEach((effectName, i) => {
                const level = levels[i] !== undefined ? levels[i] : levels[levels.length - 1];
                try {
                    player.addEffect(effectName, 60, { amplifier: Math.max(0, level - 1), showParticles: false });
                } catch (e) {
                    notifyOwnersOnce(`§c[Held Effects] Unknown/invalid effect "${effectName}" on item ID ${id}`);
                }
            });
        } catch (e) {}
    }
}

function runAutoGive() {
    const idsStr = world.getDynamicProperty(SK.autoGive);
    if (!idsStr) return;

    const ids = String(idsStr).split(",").map((s) => s.trim()).filter(Boolean);
    for (const id of ids) {
        if (!getCustomItemConfig(id)) continue;
        for (const player of world.getAllPlayers()) {
            try {
                if (!isAlive(player)) continue;
                // dropLeftover = false: a full inventory must NOT spawn a new item on the ground every 10 seconds
                if (!hasCustomItem(player, id)) giveCustomItemToPlayer(player, id, true, false);
            } catch (e) {}
        }
    }
}

let tickCounter = 0;
const closedState = new Map();
let netherAllowed = true;
let endAllowed = true;

function isDimClosed(id) {
    return (id === "minecraft:the_nether" && !netherAllowed) || (id === "minecraft:the_end" && !endAllowed);
}

function sendToWorldSpawn(p) {
    const dim = world.getDimension("overworld");
    const s = world.getDefaultSpawnLocation();
    let y = s.y;
    let ok = false;
    try {
        const top = dim.getTopmostBlock({ x: s.x, z: s.z });
        if (top) { y = top.location.y + 1; ok = true; }
    } catch (e) {}
    p.teleport({ x: s.x + 0.5, y, z: s.z + 0.5 }, { dimension: dim });
    if (!ok) { try { p.addEffect("slow_falling", 400, { showParticles: false }); } catch (e) {} }
}

function sendToPlayerSpawn(p) {
    const sp = p.getSpawnPoint();
    if (sp && !isDimClosed(sp.dimension.id)) {
        p.teleport({ x: sp.x + 0.5, y: sp.y + 1, z: sp.z + 0.5 }, { dimension: sp.dimension });
    } else {
        sendToWorldSpawn(p);
    }
}

// updates the cached settings and removes Nether portal blocks while the Nether is closed
function enforceDimensions() {
    netherAllowed = getSetting(SK.allowNether, true) === true;
    endAllowed = getSetting(SK.allowEnd, true) === true;
    if (netherAllowed) return;

    for (const p of world.getAllPlayers()) {
        try {
            const id = p.dimension.id;
            if (id === "minecraft:overworld" || id === "minecraft:the_nether") {
                try { p.runCommand("fill ~-4 ~-4 ~-4 ~4 ~4 ~4 air replace portal"); } catch (e) {}
            }
        } catch (e) {}
    }
}

// runs every tick: handles players who are inside a closed dimension
function handleClosedDimensions() {
    for (const p of world.getAllPlayers()) {
        try {
            const id = p.dimension.id;
            if (!isDimClosed(id)) { closedState.delete(p.id); continue; }

            const name = id === "minecraft:the_nether" ? "Nether" : "End";
            let st = closedState.get(p.id);
            if (!st) {
                st = { start: tickCounter };
                closedState.set(p.id, st);
                p.sendMessage(`§eYou're in the ${name} that is closed. §fSneak§e = teleport to the world spawn point, §fJump§e = teleport to your spawn point (bed etc.). If you choose nothing you'll be sent to your spawn point in 15 seconds.`);
            }

            const elapsed = tickCounter - st.start;
            const remaining = Math.max(0, Math.ceil((300 - elapsed) / 20));
            if (elapsed % 10 === 0) {
                abSet(p, `§cThe ${name} is closed! §fSneak: world spawn §7| §fJump: your spawn §7| §e${remaining}s`);
            }

            // ignore input for the first 2s so the client can finish loading the dimension
            if (elapsed < 40) continue;

            let target = null;
            if (p.isSneaking) target = "world";
            else if (p.isJumping || elapsed >= 300) target = "spawn";
            if (!target) continue;

            closedState.delete(p.id);
            if (target === "world") sendToWorldSpawn(p);
            else sendToPlayerSpawn(p);
            p.sendMessage("§aTeleported out of the closed dimension.");
        } catch (e) {}
    }
}
initEvents({
    showForm,
    getCustomItemConfig,
    buildCustomItem,
    openMainMenu,
    notifyOwners,
    applyPreset,
    presetList,
    openEventManager,
    openScheduleMenu,
    openScheduleForm,
    scheduleCount
});
initEventManager({ showForm, confirmDelete, isOwner, notifyOwners });
initCustomCommands({
    showForm,
    confirmDelete,
    isOwner,
    matchesToken,
    notifyOwnersOnce,
    openMainMenu,
    openCustomForm,
    getCustomForm,
    openCraftMenu,
    prefix: CHAT_PREFIX,
    scripteventCmd: SCRIPTEVENT_CMD,
    reserved: () => ADMIN_CHAT_COMMANDS
});

initCrafts({ showForm, confirmDelete, isOwner, matchesToken, notifyOwners, openMainMenu, getCustomItemConfig, buildCustomItem, getItemIdFromStack, giveStack, runSlashLine });
initHearts({ showForm, isOwner, matchesToken, notifyOwners, openMainMenu, getCustomItemConfig, buildCustomItem, getItemIdFromStack, giveStack, runSlashLine });
initJavaMechanics({ showForm, isOwner, matchesToken, openMainMenu });
initSavedEntities({ showForm, confirmDelete, isOwner, matchesToken, notifyOwners, openMainMenu, runSlashLine });
// Structures are part of the Regions menu now: its "Back" button returns there
initStructures({ showForm, confirmDelete, isOwner, notifyOwners, openMainMenu: openRegionsMenu, getCustomItemConfig, buildCustomItem });
initEnchants();
initFairPvp({ showForm, isOwner, matchesToken, notifyOwnersOnce, openMainMenu, runSlashLine, enchantTotal: totalLevel });
initRtp({ showForm, confirmDelete, isOwner, matchesToken, notifyOwnersOnce, openMainMenu, runSlashLine, openCustomForm, getCustomForm, openCraftMenu });
initAutoMine({ showForm, confirmDelete, isOwner, notifyOwners, openMainMenu, runSlashLine });
initRegions({ showForm, confirmDelete, isOwner, matchesToken, openMainMenu, giveStack, runSlashLine, notifyOwnersOnce, openStructuresMenu });
initShop({ formatPlaceholders, showForm, confirmDelete, isOwner, matchesToken, notifyOwnersOnce, openMainMenu, runSlashLine, getCustomItemConfig, buildCustomItem, getItemIdFromStack, giveStack, openCustomForm, getCustomForm });
initAntiCheat({ showForm, isOwner, openMainMenu, notifyOwners, kickPlayer });
initHelp({ showForm, openMainMenu, chatPrefix: CHAT_PREFIX, scripteventCmd: SCRIPTEVENT_CMD, scripteventHelp: SCRIPTEVENT_HELP, ownerTag: OWNER_TAG });
setSlashHook(rtpSlash); // "rtp ..." also works inside custom commands

system.runInterval(() => {
    tickCounter++;
    processTeleports();
    if (tickCounter % 20 === 0) applyHeldEffects();
	if (tickCounter % 20 === 0) runAutoBroadcast();
	if (tickCounter % 5 === 0) enforceDimensions();
	handleClosedDimensions();
    if (tickCounter % 200 === 0) runAutoGive();
});

// ───────────────────────── ADMINISTRATION (BAN / KICK) ─────────────────────────
const ADMIN_CHAT_COMMANDS = ["ban", "kick", "unban", "mute", "unmute"];
const BANS_KEY = "admin_bans";
// m = minutes, M or mo = months (30 days)
const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000, mo: 2592000000, y: 31536000000 };
let bansCache = null;

function isAdmin(player) {
    return player.hasTag(OWNER_TAG);
}

// ── attempt alerts: tell admins when a muted player tries to chat or a banned player tries to join ──
const ALERTS_KEY = "admin_attempt_alerts";
let attemptAlerts = true; // memory copy, because before-events can't read properties
system.run(() => { attemptAlerts = world.getDynamicProperty(ALERTS_KEY) !== false; });
const alertSeen = new Map(); // "type|name" -> tick, stops repeat spam

function alertAdmins(type, name, text) {
    if (!attemptAlerts) return;
    const key = `${type}|${name}`;
    const last = alertSeen.get(key);
    if (type === "ban" && last !== undefined && system.currentTick - last < 200) return;
    alertSeen.set(key, system.currentTick);
    for (const p of world.getAllPlayers()) {
        if (!isAdmin(p)) continue;
        try { p.sendMessage(text); } catch (e) {}
    }
}

function loadBans() {
    if (bansCache) return bansCache;
    try { bansCache = JSON.parse(world.getDynamicProperty(BANS_KEY) || "[]"); } catch (e) { bansCache = []; }
    return bansCache;
}

function saveBans() {
    world.setDynamicProperty(BANS_KEY, JSON.stringify(loadBans()));
}

function purgeExpiredBans() {
    const now = Date.now();
    const before = loadBans().length;
    bansCache = loadBans().filter((b) => !b.expires || b.expires > now);
    if (bansCache.length !== before) saveBans();
}

function parseDuration(str) {
    const m = /^(\d+)([a-zA-Z]+)$/.exec(String(str).trim());
    if (!m) return null;
    const n = parseInt(m[1]);
    const key = m[2] === "M" ? "mo" : m[2].toLowerCase();
    const unit = UNIT_MS[key];
    return unit && n > 0 ? n * unit : null;
}

function formatDuration(ms) {
    let s = Math.ceil(ms / 1000);
    if (s <= 0) return "0s";
    const units = [["y", 31536000], ["mo", 2592000], ["w", 604800], ["d", 86400], ["h", 3600], ["m", 60], ["s", 1]];
    const parts = [];
    for (const [name, sec] of units) {
        if (s >= sec) {
            const c = Math.floor(s / sec);
            s -= c * sec;
            parts.push(c + name);
            if (parts.length === 2) break;
        }
    }
    return parts.join(" ");
}

function banMessage(ban) {
    const left = ban.expires ? formatDuration(ban.expires - Date.now()) : "Permanent";
    return `§cBanned: §f${String(ban.reason).replace(/[\r\n]+/g, " ")} §7| §eTime left: ${left}`;
}

function kickPlayer(player, reason) {
    const msg = String(reason || "Kicked").replace(/[\r\n]+/g, " ");
    try { player.runCommand(`kick "${player.name}" ${msg}`); return true; } catch (e) {}
    try { world.getDimension("overworld").runCommand(`kick "${player.name}" ${msg}`); return true; } catch (e) {}
    notifyOwnersOnce(`§c[Admin] Could not kick ${player.name}`);
    return false;
}

function performBan(admin, target, reason, durationMs) {
    if (!target) { admin.sendMessage("§cNo target given."); return false; }
    const online = world.getAllPlayers().filter((p) => matchesToken(p, target));
    if (matchesToken(admin, target) || online.some((p) => isAdmin(p))) {
        admin.sendMessage("§cYou can't ban yourself or another owner.");
        return false;
    }

    const bans = loadBans();
    const ban = {
        target,
        reason,
        by: admin.name,
        created: Date.now(),
        expires: durationMs ? Date.now() + durationMs : 0
    };
    const idx = bans.findIndex((b) => b.target.toLowerCase() === target.toLowerCase());
    if (idx !== -1) bans[idx] = ban; else bans.push(ban);
    saveBans();

    for (const p of online) kickPlayer(p, banMessage(ban));
    notifyOwners(`§c[Admin] §e${admin.name}§c banned §e${target}§c: ${reason} §7(${durationMs ? formatDuration(durationMs) : "permanent"})`);
    return true;
}

function performKick(admin, target, reason) {
    const online = world.getAllPlayers().filter((p) => matchesToken(p, target));
    if (online.length === 0) {
        admin.sendMessage(`§cNo online player with name/tag "${target}".`);
        return;
    }
    let kicked = 0;
    for (const p of online) {
        if (isAdmin(p)) { admin.sendMessage(`§cSkipped ${p.name} (owner).`); continue; }
        if (kickPlayer(p, `§cKicked: §f${reason}`)) kicked++;
    }
    if (kicked > 0) notifyOwners(`§c[Admin] §e${admin.name}§c kicked §e${target}§c: ${reason}`);
}

function performUnban(admin, target) {
    const before = loadBans().length;
    bansCache = loadBans().filter((b) => b.target.toLowerCase() !== target.toLowerCase());
    if (bansCache.length === before) {
        admin.sendMessage(`§cNo ban found for "${target}".`);
        return false;
    }
    saveBans();
    notifyOwners(`§a[Admin] §e${admin.name}§a unbanned §e${target}`);
    return true;
}

// first word (or "quoted words") = target, the rest = arguments
function splitTarget(args) {
    const a = String(args || "").trim();
    if (a.startsWith('"')) {
        const end = a.indexOf('"', 1);
        if (end > 0) return [a.slice(1, end), a.slice(end + 1).trim()];
    }
    const i = a.indexOf(" ");
    return i === -1 ? [a, ""] : [a.slice(0, i), a.slice(i + 1).trim()];
}

function runAdminCommand(sender, cmd, args) {
    if (!isAdmin(sender)) { sender.sendMessage("§cYou don't have permission to use this command."); return; }

    const [target, rest] = splitTarget(args);
	   if (cmd === "mute" || cmd === "unmute") { runMuteCommand(sender, cmd, target, rest); return; }

    if (cmd === "unban") {
        if (!target) { sender.sendMessage(`§eUsage: ${CHAT_PREFIX}unban <nick/tag>`); return; }
        performUnban(sender, target);
    } else if (cmd === "kick") {
        if (!target) { sender.sendMessage(`§eUsage: ${CHAT_PREFIX}kick <nick/tag> <reason>`); return; }
        performKick(sender, target, rest || "No reason");
    } else if (cmd === "ban") {
        if (!target) { sender.sendMessage(`§eUsage: ${CHAT_PREFIX}ban <nick/tag> <reason> <time: 1s 1m 1h 1d 1w 1M 1y>`); return; }
        const tokens = rest ? rest.split(/\s+/) : [];
        let duration = 0;
        const last = tokens[tokens.length - 1];
        if (last && /^\d+[a-zA-Z]+$/.test(last)) {
            duration = parseDuration(last);
            if (!duration) { sender.sendMessage(`§cInvalid time "${last}". Use s, m, h, d, w, M (month) or y, e.g. 30m.`); return; }
            tokens.pop();
        }
        performBan(sender, target, tokens.join(" ") || "No reason", duration);
    }
}

function handleAdminChat(sender, msg) {
    const rest = msg.slice(CHAT_PREFIX.length).trim();
    const sp = rest.indexOf(" ");
    const cmd = (sp === -1 ? rest : rest.slice(0, sp)).toLowerCase();
    const args = sp === -1 ? "" : rest.slice(sp + 1);
    runAdminCommand(sender, cmd, args);
}

// fallback if chat commands are unavailable: /scriptevent adm:ban Player Cheating 1d
function handleAdminScriptEvent(sender, event) {
    if (event.id === "adm:menu") { openAdminMenu(sender); return; }
    runAdminCommand(sender, event.id.slice(4).toLowerCase(), event.message || "");
}

// ───────────── ADMIN UI ─────────────
async function openAdminMenu(player) {
    if (!isAdmin(player)) { player.sendMessage("§cYou don't have permission."); return; }
    purgeExpiredBans();

    const res = await showForm(
        new ActionFormData()
            .title("Administration")
            .body(`Active bans: ${loadBans().length}\nAlerts for muted chat / banned joins: ${attemptAlerts ? "ON" : "OFF"}\nChat: ${CHAT_PREFIX}ban, ${CHAT_PREFIX}kick, ${CHAT_PREFIX}unban`)
            .button("Ban Player")
            .button("Kick Player")
            .button("Manage Bans")
			.button("Mute Player")
            .button("Manage Mutes")
            .button(`Attempt alerts: ${attemptAlerts ? "§aON" : "§cOFF"}`)
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) openBanForm(player);
    else if (res.selection === 1) openKickForm(player);
    else if (res.selection === 2) openBanList(player);
    else if (res.selection === 3) openMuteForm(player);
    else if (res.selection === 4) openMuteList(player);
    else if (res.selection === 5) {
        attemptAlerts = !attemptAlerts;
        world.setDynamicProperty(ALERTS_KEY, attemptAlerts);
        player.sendMessage(`§eAttempt alerts (muted chat / banned joins): ${attemptAlerts ? "§aON" : "§cOFF"}`);
        openAdminMenu(player);
    } else openMainMenu(player);
}

async function openBanForm(player) {
    const online = world.getAllPlayers().map((p) => p.name);
    const res = await showForm(
        new ModalFormData()
            .title("Ban Player")
            .dropdown("Online player", ["-- type nick/tag below --", ...online], 0)
            .textField("Nick or tag (used if no player is selected above)", "Player1 or cheaters", "")
            .textField("Reason", "Cheating", "")
            .textField("Time (1s, 1m, 1h, 1d, 1w, 1M, 1y) - empty = permanent", "1d", ""),
        player
    );
    if (res.canceled) return openAdminMenu(player);

    const [idx, typed, reason, time] = res.formValues;
    const target = idx > 0 ? online[idx - 1] : typed.trim();
    if (!target) { player.sendMessage("§cSelect a player or type a nick/tag."); return openBanForm(player); }

    let duration = 0;
    const t = time.trim();
    if (t && !/^(perm|permanent|forever)$/i.test(t)) {
        duration = parseDuration(t);
        if (!duration) { player.sendMessage(`§cInvalid time "${t}".`); return openBanForm(player); }
    }
    performBan(player, target, reason.trim() || "No reason", duration);
    openAdminMenu(player);
}

async function openKickForm(player) {
    const online = world.getAllPlayers().map((p) => p.name);
    const res = await showForm(
        new ModalFormData()
            .title("Kick Player")
            .dropdown("Online player", ["-- type nick/tag below --", ...online], 0)
            .textField("Nick or tag (used if no player is selected above)", "Player1 or tag", "")
            .textField("Reason", "AFK", ""),
        player
    );
    if (res.canceled) return openAdminMenu(player);

    const [idx, typed, reason] = res.formValues;
    const target = idx > 0 ? online[idx - 1] : typed.trim();
    if (!target) { player.sendMessage("§cSelect a player or type a nick/tag."); return openKickForm(player); }

    performKick(player, target, reason.trim() || "No reason");
    openAdminMenu(player);
}

async function openBanList(player) {
    purgeExpiredBans();
    const bans = loadBans();

    const form = new ActionFormData().title("Manage Bans").body(bans.length ? "Select a ban:" : "No active bans.");
    for (const b of bans) {
        form.button(`${b.target}\n§8${b.expires ? formatDuration(b.expires - Date.now()) + " left" : "permanent"}`);
    }
    form.button("<- Back");

    const res = await showForm(form, player);
    if (res.canceled) return;
    if (res.selection === bans.length) return openAdminMenu(player);

    const b = bans[res.selection];
    if (b) openBanDetails(player, b.target);
}

async function openBanDetails(player, target) {
    const ban = loadBans().find((b) => b.target.toLowerCase() === target.toLowerCase());
    if (!ban) return openBanList(player);

    const left = ban.expires ? formatDuration(ban.expires - Date.now()) : "Permanent";
    const res = await showForm(
        new ActionFormData()
            .title(`Ban: ${ban.target}`)
            .body(`Reason: §f${ban.reason}\n§rBy: §e${ban.by}\n§rCreated: §7${new Date(ban.created).toLocaleString()}\n§rTime left: §e${left}`)
            .button("§aUnban")
            .button("Reduce time")
            .button("Set new time (from now)")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) {
        if (!(await confirmDelete(player, `ban "${ban.target}"`))) return openBanDetails(player, target);
        performUnban(player, ban.target);
        return openBanList(player);
    }

    if (res.selection === 1) {
        if (!ban.expires) {
            player.sendMessage("§cThis ban is permanent. Use 'Set new time' instead.");
            return openBanDetails(player, target);
        }
        const r = await showForm(
            new ModalFormData().title("Reduce time").textField("Reduce by (e.g. 30m, 1h, 2d)", "1h", ""),
            player
        );
        if (r.canceled) return openBanDetails(player, target);

        const ms = parseDuration(r.formValues[0]);
        if (!ms) { player.sendMessage("§cInvalid time."); return openBanDetails(player, target); }

        if (ban.expires - ms <= Date.now()) {
            if (!(await confirmDelete(player, `ban "${ban.target}" (this reduction ends it)`))) return openBanDetails(player, target);
            performUnban(player, ban.target);
            return openBanList(player);
        }
        ban.expires -= ms;
        saveBans();
        notifyOwners(`§e[Admin] §e${player.name}§e shortened the ban of §e${ban.target}§e. Left: ${formatDuration(ban.expires - Date.now())}`);
        return openBanDetails(player, target);
    }

    if (res.selection === 2) {
        const r = await showForm(
            new ModalFormData().title("Set new time").textField("New time from now (e.g. 1d) or 'perm'", "1d", ""),
            player
        );
        if (r.canceled) return openBanDetails(player, target);

        const t = r.formValues[0].trim();
        if (/^(perm|permanent|forever)$/i.test(t)) {
            ban.expires = 0;
        } else {
            const ms = parseDuration(t);
            if (!ms) { player.sendMessage("§cInvalid time."); return openBanDetails(player, target); }
            ban.expires = Date.now() + ms;
        }
        saveBans();
        notifyOwners(`§e[Admin] §e${player.name}§e changed the ban time of §e${ban.target}§e. Left: ${ban.expires ? formatDuration(ban.expires - Date.now()) : "permanent"}`);
        return openBanDetails(player, target);
    }

    openBanList(player);
}

// ───────────── ENFORCEMENT ─────────────
function enforceBans() {
    purgeExpiredBans();
    const bans = loadBans();
    if (bans.length === 0) return;

    for (const p of world.getAllPlayers()) {
        try {
            if (isAdmin(p)) continue; // owners can never be locked out
            const ban = bans.find((b) => matchesToken(p, b.target));
            if (ban) {
                kickPlayer(p, banMessage(ban));
                alertAdmins("ban", p.name, `§c[Banned] §f${p.name} §7tried to join (ban: §f${String(ban.reason).replace(/[\r\n]+/g, " ")}§7).`);
            }
        } catch (e) {}
    }
}

system.runInterval(enforceBans, 20);

world.afterEvents.playerSpawn.subscribe((ev) => {
    if (ev.initialSpawn) system.runTimeout(enforceBans, 20);
});

// ───────────────────────── MUTE ─────────────────────────
const MUTES_KEY = "admin_mutes";
let mutesCache = null;

function loadMutes() {
    if (mutesCache) return mutesCache;
    try { mutesCache = JSON.parse(world.getDynamicProperty(MUTES_KEY) || "[]"); } catch (e) { mutesCache = []; }
    return mutesCache;
}

function saveMutes() {
    world.setDynamicProperty(MUTES_KEY, JSON.stringify(loadMutes()));
}

function purgeExpiredMutes() {
    const now = Date.now();
    const before = loadMutes().length;
    mutesCache = loadMutes().filter((m) => !m.expires || m.expires > now);
    if (mutesCache.length !== before) saveMutes();
}

// uses only the cache (safe to call inside the chat before-event)
function findMute(player) {
    if (!mutesCache) return null;
    const now = Date.now();
    return mutesCache.find((m) => (!m.expires || m.expires > now) && matchesToken(player, m.target)) || null;
}

function isMutedCached(player) {
    return !isAdmin(player) && !!findMute(player);
}

function muteMessage(player) {
    const m = findMute(player);
    if (!m) return "§cYou are muted.";
    const left = m.expires ? formatDuration(m.expires - Date.now()) : "Permanent";
    return `§cYou are muted: §f${m.reason} §7| §eTime left: ${left}`;
}

function performMute(admin, target, reason, durationMs) {
    if (!target) { admin.sendMessage("§cNo target given."); return false; }
    const online = world.getAllPlayers().filter((p) => matchesToken(p, target));
    if (matchesToken(admin, target) || online.some((p) => isAdmin(p))) {
        admin.sendMessage("§cYou can't mute yourself or another owner.");
        return false;
    }

    const mutes = loadMutes();
    const mute = {
        target,
        reason,
        by: admin.name,
        created: Date.now(),
        expires: durationMs ? Date.now() + durationMs : 0
    };
    const idx = mutes.findIndex((m) => m.target.toLowerCase() === target.toLowerCase());
    if (idx !== -1) mutes[idx] = mute; else mutes.push(mute);
    saveMutes();

    for (const p of online) {
        try { p.sendMessage(`§cYou have been muted: §f${reason} §7| §eTime: ${durationMs ? formatDuration(durationMs) : "Permanent"}`); } catch (e) {}
    }
    notifyOwners(`§c[Admin] §e${admin.name}§c muted §e${target}§c: ${reason} §7(${durationMs ? formatDuration(durationMs) : "permanent"})`);
    return true;
}

function performUnmute(admin, target) {
    const before = loadMutes().length;
    mutesCache = loadMutes().filter((m) => m.target.toLowerCase() !== target.toLowerCase());
    if (mutesCache.length === before) {
        admin.sendMessage(`§cNo mute found for "${target}".`);
        return false;
    }
    saveMutes();
    for (const p of world.getAllPlayers()) {
        try { if (matchesToken(p, target)) p.sendMessage("§aYou have been unmuted."); } catch (e) {}
    }
    notifyOwners(`§a[Admin] §e${admin.name}§a unmuted §e${target}`);
    return true;
}

function runMuteCommand(sender, cmd, target, rest) {
    if (cmd === "unmute") {
        if (!target) { sender.sendMessage(`§eUsage: ${CHAT_PREFIX}unmute <nick/tag>`); return; }
        performUnmute(sender, target);
        return;
    }

    if (!target) { sender.sendMessage(`§eUsage: ${CHAT_PREFIX}mute <nick/tag> <reason> <time: 1s 1m 1h 1d 1w 1M 1y>`); return; }
    const tokens = rest ? rest.split(/\s+/) : [];
    let duration = 0;
    const last = tokens[tokens.length - 1];
    if (last && /^\d+[a-zA-Z]+$/.test(last)) {
        duration = parseDuration(last);
        if (!duration) { sender.sendMessage(`§cInvalid time "${last}". Use s, m, h, d, w, M (month) or y, e.g. 30m.`); return; }
        tokens.pop();
    }
    performMute(sender, target, tokens.join(" ") || "No reason", duration);
}

// ───────────── MUTE UI ─────────────
async function openMuteForm(player) {
    const online = world.getAllPlayers().map((p) => p.name);
    const res = await showForm(
        new ModalFormData()
            .title("Mute Player")
            .dropdown("Online player", ["-- type nick/tag below --", ...online], 0)
            .textField("Nick or tag (used if no player is selected above)", "Player1 or tag", "")
            .textField("Reason", "Spam", "")
            .textField("Time (1s, 1m, 1h, 1d, 1w, 1M, 1y) - empty = permanent", "30m", ""),
        player
    );
    if (res.canceled) return openAdminMenu(player);

    const [idx, typed, reason, time] = res.formValues;
    const target = idx > 0 ? online[idx - 1] : typed.trim();
    if (!target) { player.sendMessage("§cSelect a player or type a nick/tag."); return openMuteForm(player); }

    let duration = 0;
    const t = time.trim();
    if (t && !/^(perm|permanent|forever)$/i.test(t)) {
        duration = parseDuration(t);
        if (!duration) { player.sendMessage(`§cInvalid time "${t}".`); return openMuteForm(player); }
    }
    performMute(player, target, reason.trim() || "No reason", duration);
    openAdminMenu(player);
}

async function openMuteList(player) {
    purgeExpiredMutes();
    const mutes = loadMutes();

    const form = new ActionFormData().title("Manage Mutes").body(mutes.length ? "Select a mute:" : "No active mutes.");
    for (const m of mutes) {
        form.button(`${m.target}\n§8${m.expires ? formatDuration(m.expires - Date.now()) + " left" : "permanent"}`);
    }
    form.button("<- Back");

    const res = await showForm(form, player);
    if (res.canceled) return;
    if (res.selection === mutes.length) return openAdminMenu(player);

    const m = mutes[res.selection];
    if (m) openMuteDetails(player, m.target);
}

async function openMuteDetails(player, target) {
    const mute = loadMutes().find((m) => m.target.toLowerCase() === target.toLowerCase());
    if (!mute) return openMuteList(player);

    const left = mute.expires ? formatDuration(mute.expires - Date.now()) : "Permanent";
    const res = await showForm(
        new ActionFormData()
            .title(`Mute: ${mute.target}`)
            .body(`Reason: §f${mute.reason}\n§rBy: §e${mute.by}\n§rCreated: §7${new Date(mute.created).toLocaleString()}\n§rTime left: §e${left}`)
            .button("§aUnmute")
            .button("Reduce time")
            .button("Set new time (from now)")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) {
        if (!(await confirmDelete(player, `mute "${mute.target}"`))) return openMuteDetails(player, target);
        performUnmute(player, mute.target);
        return openMuteList(player);
    }

    if (res.selection === 1) {
        if (!mute.expires) {
            player.sendMessage("§cThis mute is permanent. Use 'Set new time' instead.");
            return openMuteDetails(player, target);
        }
        const r = await showForm(
            new ModalFormData().title("Reduce time").textField("Reduce by (e.g. 30m, 1h, 2d)", "10m", ""),
            player
        );
        if (r.canceled) return openMuteDetails(player, target);

        const ms = parseDuration(r.formValues[0]);
        if (!ms) { player.sendMessage("§cInvalid time."); return openMuteDetails(player, target); }

        if (mute.expires - ms <= Date.now()) {
            if (!(await confirmDelete(player, `mute "${mute.target}" (this reduction ends it)`))) return openMuteDetails(player, target);
            performUnmute(player, mute.target);
            return openMuteList(player);
        }
        mute.expires -= ms;
        saveMutes();
        notifyOwners(`§e[Admin] §e${player.name}§e shortened the mute of §e${mute.target}§e. Left: ${formatDuration(mute.expires - Date.now())}`);
        return openMuteDetails(player, target);
    }

    if (res.selection === 2) {
        const r = await showForm(
            new ModalFormData().title("Set new time").textField("New time from now (e.g. 1d) or 'perm'", "1h", ""),
            player
        );
        if (r.canceled) return openMuteDetails(player, target);

        const t = r.formValues[0].trim();
        if (/^(perm|permanent|forever)$/i.test(t)) {
            mute.expires = 0;
        } else {
            const ms = parseDuration(t);
            if (!ms) { player.sendMessage("§cInvalid time."); return openMuteDetails(player, target); }
            mute.expires = Date.now() + ms;
        }
        saveMutes();
        notifyOwners(`§e[Admin] §e${player.name}§e changed the mute time of §e${mute.target}§e. Left: ${mute.expires ? formatDuration(mute.expires - Date.now()) : "permanent"}`);
        return openMuteDetails(player, target);
    }

    openMuteList(player);
}

system.run(() => loadMutes());
system.runInterval(purgeExpiredMutes, 200);
