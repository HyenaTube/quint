// SPDX-License-Identifier: GPL-3.0-or-later
// The worker of console/inject/cave.c on a PC, with stand-ins for the console's functions.
#define _GNU_SOURCE
#include <assert.h>
#include <pthread.h>
#include <stdio.h>
#include <unistd.h>

#include "../console/inject/cave.c"

static int threads, stopped, removed, restored;
static pthread_t made;
static int attr_init(void **a) { *a = a; return 0; }
static int attr_stack(void **a, size_t n) { assert(*a && n == 0x40000); return 0; }
static int create(void **t, void **a, void *(*run)(void *), void *arg, const char *name) {
    (void)t; (void)a;
    assert(name[0] == 'M');
    threads++;
    return pthread_create(&made, 0, run, arg);
}
static int nap(unsigned us) { return usleep(us / 10); } /* ten times faster than on the console */
static uint64_t sum(uint64_t a, uint64_t b, uint64_t c, uint64_t d, uint64_t e, uint64_t f, double g) { return a + 10 * b + 100 * c + 1000 * d + 10000 * e + 100000 * f + (uint64_t)(g * 10000000); }
static uint64_t on_restore(uint64_t value) { assert(value == 1 && removed == 1); restored++; return 0; }
static uint64_t on_stop(uint64_t id) { assert(id == 7 && !removed); stopped++; return 0; }
static uint64_t on_remove(uint64_t id) { assert(id == 7 && stopped); removed++; return 0; }
static void *eval(void *sret, void *rt, const void *holder, const void *url) { (void)rt; (void)holder; (void)url; return sret; }

int main(void) {
    int x;
    alarm(20);
    g_ctx.orig_eval = (uint64_t)eval;
    assert(sp_hook_eval(&x, 0, 0, 0) == &x && !threads); /* no thread functions: no worker */
    g_ctx.attr_init = (uint64_t)attr_init; g_ctx.attr_stack = (uint64_t)attr_stack;
    g_ctx.thread_create = (uint64_t)create; g_ctx.sleep_us = (uint64_t)nap;
    for (int i = 0; i < 3; i++) assert(sp_hook_eval(&x, 0, 0, 0) == &x);
    assert(threads == 1 && g_ctx.worker == 1);

    for (int i = 0; i < 6; i++) sp_voice.arg[i] = (uint64_t)i + 1;
    sp_voice.real = 0.5;
    sp_voice.fn = (uint64_t)sum;
    __atomic_store_n(&sp_voice.asked, 1, __ATOMIC_RELEASE);
    while (__atomic_load_n(&sp_voice.answered, __ATOMIC_ACQUIRE) != 1) usleep(100);
    assert(sp_voice.ret == 5654321);

    for (int i = 0; i < 70; i++) sp_media_event((uint64_t)i);
    assert(sp_voice.events == 70 && sp_voice.event[5] == 69 && sp_voice.event[6] == 6);

    sp_voice.stop = (uint64_t)on_stop; sp_voice.remove = (uint64_t)on_remove; sp_voice.source = 7;
    sp_voice.restore = (uint64_t)on_restore; sp_voice.restore_to = 1;
    for (int i = 0; i < 20; i++) { sp_voice.beat++; usleep(50000); } /* twice the limit, but alive */
    assert(!stopped && sp_voice.source == 7);
    for (int i = 0; i < 100 && !sp_voice.expired; i++) usleep(50000);
    assert(stopped == 1 && removed == 1 && restored == 1 && !sp_voice.source && !sp_voice.restore && sp_voice.expired == 1);
    puts("worker ok");
    return 0;
}
