/* English summary: Expose the DJ message FIFO through authenticated HTTP and server-sent events. */
/* server/routes/messages.js — Messagerie DJ inter-fenêtres
 *
 * File FIFO en mémoire, diffusée en SSE. Le store et l'ensemble des flux
 * SSE sont créés par `createApp()` et passés ici : deux apps distinctes ne
 * partagent donc pas la même file (les tests instancient plusieurs apps).
 *
 * Seul le plus ancien message est prenable, et une seule fenêtre peut le
 * charger — l'arbitrage est serveur, jamais client.
 */

'use strict';

const express = require('express');
const { LOCAL_TOKEN } = require('../config');

module.exports = function register(app, ctx) {
  const msgStore = ctx.msgStore;
  const msgStreams = ctx.msgStreams;

  function broadcastMessages() {
    const snapshot = msgStore.list();
    const payload = 'event: update\ndata: '
      + JSON.stringify({ head: snapshot.head, pending: snapshot.pending }) + '\n\n';
    for (const stream of msgStreams) {
      try { stream.write(payload); } catch (_) { msgStreams.delete(stream); }
    }
  }

  app.get('/api/msg/list', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const snapshot = msgStore.list();
    res.json({ ok: true, head: snapshot.head, pending: snapshot.pending });
  });

  app.post('/api/msg/send', express.json({ limit: '8kb' }), (req, res) => {
    try {
      const message = msgStore.add(req.body || {});
      broadcastMessages();
      res.json({ ok: true, message });
    } catch (err) {
      res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
    }
  });

  app.post('/api/msg/claim', express.json({ limit: '2kb' }), (req, res) => {
    try {
      const result = msgStore.claim((req.body || {}).id, req.get('X-Msg-Client') || '', (req.body || {}).deck);
      broadcastMessages();
      res.json({ ok: true, next: result.next });
    } catch (err) {
      res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid', by: err.by });
    }
  });

  app.post('/api/msg/expire', express.json({ limit: '2kb' }), (req, res) => {
    try {
      const result = msgStore.expire((req.body || {}).id);
      broadcastMessages();
      res.json({ ok: true, next: result.next });
    } catch (err) {
      res.status(err.status || 400).json({ ok: false, error: err.message, code: err.code || 'invalid' });
    }
  });

  // EventSource ne peut pas poser d'en-tête : le jeton passe en query.
  app.get('/api/msg/events', (req, res) => {
    if (req.query.t !== LOCAL_TOKEN) {
      return res.status(403).json({ ok: false, error: 'Accès local non autorisé.' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const snapshot = msgStore.list();
    res.write('event: update\ndata: '
      + JSON.stringify({ head: snapshot.head, pending: snapshot.pending }) + '\n\n');
    msgStreams.add(res);
    const ping = setInterval(() => {
      try { res.write('event: ping\ndata: {}\n\n'); } catch (_) { /* client parti */ }
    }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      msgStreams.delete(res);
    });
  });
};
