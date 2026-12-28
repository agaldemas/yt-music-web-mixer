/* English summary: Verify the /api/scratch slice contract against a deterministic MP3 fixture. */
/* test_scratch_slice.js — Contrat HTTP de GET /api/scratch/:id
 *
 * La suite ne dépend plus d'un fichier arbitraire du cache (l'ancienne version
 * découpait le premier MP3 de `cache/audio` et comparait sa taille à un plafond
 * fixe de 5 Mo : faux dès qu'un morceau long ou un encodage plus riche passait
 * en tête de liste). Elle fabrique une fixture déterministe de 300 s (bruit
 * rose à graine fixe, CBR 128 kbps, tag YTWM v2 pour qu'aucune métadonnée ne
 * parte sur le réseau), l'écrit dans `cache/audio` sous un identifiant réservé,
 * puis vérifie ce que la route promet réellement :
 *
 *   - en-têtes X-Scratch-Start / X-Scratch-Duration (30 s avant le cue, 180 s) ;
 *   - la tranche commence sur une frontière de frame MPEG et dure ~180 s ;
 *   - sa taille est proportionnelle à la fenêtre et au bitrate de la source ;
 *   - ses octets viennent bien de la position demandée (recherche du contenu
 *     de la tranche dans la fixture → décalage temporel ≈ t − 30 s) ;
 *   - un cue au-delà de la fin ne renvoie pas le début du fichier ;
 *   - identifiant invalide → 400, jeton absent → 403.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { createApp } = require('../server/server.js');
const { CACHE_DIR } = require('../server/config.js');
const { setCommentJson } = require('../server/media.js');

const FIXTURE_ID = 'TESTSLICE01'; // 11 caractères, accepté par RE_VIDEOID, ne collisionne pas
const FIXTURE_SEC = 300;
const WINDOW_SEC = 180; // contrat de la route : 3 minutes
const LEAD_SEC = 30; // contrat de la route : 30 s avant la position

const fixturePath = path.join(CACHE_DIR, FIXTURE_ID + '.mp3');

function assert(desc, condition) {
  if (condition) {
    console.log('  ✓ ' + desc);
  } else {
    console.error('  ✗ ' + desc);
    process.exitCode = 1;
  }
}

// --- Lecture MP3 : taille du tag ID3v2, puis parcours des frames Layer III ---
const L3_BITRATES_MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const L3_BITRATES_MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function id3v2End(buf) {
  if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  return 10 + size + ((buf[5] & 0x10) ? 10 : 0); // 0x10 = drapeau footer (ID3v2.4)
}

function parseMp3(buf) {
  const audioStart = id3v2End(buf);
  let i = audioStart;
  let frames = 0;
  let durationSec = 0;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) break;
    const versionBits = (buf[i + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layerBits = (buf[i + 1] >> 1) & 3; // 1 = Layer III
    const bitrateIdx = (buf[i + 2] >> 4) & 0x0f;
    const sampleRateIdx = (buf[i + 2] >> 2) & 3;
    const padding = (buf[i + 2] >> 1) & 1;
    if (layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) break;
    const mpeg1 = versionBits === 3;
    const bitrate = (mpeg1 ? L3_BITRATES_MPEG1 : L3_BITRATES_MPEG2)[bitrateIdx];
    const sampleRate = SAMPLE_RATES[versionBits][sampleRateIdx];
    const samplesPerFrame = mpeg1 ? 1152 : 576;
    const frameLen = Math.floor((mpeg1 ? 144 : 72) * bitrate * 1000 / sampleRate) + padding;
    if (frameLen < 24 || i + frameLen > buf.length) break; // frame tronquée en fin de flux
    frames += 1;
    durationSec += samplesPerFrame / sampleRate;
    i += frameLen;
  }
  return { audioStart, frames, durationSec, audioBytes: i - audioStart };
}

function bytesPerSecond(parsed) {
  return parsed.audioBytes / parsed.durationSec;
}

async function buildFixture() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  // Bruit rose à graine fixe : chaque tranche d'octets est unique, ce qui rend
  // la recherche de provenance fiable (un sinus répéterait les mêmes frames).
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'anoisesrc=d=' + FIXTURE_SEC + ':c=pink:r=44100:s=42',
    '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k',
    fixturePath,
  ]);
  // Tag YTWM v2 : sans lui, extractAudio déclencherait une récupération de
  // métadonnées (réseau) pour ce fichier de cache.
  await setCommentJson(fixturePath, 'YTWM:' + JSON.stringify({
    version: 2, id: FIXTURE_ID, title: 'fixture scratch', uploader: 'test',
    duration: FIXTURE_SEC, uploadDate: '', views: 0,
  }));
}

function cleanup() {
  for (const name of fs.readdirSync(CACHE_DIR)) {
    if (name === FIXTURE_ID + '.mp3' || name.startsWith(FIXTURE_ID + '.') || name.startsWith(FIXTURE_ID + '-')) {
      try { fs.unlinkSync(path.join(CACHE_DIR, name)); } catch (_) { /* déjà supprimé */ }
    }
  }
}

async function run() {
  console.log('=== test_scratch_slice.js ===');
  await buildFixture();
  const fixture = fs.readFileSync(fixturePath);
  const fixtureMp3 = parseMp3(fixture);

  console.log('Fixture');
  assert('fixture : ' + FIXTURE_SEC + ' s de MP3 parsable (' + fixtureMp3.frames + ' frames)',
    fixtureMp3.frames > 0 && Math.abs(fixtureMp3.durationSec - FIXTURE_SEC) < 1);
  assert('fixture : tag YTWM v2 embarqué (aucun appel réseau attendu)',
    fixture.includes(Buffer.from('YTWM:')));

  const app = createApp({ quiet: true });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const token = (await (await fetch(baseUrl + '/api/session')).json()).token;

  const scratch = async (id, t, withToken = true) => {
    const headers = withToken ? { 'X-Local-Token': token } : {};
    const res = await fetch(baseUrl + '/api/scratch/' + id + '?t=' + t, { headers });
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  };

  // --- Cas nominal : cue à 120 s → fenêtre [90 s, 270 s] ---
  const cue = 120;
  const nominal = await scratch(FIXTURE_ID, cue);
  const nominalMp3 = parseMp3(nominal.body);
  const expectedStart = cue - LEAD_SEC;
  const expectedBytes = bytesPerSecond(fixtureMp3) * WINDOW_SEC;

  console.log('GET /api/scratch/:id?t=' + cue);
  assert('HTTP 200', nominal.res.status === 200);
  assert('Content-Type audio/mpeg', nominal.res.headers.get('content-type') === 'audio/mpeg');
  assert('X-Scratch-Start = ' + expectedStart, nominal.res.headers.get('x-scratch-start') === String(expectedStart));
  assert('X-Scratch-Duration = ' + WINDOW_SEC, nominal.res.headers.get('x-scratch-duration') === String(WINDOW_SEC));
  assert('la tranche commence sur une frontière de frame MPEG',
    nominalMp3.frames > 0 && nominal.body[nominalMp3.audioStart] === 0xff);
  assert('durée audio ≈ ' + WINDOW_SEC + ' s (' + nominalMp3.durationSec.toFixed(2) + ' s)',
    Math.abs(nominalMp3.durationSec - WINDOW_SEC) <= 1);
  assert('durée < morceau source : ce n\'est pas le fichier entier',
    nominalMp3.durationSec < fixtureMp3.durationSec - 60);
  assert('taille audio proportionnelle à la fenêtre (≈ ' + (expectedBytes / 1048576).toFixed(2) + ' Mo, mesuré '
    + (nominalMp3.audioBytes / 1048576).toFixed(2) + ' Mo)',
    Math.abs(nominalMp3.audioBytes - expectedBytes) / expectedBytes <= 0.02);

  // Provenance : 1 Kio du flux renvoyé doit se retrouver dans la fixture au
  // voisinage de 90 s — preuve que la route découpe à la position demandée.
  const sourceSecAt = (slice, sliceMp3, sliceOffset) => {
    const at = fixture.indexOf(slice.subarray(sliceOffset, sliceOffset + 1024));
    if (at < 0) return -1;
    return (at - fixtureMp3.audioStart) / bytesPerSecond(fixtureMp3);
  };

  const needleOffset = nominalMp3.audioStart + Math.min(40000, nominalMp3.audioBytes - 1024);
  const needleSourceSec = sourceSecAt(nominal.body, nominalMp3, needleOffset);
  const expectedNeedleSec = expectedStart + (needleOffset - nominalMp3.audioStart) / bytesPerSecond(fixtureMp3);
  assert('les octets viennent du morceau à ≈ ' + expectedNeedleSec.toFixed(1) + ' s (trouvé à '
    + needleSourceSec.toFixed(1) + ' s)',
    needleSourceSec >= 0 && Math.abs(needleSourceSec - expectedNeedleSec) <= 2);

  // --- Bornes de la fenêtre ---
  console.log('Bornes du cue');
  const atZero = await scratch(FIXTURE_ID, 0);
  const atZeroMp3 = parseMp3(atZero.body);
  const atZeroHeadSec = sourceSecAt(atZero.body, atZeroMp3, atZeroMp3.audioStart + 4);
  assert('t=0 → X-Scratch-Start = 0 (pas de start négatif)', atZero.res.headers.get('x-scratch-start') === '0');
  assert('t=0 → la tranche part du début du morceau (' + atZeroHeadSec.toFixed(2) + ' s) et dure ~'
    + WINDOW_SEC + ' s',
    atZeroHeadSec >= 0 && atZeroHeadSec <= 1.5 && Math.abs(atZeroMp3.durationSec - WINDOW_SEC) <= 1);

  const beforeLead = await scratch(FIXTURE_ID, 10);
  assert('t=10 (moins que les ' + LEAD_SEC + ' s d\'avance) → X-Scratch-Start = 0',
    beforeLead.res.headers.get('x-scratch-start') === '0');

  const pastEnd = await scratch(FIXTURE_ID, 1000);
  const pastEndMp3 = parseMp3(pastEnd.body);
  assert('cue au-delà de la fin → en-tête annoncé (' + (1000 - LEAD_SEC) + ') et moins d\'une seconde d\'audio '
    + '(' + pastEndMp3.durationSec.toFixed(2) + ' s) : pas de repli sur le début du morceau',
    pastEnd.res.headers.get('x-scratch-start') === String(1000 - LEAD_SEC) && pastEndMp3.durationSec < 1);

  // --- Refus ---
  console.log('Refus');
  const badId = await scratch('ab', 10);
  assert('identifiant invalide → 400', badId.res.status === 400);
  const noToken = await scratch(FIXTURE_ID, 10, false);
  const noTokenBody = JSON.parse(noToken.body.toString('utf8') || '{}');
  assert('jeton absent → 403 local-auth-required',
    noToken.res.status === 403 && noTokenBody.code === 'local-auth-required');

  server.close();
}

run()
  .catch((err) => {
    console.error('Erreur test_scratch_slice:', err);
    process.exitCode = 1;
  })
  .finally(cleanup);
