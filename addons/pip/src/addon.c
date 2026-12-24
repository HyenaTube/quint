// SPDX-License-Identifier: GPL-3.0-or-later
// An add-on for Nuvio, Stremio and other apps that use the same add-on protocol. It asks the user's
// own add-ons for streams and offers each one again as "PS5 PiP". When the app opens such a stream,
// the console plays the real one, and the app gets a still picture that says so.
#include "web.h"

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#include <libavformat/avio.h>
#include <libavutil/dict.h>
#include <libavutil/error.h>

#include "pip.h"
#include "player.h"

static const char *list_file(void) { static __thread char f[300]; snprintf(f, sizeof f, "%s/sources.txt", pip_dir); return f; }
#define SOURCES 12
#define ENTRIES 512
#define ANSWER_MAX (4u << 20)
#define CORS "Access-Control-Allow-Origin: *\r\n"

extern const char pip_card[], pip_card_end[];

struct entry { uint32_t id; char *url, *headers, *title; };
static struct {
    pthread_mutex_t lock;
    char source[SOURCES][1024];               /* without /manifest.json; may hold the user's keys */
    int sources;
    struct entry entry[ENTRIES];
    unsigned next;
    uint32_t playing;
    time_t started;
} A = {.lock = PTHREAD_MUTEX_INITIALIZER};

/* ---- the list of the user's add-ons ---- */

static void save(void) {
    FILE *f = fopen(list_file(), "w");
    if (!f) return;
    for (int i = 0; i < A.sources; i++) fprintf(f, "%s\n", A.source[i]);
    fclose(f);
}
static int tidy(const char *in, char *out, size_t n) {
    if (!strncasecmp(in, "stremio://", 10)) snprintf(out, n, "https://%s", in + 10); else snprintf(out, n, "%s", in);
    char *e = strstr(out, "/manifest.json");
    if (e) memmove(e, e + 14, strlen(e + 14) + 1);   /* a "?key=..." behind it stays */
    for (size_t l = strlen(out); l && (out[l - 1] == '/' || (unsigned char)out[l - 1] <= ' ');) out[--l] = 0;
    return strncasecmp(out, "http://", 7) && strncasecmp(out, "https://", 8) ? -1 : strpbrk(out, " \r\n\t") ? -1 : 0;
}
void addon_load(void) {
    char line[1100];
    FILE *f = fopen(list_file(), "r");
    if (!f) return;
    while (A.sources < SOURCES && fgets(line, sizeof line, f)) if (!tidy(line, A.source[A.sources], sizeof A.source[0])) A.sources++;
    fclose(f);
}
int addon_add(const char *url) {
    char u[1024];
    if (strlen(url) >= sizeof u || tidy(url, u, sizeof u)) return -1;
    pthread_mutex_lock(&A.lock);
    int rc = A.sources < SOURCES ? 0 : -1;
    for (int i = 0; i < A.sources; i++) if (!strcmp(A.source[i], u)) rc = 1;
    if (!rc) { strcpy(A.source[A.sources++], u); save(); }
    pthread_mutex_unlock(&A.lock);
    return rc < 0 ? -1 : 0;
}
void addon_remove(int i) {
    pthread_mutex_lock(&A.lock);
    if (i >= 0 && i < A.sources) {
        memmove(A.source[i], A.source[i + 1], (size_t)(--A.sources - i) * sizeof A.source[0]);
        save();
    }
    pthread_mutex_unlock(&A.lock);
}
int addon_host(int i, char *out, size_t n) {
    char host[128] = "";
    pthread_mutex_lock(&A.lock);
    const int there = i >= 0 && i < A.sources;
    if (there) sscanf(strstr(A.source[i], "://") + 3, "%127[^/]", host);
    pthread_mutex_unlock(&A.lock);
    snprintf(out, n, "%s", host);
    return there;
}
/* Names only: the addresses often hold keys. */
void addon_list(struct text *t) {
    pthread_mutex_lock(&A.lock);
    text_add(t, "[");
    for (int i = 0; i < A.sources; i++) {
        char host[128] = "";
        sscanf(strstr(A.source[i], "://") + 3, "%127[^/]", host);
        text_add(t, i ? "," : "");
        text_json(t, host);
    }
    text_add(t, "]");
    pthread_mutex_unlock(&A.lock);
}

/* ---- asking them ---- */

struct ask { pthread_t t; int started; char url[1600]; char *answer; double until; };

static double now_s(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (double)t.tv_sec + (double)t.tv_nsec / 1e9; }
static int too_late(void *a) { return now_s() > ((struct ask *)a)->until; }

static void *ask_thread(void *arg) {
    struct ask *q = arg;
    AVIOContext *c = NULL;
    AVDictionary *o = NULL;
    const AVIOInterruptCB cb = {too_late, q};
    av_dict_set(&o, "protocol_whitelist", "http,https,tcp,tls", 0);
    av_dict_set(&o, "rw_timeout", "14000000", 0);
    av_dict_set(&o, "user_agent", "Mozilla/5.0 (PlayStation 5) ps5-pip", 0);
    av_dict_set(&o, "headers", "Accept: application/json\r\n", 0);
    const int rc = avio_open2(&c, q->url, AVIO_FLAG_READ, &cb, &o);
    av_dict_free(&o);
    if (rc < 0) { printf("addon: a source did not answer: %s\n", av_err2str(rc)); return NULL; }
    size_t n = 0, cap = 65536;
    char *b = malloc(cap + 1);
    for (int k; b && (k = avio_read_partial(c, (unsigned char *)b + n, (int)(cap - n))) > 0;) {
        n += (size_t)k;
        if (n < cap) continue;
        if (cap >= ANSWER_MAX) break;
        char *m = realloc(b, cap * 2 + 1);
        if (!m) break;
        b = m;
        cap *= 2;
    }
    avio_closep(&c);
    if (b) b[n] = 0;
    q->answer = b;
    return NULL;
}

static uint32_t keep(const char *url, const char *headers, const char *title) {
    static uint32_t count;
    if (!count) count = (uint32_t)time(NULL) << 8;
    pthread_mutex_lock(&A.lock);
    struct entry *e = &A.entry[A.next++ % ENTRIES];
    free(e->url);
    free(e->headers);
    free(e->title);
    *e = (struct entry){++count, strdup(url), strdup(headers), strdup(title)};
    const uint32_t id = e->id;
    pthread_mutex_unlock(&A.lock);
    return id;
}

static void offer(struct request *r, struct text *t, const char *answer, int *n) {
    const size_t U = 2048, H = 4096, T = 2048;
    char *b = malloc(U + H + 3 * T), *url = b, *headers = b + U, *name = headers + H, *title = name + T, *group = title + T;
    const char *s = json_find(answer, "streams");
    int of_this = 0;
    if (b && s && *s == '[')
        for (s = json_space(s + 1); *s == '{' && of_this < 40;) {
            const char *hints = json_find(s, "behaviorHints"), *v;
            url[0] = headers[0] = name[0] = title[0] = group[0] = 0;
            if ((v = json_find(s, "url"))) json_text(v, url, U);
            if ((v = json_find(s, "name"))) json_text(v, name, T);
            if ((v = json_find(s, "title")) || (v = json_find(s, "description"))) json_text(v, title, T);
            if (hints && (v = json_find(hints, "bingeGroup"))) json_text(v, group, T);
            if (hints && (v = json_find(hints, "proxyHeaders")) && (v = json_find(v, "request"))) json_text(v, headers, H);
            if (!strncasecmp(url, "http://", 7) || !strncasecmp(url, "https://", 8)) {
                char line[256];
                /* The first line of the description is mostly the file's name: a good title. */
                snprintf(line, sizeof line, "%.*s", (int)strcspn(title[0] ? title : name, "\n"), title[0] ? title : name);
                const uint32_t id = keep(url, headers, line);
                text_add(t, "%s{\"name\":", (*n)++ ? "," : "");
                char *full = malloc(T + 32);
                snprintf(full, T + 32, "\xe2\x96\xb6 PS5 PiP\n%s", name);
                text_json(t, full);
                free(full);
                text_add(t, ",\"title\":");
                text_json(t, title);
                text_add(t, ",\"description\":");
                text_json(t, title);
                text_add(t, ",\"url\":\"http://%s:%d/addon/play/%08x.mp4\",\"behaviorHints\":{\"bingeGroup\":", r->self, web_port, id);
                char g[300];
                snprintf(g, sizeof g, "ps5-pip-%.200s", group);
                text_json(t, g);
                text_add(t, "}}");
                of_this++;
            }
            if (!(s = json_skip(s))) break;
            s = json_space(s);
            if (*s == ',') s = json_space(s + 1);
        }
    free(b);
}

static void streams(struct request *r, const char *what) {
    struct ask *q = calloc(SOURCES, sizeof *q);
    struct text t = {0};
    int n = 0, count = 0;
    if (!q) return;
    pthread_mutex_lock(&A.lock);
    for (; count < A.sources; count++) {
        const char *extra = strchr(A.source[count], '?');  /* "base?key=..." keeps its query */
        snprintf(q[count].url, sizeof q[count].url, "%.*s/stream/%s%s", (int)strcspn(A.source[count], "?"), A.source[count], what, extra ? extra : "");
        q[count].until = now_s() + 15;
    }
    pthread_mutex_unlock(&A.lock);
    for (int i = 0; i < count; i++) q[i].started = !pthread_create(&q[i].t, NULL, ask_thread, &q[i]);
    text_add(&t, "{\"streams\":[");
    for (int i = 0; i < count; i++) {
        if (q[i].started) pthread_join(q[i].t, NULL);
        if (q[i].answer) offer(r, &t, q[i].answer, &n);
        free(q[i].answer);
    }
    text_add(&t, "]}");
    printf("addon: %d streams from %d sources\n", n, count);
    reply(r, 200, "application/json", CORS, t.s, t.n);
    free(t.s);
    free(q);
}

/* ---- playing ---- */

static void card(struct request *r) {
    const size_t all = (size_t)(pip_card_end - pip_card);
    size_t from = 0, to = all - 1;
    char extra[160];
    if (!r->range[0]) { reply(r, 200, "video/mp4", CORS "Accept-Ranges: bytes\r\n", pip_card, all); return; }
    if (sscanf(r->range, "bytes=-%zu", &from) == 1) from = from < all ? all - from : 0;
    else if (sscanf(r->range, "bytes=%zu-%zu", &from, &to) < 1) from = 0;
    if (to >= all) to = all - 1;
    if (from > to) { snprintf(extra, sizeof extra, "Content-Range: bytes */%zu\r\n", all); reply(r, 416, "video/mp4", extra, "", 0); return; }
    snprintf(extra, sizeof extra, CORS "Accept-Ranges: bytes\r\nContent-Range: bytes %zu-%zu/%zu\r\n", from, to, all);
    reply(r, 206, "video/mp4", extra, pip_card + from, to - from + 1);
}

static void play(struct request *r, const char *what) {
    const uint32_t id = (uint32_t)strtoul(what, NULL, 16);
    char *url = NULL, *headers = NULL, *title = NULL;
    int known = 0;
    pthread_mutex_lock(&A.lock);
    for (int i = 0; i < ENTRIES; i++) {
        struct entry *e = &A.entry[i];
        if (!e->url || e->id != id) continue;
        known = 1;
        /* An app opens the same address several times (and only HEAD looks at it without playing). */
        if (strcmp(r->method, "GET") || (A.playing == id && time(NULL) - A.started < 20)) break;
        A.playing = id;
        A.started = time(NULL);
        url = malloc(2048);
        web_fix_url(e->url, r->peer, url, 2048);
        headers = strdup(e->headers);
        title = strdup(e->title);
        break;
    }
    pthread_mutex_unlock(&A.lock);
    if (!known) { reply(r, 404, "text/plain", CORS, "This stream is too old, open the title again\n", 45); return; }
    if (url) player_play(&(struct pip_request){.url = url, .headers = headers, .title = title});
    free(url);
    free(headers);
    free(title);
    card(r);
}

int addon_request(struct request *r) {
    static const char manifest[] = "{\"id\":\"io.github.hyenatube.ps5pip\",\"version\":\"" PIP_VERSION "\",\"name\":\"PS5 PiP\",\"description\":\"Plays on the PS5, in a small window over the game.\","
        "\"resources\":[\"stream\"],\"types\":[\"movie\",\"series\",\"anime\",\"tv\",\"channel\",\"other\"],\"catalogs\":[],\"behaviorHints\":{\"configurable\":false}}";
    if (strncmp(r->path, "/addon/", 7)) return 0;
    const char *p = r->path + 7;
    if (!strcmp(r->method, "OPTIONS")) reply(r, 200, "text/plain", CORS "Access-Control-Allow-Headers: *\r\n", "", 0);
    else if (!strcmp(p, "manifest.json")) reply(r, 200, "application/json", CORS, manifest, sizeof manifest - 1);
    else if (!strncmp(p, "stream/", 7) && !strstr(p, "..")) streams(r, p + 7);
    else if (!strncmp(p, "play/", 5)) play(r, p + 5);
    else reply(r, 404, "text/plain", CORS, "", 0);
    return 1;
}
