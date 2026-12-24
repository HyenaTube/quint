// SPDX-License-Identifier: GPL-3.0-or-later
// Puts the files of a release into a folder: quint.elf, and quint.json, which tells running copies about it.
//   node tools/release.mjs PATH/quint.elf OUT      then upload both to the GitHub release vVERSION
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [from, to] = process.argv.slice(2);
if (!to) { console.error('usage: node tools/release.mjs PATH/quint.elf OUT'); process.exit(2); }
const version = readFileSync(new URL('../core/version.h', import.meta.url), 'utf8').match(/MB_VERSION "(.+)"/)[1];
const data = readFileSync(from);
if (!data.includes(`done ${version}\0`)) throw new Error(`${from} is not version ${version}; build it again: make quint`);
mkdirSync(to, { recursive: true });
writeFileSync(join(to, 'quint.elf'), data);
const about = { format: 1, version, url: `https://github.com/HyenaTube/quint/releases/download/v${version}/quint.elf`, sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
writeFileSync(join(to, 'quint.json'), JSON.stringify(about, null, 2) + '\n');
console.log(about);
