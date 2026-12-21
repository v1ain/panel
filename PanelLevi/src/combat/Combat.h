#pragma once

#include "mc/world/actor/player/Player.h"

#include <string>

namespace panel::combat {

void init();
void shutdown();

// Menus
void openJavaMenu(Player& player);
void openFairMenu(Player& player);
void openHeartMenu(Player& player);

// Event hooks
void onPlayerSpawn(Player& player);
void onPlayerLeave(std::string const& uuid);
void onPlayerAttack(Player& attacker, Player* victimPlayer, float& damage, bool& cancelled);
void onPlayerDeath(Player& victim, Player* killer);
void onItemUse(Player& player, std::string const& itemId, bool& cancelled);

// HeartSteal API
int  getHearts(std::string const& uuid);
void setHearts(Player& player, int hearts);
int  getMaxHeartsConfig();

} // namespace panel::combat
