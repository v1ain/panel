#pragma once

#include "mc/world/actor/player/Player.h"

#include <string>

namespace panel::economy {

void init();

void openCraftMenu(Player& player);
void openCraftsAdminMenu(Player& player);
void openShop(Player& player, std::string const& id);
void openShopCreator(Player& player);

} // namespace panel::economy
