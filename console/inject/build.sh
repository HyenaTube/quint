#!/bin/bash
# SPDX-License-Identifier: MIT
# Builds the menu part. Adapted from ps5-spotify-card payload/build.sh (MIT).
# Usage: build.sh OUTPUT.elf [EXTRA.js]   (login shell, for PS5_PAYLOAD_SDK)
set -euo pipefail
out=$(realpath -m "$1")
extra=${2:+$(realpath "$2")}
cd "$(dirname "$0")"
B=$(mktemp -d); trap 'rm -rf "$B"' EXIT
CC="$PS5_PAYLOAD_SDK/bin/prospero-clang"
"$CC" -O2 -fPIE -fvisibility=hidden -fdirect-access-external-data -fno-stack-protector -fno-asynchronous-unwind-tables \
  -fno-exceptions -ffreestanding -fno-builtin -mno-red-zone -Wall -Wextra -Werror -c cave.c -o "$B/cave.o"
llvm-readelf-18 -rW "$B/cave.o" > "$B/relocs"
if grep -E 'GOTPCREL|PLT32|R_X86_64_(32|32S|64)\b' "$B/relocs"; then echo "cave has relocations that do not survive flattening" >&2; exit 1; fi
ld.lld-18 -T cave.ld -nostdlib "$B/cave.o" -o "$B/cave.elf"
llvm-objcopy-18 -O binary "$B/cave.elf" "$B/cave.bin"
llvm-nm-18 "$B/cave.elf" > "$B/syms"
cat card.js ${extra:+"$extra"} > "$B/card.js"
python3 -I - "$B" "$B/card.js" <<'PY'
import sys
b, js = sys.argv[1:]
cave = open(b + '/cave.bin', 'rb').read()
syms = {p[2]: int(p[0], 16) for p in map(str.split, open(b + '/syms')) if len(p) == 3 and p[2].startswith('sp_')}
assert len(syms) == 6 and len(cave) <= 0x8000
arr = lambda d: ','.join(map(str, d))
with open(b + '/cave_embed.h', 'w') as f:
    for k, v in syms.items(): f.write('#define CAVE_%s 0x%xu\n' % (k.upper(), v))
    f.write('static const unsigned char cave_bin[] = {%s};\n' % arr(cave))
src = open(js, 'rb').read()
assert src.count(b'@BRIDGE_KEY@') == 1
open(b + '/script_embed.h', 'w').write('static const unsigned char card_js[] = {%s};\n' % arr(src))
print('cave', len(cave), 'bytes, script', len(src), 'bytes', {k: hex(v) for k, v in syms.items()})
PY
"$CC" -O2 -Wall -Wextra -Werror -I"$B" main.c server.c -lpthread -lkernel_sys -o "$out"
ls -l "$out"
