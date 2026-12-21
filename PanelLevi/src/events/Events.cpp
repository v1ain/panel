#include "events/Events.h"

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
#include <sstream>
#include <unordered_map>
#include <vector>

namespace panel::events {

namespace {

constexpr const char* EVENT_PREFIX = "custom_event_";
constexpr const char* SCHED_KEY    = "event_schedules";

struct EventDef {
    std::string id;
    std::string name;
    std::string dimKey        = "overworld";
    int         x = 0, y = 70, z = 0;
    std::string containerId   = "minecraft:chest";
    std::string structureName;
    std::string loot; // id*count@chance
    int         lockSeconds   = 60;
    int         staySeconds   = 300;
    std::string particle;
    std::string startSound    = "random.orb";
    std::string announceMsg   = "§6[Event] §e{name} §fstarted at §a{x}, {y}, {z}§f!";
    std::string unlockMsg     = "§a[Event] §e{name} §fis now unlocked!";
    std::string endMsg        = "§7[Event] §e{name} §fhas ended.";
};

struct ActiveInstance {
    std::string uid;
    EventDef    def;
    std::string dimKey;
    int         x = 0, y = 70, z = 0;
    bool        locked = true;
    int64_t     unlockAtMs = 0;
    int64_t     endAtMs    = 0;
};

struct ScheduleEntry {
    std::string id;
    std::string eventId;
    int         intervalSec = 3600;
    bool        repeat      = true;
    int64_t     nextRunMs   = 0;
};

std::unordered_map<std::string, EventDef> gEvents;
std::vector<ActiveInstance>               gActive;
std::vector<ScheduleEntry>                gSchedules;
std::atomic<bool>                         gRunning{false};
uint64_t                                  gNextUid = 1;

void loadAll() {
    gEvents.clear();
    for (auto const& [k, j] : core::dbScanPrefixJson(EVENT_PREFIX)) {
        EventDef e;
        e.id            = k.substr(std::char_traits<char>::length(EVENT_PREFIX));
        e.name          = jsonutil::getStr(j, "name", e.id);
        e.dimKey        = jsonutil::getStr(j, "dimKey", "overworld");
        e.x             = jsonutil::getInt(j, "x", 0);
        e.y             = jsonutil::getInt(j, "y", 70);
        e.z             = jsonutil::getInt(j, "z", 0);
        e.containerId   = jsonutil::getStr(j, "containerId", "minecraft:chest");
        e.structureName = jsonutil::getStr(j, "structureName");
        e.loot          = jsonutil::getStr(j, "loot");
        e.lockSeconds   = jsonutil::getInt(j, "lockSeconds", 60);
        e.staySeconds   = jsonutil::getInt(j, "staySeconds", 300);
        e.particle      = jsonutil::getStr(j, "particle");
        e.startSound    = jsonutil::getStr(j, "startSound", "random.orb");
        e.announceMsg   = jsonutil::getStr(j, "announceMsg", e.announceMsg);
        e.unlockMsg     = jsonutil::getStr(j, "unlockMsg", e.unlockMsg);
        e.endMsg        = jsonutil::getStr(j, "endMsg", e.endMsg);
        gEvents[e.id] = std::move(e);
    }

    gSchedules.clear();
    auto js = core::dbGetJson(SCHED_KEY, nlohmann::json::array());
    if (js.is_array()) {
        for (auto const& s : js) {
            ScheduleEntry se;
            se.id          = jsonutil::getStr(s, "id");
            se.eventId     = jsonutil::getStr(s, "eventId");
            se.intervalSec = jsonutil::getInt(s, "intervalSec", 3600);
            se.repeat      = jsonutil::getBool(s, "repeat", true);
            se.nextRunMs   = jsonutil::getI64(s, "nextRunMs", core::nowMs() + se.intervalSec * 1000LL);
            gSchedules.push_back(std::move(se));
        }
    }
}

void saveEvent(EventDef const& e) {
    core::dbSetJson(EVENT_PREFIX + e.id, {
        {"name", e.name}, {"dimKey", e.dimKey}, {"x", e.x}, {"y", e.y}, {"z", e.z},
        {"containerId", e.containerId}, {"structureName", e.structureName}, {"loot", e.loot},
        {"lockSeconds", e.lockSeconds}, {"staySeconds", e.staySeconds},
        {"particle", e.particle}, {"startSound", e.startSound},
        {"announceMsg", e.announceMsg}, {"unlockMsg", e.unlockMsg}, {"endMsg", e.endMsg}
    });
    gEvents[e.id] = e;
}

void saveSchedules() {
    nlohmann::json arr = nlohmann::json::array();
    for (auto const& s : gSchedules) {
        arr.push_back({
            {"id", s.id}, {"eventId", s.eventId},
            {"intervalSec", s.intervalSec}, {"repeat", s.repeat}, {"nextRunMs", s.nextRunMs}
        });
    }
    core::dbSetJson(SCHED_KEY, arr);
}

std::unordered_map<std::string, std::string> instVars(ActiveInstance const& inst) {
    return {
        {"name", inst.def.name},
        {"id", inst.def.id},
        {"dim", inst.dimKey},
        {"x", std::to_string(inst.x)},
        {"y", std::to_string(inst.y)},
        {"z", std::to_string(inst.z)},
        {"state", inst.locked ? "Locked" : "Open"}
    };
}

void activateEvent(EventDef const& ev) {
    int64_t now = core::nowMs();
    ActiveInstance inst;
    inst.uid        = "ev_" + std::to_string(gNextUid++);
    inst.def        = ev;
    inst.dimKey     = ev.dimKey;
    inst.x          = ev.x;
    inst.y          = ev.y;
    inst.z          = ev.z;
    inst.locked     = ev.lockSeconds > 0;
    inst.unlockAtMs = now + ev.lockSeconds * 1000LL;
    inst.endAtMs    = inst.unlockAtMs + ev.staySeconds * 1000LL;

    if (!ev.structureName.empty()) {
        std::ostringstream oss;
        oss << "execute in " << core::dimMcId(ev.dimKey) << " run structure load \"" << ev.structureName
            << "\" " << ev.x << " " << ev.y << " " << ev.z;
        core::runConsoleCommand(oss.str());
    }
    if (!ev.containerId.empty()) {
        std::ostringstream oss;
        oss << "execute in " << core::dimMcId(ev.dimKey) << " run setblock " << ev.x << " " << ev.y << " " << ev.z
            << " " << ev.containerId << " replace";
        core::runConsoleCommand(oss.str());
    }
    if (!ev.startSound.empty()) {
        core::playSound(ev.dimKey, ev.x, ev.y, ev.z, ev.startSound, 1.0f, 1.0f);
    }
    if (!ev.announceMsg.empty()) {
        core::broadcast(core::fillText(ev.announceMsg, instVars(inst)));
    }
    gActive.push_back(std::move(inst));
}

void tickEvents() {
    int64_t now = core::nowMs();

    // Update active instances
    for (auto it = gActive.begin(); it != gActive.end();) {
        if (it->locked && now >= it->unlockAtMs) {
            it->locked = false;
            if (!it->def.unlockMsg.empty()) {
                core::broadcast(core::fillText(it->def.unlockMsg, instVars(*it)));
            }
        }
        if (!it->def.particle.empty()) {
            core::spawnParticle(it->dimKey, it->x + 0.5, it->y + 1.2, it->z + 0.5, it->def.particle);
        }
        if (now >= it->endAtMs) {
            if (!it->def.endMsg.empty()) {
                core::broadcast(core::fillText(it->def.endMsg, instVars(*it)));
            }
            std::ostringstream oss;
            oss << "execute in " << core::dimMcId(it->dimKey) << " run setblock " << it->x << " " << it->y << " " << it->z << " air";
            core::runConsoleCommand(oss.str());
            it = gActive.erase(it);
            continue;
        }
        ++it;
    }

    // Check schedules
    bool schedDirty = false;
    for (auto it = gSchedules.begin(); it != gSchedules.end();) {
        if (now >= it->nextRunMs) {
            auto eit = gEvents.find(it->eventId);
            if (eit != gEvents.end()) activateEvent(eit->second);
            if (it->repeat) {
                it->nextRunMs = now + std::max(10, it->intervalSec) * 1000LL;
                schedDirty = true;
                ++it;
            } else {
                it = gSchedules.erase(it);
                schedDirty = true;
                continue;
            }
        } else {
            ++it;
        }
    }
    if (schedDirty) saveSchedules();
}

void editEventForm(Player& player, EventDef ex) {
    ll::form::CustomForm form("§eEdit Event: " + (ex.id.empty() ? "New" : ex.id));
    form.appendInput("id", "Event ID", "supply_drop", ex.id)
        .appendInput("name", "Display Name", "Supply Drop", ex.name)
        .appendInput("dim", "Dimension", "overworld", ex.dimKey)
        .appendInput("coords", "Coords (x y z)", "0 70 0", std::to_string(ex.x) + " " + std::to_string(ex.y) + " " + std::to_string(ex.z))
        .appendInput("container", "Container Block", "minecraft:chest", ex.containerId)
        .appendInput("structure", "Structure Name (optional)", "", ex.structureName)
        .appendInput("loot", "Loot Table (id*count@chance)", "", ex.loot)
        .appendInput("lock", "Lock Seconds", "60", std::to_string(ex.lockSeconds))
        .appendInput("stay", "Stay Seconds", "300", std::to_string(ex.staySeconds))
        .appendInput("particle", "Particle (optional)", "minecraft:totem_particle", ex.particle)
        .appendInput("announce", "Start Announcement", "", ex.announceMsg);
    form.sendTo(player, [](Player& p, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
        if (!res.has_value()) return openEventsMenu(p);
        EventDef e;
        e.id = core::toLower(core::trim(formutil::getCustomStr(res, "id")));
        if (e.id.empty()) return openEventsMenu(p);
        e.name          = formutil::getCustomStr(res, "name", e.id);
        e.dimKey        = formutil::getCustomStr(res, "dim", "overworld");
        auto pts        = core::splitWords(formutil::getCustomStr(res, "coords"));
        if (pts.size() >= 3) {
            e.x = core::toInt(pts[0], 0);
            e.y = core::toInt(pts[1], 70);
            e.z = core::toInt(pts[2], 0);
        }
        e.containerId   = formutil::getCustomStr(res, "container", "minecraft:chest");
        e.structureName = formutil::getCustomStr(res, "structure");
        e.loot          = formutil::getCustomStr(res, "loot");
        e.lockSeconds   = core::toInt(formutil::getCustomStr(res, "lock"), 60, 0, 86400);
        e.staySeconds   = core::toInt(formutil::getCustomStr(res, "stay"), 300, 1, 86400);
        e.particle      = formutil::getCustomStr(res, "particle");
        e.announceMsg   = formutil::getCustomStr(res, "announce", e.announceMsg);
        saveEvent(e);
        core::sendChat(p, "§aSaved event §f" + e.name);
        openEventsMenu(p);
    });
}

} // namespace

void init() {
    loadAll();
    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            tickEvents();
            co_await ll::chrono::ticks{20};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void shutdown() { gRunning.store(false); }

bool onPlayerInteractBlock(Player& player, int x, int y, int z, std::string const& dimKey) {
    for (auto const& inst : gActive) {
        if (inst.locked && inst.dimKey == dimKey && inst.x == x && inst.y == y && inst.z == z) {
            if (!core::isAdmin(player)) {
                int64_t left = std::max<int64_t>(0, (inst.unlockAtMs - core::nowMs() + 999) / 1000);
                core::sendChat(player, "§cThis event chest unlocks in §f" + std::to_string(left) + "s§c.");
                return true;
            }
        }
    }
    return false;
}

bool onPlayerBreakBlock(Player& player, int x, int y, int z, std::string const& dimKey) {
    for (auto const& inst : gActive) {
        if (inst.dimKey == dimKey && inst.x == x && inst.y == y && inst.z == z) {
            if (!core::isAdmin(player)) {
                core::sendChat(player, "§cYou cannot break an active event container.");
                return true;
            }
        }
    }
    return false;
}

std::string fillEventText(std::string const& text) {
    if (gActive.empty()) return text;
    return core::fillText(text, instVars(gActive.front()));
}

void openEventsMenu(Player& player) {
    ll::form::SimpleForm form("§eEvents", std::to_string(gEvents.size()) + " event(s), " + std::to_string(gActive.size()) + " active");
    form.appendButton("§a+ Create Event", "", "path", [](Player& p) { editEventForm(p, EventDef{}); });
    form.appendButton("§bActive Event Manager", "", "path", [](Player& p) { openEventManager(p); });
    form.appendButton("§dSchedules", "", "path", [](Player& p) { openScheduleMenu(p); });
    for (auto const& [id, e] : gEvents) {
        form.appendButton("§f" + e.name + "\n§7" + e.dimKey + " " + std::to_string(e.x) + "," + std::to_string(e.y) + "," + std::to_string(e.z), "", "path", [id, e](Player& p) {
            ll::form::SimpleForm act("§e" + e.name, "ID: " + id);
            act.appendButton("§aStart Now", "", "path", [e](Player& pl) {
                activateEvent(e);
                core::sendChat(pl, "§aStarted event §f" + e.name);
            });
            act.appendButton("Edit", "", "path", [e](Player& pl) { editEventForm(pl, e); });
            act.appendButton("§cDelete", "", "path", [id](Player& pl) {
                formutil::confirmDelete(pl, id, [id](bool ok) {
                    if (ok) {
                        core::dbDel(EVENT_PREFIX + id);
                        gEvents.erase(id);
                    }
                });
            });
            act.sendTo(p);
        });
    }
    form.sendTo(player);
}

void openEventManager(Player& player) {
    ll::form::SimpleForm form("§bActive Events", std::to_string(gActive.size()) + " running");
    for (size_t i = 0; i < gActive.size(); ++i) {
        auto const& inst = gActive[i];
        std::string uid  = inst.uid;
        form.appendButton(inst.def.name + (inst.locked ? " §c[Locked]" : " §a[Open]"), "", "path", [uid](Player& p) {
            for (auto it = gActive.begin(); it != gActive.end(); ++it) {
                if (it->uid != uid) continue;
                ll::form::SimpleForm act("§b" + it->def.name, it->locked ? "Status: Locked" : "Status: Open");
                act.appendButton("§aUnlock Now", "", "path", [uid](Player& pl) {
                    for (auto& a : gActive) {
                        if (a.uid == uid) {
                            a.locked = false;
                            core::broadcast(core::fillText(a.def.unlockMsg, instVars(a)));
                            core::sendChat(pl, "§aUnlocked event.");
                        }
                    }
                });
                act.appendButton("§cEnd Now", "", "path", [uid](Player& pl) {
                    for (auto a = gActive.begin(); a != gActive.end(); ++a) {
                        if (a->uid == uid) {
                            gActive.erase(a);
                            core::sendChat(pl, "§eEnded event.");
                            break;
                        }
                    }
                });
                act.sendTo(p);
                break;
            }
        });
    }
    form.sendTo(player);
}

void openScheduleMenu(Player& player) {
    ll::form::SimpleForm form("§dEvent Schedules", std::to_string(gSchedules.size()) + " scheduled");
    form.appendButton("§a+ Add Schedule", "", "path", [](Player& p) {
        ll::form::CustomForm f("§aAdd Schedule");
        f.appendInput("eventId", "Event ID", "supply_drop")
         .appendInput("interval", "Interval (seconds)", "3600", "3600")
         .appendToggle("repeat", "Repeat", true);
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openScheduleMenu(pl);
            ScheduleEntry s;
            s.id          = "sched_" + std::to_string(core::nowMs());
            s.eventId     = core::toLower(core::trim(formutil::getCustomStr(res, "eventId")));
            s.intervalSec = core::toInt(formutil::getCustomStr(res, "interval"), 3600, 10, 604800);
            s.repeat      = formutil::getCustomBool(res, "repeat", true);
            s.nextRunMs   = core::nowMs() + s.intervalSec * 1000LL;
            gSchedules.push_back(std::move(s));
            saveSchedules();
            openScheduleMenu(pl);
        });
    });
    for (auto const& s : gSchedules) {
        int64_t left = std::max<int64_t>(0, (s.nextRunMs - core::nowMs()) / 1000);
        form.appendButton("§f" + s.eventId + "\n§7Next in " + std::to_string(left) + "s", "", "path", [id = s.id](Player& p) {
            formutil::confirmDelete(p, "schedule " + id, [id](bool ok) {
                if (!ok) return;
                gSchedules.erase(std::remove_if(gSchedules.begin(), gSchedules.end(), [&](auto const& x) { return x.id == id; }), gSchedules.end());
                saveSchedules();
            });
        });
    }
    form.sendTo(player);
}

} // namespace panel::events
