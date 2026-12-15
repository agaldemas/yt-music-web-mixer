'use strict';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const registerQueue = require('../server/routes/queue');
const { createQueueStore } = require('../server/queue-store');

(async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-queue-rename-'));
  const store = createQueueStore({ file: path.join(dir, 'queue.json') });
  store.add([{ src: 'local', path: 'Piste 1.mp3', title: 'Piste 1', size: 1234 }]);
  const app = express();
  registerQueue(app, { queueStore: store });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    let response = await fetch(base + '/api/queue');
    let rows = (await response.json()).items;
    assert.strictEqual(rows.length, 1);
    const originalIndex = rows[0].index;

    response = await fetch(base + '/api/queue/local-path', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPath: 'Piste 1.mp3', newPath: 'Africando-Gombo.mp3', title: 'Gombo', uploader: 'Africando', size: 2000 }),
    });
    assert.strictEqual(response.status, 200);
    assert.strictEqual((await response.json()).updated, 1);
    response = await fetch(base + '/api/queue');
    rows = (await response.json()).items;
    assert.strictEqual(rows[0].index, originalIndex, 'le renommage ne change pas la position');
    assert.strictEqual(rows[0].path, 'Africando-Gombo.mp3');
    assert.strictEqual(rows[0].id, 'Africando-Gombo.mp3');
    assert.strictEqual(rows[0].title, 'Gombo');
    assert.strictEqual(rows[0].uploader, 'Africando');

    response = await fetch(base + '/api/queue/local-path', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPath: 'Africando-Gombo.mp3', newPath: '../outside.mp3' }),
    });
    assert.strictEqual(response.status, 400, 'un chemin de sortie est refusé');
    console.log('Queue rename: chemin local et métadonnées mis à jour sans déplacement dans la liste.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => setTimeout(resolve, 130));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
