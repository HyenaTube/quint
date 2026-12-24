// SPDX-License-Identifier: GPL-3.0-or-later
// Our worker inside SceShellUI (console/inject/voice.h) and the media framework behind it.
// Source layout, mode positions and the order of steps follow librespot-ps5 connectd/modular/ownership
// (GPL-3.0-or-later, see NOTICE), checked on 13.60.
#pragma once
#include <sys/sysctl.h>
#include <sys/types.h>
#include <sys/user.h>
#include <time.h>
#include <unistd.h>

#include <cstdarg>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include <ps5/kernel.h>
#include <ps5/mdbg.h>

#include "inject/voice.h"

extern "C" {
struct AppInfo { std::uint32_t id; std::uint64_t unknown; char title[14], reserved[0x3c]; };
int sceKernelGetAppInfo(pid_t, AppInfo*);
}

namespace mb {

inline std::int64_t clockMs() {
    timespec t{};
    clock_gettime(CLOCK_MONOTONIC, &t);
    return std::int64_t(t.tv_sec) * 1000 + t.tv_nsec / 1000000;
}
__attribute__((format(printf, 1, 2))) inline void say(const char* format, ...) {
    char text[600];
    va_list a;
    va_start(a, format);
    std::vsnprintf(text, sizeof text, format, a);
    va_end(a);
    std::printf("%ld audio: %s\n", long(time(nullptr)), text);
    std::fflush(stdout);
}

struct Mark { std::uint64_t at, hash; };
inline constexpr Mark coreMarks[3] = {{0x9db0, 0x79b34c2f4792ebefULL}, {0x12090, 0x18eb9fdfc8345ca7ULL}, {0x31f00, 0xd9b7cf4792e4ff13ULL}};
inline constexpr Mark serverMarks[3] = {{0x19d00, 0x63903e15aca45ffcULL}, {0x1a320, 0x7ca504a5b3167fd3ULL}, {0x19b70, 0xbfcd38579cace3aaULL}};

enum Function { Add, Load, Play, Pause, Stop, Remove, Time, SetTime, Duration, Playing, Paused, Stopped, Error, SetMode, FunctionCount };
inline constexpr const char* functionNames[FunctionCount] = {"sceMediaFwAddSrc", "sceMediaFwLoad", "sceMediaFwPlay", "sceMediaFwPause", "sceMediaFwStop",
    "sceMediaFwRemoveSrc", "sceMediaFwGetCurrentTime", "sceMediaFwSetCurrentTime", "sceMediaFwGetDuration", "sceMediaFwIsPlaying", "sceMediaFwIsPaused",
    "sceMediaFwIsStopped", "sceMediaFwGetMediaError", "sceMediaFwSetAudioTagFeature"};

struct Look {
    double time = 0, duration = 0;
    bool playing = false, paused = false, stopped = false, ended = false;
    int error = 0, detail = 0;
};

class Menus {
public:
    explicit Menus(std::string dir) : dir_(std::move(dir)) {}
    std::string problem;  // why the last call that returned false did

    // Finds the worker of the running menus. False: not there (yet).
    bool attach() {
        pid_t p = 0;
        unsigned long at = 0, event = 0;
        std::FILE* f = std::fopen((dir_ + "/voice.txt").c_str(), "r");
        const bool read = f && std::fscanf(f, "%d %lx %lx", &p, &at, &event) == 3;
        if (f) std::fclose(f);
        if (!read) return fail("the helper in the menus is not running");
        pid_ = p; voice_ = at; event_ = event;
        std::uint64_t head[2]{}, turns = 0;
        if (!alive() || !peek(pid_, voice_, head, sizeof head)) return fail("the helper in the menus is not running");
        usleep(100000);
        if (!get64(offsetof(voice, turns), turns) || turns == head[1]) return fail("the helper in the menus does not run");
        std::uint32_t media = 0;
        if (kernel_dynlib_handle(pid_, "libSceMediaFrameworkInterface.sprx", &media) || !media) return fail("the menus have no media library yet");
        for (int i = 0; i < FunctionCount; ++i)
            if (!(fn_[i] = std::uint64_t(kernel_dynlib_dlsym(pid_, media, functionNames[i])))) return fail(std::string(functionNames[i]) + " not found");
        app_ = 0;
        core_ = 0;
        return true;
    }
    // Checked before every call: after a restart of the menus the address may belong to something else.
    bool alive() const {
        std::uint64_t magic = 0;
        return pid_ && get64(offsetof(voice, magic), magic) && magic == VOICE_MAGIC;
    }
    void beat() { put64(offsetof(voice, beat), ++beat_); }

    // In the menus' normal mode every source of ours fails with error 4.
    bool ownMode(const std::string& url, const std::string& type) {
        if (!findMode()) {
            if (core_) return false;
            wakePlayer(url, type);
            if (!app_) return fail("the console's music player did not start");
        }
        int feature = -1, mode = -1;
        if (!readMode(feature, mode)) return fail("the music player's mode cannot be read");
        if (!feature) return true;
        // First the way back, for the worker, in case this process ends.
        if (!put64(offsetof(voice, restore_to), std::uint64_t(feature)) || !put64(offsetof(voice, restore), fn_[SetMode])) return fail("the menus cannot be written");
        before_ = feature;
        return setMode(0) || fail("the music player did not change its mode");
    }
    void normalMode() {
        if (before_ < 0) return;
        if (setMode(before_)) { put64(offsetof(voice, restore), 0); before_ = -1; }
        else say("the mode was not put back to %d", before_);
    }
    void forget() { before_ = -1; pid_ = 0; app_ = 0; }  // the menus restarted, with their own values

    // Returns the source number, or -1.
    int add(const std::string& url, const std::string& type) {
        static unsigned char source[0x2980];
        std::memset(source, 0, sizeof source);
        if (url.size() >= 0x1000 || type.size() >= 0x800) { fail("the address is too long"); return -1; }
        std::memcpy(source, url.data(), url.size());
        std::memcpy(source + 0x1000, type.data(), type.size());
        const std::int32_t kind = 2;
        std::memcpy(source + 0x2948, &kind, 4);
        const std::uint64_t callbacks[3] = {event_, 0, 4};
        const std::uintptr_t d = voice_ + offsetof(voice, data);
        std::int32_t id = -1;
        int rc = 0;
        get64(offsetof(voice, events), told_);
        if (!put(d, source, sizeof source) || !put(d + 0x2a00, callbacks, sizeof callbacks) || !put(d + 0x2a40, &id, 4) ||
            !call(rc, Add, d, d + 0x2a00, d + 0x2a40) || !peek(pid_, d + 0x2a40, &id, 4)) { fail("the menus did not answer"); return -1; }
        if (rc || id <= 0) { fail("the player refused the address, code " + std::to_string(rc)); return -1; }
        put64(offsetof(voice, stop), fn_[Stop]);
        put64(offsetof(voice, remove), fn_[Remove]);
        beat();
        put64(offsetof(voice, source), std::uint64_t(id));
        return id;
    }
    bool tell(Function f, int id, double seconds = 0) {
        int rc = 0;
        if (!call(rc, f, std::uint64_t(id), 0, 0, seconds)) return false;
        if (rc) say("%s %d gave %x", functionNames[f], id, unsigned(rc));
        return !rc;
    }
    bool look(int id, Look& l) {
        const std::uintptr_t d = voice_ + offsetof(voice, data) + 0x2f00;
        unsigned char b[48]{};
        int rc[6]{};
        const auto n = std::uint64_t(id);
        if (!put(d, b, sizeof b) || !call(rc[0], Time, n, d) || !call(rc[1], Duration, n, d + 24) || !call(rc[2], Playing, n, d + 8) || !call(rc[3], Paused, n, d + 9) ||
            !call(rc[4], Stopped, n, d + 10) || !call(rc[5], Error, n, d + 16, d + 20) || !peek(pid_, d, b, sizeof b)) return false;
        std::memcpy(&l.time, b, 8);
        std::memcpy(&l.duration, b + 24, 8);
        if (rc[0] || !(l.time >= 0 && l.time < 1e6)) l.time = 0;
        if (rc[1] || !(l.duration > 0 && l.duration < 1e6)) l.duration = 0;
        l.playing = b[8]; l.paused = b[9]; l.stopped = b[10];
        std::memcpy(&l.error, b + 16, 4);
        std::memcpy(&l.detail, b + 20, 4);
        if (rc[5]) l.error = rc[5];
        std::uint64_t count = 0, code[64];
        if (get64(offsetof(voice, events), count) && peek(pid_, voice_ + offsetof(voice, event), code, sizeof code)) {
            if (count - told_ > 64) told_ = count - 64;
            for (; told_ < count; ++told_) {
                const auto c = code[told_ % 64];
                l.ended = l.ended || c == 13;
                if (c != 15 && c != 4 && c > 1) say("source %d event %llu", id, static_cast<unsigned long long>(c));
            }
        }
        return true;
    }
    void drop(int id) {
        tell(Stop, id);
        Look l;
        for (int i = 0; i < 20 && look(id, l) && !l.stopped; ++i) usleep(50000);
        if (tell(Remove, id)) put64(offsetof(voice, source), 0);
    }

private:
    bool fail(std::string text) { problem = std::move(text); return false; }
    static bool peek(pid_t p, std::uintptr_t a, void* to, std::size_t n) { return mdbg_copyout(p, std::intptr_t(a), to, n) == 0; }
    bool get64(std::size_t field, std::uint64_t& v) const { return peek(pid_, voice_ + field, &v, 8); }
    bool put(std::uintptr_t a, const void* p, std::size_t n) { return kernel_proc_copyin(pid_, p, std::intptr_t(a), n) == 0; }
    bool put64(std::size_t field, std::uint64_t v) { return alive() && put(voice_ + field, &v, 8); }

    bool call(int& result, Function f, std::uint64_t a = 0, std::uint64_t b = 0, std::uint64_t c = 0, double real = 0) {
        std::uint64_t asked = 0, answered = 0, r = 0;
        const std::uint64_t w[7] = {fn_[f], a, b, c, 0, 0, 0};
        if (!alive() || !get64(offsetof(voice, asked), asked) || !get64(offsetof(voice, answered), answered) || asked != answered) return false;
        if (!put(voice_ + offsetof(voice, fn), w, sizeof w) || !put(voice_ + offsetof(voice, real), &real, 8) || !put64(offsetof(voice, asked), ++asked)) return false;
        const auto end = clockMs() + 8000;
        for (int i = 1; clockMs() < end; ++i) {
            usleep(3000);
            if (!get64(offsetof(voice, answered), answered)) return false;
            if (answered != asked) { if (i % 100 == 0) beat(); continue; }
            if (!get64(offsetof(voice, ret), r)) return false;
            result = int(r);
            return true;
        }
        say("%s did not return", functionNames[f]);
        return false;
    }

    static std::uintptr_t knownBase(pid_t p, const Mark (&marks)[3]) {
        for (std::uint32_t h = 0; h < 2; ++h) {
            const auto base = std::uintptr_t(kernel_dynlib_mapbase_addr(p, h));
            int same = 0;
            for (const auto& m : marks) {
                unsigned char b[32];
                if (!base || !peek(p, base + m.at, b, sizeof b)) break;
                std::uint64_t v = 14695981039346656037ULL;
                for (const auto c : b) v = (v ^ c) * 1099511628211ULL;
                same += v == m.hash;
            }
            if (same == 3) return base;
        }
        return 0;
    }
    bool readMode(int& feature, int& mode) const {
        unsigned char ready = 0;
        return peek(server_, app_ + 0x54, &feature, 4) && peek(core_, coreBase_ + 0x9c1c0, &ready, 1) && ready && peek(core_, coreBase_ + 0x9c1b0, &mode, 4) &&
               feature >= 0 && feature <= 2 && (mode == 0 || mode == 1);
    }
    bool setMode(int want) {
        int rc = 0, feature = -1, mode = -1;
        if (!call(rc, SetMode, std::uint64_t(want)) || rc) return false;
        for (int i = 0; i < 40; ++i) {
            if (readMode(feature, mode) && feature == want && mode == int(want != 0)) return true;
            usleep(50000);
        }
        return false;
    }
    // Uses the known positions only when the code has the known fingerprints and every value makes sense.
    bool findMode() {
        core_ = server_ = 0;
        app_ = 0;
        int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
        std::size_t n = 0;
        if (sysctl(mib, 4, nullptr, &n, nullptr, 0)) return fail("no process list");
        std::vector<unsigned char> b(n + 0x4000);
        n = b.size();
        if (sysctl(mib, 4, b.data(), &n, nullptr, 0)) return fail("no process list");
        for (std::size_t at = 0; at + sizeof(kinfo_proc) <= n;) {
            kinfo_proc k;
            std::memcpy(&k, b.data() + at, sizeof k);
            if (k.ki_structsize < int(sizeof k)) break;
            if (std::strstr(k.ki_comm, "SystemMusicCore")) core_ = k.ki_pid;
            if (std::strstr(k.ki_comm, "MediaCoreServer")) server_ = k.ki_pid;
            at += std::size_t(k.ki_structsize);
        }
        if (!core_ || !server_) return fail("the console's music player is not running");
        coreBase_ = knownBase(core_, coreMarks);
        const auto serverBase = knownBase(server_, serverMarks);
        std::uintptr_t manager = 0, found = 0;
        AppInfo info{};
        if (!coreBase_ || !serverBase) return fail("this firmware's music player is not known");
        if (sceKernelGetAppInfo(pid_, &info) || !peek(server_, serverBase + 0x1f72e0, &manager, 8)) return fail("no app information");
        int hits = 0;
        for (std::uintptr_t i = 0; i < 20; ++i) {
            std::uintptr_t a = 0;
            std::uint32_t id = 0;
            if (!peek(server_, manager + 0x18 + 16 * i, &a, 8)) return fail("the player's app list cannot be read");
            if (a && peek(server_, a, &id, 4) && id == info.id) { found = a; ++hits; }
        }
        if (hits != 1) return fail("the menus are not in the player's app list");
        app_ = found;
        int feature = -1, mode = -1;
        if (readMode(feature, mode) && mode == int(feature != 0)) return true;
        app_ = 0;
        return fail("the music player's mode does not add up");
    }
    // After a cold start the player process does not exist until something is loaded.
    void wakePlayer(const std::string& url, const std::string& type) {
        say("waking the console's music player");
        const int id = add(url, type);
        if (id < 0) return;
        tell(Load, id);
        for (int i = 0; i < 24 && !findMode(); ++i) { usleep(250000); beat(); }
        drop(id);
    }

    const std::string dir_;
    pid_t pid_ = 0, core_ = 0, server_ = 0;
    std::uintptr_t voice_ = 0, event_ = 0, coreBase_ = 0, app_ = 0;
    std::uint64_t fn_[FunctionCount]{}, beat_ = 0, told_ = 0;
    int before_ = -1;  // the mode to put back, -1: nothing changed
};

}  // namespace mb
