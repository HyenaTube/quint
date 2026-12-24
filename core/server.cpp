// SPDX-License-Identifier: GPL-3.0-or-later
#include "server.hpp"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cstring>

namespace mb {
namespace {

constexpr std::size_t maxHeader = 16 * 1024, maxBody = 2 * 1024 * 1024, maxMessage = 256 * 1024;
constexpr std::size_t maxPendingOutput = 4 * 1024 * 1024, maxConnections = 64;
constexpr std::int64_t requestTimeoutMs = 10000, idleTimeoutMs = 60000, pingEveryMs = 20000, closeTimeoutMs = 3000;

bool nonblocking(int fd) {
    const int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0) return true;
#ifdef __FreeBSD__
    // librespot-ps5 reports that ordinary payloads cannot use fcntl here and that Sony's
    // SO_NBIO socket option (0x1200) works. Not verified on our console yet.
    int on = 1;
    return setsockopt(fd, SOL_SOCKET, 0x1200, &on, sizeof on) == 0;
#else
    return false;
#endif
}

std::string lower(std::string s) {
    for (char& c : s) if (c >= 'A' && c <= 'Z') c = char(c + 32);
    return s;
}
std::string trim(const std::string& s) {
    const auto a = s.find_first_not_of(" \t"), b = s.find_last_not_of(" \t");
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}
bool listHas(const std::string& header, const char* word) {
    const std::string h = lower(header);
    for (std::size_t at = 0; at <= h.size();) {
        const auto end = std::min(h.find(',', at), h.size());
        if (trim(h.substr(at, end - at)) == word) return true;
        at = end + 1;
    }
    return false;
}

const char* reason(int status) {
    switch (status) {
    case 200: return "OK"; case 201: return "Created"; case 202: return "Accepted"; case 204: return "No Content";
    case 400: return "Bad Request"; case 401: return "Unauthorized"; case 403: return "Forbidden"; case 404: return "Not Found";
    case 405: return "Method Not Allowed"; case 408: return "Request Timeout"; case 409: return "Conflict"; case 411: return "Length Required";
    case 413: return "Content Too Large"; case 422: return "Unprocessable Content"; case 426: return "Upgrade Required";
    case 431: return "Request Header Fields Too Large"; case 502: return "Bad Gateway"; case 503: return "Service Unavailable";
    default: return "Error";
    }
}

Json errorBody(const char* code, const char* message) {
    Json e = Json::object(), b = Json::object();
    e.set("code", code);
    e.set("message", message);
    b.set("error", std::move(e));
    return b;
}

}  // namespace

std::string sha1(const std::string& in) {
    std::uint32_t h[5] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0};
    std::string m = in;
    m += char(0x80);
    while (m.size() % 64 != 56) m += '\0';
    const std::uint64_t bits = std::uint64_t(in.size()) * 8;
    for (int i = 7; i >= 0; --i) m += char(bits >> (i * 8) & 0xff);
    auto rol = [](std::uint32_t v, int n) { return v << n | v >> (32 - n); };
    for (std::size_t at = 0; at < m.size(); at += 64) {
        std::uint32_t w[80];
        for (std::size_t i = 0; i < 16; ++i) {
            w[i] = 0;
            for (std::size_t k = 0; k < 4; ++k) w[i] = w[i] << 8 | static_cast<unsigned char>(m[at + i * 4 + k]);
        }
        for (int i = 16; i < 80; ++i) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        std::uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; ++i) {
            const std::uint32_t f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
            const std::uint32_t k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
            const std::uint32_t t = rol(a, 5) + f + e + k + w[i];
            e = d; d = c; c = rol(b, 30); b = a; a = t;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
    std::string out;
    for (const std::uint32_t v : h) for (int i = 3; i >= 0; --i) out += char(v >> (i * 8) & 0xff);
    return out;
}

std::string base64(const std::string& in) {
    static const char t[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    for (std::size_t i = 0; i < in.size(); i += 3) {
        const std::size_t n = std::min<std::size_t>(3, in.size() - i);
        std::uint32_t v = 0;
        for (std::size_t k = 0; k < 3; ++k) v = v << 8 | (k < n ? static_cast<unsigned char>(in[i + k]) : 0u);
        out += t[v >> 18 & 63];
        out += t[v >> 12 & 63];
        out += n > 1 ? t[v >> 6 & 63] : '=';
        out += n > 2 ? t[v & 63] : '=';
    }
    return out;
}

Server::~Server() {
    for (auto& c : connections_) ::close(c->fd);
    if (listener_ >= 0) ::close(listener_);
}

bool Server::listenLoopback(std::uint16_t port, std::string& error) {
    listener_ = socket(AF_INET, SOCK_STREAM, 0);
    if (listener_ < 0) { error = std::strerror(errno); return false; }
    int yes = 1;
    setsockopt(listener_, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    socklen_t size = sizeof a;
    if (bind(listener_, reinterpret_cast<sockaddr*>(&a), sizeof a) || listen(listener_, 16) ||
        getsockname(listener_, reinterpret_cast<sockaddr*>(&a), &size) || !nonblocking(listener_)) {
        error = std::strerror(errno);
        return false;
    }
    port_ = ntohs(a.sin_port);
    return true;
}

void Server::accept() {
    for (;;) {
        const int fd = ::accept(listener_, nullptr, nullptr);
        if (fd < 0) return;
        if (connections_.size() >= maxConnections || !nonblocking(fd)) { ::close(fd); continue; }
        int yes = 1;
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof yes);
#ifdef SO_NOSIGPIPE
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes);
#endif
        auto c = std::make_unique<Connection>();
        c->fd = fd;
        c->lastActivity = now_();
        connections_.push_back(std::move(c));
    }
}

void Server::drop(Connection& c) {
    if (c.countsAsStream) { app_.eventStreamClosed(c.who); c.countsAsStream = false; }
    c.mode = Connection::Dead;
}

void Server::receive(Connection& c) {
    char buffer[64 * 1024];
    // Bounded per turn, so one fast sender cannot starve the others.
    for (int turn = 0; turn < 4; ++turn) {
        const auto n = recv(c.fd, buffer, sizeof buffer, 0);
        if (n == 0) return drop(c);
        if (n < 0) {
            if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) drop(c);
            return;
        }
        c.lastActivity = now_();
        if (c.closing) continue;
        if (c.in.empty()) c.requestStarted = c.lastActivity;
        c.in.append(buffer, std::size_t(n));
        // A client that keeps sending while its poll is parked must not fill memory.
        if (c.in.size() > maxHeader + maxBody + sizeof buffer) return drop(c);
        if (std::size_t(n) < sizeof buffer) return;
    }
}

void Server::flush(Connection& c) {
    while (c.sent < c.out.size()) {
        int flags = 0;
#ifdef MSG_NOSIGNAL
        flags = MSG_NOSIGNAL;
#endif
        const auto n = send(c.fd, c.out.data() + c.sent, c.out.size() - c.sent, flags);
        if (n <= 0) {
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
                if (c.out.size() - c.sent > maxPendingOutput) drop(c);
                return;
            }
            return drop(c);
        }
        c.sent += std::size_t(n);
    }
    c.out.clear();
    c.sent = 0;
    // Closing with unread input resets the connection, and the peer can lose our last bytes.
    // So only say that we are done; receive() discards the rest until the peer closes too.
    if (c.closing && !c.sentFin) { shutdown(c.fd, SHUT_WR); c.sentFin = true; }
}

void Server::respond(Connection& c, int status, const Json& body, bool keepAlive) {
    const std::string text = body.isNull() ? "" : body.dump();
    c.out += "HTTP/1.1 " + std::to_string(status) + " " + reason(status) + "\r\n";
    if (status != 204) c.out += "Content-Type: application/json\r\nContent-Length: " + std::to_string(text.size()) + "\r\n";
    c.out += "Cache-Control: no-store\r\n";
    if (!keepAlive) c.out += "Connection: close\r\n";
    c.out += "\r\n" + text;
    if (!keepAlive) c.closing = true;
}

// Handles one complete request from c.in. False when more bytes are needed or nothing more may be read.
bool Server::nextRequest(Connection& c) {
    auto refuse = [&](int status, const char* code, const char* message) { respond(c, status, errorBody(code, message), false); c.in.clear(); return false; };
    const auto end = c.in.find("\r\n\r\n");
    if (end == std::string::npos) return c.in.size() > maxHeader ? refuse(431, "header_too_large", "request header is too large") : false;
    if (end > maxHeader) return refuse(431, "header_too_large", "request header is too large");

    std::map<std::string, std::string> headers;
    const auto lineEnd = c.in.find("\r\n");
    const std::string line = c.in.substr(0, lineEnd);
    for (std::size_t at = lineEnd + 2; at < end + 2;) {
        const auto stop = c.in.find("\r\n", at);
        const std::string h = c.in.substr(at, stop - at);
        const auto colon = h.find(':');
        if (colon == 0 || colon == std::string::npos || h.find_first_of(" \t") < colon) return refuse(400, "bad_request", "malformed header");
        const std::string name = lower(h.substr(0, colon));
        // Two different lengths or tokens could be read differently by different programs.
        if (!headers.emplace(name, trim(h.substr(colon + 1))).second && (name == "content-length" || name == "authorization" || name == "host"))
            return refuse(400, "bad_request", "repeated header");
        at = stop + 2;
    }
    const auto one = line.find(' '), two = line.rfind(' ');
    if (one == std::string::npos || one == two || line.compare(two + 1, std::string::npos, "HTTP/1.1") != 0 || line[one + 1] != '/')
        return refuse(400, "bad_request", "malformed request line");
    if (headers.count("transfer-encoding")) return refuse(411, "length_required", "send Content-Length, not chunks");

    std::size_t length = 0;
    if (const auto it = headers.find("content-length"); it != headers.end()) {
        const std::string& v = it->second;
        if (v.empty() || v.find_first_not_of("0123456789") != std::string::npos) return refuse(400, "bad_request", "malformed Content-Length");
        if (v.size() > 9 || (length = std::stoul(v)) > maxBody) return refuse(413, "too_large", "body is larger than 2 MiB");
    }
    // Blocks web pages that reach this port through a DNS name of their own.
    const std::string host = headers.count("host") ? lower(headers["host"]) : "";
    const std::string hostName = host.substr(0, host.find(':'));
    if (hostName != "127.0.0.1" && hostName != "localhost") return refuse(403, "bad_host", "use 127.0.0.1 or localhost");

    const std::size_t total = end + 4 + length;
    if (c.in.size() < total) return false;

    Request q;
    q.method = line.substr(0, one);
    const std::string target = line.substr(one + 1, two - one - 1);
    const auto mark = target.find('?');
    q.path = target.substr(0, mark);
    if (mark != std::string::npos) {
        for (std::size_t at = mark + 1; at < target.size();) {
            const auto stop = std::min(target.find('&', at), target.size());
            const std::string pair = target.substr(at, stop - at);
            const auto eq = pair.find('=');
            std::string k, v;
            if (!percentDecode(pair.substr(0, eq), true, k) || (eq != std::string::npos && !percentDecode(pair.substr(eq + 1), true, v)))
                return refuse(400, "bad_request", "malformed query");
            if (!k.empty()) q.query[k] = v;
            at = stop + 1;
        }
    }
    q.body = c.in.substr(end + 4, length);
    c.in.erase(0, total);
    c.requestStarted = now_();
    if (const auto it = headers.find("authorization"); it != headers.end() && lower(it->second.substr(0, 7)) == "bearer ") q.token = trim(it->second.substr(7));
    c.token = q.token;
    const bool keepAlive = !listHas(headers["connection"], "close");

    if (q.path == "/v1/events" || q.path == "/v1/audio/pcm") { openWebSocket(c, q, headers); return c.mode == Connection::Http; }

    // The one page. It holds the admin key: never inside another site's frame or on its request.
    if (q.path == "/" && q.method == "GET") {
        const auto site = headers["sec-fetch-site"];
        const std::string text = site == "cross-site" && headers["sec-fetch-mode"] != "navigate" ? "" : app_.pageText();
        if (!text.empty()) {
            c.out += "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: " + std::to_string(text.size()) +
                "\r\nCache-Control: no-store\r\nX-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n"
                "Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' http: https:; frame-src http://127.0.0.1:*; frame-ancestors 'none'\r\n" +
                (keepAlive ? "" : "Connection: close\r\n") + "\r\n" + text;
            if (!keepAlive) c.closing = true;
            return keepAlive;
        }
    }

    if (q.method == "GET" && q.path.rfind("/icons/", 0) == 0 && q.path.size() > 11 && q.path.compare(q.path.size() - 4, 4, ".png") == 0) {
        if (const std::string png = app_.icon(q.path.substr(7, q.path.size() - 11)); !png.empty()) {
            c.out += "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: " + std::to_string(png.size()) + "\r\nCache-Control: max-age=60\r\nX-Content-Type-Options: nosniff\r\n" +
                (keepAlive ? "" : "Connection: close\r\n") + "\r\n" + png;
            if (!keepAlive) c.closing = true;
            return keepAlive;
        }
    }

    const Response r = app_.handle(q);
    if (r.waitUntil) {
        if (const auto who = app_.authenticate(q.token)) {
            c.mode = Connection::Parked;
            c.who = *who;
            c.waitUntil = *r.waitUntil;
            c.since = r.waitSince;
            c.keepAlive = keepAlive;
            c.countsAsStream = true;
            app_.eventStreamOpened(c.who);
            return false;
        }
    }
    respond(c, r.status, r.body, keepAlive);
    return keepAlive;
}

void Server::openWebSocket(Connection& c, const Request& q, std::map<std::string, std::string>& headers) {
    const auto who = app_.authenticate(q.token);
    if (!who) return respond(c, 401, errorBody("unauthorized", "a valid bearer token is required"), true);
    if (q.method != "GET") return respond(c, 405, errorBody("method_not_allowed", "open this path as a WebSocket"), true);
    const std::string key = headers["sec-websocket-key"];
    if (lower(headers["upgrade"]) != "websocket" || !listHas(headers["connection"], "upgrade") || headers["sec-websocket-version"] != "13" || key.size() != 24)
        return respond(c, 426, errorBody("upgrade_required", "open this path as a WebSocket"), true);
    const bool pcm = q.path == "/v1/audio/pcm";
    if (pcm && !app_.acceptsPcm(*who)) return respond(c, 409, errorBody("no_pcm_source", "set a pcm audio source first"), true);
    c.since = app_.lastSeq();
    if (const auto it = q.query.find("since"); !pcm && it != q.query.end()) {
        if (it->second.empty() || it->second.size() > 16 || it->second.find_first_not_of("0123456789") != std::string::npos)
            return respond(c, 422, errorBody("invalid", "since must be a whole number"), true);
        c.since = std::stoull(it->second);
    }
    c.who = *who;
    c.mode = pcm ? Connection::Pcm : Connection::Events;
    c.lastPing = now_();
    if (!pcm) { c.countsAsStream = true; app_.eventStreamOpened(c.who); }
    c.out += "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
             base64(sha1(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")) + "\r\n\r\n";
}

void Server::sendFrame(Connection& c, unsigned opcode, const std::string& payload) {
    c.out += char(0x80 | opcode);
    if (payload.size() < 126) c.out += char(payload.size());
    else if (payload.size() < 65536) { c.out += char(126); c.out += char(payload.size() >> 8); c.out += char(payload.size() & 0xff); }
    else { c.out += char(127); for (int i = 7; i >= 0; --i) c.out += char(std::uint64_t(payload.size()) >> (i * 8) & 0xff); }
    c.out += payload;
}

void Server::closeWebSocket(Connection& c, unsigned code, const std::string& why) {
    if (c.closing) return;
    sendFrame(c, 8, std::string{char(code >> 8), char(code & 0xff)} + why);
    c.closing = true;
    c.in.clear();
}

void Server::readFrames(Connection& c) {
    std::size_t at = 0;
    while (!c.closing && c.in.size() - at >= 2) {
        const auto* p = reinterpret_cast<const unsigned char*>(c.in.data()) + at;
        const std::size_t have = c.in.size() - at;
        const bool final = p[0] & 0x80;
        const unsigned opcode = p[0] & 0x0f;
        std::uint64_t length = p[1] & 0x7f;
        std::size_t header = 2;
        if ((p[0] & 0x70) || !(p[1] & 0x80)) return closeWebSocket(c, 1002, "bad frame");
        if (length == 126) { if (have < 4) break; length = std::uint64_t(p[2]) << 8 | p[3]; header = 4; }
        else if (length == 127) { if (have < 10) break; length = 0; for (int i = 0; i < 8; ++i) length = length << 8 | p[2 + i]; header = 10; }
        if (opcode >= 8 && (!final || length > 125)) return closeWebSocket(c, 1002, "bad control frame");
        if (length > maxMessage || c.message.size() + length > maxMessage) return closeWebSocket(c, 1009, "message too large");
        if (have < header + 4 + length) break;
        const unsigned char* mask = p + header;
        std::string payload(reinterpret_cast<const char*>(p + header + 4), std::size_t(length));
        for (std::size_t i = 0; i < payload.size(); ++i) payload[i] = char(static_cast<unsigned char>(payload[i]) ^ mask[i & 3]);
        at += header + 4 + std::size_t(length);

        if (opcode == 8) return closeWebSocket(c, 1000, "");
        if (opcode == 9) { sendFrame(c, 10, payload); continue; }
        if (opcode == 10) continue;
        if (opcode == 0 ? !c.messageOpcode : c.messageOpcode || (opcode != 1 && opcode != 2)) return closeWebSocket(c, 1002, "bad frame order");
        if (opcode) c.messageOpcode = opcode;
        c.message += payload;
        if (!final) continue;
        const unsigned kind = c.messageOpcode;
        c.messageOpcode = 0;
        std::string message;
        message.swap(c.message);
        if (c.mode == Connection::Events) return closeWebSocket(c, 1003, "this stream only sends");
        if (kind != 2 || message.size() % 4) return closeWebSocket(c, 1003, "send binary frames of whole 16-bit stereo samples");
        if (!app_.writePcm(c.who, reinterpret_cast<const unsigned char*>(message.data()), message.size())) return closeWebSocket(c, 4002, "audio source closed");
    }
    c.in.erase(0, std::min(at, c.in.size()));
}

// Work that depends on time or on what other connections did.
void Server::service(Connection& c) {
    const auto now = now_();
    if (c.mode == Connection::Http) {
        while (c.mode == Connection::Http && !c.closing && nextRequest(c)) {}
        if (c.mode == Connection::Http && !c.closing) {
            if (!c.in.empty() && now - c.requestStarted > requestTimeoutMs) { respond(c, 408, errorBody("timeout", "the request did not arrive in time"), false); c.in.clear(); }
            else if (c.in.empty() && now - c.lastActivity > idleTimeoutMs) return drop(c);
        }
    }
    if (c.mode == Connection::Pcm || c.mode == Connection::Events) {
        readFrames(c);
        if (!c.closing) {
            // Removed or registered again: this token no longer speaks for the addon.
            const auto who = app_.authenticate(c.token);
            if (!who || who->session != c.who.session) closeWebSocket(c, 4001, "token no longer valid");
            else if (c.mode == Connection::Pcm && !app_.acceptsPcm(c.who)) closeWebSocket(c, 4002, "audio source closed");
        }
        if (!c.closing && now - c.lastActivity > 3 * pingEveryMs) return drop(c);
        if (!c.closing && now - c.lastPing > pingEveryMs) { c.lastPing = now; sendFrame(c, 9, ""); }
    }
    if (c.closing) {
        if (c.countsAsStream) { app_.eventStreamClosed(c.who); c.countsAsStream = false; }
        if (!c.closeBy) c.closeBy = now + closeTimeoutMs;
        else if (now > c.closeBy) return drop(c);
    }
    if (c.mode == Connection::Events && !c.closing) {
        for (bool any = true; any && c.out.size() - c.sent < maxPendingOutput / 2;) {
            const Json batch = app_.eventsSince(c.who, c.since, any);
            c.since = std::uint64_t(batch.find("lastSeq")->number());
            if (batch.find("reset")->boolean()) {
                Json e = Json::object();
                e.set("seq", c.since);
                e.set("type", "reset");
                sendFrame(c, 1, e.dump());
            }
            for (const auto& e : batch.find("events")->items()) sendFrame(c, 1, e.dump());
        }
    }
    if (c.mode == Connection::Parked) {
        const auto who = app_.authenticate(c.token);
        const bool valid = who && who->session == c.who.session;
        bool any = false;
        const Json batch = app_.eventsSince(c.who, c.since, any);
        if (valid && !any && now < c.waitUntil) return;
        app_.eventStreamClosed(c.who);
        c.countsAsStream = false;
        c.mode = Connection::Http;
        if (valid) respond(c, 200, batch, c.keepAlive);
        else respond(c, 401, errorBody("unauthorized", "token no longer valid"), false);
    }
}

void Server::turn(int timeoutMs, int extraFd, bool& extraReadable) {
    std::vector<pollfd> fds;
    fds.push_back({listener_, POLLIN, 0});
    fds.push_back({extraFd, POLLIN, 0});  // poll ignores -1
    for (const auto& c : connections_) fds.push_back({c->fd, short(POLLIN | (c->out.empty() ? 0 : POLLOUT)), 0});
    if (poll(fds.data(), nfds_t(fds.size()), timeoutMs) < 0 && errno != EINTR) return;
    extraReadable = extraFd >= 0 && (fds[1].revents & (POLLIN | POLLHUP | POLLERR));
    const std::size_t known = connections_.size();
    for (std::size_t i = 0; i < known; ++i)
        if (fds[i + 2].revents & (POLLIN | POLLHUP | POLLERR)) receive(*connections_[i]);
    if (fds[0].revents & POLLIN) accept();
    app_.tick();
    // Twice: a request handled late in the first pass can create events for an earlier connection.
    for (int pass = 0; pass < 2; ++pass)
        for (auto& c : connections_) if (c->mode != Connection::Dead) service(*c);
    for (auto& c : connections_) if (c->mode != Connection::Dead && !c->out.empty()) flush(*c);
    for (std::size_t i = 0; i < connections_.size();) {
        if (connections_[i]->mode != Connection::Dead) { ++i; continue; }
        ::close(connections_[i]->fd);
        connections_.erase(connections_.begin() + std::ptrdiff_t(i));
    }
}

}  // namespace mb
