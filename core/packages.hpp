// SPDX-License-Identifier: GPL-3.0-or-later
// Addons as folders. DIR/store/ID holds what can be installed, DIR/addons/ID what is installed; both have
// addon.json (id, name, version, description, author), addon.elf and any files the addon needs.
#pragma once
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

#include "json.hpp"

namespace mb {

class Packages {
public:
    // launch starts a program and returns at once. delayMs leaves an old copy the time to end.
    using Launch = std::function<void(const std::string& file, int delayMs)>;
    Packages(std::string dir, Launch launch) : dir_(std::move(dir)), launch_(std::move(launch)) {}

    Json list() const;                         // [{id, name, version, description, author, installedVersion, available}]
    std::vector<std::string> installed() const;
    void start(const std::string& id) const;
    // "" or a reason. The id must be a valid addon id. A failed install leaves an older one in place.
    std::string install(const std::string& id) const;
    std::string remove(const std::string& id) const;
    std::string icon(const std::string& id) const;  // a PNG, or empty
    bool isInstalled(const std::string& id) const;
    bool known(const std::string& id) const;
    // Has the store folder a newer version of what is installed, from the same maker (Quint)?
    bool updatable(const std::string& id) const;
    bool fromQuint(const std::string& id) const;  // installed, and not from a file or another store
    // The version of Quint itself that was downloaded and waits in DIR/update, or "".
    std::string readyVersion() const;
    std::string startReady() const;               // "" or a reason
    // The online store (addons/online): a program that does one job and reports through the API. "" or a reason.
    std::string online(const Json& job) const;
    Json sources() const;                      // addresses of other people's catalogues
    bool saveSources(const Json& list) const;

private:
    std::string dir_;
    Launch launch_;
};

bool validAddonId(const std::string& s);
// Numbers in versions count as numbers: 1.10 comes after 1.9.
bool newerVersion(const std::string& a, const std::string& b);

}  // namespace mb
