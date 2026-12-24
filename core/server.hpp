// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP/1.1 and WebSocket on 127.0.0.1, one thread, one poll() loop.
#pragma once
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include "app.hpp"

namespace mb {

std::string sha1(const std::string& in);
std::string base64(const std::string& in);

class Server {
public:
    Server(App& app, std::function<std::int64_t()> nowMs) : app_(app), now_(std::move(nowMs)) {}
    ~Server();
    Server(const Server&) = delete;
    Server& operator=(const Server&) = delete;

    // Port 0 picks a free one.
    bool listenLoopback(std::uint16_t port, std::string& error);
    std::uint16_t port() const { return port_; }
    // Waits up to timeoutMs, then does all work that is due. extraFd may be -1.
    void turn(int timeoutMs, int extraFd, bool& extraReadable);

private:
    struct Connection {
        enum Mode { Http, Parked, Events, Pcm, Dead };
        int fd = -1;
        Mode mode = Http;
        std::string in, out;
        std::size_t sent = 0;
        bool closing = false;  // send `out`, then close
        bool sentFin = false;
        bool keepAlive = true, countsAsStream = false;
        std::int64_t lastActivity = 0, requestStarted = 0, waitUntil = 0, lastPing = 0, closeBy = 0;
        std::uint64_t since = 0;
        std::string token;
        Principal who;
        unsigned messageOpcode = 0;
        std::string message;
    };
    void accept();
    void receive(Connection& c);
    void flush(Connection& c);
    void drop(Connection& c);
    void service(Connection& c);
    bool nextRequest(Connection& c);
    void respond(Connection& c, int status, const Json& body, bool keepAlive);
    void openWebSocket(Connection& c, const Request& q, std::map<std::string, std::string>& headers);
    void sendFrame(Connection& c, unsigned opcode, const std::string& payload);
    void closeWebSocket(Connection& c, unsigned code, const std::string& why);
    void readFrames(Connection& c);

    App& app_;
    std::function<std::int64_t()> now_;
    int listener_ = -1;
    std::uint16_t port_ = 0;
    std::vector<std::unique_ptr<Connection>> connections_;
};

}  // namespace mb
