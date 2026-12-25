#include "core/FormUtil.h"
#include "core/Core.h"

#include "ll/api/event/EventBus.h"
#include "ll/api/event/player/PlayerDisconnectEvent.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <unordered_map>
#include <unordered_set>
#include <utility>

// Implemented by the shared server-thread ticker in Core.cpp.
namespace panel::core {
void runAfter(uint64_t ticks, std::function<void()> callback);
}

namespace panel::formutil {
namespace {

using Reason = ll::form::FormCancelReason;

struct Pending;
struct Session {
    uint64_t generation{};
    std::unordered_map<uint64_t, std::shared_ptr<Pending>> pending;
};

// Server-thread only. The LL packet handler and scheduled retry retain only
// weak_ptrs; this registry is the sole long-lived owner of user callbacks.
std::unordered_map<std::string, Session> sessions;
ll::event::ListenerPtr disconnectListener;
uint64_t nextSession = 0;
uint64_t nextRequest = 0;
bool enabled = false;

struct Pending : std::enable_shared_from_this<Pending> {
    std::string uuid;
    uint64_t generation{};
    uint64_t id{};
    uint64_t attempt{};
    unsigned retries{};
    bool finished = false;
    bool awaiting = false;
    virtual ~Pending() = default;
    virtual void send(Player&) = 0;

    bool sameSession(Player const& player) const {
        if (!enabled || core::playerUuidStr(player) != uuid) return false;
        auto it = sessions.find(uuid);
        return it != sessions.end() && it->second.generation == generation;
    }

    void finish() {
        finished = true;
        awaiting = false;
        auto it = sessions.find(uuid);
        if (it != sessions.end() && it->second.generation == generation) it->second.pending.erase(id);
    }

    void issue(Player& player) {
        if (finished || !sameSession(player)) {
            finish();
            return;
        }
        ++attempt;
        awaiting = true;
        send(player);
    }

    // Returns true only for the final, correctly addressed response.
    bool receive(Player& player, uint64_t expectedAttempt, Reason reason) {
        if (finished || !awaiting || attempt != expectedAttempt) return false;
        if (!sameSession(player)) {
            finish(); // Never dispatch another player's response to this caller.
            return false;
        }
        awaiting = false;
        if (reason == ModalFormCancelReason::UserBusy && retries > 0) {
            --retries;
            auto weak = weak_from_this();
            core::runAfter(BusyRetryTicks, [weak, expectedAttempt] {
                auto self = weak.lock();
                if (!self || self->finished || self->attempt != expectedAttempt || self->awaiting) return;
                // UUID is re-resolved every time; never retain a Player pointer
                // or reference in a scheduled task. Generation blocks reconnects.
                auto* player = core::findOnlinePlayer(self->uuid);
                if (!player || !self->sameSession(*player)) {
                    self->finish();
                    return;
                }
                self->issue(*player);
            });
            return false;
        }
        return true;
    }
};

template <class T>
bool start(std::shared_ptr<T> request, Player& player, unsigned retries) {
    if (!enabled) return false;
    request->uuid = core::playerUuidStr(player);
    auto [it, inserted] = sessions.try_emplace(request->uuid);
    if (inserted) it->second.generation = ++nextSession;
    request->generation = it->second.generation;
    request->id = ++nextRequest;
    request->retries = retries;
    it->second.pending.emplace(request->id, request);
    request->issue(player);
    return true;
}

struct Button {
    std::string text, imageData, imageType;
    SimpleForm::ButtonCallback callback;
};

struct SimplePending final : Pending {
    std::string title, content;
    std::vector<Button> buttons;
    SimpleForm::Callback callback;

    void send(Player& player) override {
        ll::form::SimpleForm form(title, content);
        for (auto const& button : buttons) {
            // Do not give LL user callbacks: its handlers survive disconnect,
            // and invoke button callbacks before the overall callback.
            form.appendButton(button.text, button.imageData, button.imageType);
        }
        std::weak_ptr<SimplePending> weak = std::static_pointer_cast<SimplePending>(shared_from_this());
        form.sendTo(player, [weak, expected = attempt](Player& p, int selected, Reason reason) {
            auto self = weak.lock();
            if (!self || !self->receive(p, expected, reason)) return;
            if (reason || selected < 0 || static_cast<size_t>(selected) >= self->buttons.size()) {
                selected = -1;
                if (!reason) reason = ModalFormCancelReason::UserClosed;
            }
            auto button = selected >= 0 ? self->buttons[static_cast<size_t>(selected)].callback
                                        : SimpleForm::ButtonCallback{};
            auto callback = std::move(self->callback);
            self->finish(); // Retire before user code can show another form.
            if (button) button(p);
            // A button may have disconnected its player or disabled the mod.
            auto* current = core::findOnlinePlayer(self->uuid);
            if (callback && current && self->sameSession(*current)) callback(*current, selected, reason);
        });
    }
};

enum class ElementType { Label, Input, Toggle, Dropdown, Slider, StepSlider };
struct Element {
    ElementType type;
    std::string name, text, placeholder, defaultText;
    std::vector<std::string> options;
    double min = 0, max = 0, step = 1, defaultNumber = 0;
    size_t defaultIndex = 0;
    bool defaultBool = false;

    explicit Element(ElementType kind) : type(kind) {}

    void append(ll::form::CustomForm& form) const {
        switch (type) {
        case ElementType::Label: form.appendLabel(text); break;
        case ElementType::Input: form.appendInput(name, text, placeholder, defaultText); break;
        case ElementType::Toggle: form.appendToggle(name, text, defaultBool); break;
        case ElementType::Dropdown: form.appendDropdown(name, text, options, defaultIndex); break;
        case ElementType::Slider: form.appendSlider(name, text, min, max, step, defaultNumber); break;
        case ElementType::StepSlider: form.appendStepSlider(name, text, options, defaultIndex); break;
        }
    }

    bool accepts(ll::form::CustomFormElementResult const& value) const {
        switch (type) {
        case ElementType::Input: return std::holds_alternative<std::string>(value);
        case ElementType::Toggle: {
            auto number = std::get_if<uint64>(&value);
            return number && *number <= 1;
        }
        case ElementType::Dropdown:
        case ElementType::StepSlider: {
            auto text = std::get_if<std::string>(&value);
            return text && std::find(options.begin(), options.end(), *text) != options.end();
        }
        case ElementType::Slider: {
            auto number = std::get_if<double>(&value);
            if (!number || !std::isfinite(*number) || *number < min || *number > max) return false;
            // Bedrock uses floating-point UI positions; tolerate serialization
            // roundoff, not arbitrary out-of-range or off-step values.
            double nearest = min + std::round((*number - min) / step) * step;
            double tolerance = 1e-6 * std::max({1.0, std::abs(*number), std::abs(min)});
            return std::abs(*number - nearest) <= tolerance || std::abs(*number - max) <= tolerance;
        }
        case ElementType::Label: return false;
        }
        return false;
    }
};

struct CustomPending final : Pending {
    std::string title;
    std::vector<Element> elements;
    CustomForm::Callback callback;

    bool validSchema() const {
        std::unordered_set<std::string> names;
        for (auto const& e : elements) {
            if (e.type != ElementType::Label && !names.emplace(e.name).second) return false;
            if ((e.type == ElementType::Dropdown || e.type == ElementType::StepSlider) && e.options.empty()) return false;
            if (e.type == ElementType::Slider
                && (!std::isfinite(e.min) || !std::isfinite(e.max) || !std::isfinite(e.step)
                    || !std::isfinite(e.defaultNumber))) return false;
        }
        return true;
    }

    bool accepts(ll::form::CustomFormResult const& result) const {
        if (!result) return false;
        size_t count = 0;
        for (auto const& e : elements) {
            if (e.type == ElementType::Label) continue;
            ++count;
            auto it = result->find(e.name);
            if (it == result->end() || !e.accepts(it->second)) return false;
        }
        return result->size() == count;
    }

    void send(Player& player) override {
        if (!validSchema()) {
            auto cb = std::move(callback);
            finish();
            if (cb) cb(player, {}, ModalFormCancelReason::UserClosed);
            return;
        }
        ll::form::CustomForm form(title);
        for (auto const& e : elements) e.append(form);
        std::weak_ptr<CustomPending> weak = std::static_pointer_cast<CustomPending>(shared_from_this());
        form.sendTo(player, [weak, expected = attempt](Player& p, ll::form::CustomFormResult const& result, Reason reason) {
            auto self = weak.lock();
            if (!self || !self->receive(p, expected, reason)) return;
            auto cb = std::move(self->callback);
            bool valid = !reason && self->accepts(result);
            if (!valid && !reason) reason = ModalFormCancelReason::UserClosed;
            self->finish();
            if (cb) cb(p, valid ? result : ll::form::CustomFormResult{}, reason);
        });
    }
};

struct ModalPending final : Pending {
    std::string title, content, upper, lower;
    ModalForm::Callback callback;

    void send(Player& player) override {
        ll::form::ModalForm form(title, content, upper, lower);
        std::weak_ptr<ModalPending> weak = std::static_pointer_cast<ModalPending>(shared_from_this());
        form.sendTo(player, [weak, expected = attempt](Player& p, ll::form::ModalFormResult result, Reason reason) {
            auto self = weak.lock();
            if (!self || !self->receive(p, expected, reason)) return;
            auto cb = std::move(self->callback);
            if (reason) result.reset();
            self->finish();
            if (cb) cb(p, result, reason);
        });
    }
};

} // namespace

struct SimpleForm::Impl {
    std::string title, content;
    std::vector<Button> buttons;
};
struct CustomForm::Impl {
    std::string title;
    std::vector<Element> elements;
};
struct ModalForm::Impl {
    std::string title, content, upper, lower;
};

void initForms() {
    if (enabled) return;
    disconnectListener = ll::event::EventBus::getInstance().emplaceListener<ll::event::PlayerDisconnectEvent>(
        [](ll::event::PlayerDisconnectEvent& event) { sessions.erase(core::playerUuidStr(event.self())); }
    );
    // Fail closed if the disconnect emitter/listener could not be installed.
    enabled = static_cast<bool>(disconnectListener);
}

void shutdownForms() {
    enabled = false;
    sessions.clear();
    if (disconnectListener) {
        ll::event::EventBus::getInstance().removeListener(disconnectListener);
        disconnectListener.reset();
    }
}

SimpleForm::SimpleForm(std::string const& title, std::string const& content)
: impl(std::make_unique<Impl>(Impl{title, content, {}})) {}
SimpleForm::~SimpleForm() = default;
SimpleForm& SimpleForm::setTitle(std::string const& title) { impl->title = title; return *this; }
SimpleForm& SimpleForm::setContent(std::string const& content) { impl->content = content; return *this; }
SimpleForm& SimpleForm::appendButton(std::string const& text, ButtonCallback cb) {
    return appendButton(text, {}, "path", std::move(cb));
}
SimpleForm& SimpleForm::appendButton(
    std::string const& text, std::string const& imageData, std::string const& imageType, ButtonCallback cb
) {
    impl->buttons.push_back({text, imageData, imageType, std::move(cb)});
    return *this;
}
SimpleForm& SimpleForm::sendTo(Player& player, Callback cb) { showForm(*this, player, std::move(cb)); return *this; }

CustomForm::CustomForm(std::string const& title) : impl(std::make_unique<Impl>(Impl{title, {}})) {}
CustomForm::~CustomForm() = default;
CustomForm& CustomForm::setTitle(std::string const& title) { impl->title = title; return *this; }
CustomForm& CustomForm::appendLabel(std::string const& text) {
    Element e{ElementType::Label}; e.text = text;
    impl->elements.push_back(std::move(e)); return *this;
}
CustomForm& CustomForm::appendInput(
    std::string const& name, std::string const& text, std::string const& placeholder, std::string const& defaultVal
) {
    Element e{ElementType::Input}; e.name = name; e.text = text; e.placeholder = placeholder; e.defaultText = defaultVal;
    impl->elements.push_back(std::move(e)); return *this;
}
CustomForm& CustomForm::appendToggle(std::string const& name, std::string const& text, bool defaultVal) {
    Element e{ElementType::Toggle}; e.name = name; e.text = text; e.defaultBool = defaultVal;
    impl->elements.push_back(std::move(e)); return *this;
}
CustomForm& CustomForm::appendDropdown(
    std::string const& name, std::string const& text, std::vector<std::string> const& options, size_t defaultVal
) {
    Element e{ElementType::Dropdown}; e.name = name; e.text = text; e.options = options;
    e.defaultIndex = options.empty() ? 0 : std::min(defaultVal, options.size() - 1);
    impl->elements.push_back(std::move(e)); return *this;
}
CustomForm& CustomForm::appendSlider(
    std::string const& name, std::string const& text, double min, double max, double step, double defaultVal
) {
    if (min > max) std::swap(min, max);
    if (step <= 0) step = 1;
    Element e{ElementType::Slider}; e.name = name; e.text = text; e.min = min; e.max = max; e.step = step;
    e.defaultNumber = std::clamp(defaultVal, min, max);
    impl->elements.push_back(std::move(e)); return *this;
}
CustomForm& CustomForm::appendStepSlider(
    std::string const& name, std::string const& text, std::vector<std::string> const& steps, size_t defaultVal
) {
    Element e{ElementType::StepSlider}; e.name = name; e.text = text; e.options = steps;
    e.defaultIndex = steps.empty() ? 0 : std::min(defaultVal, steps.size() - 1);
    impl->elements.push_back(std::move(e)); return *this;
}
CustomForm& CustomForm::sendTo(Player& player, Callback cb) { showForm(*this, player, std::move(cb)); return *this; }

ModalForm::ModalForm() : impl(std::make_unique<Impl>()) {}
ModalForm::ModalForm(std::string title, std::string content, std::string upper, std::string lower)
: impl(std::make_unique<Impl>(Impl{std::move(title), std::move(content), std::move(upper), std::move(lower)})) {}
ModalForm::~ModalForm() = default;
ModalForm& ModalForm::setTitle(std::string const& title) { impl->title = title; return *this; }
ModalForm& ModalForm::setContent(std::string const& content) { impl->content = content; return *this; }
ModalForm& ModalForm::setUpperButton(std::string const& upper) { impl->upper = upper; return *this; }
ModalForm& ModalForm::setLowerButton(std::string const& lower) { impl->lower = lower; return *this; }
bool ModalForm::sendTo(Player& player, Callback cb) { return showForm(*this, player, std::move(cb)); }

void showForm(SimpleForm const& form, Player& player, SimpleForm::Callback cb, unsigned retries) {
    auto request = std::make_shared<SimplePending>();
    request->title = form.impl->title; request->content = form.impl->content;
    request->buttons = form.impl->buttons; request->callback = std::move(cb);
    start(std::move(request), player, retries);
}
void showForm(CustomForm const& form, Player& player, CustomForm::Callback cb, unsigned retries) {
    auto request = std::make_shared<CustomPending>();
    request->title = form.impl->title; request->elements = form.impl->elements; request->callback = std::move(cb);
    start(std::move(request), player, retries);
}
bool showForm(ModalForm const& form, Player& player, ModalForm::Callback cb, unsigned retries) {
    auto request = std::make_shared<ModalPending>();
    request->title = form.impl->title; request->content = form.impl->content;
    request->upper = form.impl->upper; request->lower = form.impl->lower; request->callback = std::move(cb);
    return start(std::move(request), player, retries);
}

void confirmDelete(Player& player, std::string const& what, std::function<void(bool)> cb) {
    SimpleForm form("§cConfirm Delete", "Are you sure you want to delete " + what + "?\n§cThis cannot be undone.");
    form.appendButton("§cYes, delete").appendButton("Cancel");
    form.sendTo(player, [cb = std::move(cb)](Player&, int selected, Reason reason) {
        if (cb) cb(!reason && selected == 0);
    });
}
void openMessage(Player& player, std::string const& title, std::string const& body, std::function<void(Player&)> onBack) {
    SimpleForm form(title, body);
    form.appendButton(onBack ? "§7Back" : "§7Close", std::move(onBack));
    form.sendTo(player);
}

std::string getCustomStr(ll::form::CustomFormResult const& result, std::string const& name, std::string fallback) {
    if (result) {
        auto it = result->find(name);
        if (it != result->end()) if (auto value = std::get_if<std::string>(&it->second)) return *value;
    }
    return fallback;
}
bool getCustomBool(ll::form::CustomFormResult const& result, std::string const& name, bool fallback) {
    if (!result) return fallback;
    auto it = result->find(name);
    if (it == result->end()) return fallback;
    if (auto value = std::get_if<uint64>(&it->second)) return *value <= 1 ? *value != 0 : fallback;
    if (auto value = std::get_if<std::string>(&it->second)) {
        if (*value == "1" || *value == "true") return true;
        if (*value == "0" || *value == "false") return false;
    }
    return fallback;
}
double getCustomNum(ll::form::CustomFormResult const& result, std::string const& name, double fallback) {
    if (!result) return fallback;
    auto it = result->find(name);
    if (it == result->end()) return fallback;
    if (auto value = std::get_if<double>(&it->second)) return std::isfinite(*value) ? *value : fallback;
    if (auto value = std::get_if<uint64>(&it->second)) return static_cast<double>(*value);
    if (auto value = std::get_if<std::string>(&it->second)) {
        try {
            size_t end{};
            double number = std::stod(*value, &end);
            if (end == value->size() && std::isfinite(number)) return number;
        } catch (...) {}
    }
    return fallback;
}
int getCustomInt(ll::form::CustomFormResult const& result, std::string const& name, int fallback) {
    double value = getCustomNum(result, name, static_cast<double>(fallback));
    if (value < std::numeric_limits<int>::min() || value > std::numeric_limits<int>::max()) return fallback;
    return static_cast<int>(value);
}

} // namespace panel::formutil
