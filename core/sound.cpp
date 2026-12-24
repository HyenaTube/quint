// SPDX-License-Identifier: GPL-3.0-or-later
#include "sound.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <thread>

#include "../addons/common/wav.hpp"

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wconversion"
#pragma GCC diagnostic ignored "-Wsign-conversion"
#pragma GCC diagnostic ignored "-Wshadow"
#define DR_MP3_NO_STDIO
#define DR_MP3_IMPLEMENTATION
#include "third_party/dr_mp3.h"
#pragma GCC diagnostic pop

namespace mb {
namespace {
constexpr double pi = 3.14159265358979;
constexpr double top = 32700.0 / 32768;
}

/* ---- what happens to the samples ---- */

SoundStage::SoundStage(const SoundLook& look, unsigned rate, unsigned channels)
    : channels_(std::clamp(channels, 1u, 2u)), mono_(look.mono && channels == 2), volume_(std::pow(10, look.boost / 20.0)), back_(1 - std::exp(-1 / (0.25 * rate))) {
    gains_.fill(1);
    lows_.fill(1);
    // Shelves at both ends and bells between them, after the Audio EQ Cookbook by Robert Bristow-Johnson.
    constexpr std::array<double, 5> places{105, 230, 910, 3600, 8000};
    for (std::size_t i = 0; i < places.size(); ++i) {
        if (!look.bands[i] || places[i] > rate * 0.45) continue;
        const double a = std::pow(10, look.bands[i] / 40.0), w = 2 * pi * places[i] / rate, c = std::cos(w), s = std::sin(w);
        double b0, b1, b2, a0, a1, a2;
        if (i == 0 || i == 4) {
            const double k = 2 * std::sqrt(a) * s / 2 * std::sqrt(2.0), way = i ? -1 : 1;  // way: the high shelf is the low one mirrored
            b0 = a * ((a + 1) - way * (a - 1) * c + k);
            b1 = way * 2 * a * ((a - 1) - way * (a + 1) * c);
            b2 = a * ((a + 1) - way * (a - 1) * c - k);
            a0 = (a + 1) + way * (a - 1) * c + k;
            a1 = way * -2 * ((a - 1) + way * (a + 1) * c);
            a2 = (a + 1) + way * (a - 1) * c - k;
        } else {
            const double k = s / (2 * 0.8);
            b0 = 1 + k * a; b1 = -2 * c; b2 = 1 - k * a;
            a0 = 1 + k / a; a1 = -2 * c; a2 = 1 - k / a;
        }
        filters_.push_back({b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0});
    }
}

void SoundStage::one(const std::array<double, 2>& in, std::string& out) {
    auto v = in;
    if (mono_) v[0] = v[1] = (v[0] + v[1]) / 2;
    double peak = 0;
    for (unsigned c = 0; c < channels_; ++c) {
        double x = v[c];
        for (auto& f : filters_) {
            const double y = f.b0 * x + f.x[c];
            f.x[c] = f.b1 * x - f.a1 * y + f.y[c];
            f.y[c] = f.b2 * x - f.a2 * y + 1e-20;  // never quite zero: that would be slow
            x = y;
        }
        v[c] = x * volume_;
        peak = std::max(peak, std::abs(v[c]));
    }
    // The lowest gain of the time ahead, then the mean of those: it is down before the loud place comes.
    gain_ = std::min(peak > top ? top / peak : 1.0, gain_ + (1 - gain_) * back_);
    if (gain_ > 0.99999) gain_ = 1;
    calm_ = gain_ < 1 ? 0 : calm_ + 1;
    wait_[at_] = v;
    gains_[at_] = gain_;
    sum_ -= lows_[at_];
    lows_[at_] = calm_ >= Ahead ? 1 : *std::min_element(gains_.begin(), gains_.end());
    sum_ += lows_[at_];
    at_ = (at_ + 1) % Ahead;
    if (skip_) { --skip_; return; }
    const double g = std::min(1.0, sum_ / double(Ahead));
    for (unsigned c = 0; c < channels_; ++c) {
        const long s = std::lround(std::clamp(wait_[at_][c] * g * 32768, -32768.0, 32767.0));
        out += char(s & 255);
        out += char(s >> 8 & 255);
    }
}

void SoundStage::put(const float* in, std::size_t frames, std::string& out) {
    for (std::size_t i = 0; i < frames; ++i) one({in[i * channels_], in[i * channels_ + channels_ - 1]}, out);
}
void SoundStage::finish(std::string& out) { for (std::size_t i = 0; i + 1 < Ahead; ++i) one({0, 0}, out); }

/* ---- the server ---- */

namespace {

using addon::Download;

struct Song {
    std::string url;
    SoundLook look;
    // Known after the first look at it:
    enum { New, Wav, Mp3 } kind = New;
    unsigned rate = 0, channels = 0, bits = 16;
    std::uint64_t begin = 0, bytes = 0, frames = 0;  // where the sound is in the file, and how long it is
    bool live = false;
    std::vector<unsigned char> places;               // of an MP3 with a changing bit rate: a hundred places in it
};

std::size_t fill(Download& d, void* to, std::size_t n) {
    std::size_t at = 0;
    while (at < n) { const auto r = d.read(static_cast<unsigned char*>(to) + at, n - at); if (!r) break; at += r; }
    return at;
}
std::uint32_t big(const unsigned char* p) { return std::uint32_t(p[0]) << 24 | std::uint32_t(p[1]) << 16 | std::uint32_t(p[2]) << 8 | p[3]; }

struct Frame { unsigned size = 0, samples = 0, rate = 0, channels = 0, bitrate = 0, side = 0; };
// The header of one MP3 frame; size 0: it is none.
Frame frameAt(const unsigned char* p) {
    static const unsigned one[] = {0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0}, two[] = {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}, rates[] = {44100, 48000, 32000, 0};
    const unsigned version = p[1] >> 3 & 3, r = rates[p[2] >> 2 & 3], bits = (version == 3 ? one : two)[p[2] >> 4];
    if (p[0] != 255 || (p[1] & 0xE0) != 0xE0 || (p[1] >> 1 & 3) != 1 || version == 1 || !r || !bits) return {};
    Frame f;
    f.rate = version == 3 ? r : version == 2 ? r / 2 : r / 4;
    f.samples = version == 3 ? 1152 : 576;
    f.bitrate = bits;
    f.channels = p[3] >> 6 == 3 ? 1 : 2;
    f.side = version == 3 ? (f.channels == 1 ? 17 : 32) : (f.channels == 1 ? 9 : 17);
    f.size = f.samples / 8 * bits * 1000 / f.rate + (p[2] >> 1 & 1);
    return f;
}

// How long an MP3 is: from the note in its first frame, else from the bit rate, else by counting.
bool lookMp3(Song& s, std::uint64_t size) {
    Download d(s.url, s.begin);
    std::vector<unsigned char> b(size ? std::size_t(std::min<std::uint64_t>(size - s.begin, 1 << 16)) : 1 << 14);
    b.resize(fill(d, b.data(), b.size()));
    std::size_t at = 0;
    Frame f;
    for (; at + 4 < b.size(); ++at) if (f = frameAt(&b[at]); f.size && (at + f.size + 4 > b.size() || frameAt(&b[at + f.size]).rate == f.rate)) break;
    if (at + 4 >= b.size() || !f.size) return false;
    s.rate = f.rate;
    s.channels = f.channels;
    s.begin += at;
    if (!size) { s.live = true; return true; }
    s.bytes = size - s.begin;
    const unsigned char* tag = &b[at] + 4 + f.side;
    if (at + 4 + f.side + 120 < b.size() && (!std::memcmp(tag, "Xing", 4) || !std::memcmp(tag, "Info", 4)) && tag[7] & 1) {
        const bool sized = tag[7] & 2;
        s.frames = std::uint64_t(big(tag + 8)) * f.samples;
        if (sized && big(tag + 12) > 0 && big(tag + 12) <= s.bytes) s.bytes = big(tag + 12);
        if (tag[7] & 4) s.places.assign(tag + (sized ? 16 : 12), tag + (sized ? 116 : 112));
        if (s.frames) return true;
    }
    std::uint64_t count = 0;
    bool even = true;
    // `b` always starts at a frame here.
    b.erase(b.begin(), b.begin() + std::ptrdiff_t(at));
    for (std::uint64_t seen = 0;;) {
        std::size_t p = 0;
        while (p + 4 <= b.size()) {
            const Frame g = frameAt(&b[p]);
            if (!g.size) { ++p; continue; }
            even = even && g.bitrate == f.bitrate;
            ++count;
            p += g.size;
        }
        if (even && !seen && count > 1) { s.frames = std::uint64_t(double(s.bytes) * 8 / (f.bitrate * 1000.0) * f.rate); return true; }
        seen += b.size();
        // The next frame starts a little after what was read.
        const std::size_t over = p > b.size() ? p - b.size() : 0, kept = p < b.size() ? b.size() - p : 0;
        std::vector<unsigned char> next(b.end() - std::ptrdiff_t(kept), b.end()), more(1 << 16);
        if (over && fill(d, more.data(), over) != over) break;
        more.resize(fill(d, more.data(), more.size()));
        if (more.empty()) break;
        next.insert(next.end(), more.begin(), more.end());
        b = std::move(next);
    }
    s.frames = count * f.samples;
    return s.frames > 0;
}

// Reads what the song is. For a WAV `d` stands at the first sample afterwards.
bool look(Song& s, Download& d) {
    unsigned char b[40];
    if (fill(d, b, 12) != 12) return false;
    if (std::memcmp(b, "RIFF", 4) || std::memcmp(b + 8, "WAVE", 4)) {
        s.kind = Song::Mp3;
        if (!std::memcmp(b, "ID3", 3)) s.begin = 10 + (std::uint64_t(b[6] & 127) << 21 | std::uint64_t(b[7] & 127) << 14 | std::uint64_t(b[8] & 127) << 7 | (b[9] & 127)) + (b[5] & 16 ? 10 : 0);
        return (!d.size || s.begin < d.size) && lookMp3(s, d.size);
    }
    s.kind = Song::Wav;
    const auto u16 = [&](int i) { return unsigned(b[i] | b[i + 1] << 8); };
    const auto u32 = [&](int i) { return std::uint64_t(u16(i)) | std::uint64_t(u16(i + 2)) << 16; };
    for (s.begin = 12;;) {
        if (fill(d, b, 8) != 8) return false;
        s.begin += 8;
        const auto size = u32(4);
        if (!std::memcmp(b, "data", 4)) { s.bytes = size; break; }
        const bool format = !std::memcmp(b, "fmt ", 4);
        if (size > 1u << 20 || (format && size < 16)) return false;
        std::vector<unsigned char> chunk(std::size_t(size + (size & 1)));
        if (fill(d, chunk.data(), chunk.size()) != chunk.size()) return false;
        s.begin += chunk.size();
        if (!format) continue;
        std::memcpy(b, chunk.data(), 16);
        s.channels = u16(2);
        s.rate = unsigned(u32(4));
        s.bits = u16(14);
        if ((u16(0) != 1 && u16(0) != 0xFFFE) || (s.bits != 16 && s.bits != 24) || !s.channels || s.channels > 2 || s.rate < 8000 || s.rate > 192000) return false;
    }
    if (!s.rate) return false;
    if (d.size > s.begin) s.bytes = std::min(s.bytes, d.size - s.begin);
    s.frames = s.bytes / (s.channels * s.bits / 8);
    return s.frames > 0;
}

bool give(int to, const void* data, std::size_t n) {
    for (std::size_t at = 0; at < n;) { const auto r = send(to, static_cast<const char*>(data) + at, n - at, 0); if (r <= 0) return false; at += std::size_t(r); }
    return true;
}

class SoundServer {
public:
    SoundServer() {
        listener_ = socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        socklen_t size = sizeof a;
        if (listener_ < 0 || bind(listener_, reinterpret_cast<sockaddr*>(&a), sizeof a) || listen(listener_, 8) || getsockname(listener_, reinterpret_cast<sockaddr*>(&a), &size)) { std::puts("no server for the sound settings"); return; }
        port_ = ntohs(a.sin_port);
        std::thread([this] { for (;;) { const int s = accept(listener_, nullptr, nullptr); if (s < 0) addon::nap(200); else std::thread([this, s] { serve(s); close(s); }).detach(); } }).detach();
    }
    std::string address(const std::string& url, const SoundLook& how) {
        if (!port_) return "";
        std::lock_guard g(lock_);
        const unsigned n = ++count_;
        songs_[n].url = url;
        songs_[n].look = how;
        while (songs_.size() > 4) songs_.erase(songs_.begin());
        return "http://127.0.0.1:" + std::to_string(port_) + "/" + std::to_string(n) + ".wav";
    }

private:
    void serve(int s) {
        // While paused the player does not read, for hours if it has to.
        const timeval limit{6 * 3600, 0};
        setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit);
        std::string q;
        char part[2048];
        while (q.find("\r\n\r\n") == std::string::npos && q.size() < 8192) { const auto n = recv(s, part, sizeof part, 0); if (n <= 0) return; q.append(part, std::size_t(n)); }
        const unsigned number = unsigned(std::strtoul(q.c_str() + std::min(q.size(), q.find('/') + 1), nullptr, 10));
        Song song;
        { std::lock_guard g(lock_); if (const auto it = songs_.find(number); it != songs_.end()) song = it->second; }
        std::shared_ptr<Download> d;
        if (!song.url.empty() && song.kind == Song::New) {
            d = std::make_shared<Download>(song.url);
            if (look(song, *d)) { std::lock_guard g(lock_); if (const auto it = songs_.find(number); it != songs_.end()) it->second = song; }
            else { std::puts("the sound settings cannot be used for this song"); song.url.clear(); }
        }
        if (song.url.empty()) { const char* no = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"; give(s, no, std::strlen(no)); return; }

        const unsigned step = song.channels * 2;
        const std::uint64_t most = 0xFFFFFF00u / step, data = (song.live ? most : std::min(song.frames, most)) * step, size = data + 44;
        const auto r = addon::lower(q).find("\r\nrange: bytes=");
        const bool ranged = r != std::string::npos;
        const std::uint64_t first = ranged ? std::strtoull(q.c_str() + r + 15, nullptr, 10) : 0;
        std::string head = first >= size ? "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + std::to_string(size) + "\r\nContent-Length: 0\r\n" :
            std::string(ranged ? "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes " + std::to_string(first) + "-" + std::to_string(size - 1) + "/" + std::to_string(size) + "\r\n" : "HTTP/1.1 200 OK\r\n") +
            "Content-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Length: " + std::to_string(size - first) + "\r\n";
        head += "Connection: close\r\n\r\n";
        if (!give(s, head.data(), head.size()) || first >= size || q.rfind("HEAD ", 0) == 0) return;
        std::string start = "RIFF";
        const auto number4 = [&](std::uint64_t v, int n) { for (int i = 0; i < n; ++i) start += char(v >> (8 * i) & 255); };
        number4(data + 36, 4); start += "WAVEfmt "; number4(16, 4); number4(1, 2); number4(song.channels, 2); number4(song.rate, 4); number4(song.rate * step, 4); number4(step, 2); number4(16, 2); start += "data"; number4(data, 4);
        if (first < 44 && !give(s, start.data() + first, 44 - std::size_t(first))) return;

        const std::uint64_t skip = first > 44 ? first - 44 : 0, target = skip / step;
        std::uint64_t left = data - skip;
        std::size_t odd = std::size_t(skip % step);
        SoundStage stage(song.look, song.rate, song.channels);
        std::string out;
        const auto flush = [&] {
            const std::size_t cut = std::min(odd, out.size());
            odd -= cut;
            const std::size_t n = std::size_t(std::min<std::uint64_t>(out.size() - cut, left));
            const bool good = give(s, out.data() + cut, n);
            left -= n;
            out.clear();
            return good && left;
        };
        if (song.kind == Song::Wav) {
            const unsigned one = song.bits / 8, frame = one * song.channels;
            if (!d || target) d = std::make_shared<Download>(song.url, song.begin + target * frame);
            std::vector<unsigned char> in(16384 / frame * frame);
            std::vector<float> samples(in.size() / one);
            std::uint64_t rest = (song.frames - target) * frame;
            // Whatever is there goes on at once: live sound comes in small pieces.
            for (std::size_t have = 0; rest;) {
                const auto n = d->read(&in[have], std::size_t(std::min<std::uint64_t>(in.size() - have, rest)));
                if (!n) break;
                have += n;
                rest -= n;
                const std::size_t frames = have / frame;
                for (std::size_t i = 0; i < frames * song.channels; ++i) {
                    const unsigned char* p = &in[i * one];
                    samples[i] = one == 2 ? float(std::int16_t(p[0] | p[1] << 8)) / 32768.0f : float(std::int32_t(std::uint32_t(p[0]) << 8 | std::uint32_t(p[1]) << 16 | std::uint32_t(p[2]) << 24)) / 2147483648.0f;
                }
                stage.put(samples.data(), frames, out);
                have -= frames * frame;
                std::memmove(in.data(), in.data() + frames * frame, have);
                if (!flush()) return;
            }
        } else {
            std::uint64_t at = song.begin;
            if (target && !song.live) {
                const double share = double(target) / double(song.frames), p = share * 100;
                const auto i = std::min<std::size_t>(99, std::size_t(p));
                const double place = song.places.size() == 100 ? (song.places[i] + ((i < 99 ? song.places[i + 1] : 256) - song.places[i]) * (p - double(i))) / 256 : share;
                at += std::uint64_t(place * double(song.bytes));
            }
            Download file(song.url, at);
            const auto decoder = std::make_unique<drmp3>();
            if (drmp3_init(decoder.get(), [](void* f, void* to, std::size_t n) { return fill(*static_cast<Download*>(f), to, n); }, nullptr, nullptr, nullptr, &file, nullptr)) {
                std::vector<float> samples(1152 * 2);
                while (decoder->channels == song.channels) {
                    const auto n = std::size_t(drmp3_read_pcm_frames_f32(decoder.get(), 1152, samples.data()));
                    if (!n) break;
                    stage.put(samples.data(), n, out);
                    if (!flush()) { drmp3_uninit(decoder.get()); return; }
                }
                drmp3_uninit(decoder.get());
            }
        }
        if (song.live) return;
        stage.finish(out);
        if (!flush()) return;
        // The announced length was a little more than there is.
        out.assign(65536, '\0');
        while (left) { const auto n = std::size_t(std::min<std::uint64_t>(left, out.size())); if (!give(s, out.data(), n)) return; left -= n; }
    }

    int listener_ = -1;
    std::uint16_t port_ = 0;
    std::mutex lock_;
    std::map<unsigned, Song> songs_;
    unsigned count_ = 0;
};

}  // namespace

AudioSource throughSound(const AudioSource& source, const SoundLook& look) {
    const std::string type = addon::lower(source.mimeType);
    const auto has = [&](const char* t) { return type.find(t) != std::string::npos; };
    if (look.plain() || source.kind != "url" || addon::lower(source.url.substr(0, 7)) != "http://" || !(type.empty() || has("wav") || has("mpeg") || has("mp3"))) return source;
    static SoundServer& server = *new SoundServer;  // its threads outlive main
    AudioSource out = source;
    if (out.url = server.address(source.url, look); out.url.empty()) return source;
    out.mimeType = "audio/wav";
    return out;
}

}  // namespace mb
