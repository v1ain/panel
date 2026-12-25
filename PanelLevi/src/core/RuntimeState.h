#pragma once

// Server-independent state machines. All calls are made on the server thread.
#include <algorithm>
#include <cctype>
#include <cstdint>
#include <functional>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace panel::core::runtime {

inline uint64_t deadline(uint64_t now, uint64_t delta) {
    return delta > std::numeric_limits<uint64_t>::max() - now
        ? std::numeric_limits<uint64_t>::max() : now + delta;
}

// JS Map insertion order is significant: equal-priority messages share one line.
class PriorityBars {
    struct Entry {
        std::string key, text;
        int priority;
        uint64_t until;
    };
    struct Previous {
        std::string text;
        uint64_t tick;
    };
    std::unordered_map<std::string, std::vector<Entry>> entries;
    std::unordered_map<std::string, Previous> last;

public:
    void set(std::string const& player, std::string const& key, std::string text,
             int priority, int64_t ttl, uint64_t now) {
        auto& items = entries[player];
        auto until = ttl <= 0 ? now : deadline(now, static_cast<uint64_t>(ttl));
        auto it = std::find_if(items.begin(), items.end(), [&](auto const& e) { return e.key == key; });
        if (it == items.end()) items.push_back({key, std::move(text), priority, until});
        else { it->text = std::move(text); it->priority = priority; it->until = until; }
    }

    void clear(std::string const& player, std::string const& key) {
        auto it = entries.find(player);
        if (it == entries.end()) return;
        std::erase_if(it->second, [&](auto const& e) { return e.key == key; });
    }

    void forget(std::string const& player) { entries.erase(player); last.erase(player); }
    void reset() { entries.clear(); last.clear(); }
    size_t players() const { return entries.size(); }

    template <class Online, class Send>
    void flush(uint64_t now, Online&& online, Send&& send) {
        for (auto it = entries.begin(); it != entries.end();) {
            auto const& player = it->first;
            auto& items = it->second;
            std::erase_if(items, [&](auto const& e) { return e.until <= now; });
            if (!online(player) || items.empty()) {
                last.erase(player);
                it = entries.erase(it);
                continue;
            }
            int top = std::numeric_limits<int>::lowest();
            for (auto const& e : items) top = std::max(top, e.priority);
            std::string text;
            bool first = true;
            for (auto const& e : items) {
                if (e.priority != top) continue;
                if (!first) text += " §r§8| ";
                text += e.text;
                first = false;
            }
            auto prev = last.find(player);
            if (prev == last.end() || prev->second.text != text || now - prev->second.tick >= 10) {
                last[player] = {text, now};
                send(player, text);
            }
            ++it;
        }
    }
};

class TickQueue {
    struct Entry { uint64_t due, id; std::function<void()> callback; };
    std::vector<Entry> entries;
    uint64_t sequence = 0;
    uint64_t generation = 0;
public:
    uint64_t after(uint64_t now, uint64_t ticks, std::function<void()> callback) {
        auto id = ++sequence;
        entries.push_back({deadline(now, std::max<uint64_t>(1, ticks)), id, std::move(callback)});
        return id;
    }
    void cancel(uint64_t id) { std::erase_if(entries, [=](auto const& e) { return e.id == id; }); }
    void clear() { entries.clear(); ++generation; }
    void run(uint64_t now) {
        auto batchGeneration = generation;
        std::vector<Entry> due;
        for (auto it = entries.begin(); it != entries.end();) {
            if (it->due <= now) { due.push_back(std::move(*it)); it = entries.erase(it); }
            else ++it;
        }
        // A callback may schedule a new task without invalidating the iteration.
        // Insertion order matches system.runTimeout for equal deadlines.
        for (auto& e : due) {
            if (generation != batchGeneration) break;
            if (e.callback) e.callback();
        }
    }
};

struct ScriptMessage { std::string id, message; };

// Called ONLY from ScriptEventCommand::execute, after Bedrock's parser and permission
// checks. The raw outer command is needed because the 1.0.1 SDK leaves the parsed
// ScriptEventCommand argument fields untyped. Never reinterpret those unknown fields.
inline std::optional<ScriptMessage> scriptMessage(std::string_view input) {
    struct Token { std::string_view text; size_t end; bool quoted; };
    std::vector<Token> tokens;
    size_t at = 0;
    while (at < input.size()) {
        while (at < input.size() && std::isspace(static_cast<unsigned char>(input[at]))) ++at;
        if (at == input.size()) break;
        auto start = at;
        bool quoted = false, quote = false;
        char quoteChar = 0;
        while (at < input.size()) {
            char c = input[at];
            if (quote && c == '\\' && at + 1 < input.size()) { at += 2; continue; }
            if (c == '"' || c == '\'') {
                quoted = true;
                if (!quote) { quote = true; quoteChar = c; }
                else if (c == quoteChar) quote = false;
            }
            if (!quote && std::isspace(static_cast<unsigned char>(c))) break;
            ++at;
        }
        tokens.push_back({input.substr(start, at - start), at, quoted});
    }
    if (tokens.empty()) return std::nullopt;
    auto command = [](std::string_view token) {
        if (!token.empty() && token.front() == '/') token.remove_prefix(1);
        std::string result(token);
        for (auto& c : result) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        return result;
    };
    bool execute = command(tokens[0].text) == "execute";
    for (size_t i = 0; i + 1 < tokens.size(); ++i) {
        if (tokens[i].quoted || command(tokens[i].text) != "scriptevent") continue;
        if (i != 0 && (!execute || tokens[i - 1].quoted || tokens[i - 1].text != "run")) continue;
        if (tokens[i + 1].quoted) return std::nullopt;
        auto start = tokens[i + 1].end;
        while (start < input.size() && std::isspace(static_cast<unsigned char>(input[start]))) ++start;
        return ScriptMessage{std::string(tokens[i + 1].text), std::string(input.substr(start))};
    }
    return std::nullopt;
}

} // namespace panel::core::runtime
