#pragma once

#include <cmath>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <variant>
#include <vector>

namespace panel::core {

struct DynamicVector {
    double x = 0;
    double y = 0;
    double z = 0;

    bool operator==(DynamicVector const&) const = default;
};

using DynamicProperty = std::variant<bool, double, std::string, DynamicVector>;

// These use the exact PanelBP world-property keys; no module prefix/aliases.
// Strings (including JSON config strings) are stored verbatim, not JSON-quoted
// or parsed into objects. Type tags live in a reserved, hidden companion key.
// Untagged legacy values remain strings. Invalid tagged data returns nullopt.
// __panel_dp_type__: is reserved and cannot be read/written as a user property.
std::optional<DynamicProperty> getDynamicProperty(std::string_view key);
bool setDynamicProperty(std::string_view key, std::optional<DynamicProperty> const& value);
std::vector<std::string> getDynamicPropertyIds();

// Exact main.js getSetting semantics when the caller needs the actual JS type.
inline DynamicProperty getSetting(std::string_view key, DynamicProperty fallback) {
    auto value = getDynamicProperty(key);
    return value ? std::move(*value) : std::move(fallback);
}

// Typed convenience: no string/bool/number coercion. Numeric callers can request
// a representable C++ arithmetic type; integer conversion truncates toward zero.
// Use getDynamicProperty directly when JS-style variant preservation is needed.
template <class T>
T getSetting(std::string_view key, T fallback) {
    auto const value = getDynamicProperty(key);
    if (!value) return fallback;
    if constexpr (std::is_arithmetic_v<T> && !std::is_same_v<T, bool>) {
        if (auto const* n = std::get_if<double>(&*value)) {
            auto const number = static_cast<long double>(*n);
            if constexpr (std::is_integral_v<T>) {
                // MSVC's long double is double: converting INT64_MAX to it rounds
                // up to 2^63. Use the exclusive power-of-two bound to avoid UB.
                auto const bound = std::ldexp(1.0L, std::numeric_limits<T>::digits);
                auto const lower = std::is_signed_v<T> ? -bound : 0.0L;
                if (std::isfinite(*n) && number >= lower && number < bound) return static_cast<T>(*n);
            } else {
                if (std::isfinite(*n) && number >= static_cast<long double>(std::numeric_limits<T>::lowest())
                    && number <= static_cast<long double>(std::numeric_limits<T>::max())) {
                    return static_cast<T>(*n);
                }
            }
        }
    } else {
        if (auto const* typed = std::get_if<T>(&*value)) return *typed;
    }
    return fallback;
}

inline std::string getSetting(std::string_view key, char const* fallback) {
    return getSetting<std::string>(key, fallback);
}

template <class T>
bool setSetting(std::string_view key, T const& value) {
    if constexpr (std::is_arithmetic_v<T> && !std::is_same_v<T, bool>) {
        return setDynamicProperty(key, DynamicProperty{static_cast<double>(value)});
    } else if constexpr (std::is_convertible_v<T const&, std::string_view>) {
        return setDynamicProperty(key, DynamicProperty{std::string(value)});
    } else {
        return setDynamicProperty(key, DynamicProperty{value});
    }
}

// No automatic migration of the old port's aggregate C++ schemas occurs here.
// dbGetJson/dbSetJson remain direct raw-JSON config operations in Core.

} // namespace panel::core
