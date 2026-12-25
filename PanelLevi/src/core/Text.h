#pragma once

#include <functional>
#include <optional>
#include <string>

class Player;

namespace panel::core {

// PanelBP main.js placeholders. Unknown/unavailable player fields return nullopt.
// Scoreboard objective IDs retain their case, even though placeholder names do not.
std::optional<std::string> placeholderValue(std::string const& key, Player* player);
std::string formatPlaceholders(std::string text, Player* player = nullptr);

// Called before newline/global/player expansion, so events can implement both the
// newest-running [e.name] and specific [e.name:ID] forms. {} clears the callback.
// Like the server/player APIs, these functions are used on the server thread.
void setEventTextFormatter(std::function<std::string(std::string)> formatter);

} // namespace panel::core
