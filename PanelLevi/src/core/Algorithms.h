#pragma once

#include <array>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

// Portable equivalents of PanelBP/scripts/core.js and events.js::parseLoot.
// Text inputs are strings (the caller owns JavaScript-like object coercion).
// Identifier/keyword case-folding is ASCII (Minecraft's identifier grammar);
// UTF-8 display text is preserved and trim recognizes ECMAScript whitespace.
// Numeric results deliberately use doubles where JS uses Number: no narrowing
// or coordinate bounds are imposed here. Check finite/range before BDS casts.
namespace panel::core::algo {

inline constexpr std::array<std::string_view, 3> DIM_KEYS{"overworld", "nether", "the_end"};
inline constexpr std::array<std::string_view, 3> DIM_LABELS{"Overworld", "Nether", "The End"};

std::string trim(std::string_view text);
double num(std::string_view text, double fallback);
std::vector<std::string> list(std::string_view text);
std::string dimKeyOf(std::string_view id);

struct Box {
    double x1 = 0, y1 = 0, z1 = 0, x2 = 0, y2 = 0, z2 = 0;
};
struct ParseBoxResult {
    std::optional<Box> box;
    std::string err;
    bool flat = false;
};
Box makeBox(double a, double b, double c, double d, double e, double f);
ParseBoxResult parseBox(std::string_view text, bool allowFlat = false);
std::string boxText(Box const& box);
double boxVolume(Box const& box);
bool inBox(Box const& box, double x, double y, double z);
// Unlike the legacy Core.h overload, the JavaScript order is INNER, OUTER.
bool boxInside(Box const& inner, Box const& outer);
double boxDistance(Box const& box, double x, double y, double z);

std::string fillText(std::string_view text, std::unordered_map<std::string, std::string> const& vars);
std::function<bool(std::string_view)> idMatcher(std::string_view patterns);
bool idMatcher(std::string_view patterns, std::string_view id);
std::optional<double> parseDuration(std::string_view text);
std::string formatTicks(double ticks);

struct Enchantment {
    std::string id;
    int level = 1;
};
using EnchantEntry = Enchantment;
struct EnchantsResult {
    std::vector<Enchantment> list;
    bool none = false;
    std::vector<std::string> errors;
};
EnchantsResult parseEnchants(std::string_view text);

struct Position {
    double x = 0, y = 0, z = 0;
};
struct PfdcutPair {
    int a = 0, b = 0, chance = 0;
};
std::array<PfdcutPair, 26> buildPairs();
extern const std::array<PfdcutPair, 26> PFDCUT_PAIRS;
struct PfdcutResult {
    bool empty = false;
    std::string err;
    std::string dim;
    std::vector<Position> locs;
};
PfdcutResult parsePfdcut(std::string_view raw, std::string_view defaultDim = "overworld");

struct LootEntry {
    std::string id;
    int min = 1, max = 1;
    double chance = 100, splitChance = 0;
    int splitParts = 2, life = 0;
};
struct LootResult {
    std::vector<LootEntry> entries;
    std::vector<std::string> errors;
};
LootResult parseLoot(std::string_view text);

} // namespace panel::core::algo
