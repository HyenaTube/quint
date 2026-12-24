// SPDX-License-Identifier: GPL-3.0-or-later
// The output that is an addon: it is told what to play, and tells what came of it.
#pragma once
#include <algorithm>
#include <functional>

#include "json.hpp"
#include "sink.hpp"

namespace mb {

class RelaySink final : public AudioSink {
public:
    explicit RelaySink(std::function<std::int64_t()> nowMs) : now_(std::move(nowMs)) {}
    const char* name() const override { return "addon"; }
    bool open(const AudioSource& source, std::string& error) override {
        if (source.kind != "url") { error = "this output plays addresses only"; return false; }
        source_ = source;
        ++number_;
        open_ = true;
        playing_ = false;
        status_ = AudioStatus();
        jump_ = 0;
        news_ = true;
        return true;
    }
    void close() override { news_ = news_ || open_; open_ = playing_ = false; status_ = AudioStatus(); }
    void play() override {
        if (status_.state == "ended") { status_.positionMs = jump_ = 0; ++jumps_; }
        if (status_.state != "playing") status_.state = "loading";
        status_.error.clear();
        playing_ = news_ = true;
    }
    void pause() override {
        status_ = status();
        status_.state = "paused";
        status_.error.clear();
        playing_ = false;
        news_ = true;
    }
    void seek(std::int64_t ms) override {
        // It waits at that place already.
        if (open_ && !playing_ && status_.state == "paused" && status_.positionMs == ms && jump_ == ms) return;
        status_.positionMs = jump_ = ms;
        at_ = now_();
        if (status_.state == "ended") status_.state = "paused";
        ++jumps_;
        news_ = true;
    }
    AudioStatus status() override {
        auto s = status_;
        // Between two reports the clock goes on, but not for long: the addon may be gone.
        if (s.state == "playing") s.positionMs += std::min<std::int64_t>(now_() - at_, 3000);
        if (s.durationMs >= 0) s.positionMs = std::min(s.positionMs, s.durationMs);
        return s;
    }
    void write(const unsigned char*, std::size_t) override {}

    // What the addon has to do now. Once after every change.
    bool news(Json& out) {
        if (!news_) return false;
        news_ = false;
        out = wish();
        return true;
    }
    Json wish() const {
        Json j = Json::object();
        j.set("source", number_);
        j.set("open", open_);
        j.set("url", open_ ? Json(source_.url) : Json());
        j.set("mimeType", open_ && !source_.mimeType.empty() ? Json(source_.mimeType) : Json());
        j.set("playing", playing_);
        j.set("jump", jumps_);  // grows with every jump, which goes to:
        j.set("positionMs", jump_);
        return j;
    }
    // What it says about something older is not true any more.
    void report(std::uint64_t source, std::uint64_t jump, AudioStatus s) {
        if (!open_ || source != number_ || jump != jumps_ || (s.state == "playing") > playing_ || (playing_ && s.state == "paused")) return;
        status_ = std::move(s);
        at_ = now_();
        if (status_.state == "ended" || status_.state == "failed") playing_ = false;
    }

private:
    std::function<std::int64_t()> now_;
    AudioSource source_;
    AudioStatus status_;
    std::uint64_t number_ = 0, jumps_ = 0;
    std::int64_t jump_ = 0, at_ = 0;
    bool open_ = false, playing_ = false, news_ = false;
};

}  // namespace mb
