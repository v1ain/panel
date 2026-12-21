import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { setBar, num, list, sleep, getDim, dimKeyOf, DIM_KEYS, DIM_LABELS, parseBox, makeBox, boxText, fillText, idMatcher } from "./core.js";
import { PLACEHOLDER_HELP as EVENT_PLACEHOLDERS } from "./events.js";
import { PLACEHOLDERS as MINE_PLACEHOLDERS, isInsideRegion, insideZone } from "./world.js";

// ═════════════════ PART: customcmds ═════════════════
const abSet = (p, t) => setBar(p, "cmd", t, 4);

let customcmds_deps = null;
const customcmds_KEY = "custom_slash_"; // same key as the old system, so old commands keep working
const NAME_RE = /^[a-z0-9_]+$/;
const NUMERIC_FIELDS = [["cooldown", "Cooldown"], ["warmup", "Warm-up"], ["maxMove", "Move limit"], ["minArgs", "Required arguments"]];

let cache = new Map();      // name or alias -> command
const customcmds_lastUse = new Map();  // "playerId|name" -> tick
const warmups = new Map();  // playerId -> pending command

// ───────────── helpers ─────────────
function positive(v) {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
function words(str) {
    return String(str || "").toLowerCase().split(/[,;\s]+/).filter(Boolean);
}
function names(str) {
    return String(str || "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
}

function normalize(raw) {
    return {
        name: raw.name,
        description: raw.description || "",
        aliases: raw.aliases || "",
		prefixes: raw.prefixes || "",
        who: raw.who !== undefined ? raw.who : (raw.ownerOnly ? "owner" : ""),
        // the old "open craft menu" toggle became a normal command line
        commands: [raw.commands || "", raw.craftMenu ? "scriptevent craft:open" : ""].filter((s) => s.trim()).join("; "),
        runAs: raw.runAs !== undefined ? raw.runAs : 1, // commands from the old system ran as the player
        formId: raw.action === "commands" ? "" : (raw.formId || ""),
        cooldown: raw.cooldown || "",
        warmup: raw.warmup || "",
        maxMove: raw.maxMove || "",
        minArgs: raw.minArgs || "",
        usage: raw.usage || "",
        message: raw.message || "",
        broadcast: raw.broadcast || "",
        sound: raw.sound || ""
    };
}

function loadAll() {
    const out = [];
    for (const k of world.getDynamicPropertyIds()) {
        if (!k.startsWith(customcmds_KEY)) continue;
        try { out.push(normalize(JSON.parse(world.getDynamicProperty(k)))); } catch (e) {}
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

let prefixOrder = []; // every prefix in use, longest first

function prefixList(cmd) {
    const list = String(cmd.prefixes || "").split(/[,\s]+/).filter(Boolean);
    return list.length ? list : [customcmds_deps.prefix];
}

function rebuildCache() {
    cache = new Map();
    const used = new Set();
    for (const c of loadAll()) {
        cache.set(c.name, c);
        for (const a of words(c.aliases)) if (!cache.has(a)) cache.set(a, c);
        prefixList(c).forEach((p) => used.add(p));
    }
    prefixOrder = [...used].sort((a, b) => b.length - a.length);
}

function fill(text, player, args) {
    const l = player.location;
    return String(text)
        .replace(/\{player\}/gi, () => player.name)
        .replace(/\{args\}/gi, () => args.join(" "))
        .replace(/\{arg([1-9])\}/gi, (_, n) => args[parseInt(n) - 1] || "")
        .replace(/\{x\}/gi, () => String(Math.floor(l.x)))
        .replace(/\{y\}/gi, () => String(Math.floor(l.y)))
        .replace(/\{z\}/gi, () => String(Math.floor(l.z)));
}

// ───────────── running a command ─────────────
function execute(player, cmd, args) {
    if (cmd.message) player.sendMessage(fill(cmd.message, player, args));

    // the template is split on ";" BEFORE placeholders are filled, so arguments can never add extra commands
    for (const raw of cmd.commands.split(";")) {
        const line = fill(raw.trim(), player, args).replace(/^\//, "").trim();
        if (!line) continue;
        if (!runSlashLine(player, line, cmd.runAs === 0)) customcmds_deps.notifyOwnersOnce(`§c[Command ${cmd.name}] failed: /${line}`);
    }

    if (cmd.sound) { try { player.playSound(cmd.sound); } catch (e) {} }
    if (cmd.broadcast) world.sendMessage(fill(cmd.broadcast, player, args));
    if (cmd.formId) customcmds_deps.openCustomForm(player, cmd.formId);
}

// Runs one command written with or without "/". If the first word is one of your custom commands
// (e.g. "/spawn"), that custom command runs; otherwise it is a normal Minecraft command.
// asServer = true -> runs as the player but with server rights (works for non-ops).
let slashDepth = 0;
let slashHook = null;
export function setSlashHook(fn) { slashHook = fn; }

export function runSlashLine(player, line, asServer = false) {
    const rawLine = String(line || "").trim();
    // "!spawn" (or any prefix set for a custom command) also works in every command textbox
    const viaPrefix = rawLine.startsWith("/") ? null : matchCustomChat(rawLine);
    const text = viaPrefix !== null ? viaPrefix.trim() : rawLine.replace(/^\/+/, "").trim();
    if (!text) return false;
    const first = text.split(/\s+/)[0].toLowerCase();
    if (slashHook && !cache.has(first)) { try { if (slashHook(player, text)) return true; } catch (e) {} } // built-in commands such as rtp
    if (cache.has(first)) {
        if (slashDepth >= 3) return false; // a command calling itself in a loop
        slashDepth++;
        try { runCustomCommand(player, text); } finally { slashDepth--; }
        return true;
    }
    try {
        if (asServer) player.dimension.runCommand(`execute as @a[name="${player.name}"] at @s run ${text}`);
        else player.runCommand(text);
        return true;
    } catch (e) {
        return false;
    }
}

function finish(player, cmd, args) {
    customcmds_lastUse.set(`${player.id}|${cmd.name}`, system.currentTick);
    execute(player, cmd, args);
}

export function isCustomCommand(name) {
    return cache.has(String(name).toLowerCase());
}


// chat check for the before-event: returns the text after the prefix, or null (memory only, no property reads)
export function matchCustomChat(msg) {
    for (const p of prefixOrder) {
        if (!msg.startsWith(p)) continue;
        const rest = msg.slice(p.length);
        const cmd = cache.get((rest.split(/\s+/)[0] || "").toLowerCase());
        if (cmd && prefixList(cmd).includes(p)) return rest;
    }
    return null;
}

// text = everything after the prefix, e.g. "spawn arg1 arg2"
export function runCustomCommand(player, text) {
    const tokens = String(text).trim().split(/\s+/);
    const cmd = cache.get((tokens.shift() || "").toLowerCase());
    if (!cmd) { player.sendMessage("§cНеизвестная команда."); return; }

    // "@" is stripped from arguments so players can't inject selectors into your commands
    const args = tokens.map((t) => t.replace(/[@\r\n]/g, "")).filter(Boolean);
    const owner = customcmds_deps.isOwner(player);

    const who = names(cmd.who);
    if (!owner && who.length && !who.some((t) => customcmds_deps.matchesToken(player, t))) {
        player.sendMessage("§cВы не можете выполнить эту команду.");
        return;
    }

    const min = Math.floor(positive(cmd.minArgs));
    if (args.length < min) {
        const auto = `${prefixList(cmd)[0]}${cmd.name} ` + Array.from({ length: min }, (_, i) => `<arg${i + 1}>`).join(" ");
        player.sendMessage(`§eUsage: ${cmd.usage || auto}`);
        return;
    }

    const cdTicks = Math.round(positive(cmd.cooldown) * 20);
    if (!owner && cdTicks > 0) {
        const last = customcmds_lastUse.get(`${player.id}|${cmd.name}`);
        if (last !== undefined && system.currentTick - last < cdTicks) {
            player.sendMessage(`§c§lПодожди ${((cdTicks - (system.currentTick - last)) / 20).toFixed(1)}с прежде чем использовать это.`);
            return;
        }
    }

    const warmTicks = Math.round(positive(cmd.warmup) * 20);
    if (warmTicks > 0) {
        if (warmups.has(player.id)) { player.sendMessage("§cУ тебя есть другая ожидаемая команда."); return; }
        const l = player.location;
        const maxMove = positive(cmd.maxMove);
        warmups.set(player.id, {
            cmd, args, maxMove,
            dimId: player.dimension.id, x: l.x, y: l.y, z: l.z,
            endTick: system.currentTick + warmTicks
        });
        player.sendMessage(`§e§lТелепортирую через ${positive(cmd.warmup)}c${maxMove ? `. Не двигайся больше ${maxMove} блоков!` : "."}`);
        return;
    }

    finish(player, cmd, args);
}

function tickWarmups() {
    if (warmups.size === 0) return;
    const now = system.currentTick;
    const players = world.getAllPlayers();

    for (const [id, w] of [...warmups]) {
        const p = players.find((x) => x.id === id);
        if (!p) { warmups.delete(id); continue; }
        try {
            const l = p.location;
            if (w.maxMove > 0 && (p.dimension.id !== w.dimId || Math.hypot(l.x - w.x, l.y - w.y, l.z - w.z) > w.maxMove)) {
                warmups.delete(id);
                abSet(p, "§cОтмена: ты двинулся.");
                continue;
            }
            const left = w.endTick - now;
            if (left > 0) {
                if (now % 10 === 0) abSet(p, `§e${w.cmd.name}: §c${Math.ceil(left / 20)}s`);
                continue;
            }
            warmups.delete(id);
            finish(p, w.cmd, w.args);
        } catch (e) {
            warmups.delete(id);
        }
    }
}

// ───────────── creator UI ─────────────
export async function openCommandsCreator(player) {
    const list = loadAll();
    const form = new ActionFormData()
        .title("Custom Commands")
        .body(`Default prefix: ${customcmds_deps.prefix} | /scriptevent ${customcmds_deps.scripteventCmd}:name\nPlaceholders: {player} {arg1}..{arg9} {args} {x} {y} {z}`)
        .button("§a+ Create New Command");
    for (const c of list) {
        form.button(`${c.name}\n§8${names(c.who).length ? "tags: " + c.who : "everyone"}${c.cooldown ? " | cd " + c.cooldown + "s" : ""}`);
    }
    form.button("§c<- Back");

    const res = await customcmds_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editCommand(player, null);
    if (res.selection === list.length + 1) return customcmds_deps.openMainMenu(player);

    const c = list[res.selection - 1];
    if (c) openCommandActions(player, c.name);
}

async function openCommandActions(player, name) {
    const c = loadAll().find((x) => x.name === name);
    if (!c) return openCommandsCreator(player);

    const res = await customcmds_deps.showForm(
        new ActionFormData()
            .title(`Command: ${c.name}`)
            .body(`Aliases: ${c.aliases || "none"}\nCommands: ${c.commands || "none"}\nForm: ${c.formId || "none"}`)
            .button("Edit")
            .button("Run test (as me)")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) return editCommand(player, c);
    if (res.selection === 1) { runCustomCommand(player, c.name); return; }
    if (res.selection === 2) {
        if (!(await customcmds_deps.confirmDelete(player, `command "${c.name}"`))) return openCommandActions(player, name);
        world.setDynamicProperty(customcmds_KEY + c.name, undefined);
        rebuildCache();
        player.sendMessage(`§cCommand '${c.name}' deleted.`);
    }
    openCommandsCreator(player);
}

async function editCommand(player, ex) {
    const f = (k) => (ex ? ex[k] : "");
    const res = await customcmds_deps.showForm(
        new ModalFormData()
            .title(ex ? "Edit Command" : "New Command")
            .textField("Command name (lowercase letters, numbers, _)", "spawn", f("name"))
            .textField("Aliases, comma-separated. Empty = none", "s, hub", f("aliases"))
			.textField("Chat prefixes: symbols, comma-separated (players type e.g. -spawn). Empty = default (!)", "!, -, ., #", f("prefixes"))
            .textField("Description. Empty = none", "Teleport to spawn", f("description"))
            .textField("Who can use it: names or tags, comma-separated. Empty = everyone (owners always can)", "vip,helper", f("who"))
            .textField("Commands separated by ';', write them with / if you like, other custom commands work too ({player} {arg1}..{arg9} {args} {x} {y} {z}). Craft menu: scriptevent craft:open", "tp \"{player}\" 0 64 0; say {player} went to spawn", f("commands"))
            .dropdown("Run commands as", ["Server (works for non-ops, @s = the player)", "The player itself"], ex ? ex.runAs : 0)
            .textField("Open this form ID afterwards (a form made in Form UI Creator). Empty = none", "menu", f("formId"))
            .textField("Cooldown in seconds. Empty = none (owners ignore it)", "10", f("cooldown"))
            .textField("Warm-up in seconds before it runs. Empty = instant", "5", f("warmup"))
            .textField("Cancel the warm-up if the player moves more than N blocks. Empty = never", "1", f("maxMove"))
            .textField("Required arguments. Empty = none", "1", f("minArgs"))
            .textField("Usage text when arguments are missing. Empty = automatic", "!msg <player> <text>", f("usage"))
            .textField("Message to the player. Empty = none", "§aTeleporting...", f("message"))
            .textField("Broadcast to everyone. Empty = none", "§e{player} used !spawn", f("broadcast"))
            .textField("Sound. Empty = none", "random.levelup", f("sound")),
        player
    );
    if (res.canceled) return openCommandsCreator(player);

    const [name, aliases, prefixes, description, who, commands, runAs, formId, cooldown, warmup, maxMove, minArgs, usage, message, broadcast, sound] = res.formValues;
    const fail = (msg) => player.sendMessage(`§c${msg}`);
    const clean = name.trim().toLowerCase();

    if (!NAME_RE.test(clean)) return fail("Invalid name! Use lowercase letters, numbers and _ only.");
    const aliasList = words(aliases);
    if (aliasList.some((a) => !NAME_RE.test(a))) return fail("Aliases may only contain lowercase letters, numbers and _.");
	    const prefixTokens = prefixes.split(/[,\s]+/).filter(Boolean);
    const badPrefix = prefixTokens.find((p) => !/^[^\w\s\/]{1,3}$/.test(p));
    if (badPrefix) return fail(`Invalid prefix "${badPrefix}". Use 1-3 symbols like ! - . # (letters, numbers and "/" don't work).`);

    const taken = new Set(customcmds_deps.reserved());
    for (const c of loadAll()) {
        if (ex && c.name === ex.name) continue;
        taken.add(c.name);
        words(c.aliases).forEach((a) => taken.add(a));
    }
    const clash = [clean, ...aliasList].find((n) => taken.has(n));
    if (clash) return fail(`"${clash}" is already used by another command.`);

    const nums = { cooldown, warmup, maxMove, minArgs };
    for (const [key, label] of NUMERIC_FIELDS) {
        const v = nums[key].trim();
        if (v && !(parseFloat(v) > 0)) return fail(`${label} must be a positive number (or empty).`);
    }
    if (formId.trim() && !customcmds_deps.getCustomForm(formId.trim())) player.sendMessage(`§eWarning: form "${formId.trim()}" doesn't exist yet.`);

    if (ex && ex.name !== clean) world.setDynamicProperty(customcmds_KEY + ex.name, undefined);
    world.setDynamicProperty(customcmds_KEY + clean, JSON.stringify({
        name: clean,
        description: description.trim(),
        aliases: aliasList.join(", "),
		prefixes: prefixTokens.join(", "),
        who: who.trim(),
        commands: commands.trim(),
        runAs,
        formId: formId.trim(),
        cooldown: cooldown.trim(),
        warmup: warmup.trim(),
        maxMove: maxMove.trim(),
        minArgs: minArgs.trim(),
        usage: usage.trim(),
        message: message.trim(),
        broadcast: broadcast.trim(),
        sound: sound.trim()
    }));
    rebuildCache();
    const shown = (prefixTokens.length ? prefixTokens : [customcmds_deps.prefix]).map((p) => `${p}${clean}`).join("§a, §e");
    player.sendMessage(`§aSaved! Use §e${shown}§a in chat or §e/scriptevent ${customcmds_deps.scripteventCmd}:${clean}§a.`);
    openCommandsCreator(player);
}

export function initCustomCommands(d) {
    customcmds_deps = d;
    system.run(rebuildCache);
    system.runInterval(tickWarmups, 5);
}

// ═════════════════ PART: help ═════════════════
// Help tab: every placeholder, command syntax, scriptevent and text format of the panel in one place.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server-ui API.

let help_deps = null;

const H = (t) => `§6§l${t}§r`;
const join = (lines) => lines.join("\n§r");

function pages() {
    const P = help_deps.chatPrefix, S = help_deps.scripteventCmd;
    return [
        {
            name: "Placeholders: commands and messages",
            body: () => join([
                H("Custom Commands") + " §7(commands, message, broadcast)",
                "§e{player}§f name  §e{args}§f all arguments  §e{arg1}§f..§e{arg9}§f one argument",
                "§e{x} {y} {z}§f the player's position",
                "",
                H("RTP"),
                "§7Messages and all three command boxes:",
                "§e{player} {cmd}§f trigger  §e{desc}§f description",
                "§e{old_x} {old_y} {old_z}§f position before the teleport",
                "§7After a successful teleport (success message, commands, broadcast):",
                "§e{x} {y} {z}§f new spot  §e{dim}§f dimension  §e{distance}§f blocks moved",
                "§e{attempts}§f tries used  §e{safety}§f вкл/выкл",
                "§7Failure: §e{attempts}§7  Cooldown / warm-up: §e{time}§7  Warm-up start: §e{move} {move_text}",
                "",
                H("Fair PvP") + " §7(commands, messages)",
                "§e{strong} {weak}§f names  §e{strong_score} {weak_score} {diff}§f scores",
                "§e{x} {y} {z}§f the strong player's position",
                "",
                H("Heart Steal"),
                "§7Taking / using: §e{player} {amount} {hearts}",
                "§7Kill: §e{killer} {victim} {amount} {hearts} {chance}",
                "",
                H("Shop") + " §7(button text, messages, commands)",
                "§e{player} {item} {amount} {price} {currency} {balance}",
                "§e{qty}§f how many bought at once  §e{unit_price}§f price for 1  §e{limit} {left}§f purchase limit",
                "§7Shop title / body: §e{player} {balance} {currency}",
                "",
                H("Crafts") + " §7(commands, broadcast): §e{player} {craft}",
                H("Saved Entities") + " §7(commands, broadcast): §e{player} {name}",
                "",
                H("Admin chat and Broadcast") + " §7(chat by owners, broadcast, broadcast:say, auto messages)",
                "§7Only players with the owner tag get these filled in normal chat.",
                "§e{player} {x} {y} {z} {coords} {dim}§f  position",
                "§e{health} {max_health} {level} {gamemode} {held}§f  the sender",
                "§e{online} {players}§f  players online / their names",
                "§e{time}§f Minecraft time  §e{day}§f world day  §e{real_time} {real_date}§f server clock",
                "§e{balance}§f score in \"money\"  §e{score:kills}§f any scoreboard objective",
                "§7[name] works too, e.g. §e[player.used] [coordinates]§7. \\n = new line.",
                "§7Event placeholders work too: §e[e.name] [e.countdown] [e.coordinates]§7... = newest running event,",
                "§e[e.name:ID]§7 = a running event by its ID or live number. No event running = §fnone§7.",
                "§7Auto messages have no sender: only {online} {players} {time} {day} {real_time} {real_date}."
            ])
        },
        {
            name: "Placeholders: Events",
            body: () => join([
                H("Events") + " §7(broadcast texts)",
                "§7All event placeholders use square brackets:",
                "",
                "§e" + EVENT_PLACEHOLDERS.split(" ").join("\n§e")
            ])
        },
        {
            name: "Placeholders: Auto-Mine",
            body: () => join([
                H("Auto-Mine") + " §7(action bar, refresh text, warning, commands)",
                "",
                ...MINE_PLACEHOLDERS.map((l) => "§f" + l.replace(/(\{[a-z0-9_]+\})/gi, "§e$1§f"))
            ])
        },
        {
            name: "Chat commands",
            body: () => join([
                H("Admin chat commands") + " §7(owners / admins)",
                `§e${P}ban <nick/tag> <reason> <time>`,
                `§e${P}unban <nick/tag>`,
                `§e${P}kick <nick/tag> <reason>`,
                `§e${P}mute <nick/tag> <reason> <time>`,
                `§e${P}unmute <nick/tag>`,
                "§7Time: 1s 1m 1h 1d 1w 1M 1y",
                "",
                H("Custom commands"),
                `§fUse the prefixes you set per command (default §e${P}§f), e.g. §e${P}spawn`,
                `§fOr §e/scriptevent ${S}:<name> [args]§f (works without chat)`,
                "",
                H("RTP"),
                "§e<trigger> [x1 y1 z1 x2 y2 z2] [true|false]",
                "§7Triggers are set in RTP > Command (e.g. -rtp, .rtp, !wild).",
                "§7x1 y1 z1 / x2 y2 z2 = area corners. y1 = y2 = automatic height.",
                "§74 numbers \"x1 z1 x2 z2\" also work. true/false = safety checks on/off.",
                "",
                "§7Chat commands need the chatSend event; if it's missing use the scriptevents."
            ])
        },
        {
            name: "Scriptevents",
            body: () => join(help_deps.scripteventHelp.concat(["§ehelp:menu §7opens this Help tab"]))
        },
        {
            name: "Command textboxes",
            body: () => join([
                H("Every command textbox") + " §7(custom commands, RTP, Fair PvP, crafts, hearts, entities, Auto-Mine...)",
                "§f- Separate several commands with §e;",
                "§f- Writing §e/§f in front is optional",
                `§f- Your custom commands work inside them (e.g. §espawn§f or §e/spawn§f)`,
                "§f- RTP works inside them too: §ertp 0 0 0 500 0 500 true",
                "§f- Open menus with scriptevents: §escriptevent craft:open§f, §escriptevent form:open <id>§f, §escriptevent shop:open <id>",
                "§f- Placeholders are filled after splitting, so player arguments can't add commands",
                "§f- §e@§f is removed from player arguments (no selector injection)",
                "§f- Put names in quotes: §etp \"{player}\" 0 64 0",
                "",
                H("Run as"),
                "§eServer§f: works for non-op players, §e@s§f = the player",
                "§ePlayer§f: runs as the player (needs their permission level)"
            ])
        },
        {
            name: "Items, enchants and effects",
            body: () => join([
                H("Enchant textbox") + " §7(Item Giver / Manager)",
                "§ename level, name2 level§f like /enchant",
                "§7e.g. §fsharpness 5, unbreaking 3, fire_aspect 2",
                "§7Vanilla max levels and compatible items only. §enone§7 = remove all.",
                "",
                H("Region effects") + " §7(Regions > Edit protection)",
                "§ename level, name2 level§f  level = in-game level",
                "§7e.g. §fresistance 5§7 (= no damage), §fregeneration 1, night_vision 1",
                "§7Subregion: empty = same as region, §eoff§7 = none.",
                "",
                H("Item IDs"),
                "§fVanilla: §eminecraft:diamond§f or §ediamond",
                "§fCustom items from the Item Giver can be used by their ID where a textbox says so",
                "§f(e.g. World Settings kill items).",
                "",
                H("Lists of blocks") + " §7(RTP safety, Auto-Mine...)",
                "§fComma-separated, §e*§f wildcard: §efire, *_campfire, *_leaves"
            ])
        },
        {
            name: "PFDCUT (loot templates)",
            body: () => join([
                H("PFDCUT") + " §7= Pre-Filled Double Chests Used as Templates",
                "§7Minecraft Bedrock 1.21.51",
                "§fBuild a filled §edouble chest§f somewhere in the world and give its coordinates to a loot box. The chest is only a template and is never changed.",
                "",
                H("Coordinates"),
                "§e<x1 y1 z1>, <x2 y2 z2>§f the two halves of the double chest",
                "§fOptional dimension at the end: §eoverworld§f, §enether§f or §ethe_end",
                "§fWithout a dimension, the dimension of the target container is used.",
                "§fOne position §ex y z§f is enough if it already shows all 54 slots.",
                "§fThe template area must be loaded. Empty box = no template.",
                "",
                H("Sub slots"),
                "§fSlots are numbered §e1-54§f, left to right, row by row.",
                "§fItems are read in §epairs§f:",
                "§e  first slot§f = minimum amount",
                "§e  second slot§f = maximum amount",
                "§fBoth must hold the same item (name, lore and properties too). The amount is random between them.",
                "§fA pair with one empty slot or two different items is skipped, and a warning is shown.",
                "",
                H("Drop chances"),
                "§e1-2, 3-4, 5-6, 7-8§f = §a100%",
                "§7Slot 9 is skipped.",
                "§e10-11§f = 95%, §e12-13§f = 90% ... -5% per pair ... §e44-45§f = 10%, §e46-47§f = 5%",
                "§e48-49§f = 4%, §e50-51§f = 3%, §e52-53§f = 2%",
                "§7Slot 54 is skipped.",
                "",
                H("Result"),
                "§fRolled items go into random empty slots of the target container. If it is full, the leftover stacks are lost and a warning is shown.",
                "§7Errors and warnings are sent to the admins in chat."
            ])
        },
        {
            name: "Permissions, time and formatting",
            body: () => join([
                H("Who can use") + " §7(all \"who\" textboxes)",
                "§fPlayer names or tags, comma-separated: §eowner, vip, Steve",
                `§fEmpty = everyone. Players with the §e${help_deps.ownerTag}§f tag can always use everything.`,
                `§7Give the tag: /tag <player> add ${help_deps.ownerTag}`,
                "",
                H("Time formats"),
                "§e30s 10m 2h 1h30m§f (events, structures, Auto-Mine)",
                "§e1s 1m 1h 1d 1w 1M 1y§f (bans and mutes)",
                "§e13000§f or §enight§f (Minecraft time, event schedules)",
                "",
                H("Text formatting"),
                "§e\\n§f = new line (in messages and broadcasts)",
                "§00§11§22§33§44§55§66§77§88§99§aa§bb§cc§dd§ee§ff§r = colors: section sign + the code",
                "§fl = §lbold§r  §fo = §oitalic§r  §fr = reset  §fk = §kobf§r obfuscated",
                "§7Empty message textbox = message off. 'off' turns off some region messages."
            ])
        }
    ];
}

export async function openHelpMenu(player) {
    const list = pages();
    const form = new ActionFormData().title("Help").body("Placeholders, command syntax, scriptevents and formats used in this panel:");
    for (const p of list) form.button(p.name);
    form.button("§c<- Back");
    const res = await help_deps.showForm(form, player);
    if (res.canceled) return;
    const page = list[res.selection];
    if (!page) return help_deps.openMainMenu(player);
    return openPage(player, page);
}

async function openPage(player, page) {
    const res = await help_deps.showForm(
        new ActionFormData().title(page.name).body(page.body()).button("<- Back").button("Close"),
        player
    );
    if (res.canceled || res.selection === 1) return;
    openHelpMenu(player);
}

export function initHelp(d) {
    help_deps = d;
}

// ═════════════════ PART: rtp ═════════════════
// RTP: random teleport inside an area, with configurable safety checks.
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.
//
// Chat / custom command syntax:  <prefix>rtp [x1 y1 z1 x2 y2 z2] [true|false]
//   x1 y1 z1 / x2 y2 z2 = the two corners of the area to pick a random spot in (4 numbers "x1 z1 x2 z2" also work).
//   If y1 = y2 the height is automatic (the whole dimension is searched), otherwise y1..y2 is the height range.
//   true / false = safety checks on / off for this teleport.
// Chunks that aren't loaded yet are loaded with a short temporary ticking area while the spot is checked.

let rtp_deps = null;
const rtp_KEY = "rtp_config";

const DEFAULTS = {
    enabled: 1,
    prefixes: "-",
    names: "rtp",
    who: "owner",
    whoArgs: "owner",
    whoBypass: "owner",
    area: "",
    radius: "5000",
    dimension: 0,          // 0 current, 1 overworld, 2 nether, 3 end
    description: "",
    cooldown: "60",
    warmup: "0",
    maxMove: "1",          // cancel the warm-up when the player moves more than N blocks ("" = never)
    runAs: 0,              // 0 server, 1 the player itself (like custom commands)
    commandsStart: "",     // run when the search starts
    commandsFail: "",      // run when no spot was found
    formId: "",            // open this form after a successful teleport
    attempts: "12",
    protect: "8",
    // safety
    safeDefault: 1,
    water: 1,
    lava: 1,
    harmful: 1,
    harmfulList: "fire,soul_fire,magma,cactus,campfire,soul_campfire,sweet_berry_bush,powder_snow,web,wither_rose,pointed_dripstone,end_portal,portal,end_gateway,tnt",
    blocked: "bedrock",
    leaves: 1,
    headroom: "2",
    scan: "1",
    maxY: "",
    minY: "",
    maxDrop: "",
    dropRadius: "3",
    sky: 0,
    avoidRegions: 1,
    avoidMines: 1,
    search: 0,             // 0 auto (surface, nether = any), 1 surface only, 2 any spot in the height range
    debug: 0,
    // nearby players
    nearOn: 1,
    nearRadius: "30",
    nearAway: "50",
    nearMode: 0,           // 0 move away from the player, 1 pick a new random spot
    keepArea: 0,
    nearIgnore: "",
    // messages / effects
    msgSearching: "§7Ищу безопасное место...",
    msgSuccess: "§aТы телепортирован на §f{x} {y} {z}§a.",
    msgFail: "§cНе удалось найти безопасное место за {attempts} попыток. Попробуй ещё раз.",
    msgNoPerm: "§cУ тебя нет прав на использование RTP.",
    msgNoPermArgs: "§cТы не можешь указывать свою область или параметр безопасности.",
    msgCooldown: "§c§lПодожди {time}с прежде чем снова использовать RTP.",
    msgWarmupStart: "§e§lТелепортирую через {time}с.{move_text}",
    msgWarmup: "§eТелепортация через §c{time}с§e...",
    msgCancel: "§cОтмена: ты двинулся.",
    msgUsage: "§eИспользование: {cmd} [x1 y1 z1 x2 y2 z2] [true|false]",
    msgBusy: "§7RTP занят, ты в очереди...",
    msgRunning: "§7RTP для тебя уже выполняется.",
    soundSuccess: "mob.endermen.portal",
    soundFail: "",
    particle: "",
    broadcast: "",
    commands: ""
};

// old English defaults: a saved config that still has one of these gets the new Russian text
const OLD_EN = {
    msgSearching: "§7Searching for a safe place...",
    msgSuccess: "§aTeleported to §f{x} {y} {z}§a.",
    msgFail: "§cNo safe place found after {attempts} tries. Try again.",
    msgNoPerm: "§cYou don't have permission to use RTP.",
    msgNoPermArgs: "§cYou can't use a custom area or the safety option.",
    msgCooldown: "§cWait {time}s before using RTP again.",
    msgWarmup: "§eTeleporting in {time}s... don't move!",
    msgCancel: "§cRTP cancelled because you moved.",
    msgUsage: "§eUsage: {cmd} [x1 y1 z1 x2 y2 z2] [true|false]",
    msgBusy: "§7RTP is busy, you are in line..."
};
const DIM_RU = ["Верхний мир", "Незер", "Энд"];

let cfg = null;
const getCfg = () => {
    if (cfg) return cfg;
    let raw = {};
    try { raw = JSON.parse(world.getDynamicProperty(rtp_KEY) || "{}"); } catch (e) {}
    for (const k in OLD_EN) if (raw[k] === OLD_EN[k]) delete raw[k];
    if (raw.maxMove === undefined && raw.cancelMove !== undefined) raw.maxMove = raw.cancelMove ? "1" : "";
    delete raw.cancelMove;
    // the old "open craft menu" toggle became a normal command line
    if (raw.craftMenu) raw.commands = [raw.commands || "", "scriptevent craft:open"].filter((s) => s.trim()).join("; ");
    delete raw.craftMenu;
    return (cfg = { ...DEFAULTS, ...raw });
};

function save(next) {
    world.setDynamicProperty(rtp_KEY, JSON.stringify(next));
    cfg = null;
    rebuildTriggers();
}

// ───────────── extra RTP commands (profiles) ─────────────
const PROF_KEY = "rtp_profiles";
const INHERIT = ["who", "area", "radius", "dimension", "cooldown", "warmup", "safeDefault", "description", "msgSuccess"];
let profCache = null;

const getProfiles = () => {
    if (profCache) return profCache;
    let raw = [];
    try { raw = JSON.parse(world.getDynamicProperty(PROF_KEY) || "[]"); } catch (e) {}
    return (profCache = Array.isArray(raw) ? raw : []);
};
function saveProfiles(next) {
    world.setDynamicProperty(PROF_KEY, JSON.stringify(next));
    profCache = null;
    rebuildTriggers();
}

// effective config: main settings + the overrides of one extra command (null = main command)
function cfgFor(pid) {
    const base = getCfg();
    const p = pid && getProfiles().find((x) => x.id === pid);
    if (!p) return base;
    const o = { enabled: 1, commands: p.commands || "" }; // success commands are not inherited
    for (const k of INHERIT) if (p[k] !== undefined && p[k] !== "") o[k] = p[k];
    if (o.radius !== undefined && o.area === undefined) o.area = ""; // own radius beats the main area
    return { ...base, ...o };
}

// ───────────── triggers (chat + custom commands) ─────────────
let triggers = [];
let triggerMap = new Map(); // trigger -> profile id (null = main)
let nameMap = new Map();    // command name -> profile id (null = main)

function rebuildTriggers() {
    const c = getCfg();
    triggerMap = new Map();
    nameMap = new Map();
    const add = (namesText, prefixText, pid, symbolsOnly) => {
        const names = list(namesText).map((s) => s.toLowerCase()).filter((s) => /^[a-z0-9_]+$/.test(s));
        for (const n of names) nameMap.set(n, pid);
        for (const entry of list(prefixText)) {
            const p = entry.toLowerCase();
            if (/[a-z0-9]/.test(p)) { if (!symbolsOnly) triggerMap.set(p, pid); } // a full trigger like "-rtp"
            else for (const n of names) triggerMap.set(p + n, pid);
        }
    };
    if (c.enabled) add(c.names, c.prefixes, null, false);
    for (const p of getProfiles()) if (p.enabled !== 0) add(p.names, p.prefixes || c.prefixes, p.id, !p.prefixes);
    triggers = [...triggerMap.keys()].sort((a, b) => b.length - a.length);
}

// chat: returns { text, profile } or null when the message isn't an RTP command
export function matchRtpChat(msg) {
    if (!triggers.length) return null;
    const low = String(msg).toLowerCase();
    for (const t of triggers) {
        if (low.startsWith(t) && (low.length === t.length || /\s/.test(low[t.length]))) {
            return { text: String(msg).slice(t.length).trim(), profile: triggerMap.get(t) };
        }
    }
    return null;
}

// hook for custom commands: "rtp 0 0 0 500 0 500 true" inside any command textbox
export function rtpSlash(player, text) {
    const via = matchRtpChat(text);
    if (via !== null) { runRtpCommand(player, via.text, { profile: via.profile }); return true; }
    const first = String(text).trim().split(/\s+/)[0].toLowerCase();
    if (!nameMap.has(first)) return false;
    runRtpCommand(player, String(text).trim().slice(first.length).trim(), { profile: nameMap.get(first) });
    return true;
}

// ───────────── helpers ─────────────
const allowed = (player, str) => rtp_deps.isOwner(player) || list(str).length === 0 || list(str).some((t) => rtp_deps.matchesToken(player, t));
const find = (id) => world.getAllPlayers().find((p) => p.id === id);
const send = (p, text) => { if (text) { try { p.sendMessage(text); } catch (e) {} } };

function usageCmd(pid = null) {
    for (const [t, v] of triggerMap) if (v === pid) return t;
    const c = getCfg();
    return `${list(c.prefixes)[0] || ""}${list(c.names)[0] || "rtp"}`;
}

function parseArgs(str) {
    const toks = String(str || "").replace(/,/g, " ").split(/\s+/).filter(Boolean);
    const nums = [];
    let flag;
    for (const t of toks) {
        const l = t.toLowerCase();
        if (/^(true|on|yes|safe)$/.test(l)) flag = true;
        else if (/^(false|off|no|unsafe)$/.test(l)) flag = false;
        else if (/^-?\d+(\.\d+)?$/.test(t)) nums.push(Math.floor(Number(t)));
        else return { err: `Неизвестный аргумент "${t}".` };
    }
    if (nums.length === 0) return { flag };
    if (nums.length === 6) return { flag, box: makeBox(...nums) };
    if (nums.length === 4) return { flag, box: makeBox(nums[0], 0, nums[1], nums[2], 0, nums[3]) };
    return { err: `Нужно 2 позиции (6 чисел), а указано ${nums.length}.` };
}

function heightOf(dim) {
    try { const r = dim.heightRange; if (r) return { min: r.min, max: r.max }; } catch (e) {}
    return dimKeyOf(dim) === "nether" ? { min: 0, max: 128 } : { min: -64, max: 320 };
}

// the area to search in this dimension, with the vertical range resolved
function resolveArea(dim, box, c = getCfg()) {
    let b = box;
    if (!b) {
        const d = parseBox(c.area, true);
        if (d.box) b = d.box;
        else { const r = Math.max(10, Math.floor(num(c.radius, 5000))); b = makeBox(-r, 0, -r, r, 0, r); }
    }
    const h = heightOf(dim);
    const key = dimKeyOf(dim);
    let y1 = b.y1, y2 = b.y2;
    if (y1 === y2) {
        y1 = key === "nether" ? 5 : h.min;
        y2 = key === "nether" ? 120 : h.max - 2;
    }
    return { x1: b.x1, x2: b.x2, z1: b.z1, z2: b.z2, y1: Math.max(h.min, y1), y2: Math.min(h.max - 2, y2) };
}

// ───────────── safety ─────────────
const getBlock = (dim, x, y, z) => { try { return dim.getBlock({ x, y, z }); } catch (e) { return undefined; } };
const isLava = (id) => id.includes("lava");
const isWater = (id) => id.includes("water");

// returns null when the spot is fine, otherwise a short reason (used by the debug line)
function checkSpot(dim, x, gy, z, k) {
    const c = k.c;
    const g = getBlock(dim, x, gy, z);
    if (!g) return "unloaded";
    const gid = g.typeId.replace("minecraft:", "");

    if (gy > k.maxY) return "too high";
    if (gy < k.minY) return "too low";
    if (k.blocked(gid)) return "blocked block";
    if (c.leaves && gid.includes("leaves")) return "leaves";
    if (c.harmful && k.harmful(gid)) return "harmful block";
    if (g.isLiquid || isWater(gid) || isLava(gid)) {
        if (c.lava && isLava(gid)) return "lava";
        if (c.water && isWater(gid)) return "water";
    }
    let wl = false;
    try { wl = g.isWaterlogged; } catch (e) {}
    if (c.water && wl) return "water";

    // room for the body: no solid block (suffocation), no liquid / harmful block in the way
    for (let i = 1; i <= k.head; i++) {
        const b = getBlock(dim, x, gy + i, z);
        if (!b) return "unloaded";
        const id = b.typeId.replace("minecraft:", "");
        if (b.isSolid) return "no room";
        if (k.blocked(id)) return "blocked block";
        if (c.lava && isLava(id)) return "lava";
        if (c.water && (isWater(id) || b.isLiquid)) return "water";
        if (c.harmful && k.harmful(id)) return "harmful block";
        try { if (c.water && b.isWaterlogged) return "water"; } catch (e) {}
    }

    // lava / water / harmful blocks right next to the landing spot
    const s = k.scan;
    if (s > 0) {
        for (let dx = -s; dx <= s; dx++) {
            for (let dz = -s; dz <= s; dz++) {
                if (dx === 0 && dz === 0) continue;
                for (let dy = 0; dy <= 2; dy++) {
                    const b = getBlock(dim, x + dx, gy + dy, z + dz);
                    if (!b) continue;
                    const id = b.typeId.replace("minecraft:", "");
                    if (c.lava && isLava(id)) return "lava nearby";
                    if (c.water && isWater(id)) return "water nearby";
                    if (c.harmful && k.harmful(id)) return "harmful nearby";
                }
            }
        }
    }

    // cliffs and open sky only make sense where there is a surface (not in the nether)
    if (k.dimKey !== "nether") {
        if (k.maxDrop !== null) {
            const r = k.dropRadius;
            for (const [dx, dz] of [[r, 0], [-r, 0], [0, r], [0, -r], [r, r], [-r, -r], [r, -r], [-r, r]]) {
                try {
                    const t = dim.getTopmostBlock({ x: x + dx, z: z + dz });
                    if (t && gy - t.y > k.maxDrop) return "cliff";
                } catch (e) {}
            }
        }
        if (c.sky) {
            try {
                const t = dim.getTopmostBlock({ x, z });
                if (t && t.y > gy) return "no open sky";
            } catch (e) {}
        }
    }

    if (c.avoidRegions && isInsideRegion(k.dimKey, x, gy, z)) return "region";
    if (c.avoidMines && insideZone(k.dimKey, x, gy, z)) return "auto-mine zone";
    return null;
}

function makeChecker(dim, c) {
    const dimKey = dimKeyOf(dim);
    const opt = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
    const maxY = opt(c.maxY), minY = opt(c.minY), maxDrop = opt(c.maxDrop);
    return {
        c, dimKey,
        harmful: idMatcher(c.harmfulList),
        blocked: idMatcher(c.blocked),
        head: Math.min(8, Math.max(2, Math.floor(num(c.headroom, 2)))),
        scan: Math.min(3, Math.max(0, Math.floor(num(c.scan, 1)))),
        maxY: maxY === null ? Infinity : maxY,
        minY: minY === null ? -Infinity : minY,
        maxDrop,
        dropRadius: Math.min(8, Math.max(1, Math.floor(num(c.dropRadius, 3))))
    };
}

// finds the ground block of a spot in column x,z. Returns the ground y or null.
function scanColumn(dim, x, z, area, k, safe, any, stats) {
    let y = area.y2;
    if (!any) { // surface mode: start right above the highest block
        try { const t = dim.getTopmostBlock({ x, z }); if (t && t.y + 1 < y) y = Math.max(t.y + 1, area.y1); } catch (e) {}
    }
    let inAir = false, tried = 0;
    for (; y >= area.y1; y--) {
        const b = getBlock(dim, x, y, z);
        if (!b) { stats.add("unloaded"); return null; }
        if (!(b.isSolid || b.isLiquid)) { inAir = true; continue; }
        if (!inAir) continue;               // still inside terrain, keep going down to the next open space
        if (!safe) return y;                // safety off: first ground we find
        const why = checkSpot(dim, x, y, z, k);
        if (!why) return y;
        stats.add(why);
        if (!any || ++tried >= 25) return null;
        inAir = false;
    }
    return null;
}

// ───────────── chunk loading ─────────────
function probe(dim, x, z) {
    const h = heightOf(dim);
    return !!getBlock(dim, x, Math.floor((h.min + h.max) / 2), z);
}

let areaCounter = 0;
async function loadColumn(dim, x, z) {
    if (probe(dim, x, z)) return { ok: true, name: null };
    const name = `rtp_tmp_${areaCounter++ % 1000}`;
    let name2 = null;
    try { dim.runCommand(`tickingarea add circle ${x} 64 ${z} 1 ${name} true`); name2 = name; } catch (e) {}
    for (let i = 0; i < 25; i++) {
        await sleep(2);
        if (probe(dim, x, z)) return { ok: true, name: name2 };
    }
    return { ok: false, name: name2 };
}

function dropArea(dim, name) {
    if (!name) return;
    try { dim.runCommand(`tickingarea remove ${name}`); } catch (e) {}
}

// one search at a time (ticking areas are limited), the others wait in line
let busy = false;
const queue = [];
const acquire = () => new Promise((res) => { if (!busy) { busy = true; res(); } else queue.push(res); });
const release = () => { const n = queue.shift(); if (n) n(); else busy = false; };

// ───────────── nearby players ─────────────
// returns { x, z } (maybe moved), or null when this roll must be thrown away
function adjustForPlayers(x, z, dim, selfId, area, c) {
    if (!c.nearOn) return { x, z };
    const R = Math.max(1, num(c.nearRadius, 30)), away = Math.max(1, num(c.nearAway, 50));
    const ignore = list(c.nearIgnore);
    const others = world.getAllPlayers().filter((p) => {
        if (p.id === selfId || p.dimension.id !== dim.id) return false;
        return !ignore.some((t) => rtp_deps.matchesToken(p, t));
    });
    for (let pass = 0; pass < 6; pass++) {
        const hit = others.find((p) => Math.hypot(x - p.location.x, z - p.location.z) < R);
        if (!hit) break;
        if (c.nearMode === 1) return null;
        let dx = x - hit.location.x, dz = z - hit.location.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.01) { const a = Math.random() * Math.PI * 2; dx = Math.cos(a); dz = Math.sin(a); }
        else { dx /= len; dz /= len; }
        x = Math.floor(hit.location.x + dx * away);
        z = Math.floor(hit.location.z + dz * away);
        if (pass === 5 && others.some((p) => Math.hypot(x - p.location.x, z - p.location.z) < R)) return null;
    }
    if (c.keepArea && (x < area.x1 || x > area.x2 || z < area.z1 || z > area.z2)) return null;
    return { x, z };
}

// ───────────── the teleport ─────────────
const active = new Set();   // players with a search running
const rtp_lastUse = new Map();  // playerId -> tick of the last successful RTP
const warm = new Map();     // playerId -> { end, x, y, z, area, safe }

function targetDim(player, c) {
    if (c.dimension >= 1 && c.dimension <= 3) return getDim(DIM_KEYS[c.dimension - 1]);
    return player.dimension;
}

function placeholders(player, extra, pid = null) {
    const l = player.location;
    return { player: player.name, old_x: Math.floor(l.x), old_y: Math.floor(l.y), old_z: Math.floor(l.z), cmd: usageCmd(pid), desc: cfgFor(pid).description, ...extra };
}

// runs a ";"-separated command list (split BEFORE placeholders are filled), as the server or as the player
function runLines(player, text, ph, c, what) {
    for (const raw of String(text || "").split(";")) {
        const line = fillText(raw.trim(), ph).replace(/^\//, "").trim();
        if (!line) continue;
        if (!rtp_deps.runSlashLine(player, line, c.runAs !== 1)) rtp_deps.notifyOwnersOnce(`§c[RTP ${what}] command failed: /${line}`);
    }
}

// opens the form a moment after the teleport so the screen isn't closed by the dimension change
function afterActions(pid, c) {
    if (!c.formId) return;
    system.runTimeout(() => {
        const p = find(pid);
        if (p) rtp_deps.openCustomForm(p, c.formId);
    }, 15);
}

async function doRtp(pid, box, safe, prof = null) {
    const c = cfgFor(prof);
    let player = find(pid);
    if (!player) return;
    const P = (extra) => placeholders(player, extra, prof);
    active.add(pid);
    if (c.commandsStart) runLines(player, c.commandsStart, P({ safety: safe ? "вкл" : "выкл" }), c, "start");
    const first = busy;
    if (first) send(player, fillText(c.msgBusy, P({})));
    await acquire();
    const stats = { n: {}, add(k) { this.n[k] = (this.n[k] || 0) + 1; } };
    let attempts = 0, found = null, dim = null, areaName = null;
    try {
        player = find(pid);
        if (!player) return;
        dim = targetDim(player, c);
        if (!dim) { send(player, "§cЦелевое измерение не существует."); return; }
        const area = resolveArea(dim, box, c);
        const k = makeChecker(dim, c);
        const maxA = Math.min(100, Math.max(1, Math.floor(num(c.attempts, 12))));
        const any = c.search === 2 || (c.search === 0 && k.dimKey === "nether");
        if (c.msgSearching) send(player, fillText(c.msgSearching, P({})));

        for (attempts = 1; attempts <= maxA; attempts++) {
            if (!find(pid)) return;
            let x = area.x1 + Math.floor(Math.random() * (area.x2 - area.x1 + 1));
            let z = area.z1 + Math.floor(Math.random() * (area.z2 - area.z1 + 1));
            const adj = adjustForPlayers(x, z, dim, pid, area, c);
            if (!adj) { stats.add("near a player"); continue; }
            ({ x, z } = adj);

            const ld = await loadColumn(dim, x, z);
            const spot = ld.ok ? scanColumn(dim, x, z, area, k, safe, any, stats) : (stats.add("chunk didn't load"), null);
            if (spot !== null) { found = { x, y: spot + 1, z }; areaName = ld.name; break; }
            dropArea(dim, ld.name);
            if (!safe && !ld.ok) {
                found = { x, y: Math.min(area.y2, 250), z, drop: true };
                break;
            }
        }
        if (attempts > maxA) attempts = maxA;

        player = find(pid);
        if (!player) { dropArea(dim, areaName); return; }
        if (!found) {
            send(player, fillText(c.msgFail, P({ attempts })));
            if (c.soundFail) { try { player.playSound(c.soundFail); } catch (e) {} }
            if (c.commandsFail) runLines(player, c.commandsFail, P({ attempts }), c, "fail");
        } else {
            const from = player.location, fromDim = player.dimension;
            const ph = P({ x: found.x, y: found.y, z: found.z, dim: DIM_RU[DIM_KEYS.indexOf(k.dimKey)] || k.dimKey, attempts, safety: safe ? "вкл" : "выкл", distance: Math.round(Math.hypot(found.x - from.x, found.z - from.z)) });
            if (c.soundSuccess) { try { player.playSound(c.soundSuccess); } catch (e) {} }
            if (c.particle) { try { fromDim.spawnParticle(c.particle, { x: from.x, y: from.y + 1, z: from.z }); } catch (e) {} }
            player.teleport({ x: found.x + 0.5, y: found.y, z: found.z + 0.5 }, { dimension: dim });
            const secs = Math.max(0, num(c.protect, 8));
            if (secs > 0 || found.drop) {
                try { player.addEffect("resistance", Math.round(Math.max(secs, 5) * 20), { amplifier: 4, showParticles: false }); } catch (e) {}
                if (found.drop) { try { player.addEffect("slow_falling", 20 * 40, { amplifier: 0, showParticles: false }); } catch (e) {} }
            }
            if (c.particle) { try { dim.spawnParticle(c.particle, { x: found.x + 0.5, y: found.y + 1, z: found.z + 0.5 }); } catch (e) {} }
            rtp_lastUse.set(`${pid}|${prof ?? ""}`, system.currentTick);
            send(player, fillText(c.msgSuccess, ph));
            if (c.broadcast) world.sendMessage(fillText(c.broadcast, ph));
            runLines(player, c.commands, ph, c, "success");
            afterActions(pid, c);
            const nm = areaName;
            system.runTimeout(() => dropArea(dim, nm), 20);
            areaName = null;
        }
        if (c.debug && rtp_deps.isOwner(player)) {
            const r = Object.entries(stats.n).map(([a, b]) => `${a} x${b}`).join(", ") || "none";
            send(player, `§8[RTP debug] attempts ${attempts} | rejected: ${r} | safety ${safe ? "on" : "off"} | area ${boxText(box || resolveArea(dim, null, c))}`);
        }
    } catch (e) {
        console.error("RTP error:", e);
        if (areaName && dim) dropArea(dim, areaName);
    } finally {
        active.delete(pid);
        release();
    }
}

// ───────────── command entry ─────────────
function sendUsage(player, prof = null) {
    const c = cfgFor(prof);
    send(player, fillText(c.msgUsage, placeholders(player, {}, prof)));
    if (c.description) send(player, `§7${c.description}`);
}

export function runRtpCommand(player, argText, opts = {}) {
    const prof = opts.profile ?? null;
    const c = cfgFor(prof);
    const P = (extra) => placeholders(player, extra, prof);
    const force = !!opts.force; // admin tools skip permissions, cooldown and warm-up
    if (!force) {
        if (!c.enabled) return;
        if (!allowed(player, c.who)) { send(player, fillText(c.msgNoPerm, P({}))); return; }
    }
    const a = parseArgs(argText);
    if (a.err) { send(player, `§c${a.err}`); sendUsage(player, prof); return; }
    if (!force && (a.box || a.flag !== undefined) && !allowed(player, c.whoArgs)) { send(player, fillText(c.msgNoPermArgs, P({}))); return; }
    if (active.has(player.id) || warm.has(player.id)) { send(player, fillText(c.msgRunning, P({}))); return; }

    const safe = a.flag === undefined ? !!c.safeDefault : a.flag;
    const bypass = force || rtp_deps.isOwner(player) || (list(c.whoBypass).length > 0 && list(c.whoBypass).some((t) => rtp_deps.matchesToken(player, t)));
    const cd = Math.round(Math.max(0, num(c.cooldown, 0)) * 20);
    const last = rtp_lastUse.get(`${player.id}|${prof ?? ""}`);
    const now = system.currentTick;
    if (!bypass && cd > 0 && last !== undefined && now - last < cd) {
        send(player, fillText(c.msgCooldown, P({ time: Math.ceil((cd - (now - last)) / 20) })));
        return;
    }

    const wu = Math.round(Math.max(0, num(c.warmup, 0)) * 20);
    if (!bypass && wu > 0) {
        const l = player.location;
        const move = Math.max(0, num(c.maxMove, 0));
        warm.set(player.id, { end: now + wu, x: l.x, y: l.y, z: l.z, dimId: player.dimension.id, move, box: a.box, safe, prof });
        const secs = Math.round(wu / 2) / 10;
        send(player, fillText(c.msgWarmupStart, P({ time: secs, move: move || "", move_text: move ? ` Не двигайся больше ${move} бл.!` : "" })));
        return;
    }
    doRtp(player.id, a.box, safe, prof);
}

function tickWarmup() {
    if (warm.size === 0) return;
    const now = system.currentTick;
    for (const [pid, w] of [...warm]) {
        const p = find(pid);
        if (!p) { warm.delete(pid); continue; }
        const c = cfgFor(w.prof);
        const l = p.location;
        if (w.move > 0 && (p.dimension.id !== w.dimId || Math.hypot(l.x - w.x, l.y - w.y, l.z - w.z) > w.move)) {
            warm.delete(pid);
            const t = fillText(c.msgCancel, placeholders(p, {}, w.prof));
            send(p, t);
            setBar(p, "rtp", t, 5, 40);
            continue;
        }
        if (now >= w.end) {
            warm.delete(pid);
            doRtp(pid, w.box, w.safe, w.prof);
            continue;
        }
        if (c.msgWarmup) setBar(p, "rtp", fillText(c.msgWarmup, placeholders(p, { time: Math.ceil((w.end - now) / 20) }, w.prof)), 5, 12);
    }
}

// ───────────── menus ─────────────
export async function openRtpMenu(player) {
    if (!rtp_deps.isOwner(player)) { player.sendMessage("§cУ тебя нет прав."); return; }
    const c = getCfg();
    const res = await rtp_deps.showForm(
        new ActionFormData()
            .title("RTP")
            .body(`Status: ${c.enabled ? "§aON" : "§cOFF"}§r\nTriggers: §e${triggers.join(" ") || "(none, set prefixes and names)"}§r${c.description ? `\nDescription: §7${c.description}§r` : ""}\nCan use: §e${c.who || "everyone"}§r | custom area/safety: §e${c.whoArgs || "everyone"}§r\nCooldown: §e${c.cooldown}s§r | Warm-up: §e${c.warmup}s§r | Safety by default: ${c.safeDefault ? "§aon" : "§coff"}§r\nAfterwards: §e${c.formId ? `form "${c.formId}"` : "nothing"}§r | Commands run as: §e${c.runAs === 1 ? "player" : "server"}§r\n§7Syntax: ${usageCmd()} [x1 y1 z1 x2 y2 z2] [true|false]\n/scriptevent rtp:go [same arguments]`)
            .button("Command (prefixes, permissions, cooldown, warm-up, actions)")
            .button("Area and search")
            .button("Safety")
            .button("Nearby players")
            .button("Messages, sounds and effects")
            .button(`Extra RTP commands (${getProfiles().length})`)
            .button("Test: RTP me now")
            .button(c.enabled ? "§cTurn OFF" : "§aTurn ON")
            .button("§c<- Back"),
        player
    );
    if (res.canceled) return;
    switch (res.selection) {
        case 0: return openCommand(player);
        case 1: return openArea(player);
        case 2: return openSafety(player);
        case 3: return openNearby(player);
        case 4: return openMessages(player);
        case 5: return openProfiles(player);
        case 6: runRtpCommand(player, "", { force: true }); return;
        case 7: save({ ...c, enabled: c.enabled ? 0 : 1 }); return openRtpMenu(player);
    }
    rtp_deps.openMainMenu(player);
}

const bad = (v, i) => !(parseFloat(v[i]) >= 0);

// the same options a custom command has (Custom Commands tab), for the RTP command
async function openCommand(player) {
    const c = getCfg();
    const res = await rtp_deps.showForm(
        new ModalFormData()
            .title("RTP: command")
            .toggle("Enabled", !!c.enabled)
            .textField("Command prefixes, comma-separated: a symbol like '-' '.' '!' is combined with every command name; a full trigger like '-rtp' or '.wild' also works", "-, ., !rtp", c.prefixes)
            .textField("Command names, comma-separated (letters, numbers, _). They also work inside custom commands, without a prefix", "rtp, wild", c.names)
            .textField("Description (shown under the usage line and as {desc}). Empty = none", "Random teleport", c.description)
            .textField("Who can use RTP: names or tags, comma-separated. Empty = everyone (owners always can)", "owner", c.who)
            .textField("Who can use a custom area and the true/false safety option. Empty = everyone", "owner", c.whoArgs)
            .textField("Who skips cooldown and warm-up. Empty = nobody (owners always skip)", "vip", c.whoBypass)
            .textField("Cooldown in seconds after a successful RTP (0 = none)", "60", c.cooldown)
            .textField("Warm-up in seconds before teleporting (0 = instant)", "3", c.warmup)
            .textField("Cancel the warm-up if the player moves more than N blocks. Empty = never", "1", c.maxMove)
            .dropdown("Run commands as", ["Server (works for non-ops, @s = the player)", "The player itself"], c.runAs === 1 ? 1 : 0)
            .textField("Commands when the search starts, separated by ';' ({player} {old_x} {old_y} {old_z} {safety}). Empty = none", "effect \"{player}\" blindness 3", c.commandsStart)
            .textField("Commands after a successful teleport ({player} {x} {y} {z} {dim} {distance} {attempts}). Craft menu: scriptevent craft:open. Empty = none", "say {player} arrived; scriptevent craft:open", c.commands)
            .textField("Commands when no spot was found ({player} {attempts}). Empty = none", "", c.commandsFail)
            .textField("Open this form ID after a successful teleport (a form made in Form UI Creator). Empty = none", "menu", c.formId),
        player
    );
    if (res.canceled) return openRtpMenu(player);
    const v = res.formValues;
    for (const [i, name] of [[7, "Cooldown"], [8, "Warm-up"]]) {
        if (bad(v, i)) { player.sendMessage(`§c${name} must be a number of 0 or more.`); return openCommand(player); }
    }
    if (v[9].trim() && !(parseFloat(v[9]) > 0)) { player.sendMessage("§cMove limit must be a number above 0 or empty."); return openCommand(player); }
    if (!list(v[2]).some((n) => /^[a-zA-Z0-9_]+$/.test(n))) { player.sendMessage("§cAdd at least one command name (letters, numbers, _)."); return openCommand(player); }
    const formId = v[14].trim();
    if (formId && rtp_deps.getCustomForm && !rtp_deps.getCustomForm(formId)) player.sendMessage(`§eWarning: form "${formId}" doesn't exist yet.`);
    save({
        ...c, enabled: v[0] ? 1 : 0, prefixes: v[1].trim(), names: v[2].trim(), description: v[3].trim(), who: v[4].trim(), whoArgs: v[5].trim(), whoBypass: v[6].trim(),
        cooldown: v[7].trim(), warmup: v[8].trim(), maxMove: v[9].trim(), runAs: v[10], commandsStart: v[11].trim(), commands: v[12].trim(), commandsFail: v[13].trim(),
        formId
    });
    player.sendMessage(`§aRTP command saved. Triggers: §f${triggers.join(" ") || "none"}`);
    openRtpMenu(player);
}

async function openArea(player) {
    const c = getCfg();
    const res = await rtp_deps.showForm(
        new ModalFormData()
            .title("RTP: area and search")
            .textField("Default area: x1 y1 z1, x2 y2 z2 (y1 = y2 means automatic height). Empty = use the radius below", "-5000 0 -5000, 5000 0 5000", c.area)
            .textField("Radius around 0,0 when the default area is empty", "5000", c.radius)
            .dropdown("Dimension to teleport in", ["The player's current dimension", "Overworld", "Nether", "The End"], c.dimension)
            .textField("Max tries to find a spot (each try picks a new random place)", "12", c.attempts)
            .textField("Protection after teleporting in seconds (Resistance, no fall damage). 0 = none", "8", c.protect),
        player
    );
    if (res.canceled) return openRtpMenu(player);
    const v = res.formValues;
    for (const [i, name] of [[1, "Radius"], [3, "Max tries"], [4, "Protection"]]) {
        if (bad(v, i)) { player.sendMessage(`§c${name} must be a number of 0 or more.`); return openArea(player); }
    }
    if (v[0].trim() && !parseBox(v[0], true).box) { player.sendMessage("§cDefault area: needs 2 positions \"x1 y1 z1, x2 y2 z2\"."); return openArea(player); }
    save({ ...c, area: v[0].trim(), radius: v[1].trim(), dimension: v[2], attempts: v[3].trim(), protect: v[4].trim() });
    player.sendMessage("§aRTP area settings saved.");
    openRtpMenu(player);
}

async function openSafety(player) {
    const c = getCfg();
    const res = await rtp_deps.showForm(
        new ModalFormData()
            .title("RTP: Safety")
            .toggle("Safety checks ON by default (when the command has no true/false)", !!c.safeDefault)
            .toggle("Avoid water (ground, body, waterlogged blocks and water next to the spot)", !!c.water)
            .toggle("Avoid lava (same places)", !!c.lava)
            .toggle("Avoid harmful blocks (list below)", !!c.harmful)
            .textField("Harmful blocks, comma-separated (* wildcard allowed)", "fire,cactus,magma,*_campfire", c.harmfulList)
            .textField("Never land on or in these blocks, comma-separated", "bedrock,ice,*_leaves", c.blocked)
            .toggle("Don't land on leaves (tree tops)", !!c.leaves)
            .textField("Free blocks above the ground (2-8). Prevents suffocating / getting stuck in blocks", "2", c.headroom)
            .textField("Scan radius for lava / water / harmful blocks next to the spot (0-3)", "1", c.scan)
            .textField("Highest ground Y allowed (high places, mountains). Empty = no limit", "150", c.maxY)
            .textField("Lowest ground Y allowed. Empty = no limit", "50", c.minY)
            .textField("Max drop around the spot in blocks (cliff edges). Empty = no check (not in the nether)", "6", c.maxDrop)
            .textField("Distance of the cliff check in blocks (1-8)", "3", c.dropRadius)
            .toggle("Require open sky (no caves, no roofs; not in the nether)", !!c.sky)
            .toggle("Avoid regions (the Regions tab)", !!c.avoidRegions)
            .toggle("Avoid Auto-Mine zones", !!c.avoidMines)
            .dropdown("Search mode", ["Auto (surface, in the nether any spot)", "Surface only", "Any safe spot in the height range (caves allowed)"], c.search)
            .toggle("Debug: owners see why spots were rejected", !!c.debug),
        player
    );
    if (res.canceled) return openRtpMenu(player);
    const v = res.formValues;
    for (const [i, name] of [[7, "Free blocks"], [8, "Scan radius"], [12, "Cliff distance"]]) {
        if (bad(v, i)) { player.sendMessage(`§c${name} must be a number.`); return openSafety(player); }
    }
    for (const [i, name] of [[9, "Highest Y"], [10, "Lowest Y"], [11, "Max drop"]]) {
        if (v[i].trim() && !Number.isFinite(parseFloat(v[i]))) { player.sendMessage(`§c${name} must be a number or empty.`); return openSafety(player); }
    }
    save({
        ...c, safeDefault: v[0] ? 1 : 0, water: v[1] ? 1 : 0, lava: v[2] ? 1 : 0, harmful: v[3] ? 1 : 0, harmfulList: v[4].trim(), blocked: v[5].trim(),
        leaves: v[6] ? 1 : 0, headroom: v[7].trim(), scan: v[8].trim(), maxY: v[9].trim(), minY: v[10].trim(), maxDrop: v[11].trim(), dropRadius: v[12].trim(),
        sky: v[13] ? 1 : 0, avoidRegions: v[14] ? 1 : 0, avoidMines: v[15] ? 1 : 0, search: v[16], debug: v[17] ? 1 : 0
    });
    player.sendMessage("§aRTP safety settings saved.");
    openRtpMenu(player);
}

async function openNearby(player) {
    const c = getCfg();
    const res = await rtp_deps.showForm(
        new ModalFormData()
            .title("RTP: nearby players")
            .toggle("If the spot is near another player, move it away from them", !!c.nearOn)
            .textField("\"Near\" means closer than this many blocks (horizontal)", "30", c.nearRadius)
            .textField("Move the spot this many blocks away from that player", "50", c.nearAway)
            .dropdown("What to do", ["Move the spot away from the player", "Throw the spot away and pick a new random one"], c.nearMode)
            .toggle("Keep the moved spot inside the area (otherwise it may leave it)", !!c.keepArea)
            .textField("Ignore these players: names or tags, comma-separated. Empty = count everyone", "admin,hidden", c.nearIgnore),
        player
    );
    if (res.canceled) return openRtpMenu(player);
    const v = res.formValues;
    if (!(parseFloat(v[1]) > 0) || !(parseFloat(v[2]) > 0)) { player.sendMessage("§cDistances must be numbers above 0."); return openNearby(player); }
    save({ ...c, nearOn: v[0] ? 1 : 0, nearRadius: v[1].trim(), nearAway: v[2].trim(), nearMode: v[3], keepArea: v[4] ? 1 : 0, nearIgnore: v[5].trim() });
    player.sendMessage("§aNearby player settings saved.");
    openRtpMenu(player);
}

async function openMessages(player) {
    const c = getCfg();
    const res = await rtp_deps.showForm(
        new ModalFormData()
            .title("RTP: messages and effects")
            .textField("Searching message. Empty = off  ({player} {cmd} {desc})", "§7Ищу место...", c.msgSearching)
            .textField("Success message ({x} {y} {z} {dim} {attempts} {distance} {old_x} {old_y} {old_z} {safety}). Empty = off", "§aТы телепортирован на {x} {y} {z}", c.msgSuccess)
            .textField("Failure message ({attempts}). Empty = off", "§cМесто не найдено.", c.msgFail)
            .textField("No permission message", "§cНет прав.", c.msgNoPerm)
            .textField("No permission for custom area / safety option", "§cНет прав.", c.msgNoPermArgs)
            .textField("Cooldown message ({time} seconds left)", "§cПодожди {time}с.", c.msgCooldown)
            .textField("Warm-up start, chat ({time} {move} {move_text} = \" Не двигайся больше N бл.!\" or nothing). Empty = off", "§eТелепортирую через {time}с.{move_text}", c.msgWarmupStart)
            .textField("Warm-up countdown, action bar ({time}). Empty = off", "§eТелепортация через {time}с", c.msgWarmup)
            .textField("Warm-up cancelled message", "§cОтмена: ты двинулся.", c.msgCancel)
            .textField("Wrong arguments: usage line ({cmd} {desc})", "§eИспользование: {cmd} [x1 y1 z1 x2 y2 z2] [true|false]", c.msgUsage)
            .textField("Busy message (someone else is being searched)", "§7Подожди...", c.msgBusy)
            .textField("RTP already running for this player", "§7RTP уже выполняется.", c.msgRunning)
            .textField("Sound on success (e.g. mob.endermen.portal). Empty = off", "mob.endermen.portal", c.soundSuccess)
            .textField("Sound on failure. Empty = off", "note.bass", c.soundFail)
            .textField("Particle at the old and new spot (any particle id). Empty = off", "minecraft:totem_particle", c.particle)
            .textField("Broadcast to everyone on success ({player} {x} {y} {z} {dim}). Empty = off", "§e{player} использовал RTP!", c.broadcast),
        player
    );
    if (res.canceled) return openRtpMenu(player);
    const v = res.formValues.map((s) => String(s).trim());
    save({
        ...c, msgSearching: v[0], msgSuccess: v[1], msgFail: v[2], msgNoPerm: v[3], msgNoPermArgs: v[4], msgCooldown: v[5], msgWarmupStart: v[6], msgWarmup: v[7],
        msgCancel: v[8], msgUsage: v[9], msgBusy: v[10], msgRunning: v[11], soundSuccess: v[12], soundFail: v[13], particle: v[14], broadcast: v[15]
    });
    player.sendMessage("§aRTP messages saved.");
    openRtpMenu(player);
}

// ───────────── extra RTP commands: menus ─────────────
async function openProfiles(player) {
    const profs = getProfiles();
    const form = new ActionFormData()
        .title("Extra RTP commands")
        .body(profs.length ? "Each command has its own names, area, cooldown and permissions. Empty fields use the main RTP settings.\n§7/scriptevent rtp:cmd <id> [args]" : "No extra commands yet.")
        .button("§a+ Add command");
    for (const p of profs) form.button(`${p.enabled === 0 ? "§7" : ""}${p.id}\n§8${p.names} | ${p.area || (p.radius ? `radius ${p.radius}` : "main area")}`);
    form.button("§c<- Back");
    const res = await rtp_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editProfile(player, null);
    if (res.selection === profs.length + 1) return openRtpMenu(player);
    const p = profs[res.selection - 1];
    if (p) openProfileActions(player, p.id);
}

async function openProfileActions(player, id) {
    const p = getProfiles().find((x) => x.id === id);
    if (!p) return openProfiles(player);
    const trig = [...triggerMap].filter(([, v]) => v === id).map(([t]) => t).join(" ");
    const res = await rtp_deps.showForm(
        new ActionFormData()
            .title(`RTP: ${p.id}`)
            .body(`Status: ${p.enabled === 0 ? "§cOFF" : "§aON"}§r\nTriggers: §e${trig || "(none)"}§r\nWho: §e${p.who || "main"}§r | Area: §e${p.area || "main"}§r | Radius: §e${p.radius || "main"}§r\nCooldown: §e${p.cooldown || "main"}§r | Warm-up: §e${p.warmup || "main"}§r\nCommands: §f${p.commands || "none"}`)
            .button("Edit")
            .button("Test: RTP me now")
            .button(p.enabled === 0 ? "§aTurn ON" : "§cTurn OFF")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    if (res.selection === 0) return editProfile(player, p);
    if (res.selection === 1) { runRtpCommand(player, "", { force: true, profile: id }); return; }
    if (res.selection === 2) { saveProfiles(getProfiles().map((x) => (x.id === id ? { ...x, enabled: p.enabled === 0 ? 1 : 0 } : x))); return openProfileActions(player, id); }
    if (res.selection === 3) {
        if (rtp_deps.confirmDelete && !(await rtp_deps.confirmDelete(player, `RTP command "${id}"`))) return openProfileActions(player, id);
        saveProfiles(getProfiles().filter((x) => x.id !== id));
        player.sendMessage(`§cRTP command '${id}' deleted.`);
    }
    openProfiles(player);
}

async function editProfile(player, ex) {
    const f = (k) => (ex && ex[k] !== undefined ? String(ex[k]) : "");
    const dimIdx = ex && ex.dimension !== "" && ex.dimension !== undefined ? ex.dimension + 1 : 0;
    const safeIdx = ex && ex.safeDefault !== "" && ex.safeDefault !== undefined ? (ex.safeDefault ? 1 : 2) : 0;
    const res = await rtp_deps.showForm(
        new ModalFormData()
            .title(ex ? "Edit RTP command" : "New RTP command")
            .textField("Command ID (letters, numbers, _ -)", "nether", ex ? ex.id : "")
            .toggle("Enabled", ex ? ex.enabled !== 0 : true)
            .textField("Command names, comma-separated (letters, numbers, _)", "rtpnether, nrtp", f("names"))
            .textField("Prefixes. Empty = the main RTP symbol prefixes ('-' '.' '!')", "-, .", f("prefixes"))
            .textField("Description. Empty = main", "Random teleport in the Nether", f("description"))
            .textField("Who can use it: names or tags. Empty = same as main", "vip", f("who"))
            .textField("Area: x1 y1 z1, x2 y2 z2. Empty = main area", "-1000 0 -1000, 1000 0 1000", f("area"))
            .textField("Radius around 0,0 (when no area). Empty = main", "1000", f("radius"))
            .dropdown("Dimension", ["Same as main", "The player's current dimension", "Overworld", "Nether", "The End"], dimIdx)
            .textField("Cooldown in seconds. Empty = main (every command has its own timer)", "30", f("cooldown"))
            .textField("Warm-up in seconds. Empty = main", "3", f("warmup"))
            .dropdown("Safety checks by default", ["Same as main", "ON", "OFF"], safeIdx)
            .textField("Success message. Empty = main", "§aTeleported to {x} {y} {z}", f("msgSuccess"))
            .textField("Commands after a successful teleport, ';' separated (NOT inherited from main)", "say {player} arrived", f("commands")),
        player
    );
    if (res.canceled) return openProfiles(player);
    const v = res.formValues.map((s) => (typeof s === "string" ? s.trim() : s));
    const fail = (m) => { player.sendMessage(`§c${m}`); };
    const id = v[0];
    const profs = getProfiles();
    if (!/^[a-zA-Z0-9_\-]+$/.test(id)) return fail("Invalid ID! Use letters, numbers, _ or - only.");
    if (profs.some((p) => p.id === id && (!ex || ex.id !== id))) return fail("A command with that ID already exists.");
    const names = list(v[2]).map((s) => s.toLowerCase());
    if (!names.length || names.some((n) => !/^[a-z0-9_]+$/.test(n))) return fail("Command names: letters, numbers and _ only (at least one).");
    const taken = new Set(list(getCfg().names).map((s) => s.toLowerCase()));
    for (const p of profs) if (!ex || p.id !== ex.id) list(p.names).forEach((n) => taken.add(n.toLowerCase()));
    const clash = names.find((n) => taken.has(n));
    if (clash) return fail(`The name "${clash}" is already used by another RTP command.`);
    if (v[6] && !parseBox(v[6], true).box) return fail("Area needs 2 positions: x1 y1 z1, x2 y2 z2.");
    if (v[7] && !(parseFloat(v[7]) > 0)) return fail("Radius must be a number above 0 (or empty).");
    for (const [i, n] of [[9, "Cooldown"], [10, "Warm-up"]]) if (v[i] && !(parseFloat(v[i]) >= 0)) return fail(`${n} must be a number of 0 or more (or empty).`);

    const prof = {
        id, enabled: v[1] ? 1 : 0, names: names.join(", "), prefixes: v[3], description: v[4], who: v[5], area: v[6], radius: v[7],
        dimension: v[8] === 0 ? "" : v[8] - 1, cooldown: v[9], warmup: v[10], safeDefault: v[11] === 0 ? "" : (v[11] === 1 ? 1 : 0),
        msgSuccess: v[12], commands: v[13]
    };
    saveProfiles(ex ? profs.map((p) => (p.id === ex.id ? prof : p)) : [...profs, prof]);
    const trig = [...triggerMap].filter(([, t]) => t === id).map(([k]) => k).join(" ");
    player.sendMessage(`§aRTP command '${id}' saved. Triggers: §f${trig || "none"}`);
    openProfiles(player);
}

// ───────────── scriptevents ─────────────
// /scriptevent rtp:go [x1 y1 z1 x2 y2 z2] [true|false] | rtp:menu | rtp:on | rtp:off | rtp:player <name> [args] (owner)
export function handleRtpEvent(sender, event) {
    const sub = event.id.slice("rtp:".length);
    const arg = String(event.message || "").trim();
    if (sub === "go") { runRtpCommand(sender, arg); return; }
    if (sub === "cmd") {
        const [pid, ...rest] = arg.split(/\s+/);
        if (!getProfiles().some((p) => p.id === pid)) { sender.sendMessage(`§cNo extra RTP command '${pid || ""}'.`); return; }
        runRtpCommand(sender, rest.join(" "), { profile: pid });
        return;
    }
    if (!rtp_deps.isOwner(sender)) { sender.sendMessage("§cУ тебя нет прав на это."); return; }
    if (sub === "menu" || sub === "safety") return sub === "menu" ? openRtpMenu(sender) : openSafety(sender);
    if (sub === "on" || sub === "off") {
        save({ ...getCfg(), enabled: sub === "on" ? 1 : 0 });
        sender.sendMessage(`§eRTP: ${sub === "on" ? "§aON" : "§cOFF"}`);
        return;
    }
    if (sub === "player") {
        const [name, ...rest] = arg.replace(/"/g, "").split(/\s+/);
        const t = world.getAllPlayers().find((p) => p.name.toLowerCase() === String(name || "").toLowerCase());
        if (!t) { sender.sendMessage(`§cИгрок '${name || ""}' не в сети.`); return; }
        runRtpCommand(t, rest.join(" "), { force: true });
        return;
    }
    sender.sendMessage("§cUse rtp:go [args], rtp:menu, rtp:safety, rtp:on, rtp:off or rtp:player <name> [args].");
}

export function initRtp(d) {
    rtp_deps = d;
    rebuildTriggers();
    system.runInterval(tickWarmup, 5);
    world.afterEvents.playerLeave.subscribe((ev) => {
        for (const k of [...rtp_lastUse.keys()]) if (k.startsWith(`${ev.playerId}|`)) rtp_lastUse.delete(k);
        warm.delete(ev.playerId);
    });
}