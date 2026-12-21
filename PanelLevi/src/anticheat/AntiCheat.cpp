#include "anticheat/AntiCheat.h"

#include "core/Core.h"
#include "core/FormUtil.h"
#include "core/JsonUtil.h"

#include "ll/api/chrono/GameChrono.h"
#include "ll/api/coro/CoroTask.h"
#include "ll/api/form/CustomForm.h"
#include "ll/api/form/SimpleForm.h"
#include "ll/api/thread/ServerThreadExecutor.h"
#include "mc/deps/core/math/Vec3.h"
#include "mc/world/actor/player/Player.h"

#include <atomic>
#include <cmath>
#include <deque>
#include <unordered_map>

namespace panel::anticheat {

namespace {

constexpr const char* CFG_KEY = "anticheat_cfg";

struct Config {
    bool   enabled          = false;
    bool   flyCheck         = true;
    bool   speedCheck       = true;
    bool   reachCheck       = true;
    bool   noFallCheck      = true;
    bool   fastBreakCheck   = true;
    bool   fastPlaceCheck   = true;
    bool   killauraCheck    = true;
    bool   setback          = true;
    bool   alertAdmins      = true;
    bool   kickOnMaxVl      = false;
    int    maxVl            = 12;
    double maxSpeedBps      = 11.5;
    double maxReach         = 4.8;
    int    maxBreaksPerSec  = 12;
    int    maxPlacesPerSec  = 14;
    int    maxHitsPerSec    = 18;
    int    maxAirTicks      = 32;
};

struct TrackState {
    double lastX = 0, lastY = 0, lastZ = 0;
    std::string lastDim = "overworld";
    double safeX = 0, safeY = 64, safeZ = 0;
    std::string safeDim = "overworld";
    bool   hasLast   = false;
    int    airTicks  = 0;
    double fallDist  = 0.0;
    int    vl        = 0;
    int64_t lastAlertMs = 0;
    std::deque<int64_t> breaks;
    std::deque<int64_t> places;
    std::deque<int64_t> hits;
    std::string liveTarget;
};

Config                                    gCfg;
std::unordered_map<std::string, TrackState> gState;
std::atomic<bool>                         gRunning{false};

Config loadConfig() {
    auto j = core::dbGetJson(CFG_KEY);
    Config c;
    c.enabled         = jsonutil::getBool(j, "enabled", c.enabled);
    c.flyCheck        = jsonutil::getBool(j, "flyCheck", c.flyCheck);
    c.speedCheck      = jsonutil::getBool(j, "speedCheck", c.speedCheck);
    c.reachCheck      = jsonutil::getBool(j, "reachCheck", c.reachCheck);
    c.noFallCheck     = jsonutil::getBool(j, "noFallCheck", c.noFallCheck);
    c.fastBreakCheck  = jsonutil::getBool(j, "fastBreakCheck", c.fastBreakCheck);
    c.fastPlaceCheck  = jsonutil::getBool(j, "fastPlaceCheck", c.fastPlaceCheck);
    c.killauraCheck   = jsonutil::getBool(j, "killauraCheck", c.killauraCheck);
    c.setback         = jsonutil::getBool(j, "setback", c.setback);
    c.alertAdmins     = jsonutil::getBool(j, "alertAdmins", c.alertAdmins);
    c.kickOnMaxVl     = jsonutil::getBool(j, "kickOnMaxVl", c.kickOnMaxVl);
    c.maxVl           = jsonutil::getInt(j, "maxVl", c.maxVl);
    c.maxSpeedBps     = jsonutil::getNum(j, "maxSpeedBps", c.maxSpeedBps);
    c.maxReach        = jsonutil::getNum(j, "maxReach", c.maxReach);
    c.maxBreaksPerSec = jsonutil::getInt(j, "maxBreaksPerSec", c.maxBreaksPerSec);
    c.maxPlacesPerSec = jsonutil::getInt(j, "maxPlacesPerSec", c.maxPlacesPerSec);
    c.maxHitsPerSec   = jsonutil::getInt(j, "maxHitsPerSec", c.maxHitsPerSec);
    c.maxAirTicks     = jsonutil::getInt(j, "maxAirTicks", c.maxAirTicks);
    return c;
}

void saveConfig() {
    nlohmann::json j = {
        {"enabled", gCfg.enabled},
        {"flyCheck", gCfg.flyCheck},
        {"speedCheck", gCfg.speedCheck},
        {"reachCheck", gCfg.reachCheck},
        {"noFallCheck", gCfg.noFallCheck},
        {"fastBreakCheck", gCfg.fastBreakCheck},
        {"fastPlaceCheck", gCfg.fastPlaceCheck},
        {"killauraCheck", gCfg.killauraCheck},
        {"setback", gCfg.setback},
        {"alertAdmins", gCfg.alertAdmins},
        {"kickOnMaxVl", gCfg.kickOnMaxVl},
        {"maxVl", gCfg.maxVl},
        {"maxSpeedBps", gCfg.maxSpeedBps},
        {"maxReach", gCfg.maxReach},
        {"maxBreaksPerSec", gCfg.maxBreaksPerSec},
        {"maxPlacesPerSec", gCfg.maxPlacesPerSec},
        {"maxHitsPerSec", gCfg.maxHitsPerSec},
        {"maxAirTicks", gCfg.maxAirTicks}
    };
    core::dbSetJson(CFG_KEY, j);
}

bool isExempt(Player const& p) {
    if (core::isAdmin(p)) return true;
    auto gm = p.getPlayerGameType();
    return gm == GameType::Creative || gm == GameType::Spectator;
}

void pruneDeque(std::deque<int64_t>& dq, int64_t now, int64_t windowMs = 1000) {
    while (!dq.empty() && now - dq.front() > windowMs) dq.pop_front();
}

void flag(Player& p, std::string const& check, std::string const& info) {
    auto uuid = core::playerUuidStr(p);
    auto& st  = gState[uuid];
    st.vl += 1;
    int64_t now = core::nowMs();

    if (gCfg.alertAdmins && now - st.lastAlertMs > 1500) {
        st.lastAlertMs = now;
        std::string msg = "§8[§cAC§8] §e" + p.getRealName() + " §7failed §f" + check +
                          " §8(§cVL " + std::to_string(st.vl) + "/" + std::to_string(gCfg.maxVl) + "§8) §7" + info;
        for (auto* other : core::getOnlinePlayers()) {
            if (core::isAdmin(*other)) core::sendChat(*other, msg);
        }
    }

    if (gCfg.setback && st.hasLast) {
        core::teleportPlayer(p, st.safeDim, st.safeX, st.safeY, st.safeZ);
    }

    if (gCfg.kickOnMaxVl && st.vl >= gCfg.maxVl) {
        st.vl = 0;
        core::runConsoleCommand("kick \"" + p.getRealName() + "\" §cAntiCheat: " + check);
    }
}

void tickMovement() {
    if (!gCfg.enabled) return;
    for (auto* p : core::getOnlinePlayers()) {
        if (!p || isExempt(*p)) continue;
        auto uuid = core::playerUuidStr(*p);
        auto& st  = gState[uuid];
        auto pos  = p->getPosition();
        auto dim  = core::dimKeyOf(p->getDimensionId());

        if (!st.hasLast || st.lastDim != dim) {
            st.lastX = st.safeX = pos.x;
            st.lastY = st.safeY = pos.y;
            st.lastZ = st.safeZ = pos.z;
            st.lastDim = st.safeDim = dim;
            st.hasLast = true;
            st.airTicks = 0;
            st.fallDist = 0.0;
            continue;
        }

        double dx = pos.x - st.lastX;
        double dy = pos.y - st.lastY;
        double dz = pos.z - st.lastZ;
        double hDist = std::sqrt(dx * dx + dz * dz);

        if (gCfg.speedCheck && hDist > gCfg.maxSpeedBps * 0.25 && !p->isGliding()) {
            flag(*p, "Speed", "hDist=" + std::to_string(hDist));
        }

        if (p->isOnGround()) {
            st.safeX    = pos.x;
            st.safeY    = pos.y;
            st.safeZ    = pos.z;
            st.safeDim  = dim;
            st.airTicks = 0;
            st.fallDist = 0.0;
        } else {
            st.airTicks += 4;
            if (dy < 0) st.fallDist += -dy;
            if (gCfg.flyCheck && !p->isGliding() && !p->isInWater() && st.airTicks > gCfg.maxAirTicks && dy >= -0.02) {
                flag(*p, "Fly", "airTicks=" + std::to_string(st.airTicks));
            }
        }

        st.lastX   = pos.x;
        st.lastY   = pos.y;
        st.lastZ   = pos.z;
        st.lastDim = dim;
    }
}

void editChecks(Player& player) {
    ll::form::CustomForm form("§cAntiCheat Checks");
    form.appendToggle("enabled", "Enable AntiCheat", gCfg.enabled)
        .appendToggle("fly", "Fly Check", gCfg.flyCheck)
        .appendToggle("speed", "Speed Check", gCfg.speedCheck)
        .appendToggle("reach", "Reach Check", gCfg.reachCheck)
        .appendToggle("nofall", "NoFall Check", gCfg.noFallCheck)
        .appendToggle("fastbreak", "FastBreak Check", gCfg.fastBreakCheck)
        .appendToggle("fastplace", "FastPlace Check", gCfg.fastPlaceCheck)
        .appendToggle("killaura", "KillAura Check", gCfg.killauraCheck)
        .appendToggle("setback", "Rubberband / Setback", gCfg.setback)
        .appendToggle("alert", "Alert Admins", gCfg.alertAdmins)
        .appendToggle("kick", "Kick on Max VL", gCfg.kickOnMaxVl);

    form.sendTo(player, [](Player& p, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
        if (!res.has_value()) return openAntiCheatMenu(p);
        gCfg.enabled        = formutil::getCustomBool(res, "enabled", gCfg.enabled);
        gCfg.flyCheck       = formutil::getCustomBool(res, "fly", gCfg.flyCheck);
        gCfg.speedCheck     = formutil::getCustomBool(res, "speed", gCfg.speedCheck);
        gCfg.reachCheck     = formutil::getCustomBool(res, "reach", gCfg.reachCheck);
        gCfg.noFallCheck    = formutil::getCustomBool(res, "nofall", gCfg.noFallCheck);
        gCfg.fastBreakCheck = formutil::getCustomBool(res, "fastbreak", gCfg.fastBreakCheck);
        gCfg.fastPlaceCheck = formutil::getCustomBool(res, "fastplace", gCfg.fastPlaceCheck);
        gCfg.killauraCheck  = formutil::getCustomBool(res, "killaura", gCfg.killauraCheck);
        gCfg.setback        = formutil::getCustomBool(res, "setback", gCfg.setback);
        gCfg.alertAdmins    = formutil::getCustomBool(res, "alert", gCfg.alertAdmins);
        gCfg.kickOnMaxVl    = formutil::getCustomBool(res, "kick", gCfg.kickOnMaxVl);
        saveConfig();
        core::sendChat(p, "§a[AC] Checks updated.");
        openAntiCheatMenu(p);
    });
}

void editLimits(Player& player) {
    ll::form::CustomForm form("§cAntiCheat Limits");
    form.appendInput("maxVl", "Max VL before kick", "12", std::to_string(gCfg.maxVl))
        .appendInput("maxSpeed", "Max Speed (blocks/sec)", "11.5", std::to_string(gCfg.maxSpeedBps))
        .appendInput("maxReach", "Max Reach (blocks)", "4.8", std::to_string(gCfg.maxReach))
        .appendInput("maxBreaks", "Max Breaks / sec", "12", std::to_string(gCfg.maxBreaksPerSec))
        .appendInput("maxPlaces", "Max Places / sec", "14", std::to_string(gCfg.maxPlacesPerSec))
        .appendInput("maxHits", "Max Hits / sec", "18", std::to_string(gCfg.maxHitsPerSec))
        .appendInput("maxAir", "Max Air Ticks", "32", std::to_string(gCfg.maxAirTicks));

    form.sendTo(player, [](Player& p, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
        if (!res.has_value()) return openAntiCheatMenu(p);
        gCfg.maxVl           = core::toInt(formutil::getCustomStr(res, "maxVl"), gCfg.maxVl, 1, 500);
        gCfg.maxSpeedBps     = core::num(formutil::getCustomStr(res, "maxSpeed"), gCfg.maxSpeedBps, 4.0, 50.0);
        gCfg.maxReach        = core::num(formutil::getCustomStr(res, "maxReach"), gCfg.maxReach, 2.5, 12.0);
        gCfg.maxBreaksPerSec = core::toInt(formutil::getCustomStr(res, "maxBreaks"), gCfg.maxBreaksPerSec, 1, 60);
        gCfg.maxPlacesPerSec = core::toInt(formutil::getCustomStr(res, "maxPlaces"), gCfg.maxPlacesPerSec, 1, 60);
        gCfg.maxHitsPerSec   = core::toInt(formutil::getCustomStr(res, "maxHits"), gCfg.maxHitsPerSec, 1, 60);
        gCfg.maxAirTicks     = core::toInt(formutil::getCustomStr(res, "maxAir"), gCfg.maxAirTicks, 10, 200);
        saveConfig();
        core::sendChat(p, "§a[AC] Limits updated.");
        openAntiCheatMenu(p);
    });
}

} // namespace

void init() {
    gCfg = loadConfig();
    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            tickMovement();
            co_await ll::chrono::ticks{4};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void shutdown() { gRunning.store(false); }

void onPlayerBreakBlock(Player& player, int, int, int, bool& cancelled) {
    if (!gCfg.enabled || !gCfg.fastBreakCheck || isExempt(player)) return;
    auto& st  = gState[core::playerUuidStr(player)];
    int64_t now = core::nowMs();
    st.breaks.push_back(now);
    pruneDeque(st.breaks, now);
    if (static_cast<int>(st.breaks.size()) > gCfg.maxBreaksPerSec) {
        cancelled = true;
        flag(player, "FastBreak", "bps=" + std::to_string(st.breaks.size()));
    }
}

void onPlayerPlaceBlock(Player& player, int, int, int) {
    if (!gCfg.enabled || !gCfg.fastPlaceCheck || isExempt(player)) return;
    auto& st  = gState[core::playerUuidStr(player)];
    int64_t now = core::nowMs();
    st.places.push_back(now);
    pruneDeque(st.places, now);
    if (static_cast<int>(st.places.size()) > gCfg.maxPlacesPerSec) {
        flag(player, "FastPlace", "pps=" + std::to_string(st.places.size()));
    }
}

void onPlayerAttack(Player& attacker, double targetX, double targetY, double targetZ, bool& cancelled) {
    if (!gCfg.enabled || isExempt(attacker)) return;
    auto& st  = gState[core::playerUuidStr(attacker)];
    auto  pos = attacker.getPosition();
    int64_t now = core::nowMs();

    if (gCfg.reachCheck) {
        double dx = targetX - pos.x;
        double dy = targetY - pos.y;
        double dz = targetZ - pos.z;
        double dist = std::sqrt(dx * dx + dy * dy + dz * dz);
        if (dist > gCfg.maxReach) {
            cancelled = true;
            flag(attacker, "Reach", "dist=" + std::to_string(dist));
            return;
        }
    }

    if (gCfg.killauraCheck) {
        st.hits.push_back(now);
        pruneDeque(st.hits, now);
        if (static_cast<int>(st.hits.size()) > gCfg.maxHitsPerSec) {
            cancelled = true;
            flag(attacker, "KillAura", "cps=" + std::to_string(st.hits.size()));
        }
    }
}

void onPlayerHurt(Player& player, float) {
    if (!gCfg.enabled || isExempt(player)) return;
    auto& st = gState[core::playerUuidStr(player)];
    st.fallDist = 0.0;
}

void onPlayerLeave(std::string const& uuid) {
    gState.erase(uuid);
}

void openAntiCheatMenu(Player& player) {
    std::string status = gCfg.enabled ? "§aON" : "§cOFF";
    ll::form::SimpleForm form(
        "§cAntiCheat",
        "Status: " + status + "\n§7Tracked players: §f" + std::to_string(gState.size())
    );
    form.appendButton("Toggle Checks & Flags", "", "path", [](Player& p) { editChecks(p); });
    form.appendButton("Edit Limits & Thresholds", "", "path", [](Player& p) { editLimits(p); });
    form.appendButton("View Violation Counts", "", "path", [](Player& p) {
        std::string body;
        for (auto* op : core::getOnlinePlayers()) {
            auto it = gState.find(core::playerUuidStr(*op));
            int vl = (it != gState.end()) ? it->second.vl : 0;
            body += "§f" + op->getRealName() + "§7: §cVL " + std::to_string(vl) + "\n";
        }
        if (body.empty()) body = "§7No players online.";
        formutil::openMessage(p, "§cAntiCheat Violations", body, openAntiCheatMenu);
    });
    form.appendButton("Reset All VLs", "", "path", [](Player& p) {
        for (auto& [_, st] : gState) st.vl = 0;
        core::sendChat(p, "§a[AC] Cleared all violation levels.");
        openAntiCheatMenu(p);
    });
    form.sendTo(player);
}

} // namespace panel::anticheat
