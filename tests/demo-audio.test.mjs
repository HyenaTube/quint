// The demo addon with sound: real core, pretended output (core/sink.hpp).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { inLinux, startCore } from './harness.mjs';

const song = (id, more) => ({ id, title: id, artists: ['A'], durationMs: 60000, ...more });
const items = [song('one', { audioUrl: 'http://127.0.0.1:9/one.mp3#mock-ms=2500' }), song('two', { audioUrl: 'http://127.0.0.1:9/two.mp3#mock-ms=50000' }),
  song('broken', { audioUrl: 'http://127.0.0.1:9/x.mp3#mock-fail' }), song('silent')];

test('the demo addon plays through the output and follows it', async () => {
  const core = await startCore();
  inLinux('printf %s "$2" > "$1/demo.json"', core.dir, JSON.stringify({ items }));
  const run = 'exec "$HOME/ps5-build/music-bridge/ps5mb-demo" "$1"';
  const demo = process.platform === 'win32' ? spawn('wsl.exe', ['-d', 'Ubuntu', '--exec', 'bash', '-c', run, 'bash', core.dir], { stdio: 'ignore' }) : spawn('bash', ['-c', run, 'bash', core.dir], { stdio: 'ignore' });
  const ended = new Promise((ok) => demo.once('exit', ok));
  const state = () => core.card.get('/v1/state');
  const until = async (what, check) => {
    let s;
    for (const end = Date.now() + 12000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 60))) if (check(s = await state())) return s;
    assert.fail(`${what}: ${JSON.stringify(s)}`);
  };
  const press = (type, more) => core.card.post('/v1/commands', { type, ...more });
  try {
    await until('ready', (s) => s.nowPlaying?.itemId === 'one' && s.nowPlaying.state === 'paused' && !('audioUrl' in s.nowPlaying));
    await press('play');
    await until('sound', (s) => s.audio.kind === 'url' && s.audio.state === 'playing' && s.nowPlaying.state === 'playing');
    // The output ends the song, long before the 60 s of the list.
    let s = await until('the next song', (x) => x.nowPlaying.itemId === 'two' && x.audio.state === 'playing' && x.nowPlaying.state === 'playing');
    assert.ok(Math.abs(s.nowPlaying.positionMs - s.audio.positionMs) < 1000);
    await press('seek', { positionMs: 30000 });
    await until('the jump', (x) => x.audio.positionMs >= 30000 && x.nowPlaying.positionMs >= 30000);
    await press('pause');
    s = await until('a pause', (x) => x.audio.state === 'paused' && x.nowPlaying.state === 'paused');
    assert.ok(s.audio.positionMs >= 30000 && s.audio.positionMs < 45000);
    await press('play');
    await until('sound again', (x) => x.audio.state === 'playing' && x.audio.positionMs >= 30000);
    await press('next');
    await until('a song that fails is paused', (x) => x.nowPlaying.itemId === 'broken' && x.nowPlaying.state === 'paused' && x.audio.state === 'failed');
    await press('next');
    await press('play');
    await until('a song without sound', (x) => x.nowPlaying.itemId === 'silent' && x.nowPlaying.state === 'playing' && x.audio.kind === 'none');
  } finally {
    inLinux('touch "$1/demo-stop"', core.dir);
    await ended;
    inLinux('rm -f "$1/demo.json" "$1/demo-stop"', core.dir);
    await core.stop();
  }
});
