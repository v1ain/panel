#include "core/Core.h"

#include "mc/deps/core/utility/MCRESULT.h"
#include "mc/server/ServerLevel.h"
#include "ll/api/chrono/GameChrono.h"
#include "ll/api/coro/CoroTask.h"
#include "ll/api/mod/NativeMod.h"
#include "ll/api/service/Bedrock.h"
#include "ll/api/thread/ServerThreadExecutor.h"
#include "mc/deps/core/math/Vec3.h"
#include "mc/server/commands/CommandContext.h"
#include "mc/server/commands/CommandOrigin.h"
#include "mc/server/commands/CommandPermissionLevel.h"
#include "mc/server/commands/MinecraftCommands.h"
#include "mc/server/commands/ServerCommandOrigin.h"
#include "mc/world/Minecraft.h"
#include "mc/world/level/Level.h"
#include "mc/world/level/dimension/VanillaDimensions.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cmath>
#include <regex>
#include <sstream>

namespace panel::core {

namespace {

std::unique_ptr<ll::data::KeyValueDB> gDb;
std::atomic<uint64_t>                 gTick{0};
std::atomic<bool>                     gRunning{false};
std::function<bool(Player const&)>    gAdminChecker;

struct BarEntry {
    std::string text;
    int         prio     = 1;
    int         ttlTicks = DEFAULT_BAR_TTL;
};

std::unordered_map<std::string, std::unordered_map<std::string, BarEntry>> gBars;

} // namespace

std::string dimKeyOf(int dimId) {
    switch (dimId) {
    case 1:  return "nether";
    case 2:  return "the_end";
    default: return "overworld";
    }
}

int dimIdOf(std::string_view key) {
    auto k = toLower(trim(key));
    if (k == "nether" || k == "minecraft:nether" || k == "1") return 1;
    if (k == "the_end" || k == "end" || k == "minecraft:the_end" || k == "2") return 2;
    return 0;
}

std::string dimLabelOf(std::string_view key) {
    int id = dimIdOf(key);
    return DIM_LABELS[id >= 0 && id <= 2 ? id : 0];
}

std::string dimMcId(std::string_view key) {
    int id = dimIdOf(key);
    if (id == 1) return "minecraft:nether";
    if (id == 2) return "minecraft:the_end";
    return "minecraft:overworld";
}

double num(std::string_view s, double fallback, double lo, double hi) {
    auto t = trim(s);
    if (t.empty()) return fallback;
    try {
        double v = std::stod(t);
        if (!std::isfinite(v)) return fallback;
        return std::clamp(v, lo, hi);
    } catch (...) {
        return fallback;
    }
}

int toInt(std::string_view s, int fallback, int lo, int hi) {
    return static_cast<int>(std::llround(num(s, static_cast<double>(fallback), static_cast<double>(lo), static_cast<double>(hi))));
}

std::string trim(std::string_view s) {
    size_t start = 0;
    while (start < s.size() && std::isspace(static_cast<unsigned char>(s[start]))) ++start;
    size_t end = s.size();
    while (end > start && std::isspace(static_cast<unsigned char>(s[end - 1]))) --end;
    return std::string(s.substr(start, end - start));
}

std::string toLower(std::string_view s) {
    std::string out(s);
    std::transform(out.begin(), out.end(), out.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return out;
}

std::vector<std::string> splitList(std::string_view s, char delim) {
    std::vector<std::string> out;
    size_t start = 0;
    while (start <= s.size()) {
        size_t pos = s.find(delim, start);
        auto   tok = trim(s.substr(start, pos == std::string_view::npos ? s.size() - start : pos - start));
        if (!tok.empty()) out.push_back(std::move(tok));
        if (pos == std::string_view::npos) break;
        start = pos + 1;
    }
    return out;
}

std::vector<std::string> splitWords(std::string_view s) {
    std::vector<std::string> out;
    std::istringstream       iss{std::string(s)};
    std::string              tok;
    while (iss >> tok) out.push_back(std::move(tok));
    return out;
}

std::string join(std::vector<std::string> const& items, std::string_view sep) {
    std::string out;
    for (size_t i = 0; i < items.size(); ++i) {
        if (i > 0) out += sep;
        out += items[i];
    }
    return out;
}

std::string prettyId(std::string_view id) {
    auto   s     = std::string(id);
    size_t colon = s.find(':');
    if (colon != std::string::npos) s = s.substr(colon + 1);
    bool cap = true;
    for (auto& c : s) {
        if (c == '_') {
            c   = ' ';
            cap = true;
        } else if (cap) {
            c   = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
            cap = false;
        }
    }
    return s;
}

std::string fillText(std::string text, std::unordered_map<std::string, std::string> const& vars) {
    for (auto const& [k, v] : vars) {
        std::string needle = "{" + k + "}";
        size_t      pos    = 0;
        while ((pos = text.find(needle, pos)) != std::string::npos) {
            text.replace(pos, needle.size(), v);
            pos += v.size();
        }
    }
    return text;
}

bool idMatcher(std::string_view pattern, std::string_view id) {
    auto p = toLower(trim(pattern));
    auto t = toLower(trim(id));
    if (p.empty()) return false;
    if (p == "*") return true;
    if (p.find(':') == std::string::npos && t.rfind("minecraft:", 0) == 0) {
        p = "minecraft:" + p;
    }
    if (p.find('*') != std::string::npos) {
        std::string rx;
        for (char c : p) {
            if (c == '*') rx += ".*";
            else if (std::string(".+?^$()[]{}|\\").find(c) != std::string::npos) {
                rx += '\\';
                rx += c;
            } else {
                rx += c;
            }
        }
        try {
            return std::regex_match(t, std::regex(rx));
        } catch (...) {
            return false;
        }
    }
    return t == p;
}

int64_t parseDurationMs(std::string_view str) {
    auto s = toLower(trim(str));
    if (s.empty() || s == "0" || s == "perm" || s == "permanent" || s == "forever") return 0;
    int64_t totalMs = 0;
    size_t  i       = 0;
    while (i < s.size()) {
        while (i < s.size() && std::isspace(static_cast<unsigned char>(s[i]))) ++i;
        size_t numStart = i;
        while (i < s.size() && (std::isdigit(static_cast<unsigned char>(s[i])) || s[i] == '.')) ++i;
        if (i == numStart) {
            ++i;
            continue;
        }
        double val = 0.0;
        try {
            val = std::stod(s.substr(numStart, i - numStart));
        } catch (...) {
            continue;
        }
        while (i < s.size() && std::isspace(static_cast<unsigned char>(s[i]))) ++i;
        size_t unitStart = i;
        while (i < s.size() && std::isalpha(static_cast<unsigned char>(s[i]))) ++i;
        auto unit = s.substr(unitStart, i - unitStart);
        if (unit.empty() || unit == "s" || unit == "sec" || unit == "secs" || unit == "second" || unit == "seconds") {
            totalMs += static_cast<int64_t>(val * 1000.0);
        } else if (unit == "m" || unit == "min" || unit == "mins" || unit == "minute" || unit == "minutes") {
            totalMs += static_cast<int64_t>(val * 60'000.0);
        } else if (unit == "h" || unit == "hr" || unit == "hrs" || unit == "hour" || unit == "hours") {
            totalMs += static_cast<int64_t>(val * 3'600'000.0);
        } else if (unit == "d" || unit == "day" || unit == "days") {
            totalMs += static_cast<int64_t>(val * 86'400'000.0);
        } else if (unit == "w" || unit == "week" || unit == "weeks") {
            totalMs += static_cast<int64_t>(val * 604'800'000.0);
        } else if (unit == "t" || unit == "tick" || unit == "ticks") {
            totalMs += static_cast<int64_t>(val * 50.0);
        }
    }
    return std::max<int64_t>(0, totalMs);
}

int64_t parseDurationTicks(std::string_view str) {
    return parseDurationMs(str) / 50;
}

std::string formatTicks(int64_t ticks) {
    if (ticks < 0) ticks = 0;
    int64_t totalSec = ticks / 20;
    int64_t h        = totalSec / 3600;
    int64_t m        = (totalSec % 3600) / 60;
    int64_t s        = totalSec % 60;
    std::ostringstream oss;
    if (h > 0) oss << h << "h ";
    if (m > 0 || h > 0) oss << m << "m ";
    oss << s << "s";
    return oss.str();
}

std::string formatDurationMs(int64_t ms) {
    if (ms <= 0) return "Permanent";
    int64_t totalSec = ms / 1000;
    int64_t d        = totalSec / 86400;
    int64_t h        = (totalSec % 86400) / 3600;
    int64_t m        = (totalSec % 3600) / 60;
    int64_t s        = totalSec % 60;
    std::ostringstream oss;
    if (d > 0) oss << d << "d ";
    if (h > 0) oss << h << "h ";
    if (m > 0) oss << m << "m ";
    if (s > 0 || (d == 0 && h == 0 && m == 0)) oss << s << "s";
    return trim(oss.str());
}

int64_t nowMs() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

uint64_t currentTick() { return gTick.load(); }
void     advanceTick() { gTick.fetch_add(1); }

Box makeBox(double ax, double ay, double az, double bx, double by, double bz) {
    return Box{
        std::min(ax, bx),
        std::min(ay, by),
        std::min(az, bz),
        std::max(ax, bx),
        std::max(ay, by),
        std::max(az, bz)
    };
}

std::optional<Box> parseBox(std::string_view text, bool allowFlat) {
    std::string cleaned(text);
    std::replace(cleaned.begin(), cleaned.end(), ',', ' ');
    auto parts = splitWords(cleaned);
    if (parts.size() < 6) return std::nullopt;
    try {
        double ax = std::stod(parts[0]);
        double ay = std::stod(parts[1]);
        double az = std::stod(parts[2]);
        double bx = std::stod(parts[3]);
        double by = std::stod(parts[4]);
        double bz = std::stod(parts[5]);
        if (allowFlat && ay == by) by += 1.0;
        return makeBox(ax, ay, az, bx, by, bz);
    } catch (...) {
        return std::nullopt;
    }
}

std::string boxText(Box const& b) {
    std::ostringstream oss;
    oss << std::llround(b.minX) << "," << std::llround(b.minY) << "," << std::llround(b.minZ)
        << " " << std::llround(b.maxX) << "," << std::llround(b.maxY) << "," << std::llround(b.maxZ);
    return oss.str();
}

double boxVolume(Box const& b) {
    return (b.maxX - b.minX + 1.0) * (b.maxY - b.minY + 1.0) * (b.maxZ - b.minZ + 1.0);
}

bool inBox(Box const& b, double x, double y, double z) {
    return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY && z >= b.minZ && z <= b.maxZ;
}

bool boxInside(Box const& outer, Box const& inner) {
    return inner.minX >= outer.minX && inner.maxX <= outer.maxX &&
           inner.minY >= outer.minY && inner.maxY <= outer.maxY &&
           inner.minZ >= outer.minZ && inner.maxZ <= outer.maxZ;
}

double boxDistance(Box const& b, double x, double y, double z) {
    double dx = std::max({b.minX - x, 0.0, x - b.maxX});
    double dy = std::max({b.minY - y, 0.0, y - b.maxY});
    double dz = std::max({b.minZ - z, 0.0, z - b.maxZ});
    return std::sqrt(dx * dx + dy * dy + dz * dz);
}

// ---- ActionBar priority queue ----
void setBar(std::string const& playerUuid, std::string const& key, std::string const& text, int prio, int ttlTicks) {
    gBars[playerUuid][key] = BarEntry{text, prio, ttlTicks};
}

void clearBar(std::string const& playerUuid, std::string const& key) {
    auto pit = gBars.find(playerUuid);
    if (pit == gBars.end()) return;
    pit->second.erase(key);
    if (pit->second.empty()) gBars.erase(pit);
}

void flushActionBars() {
    for (auto pit = gBars.begin(); pit != gBars.end();) {
        BarEntry const* best = nullptr;
        for (auto kit = pit->second.begin(); kit != pit->second.end();) {
            kit->second.ttlTicks -= 1;
            if (kit->second.ttlTicks <= 0) {
                kit = pit->second.erase(kit);
                continue;
            }
            if (!best || kit->second.prio > best->prio) best = &kit->second;
            ++kit;
        }
        if (best) {
            if (auto* p = findOnlinePlayer(pit->first)) {
                sendActionBar(*p, best->text);
            }
        }
        if (pit->second.empty()) pit = gBars.erase(pit);
        else ++pit;
    }
}

// ---- KeyValueDB ----
void initDatabase(std::filesystem::path const& dbPath) {
    std::filesystem::create_directories(dbPath);
    gDb = std::make_unique<ll::data::KeyValueDB>(dbPath, true, true, 0);
}

void closeDatabase() { gDb.reset(); }

std::optional<std::string> dbGet(std::string_view key) {
    if (!gDb) return std::nullopt;
    return gDb->get(key);
}

bool dbSet(std::string_view key, std::string_view value) {
    if (!gDb) return false;
    return gDb->set(key, value);
}

bool dbDel(std::string_view key) {
    if (!gDb) return false;
    return gDb->del(key);
}

bool dbHas(std::string_view key) {
    if (!gDb) return false;
    return gDb->has(key);
}

nlohmann::json dbGetJson(std::string_view key, nlohmann::json fallback) {
    auto raw = dbGet(key);
    if (!raw || raw->empty()) return fallback;
    auto parsed = nlohmann::json::parse(*raw, nullptr, false);
    return parsed.is_discarded() ? fallback : parsed;
}

bool dbSetJson(std::string_view key, nlohmann::json const& value) {
    return dbSet(key, value.dump());
}

std::vector<std::pair<std::string, std::string>> dbScanPrefix(std::string_view prefix) {
    std::vector<std::pair<std::string, std::string>> out;
    if (!gDb) return out;
    for (auto [k, v] : gDb->iter()) {
        if (k.rfind(prefix, 0) == 0) {
            out.emplace_back(std::string(k), std::string(v));
        }
    }
    return out;
}

std::vector<std::pair<std::string, nlohmann::json>> dbScanPrefixJson(std::string_view prefix) {
    std::vector<std::pair<std::string, nlohmann::json>> out;
    for (auto& [k, v] : dbScanPrefix(prefix)) {
        auto parsed = nlohmann::json::parse(v, nullptr, false);
        if (!parsed.is_discarded()) {
            out.emplace_back(std::move(k), std::move(parsed));
        }
    }
    return out;
}

// ---- Command / Player / World helpers ----
bool runConsoleCommand(std::string const& cmd) {
    auto level = ll::service::getLevel();
    auto mc    = ll::service::getMinecraft();
    if (!level || !mc) return false;
    std::string clean = cmd;
    if (!clean.empty() && clean[0] == '/') clean.erase(clean.begin());
    if (clean.empty()) return false;
    ServerCommandOrigin origin("Server", static_cast<ServerLevel&>(*level), CommandPermissionLevel::Owner, 0);
    CommandContext      ctx(clean, std::make_unique<ServerCommandOrigin>(origin), 4);
    mc->getCommands().executeCommand(ctx, true);
    return true;
}

bool runPlayerCommand(Player& player, std::string const& cmd, bool asServer) {
    if (asServer) return runConsoleCommand(cmd);
    std::string clean = cmd;
    if (!clean.empty() && clean[0] == '/') clean.erase(clean.begin());
    if (clean.empty()) return false;
    return runConsoleCommand("execute as \"" + player.getRealName() + "\" at @s run " + clean);
}

void sendChat(Player& player, std::string const& msg) {
    player.sendMessage(msg);
}

void sendActionBar(Player& player, std::string const& msg) {
    runConsoleCommand("titleraw \"" + player.getRealName() + "\" actionbar {\"rawtext\":[{\"text\":" + nlohmann::json(msg).dump() + "}]}");
}

void broadcast(std::string const& msg) {
    for (auto* p : getOnlinePlayers()) {
        p->sendMessage(msg);
    }
}

void playSound(std::string const& dimKey, double x, double y, double z, std::string const& sound, float volume, float pitch) {
    std::ostringstream oss;
    oss << "execute in " << dimMcId(dimKey) << " run playsound " << sound << " @a "
        << x << " " << y << " " << z << " " << volume << " " << pitch;
    runConsoleCommand(oss.str());
}

void spawnParticle(std::string const& dimKey, double x, double y, double z, std::string const& particle) {
    std::ostringstream oss;
    oss << "execute in " << dimMcId(dimKey) << " run particle " << particle << " " << x << " " << y << " " << z;
    runConsoleCommand(oss.str());
}

std::string playerUuidStr(Player const& player) {
    return player.getUuid().asString();
}

std::vector<Player*> getOnlinePlayers() {
    std::vector<Player*> out;
    auto                 level = ll::service::getLevel();
    if (!level) return out;
    level->forEachPlayer([&](Player& p) {
        out.push_back(&p);
        return true;
    });
    return out;
}

Player* findOnlinePlayer(std::string_view nameOrUuid) {
    auto needle = toLower(trim(nameOrUuid));
    if (needle.empty()) return nullptr;
    Player* found = nullptr;
    auto    level = ll::service::getLevel();
    if (!level) return nullptr;
    level->forEachPlayer([&](Player& p) {
        if (toLower(p.getRealName()) == needle || toLower(playerUuidStr(p)) == needle) {
            found = &p;
            return false;
        }
        return true;
    });
    return found;
}

bool isOp(Player const& player) {
    return player.getCommandPermissionLevel() >= CommandPermissionLevel::GameDirectors;
}

void teleportPlayer(Player& player, std::string const& dimKey, double x, double y, double z) {
    std::ostringstream oss;
    oss << "execute in " << dimMcId(dimKey) << " run tp \"" << player.getRealName() << "\" " << x << " " << y << " " << z;
    runConsoleCommand(oss.str());
}

void setAdminChecker(std::function<bool(Player const&)> fn) {
    gAdminChecker = std::move(fn);
}

bool isAdmin(Player const& player) {
    if (isOp(player)) return true;
    if (gAdminChecker) return gAdminChecker(player);
    return false;
}

void startCoreTicker() {
    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            advanceTick();
            flushActionBars();
            co_await ll::chrono::ticks{1};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void stopCoreTicker() {
    gRunning.store(false);
}

} // namespace panel::core
