// SPDX-License-Identifier: GPL-3.0-or-later
#include "app.hpp"

#include <algorithm>
#include <initializer_list>

namespace mb {
namespace {

constexpr std::size_t maxAddons = 32, maxQueue = 1000, maxPlaylists = 500, maxPlaylistItems = 5000, maxPending = 256;
constexpr std::size_t eventBatch = 100;
constexpr double maxMs = 7.0 * 24 * 3600 * 1000;

const char* const capabilityNames[] = {"transport", "shuffle", "repeat", "volume", "like", "queue.read", "queue.write",
    "playlists.read", "playlists.write", "audio.url", "audio.pcm", "audio.output"};

Response fail(int status, const char* code, std::string message) {
    Json e = Json::object(), body = Json::object();
    e.set("code", code);
    e.set("message", std::move(message));
    body.set("error", std::move(e));
    Response r;
    r.status = status;
    r.body = std::move(body);
    return r;
}
Response invalid(const std::string& why) { return fail(422, "invalid", why); }
Response ok(Json body, int status = 200) { Response r; r.status = status; r.body = std::move(body); return r; }
Response done() { Response r; r.status = 204; return r; }

bool sameSecret(const std::string& a, const std::string& b) {
    if (a.size() != b.size() || a.empty()) return false;
    unsigned char diff = 0;
    for (std::size_t i = 0; i < a.size(); ++i) diff |= static_cast<unsigned char>(a[i] ^ b[i]);
    return diff == 0;
}

bool validUrl(const std::string& s) {
    const std::size_t rest = s.rfind("http://", 0) == 0 ? 7 : s.rfind("https://", 0) == 0 ? 8 : 0;
    if (!rest || s.size() <= rest || s[rest] == '/' || s.size() > 2048) return false;
    return std::all_of(s.begin(), s.end(), [](char c) { return c > 0x20 && c < 0x7f && c != '"' && c != '\\' && c != '<' && c != '>'; });
}

// Reads members of one object and copies the accepted ones to `out`. Keeps the first problem.
class Reader {
public:
    Reader(const Json& in, std::string where, std::string& error) : in_(in), where_(std::move(where)), error_(error) {
        if (!in.isObject()) problem("", "must be an object");
    }
    Json out = Json::object();

    void text(const char* key, bool required, long max, bool allowEmpty = false) {
        const Json* v = get(key, required);
        if (!v) return;
        const long n = v->isString() ? utf8Length(v->string()) : -1;
        if (n < 0 || n > max || (!allowEmpty && n == 0))
            return problem(key, "must be a string of " + std::string(allowEmpty ? "0" : "1") + " to " + std::to_string(max) + " characters");
        out.set(key, *v);
    }
    void url(const char* key, bool required) {
        const Json* v = get(key, required);
        if (!v) return;
        if (!v->isString() || !validUrl(v->string())) return problem(key, "must be an http or https URL");
        out.set(key, *v);
    }
    void integer(const char* key, bool required, double min, double max) {
        const Json* v = get(key, required);
        if (!v) return;
        if (!v->isInteger() || v->number() < min || v->number() > max)
            return problem(key, "must be a whole number from " + Json(min).dump() + " to " + Json(max).dump());
        out.set(key, *v);
    }
    void boolean(const char* key, bool required) {
        const Json* v = get(key, required);
        if (!v) return;
        if (!v->isBool()) return problem(key, "must be true or false");
        out.set(key, *v);
    }
    void choice(const char* key, std::initializer_list<const char*> allowed, bool required = true) {
        const Json* v = get(key, required);
        if (!v) return;
        if (!v->isString() || std::none_of(allowed.begin(), allowed.end(), [&](const char* a) { return v->string() == a; }))
            return problem(key, "is not one of the allowed values");
        out.set(key, *v);
    }
    // Optional; a missing list becomes an empty one.
    void texts(const char* key, std::size_t maxCount, long maxLength) {
        const Json* v = get(key, false);
        if (!v) { out.set(key, Json::array()); return; }
        if (!v->isArray() || v->items().size() > maxCount) return problem(key, "must be a list of at most " + std::to_string(maxCount));
        for (const auto& s : v->items()) {
            const long n = s.isString() ? utf8Length(s.string()) : 0;
            if (n < 1 || n > maxLength) return problem(key, "has an invalid entry");
        }
        out.set(key, *v);
    }
    const Json* list(const char* key, std::size_t maxCount) {
        const Json* v = get(key, true);
        if (!v) return nullptr;
        if (!v->isArray() || v->items().size() > maxCount) { problem(key, "must be a list of at most " + std::to_string(maxCount)); return nullptr; }
        return v;
    }
    // Call last: a misspelled name is an error, not something to ignore.
    bool finish() {
        for (const auto& m : in_.members())
            if (std::find(seen_.begin(), seen_.end(), m.first) == seen_.end()) problem(m.first, "is not known");
        return error_.empty();
    }

private:
    const Json* get(const char* key, bool required) {
        seen_.emplace_back(key);
        const Json* v = in_.find(key);
        if (v && v->isNull()) v = nullptr;
        if (!v && required) problem(key, "is required");
        return v;
    }
    void problem(const std::string& key, const std::string& what) {
        if (!error_.empty()) return;
        std::string name = where_;
        if (!key.empty()) name += (name.empty() ? "" : ".") + key;
        error_ = (name.empty() ? "body" : name) + " " + what;
    }
    const Json& in_;
    std::string where_;
    std::string& error_;
    std::vector<std::string> seen_;
};

bool readItems(const Json& list, bool uniqueIds, std::vector<Json>& out, std::string& error) {
    std::map<std::string, bool> ids;
    for (std::size_t i = 0; i < list.items().size(); ++i) {
        const std::string where = "items[" + std::to_string(i) + "]";
        Reader r(list.items()[i], where, error);
        r.text("id", true, 512);
        r.text("title", true, 500);
        r.texts("artists", 20, 300);
        r.text("album", false, 500);
        r.url("artUrl", false);
        r.integer("durationMs", false, 0, maxMs);
        if (!r.finish()) return false;
        if (uniqueIds && !ids.emplace(r.out.find("id")->string(), true).second) { error = where + ".id is used twice"; return false; }
        out.push_back(std::move(r.out));
    }
    return true;
}

bool number(const std::string& s, std::uint64_t max, std::uint64_t& out) {
    if (s.empty() || s.size() > 16 || !std::all_of(s.begin(), s.end(), [](char c) { return c >= '0' && c <= '9'; })) return false;
    out = std::stoull(s);
    return out <= max;
}

// False when offset or limit is malformed.
bool paging(const Request& q, std::size_t& offset, std::size_t& limit) {
    std::uint64_t o = 0, l = 100;
    if (auto it = q.query.find("offset"); it != q.query.end() && !number(it->second, 1000000, o)) return false;
    if (auto it = q.query.find("limit"); it != q.query.end() && (!number(it->second, 200, l) || !l)) return false;
    offset = std::size_t(o);
    limit = std::size_t(l);
    return true;
}

// What a person can set for all of Quint. Only what is there is taken over.
bool readPreferences(const Json& in, Json& out, std::string& error) {
    Reader r(in, "", error);
    r.text("deviceName", false, 60, true);
    r.boolean("mono", false);
    r.integer("boost", false, 0, 9);
    r.boolean("autoUpdate", false);
    const Json* bands = in.isObject() && in.find("bands") ? r.list("bands", 5) : nullptr;
    if (!r.finish()) return false;
    out = std::move(r.out);
    if (bands) {
        for (const auto& b : bands->items()) if (!b.isInteger() || b.number() < -12 || b.number() > 12) error = "bands must hold whole numbers from -12 to 12";
        if (bands->items().size() != 5) error = "bands must hold five numbers";
        out.set("bands", *bands);
    }
    if (const Json* n = in.find("deviceName"); n && (n->isNull() || n->string().find_first_not_of(' ') == std::string::npos)) out.set("deviceName", Json());
    return error.empty();
}

Json page(const std::vector<Json>& all, std::size_t offset, std::size_t limit) {
    Json items = Json::array(), out = Json::object();
    for (std::size_t i = offset; i < all.size() && i - offset < limit; ++i) items.push(all[i]);
    out.set("offset", std::uint64_t(offset));
    out.set("total", std::uint64_t(all.size()));
    out.set("items", std::move(items));
    return out;
}

std::vector<std::string> split(std::string_view path) {
    std::vector<std::string> out;
    std::size_t at = 0;
    while (at < path.size()) {
        const auto next = path.find('/', at + 1);
        if (next == std::string_view::npos) { out.emplace_back(path.substr(at + 1)); break; }
        out.emplace_back(path.substr(at + 1, next - at - 1));
        at = next;
        if (at + 1 == path.size()) out.emplace_back();  // a trailing slash is a different path
        if (at + 1 == path.size()) break;
    }
    return out;
}

Json commandResult(const std::string& id, bool good, Json message) {
    Json e = Json::object();
    e.set("type", "commandResult");
    e.set("id", id);
    e.set("ok", good);
    e.set("message", std::move(message));
    return e;
}

}  // namespace

bool percentDecode(std::string_view in, bool plusIsSpace, std::string& out) {
    out.clear();
    auto hex = [](char c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; };
    for (std::size_t i = 0; i < in.size(); ++i) {
        if (in[i] != '%') { out += plusIsSpace && in[i] == '+' ? ' ' : in[i]; continue; }
        if (in.size() - i < 3) return false;
        const int a = hex(in[i + 1]), b = hex(in[i + 2]);
        if (a < 0 || b < 0) return false;
        out += char(a * 16 + b);
        i += 2;
    }
    return true;
}

App::App(AppOptions options, AudioSink& sink) : opt_(std::move(options)), sink_(sink), relay_(opt_.nowMs), prefs_(Json::object()) {
    Json bands = Json::array();
    for (int i = 0; i < 5; ++i) bands.push(0);
    prefs_.set("deviceName", Json());
    prefs_.set("bands", std::move(bands));
    prefs_.set("mono", false);
    prefs_.set("boost", 0);
    prefs_.set("autoUpdate", true);
    std::string error;
    if (Json good; opt_.preferences.isObject() && readPreferences(opt_.preferences, good, error)) for (const auto& [k, v] : good.members()) prefs_.set(k, v);
    checkAt_ = opt_.nowMs() + opt_.checkAfterMs;
}

const std::vector<App::Route>& App::routes() {
    static const std::vector<Route> table = {
        {"GET", "/v1/status", Admin | Card | Addon, false, &App::getStatus},
        {"GET", "/v1/state", Admin | Card | Addon, false, &App::getState},
        {"GET", "/v1/addons", Admin | Card, false, &App::listAddons},
        {"POST", "/v1/addons", Admin, true, &App::registerAddon},
        {"DELETE", "/v1/addons/{addonId}", Admin | Addon, false, &App::removeAddon},
        {"POST", "/v1/addons/{addonId}/activate", Admin | Card | Addon, false, &App::activateAddon},
        {"GET", "/v1/packages", Admin, false, &App::listPackages},
        {"POST", "/v1/packages/{packageId}/install", Admin, true, &App::installPackage},
        {"DELETE", "/v1/packages/{packageId}", Admin, false, &App::removePackage},
        {"GET", "/v1/online", Admin, false, &App::getOnline},
        {"POST", "/v1/online/refresh", Admin, true, &App::refreshOnline},
        {"PUT", "/v1/online/sources", Admin, true, &App::putOnlineSources},
        {"POST", "/v1/online/{packageId}/install", Admin, true, &App::installOnline},
        {"POST", "/v1/online/file", Admin, true, &App::installFile},
        {"POST", "/v1/online/quint", Admin, true, &App::downloadQuint},
        {"POST", "/v1/online/restart", Admin, true, &App::restartQuint},
        {"GET", "/v1/preferences", Admin, false, &App::getPreferences},
        {"PUT", "/v1/preferences", Admin, true, &App::putPreferences},
        {"PUT", "/v1/online/report", Admin, true, &App::putOnlineReport},
        {"PUT", "/v1/addons/{addonId}/enabled", Admin, true, &App::enableAddon},
        {"GET", "/v1/addons/{addonId}/settings", Admin, false, &App::getSettings},
        {"POST", "/v1/addons/{addonId}/settings", Admin, true, &App::postSetting},
        {"PUT", "/v1/settings", Addon, true, &App::putSettings},
        {"GET", "/v1/addons/{addonId}/playlists", Admin | Card, false, &App::getAddonPlaylists},
        {"GET", "/v1/addons/{addonId}/playlists/{playlistId}/items", Admin | Card, false, &App::getAddonPlaylistItems},
        {"PUT", "/v1/now-playing", Addon, true, &App::putNowPlaying},
        {"GET", "/v1/queue", Admin | Card | Addon, false, &App::getQueue},
        {"PUT", "/v1/queue", Addon, true, &App::putQueue},
        {"GET", "/v1/playlists", Admin | Card | Addon, false, &App::getPlaylists},
        {"PUT", "/v1/playlists", Addon, true, &App::putPlaylists},
        {"GET", "/v1/playlists/{playlistId}/items", Admin | Card | Addon, false, &App::getPlaylistItems},
        {"PUT", "/v1/playlists/{playlistId}/items", Addon, true, &App::putPlaylistItems},
        {"PUT", "/v1/volume", Addon, true, &App::putVolume},
        {"PUT", "/v1/audio/source", Addon, true, &App::putAudio},
        {"DELETE", "/v1/audio/source", Addon, false, &App::deleteAudio},
        {"PUT", "/v1/audio/playback", Addon, true, &App::putPlayback},
        {"PUT", "/v1/audio/volume", Card | Addon, true, &App::putOutputVolume},
        {"PUT", "/v1/output", Addon, true, &App::putOutput},
        {"PUT", "/v1/output/status", Addon, true, &App::putOutputStatus},
        {"POST", "/v1/commands", Admin | Card, true, &App::postCommand},
        {"POST", "/v1/commands/{commandId}/result", Addon, true, &App::postCommandResult},
        {"GET", "/v1/events/poll", Admin | Card | Addon, false, &App::pollEvents},
    };
    return table;
}

std::vector<std::string> App::routeList() {
    std::vector<std::string> out;
    for (const auto& r : routes()) out.push_back(std::string(r.method) + " " + r.path);
    return out;
}

std::optional<Principal> App::authenticate(const std::string& token) {
    if (sameSecret(token, opt_.adminKey)) return Principal{Admin, "", 0};
    if (sameSecret(token, opt_.cardKey)) return Principal{Card, "", 0};
    for (const auto& [id, a] : addons_)
        if (sameSecret(token, a.token)) return Principal{Addon, id, a.session};
    return std::nullopt;
}

const App::AddonInfo* App::current(const Principal& who) const {
    if (who.role != Addon) return nullptr;
    const auto it = addons_.find(who.addonId);
    return it != addons_.end() && it->second.session == who.session ? &it->second : nullptr;
}

Response App::handle(const Request& request) {
    const auto who = authenticate(request.token);
    if (!who) return fail(401, "unauthorized", "a valid bearer token is required");
    if (who->role == Addon) addons_[who->addonId].lastSeen = opt_.nowMs();

    const auto parts = split(request.path);
    bool pathKnown = false;
    for (const auto& r : routes()) {
        const auto want = split(r.path);
        if (want.size() != parts.size()) continue;
        std::vector<std::string> args;
        bool match = true;
        for (std::size_t i = 0; match && i < want.size(); ++i) {
            if (want[i][0] != '{') { match = want[i] == parts[i]; continue; }
            std::string v;
            match = percentDecode(parts[i], false, v) && !v.empty() && utf8Length(v) >= 0;
            args.push_back(std::move(v));
        }
        if (!match) continue;
        pathKnown = true;
        if (request.method != r.method) continue;
        if (!(r.roles & who->role)) return fail(403, "forbidden", "this token may not use this route");
        Context c{request, *who, std::move(args), Json()};
        if (r.hasBody) {
            std::string error;
            if (!Json::parse(request.body, c.body, error)) return fail(400, "bad_json", error);
        }
        auto answer = (this->*r.handler)(c);
        tellOutput();
        return answer;
    }
    return pathKnown ? fail(405, "method_not_allowed", "this path does not support that method")
                     : fail(404, "unknown_route", "no such path");
}

bool App::has(const AddonInfo& a, const std::string& capability) {
    return std::find(a.capabilities.begin(), a.capabilities.end(), capability) != a.capabilities.end();
}

bool App::reachable(const AddonInfo& a) const {
    return a.streams > 0 || opt_.nowMs() - a.lastSeen <= opt_.addonTimeoutMs;
}

std::optional<Response> App::requireActive(const Context& c, const char* capability) const {
    const AddonInfo* a = current(c.who);
    if (!a || active_ != c.who.addonId) return fail(409, "not_active", "activate this addon first");
    return capability ? requireCapability(c, capability) : std::nullopt;
}

std::optional<Response> App::requireCapability(const Context& c, const char* capability) const {
    const AddonInfo* a = current(c.who);
    if (!a || !has(*a, capability)) return fail(403, "capability_missing", std::string("the manifest does not declare ") + capability);
    return std::nullopt;
}

/* ---- events ---- */

void App::emit(unsigned roles, std::string addonId, Json body) {
    events_.push_back({++seq_, roles, std::move(addonId), std::move(body)});
    while (events_.size() > opt_.eventHistory) events_.pop_front();
}

void App::changed(std::vector<std::string> parts) {
    ++revision_;
    Json names = Json::array(), e = Json::object();
    for (auto& p : parts) names.push(std::move(p));
    e.set("type", "stateChanged");
    e.set("revision", revision_);
    e.set("changed", std::move(names));
    emit(Admin | Card | Addon, "", std::move(e));
}

Json App::eventsSince(const Principal& who, std::uint64_t since, bool& any) const {
    Json list = Json::array(), out = Json::object();
    const std::uint64_t oldest = events_.empty() ? seq_ + 1 : events_.front().seq;
    // Too old, or from before the core restarted: the client has to read the state again.
    const bool reset = since > seq_ || since + 1 < oldest;
    std::uint64_t last = seq_;
    if (!reset) {
        for (const auto& e : events_) {
            if (e.seq <= since || !(e.roles & who.role)) continue;
            if (who.role == Addon && !e.addonId.empty() && e.addonId != who.addonId) continue;
            Json j = Json::object();
            j.set("seq", e.seq);
            for (const auto& m : e.body.members()) j.set(m.first, m.second);
            list.push(std::move(j));
            if (list.items().size() == eventBatch) { last = e.seq; break; }  // more may follow
        }
    }
    any = reset || !list.items().empty();
    out.set("reset", reset);
    out.set("lastSeq", last);
    out.set("events", std::move(list));
    return out;
}

void App::eventStreamOpened(const Principal& who) {
    if (current(who)) ++addons_[who.addonId].streams;
}

void App::eventStreamClosed(const Principal& who) {
    if (!current(who)) return;
    auto& a = addons_[who.addonId];
    if (a.streams > 0) --a.streams;
    a.lastSeen = opt_.nowMs();
}

Response App::pollEvents(Context& c) {
    std::uint64_t since = seq_, timeout = 25000;
    const auto& q = c.request.query;
    if (auto it = q.find("since"); it != q.end() && !number(it->second, 9007199254740991ULL, since)) return invalid("since must be a whole number");
    if (auto it = q.find("timeoutMs"); it != q.end() && !number(it->second, 30000, timeout)) return invalid("timeoutMs must be 0 to 30000");
    bool any = false;
    Response r = ok(eventsSince(c.who, since, any));
    if (!any && timeout) {
        r.waitUntil = opt_.nowMs() + std::int64_t(timeout);
        r.waitSince = since;
    }
    return r;
}

/* ---- addons ---- */

Json App::addonJson(const std::string& id, const AddonInfo& a) const {
    Json j = a.manifest;
    j.set("active", id == active_);
    j.set("reachable", reachable(a));
    j.set("enabled", !opt_.disabled.count(id));
    j.set("hasSettings", !a.settings.empty());
    j.set("hasIcon", !icon(id).empty());
    return j;
}

Response App::listAddons(Context&) {
    Json list = Json::array(), out = Json::object();
    for (const auto& [id, a] : addons_) list.push(addonJson(id, a));
    out.set("addons", std::move(list));
    return ok(std::move(out));
}

Response App::registerAddon(Context& c) {
    std::string error;
    Reader r(c.body, "", error);
    r.text("id", true, 64);
    r.text("name", true, 100);
    r.text("version", false, 50);
    r.text("cardProviderName", false, 100);
    r.texts("capabilities", 32, 50);
    if (!r.finish()) return invalid(error);
    const std::string id = r.out.find("id")->string();
    if (!validAddonId(id)) return invalid("id may use a-z, 0-9, dot and dash, and starts with a letter or digit");
    std::vector<std::string> capabilities;
    for (const auto& v : r.out.find("capabilities")->items()) {
        const std::string& name = v.string();
        if (std::none_of(std::begin(capabilityNames), std::end(capabilityNames), [&](const char* n) { return name == n; })) return invalid("capabilities has an unknown name");
        if (std::find(capabilities.begin(), capabilities.end(), name) != capabilities.end()) return invalid("capabilities lists " + name + " twice");
        capabilities.push_back(name);
    }
    if (!r.out.find("cardProviderName")) r.out.set("cardProviderName", *r.out.find("name"));
    const bool existed = addons_.count(id) > 0;
    if (!existed && addons_.size() >= maxAddons) return fail(409, "too_many_addons", "remove an addon first");
    if (existed) {
        failPending(id, "addon registered again");
        if (active_ == id) setActive("");
        if (output_ == id) setOutput("");
    }
    AddonInfo a;
    a.token = opt_.newToken();
    a.manifest = std::move(r.out);
    a.capabilities = std::move(capabilities);
    a.lastSeen = opt_.nowMs();
    a.session = ++sessionCounter_;
    addons_[id] = std::move(a);
    changed({"addons"});
    Json out = Json::object();
    out.set("token", addons_[id].token);
    out.set("addon", addonJson(id, addons_[id]));
    return ok(std::move(out), 201);
}

Response App::removeAddon(Context& c) {
    const std::string& id = c.args[0];
    if (c.who.role == Addon && c.who.addonId != id) return fail(403, "forbidden", "an addon may only remove itself");
    if (!addons_.count(id)) return fail(404, "unknown_addon", "no such addon");
    removeAddonNow(id);
    return done();
}

void App::removeAddonNow(const std::string& id) {
    failPending(id, "addon removed");
    if (active_ == id) setActive("");
    if (output_ == id) setOutput("");
    addons_.erase(id);
    changed({"addons"});
}

Response App::activateAddon(Context& c) {
    const std::string& id = c.args[0];
    if (c.who.role == Addon && c.who.addonId != id) return fail(403, "forbidden", "an addon may only activate itself");
    if (!addons_.count(id)) return fail(404, "unknown_addon", "no such addon");
    if (opt_.disabled.count(id)) return fail(409, "addon_disabled", "this addon is turned off");
    if (active_ != id) { stopActive(); setActive(id); }
    return ok(addonJson(id, addons_[id]));
}

void App::stopActive() {
    if (const auto old = addons_.find(active_); old != addons_.end() && has(old->second, "transport")) {
        Json stop = Json::object();
        stop.set("type", "stop");
        sendCommand(active_, std::move(stop));
    }
}

Response App::enableAddon(Context& c) {
    const std::string& id = c.args[0];
    std::string error;
    Reader r(c.body, "", error);
    r.boolean("enabled", true);
    if (!r.finish()) return invalid(error);
    const auto a = addons_.find(id);
    const bool installed = opt_.packages && validAddonId(id) && opt_.packages->isInstalled(id);
    if (a == addons_.end() && !installed) return fail(404, "unknown_addon", "no such addon");
    const bool on = r.out.find("enabled")->boolean();
    if (on == !opt_.disabled.count(id)) return done();
    auto next = opt_.disabled;
    if (on) next.erase(id); else next.insert(id);
    if (opt_.saveDisabled && !opt_.saveDisabled(next)) return fail(500, "not_saved", "the choice could not be written to disk");
    opt_.disabled = std::move(next);
    if (!on && active_ == id) { stopActive(); setActive(""); }
    if (!on && output_ == id) setOutput("");
    if (on && installed && (a == addons_.end() || !reachable(a->second))) opt_.packages->start(id);
    changed({"addons"});
    return done();
}

/* ---- packages: addons that can be installed ---- */

std::string App::pageText() const {
    std::string out = opt_.page;
    if (const auto at = out.find("__KEY__"); at != std::string::npos) out.replace(at, 7, opt_.adminKey);
    return out;
}

void App::startInstalled() {
    if (!opt_.packages) return;
    for (const auto& id : opt_.packages->installed())
        if (opt_.disabled.count(id)) continue;
        // A newer Quint brought a newer one along.
        else if (prefs_.find("autoUpdate")->boolean() && opt_.packages->updatable(id) && opt_.packages->install(id).empty()) continue;
        else if (const auto a = addons_.find(id); a == addons_.end() || !reachable(a->second)) opt_.packages->start(id);
}

Response App::listPackages(Context&) {
    Json out = Json::object();
    Json list = Json::array();
    const Json all = opt_.packages ? opt_.packages->list() : Json::array();
    for (Json p : all.items()) { const std::string id = p.find("id")->string(); p.set("enabled", !opt_.disabled.count(id)); p.set("hasIcon", !icon(id).empty()); list.push(std::move(p)); }
    out.set("packages", std::move(list));
    return ok(std::move(out));
}

Response App::installPackage(Context& c) {
    const std::string& id = c.args[0];
    if (!opt_.packages || !validAddonId(id) || !opt_.packages->known(id)) return fail(404, "unknown_package", "no such addon in the store");
    if (const auto problem = opt_.packages->install(id); !problem.empty()) return fail(500, "not_installed", problem);
    changed({"addons"});
    return done();
}

Response App::removePackage(Context& c) {
    const std::string& id = c.args[0];
    if (!opt_.packages || !validAddonId(id) || !opt_.packages->known(id)) return fail(404, "unknown_package", "no such addon in the store");
    if (const auto problem = opt_.packages->remove(id); !problem.empty()) return fail(409, "not_removed", problem);
    if (addons_.count(id)) removeAddonNow(id); else changed({"addons"});
    return done();
}

/* ---- the online store: a program of its own reads catalogues and fetches addons ---- */

Response App::getOnline(Context&) {
    Json out = Json::object(), list = Json::array(), files = Json::array();
    for (Json f : files_) { f.set("hasIcon", !icon(f.find("id")->string()).empty()); files.push(std::move(f)); }
    for (Json a : online_) { a.set("hasIcon", !icon(a.find("id")->string()).empty()); list.push(std::move(a)); }
    out.set("state", onlineUntil_ ? "working" : "idle");
    out.set("message", onlineMessage_);
    out.set("read", onlineRead_ >= 0);
    out.set("sources", opt_.packages ? opt_.packages->sources() : Json::array());
    out.set("addons", std::move(list));
    out.set("files", std::move(files));
    const std::string ready = opt_.packages ? opt_.packages->readyVersion() : "";
    Json quint = Json::object();
    quint.set("version", MB_VERSION);
    quint.set("offered", offered_.empty() ? Json() : Json(offered_));
    quint.set("ready", newerVersion(ready, MB_VERSION) ? Json(ready) : Json());
    out.set("quint", std::move(quint));
    return ok(std::move(out));
}

std::optional<Response> App::startOnline(const Json& job, const std::string& message) {
    if (onlineUntil_) return fail(409, "busy", "the online store is still working");
    if (!opt_.packages) return fail(503, "no_online_store", "this version has no online store");
    if (const auto problem = opt_.packages->online(job); !problem.empty()) return fail(503, "no_online_store", problem);
    onlineUntil_ = opt_.nowMs() + 90000;
    onlineMessage_ = message;
    changed({"addons"});
    return std::nullopt;
}

Response App::refreshOnline(Context&) {
    Json job = Json::object();
    job.set("do", "refresh");
    if (auto problem = startOnline(job, "Looking for addons")) return *problem;
    return done();
}

Response App::putOnlineSources(Context& c) {
    std::string error;
    Reader r(c.body, "", error);
    r.texts("sources", 10, 500);
    if (!r.finish()) return invalid(error);
    const Json& list = *r.out.find("sources");
    for (const auto& s : list.items())
        if (s.string().rfind("https://", 0) != 0 || !validUrl(s.string())) return invalid("an address has to start with https://");
    if (!opt_.packages || !opt_.packages->saveSources(list)) return fail(503, "no_online_store", "the addresses could not be saved");
    changed({"addons"});
    return done();
}

Response App::installOnline(Context& c) {
    const auto a = std::find_if(online_.begin(), online_.end(), [&](const Json& o) { return o.find("id")->string() == c.args[0]; });
    if (a == online_.end()) return fail(404, "unknown_package", "no such addon in the online store");
    Json job = Json::object();
    job.set("do", "get");
    job.set("id", c.args[0]);
    job.set("source", *a->find("source"));
    if (auto problem = startOnline(job, "Downloading " + a->find("name")->string())) return *problem;
    return done();
}

/* ---- a newer Quint, and updates without asking ---- */

Response App::downloadQuint(Context&) {
    if (!newerVersion(offered_, MB_VERSION)) return fail(404, "no_update", "there is no newer version");
    Json job = Json::object();
    job.set("do", "quint");
    if (auto problem = startOnline(job, "Downloading Quint " + offered_)) return *problem;
    return done();
}

// The new one ends this one by itself.
Response App::restartQuint(Context&) {
    if (!opt_.packages || !newerVersion(opt_.packages->readyVersion(), MB_VERSION)) return fail(404, "no_update", "no newer version was downloaded");
    if (const auto problem = opt_.packages->startReady(); !problem.empty()) return fail(503, "not_started", problem);
    return done();
}

// Updating an addon stops its music.
bool App::inUse(const std::string& id) const {
    return output_ == id || (active_ == id && playedAt_ >= 0 && opt_.nowMs() - playedAt_ < 600000);
}

void App::updateAlone() {
    const auto now = opt_.nowMs();
    if (opt_.checkAfterMs < 0 || now < updateAt_ || onlineUntil_ || !opt_.packages || !prefs_.find("autoUpdate")->boolean()) return;
    updateAt_ = now + 5000;
    Json job = Json::object();
    if (now >= checkAt_) {
        checkAt_ = now + 86400000;
        job.set("do", "refresh");
        startOnline(job, "Looking for updates");
        return;
    }
    if (onlineRead_ < 0) { updateAt_ = checkAt_; return; }
    if (online_.empty() && now - onlineRead_ > 3600000) { checkAt_ = now; return; }  // there was no internet
    for (const auto& o : online_) {
        const std::string &id = o.find("id")->string(), &version = o.find("version")->string();
        if (!o.find("own")->boolean() || opt_.disabled.count(id) || inUse(id) || tried_.count(id + " " + version) || !opt_.packages->fromQuint(id)) continue;
        const Json all = opt_.packages->list();
        const auto p = std::find_if(all.items().begin(), all.items().end(), [&](const Json& j) { return j.find("id")->string() == id; });
        if (p == all.items().end() || !p->find("installedVersion")->isString() || !newerVersion(version, p->find("installedVersion")->string())) continue;
        tried_.insert(id + " " + version);
        job.set("do", "get");
        job.set("id", id);
        job.set("source", *o.find("source"));
        startOnline(job, "Updating " + o.find("name")->string());
        return;
    }
    if (const auto ready = opt_.packages->readyVersion(); newerVersion(offered_, MB_VERSION) && newerVersion(offered_, ready) && tried_.insert("quint " + offered_).second) {
        job.set("do", "quint");
        startOnline(job, "Downloading Quint " + offered_);
        return;
    }
    updateAt_ = now + 60000;
}

/* ---- settings of Quint itself ---- */

Response App::getPreferences(Context&) { return ok(prefs_); }

Response App::putPreferences(Context& c) {
    std::string error;
    Json good, next = prefs_;
    if (!readPreferences(c.body, good, error)) return invalid(error);
    for (const auto& [k, v] : good.members()) next.set(k, v);
    if (next.dump() == prefs_.dump()) return done();
    if (opt_.savePreferences && !opt_.savePreferences(next)) return fail(500, "not_saved", "the settings could not be written to disk");
    for (const char* k : {"bands", "mono", "boost"}) if (next.find(k)->dump() != prefs_.find(k)->dump()) soundAt_ = opt_.nowMs() + 700;
    prefs_ = std::move(next);
    changed({"preferences"});
    return done();
}

// An addon in a .qnt file that somebody brought.
Response App::installFile(Context& c) {
    std::string error;
    Reader r(c.body, "", error);
    r.text("path", true, 500);
    if (!r.finish()) return invalid(error);
    const auto f = std::find_if(files_.begin(), files_.end(), [&](const Json& o) { return o.find("path")->string() == r.out.find("path")->string(); });
    if (f == files_.end()) return fail(404, "unknown_file", "this file was not found; look again");
    Json job = Json::object();
    job.set("do", "file");
    job.set("path", *r.out.find("path"));
    if (auto problem = startOnline(job, "Installing " + f->find("name")->string())) return *problem;
    return done();
}

// From the program.
Response App::putOnlineReport(Context& c) {
    std::string error;
    Reader r(c.body, "", error);
    r.choice("state", {"idle", "working"});
    r.text("message", true, 1000, true);
    r.text("downloaded", false, 64);
    r.text("quint", false, 30);
    const Json* list = c.body.find("addons") ? r.list("addons", 2000) : nullptr;
    const Json* files = c.body.find("files") ? r.list("files", 50) : nullptr;
    if (!r.finish()) return invalid(error);
    std::vector<Json> all, brought;
    for (const Json* from : {list, files}) if (from) for (const auto& a : from->items()) {
        const char* what = from == list ? "addons" : "files";
        Reader e(a, what, error);
        e.text("id", true, 64);
        e.text("name", true, 100);
        e.text("version", true, 30);
        e.text("description", false, 1000, true);
        e.text("author", false, 100, true);
        if (from == list) { e.text("source", true, 1000); e.boolean("own", true); }
        else e.text("path", true, 500);
        if (!e.finish()) return invalid(error);
        if (!validAddonId(e.out.find("id")->string())) return invalid(std::string(what) + " has an invalid id");
        for (const char* k : {"description", "author"}) if (!e.out.find(k)) e.out.set(k, "");
        (from == list ? all : brought).push_back(std::move(e.out));
    }
    onlineUntil_ = r.out.find("state")->string() == "working" ? opt_.nowMs() + 90000 : 0;
    onlineMessage_ = r.out.find("message")->string();
    if (list) { online_ = std::move(all); onlineRead_ = opt_.nowMs(); }
    if (files) files_ = std::move(brought);
    if (const Json* v = r.out.find("quint")) offered_ = v->string();
    updateAt_ = 0;
    if (const Json* id = r.out.find("downloaded")) {
        std::string problem = "the addon is not there";
        if (opt_.packages && validAddonId(id->string())) problem = opt_.packages->install(id->string());
        if (!problem.empty()) onlineMessage_ = "Not installed: " + problem;
    }
    changed({"addons"});
    return done();
}

/* ---- settings: a form the addon describes and a page shows ---- */

Response App::putSettings(Context& c) {
    const AddonInfo* a = current(c.who);
    if (!a) return fail(409, "not_registered", "register again first");
    std::string error;
    Reader r(c.body, "", error);
    const Json* list = r.list("fields", 50);
    if (!r.finish() || !list) return invalid(error);
    std::vector<Json> fields;
    std::set<std::string> keys;
    for (std::size_t i = 0; i < list->items().size(); ++i) {
        const std::string where = "fields[" + std::to_string(i) + "]";
        Reader f(list->items()[i], where, error);
        f.text("key", true, 64);
        f.choice("type", {"text", "password", "toggle", "choice", "button", "info", "page"});
        f.text("label", true, 200);
        f.text("help", false, 1000);
        const Json* t = f.out.find("type");
        const std::string type = t ? t->string() : "";
        // A password never leaves the addon: only whether there is one.
        if (type == "toggle" || type == "password") f.boolean("value", type == "toggle");
        else if (type != "button") f.text("value", type != "info", 1000, true);
        // A page of the addon itself, shown in ours: only one that this console serves.
        if (const Json* v = f.out.find("value"); type == "page" && v && v->isString()) {
            const std::string& u = v->string();
            const auto port = u.rfind("http://127.0.0.1:", 0) == 0 ? u.find_first_not_of("0123456789", 17) : std::string::npos;
            if (port == std::string::npos || port == 17 || port > 22 || u[port] != '/') return invalid(where + ".value is not an address on this console");
        }
        if (type == "choice") f.texts("options", 50, 200);
        if (!f.finish()) return invalid(error);
        if (!keys.insert(f.out.find("key")->string()).second) return invalid(where + ".key is used twice");
        fields.push_back(std::move(f.out));
    }
    addons_[c.who.addonId].settings = std::move(fields);
    changed({"addons"});
    return done();
}

Response App::getSettings(Context& c) {
    const auto a = addons_.find(c.args[0]);
    if (a == addons_.end()) return fail(404, "unknown_addon", "no such addon");
    Json fields = Json::array(), out = Json::object();
    for (const auto& f : a->second.settings) fields.push(f);
    out.set("fields", std::move(fields));
    return ok(std::move(out));
}

Response App::postSetting(Context& c) {
    const auto a = addons_.find(c.args[0]);
    if (a == addons_.end()) return fail(404, "unknown_addon", "no such addon");
    const Json* key = c.body.find("key");
    const Json* field = nullptr;
    for (const auto& f : a->second.settings) if (key && key->isString() && f.find("key")->string() == key->string()) field = &f;
    if (!field) return invalid("key is not a setting of this addon");
    const std::string type = field->find("type")->string();
    if (type == "info" || type == "page") return invalid("this field cannot be changed");
    std::string error;
    Reader r(c.body, "", error);
    r.text("key", true, 64);
    if (type == "toggle") r.boolean("value", true);
    else if (type != "button") r.text("value", true, 1000, true);
    if (!r.finish()) return invalid(error);
    if (type == "choice") {
        const auto& all = field->find("options")->items();
        const std::string& v = r.out.find("value")->string();
        if (std::none_of(all.begin(), all.end(), [&](const Json& o) { return o.string() == v; })) return invalid("value is not one of the options");
    }
    if (!reachable(a->second)) return fail(503, "addon_unreachable", "the addon is not listening");
    if (pending_.size() >= maxPending) return fail(503, "busy", "too many unanswered commands");
    Json command = Json::object(), out = Json::object();
    command.set("type", "setting");
    command.set("key", *r.out.find("key"));
    if (const Json* v = r.out.find("value")) command.set("value", *v);
    out.set("id", sendCommand(a->first, std::move(command)));
    return ok(std::move(out), 202);
}

void App::clearState() {
    if (audioKind_ != "none") out().close();
    audioKind_ = "none";
    audioFrames_ = 0;
    nowPlaying_ = Json();
    queue_.clear();
    queueIndex_ = -1;
    volume_.reset();
}

void App::setActive(const std::string& id) {
    clearState();
    active_ = id;
    Json e = Json::object();
    e.set("type", "activeChanged");
    e.set("addonId", id.empty() ? Json() : Json(id));
    emit(Admin | Card | Addon, "", std::move(e));
    changed({"addons", "nowPlaying", "queue", "playlists", "volume", "audio"});
}

/* ---- state ---- */

Json App::nowPlayingJson() const {
    if (nowPlaying_.isNull()) return Json();
    Json j = nowPlaying_;
    if (j.find("state")->string() == "playing") {
        double at = j.find("positionMs")->number() + double(opt_.nowMs() - positionAt_);
        if (const Json* d = j.find("durationMs")) at = std::min(at, d->number());
        j.set("positionMs", at);
    }
    return j;
}

Response App::getStatus(Context&) {
    Json j = Json::object();
    j.set("name", "quint");
    j.set("version", MB_VERSION);
    j.set("apiVersion", 1);
    j.set("audioSink", out().name());
    j.set("deviceName", *prefs_.find("deviceName"));
    return ok(std::move(j));
}

Response App::getState(Context&) {
    Json j = Json::object(), queue = Json::object(), playlists = Json::object(), audio = Json::object();
    const auto a = addons_.find(active_);
    j.set("revision", revision_);
    j.set("seq", seq_);
    j.set("activeAddon", a == addons_.end() ? Json() : addonJson(a->first, a->second));
    j.set("nowPlaying", nowPlayingJson());
    queue.set("total", std::uint64_t(queue_.size()));
    queue.set("currentIndex", queueIndex_);
    j.set("queue", std::move(queue));
    playlists.set("total", std::uint64_t(a == addons_.end() ? 0 : a->second.playlistOrder.size()));
    j.set("playlists", std::move(playlists));
    j.set("volume", volume_ ? Json(*volume_) : Json());
    audio.set("kind", audioKind_);
    audio.set("framesReceived", audioFrames_);
    audio.set("output", output_.empty() ? Json() : Json(output_));
    audio.set("volume", outputVolume_ ? Json(*outputVolume_) : Json());
    audio.set("volumeRequest", volumeRequest_);
    if (audioKind_ == "url") {
        const auto s = out().status();
        audio.set("state", s.state);
        audio.set("positionMs", s.positionMs);
        audio.set("durationMs", s.durationMs < 0 ? Json() : Json(s.durationMs));
        audio.set("error", s.error.empty() ? Json() : Json(s.error));
    }
    j.set("audio", std::move(audio));
    return ok(std::move(j));
}

Response App::putNowPlaying(Context& c) {
    if (auto no = requireActive(c, nullptr)) return *no;
    std::string error;
    Reader r(c.body, "", error);
    r.choice("state", {"playing", "paused", "buffering", "stopped"});
    const Json* state = r.out.find("state");
    r.text("itemId", false, 512);
    r.text("title", !(state && state->string() == "stopped"), 500);
    r.texts("artists", 20, 300);
    r.text("album", false, 500);
    r.url("artUrl", false);
    r.integer("durationMs", false, 0, maxMs);
    r.integer("positionMs", false, 0, maxMs);
    r.boolean("shuffle", false);
    r.choice("repeat", {"off", "one", "all"}, false);
    if (!r.finish()) return invalid(error);
    if (!r.out.find("positionMs")) r.out.set("positionMs", 0);
    nowPlaying_ = std::move(r.out);
    positionAt_ = opt_.nowMs();
    changed({"nowPlaying"});
    return done();
}

Response App::putQueue(Context& c) {
    if (auto no = requireActive(c, "queue.read")) return *no;
    std::string error;
    std::vector<Json> items;
    Reader r(c.body, "", error);
    const Json* list = r.list("items", maxQueue);
    if (list && !readItems(*list, true, items, error)) return invalid(error);
    r.integer("currentIndex", true, -1, double(items.size()) - 1);
    if (!r.finish()) return invalid(error);
    queue_ = std::move(items);
    queueIndex_ = r.out.find("currentIndex")->integer();
    changed({"queue"});
    return done();
}

Response App::getQueue(Context& c) {
    std::size_t offset = 0, limit = 0;
    if (!paging(c.request, offset, limit)) return invalid("offset or limit is out of range");
    Json out = page(queue_, offset, limit);
    out.set("currentIndex", queueIndex_);
    return ok(std::move(out));
}

Response App::putPlaylists(Context& c) {
    if (auto no = requireCapability(c, "playlists.read")) return *no;
    std::string error;
    Reader r(c.body, "", error);
    const Json* list = r.list("playlists", maxPlaylists);
    if (!r.finish()) return invalid(error);
    AddonInfo& mine = addons_[c.who.addonId];
    std::vector<std::string> order;
    std::map<std::string, Playlist> next;
    for (std::size_t i = 0; i < list->items().size(); ++i) {
        const std::string where = "playlists[" + std::to_string(i) + "]";
        Reader p(list->items()[i], where, error);
        p.text("id", true, 512);
        p.text("name", true, 500);
        p.text("description", false, 1000, true);
        p.url("artUrl", false);
        p.integer("itemCount", false, 0, 1000000);
        if (!p.finish()) return invalid(error);
        const std::string id = p.out.find("id")->string();
        Playlist entry;
        // Items already sent stay, so refreshing the list does not empty open playlists.
        if (const auto old = mine.playlists.find(id); old != mine.playlists.end()) { entry.loaded = old->second.loaded; entry.items = old->second.items; }
        entry.info = std::move(p.out);
        if (!next.emplace(id, std::move(entry)).second) return invalid(where + ".id is used twice");
        order.push_back(id);
    }
    mine.playlistOrder = std::move(order);
    mine.playlists = std::move(next);
    changed({"playlists"});
    return done();
}

// An addon sees its own playlists, everyone else those of the active addon.
const std::string& App::browsed(const Context& c) const { return c.who.role == Addon ? c.who.addonId : active_; }
Response App::getPlaylists(Context& c) { return playlistPage(c, browsed(c)); }
Response App::getPlaylistItems(Context& c) { return playlistItemPage(c, browsed(c), c.args[0]); }
Response App::getAddonPlaylists(Context& c) {
    return addons_.count(c.args[0]) ? playlistPage(c, c.args[0]) : fail(404, "unknown_addon", "no such addon");
}
Response App::getAddonPlaylistItems(Context& c) {
    return addons_.count(c.args[0]) ? playlistItemPage(c, c.args[0], c.args[1]) : fail(404, "unknown_addon", "no such addon");
}

Response App::playlistPage(Context& c, const std::string& addonId) {
    std::size_t offset = 0, limit = 0;
    if (!paging(c.request, offset, limit)) return invalid("offset or limit is out of range");
    std::vector<Json> all;
    if (const auto a = addons_.find(addonId); a != addons_.end()) {
        for (const auto& id : a->second.playlistOrder) {
            const auto& p = a->second.playlists.at(id);
            Json j = p.info;
            j.set("loaded", p.loaded);
            all.push_back(std::move(j));
        }
    }
    return ok(page(all, offset, limit));
}

Response App::putPlaylistItems(Context& c) {
    if (auto no = requireCapability(c, "playlists.read")) return *no;
    auto& mine = addons_[c.who.addonId].playlists;
    const auto it = mine.find(c.args[0]);
    if (it == mine.end()) return fail(404, "unknown_playlist", "no such playlist");
    std::string error;
    std::vector<Json> items;
    Reader r(c.body, "", error);
    const Json* list = r.list("items", maxPlaylistItems);
    if (!r.finish() || !readItems(*list, false, items, error)) return invalid(error);
    it->second.items = std::move(items);
    it->second.loaded = true;
    changed({"playlists"});
    return done();
}

Response App::playlistItemPage(Context& c, const std::string& addonId, const std::string& playlistId) {
    const auto a = addons_.find(addonId);
    if (a == addons_.end()) return fail(404, "unknown_playlist", "no such playlist");
    const auto it = a->second.playlists.find(playlistId);
    if (it == a->second.playlists.end()) return fail(404, "unknown_playlist", "no such playlist");
    if (!it->second.loaded) return fail(409, "not_loaded", "send a loadPlaylist command, then wait for playlists to change");
    std::size_t offset = 0, limit = 0;
    if (!paging(c.request, offset, limit)) return invalid("offset or limit is out of range");
    return ok(page(it->second.items, offset, limit));
}

Response App::putVolume(Context& c) {
    if (auto no = requireActive(c, "volume")) return *no;
    std::string error;
    Reader r(c.body, "", error);
    r.integer("value", true, 0, 100);
    if (!r.finish()) return invalid(error);
    volume_ = int(r.out.find("value")->integer());
    changed({"volume"});
    return done();
}

/* ---- audio ---- */

Response App::putAudio(Context& c) {
    if (auto no = requireActive(c, nullptr)) return *no;
    std::string error;
    Reader r(c.body, "", error);
    r.choice("kind", {"url", "pcm"});
    const Json* kind = r.out.find("kind");
    const bool url = kind && kind->string() == "url";
    if (url) {
        r.url("url", true);
        r.text("mimeType", false, 100);
    }
    if (!r.finish()) return invalid(error);
    if (auto no = requireActive(c, url ? "audio.url" : "audio.pcm")) return *no;
    AudioSource source;
    source.kind = r.out.find("kind")->string();
    if (url) source.url = r.out.find("url")->string();
    if (const Json* m = r.out.find("mimeType")) source.mimeType = m->string();
    source_ = std::move(source);
    soundAt_ = 0;
    const bool opened = out().open(opt_.sound ? opt_.sound(source_, prefs_) : source_, error);
    wantPlaying_ = false;
    audioKind_ = opened ? source_.kind : "none";
    audioFrames_ = 0;
    audioState_ = audioKind_ == "url" ? out().status().state : "";
    changed({"audio"});
    return opened ? done() : fail(502, "sink_failed", error);
}

Response App::deleteAudio(Context& c) {
    if (auto no = requireActive(c, nullptr)) return *no;
    if (audioKind_ != "none") {
        out().close();
        audioKind_ = "none";
        audioFrames_ = 0;
        changed({"audio"});
    }
    return done();
}

Response App::putPlayback(Context& c) {
    if (auto no = requireActive(c, "audio.url")) return *no;
    std::string error;
    Reader r(c.body, "", error);
    r.boolean("playing", true);
    r.integer("positionMs", false, 0, maxMs);
    if (!r.finish()) return invalid(error);
    if (audioKind_ != "url") return fail(409, "no_url_source", "set a url audio source first");
    if (const Json* at = r.out.find("positionMs")) out().seek(at->integer());
    wantPlaying_ = r.out.find("playing")->boolean();
    if (wantPlaying_) out().play(); else out().pause();
    return done();  // tick() tells everyone what came of it
}

// Two directions: an addon asks for a volume, which the card script gives to the console's player; and
// the card script reports what the player has.
Response App::putOutputVolume(Context& c) {
    const bool asked = c.who.role == Addon;
    if (asked) if (auto no = requireActive(c, nullptr)) return *no;
    std::string error;
    Reader r(c.body, "", error);
    r.integer("value", true, 0, 100);
    if (!r.finish()) return invalid(error);
    const int value = int(r.out.find("value")->integer());
    const auto now = opt_.nowMs();
    // Right after a request, a report is still about the volume from before it.
    if (!asked && volumeRequest_ && now - requestedAt_ < 1500) return done();
    if (asked) { ++volumeRequest_; requestedAt_ = now; }
    if (asked || outputVolume_ != value) { outputVolume_ = value; changed({"audio"}); }
    return done();
}

/* An addon can be the place where the sound goes, for example into a game. The music goes on there where it was. */

void App::setOutput(const std::string& addonId) {
    if (output_ == addonId) return;
    const bool url = audioKind_ == "url";
    const auto was = url ? out().status() : AudioStatus();
    if (audioKind_ != "none") out().close();
    output_ = addonId;
    outputAt_ = opt_.nowMs();
    if (url) reopen(was); else audioKind_ = "none";
    changed({"audio"});
}

// The song goes on where it was.
void App::reopen(const AudioStatus& was) {
    std::string error;
    soundAt_ = 0;
    if (!out().open(opt_.sound ? opt_.sound(source_, prefs_) : source_, error)) { audioKind_ = "none"; audioState_.clear(); return; }
    const bool over = was.state == "ended" || was.state == "failed";
    // Live sound has no places to jump to.
    const Json* length = nowPlaying_.isNull() ? nullptr : nowPlaying_.find("durationMs");
    if (length && was.positionMs > 0 && !over) out().seek(was.positionMs);
    if (wantPlaying_ && !over && was.state != "paused") out().play();
    audioState_ = out().status().state;
}

void App::tellOutput() {
    Json e;
    if (!relay_.news(e) || output_.empty()) return;
    e.set("type", "output");
    emit(Addon, output_, std::move(e));
}

Response App::putOutput(Context& c) {
    if (auto no = requireCapability(c, "audio.output")) return *no;
    std::string error;
    Reader r(c.body, "", error);
    r.boolean("active", true);
    if (!r.finish()) return invalid(error);
    const std::string& id = c.who.addonId;
    const bool want = r.out.find("active")->boolean();
    if (want && opt_.disabled.count(id)) return fail(409, "addon_disabled", "this addon is turned off");
    if (want && !output_.empty() && output_ != id) return fail(409, "output_taken", "another addon is the output");
    if (want) setOutput(id);
    else if (output_ == id) setOutput("");
    outputAt_ = opt_.nowMs();
    Json j = Json::object();
    j.set("enabled", !opt_.disabled.count(id));
    j.set("active", output_ == id);
    return ok(std::move(j));
}

Response App::putOutputStatus(Context& c) {
    if (auto no = requireCapability(c, "audio.output")) return *no;
    if (output_ != c.who.addonId) return fail(409, "not_output", "become the output first");
    std::string error;
    Reader r(c.body, "", error);
    r.integer("source", true, 0, maxMs);
    r.integer("jump", true, 0, maxMs);
    r.choice("state", {"loading", "playing", "paused", "ended", "failed"});
    r.integer("positionMs", true, 0, maxMs);
    r.integer("durationMs", false, 0, maxMs);
    r.text("error", false, 500);
    if (!r.finish()) return invalid(error);
    outputAt_ = opt_.nowMs();
    const Json *d = r.out.find("durationMs"), *why = r.out.find("error");
    relay_.report(std::uint64_t(r.out.find("source")->integer()), std::uint64_t(r.out.find("jump")->integer()),
        {r.out.find("state")->string(), r.out.find("positionMs")->integer(), d ? d->integer() : -1, why ? why->string() : ""});
    return done();
}

bool App::acceptsPcm(const Principal& who) const {
    return current(who) && active_ == who.addonId && audioKind_ == "pcm";
}

bool App::writePcm(const Principal& who, const unsigned char* data, std::size_t bytes) {
    if (!acceptsPcm(who) || bytes % 4) return false;
    out().write(data, bytes / 4);
    audioFrames_ += bytes / 4;
    return true;
}

/* ---- commands ---- */

std::string App::sendCommand(const std::string& addonId, Json command) {
    const std::string id = "c" + std::to_string(++commandCounter_);
    pending_[id] = {addonId, opt_.nowMs() + opt_.commandTimeoutMs};
    Json e = Json::object();
    e.set("type", "command");
    e.set("id", id);
    e.set("command", std::move(command));
    emit(Addon, addonId, std::move(e));
    return id;
}

Response App::postCommand(Context& c) {
    std::string error;
    Reader r(c.body, "", error);
    r.choice("type", {"play", "pause", "stop", "next", "previous", "seek", "setShuffle", "setRepeat", "setVolume", "like", "playItem", "queueAdd", "queueRemove",
        "queueMove", "loadPlaylist", "playlistCreate", "playlistDelete", "playlistAdd", "playlistRemove"});
    const Json* t = r.out.find("type");
    const std::string type = t ? t->string() : "";
    const char* capability = "transport";
    if (type == "seek") r.integer("positionMs", true, 0, maxMs);
    else if (type == "setShuffle") { capability = "shuffle"; r.boolean("on", true); }
    else if (type == "setRepeat") { capability = "repeat"; r.choice("mode", {"off", "one", "all"}); }
    else if (type == "setVolume") { capability = "volume"; r.integer("value", true, 0, 100); }
    else if (type == "like") { capability = "like"; r.text("itemId", true, 512); r.boolean("on", true); }
    else if (type == "playItem") { r.text("itemId", true, 512); r.text("playlistId", false, 512); }
    else if (type == "queueAdd") { capability = "queue.write"; r.text("itemId", true, 512); r.text("playlistId", false, 512); r.integer("index", false, 0, maxQueue); }
    else if (type == "queueRemove") { capability = "queue.write"; r.text("itemId", true, 512); }
    else if (type == "queueMove") { capability = "queue.write"; r.text("itemId", true, 512); r.integer("index", true, 0, maxQueue); }
    else if (type == "loadPlaylist") { capability = "playlists.read"; r.text("playlistId", true, 512); r.text("addonId", false, 64); }
    else if (type == "playlistCreate") { capability = "playlists.write"; r.text("name", true, 500); }
    else if (type == "playlistDelete") { capability = "playlists.write"; r.text("playlistId", true, 512); }
    else if (type == "playlistAdd" || type == "playlistRemove") { capability = "playlists.write"; r.text("playlistId", true, 512); r.text("itemId", true, 512); }
    if (!r.finish()) return invalid(error);
    // Browsing may ask an addon that is not the active one.
    const Json* other = r.out.find("addonId");
    const std::string target = other ? other->string() : active_;
    if (other && !addons_.count(target)) return fail(404, "unknown_addon", "no such addon");
    const auto a = addons_.find(target);
    if (a == addons_.end()) return fail(409, "no_active_addon", "activate an addon first");
    if (!has(a->second, capability)) return fail(409, "not_supported", std::string("the addon does not declare ") + capability);
    if (!reachable(a->second)) return fail(503, "addon_unreachable", "the addon is not listening");
    if (pending_.size() >= maxPending) return fail(503, "busy", "too many unanswered commands");
    Json out = Json::object();
    out.set("id", sendCommand(target, std::move(r.out)));
    return ok(std::move(out), 202);
}

Response App::postCommandResult(Context& c) {
    std::string error;
    Reader r(c.body, "", error);
    r.boolean("ok", true);
    r.text("message", false, 500, true);
    if (!r.finish()) return invalid(error);
    const auto it = pending_.find(c.args[0]);
    if (it == pending_.end() || it->second.addonId != c.who.addonId) return fail(404, "unknown_command", "no such unanswered command");
    pending_.erase(it);
    const Json* message = r.out.find("message");
    emit(Admin | Card, "", commandResult(c.args[0], r.out.find("ok")->boolean(), message ? *message : Json()));
    return done();
}

void App::failPending(const std::string& addonId, const char* message) {
    for (auto it = pending_.begin(); it != pending_.end();) {
        if (it->second.addonId != addonId) { ++it; continue; }
        emit(Admin | Card, "", commandResult(it->first, false, message));
        it = pending_.erase(it);
    }
}

void App::tick() {
    const auto now = opt_.nowMs();
    for (auto it = pending_.begin(); it != pending_.end();) {
        if (it->second.deadline > now) { ++it; continue; }
        emit(Admin | Card, "", commandResult(it->first, false, "timeout"));
        it = pending_.erase(it);
    }
    if (onlineUntil_ && onlineUntil_ <= now) {
        onlineUntil_ = 0;
        onlineMessage_ = "The online store did not answer. Try again.";
        changed({"addons"});
    }
    // The output says something every second. Without it the console plays again.
    if (!output_.empty() && now - outputAt_ > 8000) { setOutput(""); }
    if (wantPlaying_ && audioKind_ == "url" && audioState_ == "playing") playedAt_ = now;
    if (soundAt_ && now >= soundAt_) {
        soundAt_ = 0;
        // One that is over is heard with the new settings when it starts again.
        if (const auto was = audioKind_ == "url" ? out().status() : AudioStatus(); audioKind_ == "url") { out().close(); reopen(was); changed({"audio"}); }
    }
    tellOutput();
    updateAlone();
    if (audioKind_ != "url") return;
    if (auto state = out().status().state; state != audioState_) {
        audioState_ = std::move(state);
        changed({"audio"});
    }
}

}  // namespace mb
