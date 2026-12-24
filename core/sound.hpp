// SPDX-License-Identifier: GPL-3.0-or-later
// The sound settings: equaliser, mono, louder. A little server on 127.0.0.1 stands between the address an addon gives
// and whatever plays it, and hands the song on as WAV, changed on the way. With everything off it is not used at all.
#pragma once
#include <array>
#include <cstddef>
#include <string>
#include <vector>

#include "sink.hpp"

namespace mb {

struct SoundLook {
    std::array<int, 5> bands{};  // dB around 60, 230, 910, 3600 and 14000 Hz
    bool mono = false;
    int boost = 0;               // dB
    bool plain() const { return !mono && !boost && bands == std::array<int, 5>{}; }
};

// Changes samples from -1 to 1. A limiter keeps loud places from cracking; it looks a little ahead, so the first call
// gives fewer frames than it gets, and finish() the rest.
class SoundStage {
public:
    SoundStage(const SoundLook& look, unsigned rate, unsigned channels);
    void put(const float* in, std::size_t frames, std::string& out);  // adds 16-bit samples, little endian
    void finish(std::string& out);

private:
    struct Filter { double b0, b1, b2, a1, a2; std::array<double, 2> x{}, y{}; };
    static constexpr std::size_t Ahead = 96;
    void one(const std::array<double, 2>& in, std::string& out);
    std::vector<Filter> filters_;
    unsigned channels_;
    bool mono_;
    double volume_, back_, gain_ = 1, sum_ = double(Ahead);
    std::array<std::array<double, 2>, Ahead> wait_{};
    std::array<double, Ahead> gains_, lows_;
    std::size_t at_ = 0, skip_ = Ahead - 1, calm_ = Ahead;
};

// The source to play instead. The same one when nothing is to be changed or it cannot be.
AudioSource throughSound(const AudioSource& source, const SoundLook& look);

}  // namespace mb
