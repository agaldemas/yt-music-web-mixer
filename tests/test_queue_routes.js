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

    // --- Jeton de version par entrée (deux onglets) ---------------------
    // Chaque ligne porte `ver`, incrémenté à chaque mutation.
    const versioned = await fetch(base + '/api/queue').then((response) => response.json());
    const verNow = versioned.items[0].ver;
    assert.ok(Number.isInteger(verNow) && verNow > 1,
      'chaque mutation incrémente `ver` (lu : ' + verNow + ')');

    // Jeton périmé : refus 409, l'entrée À JOUR est dans la réponse et la ligne
    // n'a pas bougé (l'autre onglet aurait sinon été écrasé en silence).
    const stale = await fetch(base + '/api/queue/0', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ included: false, ifVer: verNow - 1 }),
    });
    const staleBody = await stale.json();
    assert.strictEqual(stale.status, 409);
    assert.strictEqual(staleBody.conflict, true);
    assert.strictEqual(staleBody.code, 'version-conflict');
    assert.ok(staleBody.entry && staleBody.entry.ver === verNow, 'le 409 renvoie l’entrée à jour');
    assert.strictEqual(staleBody.entry.included, false, 'la valeur réelle de l’autre fenêtre est renvoyée');
    const untouched = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(untouched.items[0].ver, verNow, 'un 409 n’écrit rien');
    assert.strictEqual(untouched.items[0].included, false);

    // Jeton correct : la mutation passe et la version avance.
    const fresh = await fetch(base + '/api/queue/0', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ included: true, ifVer: verNow }),
    });
    const freshBody = await fresh.json();
    assert.strictEqual(fresh.status, 200);
    assert.strictEqual(freshBody.ver, verNow + 1, 'la version avance de un par mutation');

    // Sans jeton : comportement d’origine, rétrocompatible.
    const legacy = await fetch(base + '/api/queue/0', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ included: false }),
    });
    assert.strictEqual(legacy.status, 200, 'un client sans `ifVer` n’est jamais bloqué');

    const verAfterLegacy = (await fetch(base + '/api/queue').then((response) => response.json())).items[0].ver;

    // Lot (`/included`) : une seule ligne périmée refuse tout le lot.
    const bulkStale = await fetch(base + '/api/queue/included', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indices: [0], included: true, ifVers: [verAfterLegacy - 1] }),
    });
    const bulkStaleBody = await bulkStale.json();
    assert.strictEqual(bulkStale.status, 409);
    assert.strictEqual(bulkStaleBody.entries.length, 1, 'le 409 du lot porte les entrées périmées');
    const afterBulkStale = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(afterBulkStale.items[0].ver, verAfterLegacy, 'le lot refusé n’écrit rien');

    const bulkFresh = await fetch(base + '/api/queue/included', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indices: [0], included: true, ifVers: [verAfterLegacy] }),
    });
    assert.strictEqual(bulkFresh.status, 200, 'le lot passe quand toutes les versions sont fraîches');

    // DELETE : jeton périmé refusé, jeton frais accepté.
    const verBeforeDelete = (await fetch(base + '/api/queue').then((response) => response.json())).items[0].ver;
    const deleteStale = await fetch(base + '/api/queue/0?ifVer=' + (verBeforeDelete - 1), { method: 'DELETE' });
    assert.strictEqual(deleteStale.status, 409, 'supprimer sur une version périmée est refusé');
    const stillThere = await fetch(base + '/api/queue').then((response) => response.json());
    assert.strictEqual(stillThere.count, 1, 'la ligne refusée est toujours là');

    const deleteFresh = await fetch(base + '/api/queue/0?ifVer=' + verBeforeDelete, { method: 'DELETE' });
    assert.strictEqual(deleteFresh.status, 200, 'supprimer sur la version lue passe');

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
