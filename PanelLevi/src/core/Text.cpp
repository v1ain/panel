#include "core/Text.h"

#include "core/Core.h"
#include "ll/api/service/Bedrock.h"
#include "mc/deps/core/math/Vec3.h"
#include "mc/world/attribute/AttributeInstance.h"
#include "mc/world/attribute/SharedAttributes.h"
#include "mc/world/item/ItemStack.h"
#include "mc/world/level/GameType.h"
#include "mc/world/level/Level.h"
#include "mc/world/level/dimension/VanillaDimensions.h"
#include "mc/world/scores/Objective.h"
#include "mc/world/scores/ScoreInfo.h"
#include "mc/world/scores/Scoreboard.h"
#include "mc/world/scores/ScoreboardId.h"

#include <cmath>
#include <ctime>
#include <utility>

namespace panel::core {
namespace {

std::function<std::string(std::string)> gEventTextFormatter;

std::string lowerAscii(std::string text) {
    for (auto& c : text) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return text;
}

std::string pad(int n) {
    return (n < 10 ? "0" : "") + std::to_string(n);
}

// No installed locale names are required (and std::localtime's shared buffer is
// not used). Real date/time follows the server process's local timezone, as JS did.
std::optional<std::tm> localNow() {
    auto const now = std::time(nullptr);
    std::tm result{};
#ifdef _WIN32
    if (localtime_s(&result, &now) != 0) return std::nullopt;
#else
    if (localtime_r(&now, &result) == nullptr) return std::nullopt;
#endif
    return result;
}

std::string scoreValue(std::string const& objectiveName, Player* player) {
    if (!player) return "0";
    try {
        auto level = ll::service::getLevel();
        if (!level) return "0";
        auto& scoreboard = level->getScoreboard();
        auto* objective = scoreboard.getObjective(objectiveName);
        if (!objective) return "0";
        auto const score = objective->getPlayerScore(scoreboard.getScoreboardId(*player));
        // TypedStorage specializes scalar bool/int to their actual scalar types.
        return score.mValid ? std::to_string(score.mValue) : "0";
    } catch (...) {
        return "0";
    }
}

bool tokenChar(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
        || c == '_' || c == '.' || c == ':' || c == '-';
}

bool squarePlaceholder(std::string const& key) {
    auto const k = lowerAscii(key);
    if (k.starts_with("score:") && k.size() > 6) return true;
    return k == "player.used" || k == "coordinates" || k == "coords" || k == "player" || k == "x" || k == "y"
        || k == "z" || k == "dim" || k == "health" || k == "max_health" || k == "level" || k == "gamemode"
        || k == "held" || k == "online" || k == "players" || k == "time" || k == "day" || k == "real_time"
        || k == "real_date" || k == "balance";
}

std::string coordinate(float value) {
    return std::to_string(static_cast<long long>(std::floor(value)));
}

} // namespace

std::optional<std::string> placeholderValue(std::string const& key, Player* player) {
    auto const k = lowerAscii(key);
    if (k.starts_with("score:")) return scoreValue(key.substr(6), player);

    if (k == "online" || k == "players") {
        auto const players = getOnlinePlayers();
        if (k == "online") return std::to_string(players.size());
        std::string names;
        bool first = true;
        for (auto* online : players) {
            if (!online) continue;
            if (!first) names += ", ";
            names += online->getRealName();
            first = false;
        }
        return names;
    }
    if (k == "time" || k == "day") {
        auto level = ll::service::getLevel();
        auto const absolute = level ? level->getTime() : 0;
        if (k == "day") return std::to_string(static_cast<long long>(std::floor(absolute / 24000.0)));
        auto const ticks = ((absolute % 24000) + 24000) % 24000;
        return pad((ticks / 1000 + 6) % 24) + ":" + pad(static_cast<int>((ticks % 1000) * 0.06));
    }
    if (k == "real_time" || k == "real_date") {
        auto const local = localNow();
        if (!local) return "?";
        if (k == "real_time") return pad(local->tm_hour) + ":" + pad(local->tm_min);
        return pad(local->tm_mday) + "." + pad(local->tm_mon + 1) + "." + std::to_string(local->tm_year + 1900);
    }
    if (!player) {
        if (k == "player" || k == "player.used") return "Server";
        if (k == "coords" || k == "coordinates") return "0, 0, 0";
        return std::nullopt;
    }
    if (k == "player" || k == "player.used") return player->getRealName();
    if (k == "x" || k == "y" || k == "z" || k == "coords" || k == "coordinates") {
        auto const& p = player->getPosition();
        if (k == "x") return coordinate(p.x);
        if (k == "y") return coordinate(p.y);
        if (k == "z") return coordinate(p.z);
        return coordinate(p.x) + ", " + coordinate(p.y) + ", " + coordinate(p.z);
    }
    if (k == "dim") return prettyId(dimMcId(dimKeyOf(player->getDimensionId())));
    if (k == "health" || k == "max_health") {
        try {
            auto const& health = player->getAttribute(SharedAttributes::HEALTH());
            auto const value = k == "health" ? health.getCurrentValue() : health.getMaxValue();
            return std::to_string(static_cast<long long>(std::ceil(value)));
        } catch (...) {
            return "?";
        }
    }
    if (k == "level") {
        try {
            return std::to_string(player->getPlayerLevel());
        } catch (...) {
            return "0";
        }
    }
    if (k == "gamemode") {
        try {
            switch (player->getPlayerGameType()) {
            case GameType::Survival: return "Survival";
            case GameType::Creative: return "Creative";
            case GameType::Adventure: return "Adventure";
            case GameType::Spectator: return "Spectator";
            default: return "?";
            }
        } catch (...) {
            return "?";
        }
    }
    if (k == "held") {
        try {
            auto const& item = player->getSelectedItem();
            if (item.isNull()) return "Hand";
            auto const name = item.getCustomName();
            return name.empty() ? prettyId(item.getTypeName()) : name;
        } catch (...) {
            return "Hand";
        }
    }
    if (k == "balance") return scoreValue("money", player);
    return std::nullopt;
}

void setEventTextFormatter(std::function<std::string(std::string)> formatter) {
    gEventTextFormatter = std::move(formatter);
}

std::string formatPlaceholders(std::string text, Player* player) {
    if (text.empty()) return {};
    if (auto formatter = gEventTextFormatter) {
        try {
            // Keep the original if event expansion throws.
            text = formatter(text);
        } catch (...) {}
    }
    std::string decoded;
    decoded.reserve(text.size());
    for (size_t i = 0; i < text.size(); ++i) {
        if (text[i] == '\\' && i + 1 < text.size() && text[i + 1] == 'n') {
            decoded += '\n';
            ++i;
        } else {
            decoded += text[i];
        }
    }
    // Single-pass, literal insertion: replacement names containing "$&", braces,
    // backslashes, etc. cannot act as replacement syntax or recurse.
    std::string result;
    result.reserve(decoded.size());
    for (size_t i = 0; i < decoded.size();) {
        auto const open = decoded[i];
        if (open == '{' || open == '[') {
            auto end = i + 1;
            while (end < decoded.size() && tokenChar(decoded[end])) ++end;
            if (end > i + 1 && end < decoded.size() && decoded[end] == (open == '{' ? '}' : ']')) {
                auto const key = decoded.substr(i + 1, end - i - 1);
                if (open == '{' || squarePlaceholder(key)) {
                    if (auto value = placeholderValue(key, player)) {
                        result += *value;
                        i = end + 1;
                        continue;
                    }
                }
                result.append(decoded, i, end - i + 1);
                i = end + 1;
                continue;
            }
        }
        result += decoded[i++];
    }
    return result;
}

} // namespace panel::core
