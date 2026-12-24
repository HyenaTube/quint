// SPDX-License-Identifier: GPL-3.0-or-later
#include <cstdio>

#include <algorithm>
#include <cmath>

#include "../server.hpp"
#include "../sound.hpp"
using namespace mb;

static int failures = 0, checks = 0;
#define CHECK(x) do { ++checks; if (!(x)) { ++failures; std::printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #x); } } while (0)

static std::string round(const char* text) { Json j; std::string e; return Json::parse(text, j, e) ? j.dump() : "!"; }

static void json() {
    CHECK(round(" {\"a\" : [1, -2.5, true, null, \"x\\n\\u00e9\\ud83d\\ude00\"]} ") == "{\"a\":[1,-2.5,true,null,\"x\\n\xc3\xa9\xf0\x9f\x98\x80\"]}");
    CHECK(round("9007199254740991") == "9007199254740991");
    CHECK(round("[]") == "[]");
    for (const char* bad : {"", "{", "[1,]", "{\"a\":1,}", "{a:1}", "01", "1.", "+1", "NaN", "1e999", "\"\\x\"", "\"a\nb\"", "\"\\ud800\"", "\"\\udc00\"",
                            "nul", "1 2", "{\"a\":1,\"a\":2}", "\"\xff\"", "\"\xc0\xaf\"", "\"\xed\xa0\x80\"", "'a'"}) CHECK(round(bad) == "!");
    CHECK(round((std::string(30, '[') + std::string(30, ']')).c_str()) != "!");
    CHECK(round((std::string(40, '[') + std::string(40, ']')).c_str()) == "!");
    CHECK(round(std::string(100000, '[').c_str()) == "!");
}

static void crypto() {
    CHECK(base64(sha1("dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11")) == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");  // RFC 6455
    CHECK(base64("") == ""); CHECK(base64("f") == "Zg=="); CHECK(base64("fo") == "Zm8="); CHECK(base64("foo") == "Zm9v");
}

struct Fixture {
    std::int64_t now = 1000;
    int tokens = 0;
    MockSink sink{[this] { return now; }};
    App app;
    static AppOptions options(Fixture* f) {
        AppOptions o;
        o.adminKey = "admin"; o.cardKey = "card";
        o.nowMs = [f] { return f->now; };
        o.newToken = [f] { return "t" + std::to_string(++f->tokens); };
        o.eventHistory = 10;
        return o;
    }
    Fixture() : app(options(this), sink) {}
    Response call(const char* token, const char* method, const char* path, const char* body = "") {
        Request q;
        q.token = token; q.method = method; q.path = path; q.body = body;
        return app.handle(q);
    }
};

static void audio() {
    Fixture f;
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"a\",\"name\":\"A\",\"capabilities\":[\"audio.url\"]}").status == 201);
    CHECK(f.call("t1", "POST", "/v1/addons/a/activate").status == 200);
    const auto put = [&](const char* path, const char* body) { return f.call("t1", "PUT", path, body).status; };
    const auto is = [&](const char* state, double at) {
        const Json j = f.call("card", "GET", "/v1/state").body;
        return j.find("audio")->find("state")->string() == state && j.find("audio")->find("positionMs")->number() == at;
    };
    CHECK(put("/v1/audio/playback", "{\"playing\":true}") == 409);
    CHECK(put("/v1/audio/source", "{\"kind\":\"url\",\"url\":\"http://x/a#mock-ms=5000\"}") == 204);
    CHECK(put("/v1/audio/playback", "{\"positionMs\":1}") == 422);
    CHECK(is("paused", 0));
    CHECK(put("/v1/audio/playback", "{\"playing\":true}") == 204);
    f.app.tick();
    const auto seq = f.app.lastSeq();
    f.app.tick();
    CHECK(f.app.lastSeq() == seq);
    f.now += 1500; CHECK(is("playing", 1500));
    CHECK(put("/v1/audio/playback", "{\"playing\":false}") == 204);
    f.now += 1500; CHECK(is("paused", 1500));
    CHECK(put("/v1/audio/playback", "{\"playing\":true,\"positionMs\":4000}") == 204);
    f.app.tick();
    f.now += 5000;
    const auto before = f.app.lastSeq();
    f.app.tick();
    CHECK(f.app.lastSeq() == before + 1 && is("ended", 5000));
    CHECK(put("/v1/audio/source", "{\"kind\":\"url\",\"url\":\"http://x/b#mock-fail\"}") == 204);
    CHECK(put("/v1/audio/playback", "{\"playing\":true}") == 204);
    CHECK(is("failed", 0) && f.call("card", "GET", "/v1/state").body.find("audio")->find("error")->string() == "mock failure");
    CHECK(f.call("card", "PUT", "/v1/audio/playback", "{\"playing\":true}").status == 403);
}

// An addon as the output.
static void output() {
    Fixture f;
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"a\",\"name\":\"A\",\"capabilities\":[\"transport\",\"audio.url\"]}").status == 201);
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"o\",\"name\":\"O\",\"capabilities\":[\"audio.output\"]}").status == 201);
    CHECK(f.call("t1", "POST", "/v1/addons/a/activate").status == 200);
    const auto put = [&](const char* who, const char* path, const char* body) { return f.call(who, "PUT", path, body).status; };
    const auto audio = [&] { return *f.call("card", "GET", "/v1/state").body.find("audio"); };
    std::uint64_t from = 0;
    const auto told = [&](Json& last) {
        bool any = false;
        const Json all = f.app.eventsSince(*f.app.authenticate("t2"), from, any);
        from = f.app.lastSeq();
        int n = 0;
        for (const auto& e : all.find("events")->items()) if (e.find("type")->string() == "output") { last = e; ++n; }
        return n;
    };
    Json e;
    CHECK(put("t1", "/v1/output", "{\"active\":true}") == 403 && put("t2", "/v1/output/status", "{\"source\":0,\"jump\":0,\"state\":\"playing\",\"positionMs\":0}") == 409);
    CHECK(put("t1", "/v1/now-playing", "{\"state\":\"playing\",\"title\":\"S\",\"durationMs\":9000}") == 204);
    CHECK(put("t1", "/v1/audio/source", "{\"kind\":\"url\",\"url\":\"http://x/a#mock-ms=9000\"}") == 204 && put("t1", "/v1/audio/playback", "{\"playing\":true}") == 204);
    f.now += 2000;
    from = f.app.lastSeq();
    // It takes over where the console was.
    CHECK(put("t2", "/v1/output", "{\"active\":true}") == 200 && told(e) == 1);
    CHECK(e.find("open")->boolean() && e.find("playing")->boolean() && e.find("positionMs")->number() == 2000 && e.find("url")->string() == "http://x/a#mock-ms=9000");
    CHECK(audio().find("output")->string() == "o" && audio().find("state")->string() == "loading" && f.sink.status().state == "paused");
    CHECK(put("t2", "/v1/output/status", "{\"source\":9,\"jump\":9,\"state\":\"ended\",\"positionMs\":0}") == 204 && audio().find("state")->string() == "loading");
    CHECK(put("t2", "/v1/output/status", "{\"source\":1,\"jump\":1,\"state\":\"playing\",\"positionMs\":2100}") == 204);
    f.now += 500; CHECK(audio().find("positionMs")->number() == 2600);
    f.now += 7000; CHECK(audio().find("positionMs")->number() == 5100);
    CHECK(put("t2", "/v1/output/status", "{\"source\":1,\"jump\":1,\"state\":\"playing\",\"positionMs\":2200}") == 204);
    CHECK(put("t1", "/v1/audio/playback", "{\"playing\":false}") == 204 && told(e) == 1 && !e.find("playing")->boolean());
    CHECK(put("t2", "/v1/output/status", "{\"source\":1,\"jump\":1,\"state\":\"playing\",\"positionMs\":2300}") == 204 && audio().find("state")->string() == "paused");
    // A new song: one event for the address, none for "from 0".
    CHECK(put("t1", "/v1/audio/source", "{\"kind\":\"url\",\"url\":\"http://x/b#mock-ms=9000\"}") == 204 && told(e) == 1 && e.find("source")->number() == 2);
    const auto jump = e.find("jump")->number();
    CHECK(put("t1", "/v1/audio/playback", "{\"playing\":true,\"positionMs\":0}") == 204 && told(e) == 1 && e.find("jump")->number() == jump && e.find("playing")->boolean());
    CHECK(put("t1", "/v1/audio/playback", "{\"playing\":true,\"positionMs\":4000}") == 204 && told(e) == 1 && e.find("jump")->number() == jump + 1);
    // Paused there: stays paused on the console. Playing: goes on.
    CHECK(put("t1", "/v1/audio/playback", "{\"playing\":false}") == 204 && put("t2", "/v1/output", "{\"active\":false}") == 200);
    CHECK(audio().find("output")->isNull() && audio().find("state")->string() == "paused" && audio().find("positionMs")->number() == 4000);
    CHECK(put("t1", "/v1/audio/playback", "{\"playing\":true}") == 204 && put("t2", "/v1/output", "{\"active\":true}") == 200);
    // It went silent: the console plays again.
    f.now += 7000; f.app.tick(); CHECK(audio().find("output")->string() == "o");
    f.now += 1500; f.app.tick(); CHECK(audio().find("output")->isNull() && audio().find("state")->string() == "playing");
    // Turned off, or gone.
    CHECK(put("t2", "/v1/output", "{\"active\":true}") == 200 && f.call("admin", "PUT", "/v1/addons/o/enabled", "{\"enabled\":false}").status == 204);
    CHECK(audio().find("output")->isNull() && put("t2", "/v1/output", "{\"active\":true}") == 409 && !f.call("t2", "PUT", "/v1/output", "{\"active\":false}").body.find("enabled")->boolean());
    CHECK(f.call("admin", "PUT", "/v1/addons/o/enabled", "{\"enabled\":true}").status == 204 && put("t2", "/v1/output", "{\"active\":true}") == 200);
    CHECK(f.call("t2", "DELETE", "/v1/addons/o").status == 204 && audio().find("output")->isNull() && audio().find("state")->string() == "playing");
}

static double position(Fixture& f) { return f.call("card", "GET", "/v1/state").body.find("nowPlaying")->find("positionMs")->number(); }

static void app() {
    Fixture f;
    CHECK(f.call("", "GET", "/v1/state").status == 401);
    CHECK(f.call("nope", "GET", "/v1/nothing").status == 401);
    CHECK(f.call("admin", "GET", "/v1/nothing").status == 404);
    CHECK(f.call("admin", "GET", "/v1/state/").status == 404);
    CHECK(f.call("admin", "PATCH", "/v1/state").status == 405);
    CHECK(f.call("card", "POST", "/v1/addons", "{}").status == 403);
    CHECK(f.call("admin", "POST", "/v1/addons", "{").status == 400);
    CHECK(f.call("admin", "POST", "/v1/addons", "[]").status == 422);
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"A b\",\"name\":\"x\"}").status == 422);
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"a\",\"name\":\"x\",\"typo\":1}").status == 422);
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"a\",\"name\":\"x\",\"capabilities\":[\"fly\"]}").status == 422);
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"a\",\"name\":\"A\",\"capabilities\":[\"transport\",\"audio.pcm\"]}").status == 201);
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"b\",\"name\":\"B\"}").status == 201);
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"play\"}").status == 409);
    CHECK(f.call("t1", "PUT", "/v1/now-playing", "{\"state\":\"stopped\"}").status == 409);
    CHECK(f.call("t2", "POST", "/v1/addons/a/activate").status == 403);
    CHECK(f.call("t1", "POST", "/v1/addons/a/activate").status == 200);

    // Position moves only while playing and stops at the end.
    CHECK(f.call("t1", "PUT", "/v1/now-playing", "{\"state\":\"playing\"}").status == 422);
    CHECK(f.call("t1", "PUT", "/v1/now-playing", "{\"state\":\"playing\",\"title\":\"S\",\"artUrl\":\"javascript:x\"}").status == 422);
    CHECK(f.call("t1", "PUT", "/v1/now-playing", "{\"state\":\"playing\",\"title\":\"S\",\"durationMs\":5000,\"positionMs\":1000}").status == 204);
    f.now += 1500; CHECK(position(f) == 2500);
    f.now += 60000; CHECK(position(f) == 5000);
    CHECK(f.call("t1", "PUT", "/v1/now-playing", "{\"state\":\"paused\",\"title\":\"S\",\"repeat\":\"twice\"}").status == 422);
    CHECK(f.call("t1", "PUT", "/v1/now-playing", "{\"state\":\"paused\",\"title\":\"S\",\"positionMs\":700}").status == 204);
    f.now += 1000; CHECK(position(f) == 700);

    // Capabilities, reachability, timeouts.
    CHECK(f.call("t1", "PUT", "/v1/volume", "{\"value\":5}").status == 403);
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"setVolume\",\"value\":5}").status == 409);
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"seek\"}").status == 422);
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"play\",\"value\":5}").status == 422);
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"play\"}").status == 202);
    CHECK(f.call("t2", "POST", "/v1/commands/c1/result", "{\"ok\":true}").status == 404);
    CHECK(f.call("t1", "POST", "/v1/commands/c1/result", "{\"ok\":true}").status == 204);
    CHECK(f.call("t1", "POST", "/v1/commands/c1/result", "{\"ok\":true}").status == 404);
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"pause\"}").status == 202);
    f.now += 10000; f.app.tick();
    CHECK(f.call("t1", "POST", "/v1/commands/c2/result", "{\"ok\":true}").status == 404);
    f.now += 30001;
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"play\"}").status == 503);

    // PCM belongs to the active addon and its current registration.
    const auto old = *f.app.authenticate("t1");
    const unsigned char pcm[8] = {};
    CHECK(!f.app.writePcm(old, pcm, 8));
    CHECK(f.call("t1", "PUT", "/v1/audio/source", "{\"kind\":\"url\",\"url\":\"http://x/a\"}").status == 403);
    CHECK(f.call("t1", "PUT", "/v1/audio/source", "{\"kind\":\"pcm\"}").status == 204);
    CHECK(f.app.writePcm(old, pcm, 8));
    CHECK(!f.app.writePcm(old, pcm, 6));
    CHECK(f.call("admin", "POST", "/v1/addons", "{\"id\":\"a\",\"name\":\"A\",\"capabilities\":[\"transport\",\"audio.pcm\"]}").status == 201);
    CHECK(!f.app.writePcm(old, pcm, 8));
    CHECK(f.call("t1", "GET", "/v1/state").status == 401);
    CHECK(f.call("card", "GET", "/v1/state").body.find("activeAddon")->isNull());

    // Commands go to their own addon only; old positions and restarts ask for a reset.
    f.call("t3", "POST", "/v1/addons/a/activate");
    const auto from = f.app.lastSeq();
    CHECK(f.call("card", "POST", "/v1/commands", "{\"type\":\"next\"}").status == 202);
    bool any = false;
    CHECK(f.app.eventsSince(*f.app.authenticate("t3"), from, any).find("events")->items().size() == 1 && any);
    CHECK(f.app.eventsSince(*f.app.authenticate("t2"), from, any).find("events")->items().empty() && !any);
    CHECK(f.app.eventsSince(*f.app.authenticate("card"), from, any).find("events")->items().empty() && !any);
    CHECK(f.app.eventsSince(old, 1, any).find("reset")->boolean() && any);
    CHECK(f.app.eventsSince(old, 1000000, any).find("reset")->boolean());
}

// The loudest sample of a tone, after the filters have settled.
static int loudest(const SoundLook& look, double hz, double volume, unsigned rate = 48000) {
    SoundStage stage(look, rate, 1);
    std::vector<float> in(rate);
    for (std::size_t i = 0; i < in.size(); ++i) in[i] = float(volume * std::sin(2 * 3.14159265358979 * hz * double(i) / rate));
    std::string out;
    stage.put(in.data(), in.size(), out);
    stage.finish(out);
    CHECK(out.size() == in.size() * 2);
    int most = 0;
    for (std::size_t i = out.size() / 2; i + 1 < out.size(); i += 2) most = std::max(most, std::abs(int(std::int16_t(static_cast<unsigned char>(out[i]) | static_cast<unsigned char>(out[i + 1]) << 8))));
    return most;
}
static void sound() {
    const auto dB = [](int v, double from) { return 20 * std::log10(v / (from * 32768)); };
    for (const auto& [band, hz] : {std::pair{0, 40.0}, {1, 230.0}, {2, 910.0}, {3, 3600.0}, {4, 15000.0}}) for (const int change : {-12, -2, 6}) {
        SoundLook look;
        look.bands[std::size_t(band)] = change;
        CHECK(std::abs(dB(loudest(look, hz, 0.25), 0.25) - change) < 0.8);
        CHECK(std::abs(dB(loudest(look, band < 2 ? 12000 : 40, 0.25), 0.25)) < 0.3);
    }
    SoundLook loud;
    loud.boost = 9;
    loud.bands = {12, 12, 12, 12, 12};
    for (const double hz : {30.0, 1000.0, 15000.0}) CHECK(loudest(loud, hz, 1) <= 32701 && loudest(loud, hz, 1) > 26000);
    CHECK(loudest(loud, 1000, 1, 8000) <= 32701);
    // Nothing to do: the same samples come out.
    SoundStage none({}, 44100, 2);
    std::vector<float> in;
    std::string out, want;
    for (int i = 0; i < 4000; ++i) { const int v = i * 7919 % 65536 - 32768; in.push_back(float(v) / 32768); want += char(v & 255); want += char(v >> 8 & 255); }
    for (auto& v : in) v *= 0.99f;
    none.put(in.data(), in.size() / 2, out);
    none.finish(out);
    CHECK(out.size() == want.size());
    CHECK(newerVersion("1.10", "1.9") && !newerVersion("1.9", "1.10") && !newerVersion("1.0", "1") && newerVersion("0.5.1", "0.5") && !newerVersion("", "0.1") && newerVersion("1", ""));
}

int main() {
    json(); sound(); crypto(); app(); audio(); output();
    std::printf("%d checks, %d failed\n", checks, failures);
    return failures != 0;
}
