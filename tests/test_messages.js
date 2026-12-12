/* English summary: Verify DJ message FIFO ordering, claim arbitration, validation, expiry, and API protection. */
'use strict';
// tests/test_messages.js — Messages DJ inter-fenêtres.
//
// Couvre le store (file FIFO, arbitrage du claim, purge) et les routes
// /api/msg/* (jeton, validation, flux SSE). Aucune dépendance : Node brut,
// serveur sur un port éphémère, fermé dans un finally.

const http = require('http');
const { createMessageStore } = require('../server/messages');
const { createApp } = require('../server/server');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}
function throwsWith(fn, status, code, label) {
  try {
    fn();
    ok(false, label + ' (aucune erreur levée)');
  } catch (err) {
    ok(err.status === status && (!code || err.code === code), label + ' [' + err.status + '/' + err.code + ']');
  }
}

const TRACK = { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'T', duration: 213 };

// ===== Partie A : le store =====
(function storeTests() {
  let clock = 1000;
  const store = createMessageStore({ ttlMs: 1000, max: 3, now: () => clock });

  const m1 = store.add({ from: { clientId: 'x' }, track: TRACK, cueAt: 10 });
  const m2 = store.add({ from: { clientId: 'y' }, track: TRACK, cueAt: 20 });
  const m3 = store.add({ from: { clientId: 'z' }, track: TRACK, cueAt: 30 });

  ok(store.head().id === m1.id, 'head = premier message');
  ok(store.list().pending === 3, 'pending = 3');

  // Non-tête refusée.
  throwsWith(() => store.claim(m3.id, 'x', 'A'), 409, 'not-head', 'claim hors tête refusé');

  ok(store.claim(m1.id, 'x', 'A').next.id === m2.id, 'claim 1 → tête = 2');
  ok(store.claim(m2.id, 'x', 'B').next.id === m3.id, 'claim 2 → tête = 3');

  // Seconde fenêtre sur un message déjà pris.
  throwsWith(() => store.claim(m1.id, 'q', 'B'), 409, 'taken', 'claim par une autre fenêtre refusé');
  ok(store.claim(m1.id, 'x', 'A').ok === true, 'claim idempotent pour le même client');

  ok(store.claim(m3.id, 'x', 'A').next === null, 'claim 3 → file vide');

  // expire
  const m4 = store.add({ from: { clientId: 'z' }, track: TRACK, cueAt: 0 });
  const m5 = store.add({ from: { clientId: 'z' }, track: TRACK, cueAt: 0 });
  ok(store.expire(m4.id).next.id === m5.id, 'expire tête → tête suivante');
  throwsWith(() => store.expire('inconnu'), 404, 'unknown-message', 'expire id inconnu');
  throwsWith(() => store.expire(m5.id + 'x'), 404, 'unknown-message', 'expire id non présent');

  // Validation
  throwsWith(() => store.add({ from: {}, track: TRACK, cueAt: -1 }), 400, 'invalid-cue', 'cueAt négatif refusé');
  throwsWith(() => store.add({ from: {}, track: TRACK, cueAt: 'abc' }), 400, 'invalid-cue', 'cueAt non numérique refusé');
  throwsWith(() => store.add({ from: {}, track: TRACK, cueAt: 999 }), 400, 'invalid-cue', 'cueAt au-delà de la durée refusé');
  throwsWith(() => store.add({ from: {}, track: {} }), 400, 'invalid-provider', 'provider absent refusé');
  throwsWith(() => store.add({ from: {}, track: { provider: 'deezer', id: 'x' } }), 400, 'invalid-provider', 'provider inconnu refusé');
  throwsWith(() => store.add({ from: {}, track: { provider: 'youtube' } }), 400, 'invalid-id', 'id absent refusé');

  // Purge max
  const bounded = createMessageStore({ max: 3 });
  [1, 2, 3, 4].forEach((i) => bounded.add({ from: { clientId: 'q' }, track: TRACK, cueAt: i }));
  ok(bounded.list().pending === 3, 'borne max respectée');

  // TTL
  clock = 1000;
  const ttl = createMessageStore({ ttlMs: 1000, now: () => clock });
  ttl.add({ from: {}, track: TRACK, cueAt: 0 });
  clock += 2000;
  ok(ttl.head() === null && ttl.list().pending === 0, 'expiration TTL appliquée');
})();

// ===== Partie B : les routes =====
(async function routeTests() {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = 'http://127.0.0.1:' + server.address().port;

  try {
    const token = (await (await fetch(base + '/api/session')).json()).token;
    const authHeaders = { 'Content-Type': 'application/json', 'X-Local-Token': token };

    let res = await fetch(base + '/api/msg/list', { headers: { 'X-Local-Token': token } });
    const empty = await res.json();
    ok(res.status === 200 && empty.ok === true && empty.head === null && empty.pending === 0, 'GET /api/msg/list vide');

    res = await fetch(base + '/api/msg/list');
    ok(res.status === 403, 'GET /api/msg/list sans jeton → 403');

    res = await fetch(base + '/api/msg/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    ok(res.status === 403, 'POST /api/msg/send sans jeton → 403');

    res = await fetch(base + '/api/msg/send', {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ from: { clientId: 'x' }, track: TRACK, cueAt: 10 }),
    });
    const sent = await res.json();
    ok(res.status === 200 && sent.ok === true && !!sent.message.id, 'POST /api/msg/send valide');

    res = await fetch(base + '/api/msg/send', {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ from: { clientId: 'x' }, track: TRACK, cueAt: -5 }),
    });
    ok(res.status === 400, 'POST /api/msg/send cueAt invalide → 400');

    res = await fetch(base + '/api/msg/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    ok(res.status === 403, 'POST /api/msg/claim sans jeton → 403');

    res = await fetch(base + '/api/msg/claim', {
      method: 'POST',
      headers: Object.assign({ 'X-Msg-Client': 'x' }, authHeaders),
      body: JSON.stringify({ id: sent.message.id, deck: 'A' }),
    });
    const claimed = await res.json();
    ok(res.status === 200 && claimed.ok === true && claimed.next === null, 'POST /api/msg/claim → file vide');

    res = await fetch(base + '/api/msg/events');
    ok(res.status === 403, 'GET /api/msg/events sans jeton → 403');

    res = await fetch(base + '/api/msg/events?t=invalide');
    ok(res.status === 403, 'GET /api/msg/events jeton invalide → 403');

    // Flux SSE réel : statut, type de contenu, premier événement.
    const sse = await new Promise((resolve) => {
      const req = http.get(base + '/api/msg/events?t=' + token, (streamRes) => {
        let body = '';
        const timer = setTimeout(() => { req.destroy(); resolve({ status: streamRes.statusCode, type: streamRes.headers['content-type'], body }); }, 800);
        streamRes.on('data', (chunk) => { body += chunk; if (body.indexOf('event: update') === 0) { /* attendu */ } });
        streamRes.on('end', () => { clearTimeout(timer); resolve({ status: streamRes.statusCode, type: streamRes.headers['content-type'], body }); });
        streamRes.on('error', () => { clearTimeout(timer); resolve({ status: streamRes.statusCode, type: streamRes.headers['content-type'], body }); });
      });
      req.on('error', () => resolve({ status: 0, type: '', body: '' }));
    });
    ok(sse.status === 200 && /text\/event-stream/.test(sse.type) && sse.body.indexOf('event: update') === 0,
      'flux SSE : 200, text/event-stream, premier événement update');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('\nMessages DJ : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
