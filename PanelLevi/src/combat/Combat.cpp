#include "combat/Combat.h"

#include "core/Core.h"
#include "core/FormUtil.h"
#include "core/JsonUtil.h"

#include "ll/api/chrono/GameChrono.h"
#include "ll/api/coro/CoroTask.h"
#include "ll/api/form/CustomForm.h"
#include "ll/api/form/SimpleForm.h"
#include "ll/api/thread/ServerThreadExecutor.h"
#include "mc/world/attribute/AttributeInstance.h"
#include "mc/world/attribute/SharedAttributes.h"
#include "mc/world/item/ItemStack.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <unordered_map>

namespace panel::combat {

namespace {

constexpr const char* CD_KEY    = "javacd_config";
constexpr const char* SAT_KEY   = "javasat_config";
constexpr const char* FAIR_KEY  = "fairpvp_config";
constexpr const char* HEART_KEY = "heartsteal_config";
constexpr const char* HP_PREFIX = "hs_hearts_";

struct JavaCooldownCfg {
    bool   enabled    = false;
    bool   showBar    = true;
    double fistSpeed  = 4.0;
    double swordSpeed = 1.6;
    double axeSpeed   = 0.9;
    double minMult    = 0.2;
    bool   debug      = false;
};

struct JavaSatCfg {
    bool   enabled       = false;
    bool   showBar       = false;
    int    regenInterval = 10;
};

struct FairPvpCfg {
    bool   enabled        = false;
    double shieldFactor   = 0.35;
    double maxScaleDown   = 0.55;
    double ratioThreshold = 1.35;
    std::string warnMsg   = "§e[FairPvP] Damage scaled against weaker opponent.";
};

struct HeartCfg {
    bool        enabled      = false;
    int         startHearts  = 10;
    int         minHearts    = 1;
    int         maxHearts    = 20;
    int         gainOnKill   = 1;
    int         lossOnDeath  = 1;
    bool        dropItem     = false;
    std::string heartItemId  = "minecraft:nether_star";
    std::string heartName    = "§cHeart";
    int         useCooldownS = 2;
    std::string banCmdOnZero;
    std::string killCmd;
};

JavaCooldownCfg gCd;
JavaSatCfg      gSat;
FairPvpCfg      gFair;
HeartCfg        gHeart;

std::unordered_map<std::string, int64_t> gLastAttackMs;
std::unordered_map<std::string, int64_t> gLastHeartUseMs;
std::atomic<bool>                        gRunning{false};

void loadConfigs() {
    auto jcd = core::dbGetJson(CD_KEY);
    gCd.enabled    = jsonutil::getBool(jcd, "enabled", gCd.enabled);
    gCd.showBar    = jsonutil::getBool(jcd, "showBar", gCd.showBar);
    gCd.fistSpeed  = jsonutil::getNum(jcd, "fistSpeed", gCd.fistSpeed);
    gCd.swordSpeed = jsonutil::getNum(jcd, "swordSpeed", gCd.swordSpeed);
    gCd.axeSpeed   = jsonutil::getNum(jcd, "axeSpeed", gCd.axeSpeed);
    gCd.minMult    = jsonutil::getNum(jcd, "minMult", gCd.minMult);
    gCd.debug      = jsonutil::getBool(jcd, "debug", gCd.debug);

    auto jsat = core::dbGetJson(SAT_KEY);
    gSat.enabled       = jsonutil::getBool(jsat, "enabled", gSat.enabled);
    gSat.showBar       = jsonutil::getBool(jsat, "showBar", gSat.showBar);
    gSat.regenInterval = jsonutil::getInt(jsat, "regenInterval", gSat.regenInterval);

    auto jfair = core::dbGetJson(FAIR_KEY);
    gFair.enabled        = jsonutil::getBool(jfair, "enabled", gFair.enabled);
    gFair.shieldFactor   = jsonutil::getNum(jfair, "shieldFactor", gFair.shieldFactor);
    gFair.maxScaleDown   = jsonutil::getNum(jfair, "maxScaleDown", gFair.maxScaleDown);
    gFair.ratioThreshold = jsonutil::getNum(jfair, "ratioThreshold", gFair.ratioThreshold);
    gFair.warnMsg        = jsonutil::getStr(jfair, "warnMsg", gFair.warnMsg);

    auto jh = core::dbGetJson(HEART_KEY);
    gHeart.enabled      = jsonutil::getBool(jh, "enabled", gHeart.enabled);
    gHeart.startHearts  = jsonutil::getInt(jh, "startHearts", gHeart.startHearts);
    gHeart.minHearts    = jsonutil::getInt(jh, "minHearts", gHeart.minHearts);
    gHeart.maxHearts    = jsonutil::getInt(jh, "maxHearts", gHeart.maxHearts);
    gHeart.gainOnKill   = jsonutil::getInt(jh, "gainOnKill", gHeart.gainOnKill);
    gHeart.lossOnDeath  = jsonutil::getInt(jh, "lossOnDeath", gHeart.lossOnDeath);
    gHeart.dropItem     = jsonutil::getBool(jh, "dropItem", gHeart.dropItem);
    gHeart.heartItemId  = jsonutil::getStr(jh, "heartItemId", gHeart.heartItemId);
    gHeart.heartName    = jsonutil::getStr(jh, "heartName", gHeart.heartName);
    gHeart.useCooldownS = jsonutil::getInt(jh, "useCooldownS", gHeart.useCooldownS);
    gHeart.banCmdOnZero = jsonutil::getStr(jh, "banCmdOnZero", gHeart.banCmdOnZero);
    gHeart.killCmd      = jsonutil::getStr(jh, "killCmd", gHeart.killCmd);
}

void saveCd() {
    core::dbSetJson(CD_KEY, {
        {"enabled", gCd.enabled}, {"showBar", gCd.showBar},
        {"fistSpeed", gCd.fistSpeed}, {"swordSpeed", gCd.swordSpeed},
        {"axeSpeed", gCd.axeSpeed}, {"minMult", gCd.minMult}, {"debug", gCd.debug}
    });
}

void saveSat() {
    core::dbSetJson(SAT_KEY, {
        {"enabled", gSat.enabled}, {"showBar", gSat.showBar}, {"regenInterval", gSat.regenInterval}
    });
}

void saveFair() {
    core::dbSetJson(FAIR_KEY, {
        {"enabled", gFair.enabled}, {"shieldFactor", gFair.shieldFactor},
        {"maxScaleDown", gFair.maxScaleDown}, {"ratioThreshold", gFair.ratioThreshold},
        {"warnMsg", gFair.warnMsg}
    });
}

void saveHeart() {
    core::dbSetJson(HEART_KEY, {
        {"enabled", gHeart.enabled}, {"startHearts", gHeart.startHearts},
        {"minHearts", gHeart.minHearts}, {"maxHearts", gHeart.maxHearts},
        {"gainOnKill", gHeart.gainOnKill}, {"lossOnDeath", gHeart.lossOnDeath},
        {"dropItem", gHeart.dropItem}, {"heartItemId", gHeart.heartItemId},
        {"heartName", gHeart.heartName}, {"useCooldownS", gHeart.useCooldownS},
        {"banCmdOnZero", gHeart.banCmdOnZero}, {"killCmd", gHeart.killCmd}
    });
}

double attackSpeedForHeld(Player const& p) {
    auto const& held = p.getSelectedItem();
    if (held.isNull()) return gCd.fistSpeed;
    auto id = core::toLower(held.getTypeName());
    if (id.find("_sword") != std::string::npos) return gCd.swordSpeed;
    if (id.find("_axe") != std::string::npos) return gCd.axeSpeed;
    return gCd.fistSpeed;
}

std::string renderCooldownBar(double frac) {
    int filled = static_cast<int>(std::clamp(frac, 0.0, 1.0) * 10.0 + 0.5);
    std::string out = "§f[";
    for (int i = 0; i < 10; ++i) out += (i < filled ? "§a|" : "§8|");
    out += "§f]";
    return out;
}

double armorScore(Player& p) {
    double score = 0.0;
    for (int slot = 0; slot < 4; ++slot) {
        auto const& item = p.getArmor(static_cast<ArmorSlot>(slot));
        if (item.isNull()) continue;
        auto id = core::toLower(item.getTypeName());
        if (id.find("netherite") != std::string::npos) score += 4.0;
        else if (id.find("diamond") != std::string::npos) score += 3.0;
        else if (id.find("iron") != std::string::npos) score += 2.0;
        else if (id.find("chain") != std::string::npos || id.find("gold") != std::string::npos) score += 1.5;
        else score += 1.0;
    }
    return score;
}

double weaponScore(Player const& p) {
    auto const& item = p.getSelectedItem();
    if (item.isNull()) return 1.0;
    auto id = core::toLower(item.getTypeName());
    if (id.find("netherite") != std::string::npos) return 5.0;
    if (id.find("diamond") != std::string::npos) return 4.0;
    if (id.find("iron") != std::string::npos) return 3.0;
    if (id.find("stone") != std::string::npos) return 2.0;
    return 1.5;
}

double strengthScore(Player& p) {
    return 1.0 + armorScore(p) + weaponScore(p);
}

void applyMaxHealth(Player& player, int hearts) {
    float maxHp = static_cast<float>(std::clamp(hearts, 1, 100) * 2);
    if (auto* attr = player.getMutableAttribute(SharedAttributes::HEALTH())) {
        attr->setMaxValue(maxHp);
        if (attr->getCurrentValue() > maxHp) {
            attr->setCurrentValue(maxHp);
        }
    }
}

void tickCombat() {
    int64_t now = core::nowMs();
    for (auto* p : core::getOnlinePlayers()) {
        if (!p) continue;
        auto uuid = core::playerUuidStr(*p);

        if (gCd.enabled && gCd.showBar) {
            auto it = gLastAttackMs.find(uuid);
            if (it != gLastAttackMs.end()) {
                double speed = std::max(0.1, attackSpeedForHeld(*p));
                double cdMs  = 1000.0 / speed;
                double frac  = (now - it->second) / cdMs;
                if (frac < 1.0) {
                    core::setBar(uuid, "javacd", renderCooldownBar(frac), 3, 6);
                } else {
                    core::clearBar(uuid, "javacd");
                }
            }
        }
    }
}

} // namespace

void init() {
    loadConfigs();
    if (gRunning.exchange(true)) return;
    ll::coro::keepThis([]() -> ll::coro::CoroTask<> {
        while (gRunning.load()) {
            tickCombat();
            co_await ll::chrono::ticks{2};
        }
        co_return;
    }).launch(ll::thread::ServerThreadExecutor::getDefault());
}

void shutdown() { gRunning.store(false); }

int getHearts(std::string const& uuid) {
    auto raw = core::dbGet(HP_PREFIX + uuid);
    if (!raw) return gHeart.startHearts;
    return core::toInt(*raw, gHeart.startHearts, gHeart.minHearts, gHeart.maxHearts);
}

void setHearts(Player& player, int hearts) {
    int clamped = std::clamp(hearts, gHeart.minHearts, gHeart.maxHearts);
    core::dbSet(HP_PREFIX + core::playerUuidStr(player), std::to_string(clamped));
    applyMaxHealth(player, clamped);
}

int getMaxHeartsConfig() { return gHeart.maxHearts; }

void onPlayerSpawn(Player& player) {
    if (gHeart.enabled) {
        applyMaxHealth(player, getHearts(core::playerUuidStr(player)));
    }
}

void onPlayerLeave(std::string const& uuid) {
    gLastAttackMs.erase(uuid);
    gLastHeartUseMs.erase(uuid);
}

void onPlayerAttack(Player& attacker, Player* victimPlayer, float& damage, bool&) {
    auto uuid = core::playerUuidStr(attacker);
    int64_t now = core::nowMs();

    if (gCd.enabled) {
        double speed = std::max(0.1, attackSpeedForHeld(attacker));
        double cdMs  = 1000.0 / speed;
        auto it = gLastAttackMs.find(uuid);
        double frac = (it == gLastAttackMs.end()) ? 1.0 : std::clamp((now - it->second) / cdMs, 0.0, 1.0);
        double mult = gCd.minMult + (1.0 - gCd.minMult) * frac * frac;
        damage = static_cast<float>(damage * mult);
        gLastAttackMs[uuid] = now;
    }

    if (gFair.enabled && victimPlayer) {
        double sAtk = strengthScore(attacker);
        double sVic = strengthScore(*victimPlayer);
        if (sVic > 0.0 && (sAtk / sVic) >= gFair.ratioThreshold) {
            damage = static_cast<float>(damage * gFair.maxScaleDown);
            if (!gFair.warnMsg.empty()) core::setBar(uuid, "fairpvp", gFair.warnMsg, 2, 30);
        }
    }
}

void onPlayerDeath(Player& victim, Player* killer) {
    if (!gHeart.enabled) return;
    auto vUuid = core::playerUuidStr(victim);
    int  vHp   = getHearts(vUuid);
    int  nextV = vHp - gHeart.lossOnDeath;

    if (nextV < gHeart.minHearts) {
        setHearts(victim, gHeart.minHearts);
        if (!gHeart.banCmdOnZero.empty()) {
            core::runConsoleCommand(core::fillText(gHeart.banCmdOnZero, {{"player", victim.getRealName()}}));
        }
    } else {
        setHearts(victim, nextV);
    }

    if (killer && killer != &victim) {
        auto kUuid = core::playerUuidStr(*killer);
        setHearts(*killer, getHearts(kUuid) + gHeart.gainOnKill);
        if (!gHeart.killCmd.empty()) {
            core::runConsoleCommand(core::fillText(gHeart.killCmd, {
                {"killer", killer->getRealName()},
                {"victim", victim.getRealName()}
            }));
        }
    }
}

void onItemUse(Player& player, std::string const& itemId, bool& cancelled) {
    if (!gHeart.enabled) return;
    if (!core::idMatcher(gHeart.heartItemId, itemId)) return;
    auto uuid = core::playerUuidStr(player);
    int64_t now = core::nowMs();
    auto it = gLastHeartUseMs.find(uuid);
    if (it != gLastHeartUseMs.end() && now - it->second < gHeart.useCooldownS * 1000LL) {
        core::sendChat(player, "§cHeart item is on cooldown.");
        return;
    }
    int cur = getHearts(uuid);
    if (cur >= gHeart.maxHearts) {
        core::sendChat(player, "§eYou already have the maximum hearts.");
        return;
    }
    gLastHeartUseMs[uuid] = now;
    setHearts(player, cur + 1);
    core::runConsoleCommand("clear \"" + player.getRealName() + "\" " + gHeart.heartItemId + " 0 1");
    core::sendChat(player, "§a+1 Heart! Now at §c" + std::to_string(cur + 1) + "❤");
    cancelled = true;
}

// ---- Menus ----
void openJavaMenu(Player& player) {
    ll::form::SimpleForm form("§6Java Combat", "Cooldown: " + std::string(gCd.enabled ? "§aON" : "§cOFF") +
                                               "\nSaturation Regen: " + std::string(gSat.enabled ? "§aON" : "§cOFF"));
    form.appendButton("Cooldown Settings", "", "path", [](Player& p) {
        ll::form::CustomForm f("§6Attack Cooldown");
        f.appendToggle("enabled", "Enable Cooldown", gCd.enabled)
         .appendToggle("bar", "Show ActionBar", gCd.showBar)
         .appendInput("sword", "Sword Speed", "1.6", std::to_string(gCd.swordSpeed))
         .appendInput("axe", "Axe Speed", "0.9", std::to_string(gCd.axeSpeed))
         .appendInput("fist", "Fist Speed", "4.0", std::to_string(gCd.fistSpeed))
         .appendInput("minMult", "Min Damage Multiplier", "0.2", std::to_string(gCd.minMult));
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openJavaMenu(pl);
            gCd.enabled    = formutil::getCustomBool(res, "enabled", gCd.enabled);
            gCd.showBar    = formutil::getCustomBool(res, "bar", gCd.showBar);
            gCd.swordSpeed = core::num(formutil::getCustomStr(res, "sword"), gCd.swordSpeed, 0.1, 10.0);
            gCd.axeSpeed   = core::num(formutil::getCustomStr(res, "axe"), gCd.axeSpeed, 0.1, 10.0);
            gCd.fistSpeed  = core::num(formutil::getCustomStr(res, "fist"), gCd.fistSpeed, 0.1, 10.0);
            gCd.minMult    = core::num(formutil::getCustomStr(res, "minMult"), gCd.minMult, 0.0, 1.0);
            saveCd();
            core::sendChat(pl, "§aSaved Java Cooldown settings.");
            openJavaMenu(pl);
        });
    });
    form.appendButton("Saturation Settings", "", "path", [](Player& p) {
        ll::form::CustomForm f("§6Java Saturation");
        f.appendToggle("enabled", "Enable Java Saturation", gSat.enabled)
         .appendToggle("bar", "Show Saturation Bar", gSat.showBar)
         .appendInput("interval", "Regen Interval (ticks)", "10", std::to_string(gSat.regenInterval));
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openJavaMenu(pl);
            gSat.enabled       = formutil::getCustomBool(res, "enabled", gSat.enabled);
            gSat.showBar       = formutil::getCustomBool(res, "bar", gSat.showBar);
            gSat.regenInterval = core::toInt(formutil::getCustomStr(res, "interval"), gSat.regenInterval, 1, 200);
            saveSat();
            core::sendChat(pl, "§aSaved Saturation settings.");
            openJavaMenu(pl);
        });
    });
    form.sendTo(player);
}

void openFairMenu(Player& player) {
    ll::form::SimpleForm form("§bFair PvP", "Status: " + std::string(gFair.enabled ? "§aON" : "§cOFF"));
    form.appendButton("Edit Settings", "", "path", [](Player& p) {
        ll::form::CustomForm f("§bFair PvP Settings");
        f.appendToggle("enabled", "Enable Fair PvP", gFair.enabled)
         .appendInput("shield", "Shield Factor", "0.35", std::to_string(gFair.shieldFactor))
         .appendInput("scale", "Damage Scale Down", "0.55", std::to_string(gFair.maxScaleDown))
         .appendInput("ratio", "Strength Ratio Threshold", "1.35", std::to_string(gFair.ratioThreshold))
         .appendInput("msg", "Warning Message", "", gFair.warnMsg);
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openFairMenu(pl);
            gFair.enabled        = formutil::getCustomBool(res, "enabled", gFair.enabled);
            gFair.shieldFactor   = core::num(formutil::getCustomStr(res, "shield"), gFair.shieldFactor, 0.0, 1.0);
            gFair.maxScaleDown   = core::num(formutil::getCustomStr(res, "scale"), gFair.maxScaleDown, 0.1, 1.0);
            gFair.ratioThreshold = core::num(formutil::getCustomStr(res, "ratio"), gFair.ratioThreshold, 1.0, 10.0);
            gFair.warnMsg        = formutil::getCustomStr(res, "msg", gFair.warnMsg);
            saveFair();
            core::sendChat(pl, "§aSaved Fair PvP settings.");
            openFairMenu(pl);
        });
    });
    form.appendButton("Show Online Scores", "", "path", [](Player& p) {
        std::string body;
        for (auto* op : core::getOnlinePlayers()) {
            body += "§f" + op->getRealName() + "§7: §b" + std::to_string(strengthScore(*op)) + "\n";
        }
        formutil::openMessage(p, "§bPvP Scores", body, openFairMenu);
    });
    form.sendTo(player);
}

void openHeartMenu(Player& player) {
    ll::form::SimpleForm form("§cHeartSteal (Native Health)", "Status: " + std::string(gHeart.enabled ? "§aON" : "§cOFF") +
                                                              "\nUses BDS SharedAttributes::HEALTH (no player.json needed).");
    form.appendButton("Edit Config", "", "path", [](Player& p) {
        ll::form::CustomForm f("§cHeartSteal Config");
        f.appendToggle("enabled", "Enable HeartSteal", gHeart.enabled)
         .appendInput("start", "Starting Hearts", "10", std::to_string(gHeart.startHearts))
         .appendInput("min", "Min Hearts", "1", std::to_string(gHeart.minHearts))
         .appendInput("max", "Max Hearts", "20", std::to_string(gHeart.maxHearts))
         .appendInput("gain", "Gain on Kill", "1", std::to_string(gHeart.gainOnKill))
         .appendInput("loss", "Loss on Death", "1", std::to_string(gHeart.lossOnDeath))
         .appendInput("item", "Heart Item ID", "minecraft:nether_star", gHeart.heartItemId)
         .appendInput("banCmd", "Command at Zero Hearts", "", gHeart.banCmdOnZero)
         .appendInput("killCmd", "Kill Command", "", gHeart.killCmd);
        f.sendTo(p, [](Player& pl, ll::form::CustomFormResult const& res, ll::form::FormCancelReason) {
            if (!res.has_value()) return openHeartMenu(pl);
            gHeart.enabled      = formutil::getCustomBool(res, "enabled", gHeart.enabled);
            gHeart.startHearts  = core::toInt(formutil::getCustomStr(res, "start"), gHeart.startHearts, 1, 100);
            gHeart.minHearts    = core::toInt(formutil::getCustomStr(res, "min"), gHeart.minHearts, 1, 100);
            gHeart.maxHearts    = core::toInt(formutil::getCustomStr(res, "max"), gHeart.maxHearts, 1, 100);
            gHeart.gainOnKill   = core::toInt(formutil::getCustomStr(res, "gain"), gHeart.gainOnKill, 0, 20);
            gHeart.lossOnDeath  = core::toInt(formutil::getCustomStr(res, "loss"), gHeart.lossOnDeath, 0, 20);
            gHeart.heartItemId  = formutil::getCustomStr(res, "item", gHeart.heartItemId);
            gHeart.banCmdOnZero = formutil::getCustomStr(res, "banCmd", gHeart.banCmdOnZero);
            gHeart.killCmd      = formutil::getCustomStr(res, "killCmd", gHeart.killCmd);
            saveHeart();
            for (auto* op : core::getOnlinePlayers()) onPlayerSpawn(*op);
            core::sendChat(pl, "§aSaved HeartSteal settings.");
            openHeartMenu(pl);
        });
    });
    form.appendButton("View / Set Player Hearts", "", "path", [](Player& p) {
        ll::form::SimpleForm listForm("§cPlayer Hearts", "Select a player:");
        for (auto* op : core::getOnlinePlayers()) {
            std::string name = op->getRealName();
            int hp = getHearts(core::playerUuidStr(*op));
            listForm.appendButton(name + " §c(" + std::to_string(hp) + "❤)", "", "path", [name, hp](Player& admin) {
                ll::form::CustomForm edit("§cSet Hearts: " + name);
                edit.appendInput("hearts", "Hearts", "10", std::to_string(hp));
                edit.sendTo(admin, [name](Player& a, ll::form::CustomFormResult const& r, ll::form::FormCancelReason) {
                    if (!r.has_value()) return openHeartMenu(a);
                    if (auto* target = core::findOnlinePlayer(name)) {
                        int n = core::toInt(formutil::getCustomStr(r, "hearts"), 10, gHeart.minHearts, gHeart.maxHearts);
                        setHearts(*target, n);
                        core::sendChat(a, "§aSet " + name + " to " + std::to_string(n) + " hearts.");
                    }
                    openHeartMenu(a);
                });
            });
        }
        listForm.sendTo(p);
    });
    form.sendTo(player);
}

} // namespace panel::combat
