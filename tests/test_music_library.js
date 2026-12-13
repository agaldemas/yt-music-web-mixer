/* English summary: Verify the server-backed music library state and authorized stream URLs. */
'use strict';
// tests/test_music_library.js — js/music-library.js avec un LocalAPI factice.
// Aucun réseau : la route /api/library et le jeton sont simulés.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}

let backendUp = true;
let libraryResponse = { ok: true, json: async () => ({ configured: true, name: 'MUSIC_DIV2' }) };
let tokenValue = 'tok/1';
let tokenRejects = false;
const fetched = [];

global.window = {
  LocalAPI: {
    available: () => backendUp,
    fetch: async (url, options) => {
      fetched.push({ url: url, options: options || {} });
      return libraryResponse;
    },
    getToken: async () => {
      if (tokenRejects) throw new Error('pas de session');
      return tokenValue;
    },
  },
};
require(path.join(ROOT, 'js/music-library.js'));
const L = global.window.MusicLibrary;

(async function main() {
  // ===== Sans backend =====
  backendUp = false;
  const offResult = await L.refresh();
  ok(offResult === false, 'sans backend, refresh renvoie false');
  ok(L.state.loaded === true && L.available() === false, 'sans backend, l’état est chargé mais non configuré');
  ok(fetched.length === 0, 'sans backend, aucune requête /api/library');

  // ===== Backend configuré =====
  backendUp = true;
  const onResult = await L.refresh();
  ok(onResult === true, 'backend configuré, refresh renvoie true');
  ok(L.available() === true && L.folderName() === 'MUSIC_DIV2', 'available()/folderName() reflètent GET /api/library');
  ok(fetched.length === 1 && fetched[0].url === '/api/library', 'refresh interroge /api/library');

  // Réponse non-OK → non configuré.
  libraryResponse = { ok: false, status: 503, json: async () => ({}) };
  ok((await L.refresh()) === false, 'réponse non-OK → non configuré');
  ok(L.available() === false && L.folderName() === '', 'un refus remet name à vide');

  // Réponse sans corps JSON.
  libraryResponse = { ok: true, json: async () => null };
  ok((await L.refresh()) === false, 'corps JSON nul → non configuré');

  // Erreur réseau.
  libraryResponse = { ok: true, json: async () => { throw new Error('JSON invalide'); } };
  ok((await L.refresh()) === false, 'JSON invalide → non configuré');
  libraryResponse = { ok: true, json: async () => ({ configured: true, name: 'MUSIC' }) };
  await L.refresh();

  // ===== Construction d'URL =====
  ok(L.url('a b/c#d.mp3') === '/api/library/file?path=a%20b%2Fc%23d.mp3', 'url() encode le chemin relatif');
  ok(L.url('x.mp3', 't k') === '/api/library/file?path=x.mp3&t=t%20k', 'url() ajoute le jeton encodé');
  ok(L.url() === '/api/library/file?path=', 'url() sans chemin ne lève rien');
  ok(L.url('', 'tk') === '/api/library/file?path=&t=tk', 'url() avec jeton seul');

  const playable = await L.playableUrl('Album/01 titre.mp3');
  ok(playable === '/api/library/file?path=Album%2F01%20titre.mp3&t=tok%2F1',
    'playableUrl pose le jeton en query (' + playable + ')');

  tokenValue = 'autre';
  ok((await L.playableUrl('p.mp3')).indexOf('&t=autre') !== -1, 'playableUrl relit le jeton courant');

  tokenRejects = true;
  let rejected = false;
  try { await L.playableUrl('p.mp3'); } catch (err) { rejected = /pas de session/.test(err.message); }
  ok(rejected, 'playableUrl propage l’échec de session');

  console.log('\nMusic library : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
