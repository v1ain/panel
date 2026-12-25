#include "Items.h"
#include "Core.h"
#include "mc/deps/core/string/HashedString.h"
#include "mc/safety/RedactableString.h"
#include "mc/world/item/ItemLockHelper.h"
#include "mc/world/item/ItemLockMode.h"
#include "mc/world/item/enchanting/EnchantUtils.h"
#include "mc/world/item/enchanting/EnchantmentInstance.h"

#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace panel::core {
namespace {
using Json = nlohmann::json;

Json const& property(Json const& cfg, char const* key) {
    static const Json missing;
    if (!cfg.is_object()) return missing;
    auto it = cfg.find(key);
    return it == cfg.end() ? missing : *it;
}

bool truthy(Json const& value) {
    if (value.is_null()) return false;
    if (value.is_boolean()) return value.get<bool>();
    if (value.is_string()) return !value.get_ref<std::string const&>().empty();
    if (value.is_number()) return value.get<double>() != 0;
    return true;
}

std::string jsString(Json const& value) {
    if (value.is_string()) return value.get<std::string>();
    if (value.is_object()) return "[object Object]";
    if (value.is_array()) {
        std::string out;
        for (auto const& part : value) {
            if (&part != &value.front()) out += ',';
            if (!part.is_null()) out += jsString(part);
        }
        return out;
    }
    return value.dump();
}

std::string fieldText(Json const& cfg, char const* key) {
    auto const& value = property(cfg, key);
    return truthy(value) ? jsString(value) : "";
}

std::string bareId(std::string id) {
    constexpr std::string_view prefix = "minecraft:";
    if (id.starts_with(prefix)) id.erase(0, prefix.size());
    return id;
}

// Measure JS's UTF-16 code units, not UTF-8 bytes. Keep surrogate pairs intact:
// emitting half of an emoji would produce invalid UTF-8 in native setCustomLore.
std::size_t lineEnd(std::string_view line, std::size_t start, std::size_t limit) {
    std::size_t pos = start, units = 0;
    while (pos < line.size()) {
        auto const c = static_cast<unsigned char>(line[pos]);
        std::size_t width = c < 0x80 ? 1 : c < 0xE0 ? 2 : c < 0xF0 ? 3 : 4;
        width = std::min(width, line.size() - pos);
        std::size_t const cost = width == 4 ? 2 : 1;
        if (units + cost > limit) break;
        units += cost;
        pos += width;
    }
    return pos;
}

ItemStack makeBase(std::string const& type, int amount) {
    if (amount < 1 || amount > 255) throw std::invalid_argument("Item amount must be between 1 and 255");
    ItemStack stack(type, amount);
    if (!stack) throw std::invalid_argument("Invalid base item: " + type);
    return stack;
}
} // namespace

algo::EnchantsResult parseEnchants(std::string_view text) {
    return algo::parseEnchants(text);
}

Enchant const* enchType(std::string_view id) {
    std::string const wanted = bareId(std::string(id));
    // Script IDs can differ from /enchant IDs (e.g. binding_curse). Use the registry,
    // rather than maintaining an incomplete hand-written enchantment table.
    for (auto const& enchant : Enchant::mEnchants()) {
        if (enchant && bareId(enchant->getScriptStringId().getString()) == wanted) return enchant.get();
    }
    return nullptr;
}

std::optional<ItemEnchants> enchComp(ItemStack const& stack) {
    if (!stack || stack.getEnchantSlot() == 0) return std::nullopt;
    return stack.constructItemEnchantsFromUserData();
}

int maxOf(Enchant const* type, int level) {
    int const maximum = type ? type->getMaxLevel() : 0;
    return maximum > 0 ? std::min(level, maximum) : level;
}

std::vector<std::string> applyEnchants(ItemStack& stack, Json const& cfg) {
    auto const parsed = algo::parseEnchants(fieldText(cfg, "enchants"));
    if (!enchComp(stack)) return {};
    if (parsed.none) {
        stack.removeEnchants();
        return {};
    }
    if (parsed.list.empty()) return {}; // Empty or wholly malformed text leaves old enchants alone.
    stack.removeEnchants();
    for (auto const& entry : parsed.list) {
        auto type = enchType(entry.id);
        if (!type) continue;
        // false is the engine's vanilla rules path: slot, level and compatibility checks.
        EnchantUtils::applyEnchant(stack, type->getEnchantType(), maxOf(type, entry.level), false);
    }
    return {}; // The original stores actual enchants, never simulated lore.
}

int totalLevel(ItemStack const& stack, std::string_view id) {
    if (!enchComp(stack)) return 0;
    auto type = enchType(id);
    return type ? EnchantUtils::getEnchantLevel(type->getEnchantType(), stack) : 0;
}

std::string enchantText(ItemStack const& stack) {
    auto component = enchComp(stack);
    if (!component) return {};
    std::string text;
    for (auto const& entry : component->getAllEnchants()) {
        auto type = Enchant::getEnchant(entry.getEnchantType());
        if (!type) continue;
        if (!text.empty()) text += ", ";
        text += bareId(type->getScriptStringId().getString()) + " " + std::to_string(entry.getEnchantLevel());
    }
    return text;
}

std::vector<std::string> checkEnchants(Json const& cfg) {
    auto const parsed = algo::parseEnchants(fieldText(cfg, "enchants"));
    auto messages = parsed.errors;
    if (parsed.list.empty()) return messages;
    ItemStack scratch(fieldText(cfg, "item"), 1);
    if (!enchComp(scratch)) {
        messages.emplace_back("§eThis item can't be enchanted, the enchantments are ignored.");
        return messages;
    }
    for (auto const& entry : parsed.list) {
        auto type = enchType(entry.id);
        if (!type) {
            messages.push_back("§cEnchant \"" + entry.id + "\" doesn't exist.");
            continue;
        }
        int const level = maxOf(type, entry.level);
        bool const ok = EnchantUtils::applyEnchant(scratch, type->getEnchantType(), level, false);
        if (!ok) {
            messages.push_back("§e" + entry.id + ": this item can't have it (wrong item or clashes with another enchant), skipped.");
        } else if (level < entry.level) {
            messages.push_back("§e" + entry.id + " " + std::to_string(entry.level) + ": the max is "
                + std::to_string(level) + ", so it was set to " + std::to_string(level) + ".");
        }
    }
    return messages;
}

void initEnchants() {}

std::optional<std::string> getItemIdFromStack(ItemStack const& stack) {
    if (!stack) return std::nullopt;
    constexpr std::string_view prefix = "§8ID:";
    for (auto const& line : stack.getCustomLore()) {
        if (line.starts_with(prefix)) return trim(std::string_view(line).substr(prefix.size()));
    }
    return std::nullopt;
}

std::optional<Json> getCustomItemConfig(std::string_view id) {
    auto raw = dbGet("custom_item_" + std::string(id));
    if (!raw || raw->empty()) return std::nullopt;
    auto cfg = Json::parse(*raw, nullptr, false);
    if (cfg.is_discarded()) return std::nullopt;
    return cfg;
}

std::vector<std::string> buildLore(Json const& cfg, std::string_view id, std::vector<std::string> const& enchantLines) {
    constexpr std::size_t maxLines = 19; // Final line is always reserved for the custom item ID.
    std::vector<std::string> lines;
    for (auto const& line : enchantLines) {
        if (lines.size() == maxLines) break;
        lines.emplace_back(line.substr(0, lineEnd(line, 0, 50)));
    }
    if (truthy(property(cfg, "lore"))) {
        auto raw = fieldText(cfg, "lore");
        for (std::size_t at = 0; (at = raw.find("\\n", at)) != std::string::npos; ++at) raw.replace(at, 2, "\n");
        std::size_t start = 0;
        while (lines.size() < maxLines) {
            auto end = raw.find('\n', start);
            if (end == std::string::npos) end = raw.size();
            auto const line = std::string_view(raw).substr(start, end - start);
            std::size_t cursor = 0;
            for (;;) {
                auto next = lineEnd(line, cursor, 50);
                lines.emplace_back(line.substr(cursor, next - cursor));
                cursor = next;
                if (cursor == line.size() || lines.size() == maxLines) break;
            }
            if (end == raw.size()) break;
            start = end + 1;
        }
    }
    lines.emplace_back("§8ID:" + std::string(id));
    return lines;
}

void applyCustomization(ItemStack& stack, Json const& cfg, std::string_view id) {
    auto const name = fieldText(cfg, "name");
    if (stack.getCustomName() != name) {
        if (name.empty()) stack.resetHoverName();
        else stack.setCustomName(Bedrock::Safety::RedactableString(name));
    }
    auto enchantLines = applyEnchants(stack, cfg);
    stack.setCustomLore(buildLore(cfg, id, enchantLines));
    bool const keep = truthy(property(cfg, "keepOnDeath"));
    if (ItemLockHelper::shouldKeepOnDeath(stack) != keep) ItemLockHelper::setKeepOnDeath(stack, keep);
    auto const lock = truthy(property(cfg, "lockInInventory")) ? ItemLockMode::LockInInventory : ItemLockMode::None;
    if (ItemLockHelper::getItemLockMode(stack) != lock) ItemLockHelper::setItemLockMode(stack, lock);
}

ItemStack buildCustomItem(Json const& cfg, std::string_view id, int amount) {
    auto stack = makeBase(fieldText(cfg, "item"), amount);
    applyCustomization(stack, cfg, id);
    return stack;
}

ItemStack buildStack(std::string_view token, int amount) {
    if (auto cfg = getCustomItemConfig(token); cfg && truthy(*cfg)) return buildCustomItem(*cfg, token, amount);
    std::string type(token);
    if (type.find(':') == std::string::npos) type.insert(0, "minecraft:");
    return makeBase(toLower(type), amount);
}

} // namespace panel::core
