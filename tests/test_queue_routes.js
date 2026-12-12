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

    const cleared = await fetch(base + '/api/queue', { method: 'DELETE' }).then((response) => response.json());
    assert.strictEqual(cleared.count, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    console.log('Routes playlist : filename avec « ... » accepté, traversal refusée.');
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
