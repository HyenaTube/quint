// SPDX-License-Identifier: GPL-3.0-or-later
// Demo addons: play fixed playlists. Use only the core's API.
//   ps5mb-demo [DIR]     DIR holds keys.json (written by the core) and demo.json:
//     {"addons": [{"id", "name", "playlists": [{"id", "name", "items": [...]}]}]}
//   items are API items with an optional "audioUrl"; without one a song passes in silence.
//   Each addon registers for itself. {"items": [...]} alone is one addon with one playlist.
// Ends when a file named demo-stop appears in DIR.
// Built with -DADDON_ID="\"x\"" it is an addon of the store: it reads addons/x/demo.json and ends
// when it is uninstalled.
#include <thread>

#include "../common/addon.hpp"
using namespace addon;

static List readList(const Json& j, const std::string& id, const std::string& name) {
    List l{id, name, {}, {}};
    const Json* items = j.find("items");
    if (!items || !items->isArray()) return l;
    for (const auto& i : items->items()) {
        const Json* d = i.find("durationMs");
        if (text(i, "id").empty() || !d || !d->isInteger() || d->number() < 1000) continue;
        Json plain = Json::object();
        for (const auto& m : i.members()) if (m.first != "audioUrl") plain.set(m.first, m.second);
        l.items.push_back(std::move(plain));
        l.urls.push_back(text(i, "audioUrl"));
    }
    return l;
}

static std::vector<Service> readServices(const std::string& name) {
    const Json file = readJson(name);
    std::vector<Service> all;
    if (const Json* addons = file.find("addons"); addons && addons->isArray()) {
        for (const auto& a : addons->items()) {
            Service s{text(a, "id"), text(a, "name"), {}, {}, {}, {}, {}};
            if (const Json* lists = a.find("playlists"); lists && lists->isArray())
                for (const auto& l : lists->items())
                    if (auto list = readList(l, text(l, "id"), text(l, "name")); !list.items.empty() && !list.id.empty()) s.lists.push_back(std::move(list));
            if (!s.id.empty() && !s.name.empty() && !s.lists.empty()) all.push_back(std::move(s));
        }
    } else if (auto l = readList(file, "all", "All songs"); !l.items.empty()) all.push_back({"demo", "Demo Addon", {std::move(l)}, {}, {}, {}, {}});
    return all;
}

int main(int argc, char** argv) {
    if (argc > 1) dir = argv[1];
    std::signal(SIGPIPE, SIG_IGN);
#ifdef ADDON_ID
    const std::string home = "addons/" ADDON_ID "/";
    const Installed installed(ADDON_ID);
    const auto stop = [&] { return installed.gone(); };
#else
    const std::string home;
    const auto stop = [] { return access((dir + "/demo-stop").c_str(), F_OK) == 0; };
    unlink((dir + "/demo-stop").c_str());
#endif
#ifdef __PROSPERO__
    if (!std::freopen((dir + "/" + home + "demo.log").c_str(), "w", stdout)) return 1;
#endif
    auto services = readServices(home + "demo.json");
    if (services.empty()) { std::puts("demo.json has no usable items"); return 1; }
    std::vector<std::thread> threads;
    for (auto& s : services) { s.stop = stop; threads.emplace_back([&s] { run(s); }); }
    for (auto& t : threads) t.join();
#ifndef ADDON_ID
    unlink((dir + "/demo-stop").c_str());
#endif
    std::puts("stopped");
}
