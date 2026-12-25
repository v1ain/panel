#include "scripting/LuaEngine.h"

#include "core/Core.h"
#include "mod/PanelMod.h"

#include "mc/world/actor/player/Player.h"
#include "mc/world/item/ItemStack.h"
#include "mc/world/item/enchanting/EnchantUtils.h"

#include <fstream>

namespace panel {

LuaEngine& LuaEngine::getInstance() {
    static LuaEngine instance;
    return instance;
}

void LuaEngine::init(std::filesystem::path const& scriptsDir) {
    mScriptsDir = scriptsDir;
    std::filesystem::create_directories(mScriptsDir);
    reloadAll();
}

void LuaEngine::reloadAll() {
    mOnBlockBreak.clear();
    mOnPlayerAttack.clear();
    mLua = sol::state();
    mLua.open_libraries(sol::lib::base, sol::lib::string, sol::lib::math, sol::lib::table, sol::lib::os);

    registerBindings();

    auto& logger = PanelMod::getInstance().getSelf().getLogger();
    if (!std::filesystem::exists(mScriptsDir)) return;

    for (auto const& entry : std::filesystem::directory_iterator(mScriptsDir)) {
        if (!entry.is_regular_file() || entry.path().extension() != ".lua") continue;

        auto result = mLua.safe_script_file(entry.path().string(), sol::script_pass_on_error);
        if (!result.valid()) {
            sol::error err = result;
            logger.error("Lua error in {}: {}", entry.path().filename().string(), err.what());
        } else {
            logger.info("Loaded Lua script: {}", entry.path().filename().string());
        }
    }
}

bool LuaEngine::saveAndRunScript(std::string const& name, std::string const& code, std::string& outError) {
    auto safeName = name;
    if (safeName.size() < 4 || safeName.substr(safeName.size() - 4) != ".lua") {
        safeName += ".lua";
    }
    auto filePath = mScriptsDir / safeName;

    std::ofstream out(filePath, std::ios::trunc);
    if (!out.is_open()) {
        outError = "Failed to open file for writing: " + filePath.string();
        return false;
    }
    out << code;
    out.close();

    auto result = mLua.safe_script(code, sol::script_pass_on_error);
    if (!result.valid()) {
        sol::error err = result;
        outError       = err.what();
        return false;
    }
    return true;
}

std::vector<std::string> LuaEngine::listScripts() const {
    std::vector<std::string> list;
    if (!std::filesystem::exists(mScriptsDir)) return list;
    for (auto const& entry : std::filesystem::directory_iterator(mScriptsDir)) {
        if (entry.is_regular_file() && entry.path().extension() == ".lua") {
            list.push_back(entry.path().filename().string());
        }
    }
    return list;
}

void LuaEngine::registerBindings() {
    auto& logger = PanelMod::getInstance().getSelf().getLogger();

    mLua.set_function("log", [&logger](std::string const& msg) {
        logger.info("[Lua] {}", msg);
    });

    mLua.set_function("runCommand", [](std::string const& cmd) {
        core::runConsoleCommand(cmd);
    });

    mLua.set_function("sendMessage", [](Player* player, std::string const& msg) {
        if (player) core::sendChat(*player, msg);
    });

    mLua.set_function("broadcast", [](std::string const& msg) {
        core::broadcast(msg);
    });

    mLua.set_function("giveEnchantedItem", [](Player* player, std::string const& itemName, int count, int enchantId, int level) {
        if (!player) return;
        ItemStack stack(itemName, count, 0, nullptr);
        if (enchantId >= 0 && level > 0) {
            EnchantUtils::applyEnchant(stack, static_cast<Enchant::Type>(enchantId), level, true);
        }
        player->add(stack);
        player->sendInventory(true);
    });

    mLua.set_function("onBlockBreak", [this](sol::protected_function fn) {
        mOnBlockBreak.push_back(std::move(fn));
    });

    mLua.set_function("onPlayerAttack", [this](sol::protected_function fn) {
        mOnPlayerAttack.push_back(std::move(fn));
    });

    mLua.new_usertype<Player>(
        "Player",
        "getName",     [](Player& p) { return p.getRealName(); },
        "sendMessage", [](Player& p, std::string const& msg) { core::sendChat(p, msg); }
    );
}

void LuaEngine::fireBlockBreak(Player* player, std::string const& blockName, int x, int y, int z) {
    auto& logger = PanelMod::getInstance().getSelf().getLogger();
    for (auto& fn : mOnBlockBreak) {
        auto res = fn(player, blockName, x, y, z);
        if (!res.valid()) {
            sol::error err = res;
            logger.error("Lua onBlockBreak error: {}", err.what());
        }
    }
}

void LuaEngine::firePlayerAttack(Player* attacker, std::string const& targetName, float damage) {
    auto& logger = PanelMod::getInstance().getSelf().getLogger();
    for (auto& fn : mOnPlayerAttack) {
        auto res = fn(attacker, targetName, damage);
        if (!res.valid()) {
            sol::error err = res;
            logger.error("Lua onPlayerAttack error: {}", err.what());
        }
    }
}

} // namespace panel
