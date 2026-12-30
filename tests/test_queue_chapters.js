// English summary: Verify queued compilation chapters persist without adding playlist rows.
// tests/test_queue_chapters.js — Structure de compilation attachée à une entrée
// de playlist (server/queue-store.js + PATCH /api/queue/:index/chapters).
//
// L'invariant qui compte : les pistes ne sont PAS des entrées de playlist. Le
// nombre d'entrées et l'index affiché ne bougent pas quand on attache, modifie
// ou vide la structure.
'use strict';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const registerQueueRoutes = require(path.resolve(__dirname, '..', 'server', 'routes', 'queue'));
const { createQueueStore, normalizeChapters } = require(path.resolve(__dirname, '..', 'server', 'queue-store'));

const CHAPTERS = [
  { index: 1, start: 0, end: 242, title: 'Love Shine Bright' },
  { index: 2, start: 242, end: 548, title: 'Mind Who You Beg For Help' },
  { index: 3, start: 548, end: 695, title: 'Calling Rasta For I' },
];

// --- Normalisation (pure) ----------------------------------------------
const normalized = normalizeChapters([
  { start: 0, end: 100, title: 'Alpha' },
  { start: 100, end: 50, title: 'Fin avant début' },
  { start: 100, end: 200 },
  { start: 200, end: 300, title: 'Gamma', enabled: false },
]);
assert.strictEqual(normalized.length, 3, 'les bornes incohérentes sont jetées');
assert.strictEqual(normalized[0].dur, 100, 'durée = fin − début');
assert.strictEqual(normalized[0].enabled, true, 'une piste est incluse par défaut');
assert.strictEqual(normalized[2].enabled, false, 'enabled=false est conservé');
assert.strictEqual(normalizeChapters('nope').length, 0, 'une valeur non tableau donne une liste vide');

(async function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-queue-chapters-'));
  const queueFile = path.join(dir, 'queue.json');
  const app = express();
  const store = createQueueStore({ file: queueFile });
  registerQueueRoutes(app, { queueStore: store });
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;

    await fetch(base + '/api/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [
        { id: 't5-sSL5XBiU', src: 'yt', title: 'CULTURE (Roots Reggae)', duration: 4699 },
        { id: 'dQw4w9WgXcQ', src: 'yt', title: 'Autre morceau', duration: 213 },
      ] }),
    });

    // --- Attachement -----------------------------------------------------
    const patched = await fetch(base + '/api/queue/0/chapters', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: CHAPTERS }),
    });
    const patchedBody = await patched.json();
    assert.strictEqual(patched.status, 200);
    assert.strictEqual(patchedBody.ok, true);
    assert.strictEqual(patchedBody.index, 0);
    assert.strictEqual(patchedBody.chapters.length, 3);
    assert.strictEqual(patchedBody.count, 2, 'les pistes ne créent aucune entrée');

    // --- Relecture : structure exposée, index intact ---------------------
    const listed = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(listed.count, 2, 'la playlist garde deux entrées');
    assert.strictEqual(listed.items[0].index, 0);
    assert.strictEqual(listed.items[1].index, 1);
    assert.strictEqual(listed.items[0].chapters.length, 3);
    assert.strictEqual(listed.items[0].chapters[1].start, 242);
    assert.strictEqual(listed.items[0].chapters[1].dur, 306);
    assert.deepStrictEqual(listed.items[1].chapters, [], 'une entrée simple n\'a pas de pistes');

    // --- Persistance -----------------------------------------------------
    await new Promise((resolve) => setTimeout(resolve, 120));
    const persisted = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.strictEqual(persisted.entries[0].chapters.length, 3);
    assert.strictEqual(persisted.entries[1].chapters.length, 0);

    // --- Modification : une piste décochée reste dans la structure -------
    const withoutOne = CHAPTERS.map((track, i) => Object.assign({}, track, { enabled: i !== 2 }));
    const rePatched = await fetch(base + '/api/queue/0/chapters', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: withoutOne }),
    });
    const rePatchedBody = await rePatched.json();
    assert.strictEqual(rePatchedBody.chapters.length, 3);
    assert.strictEqual(rePatchedBody.chapters[2].enabled, false);
    assert.strictEqual((await fetch(base + '/api/queue').then((r) => r.json())).count, 2);

    // --- Refus -----------------------------------------------------------
    const badIndex = await fetch(base + '/api/queue/9/chapters', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: CHAPTERS }),
    });
    assert.strictEqual(badIndex.status, 404);

    const badBody = await fetch(base + '/api/queue/0/chapters', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: 'nope' }),
    });
    assert.strictEqual(badBody.status, 400);

    const stillThere = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(stillThere.items[0].chapters.length, 3, 'un refus ne touche pas la structure');

    // --- Décocher la piste ne décoche pas l'entrée ------------------------
    assert.strictEqual(stillThere.items[0].included, true);

    console.log('Chapitres : store et route conformes, index de playlist stable.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error('FAIL : ' + error.message);
  process.exit(1);
});
