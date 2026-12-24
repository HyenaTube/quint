/* Data shared by the cave and the payload. Plain 64-bit fields, same layout on both sides. */
#ifndef CAVE_CTX_H
#define CAVE_CTX_H
#include <stdint.h>

struct jsi_buf { uint64_t vtable, size, data; };
struct shared_ctrl { uint64_t vtable, strong, weak; };
struct shared_holder { uint64_t ptr, ctrl; };

struct cave_ctx {
    uint64_t magic;      /* "PSMBRG01" */
    uint64_t orig_eval;  /* what the vtable slot held before */
    uint64_t enabled;
    uint64_t seen, injected;
    uint64_t buf_vtable[4];
    struct shared_ctrl ctrl;
    struct jsi_buf script;
    struct shared_holder script_holder;
    /* std::string as Hermes reads it on 13.60 (+0x160): text in place while the capacity is below 16.
     * With a wrong capacity it follows the text as an address, which crashes the menus. */
    struct { char text[16]; uint64_t size, capacity; } url;
    /* functions of libkernel for the worker thread, 0: no worker */
    uint64_t attr_init, attr_stack, thread_create, sleep_us;
    uint64_t worker;     /* 1 once started, the result of thread_create in the upper half */
};
#endif
