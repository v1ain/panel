#pragma once

#include "mc/world/actor/player/Player.h"

#include <string>

namespace panel::admin {

void init();
void shutdown();

bool isAdmin(Player const& player);
bool isMuted(Player const& player);
bool isBanned(std::string const& name, std::string& outReason);
bool checkJoinBan(Player& player);

void performBan(Player* admin, std::string const& target, std::string const& reason, int64_t durationMs);
void performUnban(Player* admin, std::string const& target);
void performKick(Player* admin, std::string const& target, std::string const& reason);
void performMute(Player* admin, std::string const& target, std::string const& reason, int64_t durationMs);
void performUnmute(Player* admin, std::string const& target);

void openMainMenu(Player& player);
void openAdminMenu(Player& player);
void openBroadcastMenu(Player& player);
void openFormCreator(Player& player);
void openCustomForm(Player& player, std::string const& id);
void openWorldSettingsMenu(Player& player);

void onPlayerChat(Player& player, std::string const& msg, bool& cancelled);
void onPlayerDeath(Player& victim, Player* killer);

} // namespace panel::admin
