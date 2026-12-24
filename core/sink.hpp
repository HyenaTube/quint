// SPDX-License-Identifier: GPL-3.0-or-later
// Where audio goes. On the console: console/native_sink.cpp.
#pragma once
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <string>

namespace mb {

struct AudioSource {
    std::string kind;      // "url" or "pcm"
    std::string url;       // for "url"
    std::string mimeType;  // for "url", may be empty
};

// What the output really does with a "url" source.
struct AudioStatus {
    std::string state = "paused";  // loading, playing, paused, ended, failed
    std::int64_t positionMs = 0;
    std::int64_t durationMs = -1;  // -1: not known (yet)
    std::string error;             // for "failed"
};

// No call may block: an output that needs time works in its own thread and reports through status().
class AudioSink {
public:
    virtual ~AudioSink() = default;
    virtual const char* name() const = 0;
    // Replaces any open source; a url source starts paused at 0. Returns false and fills `error` when it cannot play this.
    virtual bool open(const AudioSource& source, std::string& error) = 0;
    virtual void close() = 0;
    // For url sources.
    virtual void play() = 0;
    virtual void pause() = 0;
    virtual void seek(std::int64_t positionMs) = 0;
    virtual AudioStatus status() = 0;
    // Interleaved S16LE stereo at 48 kHz. `data` need not be aligned.
    virtual void write(const unsigned char* data, std::size_t frames) = 0;
};

// Makes no sound. Url sources follow the clock; "#mock-ms=N" in the address sets their length and
// "#mock-fail" makes them fail. Pcm is discarded at once, which does not pace the sender as a real output does.
class MockSink final : public AudioSink {
public:
    explicit MockSink(std::function<std::int64_t()> nowMs) : now_(std::move(nowMs)) {}
    const char* name() const override { return "mock"; }
    bool open(const AudioSource& source, std::string&) override {
        const auto at = source.url.find("#mock-ms=");
        length_ = at == std::string::npos ? -1 : std::atoll(source.url.c_str() + at + 9);
        fails_ = source.url.find("#mock-fail") != std::string::npos;
        base_ = 0;
        playing_ = false;
        return true;
    }
    void close() override { playing_ = false; }
    void play() override { seek(status().state == "ended" ? 0 : position()); playing_ = true; }
    void pause() override { base_ = position(); playing_ = false; }
    void seek(std::int64_t ms) override { base_ = ms; since_ = now_(); }
    AudioStatus status() override {
        if (fails_ && playing_) return {"failed", 0, -1, "mock failure"};
        const bool ended = length_ >= 0 && position() >= length_;
        return {ended ? "ended" : playing_ ? "playing" : "paused", position(), length_, ""};
    }
    void write(const unsigned char*, std::size_t) override {}

private:
    std::int64_t position() const {
        const auto at = base_ + (playing_ ? now_() - since_ : 0);
        return length_ >= 0 && at > length_ ? length_ : at;
    }
    std::function<std::int64_t()> now_;
    std::int64_t base_ = 0, since_ = 0, length_ = -1;
    bool playing_ = false, fails_ = false;
};

}  // namespace mb
