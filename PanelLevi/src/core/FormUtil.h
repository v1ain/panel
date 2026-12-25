#pragma once

#include "ll/api/form/CustomForm.h"
#include "ll/api/form/ModalForm.h"
#include "ll/api/form/SimpleForm.h"

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace panel::formutil {

inline constexpr unsigned BusyRetryCount = 150;
inline constexpr uint64_t BusyRetryTicks = 4;

// All form operations, lifecycle calls and callbacks run on the server thread.
// Initialize before showing forms; shut down before stopping core::runAfter.
// Disconnect/shutdown silently discard callbacks rather than pass a dead Player.
void initForms();
void shutdownForms();

// These small builders snapshot their contents at sendTo(). They use the real
// LeviLamina 1.0.1 forms, but own retry/callback state independently of the stack
// builder. Do not replace ll::form result types: those remain the native types.
class SimpleForm {
public:
    using Callback = ll::form::SimpleForm::Callback;
    using ButtonCallback = ll::form::SimpleForm::ButtonCallback;

    explicit SimpleForm(std::string const& title = {}, std::string const& content = {});
    ~SimpleForm();
    SimpleForm(SimpleForm const&) = delete;
    SimpleForm& operator=(SimpleForm const&) = delete;

    SimpleForm& setTitle(std::string const& title);
    SimpleForm& setContent(std::string const& content);
    SimpleForm& appendButton(std::string const& text, ButtonCallback callback = {});
    SimpleForm& appendButton(
        std::string const& text,
        std::string const& imageData,
        std::string const& imageType,
        ButtonCallback callback = {}
    );
    // On selection: selected button callback, then overall callback (as in LL
    // 1.0.1's implementation). Close/exhausted busy: overall callback only,
    // selected == -1. Intermediate busy responses never call either callback.
    SimpleForm& sendTo(Player& player, Callback callback = {});

private:
    struct Impl;
    std::unique_ptr<Impl> impl;
    friend void showForm(SimpleForm const&, Player&, Callback, unsigned);
};

class CustomForm {
public:
    using Callback = ll::form::CustomForm::Callback;

    explicit CustomForm(std::string const& title = {});
    ~CustomForm();
    CustomForm(CustomForm const&) = delete;
    CustomForm& operator=(CustomForm const&) = delete;

    CustomForm& setTitle(std::string const& title);
    CustomForm& appendLabel(std::string const& text);
    CustomForm& appendInput(
        std::string const& name,
        std::string const& text,
        std::string const& placeholder = {},
        std::string const& defaultVal = {}
    );
    CustomForm& appendToggle(std::string const& name, std::string const& text, bool defaultVal = false);
    CustomForm& appendDropdown(
        std::string const& name,
        std::string const& text,
        std::vector<std::string> const& options,
        size_t defaultVal = 0
    );
    CustomForm& appendSlider(
        std::string const& name,
        std::string const& text,
        double min,
        double max,
        double step = 0.0,
        double defaultVal = 0.0
    );
    CustomForm& appendStepSlider(
        std::string const& name,
        std::string const& text,
        std::vector<std::string> const& steps,
        size_t defaultVal = 0
    );
    CustomForm& sendTo(Player& player, Callback callback = {});

private:
    struct Impl;
    std::unique_ptr<Impl> impl;
    friend void showForm(CustomForm const&, Player&, Callback, unsigned);
};

class ModalForm {
public:
    using Callback = ll::form::ModalForm::Callback;

    ModalForm();
    ModalForm(std::string title, std::string content, std::string upperButton, std::string lowerButton);
    ~ModalForm();
    ModalForm(ModalForm const&) = delete;
    ModalForm& operator=(ModalForm const&) = delete;

    ModalForm& setTitle(std::string const& title);
    ModalForm& setContent(std::string const& content);
    ModalForm& setUpperButton(std::string const& upperButton);
    ModalForm& setLowerButton(std::string const& lowerButton);
    bool sendTo(Player& player, Callback callback = {});

private:
    struct Impl;
    std::unique_ptr<Impl> impl;
    friend bool showForm(ModalForm const&, Player&, Callback, unsigned);
};

// Initial attempt + at most retries further attempts, spaced four ticks apart.
void showForm(SimpleForm const& form, Player& player, SimpleForm::Callback callback = {}, unsigned retries = BusyRetryCount);
void showForm(CustomForm const& form, Player& player, CustomForm::Callback callback = {}, unsigned retries = BusyRetryCount);
bool showForm(ModalForm const& form, Player& player, ModalForm::Callback callback = {}, unsigned retries = BusyRetryCount);

void confirmDelete(Player& player, std::string const& what, std::function<void(bool)> callback);
void openMessage(
    Player& player,
    std::string const& title,
    std::string const& body,
    std::function<void(Player&)> onBack = {}
);

std::string getCustomStr(ll::form::CustomFormResult const& result, std::string const& name, std::string fallback = {});
bool getCustomBool(ll::form::CustomFormResult const& result, std::string const& name, bool fallback = false);
double getCustomNum(ll::form::CustomFormResult const& result, std::string const& name, double fallback = 0.0);
int getCustomInt(ll::form::CustomFormResult const& result, std::string const& name, int fallback = 0);

} // namespace panel::formutil
