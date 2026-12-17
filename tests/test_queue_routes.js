/* English summary: Verify queue HTTP routes preserve safe dotted filenames. */
'use strict';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const registerQueueRoutes = require('../server/routes/queue');
const { createQueueStore } = require('../server/queue-store');

(async function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-queue-route-'));
  const queueFile = path.join(dir, 'queue.json');
  const app = express();
  const store = createQueueStore({ file: queueFile });
  registerQueueRoutes(app, { queueStore: store });
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const dottedPath = 'faso/MELKIOR...WEND SAN SAKE.mp3';
    const post = await fetch(base + '/api/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [
        { src: 'local', id: dottedPath, path: dottedPath, title: 'MELKIOR...WEND SAN SAKE' },
        { src: 'local', id: 'Sub/../outside.mp3', path: 'Sub/../outside.mp3' },
      ] }),
    });
    const posted = await post.json();
    assert.strictEqual(post.status, 201);
    assert.strictEqual(posted.added, 1);
    assert.strictEqual(posted.skipped.length, 1);
    assert.strictEqual(posted.skipped[0].reason, 'invalid');

    const listed = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(listed.count, 1);
    assert.strictEqual(listed.items[0].path, dottedPath);
    assert.strictEqual(listed.items[0].title, 'MELKIOR...WEND SAN SAKE');

    await new Promise((resolve) => setTimeout(resolve, 100));
    const persisted = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.strictEqual(persisted.entries[0].path, dottedPath);

    // --- Bornes réécrites par le mix (§28.12) ---------------------------
    const patched = await fetch(base + '/api/queue/0', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cueAt: 12.4, cueEndAt: 195, cueFit: true }),
    });
    const patchedBody = await patched.json();
    assert.strictEqual(patched.status, 200);
    assert.strictEqual(patchedBody.ok, true);
    assert.strictEqual(patchedBody.cueAt, 12.4);
    assert.strictEqual(patchedBody.cueEndAt, 195);
    assert.strictEqual(patchedBody.cueFit, true);

    const relisted = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(relisted.items[0].cueAt, 12.4);
    assert.strictEqual(relisted.items[0].cueEndAt, 195);
    assert.strictEqual(relisted.items[0].cueFit, true);

    await new Promise((resolve) => setTimeout(resolve, 100));
    const persistedCues = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.strictEqual(persistedCues.entries[0].cueFit, true);
    assert.strictEqual(persistedCues.entries[0].cueEndAt, 195);

    // Corps vide : aucune clé connue → refus, rien d'écrit.
    const empty = await fetch(base + '/api/queue/0', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(empty.status, 400);

    // Bornes incohérentes : refus, la ligne garde ses valeurs.
    const bad = await fetch(base + '/api/queue/0', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cueAt: 100, cueEndAt: 50 }),
    });
    assert.strictEqual(bad.status, 400);
    const afterBad = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(afterBad.items[0].cueAt, 12.4);

    // Hors bornes → 404 ; l'inclusion seule continue de fonctionner.
    const missing = await fetch(base + '/api/queue/99', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cueAt: 0 }),
    });
    assert.strictEqual(missing.status, 404);
    const include = await fetch(base + '/api/queue/0', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ included: false }),
    });
    const includeBody = await include.json();
    assert.strictEqual(include.status, 200);
    assert.strictEqual(includeBody.included, false);
    const afterInclude = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(afterInclude.items[0].cueAt, 12.4, 'les bornes survivent à un changement d’inclusion');
    assert.strictEqual(afterInclude.items[0].cueFit, true);

    const cleared = await fetch(base + '/api/queue', { method: 'DELETE' }).then((response) => response.json());
    assert.strictEqual(cleared.count, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    console.log('Routes playlist : filename avec « ... » accepté, traversal refusée, bornes du mix honorées.');
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
