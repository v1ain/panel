#include "core/DynamicProperties.h"

#include "core/Core.h"

#include <nlohmann/json.hpp>

namespace panel::core {
namespace {

constexpr std::string_view TYPE_PREFIX = "__panel_dp_type__:";

std::string typeKey(std::string_view key) {
    return std::string(TYPE_PREFIX) + std::string(key);
}

bool reserved(std::string_view key) {
    return key.starts_with(TYPE_PREFIX);
}

bool finite(DynamicVector const& vector) {
    return std::isfinite(vector.x) && std::isfinite(vector.y) && std::isfinite(vector.z);
}

} // namespace

std::optional<DynamicProperty> getDynamicProperty(std::string_view key) {
    if (reserved(key)) return std::nullopt;
    auto const raw = dbGet(key);
    if (!raw) return std::nullopt;
    auto const type = dbGet(typeKey(key));
    if (!type || *type == "string") return DynamicProperty{*raw};
    if (*type == "boolean") {
        if (*raw == "true") return DynamicProperty{true};
        if (*raw == "false") return DynamicProperty{false};
        return std::nullopt;
    }
    // Only explicitly tagged numbers/vectors are JSON-decoded. A config's JSON
    // string is always a string, regardless of its contents.
    if (*type != "number" && *type != "vector") return std::nullopt;
    auto const parsed = nlohmann::json::parse(*raw, nullptr, false);
    if (parsed.is_discarded()) return std::nullopt;
    if (*type == "number") {
        if (!parsed.is_number()) return std::nullopt;
        auto const value = parsed.get<double>();
        return std::isfinite(value) ? std::optional<DynamicProperty>{DynamicProperty{value}} : std::nullopt;
    }
    if (!parsed.is_object() || !parsed.contains("x") || !parsed.contains("y") || !parsed.contains("z")
        || !parsed["x"].is_number() || !parsed["y"].is_number() || !parsed["z"].is_number()) {
        return std::nullopt;
    }
    DynamicVector const value{parsed["x"].get<double>(), parsed["y"].get<double>(), parsed["z"].get<double>()};
    return finite(value) ? std::optional<DynamicProperty>{DynamicProperty{value}} : std::nullopt;
}

bool setDynamicProperty(std::string_view key, std::optional<DynamicProperty> const& value) {
    if (reserved(key)) return false;
    auto const metadata = typeKey(key);
    if (!value) {
        auto const removed = dbDel(key);
        // Do not short-circuit: stale type information must also be removed.
        auto const typeRemoved = dbDel(metadata);
        return removed && typeRemoved;
    }
    std::string raw;
    std::string type;
    if (auto const* boolean = std::get_if<bool>(&*value)) {
        raw = *boolean ? "true" : "false";
        type = "boolean";
    } else if (auto const* number = std::get_if<double>(&*value)) {
        if (!std::isfinite(*number)) return false;
        raw = nlohmann::json(*number).dump();
        type = "number";
    } else if (auto const* text = std::get_if<std::string>(&*value)) {
        raw = *text;
        type = "string";
    } else {
        auto const& vector = std::get<DynamicVector>(*value);
        if (!finite(vector)) return false;
        raw = nlohmann::json{{"x", vector.x}, {"y", vector.y}, {"z", vector.z}}.dump();
        type = "vector";
    }
    // Core exposes individual DB writes, not a transactional batch. Restore the
    // old value on a reported metadata failure; abrupt process/storage failure
    // between writes cannot be made atomic through that interface.
    auto const oldRaw = dbGet(key);
    if (!dbSet(key, raw)) return false;
    if (dbSet(metadata, type)) return true;
    if (oldRaw) dbSet(key, *oldRaw);
    else dbDel(key);
    return false;
}

std::vector<std::string> getDynamicPropertyIds() {
    std::vector<std::string> ids;
    for (auto const& [key, value] : dbScanPrefix("")) {
        if (!reserved(key)) ids.push_back(key);
    }
    return ids;
}

} // namespace panel::core
