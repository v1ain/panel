#include "core/ScriptEvents.h"
#include "core/RuntimeState.h"
#include "core/Core.h"
#include "ll/api/memory/Hook.h"
#include "ll/api/mod/NativeMod.h"
#include "mc/deps/core/utility/MCRESULT.h"
#include "mc/server/commands/CommandContext.h"
#include "mc/server/commands/CommandOrigin.h"
#include "mc/server/commands/CommandOutput.h"
#include "mc/server/commands/MinecraftCommands.h"
#include "mc/server/commands/ScriptEventCommand.h"
#include "mc/world/actor/ActorType.h"

#include <algorithm>
#include <exception>
#include <memory>
#include <utility>
#include <vector>

namespace panel::core {
namespace {
struct Route { std::string key; ScriptEventHandler handler; };
std::vector<Route> routes;
thread_local std::vector<std::string> commandStack;
thread_local unsigned dispatchDepth = 0;

LL_TYPE_INSTANCE_HOOK(
    PanelCommandContextHook,
    ll::memory::HookPriority::High,
    MinecraftCommands,
    &MinecraftCommands::executeCommand,
    MCRESULT,
    CommandContext& context,
    bool suppressOutput
) {
    commandStack.push_back(context.mCommand);
    struct Pop { ~Pop() { commandStack.pop_back(); } } pop;
    return origin(context, suppressOutput);
}

LL_TYPE_INSTANCE_HOOK(
    PanelScriptEventHook,
    ll::memory::HookPriority::Normal,
    ScriptEventCommand,
    &ScriptEventCommand::execute,
    void,
    CommandOrigin const& source,
    CommandOutput& output
) {
    // This is invoked by Bedrock only after validating command syntax and permission.
    // source.getEntity() is the *resolved* execute-as sender, never the outer console.
    auto* entity = source.getEntity();
    if (entity && entity->isType(ActorType::Player)) {
        // Nested command evaluation can have a shorter inner context. Prefer it.
        for (auto it = commandStack.rbegin(); it != commandStack.rend(); ++it) {
            auto message = runtime::scriptMessage(*it);
            if (!message) continue;
            if (dispatchScriptEvent(static_cast<Player&>(*entity), message->id, message->message)) {
                output.success("PanelLL script event handled.");
                return;
            }
            break;
        }
    }
    origin(source, output);
}

using Hooks = ll::memory::HookRegistrar<PanelCommandContextHook, PanelScriptEventHook>;
std::unique_ptr<Hooks> hooks;
} // namespace

void registerScriptEvent(std::string route, ScriptEventHandler handler) {
    if (route.empty() || route.find(':') == std::string::npos || !handler) return;
    unregisterScriptEvent(route);
    routes.push_back({std::move(route), std::move(handler)});
}

void unregisterScriptEvent(std::string_view route) {
    std::erase_if(routes, [&](auto const& entry) { return entry.key == route; });
}

bool dispatchScriptEvent(Player& source, std::string const& id, std::string const& message) {
    // A saved command can call another script event. Stop cycles, as runSlashLine does.
    if (dispatchDepth >= 8) return false;
    ++dispatchDepth;
    struct Pop { ~Pop() { --dispatchDepth; } } pop;
    // A callback may register/unregister routes; no references into mutable storage survive.
    auto snapshot = routes;
    for (auto const& entry : snapshot) {
        bool match = entry.key.back() == ':' ? id.starts_with(entry.key) : id == entry.key;
        if (!match) continue;
        try {
            if (entry.handler(ScriptEvent{id, message, source})) return true;
        } catch (std::exception const& error) {
            if (auto self = ll::mod::NativeMod::current()) self->getLogger().error("Script event {}: {}", id, error.what());
            return true; // consumed failure must not execute a second native handler
        } catch (...) {
            if (auto self = ll::mod::NativeMod::current()) self->getLogger().error("Script event {} failed.", id);
            return true;
        }
    }
    return false;
}

void initScriptEvents() { if (!hooks) hooks = std::make_unique<Hooks>(); }
void shutdownScriptEvents() { hooks.reset(); routes.clear(); }

} // namespace panel::core
