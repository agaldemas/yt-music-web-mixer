/* English summary: Serve the real audio fixtures from tests/samples over the library route. */
'use strict';
// tests/test_library_samples.js — lecture réelle servie par le backend.
//
// Utilise les fixtures audio du dépôt (`tests/samples/`) au lieu du volume
// USB : aucun fichier externe n'est requis. Vérifie la moitié serveur de la
// « lecture réelle » — celle que consomme la voie DJ (`loadLocalUrl` →
// `GET /api/library/file`) :
//
//   1. GET /api/library annonce la racine configurée ;
//   2. GET /api/library/file sert l'octet près, sans réécriture ;
//   3. Range: bytes=… répond 206 (indispensable au seek d'un `<audio>`) ;
//   4. le jeton reste obligatoire (403 sans `?t=`) ;
//   5. une traversée `..` ou un chemin absolu est refusé.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SAMPLES = path.join(ROOT, 'tests', 'samples');
const TRACK = 'awilo-longomba-coupe-bibamba.mp3';

// La racine musique doit être connue AVANT le chargement de server/config.js.
process.env.MUSIC_ROOT = SAMPLES;

const { createApp } = require('../server/server');
const { LOCAL_TOKEN } = require('../server/config');

const trackPath = path.join(SAMPLES, TRACK);
if (!fs.existsSync(trackPath)) {
  console.log('SKIP: fixture absente (' + TRACK + ')');
  process.exit(0);
}
const trackBytes = fs.readFileSync(trackPath);

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}

// Requête brute : `Range` et le corps partiel sont plus simples à lire ainsi.
function get(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers: headers || {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
    req.on('error', reject);
    req.end();
  });
}

(async function main() {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const token = encodeURIComponent(LOCAL_TOKEN);
  const fileUrl = (p, extra) => '/api/library/file?path=' + encodeURIComponent(p) + (extra || '') + '&t=' + token;

  try {
    // 1. La racine annoncée est bien le dossier de fixtures.
    // /api/library n'est pas dans la liste exemptée : il exige l'en-tête de session.
    const meta = await get(port, '/api/library', { 'X-Local-Token': LOCAL_TOKEN });
    const info = JSON.parse(meta.body.toString());
    ok(meta.status === 200 && info.configured === true, 'GET /api/library annonce une racine configurée');
    ok(info.name === path.basename(SAMPLES), 'la racine servie est tests/samples (' + info.name + ')');
    ok(info.audio === true, 'la racine est annoncée audio-capable');

    // 2. Le fichier est servi à l'octet près.
    const full = await get(port, fileUrl(TRACK));
    ok(full.status === 200, 'GET du MP3 de fixture → 200');
    ok(/^audio\/(mpeg|mp3)$/.test(String(full.headers['content-type'])), 'Content-Type audio (' + full.headers['content-type'] + ')');
    ok(full.body.length === trackBytes.length, 'octets servis = octets du fichier (' + full.body.length + ')');
    ok(full.body.equals(trackBytes), 'contenu identique au fichier de fixture');
    ok(full.body.slice(0, 3).toString('latin1') === 'ID3', 'l’en-tête ID3 est intact (lecture des tags possible)');

    // 3. Le seek dépend du support Range.
    const part = await get(port, fileUrl(TRACK), { Range: 'bytes=0-1023' });
    ok(part.status === 206, 'Range → 206 Partial Content');
    ok(part.body.length === 1024, 'le corps partiel fait 1024 octets (' + part.body.length + ')');
    ok(part.body.equals(trackBytes.slice(0, 1024)), 'le segment partiel vient du bon offset');
    ok(/^bytes 0-1023\//.test(String(part.headers['content-range'])), 'Content-Range cohérent (' + part.headers['content-range'] + ')');

    const tail = await get(port, fileUrl(TRACK), { Range: 'bytes=' + (trackBytes.length - 100) + '-' });
    ok(tail.status === 206 && tail.body.length === 100, 'Range en fin de fichier → 100 derniers octets');
    ok(tail.body.equals(trackBytes.slice(-100)), 'la fin du fichier est exacte');

    // 4. Le jeton reste obligatoire.
    const noToken = await get(port, '/api/library/file?path=' + encodeURIComponent(TRACK));
    ok(noToken.status === 403, 'sans jeton → 403');
    ok(JSON.parse(noToken.body.toString()).code === 'local-auth-required', 'le refus porte le code local-auth-required');

    // 5. Confinement de la racine : rien en dehors du dossier.
    const escape = await get(port, fileUrl('../package.json'));
    ok(escape.status === 404, 'traversée « ../ » refusée (404)');
    const absolute = await get(port, fileUrl('/etc/passwd'));
    ok(absolute.status === 404, 'chemin absolu refusé (404)');
    const missing = await get(port, fileUrl('inexistant.mp3'));
    ok(missing.status === 404 && JSON.parse(missing.body.toString()).code === 'library-no-file',
      'fichier absent → code library-no-file');

    // 6. Fichier AppleDouble : extension audio, contenu macOS. Jamais servi.
    //    Écrit puis retiré : le dossier de fixtures reste propre dans git.
    const appleDoubleName = '._awilo-longomba-coupe-bibamba.mp3';
    const appleDoubleAbs = path.join(SAMPLES, appleDoubleName);
    fs.writeFileSync(appleDoubleAbs, Buffer.alloc(4096, 0));
    try {
      const appleDouble = await get(port, fileUrl(appleDoubleName));
      ok(appleDouble.status === 404, 'fichier AppleDouble (._nom.mp3) refusé (404)');
      ok(JSON.parse(appleDouble.body.toString()).code === 'library-no-file',
        'le refus AppleDouble ne diffuse aucun octet du resource fork');
    } finally {
      fs.unlinkSync(appleDoubleAbs);
    }

    // 7. Plusieurs formats de fixture cohabitent dans la racine.
    for (const name of ['papi.wav', '08-piste-8.mp3']) {
      if (!fs.existsSync(path.join(SAMPLES, name))) continue;
      const r = await get(port, fileUrl(name));
      ok(r.status === 200 && r.body.length === fs.statSync(path.join(SAMPLES, name)).size,
        'fixture servie intégralement : ' + name);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }

  console.log('\nFixtures audio servies par le backend : ' + pass + ' vérifications passées, ' + fail + ' échec(s).\n');
  assert.strictEqual(fail, 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
