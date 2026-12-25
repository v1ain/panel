#include "core/Core.h"
#include "core/RuntimeState.h"
#include "core/ScriptEvents.h"
#include "core/Algorithms.h"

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
#include "mc/server/commands/PlayerCommandOrigin.h"
#include "mc/network/packet/SetTitlePacket.h"
#include "mc/world/level/dimension/Dimension.h"
#include "mc/world/Minecraft.h"
#include "mc/world/level/Level.h"
#include "mc/world/level/dimension/VanillaDimensions.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cmath>
#include <exception>
#include <limits>
#include <sstream>

namespace panel::core {

namespace {

std::unique_ptr<ll::data::KeyValueDB> gDb;
std::atomic<uint64_t>                 gTick{0};
std::atomic<bool>                     gRunning{false};
std::atomic<uint64_t>                 gGeneration{0};
runtime::PriorityBars                gBars;
runtime::TickQueue                   gTasks;
std::function<bool(Player const&)>    gAdminChecker;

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
    return std::clamp(algo::num(s, fallback), lo, hi);
}

int toInt(std::string_view s, int fallback, int lo, int hi) {
    return static_cast<int>(std::llround(num(s, static_cast<double>(fallback), static_cast<double>(lo), static_cast<double>(hi))));
}

std::string trim(std::string_view s) {
    return algo::trim(s);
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
    return algo::fillText(text, vars);
}

bool idMatcher(std::string_view pattern, std::string_view id) {
    return algo::idMatcher(pattern, id);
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
    auto ticks = algo::parseDuration(str);
    if (!ticks || !std::isfinite(*ticks) || *ticks >= static_cast<double>(INT64_MAX)) return -1;
    return static_cast<int64_t>(*ticks);
}

std::string formatTicks(int64_t ticks) {
    return algo::formatTicks(static_cast<double>(ticks));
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

void runAfter(uint64_t ticks, std::function<void()> callback) {
    gTasks.after(currentTick(), ticks, [callback = std::move(callback)] {
        try { if (callback) callback(); }
        catch (std::exception const& error) {
            if (auto self = ll::mod::NativeMod::current()) self->getLogger().error("Core timer: {}", error.what());
        } catch (...) {
            if (auto self = ll::mod::NativeMod::current()) self->getLogger().error("Core timer failed with a non-standard exception.");
        }
    });
}

ll::coro::CoroTask<> sleep(int64_t ticks) {
    co_await ll::chrono::ticks{std::max<int64_t>(1, ticks)};
}

void forgetPlayer(std::string const& uuid) { gBars.forget(uuid); }

StackRefResult<Dimension> getDim(std::string_view key) {
    auto value = algo::dimKeyOf(std::string(key));
    if (value != "overworld" && value != "nether" && value != "the_end" && value != "end") return {};
    auto level = ll::service::getLevel();
    if (!level) return {};
    return level->getDimension(DimensionType{dimIdOf(value)}).lock();
}

std::vector<std::string> list(std::string_view text) { return algo::list(text); }
std::optional<double> parseDuration(std::string_view text) { return algo::parseDuration(text); }
std::string dimKeyOf(std::string_view id) { return algo::dimKeyOf(id); }
std::function<bool(std::string_view)> idMatcher(std::string_view patterns) { return algo::idMatcher(patterns); }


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
    auto parsed = algo::parseBox(text, allowFlat);
    if (!parsed.box) return std::nullopt;
    auto const& b = *parsed.box;
    return Box{b.x1, b.y1, b.z1, b.x2, b.y2, b.z2};
}

std::string boxText(Box const& b) {
    return algo::boxText({b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ});
}

double boxVolume(Box const& b) {
    return (b.maxX - b.minX + 1.0) * (b.maxY - b.minY + 1.0) * (b.maxZ - b.minZ + 1.0);
}

bool inBox(Box const& b, double x, double y, double z) {
    return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY && z >= b.minZ && z <= b.maxZ;
}

bool boxInside(Box const& inner, Box const& outer) {
    return inner.minX >= outer.minX && inner.maxX <= outer.maxX &&
           inner.minY >= outer.minY && inner.maxY <= outer.maxY &&
           inner.minZ >= outer.minZ && inner.maxZ <= outer.maxZ;
}

double boxDistance(Box const& b, double x, double y, double z) {
    return algo::boxDistance({b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ}, x, y, z);
}

// ---- ActionBar priority queue ----
void setBar(std::string const& playerUuid, std::string const& key, std::string const& text, int prio, int ttlTicks) {
    gBars.set(playerUuid, key, text, prio, ttlTicks, currentTick());
}

void clearBar(std::string const& playerUuid, std::string const& key) {
    gBars.clear(playerUuid, key);
}

void flushActionBars() {
    gBars.flush(currentTick(),
        [](auto const& uuid) { return findOnlinePlayer(uuid) != nullptr; },
        [](auto const& uuid, auto const& message) {
            if (auto* player = findOnlinePlayer(uuid)) sendActionBar(*player, message);
        });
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
    auto mc = ll::service::getMinecraft();
    if (!level || !mc) return false;
    auto clean = trim(cmd);
    while (!clean.empty() && clean.front() == '/') clean.erase(clean.begin());
    if (clean.empty()) return false;
    auto origin = std::make_unique<ServerCommandOrigin>(
        "PanelLL", static_cast<ServerLevel&>(*level), CommandPermissionLevel::Owner, DimensionType{0});
    CommandContext context(clean, std::move(origin), 4);
    return mc->getCommands().executeCommand(context, true).isSuccess();
}

bool runPlayerCommand(Player& player, std::string const& cmd, bool asServer) {
    auto clean = trim(cmd);
    while (!clean.empty() && clean.front() == '/') clean.erase(clean.begin());
    if (clean.empty()) return false;
    // PanelBP's asServer uses dimension.runCommand(execute as player at @s ...),
    // not a bare console command: @s, position and dimension must survive.
    if (asServer) {
        return runConsoleCommand("execute as @a[name=" + nlohmann::json(player.getRealName()).dump()
            + "] at @s run " + clean);
    }
    auto mc = ll::service::getMinecraft();
    if (!mc) return false;
    CommandContext context(clean, std::make_unique<PlayerCommandOrigin>(player), 4);
    return mc->getCommands().executeCommand(context, true).isSuccess();
}

void sendChat(Player& player, std::string const& msg) {
    player.sendMessage(msg);
}

void sendActionBar(Player& player, std::string const& msg) {
    SetTitlePacket(SetTitlePacket::TitleType::Actionbar, msg, std::nullopt).sendTo(player);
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
    auto generation = ++gGeneration;
    initScriptEvents();
    ll::coro::keepThis([generation]() -> ll::coro::CoroTask<> {
        while (gRunning.load() && generation == gGeneration.load()) {
            // runTimeout(0) still waits at least one game tick.
            co_await ll::chrono::ticks{1};
            if (!gRunning.load() || generation != gGeneration.load()) break;
            advanceTick();
            gTasks.run(currentTick());
            if (currentTick() % 2 == 0) flushActionBars();
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void stopCoreTicker() {
    gRunning.store(false);
    ++gGeneration;
    gTasks.clear();
    gBars.reset();
    shutdownScriptEvents();
}

} // namespace panel::core
