#include "mc/deps/core/math/Vec3.h"
#include "structures/Structures.h"

#include "core/Core.h"
#include "core/FormUtil.h"
#include "core/JsonUtil.h"

#include "ll/api/chrono/GameChrono.h"
#include "ll/api/coro/CoroTask.h"
#include "ll/api/form/CustomForm.h"
#include "ll/api/form/SimpleForm.h"
#include "ll/api/thread/ServerThreadExecutor.h"

#include <atomic>
#include <sstream>
#include <unordered_map>

namespace panel::structures {

namespace {

constexpr const char* STRUCT_PREFIX = "custom_struct_";
constexpr const char* PRESET_PREFIX = "chest_preset_";
constexpr const char* ENT_PREFIX    = "saved_entity_";

struct StructureDef {
    std::string id;
    std::string name;
    std::string dimKey = "overworld";
    int         x = 0, y = 64, z = 0;
    int         refreshSeconds = 0;
    int64_t     nextRefreshMs  = 0;
    std::string presetId;
};

struct SavedEntity {
    std::string id;
    std::string name;
    std::string structureName;
    int         rotation = 0; // 0, 90, 180, 270
    std::string spawnMsg;
};

std::unordered_map<std::string, StructureDef> gStructs;
std::unordered_map<std::string, SavedEntity>  gEntities;
std::atomic<bool>                             gRunning{false};

void loadAll() {
    gStructs.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(STRUCT_PREFIX)) {
        StructureDef s;
        s.id             = k.substr(std::char_traits<char>::length(STRUCT_PREFIX));
        s.name           = jsonutil::getStr(j, "name", s.id);
        s.dimKey         = jsonutil::getStr(j, "dimKey", "overworld");
        s.x              = jsonutil::getInt(j, "x", 0);
        s.y              = jsonutil::getInt(j, "y", 64);
        s.z              = jsonutil::getInt(j, "z", 0);
        s.refreshSeconds = jsonutil::getInt(j, "refreshSeconds", 0);
        s.presetId       = jsonutil::getStr(j, "presetId");
        s.nextRefreshMs  = s.refreshSeconds > 0 ? core::nowMs() + s.refreshSeconds * 1000LL : 0;
        gStructs[s.id]   = std::move(s);
    }

    gEntities.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(ENT_PREFIX)) {
        SavedEntity e;
        e.id            = k.substr(std::char_traits<char>::length(ENT_PREFIX));
        e.name          = jsonutil::getStr(j, "name", e.id);
        e.structureName = jsonutil::getStr(j, "structureName", e.id);
        e.rotation      = jsonutil::getInt(j, "rotation", 0);
        e.spawnMsg      = jsonutil::getStr(j, "spawnMsg");
        gEntities[e.id] = std::move(e);
    }
}

void saveStruct(StructureDef const& s) {
    core::dbSetJson(STRUCT_PREFIX + s.id, {
        {"name", s.name}, {"dimKey", s.dimKey}, {"x", s.x}, {"y", s.y}, {"z", s.z},
        {"refreshSeconds", s.refreshSeconds}, {"presetId", s.presetId}
    });
    gStructs[s.id] = s;
}

void saveEntity(SavedEntity const& e) {
    core::dbSetJson(ENT_PREFIX + e.id, {
        {"name", e.name}, {"structureName", e.structureName},
        {"rotation", e.rotation}, {"spawnMsg", e.spawnMsg}
    });
    gEntities[e.id] = e;
}

void placeStructure(std::string const& id, std::string const& dimKey, int x, int y, int z, int rotDeg = 0) {
    std::ostringstream oss;
    oss << "execute in " << core::dimMcId(dimKey) << " run structure load \"" << id << "\" "
        << x << " " << y << " " << z << " " << rotDeg << "_degrees";
    core::runConsoleCommand(oss.str());
}

void tickRefresh() {
    int64_t now = core::nowMs();
    for (auto& [id, s] : gStructs) {
        if (s.refreshSeconds > 0 && s.nextRefreshMs > 0 && now >= s.nextRefreshMs) {
            placeStructure(s.id, s.dimKey, s.x, s.y, s.z);
            s.nextRefreshMs = now + s.refreshSeconds * 1000LL;
        }
    }
}

} // namespace

void init() {
    loadAll();
    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            tickRefresh();
            co_await ll::chrono::ticks{20};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void shutdown() { gRunning.store(false); }

void openStructuresMenu(Player& player) {
    ll::form::SimpleForm form("§3Custom Structures", std::to_string(gStructs.size()) + " saved structure(s)");
    form.appendButton("§a+ Register Structure", "", "path", [](Player& p) {
        auto pos = p.getPosition();
        auto dim = core::dimKeyOf(p.getDimensionId());
        ll::form::CustomForm f("§aRegister Structure");
        f.appendInput("id", "Structure ID", "arena_1")
         .appendInput("name", "Display Name", "Arena 1")
         .appendInput("dim", "Dimension", "overworld", dim)
         .appendInput("coords", "Origin (x y z)", "", std::to_string(static_cast<int>(pos.x)) + " " + std::to_string(static_cast<int>(pos.y)) + " " + std::to_string(static_cast<int>(pos.z)))
         .appendInput("refresh", "Auto-Refresh Seconds (0=off)", "0", "0")
         .appendInput("preset", "Chest Preset ID (optional)", "");
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openStructuresMenu(pl);
            StructureDef s;
            s.id = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (s.id.empty()) return openStructuresMenu(pl);
            s.name   = formutil::getCustomStr(res, "name", s.id);
            s.dimKey = formutil::getCustomStr(res, "dim", "overworld");
            auto pts = core::splitWords(formutil::getCustomStr(res, "coords"));
            if (pts.size() >= 3) {
                s.x = core::toInt(pts[0], 0);
                s.y = core::toInt(pts[1], 64);
                s.z = core::toInt(pts[2], 0);
            }
            s.refreshSeconds = core::toInt(formutil::getCustomStr(res, "refresh"), 0, 0, 86400);
            s.nextRefreshMs  = s.refreshSeconds > 0 ? core::nowMs() + s.refreshSeconds * 1000LL : 0;
            s.presetId       = formutil::getCustomStr(res, "preset");
            saveStruct(s);
            core::sendChat(pl, "§aSaved structure §f" + s.name);
            openStructuresMenu(pl);
        });
    });
    for (auto const& [id, s] : gStructs) {
        form.appendButton("§f" + s.name + "\n§7" + s.dimKey + " " + std::to_string(s.x) + "," + std::to_string(s.y) + "," + std::to_string(s.z), "", "path", [id, s](Player& p) {
            ll::form::SimpleForm act("§3" + s.name, "Auto-refresh: " + std::to_string(s.refreshSeconds) + "s");
            act.appendButton("Place at Origin", "", "path", [s](Player& pl) {
                placeStructure(s.id, s.dimKey, s.x, s.y, s.z);
                core::sendChat(pl, "§aPlaced §f" + s.name);
            });
            act.appendButton("Place at My Position", "", "path", [s](Player& pl) {
                auto pos = pl.getPosition();
                placeStructure(s.id, core::dimKeyOf(pl.getDimensionId()), static_cast<int>(pos.x), static_cast<int>(pos.y), static_cast<int>(pos.z));
                core::sendChat(pl, "§aPlaced copy of §f" + s.name);
            });
            act.appendButton("§cDelete", "", "path", [id](Player& pl) {
                formutil::confirmDelete(pl, id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(STRUCT_PREFIX + id);
                        gStructs.erase(id);
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

void openSavedEntitiesMenu(Player& player) {
    ll::form::SimpleForm form("§5Saved Entities", std::to_string(gEntities.size()) + " saved");
    form.appendButton("§a+ Register Saved Entity", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aRegister Saved Entity");
        f.appendInput("id", "Entry ID", "boss_1")
         .appendInput("name", "Display Name", "Boss 1")
         .appendInput("struct", "BDS Structure Name", "saved_boss_1")
         .appendInput("rot", "Rotation (0/90/180/270)", "0", "0")
         .appendInput("msg", "Spawn Message", "");
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openSavedEntitiesMenu(pl);
            SavedEntity e;
            e.id            = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
            if (e.id.empty()) return openSavedEntitiesMenu(pl);
            e.name          = formutil::getCustomStr(res, "name", e.id);
            e.structureName = formutil::getCustomStr(res, "struct", e.id);
            e.rotation      = core::toInt(formutil::getCustomStr(res, "rot"), 0, 0, 270);
            e.spawnMsg      = formutil::getCustomStr(res, "msg");
            saveEntity(e);
            openSavedEntitiesMenu(pl);
        });
    });
    for (auto const& [id, e] : gEntities) {
        form.appendButton("§f" + e.name + "\n§7Structure: " + e.structureName, "", "path", [id, e](Player& p) {
            ll::form::SimpleForm act("§5" + e.name, "Rotation: " + std::to_string(e.rotation));
            act.appendButton("Spawn Here", "", "path", [e](Player& pl) {
                auto pos = pl.getPosition();
                placeStructure(e.structureName, core::dimKeyOf(pl.getDimensionId()), static_cast<int>(pos.x), static_cast<int>(pos.y), static_cast<int>(pos.z), e.rotation);
                if (!e.spawnMsg.empty()) core::sendChat(pl, e.spawnMsg);
            });
            act.appendButton("§cDelete", "", "path", [id](Player& pl) {
                formutil::confirmDelete(pl, id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(ENT_PREFIX + id);
                        gEntities.erase(id);
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

} // namespace panel::structures
