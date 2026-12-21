#pragma once

#include "ll/api/form/CustomForm.h"
#include "ll/api/form/ModalForm.h"
#include "ll/api/form/SimpleForm.h"
#include "mc/world/actor/player/Player.h"

#include <functional>
#include <string>
#include <variant>
#include <vector>

namespace panel::formutil {

inline void confirmDelete(
    Player&                    player,
    std::string const&         what,
    std::function<void(bool)>  cb
) {
    ll::form::ModalForm form(
        "§cConfirm Delete",
        "Are you sure you want to delete §f" + what + "§r?\nThis cannot be undone.",
        "§cDelete",
        "§7Cancel"
    );
    form.sendTo(player, [cb = std::move(cb)](Player&, ll::form::ModalFormResult const& result, ll::form::FormCancelReason) {
        if (result.has_value() && *result == ll::form::ModalFormSelectedButton::Upper) {
            cb(true);
        } else {
            cb(false);
        }
    });
}

inline std::string getCustomStr(ll::form::CustomFormResult const& res, std::string const& name, std::string fallback = {}) {
    if (!res.has_value()) return fallback;
    auto it = res->find(name);
    if (it == res->end()) return fallback;
    if (auto const* s = std::get_if<std::string>(&it->second)) return *s;
    return fallback;
}

inline bool getCustomBool(ll::form::CustomFormResult const& res, std::string const& name, bool fallback = false) {
    if (!res.has_value()) return fallback;
    auto it = res->find(name);
    if (it == res->end()) return fallback;
    if (auto const* b = std::get_if<uint64_t>(&it->second)) return *b != 0;
    if (auto const* s = std::get_if<std::string>(&it->second)) return *s == "1" || *s == "true";
    return fallback;
}

inline double getCustomNum(ll::form::CustomFormResult const& res, std::string const& name, double fallback = 0.0) {
    if (!res.has_value()) return fallback;
    auto it = res->find(name);
    if (it == res->end()) return fallback;
    if (auto const* d = std::get_if<double>(&it->second)) return *d;
    if (auto const* u = std::get_if<uint64_t>(&it->second)) return static_cast<double>(*u);
    if (auto const* s = std::get_if<std::string>(&it->second)) {
        try {
            return std::stod(*s);
        } catch (...) {
            return fallback;
        }
    }
    return fallback;
}

inline int getCustomInt(ll::form::CustomFormResult const& res, std::string const& name, int fallback = 0) {
    return static_cast<int>(getCustomNum(res, name, static_cast<double>(fallback)));
}

inline void openMessage(Player& player, std::string const& title, std::string const& body, std::function<void(Player&)> onBack = nullptr) {
    ll::form::SimpleForm form(title, body);
    form.appendButton(onBack ? "§7Back" : "§7Close", "", "path", [onBack = std::move(onBack)](Player& p) {
        if (onBack) onBack(p);
    });
    form.sendTo(player);
}

} // namespace panel::formutil
