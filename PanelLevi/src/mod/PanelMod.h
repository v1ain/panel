#pragma once

#include "ll/api/mod/NativeMod.h"

namespace panel {

class PanelMod {
public:
    static PanelMod& getInstance();

    PanelMod() : mSelf(*ll::mod::NativeMod::current()) {}

    [[nodiscard]] ll::mod::NativeMod& getSelf() const { return mSelf; }

    bool load();
    bool enable();
    bool disable();

private:
    ll::mod::NativeMod& mSelf;
};

} // namespace panel
