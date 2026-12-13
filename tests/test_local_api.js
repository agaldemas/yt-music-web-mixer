/* English summary: Verify local API session token handling, header injection and retry on 403. */
'use strict';
// tests/test_local_api.js — js/local-api.js avec un window.fetch factice.
//
// Le module est chargé une fois ; chaque scénario remplace `window.fetch`
// et l'origine de la page. Aucun réseau.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}
async function rejectsWith(promise, pattern, label) {
  try {
    await promise;
    ok(false, label + ' (aucune erreur)');
  } catch (err) {
    ok(pattern.test(String(err && err.message)), label + ' [' + (err && err.message) + ']');
  }
}

function reply(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    json: async () => {
      if (body === undefined) throw new Error('pas de JSON');
      return body;
    },
  };
}

const calls = [];
let handler = async () => reply(200, {});

const win = {
  location: { protocol: 'file:', href: 'file:///app/index.html' },
  fetch: async (url, options) => {
    calls.push({ url: String(url), options: options || {} });
    return handler(String(url), options || {});
  },
};
global.window = win;
require(path.join(ROOT, 'js/local-api.js'));
const L = win.LocalAPI;

function headerOf(options, name) {
  const headers = options && options.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name] || null;
}
function lastCall() { return calls[calls.length - 1]; }
function reset() { calls.length = 0; }

(async function main() {
  // ===== file:// : pas de backend =====
  ok(L.available() === false, 'file:// : available() faux');
  await rejectsWith(L.getToken(), /file:\/\//, 'file:// : getToken rejette');
  const healthFile = await L.getHealth();
  ok(healthFile.ok === false && healthFile.ready === false
    && healthFile.capabilities.metadata === false && healthFile.capabilities.audio === false,
    'file:// : getHealth renvoie le repli');
  handler = async () => reply(200, { lu: true });
  reset();
  const passthrough = await L.fetch('/api/queue');
  ok(calls.length === 1 && headerOf(lastCall().options, 'x-local-token') === null,
    'file:// : fetch passe sans jeton');
  ok(passthrough.ok === true, 'file:// : fetch délègue à window.fetch');

  // ===== http:// : jeton et en-tête =====
  win.location = { protocol: 'http:', href: 'http://127.0.0.1:5400/index.html', origin: 'http://127.0.0.1:5400' };
  ok(L.available() === true, 'http : available() vrai');

  let sessionBody = { token: 'tok-1' };
  let sessionStatus = 200;
  handler = async (url) => {
    if (url === '/api/session') {
      if (sessionStatus !== 200) return reply(sessionStatus, { error: 'nope' });
      return reply(200, sessionBody);
    }
    return reply(200, { ok: true });
  };

  reset();
  const tok = await L.getToken();
  ok(tok === 'tok-1', 'getToken lit data.token');
  await L.getToken();
  ok(calls.filter((c) => c.url === '/api/session').length === 1, 'le jeton est mémorisé entre deux appels');
  await L.getToken(true);
  ok(calls.filter((c) => c.url === '/api/session').length === 2, 'getToken(true) force une nouvelle session');

  reset();
  const res = await L.fetch('/api/library', { headers: { 'Content-Type': 'application/json' } });
  ok(res.ok === true, 'fetch /api/library réussit');
  ok(headerOf(lastCall().options, 'x-local-token') === 'tok-1', 'en-tête X-Local-Token posé sur /api/*');
  ok(headerOf(lastCall().options, 'content-type') === 'application/json', 'les en-têtes existants sont conservés');
  ok(lastCall().options.credentials === 'same-origin', 'credentials same-origin sur une route protégée');

  // Routes exemptées : aucune session, aucun jeton.
  reset();
  await L.fetch('/api/health');
  ok(calls.length === 1 && lastCall().url === '/api/health' && headerOf(lastCall().options, 'x-local-token') === null,
    '/api/health exempté de jeton');
  reset();
  await L.fetch('/api/ready');
  ok(headerOf(lastCall().options, 'x-local-token') === null, '/api/ready exempté de jeton');

  // Hors périmètre : autre origine, chemin non-API.
  reset();
  await L.fetch('http://autreserveur/api/queue');
  ok(headerOf(lastCall().options, 'x-local-token') === null, 'origine différente → pas de jeton');
  reset();
  await L.fetch('/css/styles.css');
  ok(headerOf(lastCall().options, 'x-local-token') === null, 'chemin hors /api/ → pas de jeton');
  reset();
  await L.fetch('/api/');
  ok(headerOf(lastCall().options, 'x-local-token') === 'tok-1', '/api/ sans nom de route protégée reste signé');

  // ===== 403 : renouvellement et rejeu =====
  let apiCalls = 0;
  handler = async (url) => {
    if (url === '/api/session') {
      sessionBody = { token: 'tok-' + (calls.filter((c) => c.url === '/api/session').length + 1) };
      return reply(200, sessionBody);
    }
    apiCalls += 1;
    return apiCalls === 1 ? reply(403, { error: 'local-auth-required' }) : reply(200, { ok: true });
  };
  reset();
  apiCalls = 0;
  const retried = await L.fetch('/api/queue');
  const apiHits = calls.filter((c) => c.url === '/api/queue');
  ok(retried.ok === true && apiHits.length === 2, '403 → nouvelle session puis rejeu');
  // Le module réutilise le même objet Headers pour le rejeu : le jeton relu
  // est donc celui de la seconde session.
  ok(headerOf(apiHits[1].options, 'x-local-token') === 'tok-2', 'le rejeu utilise le jeton rafraîchi');
  ok(calls.some((c) => c.url === '/api/session'), 'le rafraîchissement a bien appelé /api/session');

  // Erreurs de session.
  sessionStatus = 500;
  handler = async (url) => (url === '/api/session' ? reply(sessionStatus, {}) : reply(200, {}));
  await rejectsWith(L.getToken(true), /Session locale HTTP 500/, 'session HTTP 500 → erreur explicite');
  sessionStatus = 200;
  sessionBody = {};
  await rejectsWith(L.getToken(true), /Jeton local absent/, 'jeton absent → erreur explicite');
  sessionBody = { token: 42 };
  handler = async () => reply(200, { token: 42 });
  ok((await L.getToken(true)) === '42', 'un jeton non textuel est converti en chaîne');

  // Réseau en échec, puis rétablissement (le cache doit être vidé).
  let networkDown = true;
  handler = async (url) => {
    if (networkDown) throw new Error('réseau coupé');
    return url === '/api/session' ? reply(200, { token: 'tok-net' }) : reply(200, { ok: true });
  };
  await rejectsWith(L.getToken(true), /réseau coupé/, 'erreur réseau remontée telle quelle');
  networkDown = false;
  ok((await L.getToken()) === 'tok-net', 'après un échec, getToken retente une session');

  // ===== getHealth =====
  let healthHits = 0;
  handler = async (url) => {
    if (url !== '/api/health') return reply(200, {});
    healthHits += 1;
    return reply(200, { ok: true, ready: true, capabilities: { metadata: true, audio: true } });
  };
  const h1 = await L.getHealth();
  ok(h1.ready === true && h1.capabilities.audio === true, 'getHealth lit la réponse');
  await L.getHealth();
  ok(healthHits === 1, 'getHealth mémorise la réponse');
  await L.getHealth(true);
  ok(healthHits === 2, 'getHealth(true) force la relecture');

  handler = async () => reply(500, { error: 'boom' });
  const hErr = await L.getHealth(true);
  ok(hErr.ok === false && hErr.ready === false, 'getHealth HTTP 500 → repli');
  handler = async () => { throw new Error('réseau'); };
  const hDown = await L.getHealth(true);
  ok(hDown.ok === false && hDown.capabilities.metadata === false, 'getHealth réseau en échec → repli');

  console.log('\nLocal API : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
