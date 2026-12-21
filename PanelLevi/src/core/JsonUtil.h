#pragma once

#include <nlohmann/json.hpp>
#include <string>
#include <vector>

namespace panel::jsonutil {

inline nlohmann::json parseOrObject(std::string const& raw) {
    if (raw.empty()) return nlohmann::json::object();
    auto parsed = nlohmann::json::parse(raw, nullptr, false);
    return parsed.is_discarded() ? nlohmann::json::object() : parsed;
}

inline nlohmann::json parseOrArray(std::string const& raw) {
    if (raw.empty()) return nlohmann::json::array();
    auto parsed = nlohmann::json::parse(raw, nullptr, false);
    return parsed.is_discarded() ? nlohmann::json::array() : parsed;
}

inline std::string getStr(nlohmann::json const& j, char const* key, std::string fallback = {}) {
    if (j.is_object() && j.contains(key) && j[key].is_string()) return j[key].get<std::string>();
    return fallback;
}

inline bool getBool(nlohmann::json const& j, char const* key, bool fallback = false) {
    if (j.is_object() && j.contains(key) && j[key].is_boolean()) return j[key].get<bool>();
    return fallback;
}

inline double getNum(nlohmann::json const& j, char const* key, double fallback = 0.0) {
    if (j.is_object() && j.contains(key) && j[key].is_number()) return j[key].get<double>();
    return fallback;
}

inline int getInt(nlohmann::json const& j, char const* key, int fallback = 0) {
    if (j.is_object() && j.contains(key) && j[key].is_number()) return static_cast<int>(j[key].get<double>());
    return fallback;
}

inline int64_t getI64(nlohmann::json const& j, char const* key, int64_t fallback = 0) {
    if (j.is_object() && j.contains(key) && j[key].is_number()) return static_cast<int64_t>(j[key].get<double>());
    return fallback;
}

} // namespace panel::jsonutil
