/* English summary: Verify the cross-window deck message client: FIFO head, claim, send and SSE updates. */
'use strict';
// tests/test_deck_messages.js — js/deck-messages.js sans réseau ni vrai SSE.
//
// LocalAPI et EventSource sont remplacés par des doublures : le module ne
// dessine rien, on vérifie l'état exposé, les en-têtes et les callbacks.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}

// ===== Doublures =====
const storage = new Map();
const requests = [];
const streams = [];

let enabled = true;
let listState = { ok: true, head: { id: 'm1', track: { title: 'Titre 1' } }, pending: 2 };
let listPayload = { ok: true, status: 200, json: async () => listState };
let handler = async (url) => ({ ok: true, status: 200, json: async () => ({ ok: true, next: null }) });
let tokenRejects = false;

const win = {
  sessionStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
  },
  crypto: { randomUUID: () => 'uuid-fixe' },
  LocalAPI: {
    available: () => enabled,
    getToken: async () => {
      if (tokenRejects) throw new Error('session refusée');
      return 'tok/1';
    },
    fetch: async (url, options) => {
      requests.push({ url: url, options: options || {} });
      if (url === '/api/msg/list') return listPayload;
      return handler(url, options || {});
    },
  },
};
global.window = win;

function FakeEventSource(url) {
  this.url = url;
  this.listeners = {};
  this.onopen = null;
  this.onerror = null;
  this.addEventListener = (name, fn) => { (this.listeners[name] = this.listeners[name] || []).push(fn); };
  this.emit = (name, data) => {
    (this.listeners[name] || []).forEach((fn) => fn({ data: data }));
  };
  streams.push(this);
}
global.EventSource = FakeEventSource;

require(path.join(ROOT, 'js/deck-messages.js'));
const M = win.DeckMessages;

function postBody(request) { return JSON.parse(request.options.body); }
function headerOf(request, name) {
  const headers = request.options.headers || {};
  return headers[name];
}
function requestsTo(url) { return requests.filter((r) => r.url === url); }

(async function main() {
  // ===== Identité de fenêtre =====
  ok(M.clientId === 'uuid-fixe', 'clientId généré par crypto.randomUUID');
  ok(storage.get('deck-msg-client-id') === 'uuid-fixe', 'clientId mémorisé en sessionStorage');

  // ===== Désactivé sans backend =====
  enabled = false;
  const events = [];
  let errors = [];
  M.start({ onChange: (head, pending) => events.push([head, pending]) });
  await Promise.resolve();
  ok(M.isEnabled() === false, 'isEnabled faux sans LocalAPI');
  ok(requests.length === 0 && streams.length === 0, 'désactivé : ni requête ni flux');

  // ===== Démarrage complet =====
  enabled = true;
  errors = [];
  M.start({
    onChange: (head, pending) => events.push([head, pending]),
    onError: (err) => errors.push(err),
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  ok(requestsTo('/api/msg/list').length === 1, 'start lit la tête de file (GET /api/msg/list)');
  ok(M.head() && M.head().id === 'm1' && M.pending() === 2, 'état initial repris de la réponse serveur');
  ok(events.length >= 1 && events[events.length - 1][1] === 2, 'onChange appelé avec head et compteur');
  ok(streams.length === 1, 'un seul flux EventSource ouvert');
  ok(streams[0].url === '/api/msg/events?t=tok%2F1', 'le jeton passe en query, encodé (' + streams[0].url + ')');

  // Événement SSE : remplace la tête.
  streams[0].emit('update', JSON.stringify({ head: { id: 'm2' }, pending: 1 }));
  ok(M.head().id === 'm2' && M.pending() === 1, 'event update applique la nouvelle tête');
  const beforeBad = M.head();
  streams[0].emit('update', '{pas du json');
  ok(M.head() === beforeBad, 'event update illisible ignoré sans casser');
  streams[0].emit('update', '');
  ok(M.head() === beforeBad, 'event update vide ignoré');

  // Reconnexion : onopen relit l'état complet.
  const listBefore = requestsTo('/api/msg/list').length;
  streams[0].onopen();
  await new Promise((resolve) => setImmediate(resolve));
  ok(requestsTo('/api/msg/list').length === listBefore + 1, 'onopen relit /api/msg/list après reconnexion');

  // Erreur de flux.
  streams[0].onerror();
  ok(errors.length === 1 && /interrompu/.test(errors[0].message), 'onerror remonte une erreur de flux');

  // Second start : rafraîchit sans rouvrir de flux.
  const streamsBefore = streams.length;
  const listBefore2 = requestsTo('/api/msg/list').length;
  M.start({ onChange: () => {}, onError: (err) => errors.push(err) });
  await new Promise((resolve) => setImmediate(resolve));
  ok(streams.length === streamsBefore, 'second start ne rouvre pas de flux');
  ok(requestsTo('/api/msg/list').length === listBefore2 + 1, 'second start rafraîchit quand même');

  // ===== envoyer =====
  handler = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, message: { id: 'm3' } }) });
  requests.length = 0;
  const sent = await M.send({ track: { provider: 'youtube', id: 'abc' }, cueAt: 12 });
  const sendReq = requestsTo('/api/msg/send')[0];
  ok(!!sendReq && sendReq.options.method === 'POST', 'send poste sur /api/msg/send');
  ok(sent.ok === true && sent.message.id === 'm3', 'send renvoie le message créé');
  const sendBody = postBody(sendReq);
  ok(sendBody.from.clientId === M.clientId && sendBody.cueAt === 12 && sendBody.track.id === 'abc',
    'send transporte clientId, piste et cue');
  ok(headerOf(sendReq, 'Content-Type') === 'application/json', 'send déclare le contenu JSON');
  const sendDefaults = await M.send();
  ok(postBody(requestsTo('/api/msg/send')[1]).track === undefined, 'send sans piste ne lève rien');

  // ===== claim =====
  handler = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, next: { id: 'm4' }, pending: 1 }) });
  requests.length = 0;
  const claimed = await M.claim('m3', 'A');
  const claimReq = requestsTo('/api/msg/claim')[0];
  ok(claimReq.options.method === 'POST', 'claim poste sur /api/msg/claim');
  ok(postBody(claimReq).id === 'm3' && postBody(claimReq).deck === 'A', 'claim transporte id et voie');
  ok(headerOf(claimReq, 'X-Msg-Client') === M.clientId, 'claim identifie la fenêtre (X-Msg-Client)');
  ok(claimed.next.id === 'm4' && M.head().id === 'm4', 'claim expose la tête suivante');

  handler = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, next: null }) });
  await M.claim('m4', 'B');
  ok(M.head() === null && M.pending() === 0, 'claim de la dernière tête vide la file');

  // ===== expire =====
  handler = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, next: { id: 'm5' } }) });
  requests.length = 0;
  await M.expire('mX');
  ok(postBody(requestsTo('/api/msg/expire')[0]).id === 'mX', 'expire transporte l’id');
  ok(M.head().id === 'm5', 'expire expose la tête suivante');

  // ===== refus serveur =====
  handler = async () => ({
    ok: false, status: 409,
    json: async () => ({ error: 'Message déjà pris', code: 'taken', by: { clientId: 'autre' } }),
  });
  let refusal = null;
  try { await M.claim('m5', 'A'); } catch (err) { refusal = err; }
  ok(refusal && refusal.status === 409 && refusal.code === 'taken' && refusal.by.clientId === 'autre',
    'un refus 409 remonte statut, code et auteur');
  ok(refusal && /déjà pris/.test(refusal.message), 'le message d’erreur serveur est conservé');

  // Corps non JSON : message générique.
  handler = async () => ({ ok: false, status: 500, json: async () => { throw new Error('pas de json'); } });
  let generic = null;
  try { await M.expire('m5'); } catch (err) { generic = err; }
  ok(generic && generic.status === 500 && /Requête refusée/.test(generic.message),
    'une réponse illisible donne « Requête refusée »');

  // ===== pannes =====
  errors = [];
  listPayload = { ok: false, status: 503, json: async () => ({}) };
  await M.refresh();
  ok(M.head() === null || M.head().id === 'm5', 'refresh sur réponse non-OK laisse l’état intact');

  listPayload = { ok: true, status: 200, json: async () => { throw new Error('json cassé'); } };
  await M.refresh();
  ok(errors.length >= 1 && /json cassé/.test(errors[0].message), 'refresh en échec remonte onError');

  tokenRejects = true;
  enabled = true;
  // Nouveau module-state non requis : start() sur un module déjà démarré
  // rafraîchit seulement, donc on teste l'échec de jeton via un flux neuf.
  const freshRoot = require('path').join(ROOT, 'js/deck-messages.js');
  delete require.cache[require.resolve(freshRoot)];
  streams.length = 0;
  errors = [];
  require(freshRoot);
  const fresh = win.DeckMessages;
  fresh.start({ onError: (err) => errors.push(err) });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  ok(streams.length === 0 && errors.some((e) => /session refusée/.test(e.message)),
    'échec de jeton à l’ouverture du flux remonte onError');

  console.log('\nDeck messages : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
