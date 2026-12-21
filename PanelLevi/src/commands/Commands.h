#pragma once

#include "mc/world/actor/player/Player.h"

#include <string>

namespace panel::commands {

void init();
void shutdown();

bool handleChatCommand(Player& player, std::string const& msg);
void onPlayerLeave(std::string const& uuid);

void openCommandsCreator(Player& player);
void openHelpMenu(Player& player, int page = 0);
void openRtpMenu(Player& player);
void runRtp(Player& player, std::string const& args = "");

} // namespace panel::commands
