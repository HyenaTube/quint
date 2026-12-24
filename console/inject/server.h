// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <stddef.h>
#define DIR "/data/quint"
extern void (*g_toast)(const char *); /* shows a short message on the console */
extern char g_key[33];
extern volatile int g_seen;   /* the script asked for something */
char *read_file(const char *path, size_t *len);
int exists(const char *p);
void *server_thread(void *arg);
int listen_local(void);
