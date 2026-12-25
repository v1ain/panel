#include "Algorithms.h"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <limits>

namespace panel::core::algo {
namespace {

bool digit(char c) { return c >= '0' && c <= '9'; }
bool allDigits(std::string_view s) {
    return !s.empty() && std::all_of(s.begin(), s.end(), digit);
}
bool nameChar(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || digit(c) || c == '_';
}

// JavaScript trim() whitespace, encoded as UTF-8. U+0085/U+180E are NOT
// ECMAScript whitespace. Keep user-visible UTF-8 bytes otherwise untouched.
std::size_t whitespaceAt(std::string_view s, std::size_t i) {
    auto tail = s.substr(i);
    for (auto w : {"\t", "\n", "\v", "\f", "\r", " ", "\xc2\xa0",
                  "\xe1\x9a\x80", "\xe2\x80\x80", "\xe2\x80\x81",
                  "\xe2\x80\x82", "\xe2\x80\x83", "\xe2\x80\x84",
                  "\xe2\x80\x85", "\xe2\x80\x86", "\xe2\x80\x87",
                  "\xe2\x80\x88", "\xe2\x80\x89", "\xe2\x80\x8a",
                  "\xe2\x80\xa8", "\xe2\x80\xa9", "\xe2\x80\xaf",
                  "\xe2\x81\x9f", "\xe3\x80\x80", "\xef\xbb\xbf"}) {
        std::string_view word(w);
        if (tail.starts_with(word)) return word.size();
    }
    return 0;
}

std::vector<std::string> split(std::string_view text, std::string_view separators) {
    std::vector<std::string> out;
    std::size_t start = 0;
    for (std::size_t i = 0; i <= text.size(); ++i) {
        if (i == text.size() || separators.find(text[i]) != std::string_view::npos) {
            out.emplace_back(text.substr(start, i - start));
            start = i + 1;
        }
    }
    return out;
}

std::vector<std::string> words(std::string_view text) {
    std::vector<std::string> out;
    std::size_t start = 0;
    for (std::size_t i = 0; i < text.size();) {
        if (auto n = whitespaceAt(text, i)) {
            // JS split(/\s+/) preserves leading/trailing empty entries.
            out.emplace_back(text.substr(start, i - start));
            do { i += n; n = i < text.size() ? whitespaceAt(text, i) : 0; } while (n);
            start = i;
        } else ++i;
    }
    out.emplace_back(text.substr(start));
    return out;
}

std::string lower(std::string text) {
    // Minecraft identifiers and parser keywords are ASCII. Non-ASCII display
    // text is preserved, never passed through a locale-dependent byte ctype.
    for (char& c : text) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    return text;
}

std::string stripMinecraft(std::string text) {
    if (auto p = text.find("minecraft:"); p != std::string::npos) text.erase(p, 10);
    return text;
}

double decimal(std::string_view token) {
    bool negative = !token.empty() && token.front() == '-';
    if (!token.empty() && (token.front() == '+' || token.front() == '-')) token.remove_prefix(1);
    double n = 0;
    auto r = std::from_chars(token.data(), token.data() + token.size(), n, std::chars_format::general);
    if (r.ec == std::errc::result_out_of_range) {
        // Only overflow/underflow gets here. Classify without an integer cast
        // of the parsed Number or a locale-dependent strtod fallback.
        auto e = token.find_first_of("eE");
        auto mantissa = token.substr(0, e);
        long double exponent = 0;
        long double exponentLimit = static_cast<long double>(token.size()) + 10000;
        if (e != std::string_view::npos) {
            auto exp = token.substr(e + 1);
            bool negExp = !exp.empty() && exp.front() == '-';
            if (!exp.empty() && (exp.front() == '+' || exp.front() == '-')) exp.remove_prefix(1);
            for (char c : exp) exponent = std::min(exponentLimit, exponent * 10 + c - '0');
            if (negExp) exponent = -exponent;
        }
        auto dot = mantissa.find('.');
        auto before = dot == std::string_view::npos ? mantissa.size() : dot;
        std::size_t zeroes = 0;
        for (char c : mantissa) {
            if (c == '.') continue;
            if (c != '0') break;
            ++zeroes;
        }
        // String lengths are not narrowed: compare the signed decimal scale
        // using long double instead of overflowing ptrdiff_t.
        long double scale = static_cast<long double>(before) - static_cast<long double>(zeroes) + exponent;
        n = scale > 0 ? std::numeric_limits<double>::infinity() : 0;
    }
    return negative ? -n : n;
}

double parseFloat(std::string_view text) {
    std::string s = trim(text);
    std::size_t i = 0;
    if (i < s.size() && (s[i] == '+' || s[i] == '-')) ++i;
    if (std::string_view(s).substr(i).starts_with("Infinity"))
        return s.front() == '-' ? -std::numeric_limits<double>::infinity() : std::numeric_limits<double>::infinity();
    std::size_t start = i;
    while (i < s.size() && digit(s[i])) ++i;
    bool hasDigits = i > start;
    if (i < s.size() && s[i] == '.') {
        start = ++i;
        while (i < s.size() && digit(s[i])) ++i;
        hasDigits = hasDigits || i > start;
    }
    if (!hasDigits) return std::numeric_limits<double>::quiet_NaN();
    if (i < s.size() && (s[i] == 'e' || s[i] == 'E')) {
        auto before = i++;
        if (i < s.size() && (s[i] == '+' || s[i] == '-')) ++i;
        start = i;
        while (i < s.size() && digit(s[i])) ++i;
        if (i == start) i = before;
    }
    return decimal(std::string_view(s).substr(0, i));
}

double number(std::string_view text) {
    std::string s = trim(text);
    if (s.empty()) return 0;
    if (s.size() > 2 && s[0] == '0') {
        int radix = 0;
        switch (s[1]) {
        case 'x': case 'X': radix = 16; break;
        case 'b': case 'B': radix = 2; break;
        case 'o': case 'O': radix = 8; break;
        default: break;
        }
        if (radix) {
            double n = 0;
            for (std::size_t i = 2; i < s.size(); ++i) {
                char c = s[i];
                int d = digit(c) ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : radix;
                if (d >= radix) return std::numeric_limits<double>::quiet_NaN();
                n = n * radix + d;
            }
            return n;
        }
    }
    std::size_t i = 0;
    if (s[i] == '+' || s[i] == '-') ++i;
    std::size_t start = i;
    while (i < s.size() && digit(s[i])) ++i;
    bool hasDigits = i > start;
    if (i < s.size() && s[i] == '.') {
        start = ++i;
        while (i < s.size() && digit(s[i])) ++i;
        hasDigits = hasDigits || i > start;
    }
    if (!hasDigits) return std::numeric_limits<double>::quiet_NaN();
    if (i < s.size() && (s[i] == 'e' || s[i] == 'E')) {
        ++i;
        if (i < s.size() && (s[i] == '+' || s[i] == '-')) ++i;
        start = i;
        while (i < s.size() && digit(s[i])) ++i;
        if (i == start) return std::numeric_limits<double>::quiet_NaN();
    }
    return i == s.size() ? decimal(s) : std::numeric_limits<double>::quiet_NaN();
}

std::string numberText(double value) {
    if (std::isnan(value)) return "NaN";
    if (std::isinf(value)) return value < 0 ? "-Infinity" : "Infinity";
    if (value == 0) return "0"; // JS String(-0).
    char buffer[128];
    auto r = std::to_chars(buffer, buffer + sizeof(buffer), value, std::chars_format::general);
    std::string s(buffer, r.ptr);
    auto e = s.find('e');
    if (e == std::string::npos) return s;
    int exponent = 0;
    auto exp = std::string_view(s).substr(e + 1);
    if (!exp.empty() && exp.front() == '+') exp.remove_prefix(1);
    std::from_chars(exp.data(), exp.data() + exp.size(), exponent);
    if (exponent >= -6 && exponent < 21) {
        bool negative = s.front() == '-';
        std::string digits = s.substr(negative ? 1 : 0, e - (negative ? 1 : 0));
        auto dot = digits.find('.');
        int point = static_cast<int>(dot == std::string::npos ? digits.size() : dot) + exponent;
        if (dot != std::string::npos) digits.erase(dot, 1);
        if (point <= 0) digits = "0." + std::string(static_cast<std::size_t>(-point), '0') + digits;
        else if (point >= static_cast<int>(digits.size())) digits.append(static_cast<std::size_t>(point) - digits.size(), '0');
        else digits.insert(static_cast<std::size_t>(point), ".");
        return (negative ? "-" : "") + digits;
    }
    return s.substr(0, e) + "e" + (exponent >= 0 ? "+" : "") + std::to_string(exponent);
}

std::vector<double> coordinates(std::string const& text) {
    std::vector<double> out;
    for (std::size_t i = 0; i < text.size();) {
        auto start = i;
        if (text[i] == '-' && i + 1 < text.size() && digit(text[i + 1])) ++i;
        else if (!digit(text[i])) { ++i; continue; }
        while (i < text.size() && digit(text[i])) ++i;
        if (i + 1 < text.size() && text[i] == '.' && digit(text[i + 1])) {
            ++i;
            while (i < text.size() && digit(text[i])) ++i;
        }
        out.push_back(std::floor(decimal(std::string_view(text).substr(start, i - start))));
    }
    return out;
}

std::string coordinateError(std::size_t count) {
    return "needs 2 positions \"x1 y1 z1, x2 y2 z2\" (got " + std::to_string(count) + " numbers)";
}

bool wildcard(std::string_view pattern, std::string_view text) {
    // Only '*' is special. Every regex metacharacter is therefore literal,
    // just as in the escaped JS regexp. JS '.' excludes these line terminators.
    std::size_t p = 0, t = 0, star = std::string_view::npos, retry = 0;
    auto lineTerminator = [](std::string_view s, std::size_t i) {
        return s[i] == '\n' || s[i] == '\r' || s.substr(i).starts_with("\xe2\x80\xa8") || s.substr(i).starts_with("\xe2\x80\xa9");
    };
    while (t < text.size()) {
        if (p < pattern.size() && pattern[p] != '*' && pattern[p] == text[t]) { ++p; ++t; }
        else if (p < pattern.size() && pattern[p] == '*') { star = p++; retry = t; }
        else if (star != std::string_view::npos && retry < text.size() && !lineTerminator(text, retry)) { p = star + 1; t = ++retry; }
        else return false;
    }
    while (p < pattern.size() && pattern[p] == '*') ++p;
    return p == pattern.size();
}

} // namespace

std::string trim(std::string_view text) {
    std::size_t first = 0, last = 0;
    while (first < text.size()) {
        auto n = whitespaceAt(text, first);
        if (!n) break;
        first += n;
    }
    for (std::size_t i = first; i < text.size();) {
        auto n = whitespaceAt(text, i);
        if (n) i += n;
        else last = ++i;
    }
    return std::string(text.substr(first, last < first ? 0 : last - first));
}

double num(std::string_view text, double fallback) {
    double n = parseFloat(text);
    return std::isfinite(n) ? n : fallback;
}

std::vector<std::string> list(std::string_view text) {
    std::vector<std::string> out;
    for (auto const& part : split(text, ",;")) {
        auto s = trim(part);
        if (!s.empty()) out.push_back(std::move(s));
    }
    return out;
}

std::string dimKeyOf(std::string_view id) { return stripMinecraft(std::string(id)); }

Box makeBox(double a, double b, double c, double d, double e, double f) {
    // std::min/max differ from Math.min/max when one argument is NaN.
    auto min = [](double x, double y) {
        if (std::isnan(x) || std::isnan(y)) return std::numeric_limits<double>::quiet_NaN();
        if (x == 0 && y == 0) return std::signbit(x) || std::signbit(y) ? -0.0 : 0.0;
        return std::min(x, y);
    };
    auto max = [](double x, double y) {
        if (std::isnan(x) || std::isnan(y)) return std::numeric_limits<double>::quiet_NaN();
        if (x == 0 && y == 0) return std::signbit(x) && std::signbit(y) ? -0.0 : 0.0;
        return std::max(x, y);
    };
    return {min(a, d), min(b, e), min(c, f), max(a, d), max(b, e), max(c, f)};
}

ParseBoxResult parseBox(std::string_view text, bool allowFlat) {
    auto str = trim(text);
    if (str.empty()) return {{}, "empty", false};
    auto n = coordinates(str);
    if (n.size() == 6) return {makeBox(n[0], n[1], n[2], n[3], n[4], n[5]), "", false};
    if (allowFlat && n.size() == 4) return {makeBox(n[0], 0, n[1], n[2], 0, n[3]), "", true};
    return {{}, coordinateError(n.size()), false};
}

std::string boxText(Box const& b) {
    return numberText(b.x1) + " " + numberText(b.y1) + " " + numberText(b.z1) + ", " + numberText(b.x2) + " " + numberText(b.y2) + " " + numberText(b.z2);
}
double boxVolume(Box const& b) { return (b.x2 - b.x1 + 1) * (b.y2 - b.y1 + 1) * (b.z2 - b.z1 + 1); }
bool inBox(Box const& b, double x, double y, double z) { return x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2 && z >= b.z1 && z <= b.z2; }
bool boxInside(Box const& i, Box const& o) { return i.x1 >= o.x1 && i.x2 <= o.x2 && i.y1 >= o.y1 && i.y2 <= o.y2 && i.z1 >= o.z1 && i.z2 <= o.z2; }
double boxDistance(Box const& b, double x, double y, double z) {
    auto gap = [](double lo, double hi, double v) {
        if (std::isnan(lo) || std::isnan(hi) || std::isnan(v)) return std::numeric_limits<double>::quiet_NaN();
        return std::max({lo - v, 0.0, v - (hi + 1)});
    };
    return std::hypot(gap(b.x1, b.x2, x), gap(b.y1, b.y2, y), gap(b.z1, b.z2, z));
}

std::string fillText(std::string_view text, std::unordered_map<std::string, std::string> const& vars) {
    std::string s(text);
    for (std::size_t i = 0; (i = s.find("\\n", i)) != std::string::npos; ++i) s.replace(i, 2, "\n");
    std::string out;
    for (std::size_t i = 0; i < s.size();) {
        if (s[i] == '{') {
            std::size_t end = i + 1;
            while (end < s.size() && nameChar(s[end])) ++end;
            if (end > i + 1 && end < s.size() && s[end] == '}') {
                auto v = vars.find(lower(s.substr(i + 1, end - i - 1)));
                out += v == vars.end() ? s.substr(i, end - i + 1) : v->second;
                i = end + 1;
                continue;
            }
        }
        out += s[i++];
    }
    return out;
}

std::function<bool(std::string_view)> idMatcher(std::string_view patterns) {
    auto pats = list(patterns);
    for (auto& p : pats) {
        p = lower(std::move(p));
        if (p.starts_with("minecraft:")) p.erase(0, 10);
    }
    return [pats = std::move(pats)](std::string_view id) {
        auto n = lower(stripMinecraft(std::string(id)));
        for (auto const& p : pats) {
            if (p.find('*') == std::string::npos ? p == n : wildcard(p, n)) return true;
        }
        return false;
    };
}
bool idMatcher(std::string_view patterns, std::string_view id) { return idMatcher(patterns)(id); }

std::optional<double> parseDuration(std::string_view text) {
    auto s = lower(trim(text));
    // Scan the JS grammar without std::regex's recursive stack growth.
    std::size_t i = 0;
    while (i < s.size() && digit(s[i])) ++i;
    if (i == 0) return std::nullopt;
    if (i < s.size() && s[i] == '.') {
        auto start = ++i;
        while (i < s.size() && digit(s[i])) ++i;
        if (i == start) return std::nullopt;
    }
    auto numeric = std::string_view(s).substr(0, i);
    auto suffix = trim(std::string_view(s).substr(i));
    double mult = suffix.empty() || suffix == "s" ? 1 : suffix == "m" ? 60 : suffix == "h" ? 3600 : suffix == "d" ? 86400 : 0;
    if (mult == 0) return std::nullopt;
    double ticks = decimal(numeric) * mult * 20;
    // All accepted durations are nonnegative. Don't use floor(x+.5), which
    // spuriously rounds the double immediately below 0.5 up.
    double whole = std::floor(ticks);
    return ticks - whole >= 0.5 ? whole + 1 : whole;
}

std::string formatTicks(double ticks) {
    double s = std::isnan(ticks) ? ticks : std::max(0.0, std::ceil(ticks / 20));
    double h = std::floor(s / 3600), m = std::floor(std::fmod(s, 3600) / 60), sec = std::fmod(s, 60);
    auto two = [](double n) { auto s = numberText(n); return s.size() < 2 ? "0" + s : s; };
    return h > 0 ? numberText(h) + ":" + two(m) + ":" + two(sec) : numberText(m) + ":" + two(sec);
}

EnchantsResult parseEnchants(std::string_view text) {
    auto s = trim(text);
    EnchantsResult out;
    if (s.empty()) return out;
    auto lc = lower(s);
    if (lc == "none" || lc == "clear" || lc == "remove") { out.none = true; return out; }
    for (auto const& raw : split(s, ",;")) {
        auto entry = trim(raw);
        if (entry.empty()) continue;
        auto plain = entry;
        std::replace(plain.begin(), plain.end(), ':', ' ');
        auto parts = words(plain);
        double level = 1;
        if (parts.size() > 1 && allDigits(parts.back())) { level = decimal(parts.back()); parts.pop_back(); }
        if (parts.size() > 1 && lower(parts[0]) == "minecraft") parts.erase(parts.begin());
        std::string id;
        for (std::size_t i = 0; i < parts.size(); ++i) { if (i) id += '_'; id += parts[i]; }
        id = lower(std::move(id));
        if (id.empty() || !std::all_of(id.begin(), id.end(), [](char c) { return (c >= 'a' && c <= 'z') || c == '_'; })) {
            out.errors.push_back("Enchant: bad name \"" + entry + "\""); continue;
        }
        if (level < 1) { out.errors.push_back("Enchant: level must be at least 1 in \"" + entry + "\""); continue; }
        out.list.push_back({std::move(id), static_cast<int>(std::min(255.0, level))});
    }
    return out;
}

std::array<PfdcutPair, 26> buildPairs() {
    std::array<PfdcutPair, 26> out{};
    std::size_t i = 0;
    for (int s = 1; s <= 7; s += 2) out[i++] = {s, s + 1, 100};
    for (int s = 10; s <= 52; s += 2) {
        int n = (s - 10) / 2;
        out[i++] = {s, s + 1, n <= 18 ? 95 - n * 5 : 4 - (n - 19)};
    }
    return out;
}
const std::array<PfdcutPair, 26> PFDCUT_PAIRS = buildPairs();

PfdcutResult parsePfdcut(std::string_view raw, std::string_view defaultDim) {
    auto s = trim(raw);
    PfdcutResult out;
    if (s.empty()) { out.empty = true; return out; }
    out.dim = defaultDim;
    auto lc = lower(s);
    for (std::string_view d : {"overworld", "nether", "the_end", "end"}) {
        if (!lc.ends_with(d)) continue;
        out.dim = d == "end" ? "the_end" : d;
        auto matched = s.substr(s.size() - d.size());
        // JS String.replace removes the FIRST occurrence of dm[0].
        s.erase(s.find(matched), matched.size());
        break;
    }
    auto n = coordinates(s);
    if (n.size() != 3 && n.size() != 6) { out.err = coordinateError(n.size()); out.dim.clear(); return out; }
    for (std::size_t i = 0; i < n.size(); i += 3) out.locs.push_back({n[i], n[i + 1], n[i + 2]});
    return out;
}

LootResult parseLoot(std::string_view text) {
    LootResult out;
    for (auto const& raw : split(text, ";")) {
        auto entry = trim(raw);
        if (entry.empty()) continue;
        auto f = split(entry, ",");
        for (auto& field : f) field = trim(field);
        auto const& id = f[0];
        if (id.empty()) { out.errors.push_back("Loot: empty item in \"" + entry + "\""); continue; }
        if (f.size() > 6) { out.errors.push_back("Loot: too many fields in \"" + entry + "\" (max 6)"); continue; }
        double min = 1, max = 1;
        if (f.size() > 1 && !f[1].empty()) {
            // Normalize only ECMAScript whitespace around the hyphen;
            // count digits themselves must remain contiguous.
            auto hyphen = f[1].find('-');
            if (hyphen != std::string::npos && allDigits(trim(std::string_view(f[1]).substr(0, hyphen)))
                && allDigits(trim(std::string_view(f[1]).substr(hyphen + 1)))) {
                min = decimal(trim(std::string_view(f[1]).substr(0, hyphen)));
                max = decimal(trim(std::string_view(f[1]).substr(hyphen + 1)));
            } else if (allDigits(f[1])) min = max = decimal(f[1]);
            else { out.errors.push_back("Loot: bad count \"" + f[1] + "\" for " + id + " (use 4 or 1-4)"); continue; }
        }
        min = std::clamp(min, 0.0, 64.0);
        max = std::clamp(max, 0.0, 64.0);
        if (min > max) std::swap(min, max);
        auto read = [&f](std::size_t i, double def, double lo, double hi) {
            if (i >= f.size() || f[i].empty()) return def;
            double n = number(f[i]);
            if (n == 0 && lo == 0) return 0.0; // Math.max(+0, -0).
            return std::isfinite(n) ? std::clamp(n, lo, hi) : std::numeric_limits<double>::quiet_NaN();
        };
        double chance = read(2, 100, 0, 100), splitChance = read(3, 0, 0, 100), parts = read(4, 2, 1, 64), life = read(5, 0, 0, 2147483647);
        if (std::isnan(chance) || std::isnan(splitChance) || std::isnan(parts) || std::isnan(life)) {
            out.errors.push_back("Loot: a number is invalid in \"" + entry + "\""); continue;
        }
        out.entries.push_back({id, static_cast<int>(min), static_cast<int>(max), chance, splitChance,
                               static_cast<int>(std::floor(parts)), static_cast<int>(std::floor(life))});
    }
    return out;
}

} // namespace panel::core::algo
