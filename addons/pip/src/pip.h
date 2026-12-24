// SPDX-License-Identifier: GPL-3.0-or-later
// What the addon's part for Quint (pip.cpp) uses of the rest, besides player.h.
#pragma once
#include <stddef.h>

extern char pip_dir[256];                    /* the addon's folder: everything it keeps is there */
void pip_name(char *out, size_t n);          /* what phones show */
void pip_rename(const char *name);

int pip_start(const char *dir);              /* 0 when phones can find us */
void pip_address(char *out, size_t n);       /* of the remote; empty without a network */
int pip_asked_to_end(void);                  /* by a newer copy */
void pip_end(void);

/* The user's own add-ons for Nuvio and Stremio (addon.c). */
int addon_add(const char *url);
void addon_remove(int i);
int addon_host(int i, char *out, size_t n);  /* 0 when there is no such one */
