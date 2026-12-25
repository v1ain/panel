#pragma once

#include "ll/api/data/KeyValueDB.h"
#include "ll/api/coro/CoroTask.h"
#include "mc/deps/game_refs/StackRefResult.h"
#include "mc/world/actor/player/Player.h"

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

class Dimension;

namespace panel::core {

// ---- Dimension constants ----
inline constexpr const char* DIM_KEYS[]   = {"overworld", "nether", "the_end"};
inline constexpr const char* DIM_LABELS[] = {"Overworld", "Nether", "The End"};

std::string dimKeyOf(int dimId);
std::string dimKeyOf(std::string_view id);
// Hold this lock while using a dimension. Unknown keys return an empty result.
StackRefResult<Dimension> getDim(std::string_view key);
int         dimIdOf(std::string_view key);
std::string dimLabelOf(std::string_view key);
std::string dimMcId(std::string_view key);

// ---- Numeric / string helpers ----
double                   num(std::string_view s, double fallback, double lo = -1e18, double hi = 1e18);
int                      toInt(std::string_view s, int fallback, int lo = -2147483647, int hi = 2147483647);
std::string              trim(std::string_view s);
std::string              toLower(std::string_view s);
std::vector<std::string> splitList(std::string_view s, char delim = ',');
std::vector<std::string> list(std::string_view s);
std::vector<std::string> splitWords(std::string_view s);
std::string              join(std::vector<std::string> const& items, std::string_view sep);
std::string              prettyId(std::string_view id);
std::string              fillText(std::string text, std::unordered_map<std::string, std::string> const& vars);
bool                     idMatcher(std::string_view pattern, std::string_view id);
std::function<bool(std::string_view)> idMatcher(std::string_view patterns);
// Exact core.js parser: nullopt means invalid; zero is a valid duration.
std::optional<double>    parseDuration(std::string_view str);
int64_t                  parseDurationTicks(std::string_view str);
int64_t                  parseDurationMs(std::string_view str);
std::string              formatTicks(int64_t ticks);
std::string              formatDurationMs(int64_t ms);
int64_t                  nowMs();
uint64_t                 currentTick();
void                     advanceTick();
// Server-thread only. Callbacks are discarded on core shutdown.
void                     runAfter(uint64_t ticks, std::function<void()> callback);
ll::coro::CoroTask<>      sleep(int64_t ticks);
void                     forgetPlayer(std::string const& uuid);

// ---- Geometry (AABB Box) ----
struct Box {
    double minX = 0, minY = 0, minZ = 0;
    double maxX = 0, maxY = 0, maxZ = 0;
};

Box                makeBox(double ax, double ay, double az, double bx, double by, double bz);
std::optional<Box> parseBox(std::string_view text, bool allowFlat = false);
std::string        boxText(Box const& b);
double             boxVolume(Box const& b);
bool               inBox(Box const& b, double x, double y, double z);
// JS order: inner first, outer second (there were no legacy native callers).
bool               boxInside(Box const& inner, Box const& outer);
double             boxDistance(Box const& b, double x, double y, double z);

// ---- ActionBar priority queue ----
inline constexpr int DEFAULT_BAR_TTL = 40;

void setBar(std::string const& playerUuid, std::string const& key, std::string const& text, int prio = 1, int ttlTicks = DEFAULT_BAR_TTL);
void clearBar(std::string const& playerUuid, std::string const& key);
void flushActionBars();

// ---- Persistent KeyValueDB store (replaces world dynamic properties) ----
void                                    initDatabase(std::filesystem::path const& dbPath);
void                                    closeDatabase();
std::optional<std::string>              dbGet(std::string_view key);
bool                                    dbSet(std::string_view key, std::string_view value);
bool                                    dbDel(std::string_view key);
bool                                    dbHas(std::string_view key);
nlohmann::json                          dbGetJson(std::string_view key, nlohmann::json fallback = nlohmann::json::object());
bool                                    dbSetJson(std::string_view key, nlohmann::json const& value);
std::vector<std::pair<std::string, std::string>> dbScanPrefix(std::string_view prefix);
std::vector<std::pair<std::string, nlohmann::json>> dbScanPrefixJson(std::string_view prefix);

// ---- Server command / messaging / player helpers ----
bool                  runConsoleCommand(std::string const& cmd);
bool                  runPlayerCommand(Player& player, std::string const& cmd, bool asServer = false);
void                  sendChat(Player& player, std::string const& msg);
void                  sendActionBar(Player& player, std::string const& msg);
void                  broadcast(std::string const& msg);
void                  playSound(std::string const& dimKey, double x, double y, double z, std::string const& sound, float volume = 1.0f, float pitch = 1.0f);
void                  spawnParticle(std::string const& dimKey, double x, double y, double z, std::string const& particle);
Player*               findOnlinePlayer(std::string_view nameOrUuid);
std::vector<Player*>  getOnlinePlayers();
bool                  isOp(Player const& player);
std::string           playerUuidStr(Player const& player);
void                  teleportPlayer(Player& player, std::string const& dimKey, double x, double y, double z);

// ---- Permissions & Hooks ----
void setAdminChecker(std::function<bool(Player const&)> fn);
bool isAdmin(Player const& player);

// ---- Core lifecycle ----
void startCoreTicker();
void stopCoreTicker();

} // namespace panel::core
