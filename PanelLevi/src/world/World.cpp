#include "mc/deps/core/math/Vec3.h"
#include "world/World.h"

#include "core/Core.h"
#include "core/FormUtil.h"
#include "core/JsonUtil.h"

#include "ll/api/chrono/GameChrono.h"
#include "ll/api/coro/CoroTask.h"
#include "ll/api/form/CustomForm.h"
#include "ll/api/form/SimpleForm.h"
#include "ll/api/thread/ServerThreadExecutor.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <random>
#include <sstream>
#include <unordered_map>
#include <unordered_set>

namespace panel::worldsys {

namespace {

constexpr const char* REGION_PREFIX = "region_";
constexpr const char* BORDER_KEY    = "bordercfg";
constexpr const char* ZONE_PREFIX   = "zone_";
constexpr const char* MINE_PREFIX   = "automine_";

struct Region {
    std::string id;
    std::string name;
    std::string dimKey = "overworld";
    core::Box   box;
    bool        allowBreak    = false;
    bool        allowPlace    = false;
    bool        allowInteract = true;
    bool        allowPvp      = false;
    std::string owners; // comma-separated names
    std::string denyMsg       = "§cYou cannot do that in this region.";
};

struct BorderCfg {
    bool        enabled   = false;
    std::string dimKey    = "overworld";
    double      centerX   = 0.0;
    double      centerZ   = 0.0;
    double      radius    = 5000.0;
    bool        pushBack  = true;
    std::string warnMsg   = "§cYou reached the world border!";
};

struct Zone {
    std::string id;
    std::string name;
    std::string dimKey = "overworld";
    core::Box   box;
    std::string enterCmd;
    std::string leaveCmd;
    std::string enterMsg;
    std::string leaveMsg;
    std::string particle;
};

struct AutoMine {
    std::string id;
    std::string name;
    std::string dimKey = "overworld";
    core::Box   box;
    std::string blocks = "minecraft:stone"; // comma-separated block IDs
    int         intervalSec = 300;
    int64_t     nextResetMs = 0;
    bool        rescuePlayers = true;
    std::string resetMsg = "§6[AutoMine] §e{name} §fhas reset!";
};

std::unordered_map<std::string, Region>   gRegions;
BorderCfg                                 gBorder;
std::unordered_map<std::string, Zone>     gZones;
std::unordered_map<std::string, AutoMine> gMines;
std::unordered_map<std::string, std::unordered_set<std::string>> gPlayerZones;
std::atomic<bool>                         gRunning{false};

void loadAll() {
    gRegions.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(REGION_PREFIX)) {
        Region r;
        r.id            = k.substr(std::char_traits<char>::length(REGION_PREFIX));
        r.name          = jsonutil::getStr(j, "name", r.id);
        r.dimKey        = jsonutil::getStr(j, "dimKey", "overworld");
        auto boxOpt     = core::parseBox(jsonutil::getStr(j, "box"), true);
        r.box           = boxOpt.value_or(core::Box{});
        r.allowBreak    = jsonutil::getBool(j, "allowBreak", false);
        r.allowPlace    = jsonutil::getBool(j, "allowPlace", false);
        r.allowInteract = jsonutil::getBool(j, "allowInteract", true);
        r.allowPvp      = jsonutil::getBool(j, "allowPvp", false);
        r.owners        = jsonutil::getStr(j, "owners");
        r.denyMsg       = jsonutil::getStr(j, "denyMsg", r.denyMsg);
        gRegions[r.id]  = std::move(r);
    }

    auto jb = core::dbGetJson(BORDER_KEY);
    gBorder.enabled  = jsonutil::getBool(jb, "enabled", gBorder.enabled);
    gBorder.dimKey   = jsonutil::getStr(jb, "dimKey", gBorder.dimKey);
    gBorder.centerX  = jsonutil::getNum(jb, "centerX", gBorder.centerX);
    gBorder.centerZ  = jsonutil::getNum(jb, "centerZ", gBorder.centerZ);
    gBorder.radius   = jsonutil::getNum(jb, "radius", gBorder.radius);
    gBorder.pushBack = jsonutil::getBool(jb, "pushBack", gBorder.pushBack);
    gBorder.warnMsg  = jsonutil::getStr(jb, "warnMsg", gBorder.warnMsg);

    gZones.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(ZONE_PREFIX)) {
        Zone z;
        z.id       = k.substr(std::char_traits<char>::length(ZONE_PREFIX));
        z.name     = jsonutil::getStr(j, "name", z.id);
        z.dimKey   = jsonutil::getStr(j, "dimKey", "overworld");
        z.box      = core::parseBox(jsonutil::getStr(j, "box"), true).value_or(core::Box{});
        z.enterCmd = jsonutil::getStr(j, "enterCmd");
        z.leaveCmd = jsonutil::getStr(j, "leaveCmd");
        z.enterMsg = jsonutil::getStr(j, "enterMsg");
        z.leaveMsg = jsonutil::getStr(j, "leaveMsg");
        z.particle = jsonutil::getStr(j, "particle");
        gZones[z.id] = std::move(z);
    }

    gMines.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(MINE_PREFIX)) {
        AutoMine m;
        m.id            = k.substr(std::char_traits<char>::length(MINE_PREFIX));
        m.name          = jsonutil::getStr(j, "name", m.id);
        m.dimKey        = jsonutil::getStr(j, "dimKey", "overworld");
        m.box           = core::parseBox(jsonutil::getStr(j, "box"), true).value_or(core::Box{});
        m.blocks        = jsonutil::getStr(j, "blocks", "minecraft:stone");
        m.intervalSec   = jsonutil::getInt(j, "intervalSec", 300);
        m.rescuePlayers = jsonutil::getBool(j, "rescuePlayers", true);
        m.resetMsg      = jsonutil::getStr(j, "resetMsg", m.resetMsg);
        m.nextResetMs   = core::nowMs() + m.intervalSec * 1000LL;
        gMines[m.id]    = std::move(m);
    }
}

void saveRegion(Region const& r) {
    core::dbSetJson(REGION_PREFIX + r.id, {
        {"name", r.name}, {"dimKey", r.dimKey}, {"box", core::boxText(r.box)},
        {"allowBreak", r.allowBreak}, {"allowPlace", r.allowPlace},
        {"allowInteract", r.allowInteract}, {"allowPvp", r.allowPvp},
        {"owners", r.owners}, {"denyMsg", r.denyMsg}
    });
    gRegions[r.id] = r;
}

void saveBorder() {
    core::dbSetJson(BORDER_KEY, {
        {"enabled", gBorder.enabled}, {"dimKey", gBorder.dimKey},
        {"centerX", gBorder.centerX}, {"centerZ", gBorder.centerZ},
        {"radius", gBorder.radius}, {"pushBack", gBorder.pushBack},
        {"warnMsg", gBorder.warnMsg}
    });
}

void saveZone(Zone const& z) {
    core::dbSetJson(ZONE_PREFIX + z.id, {
        {"name", z.name}, {"dimKey", z.dimKey}, {"box", core::boxText(z.box)},
        {"enterCmd", z.enterCmd}, {"leaveCmd", z.leaveCmd},
        {"enterMsg", z.enterMsg}, {"leaveMsg", z.leaveMsg}, {"particle", z.particle}
    });
    gZones[z.id] = z;
}

void saveMine(AutoMine const& m) {
    core::dbSetJson(MINE_PREFIX + m.id, {
        {"name", m.name}, {"dimKey", m.dimKey}, {"box", core::boxText(m.box)},
        {"blocks", m.blocks}, {"intervalSec", m.intervalSec},
        {"rescuePlayers", m.rescuePlayers}, {"resetMsg", m.resetMsg}
    });
    gMines[m.id] = m;
}

bool isRegionOwner(Player const& p, Region const& r) {
    if (core::isAdmin(p)) return true;
    auto pname = core::toLower(p.getRealName());
    for (auto const& o : core::splitList(r.owners, ',')) {
        if (core::toLower(o) == pname) return true;
    }
    return false;
}

void resetMineNow(AutoMine const& m) {
    if (m.rescuePlayers) {
        for (auto* p : core::getOnlinePlayers()) {
            auto pos = p->getPosition();
            if (core::dimKeyOf(p->getDimensionId()) == m.dimKey && core::inBox(m.box, pos.x, pos.y, pos.z)) {
                core::teleportPlayer(*p, m.dimKey, pos.x, m.box.maxY + 1.5, pos.z);
                core::sendChat(*p, "§eYou were moved out of the mine before it reset.");
            }
        }
    }
    auto blockList = core::splitList(m.blocks, ',');
    std::string chosen = blockList.empty() ? "minecraft:stone" : blockList[0];
    std::ostringstream oss;
    oss << "execute in " << core::dimMcId(m.dimKey) << " run fill "
        << static_cast<int>(m.box.minX) << " " << static_cast<int>(m.box.minY) << " " << static_cast<int>(m.box.minZ) << " "
        << static_cast<int>(m.box.maxX) << " " << static_cast<int>(m.box.maxY) << " " << static_cast<int>(m.box.maxZ) << " "
        << chosen;
    core::runConsoleCommand(oss.str());
    if (!m.resetMsg.empty()) core::broadcast(core::fillText(m.resetMsg, {{"name", m.name}, {"zone", m.name}}));
}

void tickWorld() {
    int64_t now = core::nowMs();

    // Borders + Zones
    for (auto* p : core::getOnlinePlayers()) {
        if (!p) continue;
        auto pos  = p->getPosition();
        auto dim  = core::dimKeyOf(p->getDimensionId());
        auto uuid = core::playerUuidStr(*p);

        if (gBorder.enabled && dim == gBorder.dimKey && !core::isAdmin(*p)) {
            double dx = pos.x - gBorder.centerX;
            double dz = pos.z - gBorder.centerZ;
            double dist = std::sqrt(dx * dx + dz * dz);
            if (dist > gBorder.radius && gBorder.pushBack) {
                double scale = (gBorder.radius - 1.0) / dist;
                core::teleportPlayer(*p, dim, gBorder.centerX + dx * scale, pos.y, gBorder.centerZ + dz * scale);
                if (!gBorder.warnMsg.empty()) core::setBar(uuid, "border", gBorder.warnMsg, 4, 30);
            }
        }

        auto& inside = gPlayerZones[uuid];
        for (auto const& [zid, z] : gZones) {
            bool in = (dim == z.dimKey && core::inBox(z.box, pos.x, pos.y, pos.z));
            bool wasIn = inside.count(zid) > 0;
            if (in && !wasIn) {
                inside.insert(zid);
                if (!z.enterMsg.empty()) core::sendChat(*p, z.enterMsg);
                if (!z.enterCmd.empty()) core::runConsoleCommand(core::fillText(z.enterCmd, {{"player", p->getRealName()}}));
            } else if (!in && wasIn) {
                inside.erase(zid);
                if (!z.leaveMsg.empty()) core::sendChat(*p, z.leaveMsg);
                if (!z.leaveCmd.empty()) core::runConsoleCommand(core::fillText(z.leaveCmd, {{"player", p->getRealName()}}));
            }
        }
    }

    // AutoMines
    for (auto& [_, m] : gMines) {
        if (m.intervalSec > 0 && now >= m.nextResetMs) {
            resetMineNow(m);
            m.nextResetMs = now + m.intervalSec * 1000LL;
        }
    }
}

} // namespace

void init() {
    loadAll();
    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            tickWorld();
            co_await ll::chrono::ticks{20};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void shutdown() { gRunning.store(false); }

bool isInsideRegion(std::string const& dimKey, double x, double y, double z) {
    for (auto const& [_, r] : gRegions) {
        if (r.dimKey == dimKey && core::inBox(r.box, x, y, z)) return true;
    }
    return false;
}

bool onPlayerBreakBlock(Player& player, int x, int y, int z, std::string const& dimKey) {
    for (auto const& [_, r] : gRegions) {
        if (r.dimKey == dimKey && core::inBox(r.box, x, y, z) && !r.allowBreak && !isRegionOwner(player, r)) {
            core::sendChat(player, r.denyMsg);
            return true;
        }
    }
    return false;
}

bool onPlayerPlaceBlock(Player& player, int x, int y, int z, std::string const& dimKey) {
    for (auto const& [_, r] : gRegions) {
        if (r.dimKey == dimKey && core::inBox(r.box, x, y, z) && !r.allowPlace && !isRegionOwner(player, r)) {
            core::sendChat(player, r.denyMsg);
            return true;
        }
    }
    return false;
}

bool onPlayerInteractBlock(Player& player, int x, int y, int z, std::string const& dimKey) {
    for (auto const& [_, r] : gRegions) {
        if (r.dimKey == dimKey && core::inBox(r.box, x, y, z) && !r.allowInteract && !isRegionOwner(player, r)) {
            core::sendChat(player, r.denyMsg);
            return true;
        }
    }
    return false;
}

bool onPlayerPvp(Player&, Player& victim) {
    auto pos = victim.getPosition();
    auto dim = core::dimKeyOf(victim.getDimensionId());
    for (auto const& [_, r] : gRegions) {
        if (r.dimKey == dim && core::inBox(r.box, pos.x, pos.y, pos.z) && !r.allowPvp) return true;
    }
    return false;
}

void openRegionsMenu(Player& player) {
    ll::form::SimpleForm form("§9Regions", std::to_string(gRegions.size()) + " region(s)");
    form.appendButton("§a+ Create Region", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aCreate Region");
        f.appendInput("id", "Region ID", "spawn")
         .appendInput("name", "Display Name", "Spawn")
         .appendInput("dim", "Dimension", "overworld", core::dimKeyOf(p.getDimensionId()))
         .appendInput("box", "Box (x1 y1 z1 x2 y2 z2)", "-20 0 -20 20 256 20")
         .appendToggle("break", "Allow Break", false)
         .appendToggle("place", "Allow Place", false)
         .appendToggle("interact", "Allow Interact", true)
         .appendToggle("pvp", "Allow PvP", false)
         .appendInput("owners", "Owners (comma separated)", "");
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openRegionsMenu(pl);
            auto boxOpt = core::parseBox(formutil::getCustomStr(res, "box"), true);
            if (!boxOpt) {
                core::sendChat(pl, "§cInvalid box format. Use: x1 y1 z1 x2 y2 z2");
                return openRegionsMenu(pl);
            }
            Region r;
            r.id = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (r.id.empty()) return openRegionsMenu(pl);
            r.name          = formutil::getCustomStr(res, "name", r.id);
            r.dimKey        = formutil::getCustomStr(res, "dim", "overworld");
            r.box           = *boxOpt;
            r.allowBreak    = formutil::getCustomBool(res, "break", false);
            r.allowPlace    = formutil::getCustomBool(res, "place", false);
            r.allowInteract = formutil::getCustomBool(res, "interact", true);
            r.allowPvp      = formutil::getCustomBool(res, "pvp", false);
            r.owners        = formutil::getCustomStr(res, "owners");
            saveRegion(r);
            core::sendChat(pl, "§aSaved region §f" + r.name);
            openRegionsMenu(pl);
        });
    });
    for (auto const& [id, r] : gRegions) {
        form.appendButton("§f" + r.name + "\n§7" + r.dimKey + " | " + core::boxText(r.box), "", "path", [id](Player& p) {
            formutil::confirmDelete(p, "region " + id, [id](bool ok) {
                if (ok) {
                    core::dbDel(REGION_PREFIX + id);
                    gRegions.erase(id);
                }
            });
        });
    }
    form.sendTo(player);
}

void openZonesMenu(Player& player) {
    ll::form::SimpleForm form("§bZones", std::to_string(gZones.size()) + " zone(s)");
    form.appendButton("§a+ Create Zone", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aCreate Zone");
        f.appendInput("id", "Zone ID", "hub")
         .appendInput("name", "Display Name", "Hub")
         .appendInput("dim", "Dimension", "overworld", core::dimKeyOf(p.getDimensionId()))
         .appendInput("box", "Box (x1 y1 z1 x2 y2 z2)", "-10 60 -10 10 80 10")
         .appendInput("enterMsg", "Enter Message", "")
         .appendInput("leaveMsg", "Leave Message", "")
         .appendInput("enterCmd", "Enter Command", "")
         .appendInput("leaveCmd", "Leave Command", "");
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openZonesMenu(pl);
            auto boxOpt = core::parseBox(formutil::getCustomStr(res, "box"), true);
            if (!boxOpt) return openZonesMenu(pl);
            Zone z;
            z.id = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (z.id.empty()) return openZonesMenu(pl);
            z.name     = formutil::getCustomStr(res, "name", z.id);
            z.dimKey   = formutil::getCustomStr(res, "dim", "overworld");
            z.box      = *boxOpt;
            z.enterMsg = formutil::getCustomStr(res, "enterMsg");
            z.leaveMsg = formutil::getCustomStr(res, "leaveMsg");
            z.enterCmd = formutil::getCustomStr(res, "enterCmd");
            z.leaveCmd = formutil::getCustomStr(res, "leaveCmd");
            saveZone(z);
            openZonesMenu(pl);
        });
    });
    for (auto const& [id, z] : gZones) {
        form.appendButton("§f" + z.name + "\n§7" + core::boxText(z.box), "", "path", [id](Player& p) {
            formutil::confirmDelete(p, "zone " + id, [id](bool ok) {
                if (ok) {
                    core::dbDel(ZONE_PREFIX + id);
                    gZones.erase(id);
                }
            });
        });
    }
    form.sendTo(player);
}

void openAutoMineMenu(Player& player) {
    ll::form::SimpleForm form("§6AutoMines", std::to_string(gMines.size()) + " mine(s)");
    form.appendButton("§a+ Create AutoMine", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aCreate AutoMine");
        f.appendInput("id", "Mine ID", "mine1")
         .appendInput("name", "Display Name", "Main Mine")
         .appendInput("dim", "Dimension", "overworld", core::dimKeyOf(p.getDimensionId()))
         .appendInput("box", "Box (x1 y1 z1 x2 y2 z2)", "0 50 0 15 65 15")
         .appendInput("blocks", "Block ID", "minecraft:stone", "minecraft:stone")
         .appendInput("interval", "Reset Interval (seconds)", "300", "300")
         .appendToggle("rescue", "Rescue Players Before Reset", true);
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openAutoMineMenu(pl);
            auto boxOpt = core::parseBox(formutil::getCustomStr(res, "box"), true);
            if (!boxOpt) return openAutoMineMenu(pl);
            AutoMine m;
            m.id = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (m.id.empty()) return openAutoMineMenu(pl);
            m.name          = formutil::getCustomStr(res, "name", m.id);
            m.dimKey        = formutil::getCustomStr(res, "dim", "overworld");
            m.box           = *boxOpt;
            m.blocks        = formutil::getCustomStr(res, "blocks", "minecraft:stone");
            m.intervalSec   = core::toInt(formutil::getCustomStr(res, "interval"), 300, 10, 86400);
            m.rescuePlayers = formutil::getCustomBool(res, "rescue", true);
            m.nextResetMs   = core::nowMs() + m.intervalSec * 1000LL;
            saveMine(m);
            openAutoMineMenu(pl);
        });
    });
    for (auto const& [id, m] : gMines) {
        form.appendButton("§f" + m.name + "\n§7" + m.blocks + " | " + std::to_string(m.intervalSec) + "s", "", "path", [id, m](Player& p) {
            ll::form::SimpleForm act("§6" + m.name, core::boxText(m.box));
            act.appendButton("§aReset Now", "", "path", [m](Player& pl) {
                resetMineNow(m);
                core::sendChat(pl, "§aMine reset.");
            });
            act.appendButton("§cDelete", "", "path", [id](Player& pl) {
                formutil::confirmDelete(pl, id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(MINE_PREFIX + id);
                        gMines.erase(id);
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

void openBorderMenu(Player& player) {
    ll::form::CustomForm form("§4World Border");
    form.appendToggle("enabled", "Enable Border", gBorder.enabled)
        .appendInput("dim", "Dimension", "overworld", gBorder.dimKey)
        .appendInput("cx", "Center X", "0", std::to_string(gBorder.centerX))
        .appendInput("cz", "Center Z", "0", std::to_string(gBorder.centerZ))
        .appendInput("radius", "Radius (blocks)", "5000", std::to_string(gBorder.radius))
        .appendToggle("push", "Push Players Back", gBorder.pushBack)
        .appendInput("msg", "Warning Message", "", gBorder.warnMsg);
    form.sendTo(player, [](Player& p, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
        if (!res.has_value()) return;
        gBorder.enabled  = formutil::getCustomBool(res, "enabled", gBorder.enabled);
        gBorder.dimKey   = formutil::getCustomStr(res, "dim", gBorder.dimKey);
        gBorder.centerX  = core::num(formutil::getCustomStr(res, "cx"), gBorder.centerX);
        gBorder.centerZ  = core::num(formutil::getCustomStr(res, "cz"), gBorder.centerZ);
        gBorder.radius   = core::num(formutil::getCustomStr(res, "radius"), gBorder.radius, 10.0, 1000000.0);
        gBorder.pushBack = formutil::getCustomBool(res, "push", gBorder.pushBack);
        gBorder.warnMsg  = formutil::getCustomStr(res, "msg", gBorder.warnMsg);
        saveBorder();
        core::sendChat(p, "§aSaved world border.");
    });
}

} // namespace panel::worldsys
