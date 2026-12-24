// SPDX-License-Identifier: GPL-3.0-or-later
// Addon registry, state store, commands and events. No sockets and no console code.
#pragma once
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "json.hpp"
#include "packages.hpp"
#include "relay.hpp"
#include "sink.hpp"

#include "version.h"

namespace mb {

enum Role : unsigned { Admin = 1, Card = 2, Addon = 4 };

struct Principal {
    Role role = Admin;
    std::string addonId;        // only for Role::Addon
    std::uint64_t session = 0;  // changes when the addon registers again
};

struct Request {
    std::string method, path;
    std::map<std::string, std::string> query;
    std::string token, body;
};

struct Response {
    int status = 200;
    Json body;  // null: empty body
    // Set by the poll route when nothing is waiting: ask pollEvents again until this time.
    std::optional<std::int64_t> waitUntil;
    std::uint64_t waitSince = 0;
};

struct AppOptions {
    std::string adminKey, cardKey;
    std::function<std::int64_t()> nowMs;
    std::function<std::string()> newToken;
    std::int64_t addonTimeoutMs = 30000;
    std::int64_t commandTimeoutMs = 10000;
    std::size_t eventHistory = 1024;
    std::set<std::string> disabled;                                  // addons the user turned off
    std::function<bool(const std::set<std::string>&)> saveDisabled;  // may be empty; false: could not be saved
    Json preferences;                                                // as saved, or null
    std::function<bool(const Json&)> savePreferences;                // may be empty; false: could not be saved
    std::function<AudioSource(const AudioSource&, const Json& preferences)> sound;  // may be empty: the source to play instead
    std::int64_t checkAfterMs = -1;                                  // look for updates this long after the start; -1: never
    const Packages* packages = nullptr;                              // none: nothing can be installed
    std::string page;                                                // the settings page, with __KEY__ for the admin key
};

// Decodes %XX. False when malformed.
bool percentDecode(std::string_view in, bool plusIsSpace, std::string& out);

class App {
public:
    App(AppOptions options, AudioSink& sink);

    // The page for a person: it holds the admin key, so the server only gives it to its own address.
    std::string pageText() const;
    // Picture of an addon, for /icons/ID.png. No secret, so no token: the menus load it as a plain picture.
    std::string icon(const std::string& id) const { return opt_.packages ? opt_.packages->icon(id) : ""; }
    // Starts installed addons that are not running yet.
    void startInstalled();
    Response handle(const Request& request);
    std::optional<Principal> authenticate(const std::string& token);

    // Everything after `since` that this principal may see: {events, lastSeq, reset}.
    Json eventsSince(const Principal& who, std::uint64_t since, bool& any) const;
    std::uint64_t lastSeq() const { return seq_; }

    void eventStreamOpened(const Principal& who);
    void eventStreamClosed(const Principal& who);
    // False when this addon has no open PCM source.
    bool acceptsPcm(const Principal& who) const;
    bool writePcm(const Principal& who, const unsigned char* data, std::size_t bytes);

    // Expires unanswered commands and watches the audio output. Call often.
    void tick();

    static std::vector<std::string> routeList();

private:
    struct Playlist { Json info; bool loaded = false; std::vector<Json> items; };
    struct AddonInfo {
        std::string token;
        Json manifest;
        std::vector<std::string> capabilities;
        std::int64_t lastSeen = 0;
        int streams = 0;
        std::uint64_t session = 0;
        std::vector<std::string> playlistOrder;  // kept while another addon is active, so that every addon can be browsed
        std::map<std::string, Playlist> playlists;
        std::vector<Json> settings;
    };
    struct Event { std::uint64_t seq; unsigned roles; std::string addonId; Json body; };
    struct Pending { std::string addonId; std::int64_t deadline; };
    struct Context { const Request& request; const Principal& who; std::vector<std::string> args; Json body; };
    using Handler = Response (App::*)(Context&);
    struct Route { const char* method; const char* path; unsigned roles; bool hasBody; Handler handler; };
    static const std::vector<Route>& routes();

    Response getStatus(Context&);
    Response getState(Context&);
    Response listAddons(Context&);
    Response registerAddon(Context&);
    Response removeAddon(Context&);
    Response activateAddon(Context&);
    Response enableAddon(Context&);
    Response putSettings(Context&);
    Response listPackages(Context&);
    Response installPackage(Context&);
    Response removePackage(Context&);
    Response getOnline(Context&);
    Response refreshOnline(Context&);
    Response putOnlineSources(Context&);
    Response installOnline(Context&);
    Response installFile(Context&);
    Response putOnlineReport(Context&);
    Response downloadQuint(Context&);
    Response restartQuint(Context&);
    Response getPreferences(Context&);
    Response putPreferences(Context&);
    void updateAlone();
    bool inUse(const std::string& id) const;
    void reopen(const AudioStatus& was);
    std::optional<Response> startOnline(const Json& job, const std::string& message);
    Response getSettings(Context&);
    Response postSetting(Context&);
    Response putNowPlaying(Context&);
    Response putQueue(Context&);
    Response getQueue(Context&);
    Response putPlaylists(Context&);
    Response getPlaylists(Context&);
    Response getAddonPlaylists(Context&);
    Response getAddonPlaylistItems(Context&);
    Response playlistPage(Context&, const std::string& addonId);
    Response playlistItemPage(Context&, const std::string& addonId, const std::string& playlistId);
    const std::string& browsed(const Context&) const;
    std::optional<Response> requireCapability(const Context&, const char* capability) const;
    Response putPlaylistItems(Context&);
    Response getPlaylistItems(Context&);
    Response putVolume(Context&);
    Response putAudio(Context&);
    Response deleteAudio(Context&);
    Response putPlayback(Context&);
    Response putOutputVolume(Context&);
    Response putOutput(Context&);
    Response putOutputStatus(Context&);
    Response postCommand(Context&);
    Response postCommandResult(Context&);
    Response pollEvents(Context&);

    const AddonInfo* current(const Principal& who) const;
    std::optional<Response> requireActive(const Context&, const char* capability) const;
    bool reachable(const AddonInfo&) const;
    static bool has(const AddonInfo&, const std::string& capability);
    Json addonJson(const std::string& id, const AddonInfo&) const;
    Json nowPlayingJson() const;
    void emit(unsigned roles, std::string addonId, Json body);
    void changed(std::vector<std::string> parts);
    void clearState();
    AudioSink& out() { return output_.empty() ? sink_ : relay_; }
    void setOutput(const std::string& addonId);
    void tellOutput();
    void removeAddonNow(const std::string& id);
    void stopActive();
    void setActive(const std::string& id);
    void failPending(const std::string& addonId, const char* message);
    std::string sendCommand(const std::string& addonId, Json command);

    AppOptions opt_;
    AudioSink& sink_;          // the console's own
    RelaySink relay_;          // the addon that is the output instead, if there is one:
    std::string output_;
    std::int64_t outputAt_ = 0;  // when it last said something
    AudioSource source_;       // the open one
    bool wantPlaying_ = false;
    std::map<std::string, AddonInfo> addons_;
    std::string active_;
    std::uint64_t revision_ = 0, seq_ = 0, commandCounter_ = 0, sessionCounter_ = 0;
    std::deque<Event> events_;
    std::map<std::string, Pending> pending_;

    Json nowPlaying_;  // as sent by the addon, or null
    std::int64_t positionAt_ = 0;
    std::vector<Json> queue_;
    std::int64_t queueIndex_ = -1;
    std::optional<int> volume_;
    std::optional<int> outputVolume_;  // of the console's music, whichever addon plays
    std::uint64_t volumeRequest_ = 0;
    std::int64_t requestedAt_ = 0;
    std::string audioKind_ = "none";
    std::uint64_t audioFrames_ = 0;
    std::string audioState_;  // last one told, for url sources

    std::vector<Json> files_;  // .qnt files on USB drives, as last seen
    std::vector<Json> online_;  // what the catalogues offer, as last read
    std::string onlineMessage_;
    std::int64_t onlineUntil_ = 0;  // while its program works: until then it has to report again
    std::string offered_;  // the version of Quint on the internet
    Json prefs_;
    std::int64_t soundAt_ = 0;                // the sound settings changed: play it again with them then
    std::int64_t checkAt_ = 0, updateAt_ = 0, playedAt_ = -1;
    std::set<std::string> tried_;             // updates since the start, so that a bad one is not fetched again and again
    std::int64_t onlineRead_ = -1;  // when the catalogues were read
};

}  // namespace mb
