#pragma once

#include "mc/world/actor/player/Player.h"

#include <string>

namespace panel::events {

void init();
void shutdown();

void openEventsMenu(Player& player);
void openEventManager(Player& player);
void openScheduleMenu(Player& player);

bool onPlayerInteractBlock(Player& player, int x, int y, int z, std::string const& dimKey);
bool onPlayerBreakBlock(Player& player, int x, int y, int z, std::string const& dimKey);

std::string fillEventText(std::string const& text);

} // namespace panel::events
