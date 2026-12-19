/* English summary: Verify full-track MP3 export and cue-bounded loop export. */
'use strict';
// Vérifie la variante IN/OUT de GET /api/download/:id sur un vrai MP3.
// Le fixture est un MP3 de 30 s : 0-10 s à 440 Hz, 10-20 s à 880 Hz, 20-30 s à 220 Hz.
// La découpe 10→20 doit donc contenir le 880 Hz et rien d'autre.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createApp } = require('../server/server');
const { hasCached, extracting } = require('../server/extract');
const { parseId3v2, readId3Comments } = require('../server/media');

const ROOT = path.join(__dirname, '..');
const ID = 'LOOPTEST01';
const SRC = path.join(ROOT, 'cache', 'audio', ID + '.mp3');
const TMP = path.join(ROOT, 'cache', 'audio', '.loop-test-out.mp3');

function duration(file) {
  return parseFloat(execFileSync('ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
    { encoding: 'utf8' }).trim());
}

// Fréquence dominante du fichier via ffmpeg astats (RMS par bande grossière).
function dominantFreq(file) {
  // Décode 1 s au milieu du fichier, mesure la fréquence par comptage de zéros.
  const raw = execFileSync('ffmpeg',
    ['-v', 'error', '-ss', '0', '-i', file, '-t', '1', '-f', 's16le', '-ac', '1', '-ar', '8000', '-'],
    { encoding: 'buffer', maxBuffer: 1 << 24 });
  const samples = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2));
  let crossings = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if ((samples[i - 1] < 0 && samples[i] >= 0)) crossings += 1;
  }
  return Math.round(crossings / 1); // 1 s à 8000 Hz -> Hz directs
}

function hasYtwmStamp(file) {
  const buf = fs.readFileSync(file);
  const idx = buf.indexOf(Buffer.from('YTWM:', 'latin1'));
  if (idx < 0) return null;
  // Le JSON suit le préfixe.
  const tail = buf.slice(idx + 5, idx + 5 + 512).toString('utf8');
  const end = tail.lastIndexOf('}');
  return end < 0 ? null : tail.slice(0, end + 1);
}

// Génère le fixture sur place : 30 s de MP3 sans réseau ni dépôt.
function makeFixture() {
  if (fs.existsSync(SRC)) return;
  fs.mkdirSync(path.dirname(SRC), { recursive: true });
  const args = ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=10',
    '-f', 'lavfi', '-i', 'sine=frequency=220:duration=10',
    '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1',
    '-c:a', 'libmp3lame', '-b:a', '128k', SRC];
  execFileSync('ffmpeg', args);
}

// Meta cache : titre Unicode très long + uploader long, BPM absent.
function makeMeta() {
  const metaPath = path.join(ROOT, 'cache', 'meta', ID + '.json');
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.writeFileSync(metaPath, JSON.stringify({
    id: ID,
    title: 'Ün titre très long ' + 'é'.repeat(600),
    uploader: 'Artiste ' + 'ü'.repeat(200),
    duration: 30, uploadDate: '20260101', fetchedAt: Date.now(),
  }));
  return metaPath;
}

(async function () {
  makeFixture();
  const META_PATH = makeMeta();
  assert.ok(fs.existsSync(SRC), 'fixture manquant : ' + SRC);
  const originalBytes = fs.readFileSync(SRC);
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const { token } = await (await fetch(base + '/api/session')).json();
  const H = { 'X-Local-Token': token };
  assert.ok(hasCached(ID), 'fixture accessible au cache partagé du serveur');
  assert.ok(!extracting.has(ID), 'fixture non verrouillé par une extraction concurrente');

  try {
    // --- 1. Copie intégrale : tag enrichi, audio inchangé ---
    const full = await fetch(base + '/api/download/' + ID, { headers: H });
    assert.equal(full.status, 200, 'copie intégrale doit répondre 200');
    const fullBuf = Buffer.from(await full.arrayBuffer());
    const fullTag = parseId3v2(fullBuf);
    assert.ok(fullTag, 'la copie téléchargée porte un tag ID3 avec les métadonnées YouTube');
    const fullMeta = readId3Comments(fullBuf).find((row) => row.ytwm && row.ytwm.version === 2);
    assert.ok(fullMeta, 'le stamp YTWM versionné est présent dans le fichier sauvé');
    assert.equal(fullMeta.ytwm.id, ID);
    assert.equal(fullMeta.ytwm.views, 0, 'le champ vues est explicite quand YouTube ne le fournit pas');
    const originalTag = parseId3v2(originalBytes);
    assert.ok(fullBuf.subarray(fullTag.tagEnd).equals(originalBytes.subarray(originalTag ? originalTag.tagEnd : 0)),
      'l’audio après tous les tags ID3 reste strictement inchangé');

    // --- 2. Découpe 10→20 : seul le passage central ---
    const cut = await fetch(base + '/api/download/' + ID + '?in=10&out=20', { headers: H });
    assert.equal(cut.status, 200, 'découpe doit répondre 200');
    await fsp.writeFile(TMP, Buffer.from(await cut.arrayBuffer()));
    const d = duration(TMP);
    assert.ok(Math.abs(d - 10) < 1.0, 'durée attendue ~10 s, obtenu ' + d);
    const f = dominantFreq(TMP);
    assert.ok(f > 700 && f < 1100, 'fréquence attendue ~880 Hz, obtenu ' + f);

    // --- 3. Stamp YTWM présent, valide, borné ---
    const stamp = hasYtwmStamp(TMP);
    assert.ok(stamp, 'commentaire YTWM: absent de l\'extrait');
    assert.ok(stamp.length <= 512, 'commentaire trop long : ' + stamp.length);
    const json = JSON.parse(stamp);
    assert.equal(json.id, ID);
    assert.equal(json.in, 10);
    assert.equal(json.out, 20);
    assert.equal(json.duration, 10);
    assert.ok('bpm' in json, 'champ bpm manquant');

    // --- 3 bis. BPM transmis par le client, titre Unicode long : limite tenue ---
    const cut2 = await fetch(base + '/api/download/' + ID + '?in=0&out=2&bpm=128', { headers: H });
    assert.equal(cut2.status, 200);
    await fsp.writeFile(TMP, Buffer.from(await cut2.arrayBuffer()));
    const stamp2 = hasYtwmStamp(TMP);
    assert.ok(stamp2, 'stamp absent avec BPM');
    assert.ok(Buffer.byteLength('YTWM:' + stamp2, 'utf8') <= 512, 'limite 512 dépassée');
    const json2 = JSON.parse(stamp2);
    assert.equal(json2.bpm, 128, 'bpm client non repris');
    assert.equal(json2.duration, 2);

    // --- 3 ter. BPM absent -> null, jamais inventé ---
    const cut3 = await fetch(base + '/api/download/' + ID + '?in=0&out=2', { headers: H });
    await fsp.writeFile(TMP, Buffer.from(await cut3.arrayBuffer()));
    const json3 = JSON.parse(hasYtwmStamp(TMP));
    assert.equal(json3.bpm, null, 'bpm doit être null quand inconnu');

    // --- 4. Cache intact après la découpe ---
    assert.ok(fs.readFileSync(SRC).equals(originalBytes), 'l’export complet enrichit le fichier téléchargé sans modifier le cache');

    // --- 5. Bornes invalides ---
    for (const q of ['?in=20&out=10', '?in=-1&out=5', '?in=abc&out=5', '?in=5']) {
      const r = await fetch(base + '/api/download/' + ID + q, { headers: H });
      assert.equal(r.status, 400, 'bornes ' + q + ' doivent donner 400, obtenu ' + r.status);
    }

    // --- 6. Cache absent ---
    const missing = await fetch(base + '/api/download/NOPE123?in=1&out=2', { headers: H });
    assert.equal(missing.status, 404, 'cache absent doit donner 404');

    console.log('Save loop : copie intégrale intacte, découpe 10→20 s à 880 Hz, stamp YTWM valide (512 max, bpm null si inconnu), bornes rejetées.');
  } finally {
    try { await fsp.unlink(TMP); } catch (_) {}
    try { await fsp.unlink(SRC); } catch (_) {}
    try { await fsp.unlink(META_PATH); } catch (_) {}
    server.close();
  }
})().catch((err) => { console.error('ÉCHEC :', err.message); process.exitCode = 1; });
