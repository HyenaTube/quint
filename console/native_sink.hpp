// SPDX-License-Identifier: GPL-3.0-or-later
// Plays url sources with the console's own media framework, through the worker of console/inject.
// Works in its own thread; every wait has a limit.
#pragma once
#include <condition_variable>
#include <mutex>
#include <thread>

#include "../core/sink.hpp"

namespace mb {

class NativeSink final : public AudioSink {
public:
    explicit NativeSink(std::string dir);
    ~NativeSink() override;  // stops our source and puts the player's mode back
    const char* name() const override { return "native"; }
    bool open(const AudioSource& source, std::string& error) override;
    void close() override;
    void play() override;
    void pause() override;
    void seek(std::int64_t positionMs) override;
    AudioStatus status() override;
    void write(const unsigned char*, std::size_t) override {}

private:
    struct Want {
        std::uint64_t source = 0;  // grows with every open()
        bool open = false, playing = false, again = false;
        std::int64_t seek = -1;
        std::string url, type;
    };
    void run();
    void set(const char* state, std::int64_t positionMs, std::int64_t durationMs, const std::string& error = "");

    const std::string dir_;
    std::mutex lock_;
    std::condition_variable wake_;
    Want want_;
    AudioStatus status_;
    std::int64_t statusAt_ = 0;
    bool quit_ = false, news_ = false;
    std::thread thread_;
};

}  // namespace mb
