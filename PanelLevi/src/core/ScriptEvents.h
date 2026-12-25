#pragma once
#include <functional>
#include <string>
#include <string_view>

class Player;

namespace panel::core {

struct ScriptEvent {
    std::string id;
    std::string message;
    Player& source;
};
using ScriptEventHandler = std::function<bool(ScriptEvent const&)>;

// An exact ID ("ui:open") or a namespace ending in ':' ("shop:").
// Replaces the same route, so module reload/init is idempotent. Handler returns
// true only when it consumed the event; unknown IDs retain native BDS behavior.
void registerScriptEvent(std::string route, ScriptEventHandler handler);
void unregisterScriptEvent(std::string_view route);
bool dispatchScriptEvent(Player& source, std::string const& id, std::string const& message);
void initScriptEvents();
void shutdownScriptEvents();

} // namespace panel::core
