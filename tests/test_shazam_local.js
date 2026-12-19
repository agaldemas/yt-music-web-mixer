/* English summary: Verify the in-page Shazam signature wrapper and its payload mapping. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost:18734/',
  runScripts: 'outside-only',
});
const win = dom.window;
const requests = [];
let nextReply = null;
win.fetch = async () => { throw new Error('fetch direct interdit'); };
win.LocalAPI = {
  fetch: async (url, options) => {
    requests.push({ url, options: options || {} });
    return nextReply;
  },
};
win.eval(fs.readFileSync(path.join(ROOT, 'js/shazam-local.js'), 'utf8'));

// Les objets rendus naissent dans le realm jsdom : on repasse par JSON pour les
// comparer avec les littéraux de ce fichier (prototypes différents).
const plain = (value) => JSON.parse(JSON.stringify(value));

(async function main() {
  assert(win.ShazamLocal && typeof win.ShazamLocal.recognize === 'function',
    'le module expose la chaîne signature → recherche → fiche');
  assert.strictEqual(win.ShazamLocal.available(), true, 'WebAssembly et fetch sont disponibles dans un WebView');

  // --- Recherche : un seul POST, la signature seule ----------------------
  nextReply = { ok: true, json: async () => ({ matches: [{ id: '1' }], track: { key: 'k' } }) };
  const payload = await win.ShazamLocal.lookup('data:audio/vnd.shazam.sig;base64,AAAA', 11997);
  assert.strictEqual(requests.length, 1, 'une seule requête pour une recherche');
  assert.strictEqual(requests[0].url, '/api/shazam-lookup',
    'le relais local porte la recherche (Shazam ne renvoie pas d’en-têtes CORS)');
  assert.strictEqual(requests[0].options.method, 'POST');
  assert.deepStrictEqual(JSON.parse(requests[0].options.body),
    { signature: { uri: 'data:audio/vnd.shazam.sig;base64,AAAA', samplems: 11997 } },
    'seule la signature part : aucun octet audio ne quitte le téléphone');
  assert.strictEqual(payload.track.key, 'k', 'la réponse du fournisseur est rendue telle quelle');

  // Une erreur du relais garde son code, pour que le popup la traduise.
  const failures = [
    [429, { error: 'shazam_rate_limited', code: 'shazam-rate-limited' }, 'shazam-rate-limited'],
    [502, { error: 'shazam_http_503', code: 'shazam-http' }, 'shazam-http'],
    [504, { error: 'shazam_timeout', code: 'recognition-timeout' }, 'recognition-timeout'],
  ];
  for (const [status, body, code] of failures) {
    nextReply = { ok: false, status, json: async () => body };
    await assert.rejects(win.ShazamLocal.lookup('data:x', 1), (error) => error.code === code,
      'le code ' + code + ' remonte au popup');
  }
  // Réponse d’erreur non JSON : le code de repli reste exploitable.
  nextReply = { ok: false, status: 502, json: async () => { throw new Error('not json'); } };
  await assert.rejects(win.ShazamLocal.lookup('data:x', 1), (error) => error.code === 'shazam-http');

  // --- Fiche : même mapping que `normalizeTrack` côté serveur ------------
  const payloadReal = {
    matches: [{ id: '295999030', offset: -0.221163146 }],
    track: {
      key: '295999030',
      title: 'Pourquoi n’essaies-tu pas ? (Remasterisé en 2015)',
      subtitle: 'Téléphone',
      genres: { primary: 'Rock' },
      images: { coverart: 'https://is1-ssl.mzstatic.com/a.jpg', coverarthq: 'https://is1-ssl.mzstatic.com/b.jpg' },
      sections: [{
        type: 'SONG',
        metadata: [
          { title: 'Album', text: 'Au cœur de la nuit (Remasterisé en 2015)' },
          { title: 'Released', text: '1980' },
          { title: 'Track', text: '3' },
        ],
      }],
    },
  };
  assert.deepStrictEqual(plain(win.ShazamLocal.normalize(payloadReal)), [{
    recordingId: 'shazam-295999030',
    title: 'Pourquoi n’essaies-tu pas ? (Remasterisé en 2015)',
    artist: 'Téléphone',
    album: 'Au cœur de la nuit (Remasterisé en 2015)',
    date: '1980',
    genre: 'Rock',
    track: '3',
    artworkUrl: 'https://is1-ssl.mzstatic.com/b.jpg',
    provider: 'Shazam',
  }], 'la fiche reprend exactement les champs remplis par le serveur desktop');

  // Zéro correspondance ou réponse incomplète : aucune fiche inventée.
  assert.deepStrictEqual(plain(win.ShazamLocal.normalize({ matches: [], track: {} })), []);
  assert.deepStrictEqual(plain(win.ShazamLocal.normalize({ matches: [{ id: '1' }] })), []);
  assert.deepStrictEqual(plain(win.ShazamLocal.normalize({ matches: [{ id: '1' }], track: { key: 'bad key!', title: 't', subtitle: 'a' } })), [],
    'une clé hors format est refusée');
  assert.deepStrictEqual(plain(win.ShazamLocal.normalize({ matches: [{ id: '1' }], track: { key: 'k', title: 't' } })), [],
    'sans artiste, rien n’est proposé');

  // Aucun octet : refus immédiat, sans charger le wasm.
  await assert.rejects(win.ShazamLocal.signature(new Uint8Array(0)), (error) => error.code === 'shazam-signature');

  console.log('Shazam local : signature relayée, fiche normalisée, zéro audio transmis.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => win.close());