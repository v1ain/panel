import { world, ItemStack, system, ItemTypes } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { fillText, list } from "./core.js";

// ═════════════════ PART: crafts ═════════════════
let crafts_deps = null;
const crafts_KEY = "custom_craft_";
const crafts_VALID_ID = /^[a-zA-Z0-9_\-]+$/;

// ───────────── helpers ─────────────
function names(str) {
    return String(str || "").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
}

// "diamond,3;733,1" -> [{ token: "diamond", count: 3 }, { token: "733", count: 1 }]
function parseItems(text) {
    const items = [];
    const errors = [];
    for (const raw of String(text || "").split(";")) {
        const entry = raw.trim();
        if (!entry) continue;
        const i = entry.lastIndexOf(",");
        const token = (i === -1 ? entry : entry.slice(0, i)).trim();
        const countStr = i === -1 ? "1" : entry.slice(i + 1).trim();
        if (!token) { errors.push(`empty item name in "${entry}"`); continue; }
        if (!/^\d+$/.test(countStr) || parseInt(countStr) < 1) { errors.push(`bad amount "${countStr}" in "${entry}"`); continue; }
        items.push({ token, count: Math.min(parseInt(countStr), 2304) });
    }
    return { items, errors };
}

// a token is a custom item ID (from the Item Giver) or a vanilla item (minecraft: prefix optional)
function prep(items) {
    return items.map((it) => ({
        ...it,
        custom: !it.token.includes(":") && !!crafts_deps.getCustomItemConfig(it.token),
        vanilla: it.token.includes(":") ? it.token.toLowerCase() : `minecraft:${it.token.toLowerCase()}`
    }));
}

function label(ing) {
    if (ing.custom) {
        const cfg = crafts_deps.getCustomItemConfig(ing.token);
        return (cfg && cfg.name) || ing.token;
    }
    return ing.vanilla.replace("minecraft:", "");
}

// vanilla ingredients never use up custom items
function crafts_matches(stack, ing) {
    const cid = crafts_deps.getItemIdFromStack(stack);
    return ing.custom ? cid === ing.token : (!cid && stack.typeId === ing.vanilla);
}

function countIngredient(container, ing) {
    let n = 0;
    for (let i = 0; i < container.size; i++) {
        const it = container.getItem(i);
        if (it && crafts_matches(it, ing)) n += it.amount;
    }
    return n;
}

function removeIngredient(container, ing) {
    let left = ing.count;
    for (let i = 0; i < container.size && left > 0; i++) {
        const it = container.getItem(i);
        if (!it || !crafts_matches(it, ing)) continue;
        const take = Math.min(left, it.amount);
        if (take === it.amount) {
            container.setItem(i);
        } else {
            it.amount -= take;
            container.setItem(i, it);
        }
        left -= take;
    }
}

function makeStacks(out) {
    const cfg = out.custom ? crafts_deps.getCustomItemConfig(out.token) : null;
    const make = (n) => (cfg ? crafts_deps.buildCustomItem(cfg, out.token, n) : new ItemStack(out.vanilla, n));
    const max = make(1).maxAmount;
    const stacks = [];
    let left = out.count;
    while (left > 0) {
        const n = Math.min(left, max);
        stacks.push(make(n));
        left -= n;
    }
    return stacks;
}

function checkItems(items, what) {
    const errors = [];
    for (const it of prep(items)) {
        if (it.custom) continue;
        try { new ItemStack(it.vanilla, 1); } catch (e) { errors.push(`${what}: "${it.token}" is not a vanilla item or a custom item ID`); }
    }
    return errors;
}

function crafts_normalize(raw) {
    return {
        id: raw.id,
        name: raw.name || "",
        ingredients: raw.ingredients || "",
        result: raw.result || "",
        commands: raw.commands || "",
        who: raw.who || "",
        broadcast: raw.broadcast || "",
        sound: raw.sound || ""
    };
}

function getCraft(id) {
    const raw = world.getDynamicProperty(crafts_KEY + id);
    if (!raw) return null;
    try { return crafts_normalize(JSON.parse(raw)); } catch (e) { return null; }
}

function getAllCrafts() {
    return world.getDynamicPropertyIds()
        .filter((k) => k.startsWith(crafts_KEY))
        .map((k) => getCraft(k.slice(crafts_KEY.length)))
        .filter(Boolean)
        .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

function canUse(player, craft) {
    const who = names(craft.who);
    return crafts_deps.isOwner(player) || who.length === 0 || who.some((t) => crafts_deps.matchesToken(player, t));
}

function fill(text, player, craft) {
    return String(text)
        .replace(/\{player\}/gi, () => player.name)
        .replace(/\{craft\}/gi, () => craft.name || craft.id);
}

function runCommands(player, craft) {
    for (const raw of craft.commands.split(";")) {
        const line = fill(raw.trim(), player, craft).replace(/^\//, "").trim();
        if (!line) continue;
        if (!crafts_deps.runSlashLine(player, line, true)) crafts_deps.notifyOwners(`§c[Craft ${craft.id}] command failed: /${line}`);
    }
}

// ───────────── crafting ─────────────
function tryCraft(player, craft) {
    if (!canUse(player, craft)) { player.sendMessage("§cYou can't use this craft."); return false; }

    const ings = prep(parseItems(craft.ingredients).items);
    const outs = prep(parseItems(craft.result).items);
    if (ings.length === 0 || outs.length === 0) { player.sendMessage("§cThis craft is not set up correctly."); return false; }

    const container = player.getComponent("inventory")?.container;
    if (!container) return false;

    const missing = [];
    for (const ing of ings) {
        const have = countIngredient(container, ing);
        if (have < ing.count) missing.push(`${ing.count - have}x ${label(ing)}`);
    }
    if (missing.length) { player.sendMessage(`§cMissing: ${missing.join(", ")}`); return false; }

    // build the results BEFORE taking anything, so a broken recipe can never eat the ingredients
    let stacks;
    try {
        stacks = outs.flatMap((o) => makeStacks(o));
    } catch (e) {
        player.sendMessage("§cThe result of this craft is invalid. Tell an admin.");
        crafts_deps.notifyOwners(`§c[Craft ${craft.id}] invalid result item.`);
        return false;
    }

    for (const ing of ings) removeIngredient(container, ing);
    for (const s of stacks) crafts_deps.giveStack(player, s); // leftovers drop on the ground if the inventory is full

    runCommands(player, craft);
    if (craft.sound) { try { player.playSound(craft.sound); } catch (e) {} }
    if (craft.broadcast) world.sendMessage(fill(craft.broadcast, player, craft));
    return true;
}

// ───────────── player menu ─────────────
export async function openCraftMenu(player) {
    const owner = crafts_deps.isOwner(player);
    const crafts = getAllCrafts().filter((c) => canUse(player, c));
    const container = player.getComponent("inventory")?.container;

    const form = new ActionFormData().title("Crafting").body(crafts.length ? "Select a craft:" : "No crafts available.");
    for (const c of crafts) {
        const ings = prep(parseItems(c.ingredients).items);
        const ok = container && ings.length > 0 && ings.every((i) => countIngredient(container, i) >= i.count);
        form.button(`${ok ? "§a" : "§7"}${c.name || c.id}\n§8${ings.map((i) => `${i.count}x ${label(i)}`).join(", ")}`);
    }
    // owner-only buttons, players never see them
    if (owner) {
        form.button("§6+ Create Craft");
        form.button("§6Manage Crafts (edit / delete)");
    }
    form.button("Close");

    const res = await crafts_deps.showForm(form, player);
    if (res.canceled) return;
    const s = res.selection;
    if (s < crafts.length) return openCraftDetail(player, crafts[s].id);
    if (owner) {
        if (s === crafts.length) return editCraft(player, null);
        if (s === crafts.length + 1) return openCraftsMenu(player);
    }
}

async function openCraftDetail(player, id) {
    const c = getCraft(id);
    if (!c) return openCraftMenu(player);

    const owner = crafts_deps.isOwner(player);
    const container = player.getComponent("inventory")?.container;
    const ings = prep(parseItems(c.ingredients).items);
    const outs = prep(parseItems(c.result).items);
    const needs = ings.map((i) => {
        const have = container ? countIngredient(container, i) : 0;
        return `${have >= i.count ? "§a" : "§c"}${have}/${i.count} ${label(i)}`;
    }).join("\n");
    const gives = outs.map((o) => `${o.count}x ${label(o)}`).join(", ");
    const adminInfo = owner ? `\n\n§6[Owner] §7ID: ${c.id}\nCommands: ${c.commands || "none"}\nWho: ${c.who || "everyone"}` : "";

    const form = new ActionFormData()
        .title(c.name || c.id)
        .body(`§rYou need:\n${needs}\n\n§rYou get: §e${gives}${adminInfo}`)
        .button("§aCraft");
    if (owner) form.button("§6Edit").button("§cDelete");
    form.button("<- Back");

    const res = await crafts_deps.showForm(form, player);
    if (res.canceled) return;

    if (res.selection === 0) {
        tryCraft(player, c);
        return openCraftDetail(player, id); // reopen so you can craft again
    }
    if (owner && res.selection === 1) return editCraft(player, c);
    if (owner && res.selection === 2) {
        if (!(await crafts_deps.confirmDelete(player, `craft "${c.id}"`))) return openCraftDetail(player, id);
        world.setDynamicProperty(crafts_KEY + c.id, undefined);
        player.sendMessage(`§cCraft '${c.id}' deleted.`);
    }
    openCraftMenu(player);
}

// ───────────── creator (panel) ─────────────
export async function openCraftsMenu(player) {
    if (!crafts_deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }

    const crafts = getAllCrafts();
    const form = new ActionFormData()
        .title("Crafts")
        .body(crafts.length ? "Select a craft or create a new one:" : "No crafts yet.")
        .button("§a+ Create Craft");
    for (const c of crafts) form.button(`${c.name || c.id}\n§8ID: ${c.id}`);
    form.button("§c<- Back");

    const res = await crafts_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editCraft(player, null);
    if (res.selection === crafts.length + 1) return crafts_deps.openMainMenu(player);
    const c = crafts[res.selection - 1];
    if (c) openCraftActions(player, c.id);
}

async function openCraftActions(player, id) {
    const c = getCraft(id);
    if (!c) return openCraftsMenu(player);

    const res = await crafts_deps.showForm(
        new ActionFormData()
            .title(`Craft: ${c.id}`)
            .body(`Needs: ${c.ingredients}\nGives: ${c.result}\nCommands: ${c.commands || "none"}\nWho: ${c.who || "everyone"}`)
            .button("Edit")
            .button("Preview (open as a player)")
            .button("§cDelete")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;

    if (res.selection === 0) return editCraft(player, c);
    if (res.selection === 1) return openCraftDetail(player, id);
    if (res.selection === 2) {
        if (!(await crafts_deps.confirmDelete(player, `craft "${c.id}"`))) return openCraftActions(player, id);
        world.setDynamicProperty(crafts_KEY + c.id, undefined);
        player.sendMessage(`§cCraft '${c.id}' deleted.`);
    }
    openCraftsMenu(player);
}

async function editCraft(player, ex) {
    const f = (k) => (ex ? ex[k] : "");
    const res = await crafts_deps.showForm(
        new ModalFormData()
            .title(ex ? "Edit Craft" : "New Craft")
            .textField("Craft ID (letters, numbers, _ -)", "sword1", f("id"))
            .textField("Name shown on the button. Empty = the ID", "§bEpic Sword", f("name"))
            .textField("Ingredients: item,amount;item2,amount (vanilla item or custom item ID)", "diamond,3;733,1", f("ingredients"))
            .textField("Result: item,amount;item2,amount (vanilla item or custom item ID)", "734,1", f("result"))
            .textField("Extra commands on craft, separated by ';', / is fine and custom commands work ({player} {craft}). Empty = none", "xp 5 \"{player}\"", f("commands"))
            .textField("Who can craft: names or tags, comma-separated. Empty = everyone (owners always can)", "vip,helper", f("who"))
            .textField("Broadcast on craft ({player} {craft}). Empty = none", "§e{player} crafted §b{craft}§e!", f("broadcast"))
            .textField("Sound for the crafter (e.g. random.levelup). Empty = none", "random.levelup", f("sound")),
        player
    );
    if (res.canceled) return openCraftsMenu(player);

    const [id, name, ingredients, result, commands, who, broadcast, sound] = res.formValues;
    const fail = (msg) => player.sendMessage(`§c${msg}`);
    const cleanId = id.trim();

    if (!crafts_VALID_ID.test(cleanId)) return fail("Invalid ID! Use letters, numbers, _ or - only.");
    if ((!ex || ex.id !== cleanId) && getCraft(cleanId)) return fail("A craft with that ID already exists!");

    const ing = parseItems(ingredients);
    const out = parseItems(result);
    const errors = [...ing.errors, ...out.errors];
    if (ing.items.length === 0) errors.push("Ingredients: add at least one item");
    if (out.items.length === 0) errors.push("Result: add at least one item");
    errors.push(...checkItems(ing.items, "Ingredients"), ...checkItems(out.items, "Result"));
    if (errors.length) return fail(errors.join("\n"));

    if (ex && ex.id !== cleanId) world.setDynamicProperty(crafts_KEY + ex.id, undefined);
    world.setDynamicProperty(crafts_KEY + cleanId, JSON.stringify({
        id: cleanId,
        name: name.trim(),
        ingredients: ingredients.trim(),
        result: result.trim(),
        commands: commands.trim(),
        who: who.trim(),
        broadcast: broadcast.trim(),
        sound: sound.trim()
    }));
    player.sendMessage(`§aCraft '${cleanId}' saved!`);
    openCraftsMenu(player);
}

// /scriptevent craft:open | craft:menu | craft:do <id> | craft:list | craft:manage (owner)
export function handleCraftEvent(sender, event) {
    const sub = event.id.slice("craft:".length);
    const arg = String(event.message || "").trim();

    if (sub === "open" || sub === "menu") return openCraftMenu(sender);
    if (sub === "manage") return openCraftsMenu(sender);
    if (sub === "list") {
        const crafts = getAllCrafts().filter((c) => canUse(sender, c));
        if (!crafts.length) { sender.sendMessage("§7No crafts available."); return; }
        for (const c of crafts) sender.sendMessage(`§e${c.id} §7- ${c.name || c.id}`);
        return;
    }
    if (sub === "do" || sub === "craft") {
        if (!arg) { sender.sendMessage("§eUsage: craft:do <craft id>"); return; }
        const craft = getCraft(arg.split(/\s+/)[0]);
        if (!craft) { sender.sendMessage(`§cNo craft with ID '${arg}'.`); return; }
        if (tryCraft(sender, craft)) sender.sendMessage(`§aCrafted ${craft.name || craft.id}.`);
        return;
    }
    sender.sendMessage("§cUse craft:open, craft:do <id>, craft:list or craft:manage.");
}

export function initCrafts(d) {
    crafts_deps = d;
}

// ═════════════════ PART: shop ═════════════════
// Shop Creator: forms like the Form UI Creator (title, body, sound, buttons with icon, commands, open form, sound)
// plus shop buttons: buy item, sell item, open a category (another shop).
// Currency: a scoreboard objective (money) or an item (vanilla id or a custom item ID from the Item Giver).
// Open a shop: /scriptevent shop:open <id>  (or the line "scriptevent shop:open <id>" in any command textbox).
// Target: Minecraft Bedrock 1.21.51, stable @minecraft/server API.

let shop_deps = null;
const shop_KEY = "shop_";
const shop_VALID_ID = /^[a-zA-Z0-9_\-]+$/;

const TYPES = ["buy", "sell", "shop", "form", "commands", "close"];
const TYPE_NAMES = ["Buy item", "Sell item", "Open category (another shop)", "Open a Form UI form", "Run commands only", "Just close"];

const MSG_DEFAULTS = {
    msgBought: "§aТы купил §f{item} x{amount}§a за §e{price}{currency}§a.",
    msgSold: "§aТы продал §f{item} x{amount}§a за §e{price}{currency}§a.",
    msgNoMoney: "§cНедостаточно средств: нужно §e{price}{currency}§c, у тебя §e{balance}{currency}§c.",
    msgNoItems: "§cУ тебя нет §f{item} x{amount}§c.",
    msgFull: "§cВ инвентаре нет места.",
    msgLimit: "§cТы уже купил это максимальное количество раз ({limit}).",
    msgNoPerm: "§cУ тебя нет доступа к этому магазину."
};

const SHOP_DEFAULTS = {
    title: "Магазин",
    body: "§7Баланс: §e{balance}{currency}",
    sound: "",
    who: "",
    currency: 0,            // 0 scoreboard, 1 item
    objective: "money",
    currencyItem: "minecraft:emerald",
    currencyName: "",       // shown after prices, empty = auto (" монет" or the item name)
    confirm: 1,             // ask before buying / selling one at a time
    reopen: 1,              // open the shop again after a purchase
    runAs: 0,               // 0 server, 1 the player
    ...MSG_DEFAULTS,
    buttons: []
};

// ───────────── storage ─────────────
function shop_normalize(raw) {
    const s = { ...SHOP_DEFAULTS, ...raw };
    s.buttons = (raw.buttons || []).map((b) => ({
        text: "", icon: "", type: "buy", item: "", name: "", amount: "1", price: "0", maxQty: "1", limit: "",
        who: "", commands: "", target: "", sound: "", uid: newUid(), ...b
    }));
    return s;
}

export function getShop(id) {
    const raw = world.getDynamicProperty(shop_KEY + id);
    if (!raw) return null;
    try { return shop_normalize(JSON.parse(raw)); } catch (e) { return null; }
}

function saveShop(s) {
    world.setDynamicProperty(shop_KEY + s.id, JSON.stringify(s));
}

function getShops() {
    return world.getDynamicPropertyIds()
        .filter((k) => k.startsWith(shop_KEY))
        .map((k) => getShop(k.slice(shop_KEY.length)))
        .filter(Boolean)
        .sort((a, b) => a.id.localeCompare(b.id));
}

const newUid = () => Math.random().toString(36).slice(2, 8);
const allowed = (player, who) => shop_deps.isOwner(player) || list(who).length === 0 || list(who).some((t) => shop_deps.matchesToken(player, t));
const posInt = (v, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : d; };
const nonNeg = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 ? n : 0; };

// ───────────── items ─────────────
const pretty = (id) => String(id).replace(/^minecraft:/, "").split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

// vanilla id ("diamond", "minecraft:diamond") or a custom item ID from the Item Giver
function resolveItem(id) {
    const raw = String(id || "").trim();
    if (!raw) return null;
    const cfg = shop_deps.getCustomItemConfig(raw);
    if (cfg) return { custom: true, id: raw, cfg, name: cfg.name || pretty(cfg.item) };
    const typeId = raw.includes(":") ? raw.toLowerCase() : `minecraft:${raw.toLowerCase()}`;
    let ok = false;
    try { ok = !!ItemTypes.get(typeId); } catch (e) {}
    return ok ? { custom: false, id: typeId, name: pretty(typeId) } : null;
}

function makeStack(info, n) {
    return info.custom ? shop_deps.buildCustomItem(info.cfg, info.id, n) : new ItemStack(info.id, n);
}

function shop_matches(stack, info) {
    if (!stack) return false;
    const cid = shop_deps.getItemIdFromStack(stack);
    if (info.custom) return cid === info.id;
    return !cid && stack.typeId === info.id; // a renamed custom item never counts as the plain vanilla item
}

const container = (p) => p.getComponent("inventory")?.container;

function countItem(player, info) {
    const inv = container(player);
    if (!inv) return 0;
    let n = 0;
    for (let i = 0; i < inv.size; i++) { const s = inv.getItem(i); if (shop_matches(s, info)) n += s.amount; }
    return n;
}

function removeItem(player, info, n) {
    const inv = container(player);
    if (!inv) return false;
    for (let i = 0; i < inv.size && n > 0; i++) {
        const s = inv.getItem(i);
        if (!shop_matches(s, info)) continue;
        if (s.amount <= n) { n -= s.amount; inv.setItem(i, undefined); }
        else { s.amount -= n; inv.setItem(i, s); n = 0; }
    }
    return n === 0;
}

function capacity(player, info) {
    const inv = container(player);
    if (!inv) return 0;
    const sample = makeStack(info, 1);
    const max = sample.maxAmount;
    let cap = 0;
    for (let i = 0; i < inv.size; i++) {
        const s = inv.getItem(i);
        if (!s) cap += max;
        else { try { if (s.isStackableWith(sample)) cap += Math.max(0, max - s.amount); } catch (e) {} }
    }
    return cap;
}

function giveItem(player, info, n) {
    const max = makeStack(info, 1).maxAmount;
    while (n > 0) {
        const k = Math.min(max, n);
        shop_deps.giveStack(player, makeStack(info, k), true); // anything that doesn't fit drops at the player's feet
        n -= k;
    }
}

// ───────────── currency ─────────────
function objectiveOf(shop) {
    const sb = world.scoreboard;
    const name = String(shop.objective || "money").trim();
    let o = sb.getObjective(name);
    if (!o) { try { o = sb.addObjective(name, name); } catch (e) {} }
    return o;
}

function currencyName(shop) {
    if (shop.currencyName) return shop.currencyName;
    if (shop.currency === 1) { const i = resolveItem(shop.currencyItem); return ` ${i ? i.name : shop.currencyItem}`; }
    return " монет";
}

function balance(player, shop) {
    if (shop.currency === 1) { const i = resolveItem(shop.currencyItem); return i ? countItem(player, i) : 0; }
    const o = objectiveOf(shop);
    if (!o) return 0;
    try { return o.getScore(player) ?? 0; } catch (e) { return 0; }
}

function pay(player, shop, n) {
    if (n <= 0) return true;
    if (shop.currency === 1) { const i = resolveItem(shop.currencyItem); return !!i && removeItem(player, i, n); }
    const o = objectiveOf(shop);
    if (!o) return false;
    try { o.addScore(player, -n); return true; } catch (e) { return false; }
}

function earn(player, shop, n) {
    if (n <= 0) return;
    if (shop.currency === 1) { const i = resolveItem(shop.currencyItem); if (i) giveItem(player, i, n); return; }
    const o = objectiveOf(shop);
    if (!o) return;
    try { o.addScore(player, n); } catch (e) { try { o.setScore(player, n); } catch (er) {} }
}

// ───────────── purchase limits (per player, per button) ─────────────
const limitKey = (shop, b) => `shopl:${shop.id}:${b.uid}`;
const used = (player, shop, b) => { try { return Number(player.getDynamicProperty(limitKey(shop, b))) || 0; } catch (e) { return 0; } };
const addUse = (player, shop, b, n) => { try { player.setDynamicProperty(limitKey(shop, b), used(player, shop, b) + n); } catch (e) {} };

// ───────────── the shop players see ─────────────
function vars(player, shop, b, qty = 1) {
    const info = b && (b.type === "buy" || b.type === "sell") ? resolveItem(b.item) : null;
    const amount = b ? posInt(b.amount, 1) * qty : 0;
    const price = b ? nonNeg(b.price) * qty : 0;
    const lim = b ? posInt(b.limit, 0) : 0;
    return {
        player: player.name,
        balance: balance(player, shop),
        currency: currencyName(shop),
        item: b ? (b.name || (info ? info.name : b.item)) : "",
        amount, price, qty,
        unit_price: b ? nonNeg(b.price) : 0,
        limit: lim || "∞",
        left: lim ? Math.max(0, lim - used(player, shop, b)) : "∞"
    };
}

function buttonLabel(player, shop, b) {
    if (b.text) return fillText(b.text, vars(player, shop, b));
    if (b.type === "buy") return fillText("§2Купить§r {item} x{amount}\n§8{price}{currency}", vars(player, shop, b));
    if (b.type === "sell") return fillText("§6Продать§r {item} x{amount}\n§8+{price}{currency}", vars(player, shop, b));
    if (b.type === "shop") { const s = getShop(b.target); return s ? fillText(s.title, vars(player, s, null)) : b.target; }
    return b.type === "close" ? "Закрыть" : "Кнопка";
}

export async function openShop(player, id, onBack = null) {
    const shop = getShop(id);
    if (!shop) { player.sendMessage(`§cМагазин '${id}' не найден.`); return; }
    if (!allowed(player, shop.who)) { player.sendMessage(fillText(shop.msgNoPerm, vars(player, shop, null))); return; }

    const shown = shop.buttons.filter((b) => allowed(player, b.who));
    const gp = (t) => { try { return shop_deps.formatPlaceholders ? shop_deps.formatPlaceholders(t, player) : t; } catch (e) { return t; } }; // panel placeholders too ({coords} [e.name]...)
    const form = new ActionFormData().title(gp(fillText(shop.title, vars(player, shop, null)))).body(gp(fillText(shop.body, vars(player, shop, null))));
    for (const b of shown) b.icon ? form.button(buttonLabel(player, shop, b), b.icon) : form.button(buttonLabel(player, shop, b));
    if (onBack) form.button("§c<- Назад");
    else if (!shown.length) form.button("Закрыть"); // Minecraft rejects forms with 0 buttons

    if (shop.sound) { try { player.playSound(shop.sound); } catch (e) {} }
    const res = await shop_deps.showForm(form, player);
    if (res.canceled) return;
    const b = shown[res.selection];
    if (!b) { if (onBack) onBack(); return; }
    if (b.sound) { try { player.playSound(b.sound); } catch (e) {} }

    const again = () => openShop(player, id, onBack);
    switch (b.type) {
        case "buy":
        case "sell": return trade(player, shop, b, again);
        case "shop": return openShop(player, b.target, again);
        case "form": return shop_deps.openCustomForm(player, b.target, again);
        case "commands": runLines(player, shop, b, 1); return;
    }
}

function runLines(player, shop, b, qty) {
    const v = vars(player, shop, b, qty);
    for (const raw of String(b.commands || "").split(";")) { // split BEFORE filling placeholders
        const line = fillText(raw.trim(), v).replace(/^\//, "").trim();
        if (!line) continue;
        if (!shop_deps.runSlashLine(player, line, shop.runAs !== 1)) shop_deps.notifyOwnersOnce(`§c[Shop ${shop.id}] command failed: /${line}`);
    }
}

async function trade(player, shop, b, again) {
    const buying = b.type === "buy";
    const info = resolveItem(b.item);
    if (b.item && !info) { player.sendMessage(`§cПредмет '${b.item}' не найден.`); shop_deps.notifyOwnersOnce(`§c[Shop ${shop.id}] unknown item '${b.item}'`); return; }
    if (!buying && !info) { player.sendMessage("§cДля продажи не указан предмет."); return; }

    const per = posInt(b.amount, 1), unit = nonNeg(b.price);
    const lim = posInt(b.limit, 0);
    let maxQ = posInt(b.maxQty, 1);
    if (lim) maxQ = Math.min(maxQ, lim - used(player, shop, b));
    if (lim && maxQ <= 0) { player.sendMessage(fillText(shop.msgLimit, vars(player, shop, b))); return; }
    if (!buying) maxQ = Math.min(maxQ, Math.floor(countItem(player, info) / per));
    else if (unit > 0) maxQ = Math.min(maxQ, Math.floor(balance(player, shop) / unit));

    // can't afford even one / nothing to sell: say so right away
    if (maxQ <= 0) {
        player.sendMessage(fillText(buying ? shop.msgNoMoney : shop.msgNoItems, vars(player, shop, b)));
        if (shop.reopen) again();
        return;
    }

    let qty = 1;
    const v1 = vars(player, shop, b);
    if (maxQ > 1) {
        const res = await shop_deps.showForm(
            new ModalFormData()
                .title(buying ? "Покупка" : "Продажа")
                .slider(`${v1.item} x${per} — ${unit}${v1.currency} за 1\n§7Баланс: ${v1.balance}${v1.currency}\n§rСколько?`, 1, maxQ, 1, 1),
            player
        );
        if (res.canceled) return again();
        qty = Math.max(1, Math.min(maxQ, Math.floor(Number(res.formValues[0]) || 1)));
    } else if (shop.confirm) {
        const res = await shop_deps.showForm(
            new ActionFormData()
                .title(buying ? "Покупка" : "Продажа")
                .body(`${buying ? "Купить" : "Продать"} §f${v1.item} x${per}§r за §e${unit}${v1.currency}§r?\n§7Баланс: ${v1.balance}${v1.currency}`)
                .button(buying ? "§aКупить" : "§aПродать")
                .button("§cОтмена"),
            player
        );
        if (res.canceled) return;
        if (res.selection !== 0) return again();
    }

    const v = vars(player, shop, b, qty);
    const total = unit * qty, count = per * qty;
    // everything is checked again: the inventory or balance may have changed while the form was open
    if (lim && used(player, shop, b) + qty > lim) { player.sendMessage(fillText(shop.msgLimit, v)); return; }
    if (buying) {
        if (balance(player, shop) < total) { player.sendMessage(fillText(shop.msgNoMoney, v)); return shop.reopen ? again() : undefined; }
        if (info && capacity(player, info) < count) { player.sendMessage(fillText(shop.msgFull, v)); return; }
        if (!pay(player, shop, total)) { player.sendMessage(fillText(shop.msgNoMoney, v)); return; }
        if (info) giveItem(player, info, count);
        player.sendMessage(fillText(shop.msgBought, v));
    } else {
        if (countItem(player, info) < count || !removeItem(player, info, count)) { player.sendMessage(fillText(shop.msgNoItems, v)); return; }
        earn(player, shop, total);
        player.sendMessage(fillText(shop.msgSold, v));
    }
    if (lim) addUse(player, shop, b, qty);
    runLines(player, shop, b, qty);
    if (shop.reopen) system.runTimeout(again, 2);
}

// ───────────── creator (owners) ─────────────
export async function openShopCreator(player) {
    if (!shop_deps.isOwner(player)) { player.sendMessage("§cYou don't have permission."); return; }
    const shops = getShops();
    const form = new ActionFormData()
        .title("Shop Creator")
        .body(shops.length ? "Select a shop or create a new one:\n§7Open a shop: /scriptevent shop:open <id>" : "No shops yet.")
        .button("§a+ Create New Shop");
    for (const s of shops) form.button(`${s.title}\n§8ID: ${s.id} | ${s.buttons.length} buttons`);
    form.button("§c<- Back");
    const res = await shop_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return createShop(player);
    if (res.selection === shops.length + 1) return shop_deps.openMainMenu(player);
    const s = shops[res.selection - 1];
    if (s) openShopActions(player, s.id);
}

async function createShop(player) {
    const res = await shop_deps.showForm(
        new ModalFormData()
            .title("New Shop")
            .textField("Unique shop ID (letters, numbers, _ -)", "main")
            .textField("Title", "Магазин")
            .dropdown("Currency", ["Scoreboard (money)", "Item (emeralds, a custom item...)"], 0),
        player
    );
    if (res.canceled) return openShopCreator(player);
    const [id, title, cur] = res.formValues;
    const clean = id.trim();
    if (!shop_VALID_ID.test(clean)) { player.sendMessage("§cInvalid ID! Use letters, numbers, _ or - only."); return createShop(player); }
    if (getShop(clean)) { player.sendMessage("§cA shop with that ID already exists!"); return createShop(player); }
    saveShop(shop_normalize({ id: clean, title: title.trim() || "Магазин", currency: cur }));
    player.sendMessage(`§aShop '${clean}' created! Check the currency in Settings, then add buttons.`);
    openShopActions(player, clean);
}

async function openShopActions(player, id) {
    const s = getShop(id);
    if (!s) return openShopCreator(player);
    const cur = s.currency === 1 ? `item ${s.currencyItem}` : `scoreboard "${s.objective}"`;
    const res = await shop_deps.showForm(
        new ActionFormData()
            .title(`Shop: ${s.id}`)
            .body(`Title: ${s.title}§r\nButtons: ${s.buttons.length}\nCurrency: §e${cur}§r (shown as "${currencyName(s)}")\nWho can open: §e${s.who || "everyone"}§r\nOpen: §e/scriptevent shop:open ${s.id}§r\nIn a command textbox: §escriptevent shop:open ${s.id}`)
            .button("Preview / Open")
            .button("Settings (title, body, currency...)")
            .button("Messages")
            .button("Edit Buttons")
            .button("Duplicate")
            .button("§cDelete Shop")
            .button("<- Back"),
        player
    );
    if (res.canceled) return;
    switch (res.selection) {
        case 0: return openShop(player, id, () => openShopActions(player, id));
        case 1: return editSettings(player, id);
        case 2: return editMessages(player, id);
        case 3: return openShopButtons(player, id);
        case 4: return duplicateShop(player, id);
        case 5:
            if (!(await shop_deps.confirmDelete(player, `shop "${id}"`))) return openShopActions(player, id);
            world.setDynamicProperty(shop_KEY + id, undefined);
            player.sendMessage(`§cShop '${id}' deleted.`);
            return openShopCreator(player);
    }
    openShopCreator(player);
}

async function duplicateShop(player, id) {
    const s = getShop(id);
    if (!s) return openShopCreator(player);
    const res = await shop_deps.showForm(new ModalFormData().title("Duplicate").textField("New shop ID", `${id}_2`), player);
    if (res.canceled) return openShopActions(player, id);
    const clean = String(res.formValues[0]).trim();
    if (!shop_VALID_ID.test(clean) || getShop(clean)) { player.sendMessage("§cInvalid or already used ID."); return duplicateShop(player, id); }
    saveShop({ ...s, id: clean, buttons: s.buttons.map((b) => ({ ...b, uid: newUid() })) });
    player.sendMessage(`§aShop copied to '${clean}'.`);
    openShopActions(player, clean);
}

async function editSettings(player, id) {
    const s = getShop(id);
    if (!s) return openShopCreator(player);
    const res = await shop_deps.showForm(
        new ModalFormData()
            .title(`Settings: ${s.id}`)
            .textField("Title ({player} {balance} {currency})", "Магазин", s.title)
            .textField("Body text, \\n = new line ({player} {balance} {currency})", "§7Баланс: §e{balance}{currency}", s.body)
            .textField("Sound when opened (optional)", "random.pop", s.sound)
            .textField("Who can open it: names or tags, comma-separated. Empty = everyone", "vip", s.who)
            .dropdown("Currency", ["Scoreboard (money)", "Item"], s.currency)
            .textField("Scoreboard objective (created automatically if missing)", "money", s.objective)
            .textField("Currency item: vanilla id or a custom item ID from the Item Giver", "minecraft:emerald", s.currencyItem)
            .textField("Currency name after prices (start with a space). Empty = auto", " монет", s.currencyName)
            .toggle("Ask for confirmation before buying / selling one", !!s.confirm)
            .toggle("Open the shop again after a purchase", !!s.reopen)
            .dropdown("Run button commands as", ["Server (works for non-ops, @s = the player)", "The player itself"], s.runAs === 1 ? 1 : 0),
        player
    );
    if (res.canceled) return openShopActions(player, id);
    const v = res.formValues;
    if (v[4] === 0 && !/^[a-zA-Z0-9_\-.:]+$/.test(String(v[5]).trim())) { player.sendMessage("§cObjective name: letters, numbers, _ - . : only."); return editSettings(player, id); }
    if (v[4] === 1 && !resolveItem(v[6])) { player.sendMessage(`§cItem '${v[6]}' not found (vanilla id or custom item ID).`); return editSettings(player, id); }
    Object.assign(s, {
        title: String(v[0]).trim() || s.id, body: String(v[1]), sound: String(v[2]).trim(), who: String(v[3]).trim(), currency: v[4],
        objective: String(v[5]).trim() || "money", currencyItem: String(v[6]).trim() || "minecraft:emerald", currencyName: String(v[7]),
        confirm: v[8] ? 1 : 0, reopen: v[9] ? 1 : 0, runAs: v[10]
    });
    saveShop(s);
    player.sendMessage("§aShop settings saved.");
    openShopActions(player, id);
}

async function editMessages(player, id) {
    const s = getShop(id);
    if (!s) return openShopCreator(player);
    const keys = Object.keys(MSG_DEFAULTS);
    const labels = {
        msgBought: "Bought ({item} {amount} {price} {currency} {balance} {qty})",
        msgSold: "Sold ({item} {amount} {price} {currency} {balance} {qty})",
        msgNoMoney: "Not enough money ({price} {balance} {currency})",
        msgNoItems: "Not enough items to sell ({item} {amount})",
        msgFull: "Inventory full",
        msgLimit: "Purchase limit reached ({limit})",
        msgNoPerm: "No permission to open the shop"
    };
    const form = new ModalFormData().title(`Messages: ${s.id}`);
    for (const k of keys) form.textField(`${labels[k]}. Empty = default`, MSG_DEFAULTS[k], s[k] === MSG_DEFAULTS[k] ? "" : s[k]);
    const res = await shop_deps.showForm(form, player);
    if (res.canceled) return openShopActions(player, id);
    keys.forEach((k, i) => { s[k] = String(res.formValues[i]).trim() || MSG_DEFAULTS[k]; });
    saveShop(s);
    player.sendMessage("§aShop messages saved.");
    openShopActions(player, id);
}

async function openShopButtons(player, id) {
    const s = getShop(id);
    if (!s) return openShopCreator(player);
    const form = new ActionFormData().title(`Buttons: ${s.id}`).body("Select a button to edit, or add a new one:").button("§a+ Add Button");
    s.buttons.forEach((b, i) => {
        const what = b.type === "buy" || b.type === "sell" ? `${b.type} ${b.item || "-"} x${b.amount} for ${b.price}` : `${b.type} ${b.target || ""}`;
        form.button(`${i + 1}. ${buttonLabel(player, s, b).split("\n")[0]}\n§8${what}`);
    });
    form.button("<- Back");
    const res = await shop_deps.showForm(form, player);
    if (res.canceled) return;
    if (res.selection === 0) return editShopButton(player, id, -1);
    if (res.selection === s.buttons.length + 1) return openShopActions(player, id);
    editShopButton(player, id, res.selection - 1);
}

async function editShopButton(player, id, index) {
    const s = getShop(id);
    if (!s) return openShopCreator(player);
    const ex = index >= 0 ? s.buttons[index] : null;
    const f = (k, d = "") => (ex ? String(ex[k] ?? d) : d);

    const modal = new ModalFormData()
        .title(ex ? "Edit Button" : "Add Button")
        .dropdown("Button type", TYPE_NAMES, ex ? Math.max(0, TYPES.indexOf(ex.type)) : 0)
        .textField("Button text ({item} {amount} {price} {currency} {balance} {left} {limit}). Empty = automatic", "§2Купить {item} x{amount}\\n§8{price}{currency}", f("text"))
        .textField("Icon path (optional)", "textures/items/diamond", f("icon"))
        .textField("Item: vanilla id or a custom item ID from the Item Giver (buy: optional, then only commands run)", "minecraft:diamond", f("item"))
        .textField("Item name for {item}. Empty = automatic", "Алмаз", f("name"))
        .textField("Amount per purchase / sale", "1", f("amount", "1"))
        .textField("Price per purchase / sale (buy: costs, sell: player gets)", "10", f("price", "0"))
        .textField("Max quantity at once (above 1 shows a slider)", "64", f("maxQty", "1"))
        .textField("Purchase limit per player. Empty = unlimited", "1", f("limit"))
        .textField("Who sees this button: names or tags. Empty = everyone", "vip", f("who"))
        .textField("Commands after buying / selling (or on click for 'Run commands'), separated by ';' ({player} {item} {amount} {price} {qty})", "give \"{player}\" diamond_sword; say {player} bought {item}", f("commands"))
        .textField("Shop ID (category) or form ID to open (for those types)", "weapons", f("target"))
        .textField("Sound on click (optional)", "random.click", f("sound"))
        .textField(`Position (1-${ex ? s.buttons.length : s.buttons.length + 1})`, "1", String(ex ? index + 1 : s.buttons.length + 1));
    if (ex) modal.toggle("Reset purchase limits for everyone", false).toggle("§cDelete this button", false);

    const res = await shop_deps.showForm(modal, player);
    if (res.canceled) return openShopButtons(player, id);
    const v = res.formValues;
    const [typeIdx, text, icon, item, name, amount, price, maxQty, limit, who, commands, target, sound, posStr, reset, del] = v;
    if (ex && del) {
        if (!(await shop_deps.confirmDelete(player, "this shop button"))) return openShopButtons(player, id);
        s.buttons.splice(index, 1);
        saveShop(s);
        player.sendMessage("§cButton deleted.");
        return openShopButtons(player, id);
    }

    const type = TYPES[typeIdx];
    const again = () => editShopButton(player, id, index);
    if ((type === "buy" || type === "sell") && String(item).trim() && !resolveItem(item)) { player.sendMessage(`§cItem '${item}' not found (vanilla id or custom item ID).`); return again(); }
    if (type === "sell" && !String(item).trim()) { player.sendMessage("§cA sell button needs an item."); return again(); }
    if (type === "buy" && !String(item).trim() && !String(commands).trim()) { player.sendMessage("§cA buy button needs an item or commands."); return again(); }
    if (!(posInt(amount, 0) > 0) || !(Number(price) >= 0) || !(posInt(maxQty, 0) > 0)) { player.sendMessage("§cAmount and max quantity must be 1 or more, price 0 or more."); return again(); }
    if (String(limit).trim() && !(posInt(limit, 0) > 0)) { player.sendMessage("§cLimit must be 1 or more, or empty."); return again(); }
    const tgt = String(target).trim();
    if (type === "shop" && (!tgt || !getShop(tgt))) { player.sendMessage(`§cShop '${tgt}' doesn't exist. Create it first.`); return again(); }
    if (type === "shop" && tgt === s.id) { player.sendMessage("§cA shop can't open itself."); return again(); }
    if (type === "form" && (!tgt || !shop_deps.getCustomForm(tgt))) player.sendMessage(`§eWarning: form '${tgt}' doesn't exist yet.`);

    const btn = {
        type, text: String(text).trim(), icon: String(icon).trim(), item: String(item).trim(), name: String(name).trim(),
        amount: String(amount).trim(), price: String(nonNeg(price)), maxQty: String(maxQty).trim(), limit: String(limit).trim(),
        who: String(who).trim(), commands: String(commands).trim(), target: tgt, sound: String(sound).trim(),
        uid: ex && !reset ? ex.uid : newUid() // a new uid = everybody's purchase count starts at 0
    };
    if (ex) s.buttons.splice(index, 1);
    let pos = (parseInt(posStr) || s.buttons.length + 1) - 1;
    pos = Math.max(0, Math.min(s.buttons.length, pos));
    s.buttons.splice(pos, 0, btn);
    saveShop(s);
    player.sendMessage(ex && reset ? "§aButton saved, purchase limits reset." : "§aButton saved.");
    openShopButtons(player, id);
}

// ───────────── scriptevents ─────────────
// shop:open <id> (anyone, the shop's permission applies) | shop:menu | shop:list | shop:player <name> <id> | shop:money <name> [amount] [shop] (owner)
export function handleShopEvent(sender, event) {
    const sub = event.id.slice("shop:".length);
    const arg = String(event.message || "").trim();
    if (sub === "open") { if (!arg) { sender.sendMessage("§eИспользование: /scriptevent shop:open <id>"); return; } openShop(sender, arg.split(/\s+/)[0]); return; }
    if (!shop_deps.isOwner(sender)) { sender.sendMessage("§cYou don't have permission to do this."); return; }
    if (sub === "menu") return openShopCreator(sender);
    if (sub === "list") {
        const shops = getShops();
        sender.sendMessage(shops.length ? shops.map((s) => `§e${s.id} §7- ${s.title}§r§7 - ${s.buttons.length} buttons`).join("\n") : "§7No shops.");
        return;
    }
    if (sub === "player") {
        const [name, id] = arg.replace(/"/g, "").split(/\s+/);
        const t = world.getAllPlayers().find((p) => p.name.toLowerCase() === String(name || "").toLowerCase());
        if (!t || !id) { sender.sendMessage("§cUse shop:player <online player> <shop id>."); return; }
        openShop(t, id);
        return;
    }
    if (sub === "money") {
        const [name, amount, id] = arg.replace(/"/g, "").split(/\s+/);
        const t = world.getAllPlayers().find((p) => p.name.toLowerCase() === String(name || "").toLowerCase());
        const s = getShop(id || "") || getShops()[0] || shop_normalize({ id: "_" });
        if (!t) { sender.sendMessage("§cUse shop:money <online player> [amount to add] [shop id]."); return; }
        if (amount !== undefined && Number.isFinite(Number(amount))) {
            const n = Math.floor(Number(amount));
            if (n >= 0) earn(t, s, n); else pay(t, s, -n);
        }
        sender.sendMessage(`§e${t.name}: §f${balance(t, s)}${currencyName(s)}`);
        return;
    }
    sender.sendMessage("§cUse shop:open <id>, shop:menu, shop:list, shop:player <name> <id> or shop:money <name> [amount] [shop].");
}

export function initShop(d) {
    shop_deps = d;
}
