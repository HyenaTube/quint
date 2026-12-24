// SPDX-License-Identifier: GPL-3.0-or-later
// flac-test FILE.flac: decodes it and compares with the checksum inside the file.
// flac-test URL: serves it as WAV and prints the address, until stdin ends.
#include <fstream>

#include "../addons/common/md5.hpp"
#include "../addons/common/wav.hpp"
using namespace addon;
int main(int, char** argv) {
    const std::string what = argv[1];
    if (what.rfind("http", 0) == 0) {
        std::signal(SIGPIPE, SIG_IGN);
        auto& s = *new WavServer;
        std::puts(s.address(what).c_str());
        std::fflush(stdout);
        std::getchar();
        _exit(0);
    }
    std::ifstream f(what, std::ios::binary);
    Flac d([&](unsigned char* p, std::size_t n) { f.read(reinterpret_cast<char*>(p), std::streamsize(n)); return std::size_t(f.gcount()); });
    if (!d.open()) return std::puts("not a FLAC"), 1;
    std::vector<std::vector<std::int32_t>> b;
    std::uint64_t at = 0, next = 0, holes = 0;
    std::string all;
    while (d.frame(b, at)) {
        if (at != next) ++holes;
        next = at + b[0].size();
        for (std::size_t i = 0; i < b[0].size(); ++i) for (auto& c : b) for (unsigned k = 0; k < (d.bits + 7) / 8; ++k) all += char(c[i] >> (8 * k) & 255);
    }
    const auto sum = md5(all);
    std::printf("%u Hz %u channels %u bits, %llu of %llu samples, %llu holes, checksum %s\n", d.rate, d.channels, d.bits, static_cast<unsigned long long>(next), static_cast<unsigned long long>(d.total), static_cast<unsigned long long>(holes),
        d.md5 == std::string(32, '0') ? "not in the file" : sum == d.md5 ? "right" : "WRONG");
    return next == d.total && !holes && (sum == d.md5 || d.md5 == std::string(32, '0')) ? 0 : 1;
}
