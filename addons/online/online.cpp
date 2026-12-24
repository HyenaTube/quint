// SPDX-License-Identifier: GPL-3.0-or-later
// The online part of the store: does one job for the core and ends. Everything is in src/ (Rust), except the way back
// to the core. It is no addon and does not show up among them.
#include "../common/addon.hpp"
using namespace addon;

extern "C" void quint_online_run(const char* dir, void (*tell)(const char*));

static Api api;

static void tell(const char* text) {
    Json report, out;
    std::string error;
    if (!Json::parse(text, report, error)) return;
    const int r = api.call("PUT", "/v1/online/report", report, out);
    std::printf("%d %.200s\n", r, text);
    std::fflush(stdout);
}

int main(int argc, char** argv) {
    if (argc > 1) dir = argv[1];
    std::signal(SIGPIPE, SIG_IGN);
#ifdef __PROSPERO__
    if (!std::freopen((dir + "/online/helper.log").c_str(), "w", stdout)) return 1;
#endif
    const Json keys = readJson("keys.json");
    const Json *url = keys.find("url"), *key = keys.find("adminKey");
    if (!url || !key) return 1;
    api.port = std::uint16_t(std::atoi(url->string().c_str() + url->string().rfind(':') + 1));
    api.token = key->string();
    quint_online_run(dir.c_str(), tell);
    std::fflush(stdout);
    _exit(0);
}
