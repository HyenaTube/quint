// SPDX-License-Identifier: GPL-3.0-or-later AND MIT
// Local server for the script in the menus: GET /cmd returns dev/cmd.json, POST /out appends to
// dev/out.txt. Every request needs the key made at start.
// Adapted from ps5-spotify-card payload/server.c (MIT, LICENSE.ps5-spotify-card).
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

#include "server.h"

#define PORT 38601
#define MAX_FILE 0x80000u

char g_key[33];
volatile int g_seen;
void (*g_toast)(const char *);

/* ---- files ---- */

char *read_file(const char *path, size_t *len) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size <= 0 || st.st_size > (off_t)MAX_FILE) { close(fd); return NULL; }
    char *b = malloc((size_t)st.st_size + 1);
    size_t n = 0;
    while (b && n < (size_t)st.st_size) {
        ssize_t r = read(fd, b + n, (size_t)st.st_size - n);
        if (r <= 0) break;
        n += (size_t)r;
    }
    close(fd);
    if (!b || n != (size_t)st.st_size) { free(b); return NULL; }
    b[n] = 0;
    if (len) *len = n;
    return b;
}

int exists(const char *p) { struct stat st; return stat(p, &st) == 0; }
static void answer(int fd, int status, const char *type, const char *body, size_t len) {
    char h[256];
    int n = snprintf(h, sizeof(h), "HTTP/1.1 %d X\r\nContent-Type: %s\r\nContent-Length: %zu\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", status, type, len);
    if (send(fd, h, (size_t)n, MSG_NOSIGNAL) != n) return;
    while (len) {
        ssize_t w = send(fd, body, len, MSG_NOSIGNAL);
        if (w <= 0) return;
        body += w;
        len -= (size_t)w;
    }
}
static void answer_file(int fd, const char *path, const char *type) {
    size_t n = 0;
    char *b = read_file(path, &n);
    if (b) answer(fd, 200, type, b, n);
    else answer(fd, 404, type, "", 0);
    free(b);
}

/* The core's card key only: the admin key in the same file is not for the card. */
static void answer_card_key(int fd) {
    static const char name[] = "\"cardKey\":\"";
    char text[1024];
    FILE *f = fopen(DIR "/keys.json", "r");
    size_t n = f ? fread(text, 1, sizeof(text) - 1, f) : 0;
    if (f) fclose(f);
    text[n] = 0;
    char *from = strstr(text, name), *to = from ? strchr(from += sizeof(name) - 1, '"') : NULL;
    if (to) answer(fd, 200, "text/plain", from, (size_t)(to - from));
    else answer(fd, 404, "text/plain", "", 0);
}

static void serve_one(int fd) {
    static char req[0x40000];
    struct timeval tv = {3, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    size_t n = 0, need = 0;
    char *body = NULL;
    while (n < sizeof(req) - 1) {
        ssize_t r = recv(fd, req + n, sizeof(req) - 1 - n, 0);
        if (r <= 0) break;
        n += (size_t)r;
        req[n] = 0;
        if (!body && (body = strstr(req, "\r\n\r\n"))) {
            body += 4;
            char *cl = strcasestr(req, "\r\ncontent-length:");
            long v = cl && cl < body ? strtol(cl + 17, NULL, 10) : 0;
            if (v < 0 || (size_t)v > sizeof(req)) return;
            need = (size_t)(body - req) + (size_t)v;
        }
        if (body && n >= need) break;
    }
    if (!body) return;
    /* A web page could reach this port too, so nothing is answered without the key. */
    char want[64];
    snprintf(want, sizeof(want), "\r\nx-bridge: %s\r\n", g_key);
    char *hit = strcasestr(req, want);
    if (!hit || hit + strlen(want) > body - 2) { answer(fd, 403, "text/plain", "", 0); return; }

    g_seen = 1;
    if (!strncmp(req, "GET /cmd ", 9)) answer_file(fd, DIR "/dev/cmd.json", "text/plain");
    else if (!strncmp(req, "GET /core ", 10)) answer_card_key(fd);
    else if (!strncmp(req, "POST /out ", 10)) {
        FILE *f = fopen(DIR "/dev/out.txt", "a");
        if (f && (fseek(f, 0, SEEK_END) || ftell(f) > 1 << 20)) { fclose(f); f = NULL; } /* long enough */
        if (f) {
            fwrite(body, 1, n - (size_t)(body - req), f);
            fputc('\n', f);
            fclose(f);
        }
        answer(fd, 200, "text/plain", "", 0);
    } else if (!strncmp(req, "POST /toast ", 12)) {
        size_t len = n - (size_t)(body - req);
        int good = g_toast && len && len <= 300;
        if (good) g_toast(body);
        answer(fd, good ? 200 : 400, "text/plain", "", 0);
    } else answer(fd, 404, "text/plain", "", 0);
}

void *server_thread(void *arg) {
    int s = (int)(intptr_t)arg;
    for (;;) {
        int c = accept(s, NULL, NULL);
        if (c < 0) { usleep(200000); continue; }
        serve_one(c);
        close(c);
    }
    return NULL;
}

int listen_local(void) {
    int s = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    if (s < 0) return -1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    if (bind(s, (struct sockaddr *)&a, sizeof(a)) || listen(s, 16)) { close(s); return -1; }
    return s;
}
