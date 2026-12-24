// SPDX-License-Identifier: GPL-3.0-or-later
#include "packages.hpp"

#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <map>

namespace mb {
namespace {

std::vector<std::string> entries(const std::string& dir) {
    std::vector<std::string> out;
    if (DIR* d = opendir(dir.c_str())) {
        while (const dirent* e = readdir(d)) if (e->d_name[0] != '.') out.emplace_back(e->d_name);
        closedir(d);
    }
    std::sort(out.begin(), out.end());
    return out;
}

bool plainFile(const std::string& path) {
    struct stat s{};
    return lstat(path.c_str(), &s) == 0 && S_ISREG(s.st_mode);
}

std::string readText(const std::string& path) {
    std::string text;
    if (FILE* f = std::fopen(path.c_str(), "rb")) {
        char part[4096];
        for (std::size_t n; text.size() < 65536 && (n = std::fread(part, 1, sizeof part, f)) > 0;) text.append(part, n);
        std::fclose(f);
    }
    return text;
}
Json readObject(const std::string& path) {
    Json j;
    std::string error;
    return Json::parse(readText(path), j, error) && j.isObject() ? j : Json();
}
std::string member(const Json& j, const char* name) {
    const Json* v = j.isObject() ? j.find(name) : nullptr;
    return v && v->isString() ? v->string() : "";
}

// The description of the addon in this folder, or null.
Json describe(const std::string& dir, const std::string& id) {
    Json out = Json::object();
    if (!validAddonId(id) || !plainFile(dir + "/addon.elf") || !plainFile(dir + "/addon.json")) return Json();
    const Json j = readObject(dir + "/addon.json");
    if (member(j, "id") != id) return Json();
    for (const char* k : {"id", "name", "version", "description", "author"}) {
        const Json* v = j.find(k);
        out.set(k, v && v->isString() ? *v : Json(""));
    }
    if (out.find("name")->string().empty()) out.set("name", id);
    return out;
}

// Replaced in one step.
bool save(const std::string& path, const std::string& text) {
    const std::string part = path + ".new";
    FILE* f = std::fopen(part.c_str(), "wb");
    if (!f) return false;
    const bool written = std::fwrite(text.data(), 1, text.size(), f) == text.size();
    if (std::fclose(f) == 0 && written && rename(part.c_str(), path.c_str()) == 0) return true;
    unlink(part.c_str());
    return false;
}

bool copy(const std::string& from, const std::string& to) {
    const int in = open(from.c_str(), O_RDONLY | O_NOFOLLOW);
    if (in < 0) return false;
    const int out = open(to.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0700);
    bool good = out >= 0;
    std::vector<char> part(1 << 18);
    while (good) {
        const auto n = read(in, part.data(), part.size());
        if (n < 0) good = false;
        if (n <= 0) break;
        for (ssize_t at = 0; good && at < n;) {
            const auto w = write(out, part.data() + at, std::size_t(n - at));
            if (w <= 0) good = false; else at += w;
        }
    }
    if (out >= 0 && close(out)) good = false;
    close(in);
    return good;
}

void clear(const std::string& dir) {
    for (const auto& f : entries(dir)) unlink((dir + "/" + f).c_str());
    rmdir(dir.c_str());
}

}  // namespace

bool validAddonId(const std::string& s) {
    if (s.empty() || s.size() > 64 || s[0] == '.' || s[0] == '-') return false;
    return std::all_of(s.begin(), s.end(), [](char c) { return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-'; });
}

bool newerVersion(const std::string& a, const std::string& b) {
    std::size_t i = 0, j = 0;
    const auto next = [](const std::string& s, std::size_t& at) {
        while (at < s.size() && (s[at] < '0' || s[at] > '9')) ++at;
        std::uint64_t n = 0;
        for (; at < s.size() && s[at] >= '0' && s[at] <= '9'; ++at) if (n < 1u << 30) n = n * 10 + std::uint64_t(s[at] - '0');
        return n;
    };
    while (i < a.size() || j < b.size()) if (const auto x = next(a, i), y = next(b, j); x != y) return x > y;
    return false;
}

Json Packages::list() const {
    std::map<std::string, Json> all;
    for (const auto& id : entries(dir_ + "/store")) {
        Json j = describe(dir_ + "/store/" + id, id);
        if (j.isNull()) continue;
        j.set("available", true);
        j.set("installedVersion", Json());
        all[id] = std::move(j);
    }
    for (const auto& id : installed()) {
        Json j = describe(dir_ + "/addons/" + id, id);
        const Json version = *j.find("version");
        if (const auto it = all.find(id); it != all.end()) it->second.set("installedVersion", version);
        else { j.set("available", false); j.set("installedVersion", version); all[id] = std::move(j); }
    }
    Json out = Json::array();
    for (auto& [id, j] : all) out.push(std::move(j));
    return out;
}

std::vector<std::string> Packages::installed() const {
    auto all = entries(dir_ + "/addons");
    std::erase_if(all, [&](const std::string& id) { return describe(dir_ + "/addons/" + id, id).isNull(); });
    return all;
}

std::string Packages::icon(const std::string& id) const {
    std::string out;
    if (!validAddonId(id)) return out;
    for (const char* from : {"/addons/", "/store/", "/online/icons/"}) {
        const std::string path = dir_ + from + id + (std::string(from) == "/online/icons/" ? ".png" : "/icon.png");
        struct stat s{};
        if (lstat(path.c_str(), &s) || !S_ISREG(s.st_mode) || s.st_size > 1 << 20) continue;
        if (FILE* f = std::fopen(path.c_str(), "rb")) {
            out.resize(std::size_t(s.st_size));
            out.resize(std::fread(out.data(), 1, out.size(), f));
            std::fclose(f);
            if (out.compare(0, 4, "\x89PNG") == 0) return out;
            out.clear();
        }
    }
    return out;
}

bool Packages::isInstalled(const std::string& id) const { return !describe(dir_ + "/addons/" + id, id).isNull(); }
bool Packages::fromQuint(const std::string& id) const {
    return isInstalled(id) && member(readObject(dir_ + "/addons/" + id + "/addon.json"), "origin").empty();
}
bool Packages::updatable(const std::string& id) const {
    const std::string here = dir_ + "/store/" + id;
    const Json offer = describe(here, id);
    return !offer.isNull() && fromQuint(id) && member(readObject(here + "/addon.json"), "origin").empty() &&
        newerVersion(member(offer, "version"), member(describe(dir_ + "/addons/" + id, id), "version"));
}
std::string Packages::readyVersion() const { return plainFile(dir_ + "/update/quint.elf") ? member(readObject(dir_ + "/update/quint.json"), "version") : ""; }
std::string Packages::startReady() const {
    if (readyVersion().empty()) return "no new version was downloaded";
    launch_(dir_ + "/update/quint.elf", 500);
    return "";
}
bool Packages::known(const std::string& id) const {
    return !describe(dir_ + "/store/" + id, id).isNull() || isInstalled(id);
}

void Packages::start(const std::string& id) const { launch_(dir_ + "/addons/" + id + "/addon.elf", 0); }

std::string Packages::install(const std::string& id) const {
    const std::string from = dir_ + "/store/" + id, to = dir_ + "/addons/" + id;
    if (describe(from, id).isNull()) return "this addon is not in the store";
    const bool update = !describe(to, id).isNull();
    if ((mkdir((dir_ + "/addons").c_str(), 0755) && errno != EEXIST) || (mkdir(to.c_str(), 0755) && errno != EEXIST)) return "the folder could not be made";
    // First everything beside the old files, so that a full disk changes nothing.
    std::vector<std::string> files;
    for (const auto& f : entries(from)) if (plainFile(from + "/" + f)) files.push_back(f);
    bool good = true;
    for (const auto& f : files) good = good && copy(from + "/" + f, to + "/." + f + ".new");
    // addon.json last: a running copy ends when that one changes.
    std::stable_partition(files.begin(), files.end(), [](const std::string& f) { return f != "addon.json"; });
    for (const auto& f : files) {
        const std::string part = to + "/." + f + ".new";
        if (good) good = rename(part.c_str(), (to + "/" + f).c_str()) == 0;
        if (!good) unlink(part.c_str());
    }
    if (!good) { if (!update) clear(to); return "the files could not be copied"; }
    launch_(to + "/addon.elf", update ? 4000 : 0);
    return "";
}

std::string Packages::online(const Json& job) const {
    const std::string helper = dir_ + "/online/helper.elf";
    if (!plainFile(helper)) return "this version has no online store";
    if (!save(dir_ + "/online/job.json", job.dump())) return "the disk is full or cannot be written";
    launch_(helper, 0);
    return "";
}

Json Packages::sources() const {
    const std::string text = readText(dir_ + "/online/sources.json");
    std::string error;
    Json j, out = Json::array();
    if (Json::parse(text, j, error) && j.isArray()) for (const auto& s : j.items()) if (s.isString()) out.push(s);
    return out;
}
bool Packages::saveSources(const Json& list) const { return plainFile(dir_ + "/online/helper.elf") && save(dir_ + "/online/sources.json", list.dump()); }

std::string Packages::remove(const std::string& id) const {
    const std::string dir = dir_ + "/addons/" + id;
    if (describe(dir, id).isNull()) return "this addon is not installed";
    clear(dir);
    return access(dir.c_str(), F_OK) == 0 ? "some files could not be removed" : "";
}

}  // namespace mb
