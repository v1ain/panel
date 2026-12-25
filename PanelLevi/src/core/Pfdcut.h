#pragma once

#include "Algorithms.h"
#include "mc/world/item/ItemStack.h"
#include <array>
#include <functional>
#include <string>
#include <string_view>
#include <vector>

class Container;
class Dimension;

namespace panel::core {

std::array<algo::PfdcutPair, 26> buildPairs();
algo::PfdcutResult parsePfdcut(std::string_view raw, std::string_view defaultDim = "overworld");

struct TemplateResult {
    // Empty native stacks represent JS undefined slots. These are owning copies.
    std::vector<ItemStack> slots;
    std::string err;
};
struct TemplateRoll {
    std::vector<ItemStack> stacks;
    std::vector<std::string> warns;
};

TemplateResult readTemplate(Dimension& dimension, std::vector<algo::Position> const& locs);
TemplateResult readTemplate(std::string_view dimension, std::vector<algo::Position> const& locs);
bool sameItem(ItemStack const& a, ItemStack const& b);
// Optional deterministic unit-interval random source for tests; default uses a native PRNG.
using ItemRandom = std::function<double()>;
TemplateRoll rollTemplate(std::vector<ItemStack> const& slots, ItemRandom random = {});
bool applyPfdcut(
    std::string_view dimension,
    std::vector<Container*> const& containers,
    std::string_view raw,
    std::function<void(std::string const&)> const& report,
    std::string_view label = "PFDCUT",
    ItemRandom random = {}
);

} // namespace panel::core
