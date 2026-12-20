/* English summary: Verify SoundCloud search, resolution, caching, Range, authentication, and errors. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { randomInt } = require('node:crypto');

(async function () {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-soundcloud-'));
  const root = path.resolve(__dirname, '..');
  const startId = randomInt(10000000000, 99999999990);
  const ids = [0, 1, 2, 3].map(i => String(startId + i));
  const files = ids.map(id => path.join(root, 'cache', 'audio', `sc.${id}.mp3`));
  let server;
  try {
    const mp3 = path.join(dir, 'tone.mp3');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', mp3]);
    const log = path.join(dir, 'calls');
    const bin = path.join(dir, 'yt-dlp-fixture');
    await fs.writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2), ids = ${JSON.stringify(ids)};
if (a.some(s => s.includes('cookies'))) process.exit(1);
if (a.includes('--dump-json')) {
  fs.appendFileSync(${JSON.stringify(log)}, 'flags\\n');
  let failed = false;
  for (const url of a.slice(a.indexOf('--') + 1)) {
    const id = url.split('/').at(-1);
    if (!ids.includes(id)) { failed = true; continue; }
    console.log(JSON.stringify({ extractor_key: 'Soundcloud', id, webpage_url: 'https://soundcloud.com/artist/track',
      duration: 30, formats: [{ url: 'https://example.com/audio', acodec: 'mp3', vcodec: 'none', format_id: id === ids[1] ? 'mp3_preview' : 'mp3' }] }));
  }
  process.exitCode = failed ? 1 : 0;
  return;
}
const input = a.at(-1);
const i = input.startsWith('scsearch') || input === 'https://soundcloud.com/artist/track' ? 0 : ids.indexOf(input.split('/').at(-1));
if (i < 0) process.exit(1);
fs.appendFileSync(${JSON.stringify(log)}, (a.includes('-x') ? 'extract' : input.startsWith('scsearch') ? 'search' : 'meta') + ' ' + i + '\\n');
const track = { extractor_key: 'Soundcloud', id: ids[i], webpage_url: 'https://soundcloud.com/artist/track', title: 'Test', duration: [1,30,75,130][i], formats: [{ url: 'https://example.com/audio', acodec: 'mp3', vcodec: 'none', format_id: i === 1 ? 'mp3_preview' : 'mp3' }] };
if (a.includes('-x')) {
  if (i === 1 || !a[a.indexOf('-f')+1].includes('format_id!*=preview')) process.exit(1);
  fs.copyFileSync(${JSON.stringify(mp3)}, a[a.indexOf('-o')+1].replace('%(ext)s','mp3'));
} else if (input.startsWith('scsearch')) {
  const count = Math.min(24, Number(input.match(/^scsearch(\\d+):/)[1]));
  console.log(JSON.stringify({ entries: Array.from({ length: count }, (_, j) => ({ ...track, id: String(Number(ids[0]) + j) })) }));
} else console.log(JSON.stringify(track));
`, { mode: 0o700 });
    process.env.YTDLP_BIN = bin;
    process.env.SC_PREFETCH_FLAGS = '1';
    const { createApp } = require('../server/server');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const base = 'http://127.0.0.1:' + server.address().port;
    assert.equal((await fetch(base + '/api/sc/search?q=test')).status, 403);
    const { token } = await (await fetch(base + '/api/session')).json();
    const get = (url, opts = {}) => fetch(base + '/api/' + url, { ...opts, headers: { 'X-Local-Token': token, ...opts.headers } });
    const flags = values => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: values }) });
    assert.equal((await fetch(base + '/api/sc/prefetch-flags', flags(ids))).status, 403);
    assert.equal((await get('sc/prefetch-flags', flags(['https://example.com/']))).status, 400);
    const requested = [ids[0], ids[1], ids[1], '0'];
    const check = async () => {
      const res = await get('sc/prefetch-flags', flags(requested));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { previewOnly: [ids[1]] });
    };
    await Promise.all([check(), check()]);
    await check();
    const searches = await Promise.all([get('sc/search?q=test'), get('sc/search?q=test')]);
    for (const reply of searches) {
      assert.equal(reply.status, 200);
      const { results, nextCursor } = await reply.json();
      assert.equal(results.length, 12);
      assert.equal(results[0].provider, 'soundcloud');
      assert.equal(nextCursor, '2');
    }
    const second = await (await get('sc/search?q=test&page=2')).json();
    assert.equal(second.results[0].id, String(startId + 12));
    // Fake yt-dlp caps at 24 entries = 2 pages of 12 : no next page.
    assert.equal(second.nextCursor, null);
    // Fake yt-dlp caps at 24 entries = 2 pages of 12 : page 3 is empty.
    const third = await (await get('sc/search?q=test&page=3')).json();
    assert.equal(third.results.length, 0);
    assert.equal(third.nextCursor, null);
    assert.equal((await get('sc/search?q=test&page=11')).status, 400);
    assert.equal((await get('sc/search?q=%20')).status, 400);
    assert.equal((await get('sc/resolve?url=' + encodeURIComponent('https://evil.example/artist/track'))).status, 400);
    assert.equal((await get('sc/resolve?url=' + encodeURIComponent('https://soundcloud.com/artist/track'))).status, 200);
    assert.equal((await get('sc/resolve?url=' + ids[0])).status, 200);
    const stream = await (await get('sc/streams/' + ids[0])).json();
    assert.equal(stream.audioStreams[0].url, '/api/audio/' + ids[0] + '?src=sc');
    assert.equal((await get('audio/abcxyz?src=sc')).status, 400);
    assert.equal((await get('audio/' + ids[0] + '?src=sc&src=yt')).status, 400);
    assert.equal((await get('download-ready/' + ids[0] + '?src=sc', { method: 'HEAD' })).status, 204);
    const audio = () => get('audio/' + ids[0] + '?src=sc', { headers: { Range: 'bytes=0-31' } });
    const expected = await fs.readFile(mp3);
    for (const r of await Promise.all([audio(), audio()])) {
      assert.equal(r.status, 206);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), expected.subarray(0, 32));
    }
    assert.equal((await get('download-ready/' + ids[0] + '?src=sc', { method: 'HEAD' })).status, 200);
    assert.equal((await get('download-ready/' + ids[0], { method: 'HEAD' })).status, 204);
    assert.deepEqual(Buffer.from(await (await get('download/' + ids[0] + '?src=sc')).arrayBuffer()), expected);
    const cfg = await get('config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxTrackDurationSec: 120 }) });
    assert.equal(cfg.status, 200);
    for (const [i, code] of [[1, 'preview-only'], [2, 'truncated-audio'], [3, 'track-too-long']]) {
      const r = await get('audio/' + ids[i] + '?src=sc');
      assert.equal(r.status, 422);
      assert.equal((await r.json()).code, code);
      await assert.rejects(fs.stat(files[i]), { code: 'ENOENT' });
    }
    const calls = (await fs.readFile(log, 'utf8')).split('\n');
    // Pages 2 et 3 réutilisent le lot de 25 (2 pages de 12 + témoin) : 1 seule extraction.
    assert.equal(calls.filter(c => c === 'search 0').length, 1);
    assert.equal(calls.filter(c => c === 'flags').length, 1);
    assert.equal(calls.filter(c => c === 'extract 0').length, 1);
    assert.ok(!calls.includes('extract 1') && !calls.includes('extract 3'));
    console.log('SoundCloud API : recherche, résolution, cache, Range, authentification et refus vérifiés.');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await Promise.all(files.map(file => fs.rm(file, { force: true })));
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });