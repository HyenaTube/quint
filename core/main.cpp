// SPDX-License-Identifier: GPL-3.0-or-later
// Program around the core, for the PC and as a console payload. A payload gets no arguments, so
// on the console it uses consoleDir, logs to core.log there and ends when a file named stop appears.
#include <fcntl.h>
#include <signal.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iterator>
#include <thread>

#ifdef __PROSPERO__
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#else
#include <sys/wait.h>
#endif

#include "server.hpp"
#include "sound.hpp"
#ifdef __PROSPERO__
#include "../console/native_sink.hpp"
#endif

static volatile sig_atomic_t stopping = 0;
static void onSignal(int) { stopping = 1; }

static std::int64_t nowMs() {
    timespec t{};
    clock_gettime(CLOCK_MONOTONIC, &t);
    return std::int64_t(t.tv_sec) * 1000 + t.tv_nsec / 1000000;
}

static std::string newToken() {
    unsigned char bytes[24];
    arc4random_buf(bytes, sizeof bytes);
    std::string out;
    char b[3];
    for (const unsigned char c : bytes) { std::snprintf(b, sizeof b, "%02x", c); out += b; }
    return out;
}

// Readable by its owner only; replaced in one step.
static bool writeKeys(const std::string& path, const std::string& text) {
    const std::string tmp = path + ".new";
    unlink(tmp.c_str());
    const int fd = open(tmp.c_str(), O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return false;
    const bool written = write(fd, text.data(), text.size()) == ssize_t(text.size());
    const bool closed = close(fd) == 0;
    if (written && closed && rename(tmp.c_str(), path.c_str()) == 0) return true;
    unlink(tmp.c_str());
    return false;
}

// web/index.html, put in by the assembler.
asm(".section .rodata\n.global addon_page\naddon_page:\n.incbin \"web/index.html\"\n.byte 0\n.previous\n");
extern "C" const char addon_page[];

static mb::Json readJson(const std::string& path) {
    std::ifstream f(path, std::ios::binary);
    const std::string text((std::istreambuf_iterator<char>(f)), {});
    mb::Json j;
    std::string error;
    return mb::Json::parse(text, j, error) ? j : mb::Json();
}
static std::set<std::string> readDisabled(const std::string& path) {
    const mb::Json j = readJson(path);
    std::set<std::string> out;
    if (j.isArray()) for (const auto& id : j.items()) if (id.isString()) out.insert(id.string());
    return out;
}

// Starts an addon program without waiting for it. dir is its argument on the PC; a payload gets none.
static void launch(const std::string& file, const std::string& dir, int delayMs) {
    std::thread([file, dir, delayMs] {
        usleep(unsigned(delayMs) * 1000);
#ifdef __PROSPERO__
        // The loader runs any program sent to its port.
        (void)dir;
        const int from = open(file.c_str(), O_RDONLY);
        const int s = socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_port = htons(9021);
        a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        bool good = s >= 0 && from >= 0 && connect(s, reinterpret_cast<sockaddr*>(&a), sizeof a) == 0;
        std::vector<char> part(1 << 18);
        for (ssize_t got; good && (got = read(from, part.data(), part.size())) != 0;) {
            good = got > 0;
            for (ssize_t at = 0; good && at < got;) { const auto n = send(s, part.data() + at, std::size_t(got - at), 0); if (n <= 0) good = false; else at += n; }
        }
        if (from >= 0) close(from);
        if (s >= 0) { shutdown(s, SHUT_WR); close(s); }
        std::printf("%s %s\n", good ? "started" : "could not start", file.c_str());
        std::fflush(stdout);
#else
        const pid_t child = fork();
        if (child == 0) {
            const int none = open("/dev/null", O_RDWR);
            for (int i = 0; i < 3; ++i) dup2(none, i);
            for (int i = 3; i < 256; ++i) close(i);
            execl(file.c_str(), file.c_str(), dir.c_str(), nullptr);
            _exit(127);
        }
        if (child > 0) waitpid(child, nullptr, 0);
#endif
    }).detach();
}

static int usage() {
    std::fputs("usage: ps5mb-core --data-dir DIR [--port N] [--exit-with-stdin] [--addon-timeout-ms N] [--command-timeout-ms N] [--event-history N] [--check-after-ms N]\n"
               "       ps5mb-core --list-routes\n", stderr);
    return 2;
}

int main(int argc, char** argv) {
    std::string dir;
    long port = 38600, addonTimeout = 30000, commandTimeout = 10000, history = 1024, check = 60000;
    bool exitWithStdin = false;
    for (int i = 1; i < argc; ++i) {
        const std::string a = argv[i];
        auto number = [&](long& out, long min, long max) {
            if (++i >= argc) return false;
            char* end = nullptr;
            out = std::strtol(argv[i], &end, 10);
            return *argv[i] && !*end && out >= min && out <= max;
        };
        bool good = true;
        if (a == "--list-routes") { for (const auto& r : mb::App::routeList()) std::puts(r.c_str()); return 0; }
        else if (a == "--exit-with-stdin") exitWithStdin = true;
        else if (a == "--data-dir") { good = ++i < argc; if (good) dir = argv[i]; }
        else if (a == "--port") good = number(port, 0, 65535);
        else if (a == "--addon-timeout-ms") good = number(addonTimeout, 1, 3600000);
        else if (a == "--command-timeout-ms") good = number(commandTimeout, 1, 3600000);
        else if (a == "--event-history") good = number(history, 1, 100000);
        else if (a == "--check-after-ms") good = number(check, -1, 3600000);
        else good = false;
        if (!good) return usage();
    }
    std::string stopFile;
#ifdef __PROSPERO__
    if (dir.empty()) {
        dir = "/data/quint";
        mkdir(dir.c_str(), 0755);
        // Checked before anything of a running instance is touched.
        stopFile = dir + "/stop";
    }
#endif
    if (dir.empty()) return usage();
    signal(SIGPIPE, SIG_IGN);
    signal(SIGINT, onSignal);
    signal(SIGTERM, onSignal);

    if (mkdir(dir.c_str(), 0700) && errno != EEXIST) { std::fprintf(stderr, "cannot create %s: %s\n", dir.c_str(), std::strerror(errno)); return 1; }
    mb::AppOptions options;
    options.adminKey = newToken();
    options.cardKey = newToken();
    options.nowMs = nowMs;
    options.newToken = newToken;
    options.addonTimeoutMs = addonTimeout;
    options.commandTimeoutMs = commandTimeout;
    options.eventHistory = std::size_t(history);
    options.page = addon_page;
    options.disabled = readDisabled(dir + "/disabled.json");
    options.saveDisabled = [&dir](const std::set<std::string>& ids) {
        mb::Json list = mb::Json::array();
        for (const auto& id : ids) list.push(id);
        return writeKeys(dir + "/disabled.json", list.dump() + "\n");
    };
    options.checkAfterMs = check;
    options.preferences = readJson(dir + "/preferences.json");
    options.savePreferences = [&dir](const mb::Json& p) { return writeKeys(dir + "/preferences.json", p.dump() + "\n"); };
    options.sound = [](const mb::AudioSource& source, const mb::Json& p) {
        mb::SoundLook look;
        for (std::size_t i = 0; i < look.bands.size(); ++i) look.bands[i] = int(p.find("bands")->items()[i].integer());
        look.mono = p.find("mono")->boolean();
        look.boost = int(p.find("boost")->integer());
        return mb::throughSound(source, look);
    };
    const mb::Packages packages(dir, [&dir](const std::string& path, int delayMs) { launch(path, dir, delayMs); });
    options.packages = &packages;
#ifdef __PROSPERO__
    mb::NativeSink sink(dir);
#else
    mb::MockSink sink(nowMs);
#endif
    mb::App app(options, sink);
    mb::Server server(app, nowMs);
    std::string error;
    if (!server.listenLoopback(std::uint16_t(port), error)) { std::fprintf(stderr, "cannot listen on 127.0.0.1:%ld: %s\n", port, error.c_str()); return 1; }

    // The port is ours, so no other instance uses these files.
    if (!stopFile.empty()) {
        unlink(stopFile.c_str());
        const std::string log = dir + "/core.log";
        if (!std::freopen(log.c_str(), "w", stdout) || !std::freopen(log.c_str(), "a", stderr)) return 1;
    }
    mb::Json keys = mb::Json::object();
    keys.set("url", "http://127.0.0.1:" + std::to_string(server.port()));
    keys.set("adminKey", options.adminKey);
    keys.set("cardKey", options.cardKey);
    const std::string file = dir + "/keys.json";
    if (!writeKeys(file, keys.dump() + "\n")) { std::fprintf(stderr, "cannot write %s: %s\n", file.c_str(), std::strerror(errno)); return 1; }
    // Keys stay in the file; only the address is printed.
    std::printf("{\"listening\":\"http://127.0.0.1:%u\"}\n", unsigned(server.port()));
    std::fflush(stdout);

    // Addons that still run from before find the core by themselves within this time.
    const std::int64_t startAt = nowMs() + 4000;
    bool started = false;
    while (!stopping) {
        if (!started && nowMs() >= startAt) { started = true; app.startInstalled(); }
        bool readable = false;
        server.turn(100, exitWithStdin ? 0 : -1, readable);
        if (!stopFile.empty() && access(stopFile.c_str(), F_OK) == 0) { unlink(stopFile.c_str()); break; }
        char skip[256];
        if (readable && read(0, skip, sizeof skip) <= 0) break;
    }
    unlink(file.c_str());
    std::puts("{\"stopped\":true}");
    return 0;
}
