// English summary: Verify the local API request envelope (timeout, retry, typed result).
// tests/test_queue_api.js — `LocalAPI.request` (js/local-api.js).
//
// Le contrat : un timeout dur, UN seul retry sur un échec rejouable (réseau,
// timeout, 5xx, 429), aucun retry sur une erreur de client, et un résultat
// typé qui ne lève jamais. C'est ce qui permet à la playlist de dire « serveur
// injoignable, réessayer » au lieu d'un console.warn.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'js', 'local-api.js'), 'utf8');

let failures = 0;
function ok(condition, label) {
  if (condition) process.stdout.write('OK   : ' + label + '\n');
  else { failures += 1; process.stdout.write('FAIL : ' + label + '\n'); }
}

// Un `<audio>` et un DOM minimal suffisent : la seule dépendance est `window`.
function makeWindow(handler) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://127.0.0.1:5400/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  const calls = [];
  win.fetch = function (url, options) {
    calls.push({ url: String(url), options: options || {} });
    if (String(url) === '/api/session') {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ token: 'jeton-test' }) });
    }
    return handler(String(url), options || {}, calls.length);
  };
  win.eval(SOURCE);
  return { win, calls };
}

function reply(status, body) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

(async function () {
  // --- Succès : un seul appel, corps décodé, rien à rejouer --------------
  {
    const { win, calls } = makeWindow(() => reply(200, { ok: true, count: 1 }));
    const result = await win.LocalAPI.request('/api/queue', { cache: 'no-store' });
    ok(result.ok === true && result.status === 200, 'succès : ok/status corrects');
    ok(result.data && result.data.count === 1, 'succès : corps JSON décodé');
    ok(result.retryable === false && result.code === '', 'succès : rien à rejouer');
    ok(calls.filter((call) => call.url === '/api/queue').length === 1, 'succès : un seul appel');
    const sent = calls.filter((call) => call.url === '/api/queue')[0];
    ok(sent.options.headers && sent.options.headers.get('X-Local-Token') === 'jeton-test',
      'succès : le jeton local est posé par authorizedFetch');
  }

  // --- 503 : rejoué une fois, puis rendu tel quel ------------------------
  {
    let hits = 0;
    const { win } = makeWindow(() => { hits += 1; return reply(503, { error: 'surchargé' }); });
    const result = await win.LocalAPI.request('/api/queue/0', { method: 'PATCH' });
    ok(hits === 2, '503 : une seconde tentative (' + hits + ' appels)');
    ok(result.ok === false && result.status === 503, '503 : échec rendu, pas levé');
    ok(result.retryable === true, '503 : marqué rejouable');
  }

  // --- 400 : jamais rejoué (ce n'est pas la faute du réseau) -------------
  {
    let hits = 0;
    const { win } = makeWindow(() => { hits += 1; return reply(400, { error: 'Index invalide.' }); });
    const result = await win.LocalAPI.request('/api/queue/0', { method: 'PATCH' });
    ok(hits === 1, '400 : aucun retry (' + hits + ' appel)');
    ok(result.retryable === false && result.code === 'http', '400 : non rejouable');
    ok(result.data && /Index invalide/.test(result.data.error), '400 : le corps reste lisible');
  }

  // --- 429 : rejoué (le serveur demande d'attendre) ----------------------
  {
    let hits = 0;
    const { win } = makeWindow(() => { hits += 1; return reply(429, { error: 'trop vite' }); });
    await win.LocalAPI.request('/api/queue', {});
    ok(hits === 2, '429 : rejoué une fois (' + hits + ' appels)');
  }

  // --- Timeout : abandon, et une seule reprise ---------------------------
  {
    let hits = 0;
    const { win } = makeWindow((url, options) => {
      hits += 1;
      return new Promise((resolve, reject) => {
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }
      });
    });
    const started = Date.now();
    const result = await win.LocalAPI.request('/api/queue', { timeoutMs: 40 });
    const elapsed = Date.now() - started;
    ok(result.ok === false && result.code === 'timeout', 'timeout : cause typée (' + result.code + ')');
    ok(hits === 2, 'timeout : rejoué une fois (' + hits + ' appels)');
    ok(elapsed < 2000, 'timeout : rendu en ' + elapsed + ' ms, sans bloquer la page');
  }

  // --- Réseau coupé : rejoué puis rendu ----------------------------------
  {
    let hits = 0;
    const { win } = makeWindow(() => { hits += 1; return Promise.reject(new TypeError('Failed to fetch')); });
    const result = await win.LocalAPI.request('/api/queue', { method: 'DELETE' });
    ok(hits === 2 && result.code === 'network', 'réseau : deux tentatives puis cause « network »');
    ok(result.status === 0 && result.data === null, 'réseau : aucune fausse réponse');
  }

  // --- retries: 0 : une seule tentative, pour une mutation sensible ------
  {
    let hits = 0;
    const { win } = makeWindow(() => { hits += 1; return reply(500, { error: 'boum' }); });
    await win.LocalAPI.request('/api/queue/0/chapters/resolve', { method: 'POST', retries: 0 });
    ok(hits === 1, 'retries: 0 respecté (' + hits + ' appel)');
  }

  // --- Corps non JSON : rendu en texte, pas en exception -----------------
  {
    const { win } = makeWindow(() => reply(200, 'ligne brute'));
    const result = await win.LocalAPI.request('/api/queue', {});
    ok(result.ok === true && result.data === 'ligne brute', 'corps non JSON : texte conservé');
  }

  // --- 403 : pas de retry au niveau de l\'enveloppe (authorizedFetch gère) -
  {
    let hits = 0;
    const { win } = makeWindow(() => { hits += 1; return reply(403, { code: 'local-auth-required' }); });
    const result = await win.LocalAPI.request('/api/queue', {});
    ok(result.ok === false && result.status === 403, '403 : rendu sans être levé');
    ok(hits >= 1 && hits <= 2, '403 : au plus une reprise de jeton (' + hits + ' appels)');
  }

  console.log(failures ? '\n' + failures + ' échec(s).' : '\nAPI locale : enveloppe conforme.');
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error('FAIL : ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
