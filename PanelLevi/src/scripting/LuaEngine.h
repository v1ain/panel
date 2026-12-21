#pragma once

#include <filesystem>
#include <sol/sol.hpp>
#include <string>
#include <vector>

class Player;

namespace panel {

class LuaEngine {
public:
    static LuaEngine& getInstance();

    void init(std::filesystem::path const& scriptsDir);
    void reloadAll();
    bool saveAndRunScript(std::string const& name, std::string const& code, std::string& outError);

    // Event hooks called from PanelMod.cpp
    void fireBlockBreak(Player* player, std::string const& blockName, int x, int y, int z);
    void firePlayerAttack(Player* attacker, std::string const& targetName, float damage);

    std::vector<std::string> listScripts() const;

private:
    void registerBindings();

    sol::state                         mLua;
    std::filesystem::path              mScriptsDir;
    std::vector<sol::protected_function> mOnBlockBreak;
    std::vector<sol::protected_function> mOnPlayerAttack;
};

} // namespace panel