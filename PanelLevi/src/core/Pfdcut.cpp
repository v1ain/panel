#include "Pfdcut.h"
#include "Core.h"
#include "ll/api/service/Bedrock.h"
#include "mc/nbt/CompoundTag.h"
#include "mc/world/Container.h"
#include "mc/world/level/BlockPos.h"
#include "mc/world/level/BlockSource.h"
#include "mc/world/level/Level.h"
#include "mc/world/level/block/actor/BlockActor.h"
#include "mc/world/level/dimension/Dimension.h"
#include "mc/world/persistence/DynamicProperties.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <random>

namespace panel::core {
namespace {
double draw(ItemRandom const& random) {
    double value;
    if (random) value = random();
    else {
        static thread_local std::mt19937 engine(std::random_device{}());
        value = std::generate_canonical<double, 53>(engine);
    }
    // Also protect array indices against a malformed injected random source.
    return std::isfinite(value) ? std::clamp(value, 0.0, std::nextafter(1.0, 0.0)) : 0;
}

std::string coords(algo::Position const& p) {
    return std::to_string(p.x) + " " + std::to_string(p.y) + " " + std::to_string(p.z);
}

bool blockCoordinate(double value) {
    return std::isfinite(value) && value >= std::numeric_limits<int>::min()
        && value <= std::numeric_limits<int>::max();
}

std::string bareId(ItemStack const& stack) {
    auto id = stack.getTypeName();
    if (id.starts_with("minecraft:")) id.erase(0, 10);
    return id;
}

std::string loreText(ItemStack const& stack) {
    std::string text;
    auto lore = stack.getCustomLore();
    for (std::size_t i = 0; i < lore.size(); ++i) {
        if (i) text += '\n';
        text += lore[i];
    }
    return text;
}

CompoundTagVariant const* dynamicTag(ItemStack const& stack) {
    auto data = stack.getUserData();
    if (!data) return nullptr;
    auto it = data->mTags.find(DynamicProperties::STORAGE_TAG());
    return it == data->mTags.end() ? nullptr : &it->second;
}
} // namespace

std::array<algo::PfdcutPair, 26> buildPairs() { return algo::buildPairs(); }

algo::PfdcutResult parsePfdcut(std::string_view raw, std::string_view defaultDim) {
    return algo::parsePfdcut(raw, defaultDim);
}

TemplateResult readTemplate(Dimension& dimension, std::vector<algo::Position> const& locs) {
    if (locs.empty()) return {{}, "no template positions"};
    auto& source = dimension.getBlockSourceFromMainChunkSource();
    std::vector<Container*> containers;
    for (auto const& position : locs) {
        if (!blockCoordinate(position.x) || !blockCoordinate(position.y) || !blockCoordinate(position.z)) {
            return {{}, "template coordinates are outside the native block position range"};
        }
        BlockPos pos(static_cast<int>(position.x), static_cast<int>(position.y), static_cast<int>(position.z));
        if (!source.hasChunksAt(pos, 0, false)) return {{}, "the area at " + coords(position) + " is not loaded"};
        auto actor = source.getBlockEntity(pos);
        auto container = actor ? actor->getContainer() : nullptr;
        if (!container) return {{}, "no container at " + coords(position)};
        containers.push_back(container);
    }
    TemplateResult result;
    std::size_t const take = containers.front()->getContainerSize() >= 54 ? 1 : containers.size();
    for (std::size_t ci = 0; ci < take; ++ci) {
        auto container = containers[ci];
        for (int i = 0; i < container->getContainerSize(); ++i) result.slots.push_back(container->getItem(i).clone());
    }
    if (result.slots.size() < 54) {
        result.err = "it is not a double chest (" + std::to_string(result.slots.size()) + " slots, 54 needed)";
        result.slots.clear();
    }
    return result;
}

TemplateResult readTemplate(std::string_view dimension, std::vector<algo::Position> const& locs) {
    auto level = ll::service::getLevel();
    if (!level) return {{}, "world is not available"};
    auto const key = toLower(trim(dimension));
    if (key != "overworld" && key != "nether" && key != "the_end" && key != "end"
        && key != "minecraft:overworld" && key != "minecraft:nether" && key != "minecraft:the_end") {
        return {{}, "unknown dimension"};
    }
    auto dim = level->getDimension(dimIdOf(key)).lock();
    if (!dim) return {{}, "unknown dimension"};
    return readTemplate(*dim, locs);
}

bool sameItem(ItemStack const& a, ItemStack const& b) {
    if (!a || !b) return false;
    if (a.getTypeName() != b.getTypeName() || a.getCustomName() != b.getCustomName()) return false;
    if (loreText(a) != loreText(b)) return false;
    // Compare dynamic properties only, not enchants/damage/other user-data: JS intentionally
    // compares type/name/lore/properties and clones the first sub-slot's remaining metadata.
    // Native sees all property collections; this is stricter than JS's pack-scoped view.
    auto da = dynamicTag(a), db = dynamicTag(b);
    if (!da || !db) return da == db;
    return *da == *db;
}

TemplateRoll rollTemplate(std::vector<ItemStack> const& slots, ItemRandom random) {
    TemplateRoll result;
    for (auto const& pair : algo::PFDCUT_PAIRS) {
        auto a = static_cast<std::size_t>(pair.a) <= slots.size() ? &slots[pair.a - 1] : nullptr;
        auto b = static_cast<std::size_t>(pair.b) <= slots.size() ? &slots[pair.b - 1] : nullptr;
        bool const hasA = a && static_cast<bool>(*a), hasB = b && static_cast<bool>(*b);
        auto const label = "slots " + std::to_string(pair.a) + "-" + std::to_string(pair.b);
        if (!hasA && !hasB) continue;
        if (!hasA || !hasB) {
            result.warns.push_back(label + ": the " + (hasA ? "second" : "first") + " sub slot is empty, skipped");
            continue;
        }
        if (!sameItem(*a, *b)) {
            result.warns.push_back(label + ": sub slots hold different items (" + bareId(*a) + " / " + bareId(*b) + "), skipped");
            continue;
        }
        if (draw(random) * 100 >= pair.chance) continue;
        int const lo = std::min<int>(a->mCount, b->mCount), hi = std::max<int>(a->mCount, b->mCount);
        int left = lo + static_cast<int>(std::floor(draw(random) * (hi - lo + 1)));
        int const maximum = a->getMaxStackSize();
        int const max = std::max(1, maximum ? maximum : 64);
        while (left > 0) {
            int const count = std::min(max, left);
            auto stack = a->clone(); // Preserves every native component and dynamic property.
            stack.set(count);
            result.stacks.push_back(stack);
            left -= count;
        }
    }
    return result;
}

bool applyPfdcut(
    std::string_view dimension,
    std::vector<Container*> const& containers,
    std::string_view raw,
    std::function<void(std::string const&)> const& report,
    std::string_view label,
    ItemRandom random
) {
    auto emit = [&](std::string text) { if (report) report(text); };
    auto const parsed = algo::parsePfdcut(raw, dimension);
    if (parsed.empty) return true;
    auto const prefix = "[" + std::string(label) + "] ";
    if (!parsed.err.empty()) {
        emit("§c" + prefix + "Bad template coordinates: " + parsed.err + ".");
        return false;
    }
    auto templ = readTemplate(parsed.dim, parsed.locs);
    if (!templ.err.empty()) {
        emit("§c" + prefix + "Template: " + templ.err + ".");
        return false;
    }
    auto rolled = rollTemplate(templ.slots, random);
    for (auto const& warning : rolled.warns) emit("§e" + prefix + warning);
    std::vector<std::pair<Container*, int>> free;
    for (auto container : containers) {
        if (!container) continue;
        for (int slot = 0; slot < container->getContainerSize(); ++slot) {
            if (!container->getItem(slot)) free.emplace_back(container, slot);
        }
    }
    for (std::size_t i = free.size(); i > 1; --i) {
        auto const j = static_cast<std::size_t>(std::floor(draw(random) * i));
        std::swap(free[i - 1], free[j]);
    }
    int lost = 0;
    for (auto const& stack : rolled.stacks) {
        if (free.empty()) { ++lost; continue; }
        auto [container, slot] = free.back();
        free.pop_back();
        try { container->setItem(slot, stack); }
        catch (...) { ++lost; }
    }
    if (lost) emit("§e" + prefix + std::to_string(lost) + " stack(s) did not fit in the container.");
    return true;
}

} // namespace panel::core
