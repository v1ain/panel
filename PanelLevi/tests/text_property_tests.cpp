#include "text_property_native_fakes.h"
#include "core/DynamicProperties.h"
#include "core/Text.h"

#include <cstdint>
#include <cstdlib>
#include <ctime>
#include <iostream>
#include <limits>
#include <regex>

using namespace panel::core;
namespace test = text_property_test;

static int checks = 0;
#define CHECK(...) do { ++checks; if (!(__VA_ARGS__)) { \
    std::cerr << "FAIL line " << __LINE__ << ": " << #__VA_ARGS__ << "\n"; std::exit(1); \
} } while (false)

void propertyTests() {
    CHECK(!getDynamicProperty("missing"));
    CHECK(getSetting("missing", false) == false);
    CHECK(getSetting("missing", 42) == 42);
    CHECK(getSetting("missing", "fallback") == "fallback");
    CHECK(getSetting("missing", DynamicProperty{std::string("fallback")}) == DynamicProperty{std::string("fallback")});
    CHECK(setSetting("settings_allow_nether", false));
    CHECK(getDynamicProperty("settings_allow_nether") == DynamicProperty{false});
    CHECK(getSetting("settings_allow_nether", true) == false);
    CHECK(getSetting("settings_allow_nether", DynamicProperty{5.0}) == DynamicProperty{false});
    CHECK(test::db.at("settings_allow_nether") == "false");
    CHECK(test::db.at("__panel_dp_type__:settings_allow_nether") == "boolean");
    CHECK(!test::db.contains("settings_settings_allow_nether"));

    CHECK(setSetting("settings_count", 5));
    CHECK(getDynamicProperty("settings_count") == DynamicProperty{5.0});
    CHECK(getSetting("settings_count", 0) == 5);
    CHECK(getSetting("settings_count", 0.0) == 5.0);
    CHECK(getSetting("settings_count", true) == true);
    CHECK(getSetting("settings_count", std::string("fallback")) == "fallback");
    CHECK(setSetting("settings_count", -5.9));
    CHECK(getSetting("settings_count", 0) == -5);
    CHECK(getSetting("settings_count", 7u) == 7u);
    CHECK(setSetting("settings_count", std::ldexp(1.0, 63)));
    CHECK(getSetting("settings_count", std::int64_t{7}) == 7);
    CHECK(setSetting("settings_count", -std::ldexp(1.0, 63)));
    CHECK(getSetting("settings_count", std::int64_t{7}) == std::numeric_limits<std::int64_t>::min());
    CHECK(setSetting("settings_count", std::ldexp(1.0, 64)));
    CHECK(getSetting("settings_count", std::uint64_t{7}) == 7);
    CHECK(setSetting("settings_count", 1.2345678901234567));
    CHECK(getSetting("settings_count", 0.0) == 1.2345678901234567);

    std::string const config = R"({"enabled":false, "list":[1,2],"nested":{"x":9}})";
    CHECK(setSetting("settings_killitems_list", config));
    CHECK(test::db.at("settings_killitems_list") == config);
    CHECK(getDynamicProperty("settings_killitems_list") == DynamicProperty{config});
    CHECK(setSetting("string_bool", "true"));
    CHECK(getDynamicProperty("string_bool") == DynamicProperty{std::string("true")});
    CHECK(getSetting("string_bool", false) == false);
    CHECK(setSetting("string_number", "12"));
    CHECK(getDynamicProperty("string_number") == DynamicProperty{std::string("12")});
    CHECK(setSetting("string_empty", ""));
    CHECK(getDynamicProperty("string_empty") == DynamicProperty{std::string()});

    DynamicVector const vector{-1.5, 64, 8.75};
    CHECK(setSetting("spawn", vector));
    CHECK(getDynamicProperty("spawn") == DynamicProperty{vector});
    CHECK(getSetting("spawn", DynamicVector{}) == vector);
    CHECK(test::db.at("spawn") == R"({"x":-1.5,"y":64.0,"z":8.75})");
    CHECK(test::db.at("__panel_dp_type__:spawn") == "vector");

    for (std::string const raw : {"true", "19", "[1,2]", R"({"x":1,"y":2,"z":3})"}) {
        test::db["legacy"] = raw;
        CHECK(getDynamicProperty("legacy") == DynamicProperty{raw});
    }
    CHECK(getSetting("legacy", false) == false);
    CHECK(!setDynamicProperty("__panel_dp_type__:fake", DynamicProperty{true}));
    CHECK(!getDynamicProperty("__panel_dp_type__:spawn"));
    auto const ids = getDynamicPropertyIds();
    CHECK(std::find(ids.begin(), ids.end(), "spawn") != ids.end());
    for (auto const& id : ids) CHECK(!id.starts_with("__panel_dp_type__:"));

    CHECK(!setSetting("invalid", std::numeric_limits<double>::infinity()));
    CHECK(!setSetting("invalid", std::numeric_limits<double>::quiet_NaN()));
    CHECK(!setSetting("invalid", DynamicVector{0, 0, std::numeric_limits<double>::infinity()}));
    CHECK(!test::db.contains("invalid"));
    test::db["corrupt"] = "garbage";
    test::db["__panel_dp_type__:corrupt"] = "number";
    CHECK(!getDynamicProperty("corrupt"));
    test::db["corrupt"] = R"({"x":"1","y":2,"z":3})";
    test::db["__panel_dp_type__:corrupt"] = "vector";
    CHECK(!getDynamicProperty("corrupt"));
    test::db["corrupt"] = R"({"x":1,"y":2})";
    CHECK(!getDynamicProperty("corrupt"));
    test::db["__panel_dp_type__:corrupt"] = "boolean";
    test::db["corrupt"] = "1";
    CHECK(!getDynamicProperty("corrupt"));
    test::db["__panel_dp_type__:corrupt"] = "unknown";
    CHECK(!getDynamicProperty("corrupt"));
    test::db["__panel_dp_type__:orphan"] = "number";
    CHECK(!getDynamicProperty("orphan"));
    CHECK(setDynamicProperty("orphan", std::nullopt));
    CHECK(!test::db.contains("__panel_dp_type__:orphan"));
    CHECK(setDynamicProperty("spawn", std::nullopt));
    CHECK(!test::db.contains("spawn"));
    CHECK(!test::db.contains("__panel_dp_type__:spawn"));
    CHECK(setDynamicProperty("absent", std::nullopt));

    CHECK(setSetting("rollback", "original"));
    test::failWriteKey = "__panel_dp_type__:rollback";
    CHECK(!setSetting("rollback", 9));
    CHECK(getDynamicProperty("rollback") == DynamicProperty{std::string("original")});
    test::failWriteKey = "__panel_dp_type__:new";
    CHECK(!setSetting("new", false));
    CHECK(!test::db.contains("new"));
    test::failWriteKey = "rollback";
    CHECK(!setSetting("rollback", "new"));
    CHECK(getDynamicProperty("rollback") == DynamicProperty{std::string("original")});
    test::failWriteKey.clear();
}

void textTests() {
    Level level;
    test::level = &level;
    Player player, other;
    player.name = "Alex$&{x}\\n";
    other.name = "Steve";
    test::online = {&player, &other};
    CHECK(placeholderValue("online", nullptr) == "2");
    CHECK(placeholderValue("players", nullptr) == player.name + ", Steve");
    CHECK(placeholderValue("PLAYER", nullptr) == "Server");
    CHECK(placeholderValue("player.used", nullptr) == "Server");
    CHECK(placeholderValue("coordinates", nullptr) == "0, 0, 0");
    CHECK(!placeholderValue("balance", nullptr));
    CHECK(!placeholderValue("health", nullptr));
    CHECK(placeholderValue("score:money", nullptr) == "0");
    CHECK(formatPlaceholders("{player}|[coordinates]|{health}|{balance}|{score:any}") ==
          "Server|0, 0, 0|{health}|{balance}|0");

    CHECK(placeholderValue("player", &player) == player.name);
    CHECK(placeholderValue("player.used", &player) == player.name);
    CHECK(placeholderValue("X", &player) == "-2");
    CHECK(placeholderValue("y", &player) == "64");
    CHECK(placeholderValue("z", &player) == "-1");
    CHECK(placeholderValue("coords", &player) == "-2, 64, -1");
    CHECK(placeholderValue("coordinates", &player) == "-2, 64, -1");
    CHECK(placeholderValue("dim", &player) == "The End");
    player.dimension = 1;
    CHECK(placeholderValue("dim", &player) == "Nether");
    player.dimension = 0;
    CHECK(placeholderValue("dim", &player) == "Overworld");
    CHECK(placeholderValue("health", &player) == "20");
    CHECK(placeholderValue("max_health", &player) == "41");
    CHECK(placeholderValue("level", &player) == "13");
    CHECK(placeholderValue("gamemode", &player) == "Adventure");
    player.mode = GameType::Creative;
    CHECK(placeholderValue("gamemode", &player) == "Creative");
    player.mode = GameType::Survival;
    CHECK(placeholderValue("gamemode", &player) == "Survival");
    player.mode = GameType::Spectator;
    CHECK(placeholderValue("gamemode", &player) == "Spectator");
    player.mode = GameType::Default;
    CHECK(placeholderValue("gamemode", &player) == "?");
    CHECK(placeholderValue("held", &player) == "Hand");
    player.held = {false, "", "minecraft:diamond_sword"};
    CHECK(placeholderValue("held", &player) == "Diamond Sword");
    player.held.name = "Custom$&[x]";
    CHECK(placeholderValue("held", &player) == "Custom$&[x]");
    CHECK(formatPlaceholders("[HELD]", &player) == "Custom$&[x]");
    player.failAttribute = player.failLevel = player.failMode = player.failItem = true;
    CHECK(placeholderValue("health", &player) == "?");
    CHECK(placeholderValue("max_health", &player) == "?");
    CHECK(placeholderValue("level", &player) == "0");
    CHECK(placeholderValue("gamemode", &player) == "?");
    CHECK(placeholderValue("held", &player) == "Hand");
    player.failAttribute = player.failLevel = player.failMode = player.failItem = false;

    CHECK(placeholderValue("balance", &player) == "0");
    level.scoreboard.objectives["money"].scores[player.name] = {true, 123};
    level.scoreboard.objectives["Money"].scores[player.name] = {true, -51};
    CHECK(placeholderValue("balance", &player) == "123");
    CHECK(placeholderValue("ScOrE:Money", &player) == "-51");
    CHECK(formatPlaceholders("{score:money} [SCORE:Money]", &player) == "123 -51");
    level.scoreboard.objectives["money"].scores[player.name] = {false, 123};
    CHECK(placeholderValue("balance", &player) == "0");
    level.scoreboard.fail = true;
    CHECK(placeholderValue("score:money", &player) == "0");
    level.scoreboard.fail = false;

    level.time = 0;
    CHECK(placeholderValue("time", nullptr) == "06:00");
    CHECK(placeholderValue("day", nullptr) == "0");
    level.time = 18000;
    CHECK(placeholderValue("time", nullptr) == "00:00");
    level.time = 47999;
    CHECK(placeholderValue("time", nullptr) == "05:59");
    CHECK(placeholderValue("day", nullptr) == "1");
    level.time = 48000;
    CHECK(placeholderValue("day", nullptr) == "2");
    CHECK(std::regex_match(*placeholderValue("real_time", nullptr), std::regex("[0-9]{2}:[0-9]{2}")));
    CHECK(std::regex_match(*placeholderValue("real_date", nullptr), std::regex("[0-9]{2}\\.[0-9]{2}\\.[0-9]{4}")));
    // Check the real process-local clock, not just a string with the right shape.
    // Accept either side of a minute/day boundary so the test cannot flake there.
    auto const before = std::time(nullptr);
    auto const actualTime = placeholderValue("real_time", nullptr);
    auto const actualDate = placeholderValue("real_date", nullptr);
    auto const after = std::time(nullptr);
    auto localFormat = [](std::time_t value, char const* format) {
        auto const local = *std::localtime(&value);
        char buffer[64]{};
        std::strftime(buffer, sizeof(buffer), format, &local);
        return std::string(buffer);
    };
    CHECK(actualTime == localFormat(before, "%H:%M") || actualTime == localFormat(after, "%H:%M"));
    CHECK(actualDate == localFormat(before, "%d.%m.%Y") || actualDate == localFormat(after, "%d.%m.%Y"));
    CHECK(!placeholderValue("unknown", &player));
    CHECK(formatPlaceholders("", &player).empty());
    CHECK(formatPlaceholders("{unknown}|[unknown]|{player name}|[score:]|{}|[]") ==
          "{unknown}|[unknown]|{player name}|[score:]|{}|[]");
    CHECK(formatPlaceholders("{score:}|[score:]", &player) == "0|[score:]");
    CHECK(formatPlaceholders("{{player}} [[player]]", &player) == "{" + player.name + "} [" + player.name + "]");
    CHECK(formatPlaceholders("a\\nb\nc", &player) == "a\nb\nc");
    CHECK(formatPlaceholders("{player} [PLAYER.USED]", &player) == player.name + " " + player.name);
    CHECK(formatPlaceholders("{player}|[x]", &player) == player.name + "|-2");
    CHECK(formatPlaceholders("[e.name] [e.name:ID]") == "[e.name] [e.name:ID]");

    int eventCalls = 0;
    setEventTextFormatter([&](std::string text) {
        ++eventCalls;
        CHECK(text == "[e.name]|[e.name:ID]|{player}");
        return std::string("Newest\\nSpecific|[player]|{player}");
    });
    CHECK(formatPlaceholders("[e.name]|[e.name:ID]|{player}", &player) ==
          "Newest\nSpecific|" + player.name + "|" + player.name);
    CHECK(eventCalls == 1);
    CHECK(formatPlaceholders("").empty());
    CHECK(eventCalls == 1);
    setEventTextFormatter([](std::string) -> std::string { throw std::runtime_error("event"); });
    CHECK(formatPlaceholders("[e.name]|{player}") == "[e.name]|Server");
    setEventTextFormatter({});
    CHECK(formatPlaceholders("[e.name]|{player}") == "[e.name]|Server");
    test::level = nullptr;
    CHECK(placeholderValue("score:money", &player) == "0");
    CHECK(placeholderValue("time", nullptr) == "06:00");
    test::online.clear();
    CHECK(placeholderValue("online", nullptr) == "0");
    CHECK(placeholderValue("players", nullptr) == "");
}

int main() {
    propertyTests();
    textTests();
    std::cout << checks << " text/property adapter checks passed\n";
}
