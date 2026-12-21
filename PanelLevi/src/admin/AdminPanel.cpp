#include "admin/AdminPanel.h"

#include "anticheat/AntiCheat.h"
#include "combat/Combat.h"
#include "commands/Commands.h"
#include "core/Core.h"
#include "core/FormUtil.h"
#include "core/JsonUtil.h"
#include "economy/Economy.h"
#include "events/Events.h"
#include "structures/Structures.h"
#include "world/World.h"

#include "ll/api/chrono/GameChrono.h"
#include "ll/api/coro/CoroTask.h"
#include "ll/api/form/CustomForm.h"
#include "ll/api/form/SimpleForm.h"
#include "ll/api/thread/ServerThreadExecutor.h"

#include <atomic>
#include <unordered_map>
#include <vector>

namespace panel::admin {

namespace {

constexpr const char* BANS_KEY     = "admin_bans";
constexpr const char* MUTES_KEY    = "admin_mutes";
constexpr const char* FORMS_PREFIX = "custom_form_";
constexpr const char* WORLD_KEY    = "panel_world_cfg";
constexpr const char* BC_KEY       = "panel_autobroadcast";

struct ModerationRecord {
    std::string target;
    std::string reason;
    std::string by;
    int64_t     createdAtMs = 0;
    int64_t     expiresAtMs = 0; // 0 = permanent
};

struct FormButtonDef {
    std::string label;
    std::string action; // "commands", "form", "none"
    std::string value;
};

struct CustomFormDef {
    std::string                id;
    std::string                title;
    std::string                body;
    std::vector<FormButtonDef> buttons;
};

struct WorldCfg {
    bool        closeNether = false;
    bool        closeEnd    = false;
    std::string closedMsg   = "§cThis dimension is currently closed.";
    std::string owners; // comma-separated extra owners
    bool        killItemsEnabled = false;
    std::string killItemsList;
};

struct BroadcastCfg {
    bool        enabled     = false;
    int         intervalSec = 300;
    std::string messages; // newline separated
    size_t      index       = 0;
    int64_t     nextRunMs   = 0;
};

std::unordered_map<std::string, ModerationRecord> gBans;
std::unordered_map<std::string, ModerationRecord> gMutes;
std::unordered_map<std::string, CustomFormDef>    gForms;
WorldCfg                                          gWorld;
BroadcastCfg                                      gBc;
std::atomic<bool>                                 gRunning{false};

void loadModMap(std::string const& key, std::unordered_map<std::string, ModerationRecord>& out) {
    out.clear();
    auto j = core::dbGetJson(key, nlohmann::json::object());
    if (!j.is_object()) return;
    for (auto it = j.begin(); it != j.end(); ++it) {
        ModerationRecord r;
        r.target      = jsonutil::getStr(it.value(), "target", it.key());
        r.reason      = jsonutil::getStr(it.value(), "reason", "No reason");
        r.by          = jsonutil::getStr(it.value(), "by", "Console");
        r.createdAtMs = jsonutil::getI64(it.value(), "createdAtMs", 0);
        r.expiresAtMs = jsonutil::getI64(it.value(), "expiresAtMs", 0);
        out[core::toLower(it.key())] = std::move(r);
    }
}

void saveModMap(std::string const& key, std::unordered_map<std::string, ModerationRecord> const& map) {
    nlohmann::json j = nlohmann::json::object();
    for (auto const& [k, r] : map) {
        j[k] = {
            {"target", r.target}, {"reason", r.reason}, {"by", r.by},
            {"createdAtMs", r.createdAtMs}, {"expiresAtMs", r.expiresAtMs}
        };
    }
    core::dbSetJson(key, j);
}

void loadAll() {
    loadModMap(BANS_KEY, gBans);
    loadModMap(MUTES_KEY, gMutes);

    gForms.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(FORMS_PREFIX)) {
        CustomFormDef f;
        f.id    = k.substr(std::char_traits<char>::length(FORMS_PREFIX));
        f.title = jsonutil::getStr(j, "title", f.id);
        f.body  = jsonutil::getStr(j, "body");
        if (j.contains("buttons") && j["buttons"].is_array()) {
            for (auto const& bj : j["buttons"]) {
                f.buttons.push_back({
                    jsonutil::getStr(bj, "label"),
                    jsonutil::getStr(bj, "action", "commands"),
                    jsonutil::getStr(bj, "value")
                });
            }
        }
        gForms[f.id] = std::move(f);
    }

    auto jw = core::dbGetJson(WORLD_KEY);
    gWorld.closeNether      = jsonutil::getBool(jw, "closeNether", false);
    gWorld.closeEnd         = jsonutil::getBool(jw, "closeEnd", false);
    gWorld.closedMsg        = jsonutil::getStr(jw, "closedMsg", gWorld.closedMsg);
    gWorld.owners           = jsonutil::getStr(jw, "owners");
    gWorld.killItemsEnabled = jsonutil::getBool(jw, "killItemsEnabled", false);
    gWorld.killItemsList    = jsonutil::getStr(jw, "killItemsList");

    auto jb = core::dbGetJson(BC_KEY);
    gBc.enabled     = jsonutil::getBool(jb, "enabled", false);
    gBc.intervalSec = jsonutil::getInt(jb, "intervalSec", 300);
    gBc.messages    = jsonutil::getStr(jb, "messages");
    gBc.nextRunMs   = core::nowMs() + gBc.intervalSec * 1000LL;
}

void saveForm(CustomFormDef const& f) {
    nlohmann::json btns = nlohmann::json::array();
    for (auto const& b : f.buttons) {
        btns.push_back({{"label", b.label}, {"action", b.action}, {"value", b.value}});
    }
    core::dbSetJson(FORMS_PREFIX + f.id, {{"title", f.title}, {"body", f.body}, {"buttons", btns}});
    gForms[f.id] = f;
}

void saveWorld() {
    core::dbSetJson(WORLD_KEY, {
        {"closeNether", gWorld.closeNether}, {"closeEnd", gWorld.closeEnd},
        {"closedMsg", gWorld.closedMsg}, {"owners", gWorld.owners},
        {"killItemsEnabled", gWorld.killItemsEnabled}, {"killItemsList", gWorld.killItemsList}
    });
}

void saveBc() {
    core::dbSetJson(BC_KEY, {
        {"enabled", gBc.enabled}, {"intervalSec", gBc.intervalSec}, {"messages", gBc.messages}
    });
}

void purgeExpired(std::string const& key, std::unordered_map<std::string, ModerationRecord>& map) {
    int64_t now = core::nowMs();
    bool dirty = false;
    for (auto it = map.begin(); it != map.end();) {
        if (it->second.expiresAtMs > 0 && now >= it->second.expiresAtMs) {
            it = map.erase(it);
            dirty = true;
        } else {
            ++it;
        }
    }
    if (dirty) saveModMap(key, map);
}

void tickAdmin() {
    purgeExpired(BANS_KEY, gBans);
    purgeExpired(MUTES_KEY, gMutes);

    // Enforce closed dimensions
    if (gWorld.closeNether || gWorld.closeEnd) {
        for (auto* p : core::getOnlinePlayers()) {
            if (!p || isAdmin(*p)) continue;
            auto dim = core::dimKeyOf(p->getDimensionId());
            if ((dim == "nether" && gWorld.closeNether) || (dim == "the_end" && gWorld.closeEnd)) {
                core::teleportPlayer(*p, "overworld", 0.5, 80.0, 0.5);
                core::sendChat(*p, gWorld.closedMsg);
            }
        }
    }

    // Auto-broadcast
    int64_t now = core::nowMs();
    if (gBc.enabled && now >= gBc.nextRunMs) {
        auto lines = core::splitList(gBc.messages, '\n');
        if (!lines.empty()) {
            core::broadcast(events::fillEventText(lines[gBc.index % lines.size()]));
            gBc.index += 1;
        }
        gBc.nextRunMs = now + std::max(10, gBc.intervalSec) * 1000LL;
    }
}

std::string banMsg(ModerationRecord const& r) {
    std::string dur = r.expiresAtMs > 0
        ? core::formatDurationMs(std::max<int64_t>(0, r.expiresAtMs - core::nowMs()))
        : "Permanent";
    return "§cBanned by " + r.by + "\n§7Reason: §f" + r.reason + "\n§7Duration: §e" + dur;
}

} // namespace

void init() {
    loadAll();
    core::setAdminChecker([](Player const& p) {
        if (core::isOp(p)) return true;
        auto name = core::toLower(p.getRealName());
        for (auto const& o : core::splitList(gWorld.owners, ',')) {
            if (core::toLower(o) == name) return true;
        }
        return false;
    });

    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            tickAdmin();
            co_await ll::chrono::ticks{40};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void shutdown() { gRunning.store(false); }

bool isAdmin(Player const& player) { return core::isAdmin(player); }

bool isMuted(Player const& player) {
    purgeExpired(MUTES_KEY, gMutes);
    return gMutes.count(core::toLower(player.getRealName())) > 0;
}

bool isBanned(std::string const& name, std::string& outReason) {
    purgeExpired(BANS_KEY, gBans);
    auto it = gBans.find(core::toLower(name));
    if (it == gBans.end()) return false;
    outReason = banMsg(it->second);
    return true;
}

bool checkJoinBan(Player& player) {
    std::string reason;
    if (isBanned(player.getRealName(), reason)) {
        core::runConsoleCommand("kick \"" + player.getRealName() + "\" " + reason);
        return true;
    }
    return false;
}

void performBan(Player* admin, std::string const& target, std::string const& reason, int64_t durationMs) {
    ModerationRecord r;
    r.target      = target;
    r.reason      = reason.empty() ? "No reason provided" : reason;
    r.by          = admin ? admin->getRealName() : "Console";
    r.createdAtMs = core::nowMs();
    r.expiresAtMs = durationMs > 0 ? r.createdAtMs + durationMs : 0;
    gBans[core::toLower(target)] = r;
    saveModMap(BANS_KEY, gBans);
    if (auto* p = core::findOnlinePlayer(target)) {
        core::runConsoleCommand("kick \"" + p->getRealName() + "\" " + banMsg(r));
    }
    if (admin) core::sendChat(*admin, "§aBanned §f" + target + " §7(" + core::formatDurationMs(durationMs) + ")");
}

void performUnban(Player* admin, std::string const& target) {
    auto k = core::toLower(target);
    if (gBans.erase(k) > 0) {
        saveModMap(BANS_KEY, gBans);
        if (admin) core::sendChat(*admin, "§aUnbanned §f" + target);
    } else if (admin) {
        core::sendChat(*admin, "§ePlayer is not banned: " + target);
    }
}

void performKick(Player* admin, std::string const& target, std::string const& reason) {
    std::string msg = reason.empty() ? "Kicked by staff" : reason;
    core::runConsoleCommand("kick \"" + target + "\" §c" + msg);
    if (admin) core::sendChat(*admin, "§aKicked §f" + target);
}

void performMute(Player* admin, std::string const& target, std::string const& reason, int64_t durationMs) {
    ModerationRecord r;
    r.target      = target;
    r.reason      = reason.empty() ? "No reason provided" : reason;
    r.by          = admin ? admin->getRealName() : "Console";
    r.createdAtMs = core::nowMs();
    r.expiresAtMs = durationMs > 0 ? r.createdAtMs + durationMs : 0;
    gMutes[core::toLower(target)] = r;
    saveModMap(MUTES_KEY, gMutes);
    if (auto* p = core::findOnlinePlayer(target)) {
        core::sendChat(*p, "§cYou have been muted. Reason: §f" + r.reason);
    }
    if (admin) core::sendChat(*admin, "§aMuted §f" + target + " §7(" + core::formatDurationMs(durationMs) + ")");
}

void performUnmute(Player* admin, std::string const& target) {
    auto k = core::toLower(target);
    if (gMutes.erase(k) > 0) {
        saveModMap(MUTES_KEY, gMutes);
        if (admin) core::sendChat(*admin, "§aUnmuted §f" + target);
    } else if (admin) {
        core::sendChat(*admin, "§ePlayer is not muted: " + target);
    }
}

void onPlayerChat(Player& player, std::string const& msg, bool& cancelled) {
    if (commands::handleChatCommand(player, msg)) {
        cancelled = true;
        return;
    }
    if (isMuted(player)) {
        cancelled = true;
        core::sendChat(player, "§cYou are muted and cannot send chat messages.");
    }
}

void onPlayerDeath(Player&, Player* killer) {
    if (!gWorld.killItemsEnabled || !killer) return;
    for (auto const& tok : core::splitList(gWorld.killItemsList, ',')) {
        size_t star = tok.find('*');
        std::string id = core::trim(star == std::string::npos ? tok : tok.substr(0, star));
        int count = star == std::string::npos ? 1 : core::toInt(tok.substr(star + 1), 1, 1, 64);
        core::runConsoleCommand("give \"" + killer->getRealName() + "\" " + id + " " + std::to_string(count));
    }
}

// ---- Menus ----
void openMainMenu(Player& player) {
    ll::form::SimpleForm form("§l§6PanelLL §r§7(1.21.51)", "LeviLamina Server Admin Panel");
    form.appendButton("§cModeration (Ban / Mute / Kick)", "", "path", [](Player& p) { openAdminMenu(p); });
    form.appendButton("§eEvents & Schedules", "", "path", [](Player& p) { events::openEventsMenu(p); });
    form.appendButton("§9Regions", "", "path", [](Player& p) { worldsys::openRegionsMenu(p); });
    form.appendButton("§bZones", "", "path", [](Player& p) { worldsys::openZonesMenu(p); });
    form.appendButton("§6AutoMines", "", "path", [](Player& p) { worldsys::openAutoMineMenu(p); });
    form.appendButton("§4World Border", "", "path", [](Player& p) { worldsys::openBorderMenu(p); });
    form.appendButton("§3Structures & Saved Entities", "", "path", [](Player& p) {
        ll::form::SimpleForm sub("§3Structures", "Choose a tool:");
        sub.appendButton("Custom Structures", "", "path", [](Player& pl) { structures::openStructuresMenu(pl); });
        sub.appendButton("Saved Entities", "", "path", [](Player& pl) { structures::openSavedEntitiesMenu(pl); });
        sub.sendTo(p);
    });
    form.appendButton("§6Combat (Java / FairPvP / HeartSteal)", "", "path", [](Player& p) {
        ll::form::SimpleForm sub("§6Combat Systems", "Choose a system:");
        sub.appendButton("Java Combat Mechanics", "", "path", [](Player& pl) { combat::openJavaMenu(pl); });
        sub.appendButton("Fair PvP", "", "path", [](Player& pl) { combat::openFairMenu(pl); });
        sub.appendButton("HeartSteal (Native Health)", "", "path", [](Player& pl) { combat::openHeartMenu(pl); });
        sub.sendTo(p);
    });
    form.appendButton("§cAntiCheat", "", "path", [](Player& p) { anticheat::openAntiCheatMenu(p); });
    form.appendButton("§2Economy (Shops & Crafts)", "", "path", [](Player& p) {
        ll::form::SimpleForm sub("§2Economy", "Choose a tool:");
        sub.appendButton("Shop Creator", "", "path", [](Player& pl) { economy::openShopCreator(pl); });
        sub.appendButton("Custom Crafts (Admin)", "", "path", [](Player& pl) { economy::openCraftsAdminMenu(pl); });
        sub.appendButton("Custom Crafts (Player)", "", "path", [](Player& pl) { economy::openCraftMenu(pl); });
        sub.sendTo(p);
    });
    form.appendButton("§aCommands & RTP", "", "path", [](Player& p) {
        ll::form::SimpleForm sub("§aCommands & RTP", "Choose a tool:");
        sub.appendButton("Custom Commands Creator", "", "path", [](Player& pl) { commands::openCommandsCreator(pl); });
        sub.appendButton("RTP Settings", "", "path", [](Player& pl) { commands::openRtpMenu(pl); });
        sub.appendButton("Help Menu", "", "path", [](Player& pl) { commands::openHelpMenu(pl, 0); });
        sub.sendTo(p);
    });
    form.appendButton("§dCustom Forms", "", "path", [](Player& p) { openFormCreator(p); });
    form.appendButton("§eBroadcasts", "", "path", [](Player& p) { openBroadcastMenu(p); });
    form.appendButton("§7World Settings", "", "path", [](Player& p) { openWorldSettingsMenu(p); });
    form.sendTo(player);
}

void openAdminMenu(Player& player) {
    ll::form::SimpleForm form("§cModeration", "Bans: " + std::to_string(gBans.size()) + " | Mutes: " + std::to_string(gMutes.size()));
    form.appendButton("§cBan Player", "", "path", [](Player& p) {
        ll::form::CustomForm f("§cBan Player");
        f.appendInput("target", "Player Name", "")
         .appendInput("duration", "Duration (e.g. 1d, 2h, perm)", "perm")
         .appendInput("reason", "Reason", "Rule violation");
        f.sendTo(p, [](Player& a, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return;
            performBan(&a, formutil::getCustomStr(res, "target"), formutil::getCustomStr(res, "reason"), core::parseDurationMs(formutil::getCustomStr(res, "duration")));
        });
    });
    form.appendButton("§eMute Player", "", "path", [](Player& p) {
        ll::form::CustomForm f("§eMute Player");
        f.appendInput("target", "Player Name", "")
         .appendInput("duration", "Duration (e.g. 30m, 1h, perm)", "30m")
         .appendInput("reason", "Reason", "Spam");
        f.sendTo(p, [](Player& a, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return;
            performMute(&a, formutil::getCustomStr(res, "target"), formutil::getCustomStr(res, "reason"), core::parseDurationMs(formutil::getCustomStr(res, "duration")));
        });
    });
    form.appendButton("§6Kick Player", "", "path", [](Player& p) {
        ll::form::CustomForm f("§6Kick Player");
        f.appendInput("target", "Player Name", "")
         .appendInput("reason", "Reason", "Kicked by admin");
        f.sendTo(p, [](Player& a, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return;
            performKick(&a, formutil::getCustomStr(res, "target"), formutil::getCustomStr(res, "reason"));
        });
    });
    form.appendButton("§aBan List (" + std::to_string(gBans.size()) + ")", "", "path", [](Player& p) {
        ll::form::SimpleForm list("§cActive Bans", "Tap a player to unban:");
        for (auto const& [k, r] : gBans) {
            list.appendButton("§f" + r.target + "\n§7" + r.reason, "", "path", [target = r.target](Player& a) {
                performUnban(&a, target);
            });
        }
        list.sendTo(p);
    });
    form.appendButton("§aMute List (" + std::to_string(gMutes.size()) + ")", "", "path", [](Player& p) {
        ll::form::SimpleForm list("§eActive Mutes", "Tap a player to unmute:");
        for (auto const& [k, r] : gMutes) {
            list.appendButton("§f" + r.target + "\n§7" + r.reason, "", "path", [target = r.target](Player& a) {
                performUnmute(&a, target);
            });
        }
        list.sendTo(p);
    });
    form.sendTo(player);
}

void openBroadcastMenu(Player& player) {
    ll::form::SimpleForm form("§eBroadcasts", "Auto-broadcast: " + std::string(gBc.enabled ? "§aON" : "§cOFF"));
    form.appendButton("Send Broadcast Now", "", "path", [](Player& p) {
        ll::form::CustomForm f("§eSend Broadcast");
        f.appendInput("msg", "Message", "§6[Server] Hello!");
        f.sendTo(p, [](Player&, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return;
            auto m = formutil::getCustomStr(res, "msg");
            if (!m.empty()) core::broadcast(events::fillEventText(m));
        });
    });
    form.appendButton("Auto-Broadcast Settings", "", "path", [](Player& p) {
        ll::form::CustomForm f("§eAuto-Broadcast");
        f.appendToggle("enabled", "Enabled", gBc.enabled)
         .appendInput("interval", "Interval (seconds)", "300", std::to_string(gBc.intervalSec))
         .appendInput("messages", "Messages (one per line)", "", gBc.messages);
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return;
            gBc.enabled     = formutil::getCustomBool(res, "enabled", gBc.enabled);
            gBc.intervalSec = core::toInt(formutil::getCustomStr(res, "interval"), 300, 10, 86400);
            gBc.messages    = formutil::getCustomStr(res, "messages");
            gBc.nextRunMs   = core::nowMs() + gBc.intervalSec * 1000LL;
            saveBc();
            core::sendChat(pl, "§aSaved auto-broadcast.");
        });
    });
    form.sendTo(player);
}

void openFormCreator(Player& player) {
    ll::form::SimpleForm form("§dCustom Forms", std::to_string(gForms.size()) + " form(s)");
    form.appendButton("§a+ Create Form", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aNew Custom Form");
        f.appendInput("id", "Form ID", "rules")
         .appendInput("title", "Title", "§dServer Rules")
         .appendInput("body", "Body Text", "Welcome!");
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return;
            CustomFormDef def;
            def.id = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (def.id.empty()) return;
            def.title = formutil::getCustomStr(res, "title", def.id);
            def.body  = formutil::getCustomStr(res, "body");
            saveForm(def);
            openFormCreator(pl);
        });
    });
    for (auto const& [id, fdef] : gForms) {
        form.appendButton("§f" + fdef.title + "\n§7ID: " + id, "", "path", [id, fdef](Player& p) {
            ll::form::SimpleForm act(fdef.title, "Buttons: " + std::to_string(fdef.buttons.size()));
            act.appendButton("Open Form", "", "path", [id](Player& pl) { openCustomForm(pl, id); });
            act.appendButton("§a+ Add Button", "", "path", [id](Player& pl) {
                ll::form::CustomForm bf("§aAdd Button");
                bf.appendInput("label", "Label", "Spawn")
                  .appendDropdown("action", "Action", {"commands", "form", "none"}, 0)
                  .appendInput("value", "Command(s) or Form ID", "tp {player} 0 80 0");
                bf.sendTo(pl, [id](Player& a, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
                    if (!res.has_value()) return;
                    auto it = gForms.find(id);
                    if (it == gForms.end()) return;
                    it->second.buttons.push_back({
                        formutil::getCustomStr(res, "label"),
                        formutil::getCustomStr(res, "action", "commands"),
                        formutil::getCustomStr(res, "value")
                    });
                    saveForm(it->second);
                    core::sendChat(a, "§aAdded button.");
                });
            });
            act.appendButton("§cDelete Form", "", "path", [id](Player& pl) {
                formutil::confirmDelete(pl, id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(FORMS_PREFIX + id);
                        gForms.erase(id);
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

void openCustomForm(Player& player, std::string const& id) {
    auto it = gForms.find(core::toLower(id));
    if (it == gForms.end()) {
        core::sendChat(player, "§cForm not found: " + id);
        return;
    }
    CustomFormDef const& f = it->second;
    ll::form::SimpleForm form(f.title, f.body);
    for (auto const& b : f.buttons) {
        form.appendButton(b.label, "", "path", [b](Player& p) {
            if (b.action == "form") {
                openCustomForm(p, b.value);
            } else if (b.action == "commands") {
                for (auto const& line : core::splitList(b.value, '\n')) {
                    core::runConsoleCommand(core::fillText(line, {{"player", p.getRealName()}}));
                }
            }
        });
    }
    form.sendTo(player);
}

void openWorldSettingsMenu(Player& player) {
    ll::form::CustomForm form("§7World Settings");
    form.appendToggle("closeNether", "Close Nether Dimension", gWorld.closeNether)
        .appendToggle("closeEnd", "Close The End Dimension", gWorld.closeEnd)
        .appendInput("closedMsg", "Closed Dimension Message", "", gWorld.closedMsg)
        .appendInput("owners", "Extra Panel Owners (comma separated)", "", gWorld.owners)
        .appendToggle("killItems", "Enable Kill Reward Items", gWorld.killItemsEnabled)
        .appendInput("killList", "Kill Items (id*count, ...)", "minecraft:golden_apple*1", gWorld.killItemsList);
    form.sendTo(player, [](Player& p, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
        if (!res.has_value()) return;
        gWorld.closeNether      = formutil::getCustomBool(res, "closeNether", false);
        gWorld.closeEnd         = formutil::getCustomBool(res, "closeEnd", false);
        gWorld.closedMsg        = formutil::getCustomStr(res, "closedMsg", gWorld.closedMsg);
        gWorld.owners           = formutil::getCustomStr(res, "owners");
        gWorld.killItemsEnabled = formutil::getCustomBool(res, "killItems", false);
        gWorld.killItemsList    = formutil::getCustomStr(res, "killList");
        saveWorld();
        core::sendChat(p, "§aSaved world settings.");
    });
}

} // namespace panel::admin
