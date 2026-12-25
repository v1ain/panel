#include "mod/PanelMod.h"

#include "admin/AdminPanel.h"
#include "anticheat/AntiCheat.h"
#include "combat/Combat.h"
#include "commands/Commands.h"
#include "core/Core.h"
#include "economy/Economy.h"
#include "events/Events.h"
#include "scripting/LuaEngine.h"
#include "structures/Structures.h"
#include "world/World.h"

#include "ll/api/command/CommandHandle.h"
#include "ll/api/command/CommandRegistrar.h"
#include "ll/api/event/EventBus.h"
#include "ll/api/event/entity/ActorHurtEvent.h"
#include "ll/api/event/player/PlayerAttackEvent.h"
#include "ll/api/event/player/PlayerChatEvent.h"
#include "ll/api/event/player/PlayerDestroyBlockEvent.h"
#include "ll/api/event/player/PlayerDieEvent.h"
#include "ll/api/event/player/PlayerDisconnectEvent.h"
#include "ll/api/event/player/PlayerInteractBlockEvent.h"
#include "ll/api/event/player/PlayerJoinEvent.h"
#include "ll/api/event/player/PlayerPlaceBlockEvent.h"
#include "ll/api/event/player/PlayerRespawnEvent.h"
#include "ll/api/event/player/PlayerUseItemEvent.h"
#include "ll/api/mod/RegisterHelper.h"
#include "ll/api/service/Bedrock.h"
#include "mc/server/commands/CommandOrigin.h"
#include "mc/server/commands/CommandOutput.h"
#include "mc/server/commands/CommandPermissionLevel.h"
#include "mc/server/commands/CommandRawText.h"
#include "mc/world/actor/Actor.h"
#include "mc/world/actor/ActorDamageSource.h"
#include "mc/world/actor/ActorType.h"
#include "mc/world/actor/player/Player.h"
#include "mc/world/level/Level.h"

#include <filesystem>
#include <functional>
#include <string>
#include <utility>

namespace panel {

namespace {

struct ArgsParam {
    ll::command::Optional<CommandRawText> args;
};

template <typename Fn>
void registerCmd(
    char const* name,
    char const* description,
    CommandPermissionLevel permission,
    Fn&&        callback
) {
    auto& cmd = ll::command::CommandRegistrar::getInstance().getOrCreateCommand(
        name,
        description,
        permission
    );
    cmd.overload<ArgsParam>().optional("args").execute(
        [cb = std::forward<Fn>(callback)](
            CommandOrigin const& origin,
            CommandOutput&       output,
            ArgsParam const&     param
        ) {
            std::string raw = param.args.has_value() ? param.args.value().mText : std::string{};
            cb(origin, output, raw);
        }
    );
}

std::string dimKeyOf(Actor const& actor) { return core::dimKeyOf(actor.getDimensionId()); }

Player* damagingPlayer(ActorDamageSource const& source) {
    auto level = ll::service::getLevel();
    if (!level || !source.isEntitySource()) return nullptr;
    auto* actor = level->fetchEntity(source.getDamagingEntityUniqueID(), false);
    if (!actor || !actor->isType(ActorType::Player)) return nullptr;
    return static_cast<Player*>(actor);
}

void onJoin(Player& player) {
    admin::checkJoinBan(player);
    combat::onPlayerSpawn(player);
}

void onLeave(Player& player) {
    auto uuid = core::playerUuidStr(player);
    commands::onPlayerLeave(uuid);
    combat::onPlayerLeave(uuid);
    anticheat::onPlayerLeave(uuid);
}

void onBlockBreak(Player& player, BlockPos const& pos, bool& cancelled) {
    auto dim = dimKeyOf(player);
    anticheat::onPlayerBreakBlock(player, pos.x, pos.y, pos.z, cancelled);
    if (!cancelled && worldsys::onPlayerBreakBlock(player, pos.x, pos.y, pos.z, dim)) cancelled = true;
    if (!cancelled && events::onPlayerBreakBlock(player, pos.x, pos.y, pos.z, dim)) cancelled = true;
    if (!cancelled) LuaEngine::getInstance().fireBlockBreak(&player, "", pos.x, pos.y, pos.z);
}

void onBlockPlace(Player& player, BlockPos const& pos, bool& cancelled) {
    auto dim = dimKeyOf(player);
    anticheat::onPlayerPlaceBlock(player, pos.x, pos.y, pos.z);
    if (worldsys::onPlayerPlaceBlock(player, pos.x, pos.y, pos.z, dim)) cancelled = true;
}

void onInteractBlock(Player& player, BlockPos const& pos, bool& cancelled) {
    auto dim = dimKeyOf(player);
    if (worldsys::onPlayerInteractBlock(player, pos.x, pos.y, pos.z, dim)) cancelled = true;
    if (!cancelled && events::onPlayerInteractBlock(player, pos.x, pos.y, pos.z, dim)) cancelled = true;
}

void registerListeners() {
    auto& bus = ll::event::EventBus::getInstance();

    bus.emplaceListener<ll::event::PlayerJoinEvent>([](ll::event::PlayerJoinEvent& ev) {
        onJoin(ev.self());
    });

    bus.emplaceListener<ll::event::PlayerRespawnEvent>([](ll::event::PlayerRespawnEvent& ev) {
        combat::onPlayerSpawn(ev.self());
    });

    bus.emplaceListener<ll::event::PlayerDisconnectEvent>([](ll::event::PlayerDisconnectEvent& ev) {
        onLeave(ev.self());
    });

    bus.emplaceListener<ll::event::PlayerChatEvent>([](ll::event::PlayerChatEvent& ev) {
        bool cancelled = false;
        auto& message = ev.message();
        admin::onPlayerChat(ev.self(), message, cancelled);
        if (cancelled) ev.cancel();
    });

    bus.emplaceListener<ll::event::PlayerDestroyBlockEvent>([](ll::event::PlayerDestroyBlockEvent& ev) {
        bool cancelled = false;
        onBlockBreak(ev.self(), ev.pos(), cancelled);
        if (cancelled) ev.cancel();
    });

    bus.emplaceListener<ll::event::PlayerPlacingBlockEvent>([](ll::event::PlayerPlacingBlockEvent& ev) {
        bool cancelled = false;
        onBlockPlace(ev.self(), ev.pos(), cancelled);
        if (cancelled) ev.cancel();
    });

    bus.emplaceListener<ll::event::PlayerInteractBlockEvent>([](ll::event::PlayerInteractBlockEvent& ev) {
        bool cancelled = false;
        onInteractBlock(ev.self(), ev.blockPos(), cancelled);
        if (cancelled) ev.cancel();
    });

    bus.emplaceListener<ll::event::PlayerUseItemEvent>([](ll::event::PlayerUseItemEvent& ev) {
        bool  cancelled = false;
        auto& player    = ev.self();
        auto& item      = ev.item();
        combat::onItemUse(player, item.getTypeName(), cancelled);
        if (cancelled) ev.cancel();
    });

    bus.emplaceListener<ll::event::PlayerAttackEvent>([](ll::event::PlayerAttackEvent& ev) {
        auto& player = ev.self();
        auto& target = ev.target();
        float damage = 0.0f;
        bool  cancelled = false;

        Player* victimPlayer = target.isType(ActorType::Player) ? static_cast<Player*>(&target) : nullptr;
        if (victimPlayer && worldsys::onPlayerPvp(player, *victimPlayer)) cancelled = true;

        anticheat::onPlayerAttack(player, target.getPosition().x, target.getPosition().y, target.getPosition().z, cancelled);
        if (!cancelled) {
            combat::onPlayerAttack(player, victimPlayer, damage, cancelled);
            LuaEngine::getInstance().firePlayerAttack(&player, target.getTypeName(), damage);
        }
        if (cancelled) ev.cancel();
    });

    bus.emplaceListener<ll::event::ActorHurtEvent>([](ll::event::ActorHurtEvent& ev) {
        auto& victim = ev.self();
        if (victim.isType(ActorType::Player)) {
            anticheat::onPlayerHurt(static_cast<Player&>(victim), ev.damage());
        }
        auto* attacker = damagingPlayer(ev.source());
        if (!attacker) return;
        auto& damage   = ev.damage();
        bool  cancelled = ev.isCancelled();
        Player* victimPlayer = victim.isType(ActorType::Player) ? static_cast<Player*>(&victim) : nullptr;
        anticheat::onPlayerAttack(*attacker, victim.getPosition().x, victim.getPosition().y, victim.getPosition().z, cancelled);
        if (!cancelled) combat::onPlayerAttack(*attacker, victimPlayer, damage, cancelled);
        if (cancelled) ev.cancel();
    });

    bus.emplaceListener<ll::event::PlayerDieEvent>([](ll::event::PlayerDieEvent& ev) {
        auto&  victim = ev.self();
        Player* killer = damagingPlayer(ev.source());
        if (killer == &victim) killer = nullptr;
        admin::onPlayerDeath(victim, killer);
        combat::onPlayerDeath(victim, killer);
    });
}

void registerCommands() {
    registerCmd(
        "panel",
        "Open the PanelLL admin UI",
        CommandPermissionLevel::GameDirectors,
        [](CommandOrigin const& origin, CommandOutput& output, std::string const&) {
            auto* entity = origin.getEntity();
            if (!entity || !entity->isType(ActorType::Player)) {
                output.error("Only players can open the panel.");
                return;
            }
            auto& player = static_cast<Player&>(*entity);
            admin::openMainMenu(player);
            output.success("Opened admin panel.");
        }
    );

    registerCmd(
        "reloadscripts",
        "Reload all Lua scripts in plugins/PanelLL/scripts/",
        CommandPermissionLevel::GameDirectors,
        [](CommandOrigin const&, CommandOutput& output, std::string const&) {
            LuaEngine::getInstance().reloadAll();
            auto list = LuaEngine::getInstance().listScripts();
            output.success("Reloaded " + std::to_string(list.size()) + " Lua script(s).");
        }
    );

    registerCmd(
        "phelp",
        "Show PanelLL command list",
        CommandPermissionLevel::Any,
        [](CommandOrigin const& origin, CommandOutput& output, std::string const&) {
            auto* entity = origin.getEntity();
            if (entity && entity->isType(ActorType::Player)) {
                commands::openHelpMenu(static_cast<Player&>(*entity));
                output.success("Opened help menu.");
            } else {
                output.success("§bPanelLL Commands:§r /panel, /reloadscripts, /rtp, /phelp");
            }
        }
    );

    registerCmd(
        "rtp",
        "Randomly teleport",
        CommandPermissionLevel::Any,
        [](CommandOrigin const& origin, CommandOutput& output, std::string const& args) {
            auto* entity = origin.getEntity();
            if (!entity || !entity->isType(ActorType::Player)) {
                output.error("Only players can use /rtp.");
                return;
            }
            auto& player = static_cast<Player&>(*entity);
            commands::runRtp(player, args);
        }
    );
}

} // namespace

PanelMod& PanelMod::getInstance() {
    static PanelMod instance;
    return instance;
}

bool PanelMod::load() {
    auto dataDir = getSelf().getModDir() / "data";
    std::filesystem::create_directories(dataDir);
    auto dbPath = dataDir / "panel_db";
    core::initDatabase(dbPath);
    getSelf().getLogger().info("PanelLL loaded (database at {}).", dbPath.string());
    getSelf().getLogger().info("PANELLL_NATIVE_LOAD_OK");
    return true;
}

bool PanelMod::enable() {
    registerListeners();
    core::startCoreTicker();
    registerCommands();
    LuaEngine::getInstance().init(getSelf().getModDir() / "scripts");

    anticheat::init();
    combat::init();
    commands::init();
    economy::init();
    events::init();
    structures::init();
    worldsys::init();
    admin::init();

    getSelf().getLogger().info("PanelLL enabled and all subsystems started for BDS 1.21.50.10.");
    getSelf().getLogger().info("PANELLL_NATIVE_ENABLE_OK");
    return true;
}

bool PanelMod::disable() {
    admin::shutdown();
    worldsys::shutdown();
    structures::shutdown();
    events::shutdown();
    economy::shutdown();
    commands::shutdown();
    combat::shutdown();
    anticheat::shutdown();
    core::stopCoreTicker();
    core::closeDatabase();
    getSelf().getLogger().info("PanelLL disabled.");
    getSelf().getLogger().info("PANELLL_NATIVE_DISABLE_OK");
    return true;
}

} // namespace panel

LL_REGISTER_MOD(panel::PanelMod, panel::PanelMod::getInstance());
