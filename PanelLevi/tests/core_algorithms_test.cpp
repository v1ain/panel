#include "../src/core/Algorithms.h"

#include <cassert>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <string>

namespace a = panel::core::algo;
namespace {
std::string quote(std::string const& s) {
    std::string out = "\"";
    char const* hex = "0123456789abcdef";
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') { out += '\\'; out += static_cast<char>(c); }
        else if (c < 32) { out += "\\u00"; out += hex[c >> 4]; out += hex[c & 15]; }
        else out += static_cast<char>(c);
    }
    return out + '"';
}
void number(double n) {
    if (std::isfinite(n)) { std::cout.precision(17); std::cout << n; }
    else std::cout << "null";
}
void boolean(bool b) { std::cout << (b ? "true" : "false"); }
void strings(std::vector<std::string> const& ss) {
    std::cout << '[';
    for (std::size_t i = 0; i < ss.size(); ++i) { if (i) std::cout << ','; std::cout << quote(ss[i]); }
    std::cout << ']';
}
void box(a::Box const& b) {
    std::cout << "{\"x1\":"; number(b.x1);
    std::cout << ",\"y1\":"; number(b.y1);
    std::cout << ",\"z1\":"; number(b.z1);
    std::cout << ",\"x2\":"; number(b.x2);
    std::cout << ",\"y2\":"; number(b.y2);
    std::cout << ",\"z2\":"; number(b.z2);
    std::cout << '}';
}
void selfTest() {
    auto b = a::makeBox(2, 3, 4, -1, -2, -3);
    assert(b.x1 == -1 && b.y1 == -2 && b.z1 == -3);
    assert(a::boxVolume(b) == 192);
    assert(a::inBox(b, 2, 3, 4));
    assert(!a::inBox(b, 2.1, 3, 4));
    assert(a::boxDistance(b, 3, 4, 5) == 0);
    assert(a::boxDistance(b, 4, 4, 5) == 1);
    assert(a::boxInside(b, b));
    assert(!a::boxInside(a::makeBox(-2, -2, -3, 2, 3, 4), b));
    assert(a::parseBox("-0.1 0 0, 0 0 0").box->x1 == -1);
    assert(a::parseBox("").err == "empty");
    assert(a::parseBox("1 2 3 4", true).flat);
    assert(a::parseDuration("0").value() == 0);
    assert(a::parseDuration("0.025").value() == 1);
    assert(!a::parseDuration("-1"));
    assert(a::formatTicks(1) == "0:01");
    assert(a::formatTicks(-1) == "0:00");
    assert(a::parseEnchants("sharpness 999999999999999999999999").list[0].level == 255);
    assert(a::parseEnchants("fire aspect").list[0].id == "fire_aspect");
    assert(a::parseEnchants("minecraft:sharpness:5").list[0].level == 5);
    assert(a::parseEnchants("sharpness 0").errors.size() == 1);
    assert(a::parseEnchants("sharpness -1").errors.size() == 1);
    assert(a::parseEnchants("REMOVE").none);
    assert(a::idMatcher("*a+b", "minecraft:xa+b"));
    assert(!a::idMatcher("*a+b", "xaaab"));
    assert(a::fillText("{NAme}/{unknown}\\n", {{"name", "$&"}}) == "$&/{unknown}\n");
    assert(a::buildPairs().size() == 26 && a::PFDCUT_PAIRS[22].chance == 5);
    assert(a::PFDCUT_PAIRS.back().a == 52 && a::PFDCUT_PAIRS.back().chance == 2);
    assert(a::parsePfdcut("-0.1 5 6 end").locs[0].x == -1);
    assert(a::parseLoot("432,64-1,101,-2,2.9,3.9").entries[0].min == 1);
    assert(a::parseLoot("432,64-1,101,-2,2.9,3.9").entries[0].life == 3);
    assert(!std::signbit(a::parseLoot("stone,1,-0").entries[0].chance));
    double nan = std::numeric_limits<double>::quiet_NaN();
    assert(std::isnan(a::makeBox(0, 0, 0, nan, 0, 0).x1));
    assert(std::isnan(a::boxDistance(b, nan, 0, 0)));
    assert(a::formatTicks(nan) == "NaN:NaN");
    assert(a::formatTicks(std::numeric_limits<double>::infinity()) == "Infinity:NaN:NaN");
    assert(std::isinf(a::parseDuration(std::string(400, '9')).value()));
    assert(a::num("1e-9999", 7) == 0);
    assert(a::num("1e9999", 7) == 7);
    assert(a::parseBox(std::string(400, '9') + " 0 0 0 0 0").box.has_value());
    assert(a::parsePfdcut(std::string(400, '9') + " 0 0").locs.size() == 1);
    auto zeros = a::makeBox(0.0, -0.0, 0.0, -0.0, 0.0, -0.0);
    assert(std::signbit(zeros.x1) && !std::signbit(zeros.x2));
    assert(std::signbit(zeros.y1) && !std::signbit(zeros.y2));
    // User-controlled text must not exhaust a recursive regular-expression
    // matcher's stack or narrow unbounded Numbers into native integers.
    std::string huge(50000, '9');
    assert(a::num(huge, 37) == 37);
    assert(std::isinf(a::parseDuration(huge).value()));
    assert(a::parseEnchants("sharpness " + huge).list[0].level == 255);
    assert(a::parseLoot("stone," + huge).entries[0].max == 64);
    assert(a::parseBox(huge + " 0 0 0 0 0").box.has_value());
    assert(a::fillText("{" + huge + "}", {}).size() == huge.size() + 2);
    assert(a::num(std::string(200000, '9') + "e-3000000", 37) == 0);
}
}

int main(int argc, char** argv) {
    if (argc == 1) { selfTest(); std::cout << "portable assertions passed\n"; return 0; }
    std::string op(argv[1]);
    auto s = [&](int i) { return std::string(argv[i]); };
    auto n = [&](int i) { return std::strtod(argv[i], nullptr); };
    if (op == "num") number(a::num(s(2), n(3)));
    else if (op == "trim") std::cout << quote(a::trim(s(2)));
    else if (op == "list") strings(a::list(s(2)));
    else if (op == "dim") std::cout << quote(a::dimKeyOf(s(2)));
    else if (op == "box") {
        auto p = a::parseBox(s(2), s(3) == "true");
        if (!p.err.empty()) std::cout << "{\"err\":" << quote(p.err) << '}';
        else { std::cout << "{\"box\":"; box(*p.box); if (p.flat) std::cout << ",\"flat\":true"; std::cout << '}'; }
    } else if (op == "geometry") {
        auto b = a::makeBox(n(2), n(3), n(4), n(5), n(6), n(7));
        auto other = a::makeBox(n(8), n(9), n(10), n(11), n(12), n(13));
        std::cout << "{\"box\":"; box(b);
        std::cout << ",\"text\":" << quote(a::boxText(b)) << ",\"volume\":"; number(a::boxVolume(b));
        std::cout << ",\"in\":"; boolean(a::inBox(b, n(14), n(15), n(16)));
        std::cout << ",\"inside\":"; boolean(a::boxInside(b, other));
        std::cout << ",\"distance\":"; number(a::boxDistance(b, n(14), n(15), n(16)));
        std::cout << '}';
    } else if (op == "fill") {
        std::unordered_map<std::string, std::string> vars;
        for (int i = 3; i + 1 < argc; i += 2) vars[s(i)] = s(i + 1);
        std::cout << quote(a::fillText(s(2), vars));
    } else if (op == "match") boolean(a::idMatcher(s(2), s(3)));
    else if (op == "duration") { auto d = a::parseDuration(s(2)); if (d) number(*d); else std::cout << "null"; }
    else if (op == "format") std::cout << quote(a::formatTicks(n(2)));
    else if (op == "enchants") {
        auto p = a::parseEnchants(s(2));
        std::cout << "{\"list\":[";
        for (std::size_t i = 0; i < p.list.size(); ++i) {
            if (i) std::cout << ',';
            std::cout << "{\"id\":" << quote(p.list[i].id) << ",\"level\":" << p.list[i].level << '}';
        }
        std::cout << "],\"none\":"; boolean(p.none);
        std::cout << ",\"errors\":"; strings(p.errors); std::cout << '}';
    } else if (op == "pairs") {
        std::cout << '[';
        for (std::size_t i = 0; i < a::PFDCUT_PAIRS.size(); ++i) {
            auto p = a::PFDCUT_PAIRS[i];
            if (i) std::cout << ',';
            std::cout << "{\"a\":" << p.a << ",\"b\":" << p.b << ",\"chance\":" << p.chance << '}';
        }
        std::cout << ']';
    } else if (op == "pfdcut") {
        auto p = a::parsePfdcut(s(2), s(3));
        if (p.empty) std::cout << "{\"empty\":true}";
        else if (!p.err.empty()) std::cout << "{\"err\":" << quote(p.err) << '}';
        else {
            std::cout << "{\"dim\":" << quote(p.dim) << ",\"locs\":[";
            for (std::size_t i = 0; i < p.locs.size(); ++i) {
                auto l = p.locs[i];
                if (i) std::cout << ',';
                std::cout << "{\"x\":"; number(l.x); std::cout << ",\"y\":"; number(l.y); std::cout << ",\"z\":"; number(l.z); std::cout << '}';
            }
            std::cout << "]}";
        }
    } else if (op == "loot") {
        auto p = a::parseLoot(s(2));
        std::cout << "{\"entries\":[";
        for (std::size_t i = 0; i < p.entries.size(); ++i) {
            auto e = p.entries[i];
            if (i) std::cout << ',';
            std::cout << "{\"id\":" << quote(e.id) << ",\"min\":" << e.min << ",\"max\":" << e.max << ",\"chance\":"; number(e.chance);
            std::cout << ",\"splitChance\":"; number(e.splitChance);
            std::cout << ",\"splitParts\":" << e.splitParts << ",\"life\":" << e.life << '}';
        }
        std::cout << "],\"errors\":"; strings(p.errors); std::cout << '}';
    } else if (op == "constants") {
        std::cout << "{\"keys\":[";
        for (std::size_t i = 0; i < a::DIM_KEYS.size(); ++i) { if (i) std::cout << ','; std::cout << quote(std::string(a::DIM_KEYS[i])); }
        std::cout << "],\"labels\":[";
        for (std::size_t i = 0; i < a::DIM_LABELS.size(); ++i) { if (i) std::cout << ','; std::cout << quote(std::string(a::DIM_LABELS[i])); }
        std::cout << "]}";
    } else return 2;
    std::cout << '\n';
}
