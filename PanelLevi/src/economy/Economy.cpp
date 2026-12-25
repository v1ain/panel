#include "economy/Economy.h"

#include "core/Core.h"
#include "core/FormUtil.h"
#include "core/JsonUtil.h"

#include "ll/api/form/CustomForm.h"
#include "ll/api/form/SimpleForm.h"
#include "mc/world/Container.h"
#include "mc/world/item/ItemStack.h"

#include <unordered_map>
#include <vector>

namespace panel::economy {

namespace {

constexpr const char* CRAFT_PREFIX = "custom_craft_";
constexpr const char* SHOP_PREFIX  = "shop_";

struct Ingredient {
    std::string itemId;
    int         count = 1;
};

struct CraftRecipe {
    std::string             id;
    std::string             name;
    std::vector<Ingredient> inputs;
    std::vector<Ingredient> outputs;
    std::string             commands;
    bool                    adminOnly = false;
};

struct ShopButton {
    std::string label;
    std::string mode; // "buy" or "sell"
    std::string itemId;
    int         amount = 1;
    int         price  = 10;
    std::string commands;
};

struct Shop {
    std::string             id;
    std::string             title;
    std::string             objective = "money";
    std::string             currency  = "$";
    std::string             body;
    std::vector<ShopButton> buttons;
};

std::unordered_map<std::string, CraftRecipe> gCrafts;
std::unordered_map<std::string, Shop>        gShops;

std::vector<Ingredient> parseItems(std::string const& text) {
    std::vector<Ingredient> out;
    for (auto const& tok : core::splitList(text, ',')) {
        size_t star = tok.find('*');
        if (star == std::string::npos) {
            out.push_back({core::trim(tok), 1});
        } else {
            out.push_back({core::trim(tok.substr(0, star)), core::toInt(tok.substr(star + 1), 1, 1, 640)});
        }
    }
    return out;
}

std::string itemsToStr(std::vector<Ingredient> const& v) {
    std::vector<std::string> parts;
    for (auto const& ing : v) parts.push_back(ing.itemId + "*" + std::to_string(ing.count));
    return core::join(parts, ", ");
}

int countPlayerItem(Player& player, std::string const& itemId) {
    int total = 0;
    auto const& inv = player.getInventory();
    for (int i = 0; i < inv.getContainerSize(); ++i) {
        auto const& stack = inv.getItem(i);
        if (!stack.isNull() && core::idMatcher(itemId, stack.getTypeName())) {
            total += stack.mCount;
        }
    }
    return total;
}

void removePlayerItem(Player& player, std::string const& itemId, int amount) {
    core::runConsoleCommand("clear \"" + player.getRealName() + "\" " + itemId + " 0 " + std::to_string(amount));
}

void givePlayerItem(Player& player, std::string const& itemId, int amount) {
    core::runConsoleCommand("give \"" + player.getRealName() + "\" " + itemId + " " + std::to_string(amount));
}

void loadAll() {
    gCrafts.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(CRAFT_PREFIX)) {
        CraftRecipe r;
        r.id        = k.substr(std::char_traits<char>::length(CRAFT_PREFIX));
        r.name      = jsonutil::getStr(j, "name", r.id);
        r.inputs    = parseItems(jsonutil::getStr(j, "inputs"));
        r.outputs   = parseItems(jsonutil::getStr(j, "outputs"));
        r.commands  = jsonutil::getStr(j, "commands");
        r.adminOnly = jsonutil::getBool(j, "adminOnly", false);
        gCrafts[r.id] = std::move(r);
    }

    gShops.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(SHOP_PREFIX)) {
        Shop s;
        s.id        = k.substr(std::char_traits<char>::length(SHOP_PREFIX));
        s.title     = jsonutil::getStr(j, "title", s.id);
        s.objective = jsonutil::getStr(j, "objective", "money");
        s.currency  = jsonutil::getStr(j, "currency", "$");
        s.body      = jsonutil::getStr(j, "body");
        if (j.contains("buttons") && j["buttons"].is_array()) {
            for (auto const& bj : j["buttons"]) {
                ShopButton b;
                b.label    = jsonutil::getStr(bj, "label");
                b.mode     = jsonutil::getStr(bj, "mode", "buy");
                b.itemId   = jsonutil::getStr(bj, "itemId");
                b.amount   = jsonutil::getInt(bj, "amount", 1);
                b.price    = jsonutil::getInt(bj, "price", 10);
                b.commands = jsonutil::getStr(bj, "commands");
                s.buttons.push_back(std::move(b));
            }
        }
        gShops[s.id] = std::move(s);
    }
}

void saveCraft(CraftRecipe const& r) {
    core::dbSetJson(CRAFT_PREFIX + r.id, {
        {"name", r.name}, {"inputs", itemsToStr(r.inputs)}, {"outputs", itemsToStr(r.outputs)},
        {"commands", r.commands}, {"adminOnly", r.adminOnly}
    });
    gCrafts[r.id] = r;
}

void saveShop(Shop const& s) {
    nlohmann::json btns = nlohmann::json::array();
    for (auto const& b : s.buttons) {
        btns.push_back({
            {"label", b.label}, {"mode", b.mode}, {"itemId", b.itemId},
            {"amount", b.amount}, {"price", b.price}, {"commands", b.commands}
        });
    }
    core::dbSetJson(SHOP_PREFIX + s.id, {
        {"title", s.title}, {"objective", s.objective}, {"currency", s.currency},
        {"body", s.body}, {"buttons", btns}
    });
    gShops[s.id] = s;
}

void tryCraft(Player& player, CraftRecipe const& r) {
    if (r.adminOnly && !core::isAdmin(player)) {
        core::sendChat(player, "§cYou cannot use this recipe.");
        return;
    }
    for (auto const& ing : r.inputs) {
        if (countPlayerItem(player, ing.itemId) < ing.count) {
            core::sendChat(player, "§cMissing: §f" + std::to_string(ing.count) + "x " + core::prettyId(ing.itemId));
            return;
        }
    }
    for (auto const& ing : r.inputs) removePlayerItem(player, ing.itemId, ing.count);
    for (auto const& out : r.outputs) givePlayerItem(player, out.itemId, out.count);
    for (auto const& line : core::splitList(r.commands, '\n')) {
        core::runConsoleCommand(core::fillText(line, {{"player", player.getRealName()}}));
    }
    core::sendChat(player, "§aCrafted §f" + r.name + "§a!");
}

} // namespace

void init() { loadAll(); }

void openCraftMenu(Player& player) {
    ll::form::SimpleForm form("§6Custom Crafts", "Select a recipe:");
    for (auto const& [_, r] : gCrafts) {
        if (r.adminOnly && !core::isAdmin(player)) continue;
        form.appendButton("§f" + r.name + "\n§7" + itemsToStr(r.inputs), "", "path", [r](Player& p) {
            tryCraft(p, r);
        });
    }
    form.sendTo(player);
}

void openCraftsAdminMenu(Player& player) {
    ll::form::SimpleForm form("§6Manage Crafts", std::to_string(gCrafts.size()) + " recipe(s)");
    form.appendButton("§a+ New Recipe", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aNew Craft Recipe");
        f.appendInput("id", "Recipe ID", "emerald_pick")
         .appendInput("name", "Display Name", "Emerald Pickaxe")
         .appendInput("inputs", "Inputs (id*count, ...)", "minecraft:emerald*3, minecraft:stick*2")
         .appendInput("outputs", "Outputs (id*count, ...)", "minecraft:diamond_pickaxe*1")
         .appendInput("commands", "Bonus Commands (one per line)", "")
         .appendToggle("adminOnly", "Admin Only", false);
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openCraftsAdminMenu(pl);
            CraftRecipe r;
            r.id        = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (r.id.empty()) return openCraftsAdminMenu(pl);
            r.name      = formutil::getCustomStr(res, "name", r.id);
            r.inputs    = parseItems(formutil::getCustomStr(res, "inputs"));
            r.outputs   = parseItems(formutil::getCustomStr(res, "outputs"));
            r.commands  = formutil::getCustomStr(res, "commands");
            r.adminOnly = formutil::getCustomBool(res, "adminOnly", false);
            saveCraft(r);
            core::sendChat(pl, "§aSaved recipe §f" + r.name);
            openCraftsAdminMenu(pl);
        });
    });
    for (auto const& [id, r] : gCrafts) {
        form.appendButton("§f" + r.name + "\n§7ID: " + id, "", "path", [id, r](Player& p) {
            ll::form::SimpleForm act("§6" + r.name, "Inputs: " + itemsToStr(r.inputs) + "\nOutputs: " + itemsToStr(r.outputs));
            act.appendButton("Test Craft", "", "path", [r](Player& pl) { tryCraft(pl, r); });
            act.appendButton("§cDelete", "", "path", [id](Player& pl) {
                formutil::confirmDelete(pl, id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(CRAFT_PREFIX + id);
                        gCrafts.erase(id);
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

void openShop(Player& player, std::string const& id) {
    auto it = gShops.find(core::toLower(id));
    if (it == gShops.end()) {
        core::sendChat(player, "§cShop not found: " + id);
        return;
    }
    Shop const& s = it->second;
    ll::form::SimpleForm form(s.title, s.body);
    for (auto const& b : s.buttons) {
        std::string lbl = b.label.empty()
            ? ((b.mode == "sell" ? "§eSell " : "§aBuy ") + std::to_string(b.amount) + "x " + core::prettyId(b.itemId) + " §7(" + s.currency + std::to_string(b.price) + ")")
            : b.label;
        form.appendButton(lbl, "", "path", [s, b](Player& p) {
            if (b.mode == "sell") {
                if (countPlayerItem(p, b.itemId) < b.amount) {
                    core::sendChat(p, "§cNot enough §f" + core::prettyId(b.itemId) + "§c.");
                    return;
                }
                removePlayerItem(p, b.itemId, b.amount);
                core::runConsoleCommand("scoreboard players add \"" + p.getRealName() + "\" " + s.objective + " " + std::to_string(b.price));
                core::sendChat(p, "§aSold " + std::to_string(b.amount) + "x " + core::prettyId(b.itemId) + " for " + s.currency + std::to_string(b.price));
            } else {
                core::runConsoleCommand("scoreboard players remove \"" + p.getRealName() + "\"[scores={" + s.objective + "=" + std::to_string(b.price) + "..}] " + s.objective + " " + std::to_string(b.price));
                if (!b.itemId.empty()) givePlayerItem(p, b.itemId, b.amount);
                core::sendChat(p, "§aPurchased " + std::to_string(b.amount) + "x " + core::prettyId(b.itemId) + " (" + s.currency + std::to_string(b.price) + ")");
            }
            for (auto const& line : core::splitList(b.commands, '\n')) {
                core::runConsoleCommand(core::fillText(line, {{"player", p.getRealName()}}));
            }
        });
    }
    form.sendTo(player);
}

void openShopCreator(Player& player) {
    ll::form::SimpleForm form("§2Shop Creator", std::to_string(gShops.size()) + " shop(s)");
    form.appendButton("§a+ Create Shop", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aNew Shop");
        f.appendInput("id", "Shop ID", "main_shop")
         .appendInput("title", "Title", "§2Main Shop")
         .appendInput("objective", "Scoreboard Objective", "money", "money")
         .appendInput("currency", "Currency Symbol", "$", "$")
         .appendInput("body", "Description", "Buy & sell items");
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openShopCreator(pl);
            Shop s;
            s.id        = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (s.id.empty()) return openShopCreator(pl);
            s.title     = formutil::getCustomStr(res, "title", s.id);
            s.objective = formutil::getCustomStr(res, "objective", "money");
            s.currency  = formutil::getCustomStr(res, "currency", "$");
            s.body      = formutil::getCustomStr(res, "body");
            saveShop(s);
            openShopCreator(pl);
        });
    });
    for (auto const& [id, s] : gShops) {
        form.appendButton("§f" + s.title + "\n§7ID: " + id + " | " + std::to_string(s.buttons.size()) + " item(s)", "", "path", [id, s](Player& p) {
            ll::form::SimpleForm act(s.title, "Objective: " + s.objective);
            act.appendButton("Open Shop", "", "path", [id](Player& pl) { openShop(pl, id); });
            act.appendButton("§a+ Add Button", "", "path", [id](Player& pl) {
                ll::form::CustomForm f("§aAdd Shop Button");
                f.appendInput("label", "Button Label (optional)", "")
                 .appendDropdown("mode", "Mode", {"buy", "sell"}, 0)
                 .appendInput("itemId", "Item ID", "minecraft:diamond")
                 .appendInput("amount", "Amount", "1", "1")
                 .appendInput("price", "Price", "100", "100")
                 .appendInput("commands", "Extra Commands", "");
                f.sendTo(pl, [id](Player& a, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
                    if (!res.has_value()) return openShopCreator(a);
                    auto it = gShops.find(id);
                    if (it == gShops.end()) return;
                    ShopButton b;
                    b.label    = formutil::getCustomStr(res, "label");
                    b.mode     = formutil::getCustomStr(res, "mode", "buy");
                    b.itemId   = formutil::getCustomStr(res, "itemId");
                    b.amount   = core::toInt(formutil::getCustomStr(res, "amount"), 1, 1, 640);
                    b.price    = core::toInt(formutil::getCustomStr(res, "price"), 10, 0, 100000000);
                    b.commands = formutil::getCustomStr(res, "commands");
                    it->second.buttons.push_back(std::move(b));
                    saveShop(it->second);
                    core::sendChat(a, "§aAdded button to shop §f" + id);
                    openShopCreator(a);
                });
            });
            act.appendButton("§cDelete Shop", "", "path", [id](Player& pl) {
                formutil::confirmDelete(pl, id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(SHOP_PREFIX + id);
                        gShops.erase(id);
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

} // namespace panel::economy
