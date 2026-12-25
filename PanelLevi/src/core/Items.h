#pragma once

#include "Algorithms.h"
#include "mc/world/item/ItemStack.h"
#include "mc/world/item/enchanting/ItemEnchants.h"
#include <nlohmann/json.hpp>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace panel::core {

// Run native item operations on the server thread, after the world's registry exists.
algo::EnchantsResult parseEnchants(std::string_view text);
Enchant const* enchType(std::string_view id);
// Owning enchant-data snapshot; mutate the original stack through applyEnchants.
std::optional<ItemEnchants> enchComp(ItemStack const& stack);
int maxOf(Enchant const* type, int level);
std::vector<std::string> applyEnchants(ItemStack& stack, nlohmann::json const& cfg);
int totalLevel(ItemStack const& stack, std::string_view id);
std::string enchantText(ItemStack const& stack);
std::vector<std::string> checkEnchants(nlohmann::json const& cfg);
// Like the JS helper: no-op. Minecraft, not the plugin, owns enchantment registration.
void initEnchants();

std::optional<std::string> getItemIdFromStack(ItemStack const& stack);
// Looks up the unchanged JS key custom_item_<id> in the native world-property DB.
std::optional<nlohmann::json> getCustomItemConfig(std::string_view id);
std::vector<std::string> buildLore(
    nlohmann::json const& cfg,
    std::string_view id,
    std::vector<std::string> const& enchantLines = {}
);
void applyCustomization(ItemStack& stack, nlohmann::json const& cfg, std::string_view id);
// Invalid base items/counts throw std::invalid_argument; never returns a fake air stack.
ItemStack buildCustomItem(nlohmann::json const& cfg, std::string_view id, int amount = 1);
// events.js makeItem: resolve a custom ID first, otherwise a lowercase vanilla/namespaced ID.
ItemStack buildStack(std::string_view token, int amount = 1);

} // namespace panel::core
