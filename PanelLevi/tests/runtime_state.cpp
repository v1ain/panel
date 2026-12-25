#include "core/RuntimeState.h"
#include <cassert>
#include <iostream>
#include <string>
#include <vector>

int main() {
    using namespace panel::core::runtime;
    PriorityBars bars;
    std::vector<std::string> sent;
    auto online = [](auto const& p) { return p == "online"; };
    auto send = [&](auto const&, auto const& text) { sent.push_back(text); };
    bars.set("online", "structures", "Structure", 2, 40, 0);
    bars.set("online", "events", "Event", 3, 40, 0);
    bars.set("online", "event2", "Other", 3, 40, 0);
    bars.set("offline", "main", "stale", 5, 40, 0);
    bars.flush(2, online, send);
    assert(sent == std::vector<std::string>{"Event §r§8| Other"});
    assert(bars.players() == 1);
    bars.flush(4, online, send);
    assert(sent.size() == 1); // unchanged text only every ten ticks
    bars.flush(12, online, send);
    assert(sent.size() == 2);
    bars.set("online", "events", "Changed", 3, 40, 12);
    bars.flush(14, online, send);
    assert(sent.back() == "Changed §r§8| Other"); // replacement keeps insertion order
    bars.clear("online", "events");
    bars.flush(16, online, send);
    assert(sent.back() == "Other");
    bars.flush(40, online, send);
    assert(bars.players() == 0); // expiration is absolute and <=, not number of flushes
    auto count = sent.size();
    bars.set("online", "zero", "", 9, 0, 40);
    bars.flush(40, online, send);
    assert(sent.size() == count);
    bars.set("online", "late", "X", 2, 40, 40);
    bars.forget("online");
    assert(bars.players() == 0);
    bars.set("online", "negative", "A", -5, 40, 40);
    bars.set("online", "empty", "", -5, 40, 40);
    bars.flush(42, online, send);
    assert(sent.back() == "A §r§8| ");
    bars.reset();
    TickQueue queue;
    std::vector<int> calls;
    auto cancelled = queue.after(0, 2, [&] { calls.push_back(9); });
    queue.cancel(cancelled);
    queue.after(0, 0, [&] {
        calls.push_back(1);
        queue.after(1, 1, [&] { calls.push_back(3); });
    });
    queue.after(0, 1, [&] { calls.push_back(2); });
    queue.run(0); assert(calls.empty());
    queue.run(1); assert((calls == std::vector<int>{1, 2}));
    queue.run(2); assert((calls == std::vector<int>{1, 2, 3}));
    queue.after(2, 1, [&] { calls.push_back(4); });
    queue.clear(); queue.run(3); assert(calls.size() == 3);
    queue.after(3, 1, [&] { queue.clear(); });
    queue.after(3, 1, [&] { calls.push_back(99); });
    queue.run(4); assert(calls.size() == 3); // shutdown cancels the rest of a due batch
    assert(deadline(UINT64_MAX - 1, 50) == UINT64_MAX);
    auto m = scriptMessage("/scriptevent shop:open shop_1");
    assert(m && m->id == "shop:open" && m->message == "shop_1");
    m = scriptMessage(" execute as @a[name=\"run scriptevent wrong:id\"] at @s run scriptevent cmd:spawn  first  second ");
    assert(m && m->id == "cmd:spawn" && m->message == "first  second ");
    m = scriptMessage("execute as @p run execute in nether run scriptevent ui:open");
    assert(m && m->id == "ui:open" && m->message.empty());
    assert(!scriptMessage("say scriptevent ui:open"));
    assert(!scriptMessage("scriptevent"));
    assert(!scriptMessage("execute as @p run say scriptevent ui:open"));
    assert(!scriptMessage("execute as @p run \"scriptevent\" ui:open"));
    std::cout << "Runtime state: actionbar, scheduler and script-event parsing passed\n";
}
