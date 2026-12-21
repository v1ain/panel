#pragma once

#include "mc/world/actor/player/Player.h"

#include <string>

namespace panel::worldsys {

void init();
void shutdown();

bool isInsideRegion(std::string const& dimKey, double x, double y, double z);
bool onPlayerBreakBlock(Player& player, int x, int y, int z, std::string const& dimKey);
bool onPlayerPlaceBlock(Player& player, int x, int y, int z, std::string const& dimKey);
bool onPlayerInteractBlock(Player& player, int x, int y, int z, std::string const& dimKey);
bool onPlayerPvp(Player& attacker, Player& victim);

void openRegionsMenu(Player& player);
void openZonesMenu(Player& player);
void openAutoMineMenu(Player& player);
void openBorderMenu(Player& player);

} // namespace panel::worldsys
