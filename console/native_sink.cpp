// SPDX-License-Identifier: GPL-3.0-or-later
#include "native_sink.hpp"

#include <cctype>
#include <chrono>

#include "menus.hpp"

namespace mb {

static std::int64_t toMs(double seconds) { return std::int64_t(seconds * 1000); }

NativeSink::NativeSink(std::string dir) : dir_(std::move(dir)), thread_([this] { run(); }) {}
NativeSink::~NativeSink() {
    { std::lock_guard g(lock_); quit_ = news_ = true; }
    wake_.notify_one();
    thread_.join();
}

bool NativeSink::open(const AudioSource& source, std::string& error) {
    if (source.kind != "url") { error = "this output plays addresses only so far"; return false; }
    bool plain = !source.mimeType.empty();
    for (const char c : source.mimeType) plain = plain && (std::isalnum(static_cast<unsigned char>(c)) || std::strchr("/.+-", c));
    std::lock_guard g(lock_);
    Want w;
    w.source = want_.source + 1;
    w.open = true;
    w.url = source.url;
    w.type = (plain ? source.mimeType : std::string("audio/mpeg")) + ";corename=\"SystemMusicCore\";titleid=\"NPXS40087\";trackindex=0;";
    want_ = std::move(w);
    status_ = AudioStatus();
    news_ = true;
    wake_.notify_one();
    return true;
}

void NativeSink::close() {
    std::lock_guard g(lock_);
    want_.open = want_.playing = false;
    news_ = true;
    wake_.notify_one();
}

void NativeSink::play() {
    std::lock_guard g(lock_);
    want_.playing = want_.again = news_ = true;
    if (status_.state == "ended") status_.positionMs = 0;
    if (status_.state != "playing") status_.state = "loading";
    status_.error.clear();
    wake_.notify_one();
}

void NativeSink::pause() {
    std::lock_guard g(lock_);
    if (status_.state == "playing") status_.positionMs += clockMs() - statusAt_;
    status_.state = "paused";
    status_.error.clear();
    want_.playing = false;
    news_ = true;
    wake_.notify_one();
}

void NativeSink::seek(std::int64_t positionMs) {
    std::lock_guard g(lock_);
    want_.seek = status_.positionMs = positionMs;
    statusAt_ = clockMs();
    if (status_.state == "ended") status_.state = "paused";
    news_ = true;
    wake_.notify_one();
}

AudioStatus NativeSink::status() {
    std::lock_guard g(lock_);
    auto s = status_;
    if (s.state == "playing") s.positionMs += clockMs() - statusAt_;
    if (s.durationMs >= 0 && s.positionMs > s.durationMs) s.positionMs = s.durationMs;
    return s;
}

// Only for the thread. When there are newer wishes, what it saw is outdated already.
void NativeSink::set(const char* state, std::int64_t positionMs, std::int64_t durationMs, const std::string& error) {
    std::lock_guard g(lock_);
    if (news_) return;
    if (status_.state != state)
        say("%s at %lld ms of %lld%s%s", state, static_cast<long long>(positionMs), static_cast<long long>(durationMs), error.empty() ? "" : ": ", error.c_str());
    status_ = {state, positionMs, durationMs, error};
    statusAt_ = clockMs();
}

void NativeSink::run() {
    Menus menus(dir_);
    std::uint64_t source = 0;  // the open() that `id` belongs to
    int id = -1;               // our source in the player, or -1
    bool attached = false;
    bool started = false;      // the player was told to play
    bool heard = false;        // and has done so
    bool over = false;         // ended or failed: wait for the next wish
    std::int64_t resume = 0, seekTo = -1, position = 0, length = -1, since = 0, quietSince = 0;

    const auto drop = [&] {
        if (id > 0) menus.drop(id);
        id = -1;
        started = heard = false;
    };
    const auto finish = [&](const char* state, const std::string& error) {
        drop();
        if (*state == 'f') menus.normalMode();
        over = true;
        set(state, *state == 'e' && length > 0 ? length : position, length, error);
    };

    for (;;) {
        Want w;
        bool quit;
        {
            std::unique_lock g(lock_);
            wake_.wait_for(g, std::chrono::milliseconds(200), [this] { return news_; });
            w = want_;
            want_.seek = -1;
            want_.again = false;
            quit = quit_;
            news_ = false;
        }
        if (attached && !menus.alive()) {
            say("the menus restarted");
            id = -1;
            attached = started = heard = false;
            menus.forget();
            resume = position;
            since = clockMs();
        }
        if (w.source != source || !w.open || quit) {
            drop();
            if (!w.open || quit) menus.normalMode();
            if (quit) return;
            source = w.source;
            resume = position = 0;
            seekTo = length = -1;
            over = false;
            since = clockMs();
            if (!w.open) continue;
        }
        if (w.again) {
            if (over) { resume = position = 0; since = clockMs(); }
            over = false;
        }
        if (w.seek >= 0) { if (id > 0) seekTo = w.seek; else resume = position = w.seek; }
        if (over) continue;

        if (id < 0) {
            if (!w.playing) continue;
            if (!attached && !(attached = menus.attach())) {  // the menus may be starting
                if (clockMs() - since > 40000) finish("failed", menus.problem);
                else usleep(800000);
                continue;
            }
            if (!menus.ownMode(w.url, w.type) || (id = menus.add(w.url, w.type)) < 0) { finish("failed", menus.problem); continue; }
            say("source %d", id);
            seekTo = resume > 0 ? resume : -1;
        }
        if (w.playing != started) {
            menus.tell(w.playing ? Play : Pause, id);
            started = w.playing;
            since = quietSince = clockMs();
        }
        menus.beat();
        Look l;
        if (!menus.look(id, l)) { usleep(200000); continue; }  // alive() decides next time
        if (l.duration > 0) length = toMs(l.duration);
        if (l.error) { finish("failed", "the player gave error " + std::to_string(l.error) + "/" + std::to_string(l.detail)); continue; }
        if (seekTo >= 0) {
            if (length > 0) {
                menus.tell(SetTime, id, double(seekTo) / 1000);
                position = seekTo;
                seekTo = -1;
                since = clockMs();
                continue;
            }
        } else if (length > 0 && (l.playing || l.paused)) position = toMs(l.time);

        if (started && (l.ended || (heard && l.stopped))) finish("ended", "");
        else if (l.playing) {
            heard = true;
            quietSince = clockMs();
            if (started) set("playing", position, length);
        } else if (!started) {
            // Not kept for long: the console's own songs need the player in its normal mode.
            if (clockMs() - quietSince > 3000) { resume = position; drop(); menus.normalMode(); }
        } else if (heard && l.paused && clockMs() - quietSince > 1500) {
            say("paused by the console");
            { std::lock_guard g(lock_); if (!news_) want_.playing = false; }
            started = false;
            quietSince = clockMs();
            set("paused", position, length);
        } else if (!heard && clockMs() - since > 20000) finish("failed", "nothing played within 20 seconds");
        else set("loading", position, length);
    }
}

}  // namespace mb
