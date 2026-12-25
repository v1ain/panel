#pragma once

// Minimal deterministic server seam for adapter regression tests, not proof of
// native linking. Production includes are compiled against LL in Windows CI.
#include <algorithm>
#include <cctype>
#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

struct Vec3 { float x = 0, y = 0, z = 0; };
enum class GameType { Survival, Creative, Adventure, Spectator, Default };
struct Attribute {};
struct AttributeInstance {
    float current = 19.1f;
    float maximum = 40.1f;
    float getCurrentValue() const { return current; }
    float getMaxValue() const { return maximum; }
};
struct SharedAttributes {
    static Attribute const& HEALTH() { static Attribute attribute; return attribute; }
};
struct ItemStack {
    bool empty = true;
    std::string name;
    std::string id;
    bool isNull() const { return empty; }
    std::string getCustomName() const { return name; }
    std::string getTypeName() const { return id; }
};
class Player {
public:
    std::string name = "Test";
    Vec3 position{-1.2f, 64.9f, -0.1f};
    int dimension = 2;
    int level = 13;
    GameType mode = GameType::Adventure;
    AttributeInstance health;
    ItemStack held;
    bool failAttribute = false, failLevel = false, failMode = false, failItem = false;
    std::string getRealName() const { return name; }
    Vec3 const& getPosition() const { return position; }
    int getDimensionId() const { return dimension; }
    AttributeInstance const& getAttribute(Attribute const&) const {
        if (failAttribute) throw std::runtime_error("attribute");
        return health;
    }
    int getPlayerLevel() const {
        if (failLevel) throw std::runtime_error("level");
        return level;
    }
    GameType getPlayerGameType() const {
        if (failMode) throw std::runtime_error("mode");
        return mode;
    }
    ItemStack const& getSelectedItem() const {
        if (failItem) throw std::runtime_error("item");
        return held;
    }
};
struct ScoreboardId { std::string name; };
struct ScoreInfo {
    // LL Alias.h scalar TypedStorage<T> specializes to T, not a wrapper.
    bool mValid = false;
    int mValue = 0;
};
struct Objective {
    std::map<std::string, ScoreInfo> scores;
    ScoreInfo getPlayerScore(ScoreboardId const& id) const {
        auto found = scores.find(id.name);
        return found == scores.end() ? ScoreInfo{} : found->second;
    }
};
struct Scoreboard {
    std::map<std::string, Objective> objectives;
    mutable ScoreboardId last;
    bool fail = false;
    Objective* getObjective(std::string const& key) {
        if (fail) throw std::runtime_error("scoreboard");
        auto found = objectives.find(key);
        return found == objectives.end() ? nullptr : &found->second;
    }
    ScoreboardId const& getScoreboardId(Player const& player) const {
        last.name = player.name;
        return last;
    }
};
struct Level {
    int time = 0;
    Scoreboard scoreboard;
    int getTime() const { return time; }
    Scoreboard& getScoreboard() { return scoreboard; }
};
namespace text_property_test {
inline Level* level = nullptr;
inline std::vector<Player*> online;
inline std::map<std::string, std::string> db;
inline std::string failWriteKey;
inline std::vector<std::string> deleted;
} // namespace text_property_test
namespace ll::service {
inline Level* getLevel() { return text_property_test::level; }
} // namespace ll::service
namespace panel::core {
inline std::vector<Player*> getOnlinePlayers() { return text_property_test::online; }
inline std::string dimKeyOf(int id) { return id == 1 ? "nether" : id == 2 ? "the_end" : "overworld"; }
inline std::string dimMcId(std::string_view key) { return "minecraft:" + std::string(key); }
inline std::string prettyId(std::string_view id) {
    std::string result(id);
    if (result.starts_with("minecraft:")) result.erase(0, 10);
    bool capital = true;
    for (auto& c : result) {
        if (c == '_') { c = ' '; capital = true; }
        else if (capital) { c = static_cast<char>(std::toupper(static_cast<unsigned char>(c))); capital = false; }
    }
    return result;
}
inline std::optional<std::string> dbGet(std::string_view key) {
    auto found = text_property_test::db.find(std::string(key));
    return found == text_property_test::db.end() ? std::nullopt : std::optional<std::string>{found->second};
}
inline bool dbSet(std::string_view key, std::string_view value) {
    if (key == text_property_test::failWriteKey) return false;
    text_property_test::db[std::string(key)] = value;
    return true;
}
inline bool dbDel(std::string_view key) {
    text_property_test::deleted.emplace_back(key);
    text_property_test::db.erase(std::string(key));
    return true;
}
inline std::vector<std::pair<std::string, std::string>> dbScanPrefix(std::string_view prefix) {
    std::vector<std::pair<std::string, std::string>> result;
    for (auto const& row : text_property_test::db) {
        if (row.first.starts_with(prefix)) result.push_back(row);
    }
    return result;
}
} // namespace panel::core
