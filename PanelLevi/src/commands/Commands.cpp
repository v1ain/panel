#include "mc/deps/core/math/Vec3.h"
#include "commands/Commands.h"

#include "core/Core.h"
#include "core/FormUtil.h"
#include "core/JsonUtil.h"

#include "ll/api/chrono/GameChrono.h"
#include "ll/api/command/CommandHandle.h"
#include "ll/api/command/CommandRegistrar.h"
#include "ll/api/command/Optional.h"
#include "ll/api/command/OverloadData.h"
#include "ll/api/coro/CoroTask.h"
#include "ll/api/form/CustomForm.h"
#include "ll/api/form/SimpleForm.h"
#include "ll/api/thread/ServerThreadExecutor.h"
#include "mc/server/commands/CommandOrigin.h"
#include "mc/server/commands/CommandOutput.h"
#include "mc/server/commands/CommandPermissionLevel.h"
#include "mc/server/commands/CommandRawText.h"
#include "mc/world/actor/Actor.h"
#include "mc/world/actor/player/Player.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <random>
#include <unordered_map>
#include <vector>

namespace panel::commands {

namespace {

constexpr const char* CMD_PREFIX = "custom_slash_";
constexpr const char* RTP_KEY    = "rtp_config";
constexpr const char* PROF_KEY   = "rtp_profiles";

struct CustomCmd {
    std::string id;
    std::string aliases;
    std::string description;
    std::string commands; // newline separated
    bool        asServer   = true;
    bool        adminOnly  = false;
    int         cooldownS  = 0;
    int         warmupS    = 0;
    std::string message;
};

struct RtpConfig {
    bool        enabled      = true;
    std::string dimKey       = "overworld";
    int         minRadius    = 100;
    int         maxRadius    = 2500;
    int         centerX      = 0;
    int         centerZ      = 0;
    int         warmupS      = 3;
    int         cooldownS    = 30;
    bool        cancelOnMove = true;
    std::string afterCmd;
    std::string successMsg   = "§aTeleported to §f{x}, {y}, {z}§a!";
    std::string warmupMsg    = "§eTeleporting in §f{time}s§e. Don't move!";
    std::string cooldownMsg  = "§cRTP is on cooldown for §f{time}s§c.";
};

struct PendingWarmup {
    std::string playerUuid;
    std::string cmdId;
    std::string args;
    double      startX = 0, startY = 0, startZ = 0;
    int64_t     executeAtMs = 0;
    bool        isRtp = false;
};

struct ArgsParam {
    ll::command::Optional<CommandRawText> args;
};

std::unordered_map<std::string, CustomCmd>     gCmds;
std::unordered_map<std::string, int64_t>       gCooldowns;
std::unordered_map<std::string, PendingWarmup> gWarmups;
RtpConfig                                      gRtp;
std::unordered_map<std::string, RtpConfig>     gRtpProfiles;
std::atomic<bool>                              gRunning{false};

std::mt19937& rng() {
    static std::random_device rd;
    static std::mt19937       gen(rd());
    return gen;
}

void executeCustomCmd(Player& player, CustomCmd const& c, std::string const& args) {
    std::unordered_map<std::string, std::string> vars = {
        {"player", player.getRealName()},
        {"args", args}
    };
    for (auto const& line : core::splitList(c.commands, '\n')) {
        auto cmd = core::fillText(line, vars);
        if (!cmd.empty()) core::runPlayerCommand(player, cmd, c.asServer);
    }
    if (!c.message.empty()) {
        core::sendChat(player, core::fillText(c.message, vars));
    }
}

void registerSlashCommand(CustomCmd const& c) {
    auto& registrar = ll::command::CommandRegistrar::getInstance();
    auto  perm      = c.adminOnly ? CommandPermissionLevel::GameDirectors : CommandPermissionLevel::Any;
    auto  desc      = c.description.empty() ? ("Custom command: /" + c.id) : c.description;

    auto& cmd = registrar.getOrCreateCommand(core::toLower(c.id), desc, perm);

    for (auto const& alias : core::splitList(c.aliases, ',')) {
        auto clean = core::toLower(core::trim(alias));
        if (!clean.empty()) cmd.alias(clean);
    }

	cmd.overload<ArgsParam>()
        .optional("args")
        .execute([id = core::toLower(c.id)](CommandOrigin const& origin, CommandOutput& output, ArgsParam const& param) {
            auto* ent = origin.getEntity();
            if (!ent || !ent->isPlayer()) {
                output.error("Only players can run this command.");
                return;
            }
            auto* player = static_cast<Player*>(ent);
            auto  it     = gCmds.find(id);
            if (it == gCmds.end()) {
                output.error("Command no longer exists.");
                return;
            }

            std::string args  = param.args.has_value() ? core::trim(param.args->getText()) : "";
            auto const& match = it->second;

            if (match.adminOnly && !core::isAdmin(*player)) {
                output.error("You don't have permission for this command.");
                return;
            }

            auto    uuid  = core::playerUuidStr(*player);
            auto    cdKey = uuid + ":" + match.id;
            int64_t now   = core::nowMs();
            if (match.cooldownS > 0) {
                auto cit = gCooldowns.find(cdKey);
                if (cit != gCooldowns.end() && now < cit->second) {
                    int left = static_cast<int>((cit->second - now + 999) / 1000);
                    output.error("Cooldown: " + std::to_string(left) + "s remaining.");
                    return;
                }
                gCooldowns[cdKey] = now + match.cooldownS * 1000LL;
            }

            if (match.warmupS > 0) {
                auto pos = player->getPosition();
                gWarmups[uuid] = PendingWarmup{uuid, match.id, args, pos.x, pos.y, pos.z, now + match.warmupS * 1000LL, false};
                output.success("Running in " + std::to_string(match.warmupS) + "s. Don't move!");
            } else {
                executeCustomCmd(*player, match, args);
            }
        });
}

void loadAll() {
    gCmds.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(CMD_PREFIX)) {
        CustomCmd c;
        c.id          = k.substr(std::char_traits<char>::length(CMD_PREFIX));
        c.aliases     = jsonutil::getStr(j, "aliases");
        c.description = jsonutil::getStr(j, "description");
        c.commands    = jsonutil::getStr(j, "commands");
        c.asServer    = jsonutil::getBool(j, "asServer", true);
        c.adminOnly   = jsonutil::getBool(j, "adminOnly", false);
        c.cooldownS   = jsonutil::getInt(j, "cooldownS", 0);
        c.warmupS     = jsonutil::getInt(j, "warmupS", 0);
        c.message     = jsonutil::getStr(j, "message");
        gCmds[core::toLower(c.id)] = std::move(c);
    }

    auto jr = core::dbGetJson(RTP_KEY);
    gRtp.enabled      = jsonutil::getBool(jr, "enabled", gRtp.enabled);
    gRtp.dimKey       = jsonutil::getStr(jr, "dimKey", gRtp.dimKey);
    gRtp.minRadius    = jsonutil::getInt(jr, "minRadius", gRtp.minRadius);
    gRtp.maxRadius    = jsonutil::getInt(jr, "maxRadius", gRtp.maxRadius);
    gRtp.centerX      = jsonutil::getInt(jr, "centerX", gRtp.centerX);
    gRtp.centerZ      = jsonutil::getInt(jr, "centerZ", gRtp.centerZ);
    gRtp.warmupS      = jsonutil::getInt(jr, "warmupS", gRtp.warmupS);
    gRtp.cooldownS    = jsonutil::getInt(jr, "cooldownS", gRtp.cooldownS);
    gRtp.cancelOnMove = jsonutil::getBool(jr, "cancelOnMove", gRtp.cancelOnMove);
    gRtp.afterCmd     = jsonutil::getStr(jr, "afterCmd", gRtp.afterCmd);
    gRtp.successMsg   = jsonutil::getStr(jr, "successMsg", gRtp.successMsg);
    gRtp.warmupMsg    = jsonutil::getStr(jr, "warmupMsg", gRtp.warmupMsg);
    gRtp.cooldownMsg  = jsonutil::getStr(jr, "cooldownMsg", gRtp.cooldownMsg);

    gRtpProfiles.clear();
    auto jp = core::dbGetJson(PROF_KEY);
    if (jp.is_object()) {
        for (auto it = jp.begin(); it != jp.end(); ++it) {
            RtpConfig p = gRtp;
            p.dimKey    = jsonutil::getStr(it.value(), "dimKey", p.dimKey);
            p.minRadius = jsonutil::getInt(it.value(), "minRadius", p.minRadius);
            p.maxRadius = jsonutil::getInt(it.value(), "maxRadius", p.maxRadius);
            p.centerX   = jsonutil::getInt(it.value(), "centerX", p.centerX);
            p.centerZ   = jsonutil::getInt(it.value(), "centerZ", p.centerZ);
            p.warmupS   = jsonutil::getInt(it.value(), "warmupS", p.warmupS);
            p.cooldownS = jsonutil::getInt(it.value(), "cooldownS", p.cooldownS);
            gRtpProfiles[core::toLower(it.key())] = std::move(p);
        }
    }
}

void saveCmd(CustomCmd const& c) {
    core::dbSetJson(CMD_PREFIX + core::toLower(c.id), {
        {"aliases", c.aliases}, {"description", c.description}, {"commands", c.commands},
        {"asServer", c.asServer}, {"adminOnly", c.adminOnly}, {"cooldownS", c.cooldownS},
        {"warmupS", c.warmupS}, {"message", c.message}
    });
    gCmds[core::toLower(c.id)] = c;
    registerSlashCommand(c);
}

void saveRtp() {
    core::dbSetJson(RTP_KEY, {
        {"enabled", gRtp.enabled}, {"dimKey", gRtp.dimKey},
        {"minRadius", gRtp.minRadius}, {"maxRadius", gRtp.maxRadius},
        {"centerX", gRtp.centerX}, {"centerZ", gRtp.centerZ},
        {"warmupS", gRtp.warmupS}, {"cooldownS", gRtp.cooldownS},
        {"cancelOnMove", gRtp.cancelOnMove}, {"afterCmd", gRtp.afterCmd},
        {"successMsg", gRtp.successMsg}, {"warmupMsg", gRtp.warmupMsg},
        {"cooldownMsg", gRtp.cooldownMsg}
    });
}

void performRtpNow(Player& player, RtpConfig const& cfg) {
    std::uniform_real_distribution<double> angleDist(0.0, 6.283185307179586);
    std::uniform_real_distribution<double> rDist(static_cast<double>(cfg.minRadius), static_cast<double>(std::max(cfg.minRadius + 1, cfg.maxRadius)));
    double angle = angleDist(rng());
    double rad   = rDist(rng());
    int    x     = cfg.centerX + static_cast<int>(std::cos(angle) * rad);
    int    z     = cfg.centerZ + static_cast<int>(std::sin(angle) * rad);
    int    y     = (cfg.dimKey == "nether") ? 70 : 120;

    core::teleportPlayer(player, cfg.dimKey, x + 0.5, static_cast<double>(y), z + 0.5);
    core::runConsoleCommand("execute as \"" + player.getRealName() + "\" at @s run spreadplayers ~ ~ 1 2 false @s");

    std::unordered_map<std::string, std::string> vars = {
        {"player", player.getRealName()},
        {"x", std::to_string(x)}, {"y", std::to_string(y)}, {"z", std::to_string(z)},
        {"dim", cfg.dimKey}
    };
    if (!cfg.successMsg.empty()) core::sendChat(player, core::fillText(cfg.successMsg, vars));
    if (!cfg.afterCmd.empty()) core::runConsoleCommand(core::fillText(cfg.afterCmd, vars));
}

void tickWarmups() {
    int64_t now = core::nowMs();
    for (auto it = gWarmups.begin(); it != gWarmups.end();) {
        auto* p = core::findOnlinePlayer(it->second.playerUuid);
        if (!p) {
            it = gWarmups.erase(it);
            continue;
        }
        auto   pos = p->getPosition();
        double dx  = pos.x - it->second.startX;
        double dz  = pos.z - it->second.startZ;
        if (dx * dx + dz * dz > 0.49 && (!it->second.isRtp || gRtp.cancelOnMove)) {
            core::sendChat(*p, "§cWarmup cancelled because you moved.");
            it = gWarmups.erase(it);
            continue;
        }
        if (now >= it->second.executeAtMs) {
            PendingWarmup pw = it->second;
            it = gWarmups.erase(it);
            if (pw.isRtp) {
                performRtpNow(*p, gRtp);
            } else {
                auto cit = gCmds.find(pw.cmdId);
                if (cit != gCmds.end()) executeCustomCmd(*p, cit->second, pw.args);
            }
            continue;
        }
        ++it;
    }
}

void editCommandForm(Player& player, CustomCmd ex, bool isNew) {
    ll::form::CustomForm form(isNew ? "§aNew Custom Command" : "§aEdit Command: /" + ex.id);
    form.appendInput("id", "Command name (no /)", "spawn", ex.id)
        .appendInput("aliases", "Aliases (comma separated)", "s, hub", ex.aliases)
        .appendInput("desc", "Description", "Teleport to spawn", ex.description)
        .appendInput("commands", "Commands (one per line, {player}/{args})", "tp {player} 0 80 0", ex.commands)
        .appendToggle("asServer", "Run as Server/Console", ex.asServer)
        .appendToggle("adminOnly", "Admin Only", ex.adminOnly)
        .appendInput("cooldown", "Cooldown (seconds)", "0", std::to_string(ex.cooldownS))
        .appendInput("warmup", "Warmup (seconds)", "0", std::to_string(ex.warmupS))
        .appendInput("msg", "Reply Message", "§aDone!", ex.message);
    form.sendTo(player, [](Player& p, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
        if (!res.has_value()) return openCommandsCreator(p);
        CustomCmd c;
        c.id = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
        if (!c.id.empty() && c.id[0] == '/') c.id.erase(c.id.begin());
        if (c.id.empty()) {
            core::sendChat(p, "§cCommand name cannot be empty.");
            return openCommandsCreator(p);
        }
        c.aliases     = formutil::getCustomStr(res, "aliases");
        c.description = formutil::getCustomStr(res, "desc");
        c.commands    = formutil::getCustomStr(res, "commands");
        c.asServer    = formutil::getCustomBool(res, "asServer", true);
        c.adminOnly   = formutil::getCustomBool(res, "adminOnly", false);
        c.cooldownS   = core::toInt(formutil::getCustomStr(res, "cooldown"), 0, 0, 86400);
        c.warmupS     = core::toInt(formutil::getCustomStr(res, "warmup"), 0, 0, 300);
        c.message     = formutil::getCustomStr(res, "msg");
        saveCmd(c);
        core::sendChat(p, "§aSaved & registered custom command §f/" + c.id);
        openCommandsCreator(p);
    });
}

} // namespace

void init() {
    loadAll();
    for (auto const& [_, c] : gCmds) {
        registerSlashCommand(c);
    }
    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            tickWarmups();
            co_await ll::chrono::ticks{5};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void shutdown() { gRunning.store(false); }

void onPlayerLeave(std::string const& uuid) {
    gWarmups.erase(uuid);
}

bool handleChatCommand(Player& player, std::string const& msg) {
    if (msg.empty() || msg[0] != '!') return false;
    auto body = core::trim(msg.substr(1));
    if (body.empty()) return false;
    size_t      sp   = body.find(' ');
    std::string name = core::toLower(sp == std::string::npos ? body : body.substr(0, sp));
    std::string args = sp == std::string::npos ? "" : core::trim(body.substr(sp + 1));

    if (name == "rtp") {
        runRtp(player, args);
        return true;
    }
    if (name == "help") {
        openHelpMenu(player, 0);
        return true;
    }

    CustomCmd const* match = nullptr;
    auto it = gCmds.find(name);
    if (it != gCmds.end()) match = &it->second;
    if (!match) {
        for (auto const& [_, c] : gCmds) {
            for (auto const& a : core::splitList(c.aliases, ',')) {
                if (core::toLower(a) == name) {
                    match = &c;
                    break;
                }
            }
            if (match) break;
        }
    }
    if (!match) return false;

    if (match->adminOnly && !core::isAdmin(player)) {
        core::sendChat(player, "§cYou don't have permission for this command.");
        return true;
    }

    auto    uuid  = core::playerUuidStr(player);
    auto    cdKey = uuid + ":" + match->id;
    int64_t now   = core::nowMs();
    if (match->cooldownS > 0) {
        auto cit = gCooldowns.find(cdKey);
        if (cit != gCooldowns.end() && now < cit->second) {
            int left = static_cast<int>((cit->second - now + 999) / 1000);
            core::sendChat(player, "§cCooldown: §f" + std::to_string(left) + "s§c remaining.");
            return true;
        }
        gCooldowns[cdKey] = now + match->cooldownS * 1000LL;
    }

    if (match->warmupS > 0) {
        auto pos = player.getPosition();
        gWarmups[uuid] = PendingWarmup{uuid, match->id, args, pos.x, pos.y, pos.z, now + match->warmupS * 1000LL, false};
        core::sendChat(player, "§eRunning in §f" + std::to_string(match->warmupS) + "s§e. Don't move!");
    } else {
        executeCustomCmd(player, *match, args);
    }
    return true;
}

void runRtp(Player& player, std::string const&) {
    if (!gRtp.enabled) {
        core::sendChat(player, "§cRTP is currently disabled.");
        return;
    }
    auto    uuid  = core::playerUuidStr(player);
    auto    cdKey = uuid + ":__rtp__";
    int64_t now   = core::nowMs();
    if (gRtp.cooldownS > 0 && !core::isAdmin(player)) {
        auto it = gCooldowns.find(cdKey);
        if (it != gCooldowns.end() && now < it->second) {
            int left = static_cast<int>((it->second - now + 999) / 1000);
            core::sendChat(player, core::fillText(gRtp.cooldownMsg, {{"time", std::to_string(left)}}));
            return;
        }
        gCooldowns[cdKey] = now + gRtp.cooldownS * 1000LL;
    }
    if (gRtp.warmupS > 0 && !core::isAdmin(player)) {
        auto pos = player.getPosition();
        gWarmups[uuid] = PendingWarmup{uuid, "__rtp__", "", pos.x, pos.y, pos.z, now + gRtp.warmupS * 1000LL, true};
        core::sendChat(player, core::fillText(gRtp.warmupMsg, {{"time", std::to_string(gRtp.warmupS)}}));
    } else {
        performRtpNow(player, gRtp);
    }
}

void openCommandsCreator(Player& player) {
    ll::form::SimpleForm form("§aCustom Commands", "Manage custom /commands (" + std::to_string(gCmds.size()) + ")");
    form.appendButton("§a+ Create Command", "", "path", [](Player& p) { editCommandForm(p, CustomCmd{}, true); });
    for (auto const& [id, c] : gCmds) {
        form.appendButton("§f/" + c.id + "\n§7" + c.description, "", "path", [c](Player& p) {
            ll::form::SimpleForm act("§a/" + c.id, c.description);
            act.appendButton("Edit", "", "path", [c](Player& pl) { editCommandForm(pl, c, false); });
            act.appendButton("§cDelete", "", "path", [id = c.id](Player& pl) {
                formutil::confirmDelete(pl, "/" + id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(CMD_PREFIX + core::toLower(id));
                        gCmds.erase(core::toLower(id));
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

void openHelpMenu(Player& player, int page) {
    constexpr int PER_PAGE = 6;
    std::vector<std::pair<std::string, std::string>> entries;
    entries.emplace_back("/rtp", "Randomly teleport into the wild");
    entries.emplace_back("/phelp", "Open this help menu");
    for (auto const& [_, c] : gCmds) {
        if (!c.adminOnly || core::isAdmin(player)) {
            entries.emplace_back("/" + c.id, c.description.empty() ? "Custom command" : c.description);
        }
    }
    int totalPages = std::max(1, static_cast<int>((entries.size() + PER_PAGE - 1) / PER_PAGE));
    page = std::clamp(page, 0, totalPages - 1);

    std::string body;
    for (int i = page * PER_PAGE; i < static_cast<int>(entries.size()) && i < (page + 1) * PER_PAGE; ++i) {
        body += "§e" + entries[i].first + " §7- §f" + entries[i].second + "\n";
    }
    ll::form::SimpleForm form("§bHelp (" + std::to_string(page + 1) + "/" + std::to_string(totalPages) + ")", body);
    if (page > 0) form.appendButton("§7< Previous", "", "path", [page](Player& p) { openHelpMenu(p, page - 1); });
    if (page + 1 < totalPages) form.appendButton("§7Next >", "", "path", [page](Player& p) { openHelpMenu(p, page + 1); });
    form.sendTo(player);
}

void openRtpMenu(Player& player) {
    ll::form::CustomForm form("§2RTP Settings");
    form.appendToggle("enabled", "Enable RTP", gRtp.enabled)
        .appendInput("dim", "Dimension (overworld/nether/the_end)", "overworld", gRtp.dimKey)
        .appendInput("minR", "Min Radius", "100", std::to_string(gRtp.minRadius))
        .appendInput("maxR", "Max Radius", "2500", std::to_string(gRtp.maxRadius))
        .appendInput("cx", "Center X", "0", std::to_string(gRtp.centerX))
        .appendInput("cz", "Center Z", "0", std::to_string(gRtp.centerZ))
        .appendInput("warmup", "Warmup (seconds)", "3", std::to_string(gRtp.warmupS))
        .appendInput("cooldown", "Cooldown (seconds)", "30", std::to_string(gRtp.cooldownS))
        .appendToggle("cancelMove", "Cancel on Move", gRtp.cancelOnMove)
        .appendInput("afterCmd", "After Command", "", gRtp.afterCmd)
        .appendInput("successMsg", "Success Message", "", gRtp.successMsg);
    form.sendTo(player, [](Player& p, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
        if (!res.has_value()) return;
        gRtp.enabled      = formutil::getCustomBool(res, "enabled", gRtp.enabled);
        gRtp.dimKey       = formutil::getCustomStr(res, "dim", gRtp.dimKey);
        gRtp.minRadius    = core::toInt(formutil::getCustomStr(res, "minR"), gRtp.minRadius, 0, 100000);
        gRtp.maxRadius    = core::toInt(formutil::getCustomStr(res, "maxR"), gRtp.maxRadius, 10, 100000);
        gRtp.centerX      = core::toInt(formutil::getCustomStr(res, "cx"), gRtp.centerX);
        gRtp.centerZ      = core::toInt(formutil::getCustomStr(res, "cz"), gRtp.centerZ);
        gRtp.warmupS      = core::toInt(formutil::getCustomStr(res, "warmup"), gRtp.warmupS, 0, 300);
        gRtp.cooldownS    = core::toInt(formutil::getCustomStr(res, "cooldown"), gRtp.cooldownS, 0, 86400);
        gRtp.cancelOnMove = formutil::getCustomBool(res, "cancelMove", gRtp.cancelOnMove);
        gRtp.afterCmd     = formutil::getCustomStr(res, "afterCmd");
        gRtp.successMsg   = formutil::getCustomStr(res, "successMsg", gRtp.successMsg);
        saveRtp();
        core::sendChat(p, "§aSaved RTP settings.");
    });
}

} // namespace panel::commands