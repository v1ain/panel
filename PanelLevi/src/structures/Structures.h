#pragma once

#include "mc/world/actor/player/Player.h"

namespace panel::structures {

void init();
void shutdown();

void openStructuresMenu(Player& player);
void openSavedEntitiesMenu(Player& player);

} // namespace panel::structures
