#pragma once

#include "mc/world/actor/player/Player.h"

#include <string>

namespace panel::anticheat {

void init();
void shutdown();
void openAntiCheatMenu(Player& player);
void onPlayerBreakBlock(Player& player, int x, int y, int z, bool& cancelled);
void onPlayerPlaceBlock(Player& player, int x, int y, int z);
void onPlayerAttack(Player& attacker, double targetX, double targetY, double targetZ, bool& cancelled);
void onPlayerHurt(Player& player, float damage);
void onPlayerLeave(std::string const& uuid);

} // namespace panel::anticheat
