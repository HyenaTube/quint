/*
 * Code that runs inside SceShellUI in place of Hermes' evaluateJavaScript.
 * When a UI bundle containing the music card starts, it evaluates our script
 * first and then the untouched original. Every other bundle passes through.
 *
 * Based on caves/hermes_cave.c from ps5-discord-ng (MIT, see LICENSE.ps5-discord-ng).
 * The offsets must match struct cave_ctx in main.c.
 */
#include <stddef.h>
#include <stdint.h>

#include "cave_ctx.h"
#include "voice.h"

typedef void *(*eval_fn)(void *sret, void *rt, const void *holder, const void *url);
typedef size_t (*size_fn)(const void *buf);
typedef const uint8_t *(*data_fn)(const void *buf);

/* static: keeps every access RIP-relative. A GOT access would be relaxed to an
 * absolute address, because the cave is linked at 0. */
__attribute__((section(".ctx"), used)) static volatile struct cave_ctx g_ctx;

__attribute__((visibility("default"))) void sp_buf_dtor(void *self) { (void)self; }
__attribute__((visibility("default"))) size_t sp_buf_size(const void *self) {
    return (size_t)((const struct jsi_buf *)self)->size;
}
__attribute__((visibility("default"))) const uint8_t *sp_buf_data(const void *self) {
    return (const uint8_t *)(uintptr_t)((const struct jsi_buf *)self)->data;
}

/* ---- worker thread, see voice.h ---- */

__attribute__((section(".voice"), used)) static volatile struct voice sp_voice;

typedef int (*attr_fn)(void **attr);
typedef int (*attr_stack_fn)(void **attr, size_t size);
typedef int (*create_fn)(void **thread, void **attr, void *(*run)(void *), void *arg, const char *name);
typedef int (*sleep_fn)(unsigned us);
typedef uint64_t (*call_fn)(uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, double);

/* The media framework calls this from its own threads. */
__attribute__((visibility("default"))) void sp_media_event(uint64_t code) {
    uint64_t at = __atomic_fetch_add(&sp_voice.events, 1, __ATOMIC_RELAXED);
    sp_voice.event[at % 64] = code;
}

static void *worker(void *arg) {
    uint64_t beat = 0;
    unsigned still = 0;
    (void)arg;
    for (;;) {
        uint64_t asked = __atomic_load_n(&sp_voice.asked, __ATOMIC_ACQUIRE);
        if (asked != sp_voice.answered) {
            sp_voice.ret = ((call_fn)sp_voice.fn)(sp_voice.arg[0], sp_voice.arg[1], sp_voice.arg[2],
                                                  sp_voice.arg[3], sp_voice.arg[4], sp_voice.arg[5], sp_voice.real);
            __atomic_store_n(&sp_voice.answered, asked, __ATOMIC_RELEASE);
        }
        if (sp_voice.beat != beat) { beat = sp_voice.beat; still = 0; }
        else if ((sp_voice.source || sp_voice.restore) && ++still >= 500) { /* the payload is gone: do not play on without it */
            uint64_t id = sp_voice.source, restore = sp_voice.restore;
            sp_voice.source = 0;
            sp_voice.restore = 0;
            if (id) {
                ((call_fn)sp_voice.stop)(id, 0, 0, 0, 0, 0, 0);
                ((call_fn)sp_voice.remove)(id, 0, 0, 0, 0, 0, 0);
            }
            if (restore) ((call_fn)restore)(sp_voice.restore_to, 0, 0, 0, 0, 0, 0);
            sp_voice.expired++;
            still = 0;
        }
        sp_voice.turns++;
        ((sleep_fn)g_ctx.sleep_us)(10000);
    }
    return 0;
}

static void start_worker(void) {
    void *attr = 0, *thread = 0;
    static const char name[] = "MusicBridge";
    if (!g_ctx.thread_create || __atomic_exchange_n(&g_ctx.worker, 1, __ATOMIC_ACQ_REL)) return;
    if (((attr_fn)g_ctx.attr_init)(&attr) || ((attr_stack_fn)g_ctx.attr_stack)(&attr, 0x40000)) { g_ctx.worker = 3; return; }
    int rc = ((create_fn)g_ctx.thread_create)(&thread, &attr, worker, 0, name);
    g_ctx.worker = 1 | (uint64_t)(uint32_t)rc << 32;
}

static int is_hbc(const uint8_t *p) {
    static const uint8_t magic[8] = {0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f};
    for (int i = 0; i < 8; i++)
        if (p[i] != magic[i]) return 0;
    return 1;
}

/* Looks for "mc/homeCard", which only the music card bundles contain. */
static int has_music_card(const uint8_t *p, size_t n) {
    static const char needle[] = "mc/homeCard";
    const size_t len = sizeof(needle) - 1;
    for (size_t i = 0; i + len <= n; i++) {
        if (p[i] != 'm' || p[i + 1] != 'c' || p[i + 2] != '/') continue;
        size_t k = 3;
        while (k < len && p[i + k] == (uint8_t)needle[k]) k++;
        if (k == len) return 1;
    }
    return 0;
}

__attribute__((visibility("default")))
void *sp_hook_eval(void *sret, void *rt, const void *holder, const void *url) {
    eval_fn orig = (eval_fn)g_ctx.orig_eval;
    const void *buf = holder ? *(const void *const *)holder : 0;
    g_ctx.seen++;
    start_worker();
    if (buf && g_ctx.enabled) {
        const void *const *vt = *(const void *const *const *)buf;
        size_t n = ((size_fn)vt[2])(buf);
        if (n >= 0x100000u) {
            const uint8_t *p = ((data_fn)vt[3])(buf);
            if (p && is_hbc(p) && has_music_card(p, n)) {
                uint8_t ignored[64];
                g_ctx.injected++;
                orig(ignored, rt, (const void *)&g_ctx.script_holder, (const void *)&g_ctx.url);
            }
        }
    }
    /* A real jump, not a call: a bundle may throw a C++ exception, and the unwinder
     * cannot pass a frame of this cave because the cave has no unwind tables. */
    __attribute__((musttail)) return orig(sret, rt, holder, url);
}
