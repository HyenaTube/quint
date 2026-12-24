// SPDX-License-Identifier: GPL-3.0-or-later
// quint.elf, the one file to run. It holds the core, the part for the menus and the addons of the store:
//   1. ends a running Quint, 2. writes the store, 3. starts the core and the menu part through the ELF loader,
//   4. puts a tile on the home screen that opens the addon page (steps from ps5-airplay, see NOTICE).
// Installed addons and their settings stay. Log: quint.log.
// A newer one that Quint downloaded (DIR/update) takes over first, so the file on the USB drive may stay as it is.
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../../core/version.h"

#define TITLE "MBRG00001"
#define APP "/user/app/" TITLE
#define DIR "/data/quint"
#define UPDATE_ELF DIR "/update/quint.elf"
#define UPDATE_TRIES DIR "/update/tries" /* starts of it that did not get to the end */
#define OLD "/data/ps5-music-bridge" /* its name before 0.3 */

int sceAppInstUtilInitialize(void);
int sceAppInstUtilTerminate(void);
int sceAppInstUtilAppInstallAll(void *reserved);

#define FILE_IN(name, path) \
    __asm__(".section .rodata\n.global " #name "_data\n" #name "_data:\n.incbin \"" path "\"\n.global " #name "_end\n" #name "_end:\n.previous\n"); \
    extern const char name##_data[], name##_end[];
FILE_IN(param, "console/quint/param.json")
FILE_IN(icon, "console/quint/icon0.png")
/* From the build folder (-Wa,-I). */
FILE_IN(core, "ps5mb-core.elf")
FILE_IN(menus, "inject.elf")
FILE_IN(subsonic_elf, "addon-subsonic.elf")
FILE_IN(cast_elf, "addon-cast.elf")
FILE_IN(spotify_elf, "addon-spotify.elf")
FILE_IN(ytmusic_elf, "addon-ytmusic.elf")
FILE_IN(radio_elf, "addon-radio.elf")
FILE_IN(gta6_elf, "addon-gta6.elf")
FILE_IN(online_elf, "addon-online.elf")
FILE_IN(subsonic_json, "store/subsonic/addon.json")
FILE_IN(cast_json, "store/cast/addon.json")
FILE_IN(spotify_json, "store/spotify/addon.json")
FILE_IN(ytmusic_json, "store/ytmusic/addon.json")
FILE_IN(radio_json, "store/radio/addon.json")
FILE_IN(gta6_json, "store/gta6/addon.json")
FILE_IN(gta6_icon, "store/gta6/icon.png")
FILE_IN(subsonic_icon, "store/subsonic/icon.png")
FILE_IN(cast_icon, "store/cast/icon.png")
FILE_IN(spotify_icon, "store/spotify/icon.png")
FILE_IN(ytmusic_icon, "store/ytmusic/icon.png")
FILE_IN(radio_icon, "store/radio/icon.png")

typedef struct { char skip[45]; char message[3075]; } notify_request_t;
int sceKernelSendNotificationRequest(int, notify_request_t *, size_t, int);
static void toast(const char *text) {
    notify_request_t r;
    memset(&r, 0, sizeof r);
    snprintf(r.message, sizeof r.message, "%s", text);
    sceKernelSendNotificationRequest(0, &r, sizeof r, 0);
}

static int put(const char *path, const char *from, const char *to) {
    FILE *f = fopen(path, "wb");
    if (!f) return -1;
    size_t n = (size_t)(to - from), done = fwrite(from, 1, n, f);
    return fclose(f) == 0 && done == n ? 0 : -1;
}
static int folder(const char *path) { return mkdir(path, 0755) == 0 || errno == EEXIST ? 0 : -1; }

/* The install call also answers 0 for a title it skips; the database of the home screen tells. */
static int listed(void) {
    static char part[65536];
    size_t kept = 0, idSize = strlen(TITLE);
    FILE *f = fopen("/system_data/priv/mms/app.db", "rb");
    if (!f) return -1;
    for (;;) {
        size_t n = fread(part + kept, 1, sizeof part - kept, f), total = kept + n;
        for (size_t i = 0; i + idSize <= total; i++) if (!memcmp(part + i, TITLE, idSize)) { fclose(f); return 1; }
        if (!n) break;
        kept = total < idSize - 1 ? total : idSize - 1;
        memmove(part, part + total - kept, kept);
    }
    fclose(f);
    return 0;
}

static int local(int port) {
    int s = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (s >= 0 && connect(s, (struct sockaddr *)&a, sizeof a) == 0) return s;
    if (s >= 0) close(s);
    return -1;
}

/* Asks a running part to end, also one from before the folder got its name, and waits until its port is free. */
static int end(int port, const char *stop) {
    int s = local(port);
    if (s < 0) return 0;
    close(s);
    static const char *const homes[] = {DIR, OLD};
    for (int i = 0; i < 2; i++) {
        char path[128];
        mkdir(homes[i], 0755); /* somebody may have deleted the folder of the running one */
        snprintf(path, sizeof path, "%s/%s", homes[i], stop);
        FILE *f = fopen(path, "w");
        if (f) fclose(f);
    }
    for (int i = 0; i < 50; i++) {
        usleep(200000);
        if ((s = local(port)) < 0) return 0;
        close(s);
    }
    return -1;
}

static int start(const char *from, const char *to) {
    int s = local(9021);
    if (s < 0) return -1;
    while (from < to) {
        ssize_t n = send(s, from, (size_t)(to - from), 0);
        if (n <= 0) break;
        from += n;
    }
    shutdown(s, SHUT_WR);
    close(s);
    return from == to ? 0 : -1;
}

/* Numbers count as numbers: 1.10 comes after 1.9. */
static int newer(const char *a, const char *b) {
    while (*a || *b) {
        char *x, *y;
        while (*a && (*a < '0' || *a > '9')) a++;
        while (*b && (*b < '0' || *b > '9')) b++;
        unsigned long n = strtoul(a, &x, 10), m = strtoul(b, &y, 10);
        if (n != m) return n > m;
        a = x;
        b = y;
    }
    return 0;
}

/* Hands over to a newer version that was downloaded. 1: it runs now. One that fails three times is left alone. */
static int hand_over(void) {
    char text[512], version[32];
    static char part[1 << 16];
    FILE *f = fopen(DIR "/update/quint.json", "r");
    if (!f) return 0;
    text[fread(text, 1, sizeof text - 1, f)] = 0;
    fclose(f);
    const char *v = strstr(text, "\"version\":\""), *n = strstr(text, "\"size\":");
    struct stat s;
    if (!v || !n || sscanf(v + 11, "%31[^\"]", version) != 1 || !newer(version, MB_VERSION)) return 0;
    if (stat(UPDATE_ELF, &s) || s.st_size != strtoll(n + 7, NULL, 10)) return 0;
    int tries = 0;
    if ((f = fopen(UPDATE_TRIES, "r"))) { if (fscanf(f, "%d", &tries) != 1) tries = 0; fclose(f); }
    if (tries >= 3) return 0;
    if (!(f = fopen(UPDATE_TRIES, "w"))) return 0;
    fprintf(f, "%d", tries + 1);
    fclose(f);
    f = fopen(UPDATE_ELF, "rb");
    int to = f ? local(9021) : -1, good = to >= 0;
    for (size_t got; good && (got = fread(part, 1, sizeof part, f)) > 0;)
        for (size_t at = 0; good && at < got;) { ssize_t k = send(to, part + at, got - at, 0); if (k <= 0) good = 0; else at += (size_t)k; }
    if (to >= 0) { shutdown(to, SHUT_WR); close(to); }
    if (f) fclose(f);
    return good;
}

static int wait_for(int port) {
    for (int i = 0; i < 50; i++) {
        int s = local(port);
        if (s >= 0) { close(s); return 0; }
        usleep(200000);
    }
    return -1;
}

static int stop_with(const char *why) {
    printf("%s\n", why);
    toast(why);
    return 1;
}

static int same(const char *path, const char *from, const char *to) {
    static char part[65536];
    FILE *f = fopen(path, "rb");
    if (!f) return 0;
    int good = 1;
    size_t n;
    while (good && (n = fread(part, 1, sizeof part, f)) > 0) { good = (size_t)(to - from) >= n && !memcmp(part, from, n); from += n; }
    fclose(f);
    return good && from == to;
}

static void tile(void) {
    if (same(APP "/sce_sys/param.json", param_data, param_end) && same(APP "/sce_sys/icon0.png", icon_data, icon_end) && listed() == 1) { printf("the tile is there already\n"); return; }
    if (folder(APP) || folder(APP "/sce_sys") || put(APP "/sce_sys/param.json", param_data, param_end) || put(APP "/sce_sys/icon0.png", icon_data, icon_end)) {
        printf("cannot write the title folder: %s\n", strerror(errno));
        return;
    }
    int r = sceAppInstUtilInitialize();
    printf("initialize 0x%x\n", r);
    if (r) return;
    r = sceAppInstUtilAppInstallAll(NULL);
    printf("install 0x%x\n", r);
    printf("terminate 0x%x\n", sceAppInstUtilTerminate());
    int found = 0;
    for (int i = 0; i < 10 && found != 1; i++) { found = listed(); if (found != 1) usleep(500000); }
    printf("on the home screen: %s\n", found == 1 ? "yes" : found == 0 ? "no" : "cannot tell");
}

/* Everything of an older Quint moves along: addons, logins, favourites. 1: it did. */
static int move_in(void) {
    /* end() may have made it: then it is empty. */
    unlink(OLD "/stop");
    unlink(OLD "/inject-stop");
    rmdir(OLD);
    if (access(OLD, F_OK)) return 0;
    /* Left by a start that failed. With anything else in it the folder is in use, and stays. */
    unlink(DIR "/quint.log");
    unlink(DIR "/stop");
    unlink(DIR "/inject-stop");
    rmdir(DIR);
    if (rename(OLD, DIR)) return -1;
    /* Its addons notice that their folder is gone, and end. */
    sleep(3);
    return 1;
}

/* An installed addon from before the move still looks into the old folder. One of another store stays as it is. */
static int from_elsewhere(const char *path) {
    char text[4096];
    FILE *f = fopen(path, "rb");
    if (!f) return 1;
    text[fread(text, 1, sizeof text - 1, f)] = 0;
    fclose(f);
    return strstr(text, "\"origin\":\"http") != NULL;
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    if (hand_over()) return 0;
    toast("Quint is starting. The menus restart once.");
    if (end(38601, "inject-stop") || end(38600, "stop")) return stop_with("Quint: the running one does not end. Restart the PS5 and try again.");
    int moved = move_in(), problem = errno;
    if (folder(DIR) || !freopen(DIR "/quint.log", "w", stdout)) { toast("Quint: cannot write to " DIR); return 1; }
    setvbuf(stdout, NULL, _IONBF, 0);
    if (moved) printf(moved > 0 ? "moved here from " OLD "\n" : "could not move " OLD ": %s\n", strerror(problem));
    int bad = folder(DIR "/store");
#define ADDON(id) \
    bad |= folder(DIR "/store/" #id) || put(DIR "/store/" #id "/addon.elf", id##_elf_data, id##_elf_end) || \
        put(DIR "/store/" #id "/icon.png", id##_icon_data, id##_icon_end) || put(DIR "/store/" #id "/addon.json", id##_json_data, id##_json_end);
    ADDON(cast)
    ADDON(subsonic)
    ADDON(spotify)
    ADDON(ytmusic)
    ADDON(radio)
    ADDON(gta6)
#define UPDATE(id) \
    if (moved > 0 && !from_elsewhere(DIR "/addons/" #id "/addon.json")) \
        bad |= put(DIR "/addons/" #id "/addon.elf", id##_elf_data, id##_elf_end) || put(DIR "/addons/" #id "/icon.png", id##_icon_data, id##_icon_end) || put(DIR "/addons/" #id "/addon.json", id##_json_data, id##_json_end);
    UPDATE(cast)
    UPDATE(subsonic)
    UPDATE(spotify)
    UPDATE(ytmusic)
    UPDATE(radio)
    if (folder(DIR "/online") || put(DIR "/online/helper.elf", online_elf_data, online_elf_end)) printf("no online store: %s\n", strerror(errno));
    printf("store %s\n", bad ? "not complete, is the disk full?" : "ready");
    if (start(core_data, core_end)) return stop_with("Quint: no ELF loader on port 9021");
    if (wait_for(38600)) return stop_with("Quint: the core did not start");
    printf("core runs\n");
    if (start(menus_data, menus_end) || wait_for(38601)) return stop_with("Quint: the menu part did not start");
    printf("menu part runs\n");
    /* Not while the menus restart: they show the tile. */
    sleep(15);
    tile();
    unlink(UPDATE_TRIES);
    printf("done " MB_VERSION "\n");
    return 0;
}
