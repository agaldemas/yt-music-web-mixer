/* English summary: Verify extraction caching, dedup, yt-dlp arg handling and error classification. */
'use strict';
// tests/test_extract.js — server/extract.js avec un faux binaire yt-dlp.
//
// Le faux yt-dlp est un script shell piloté par FAKE_YTDLP_MODE qui écrit un
// MP3 factice (ou simule anti-bot, vidéo privée, absence de fichier, blocage,
// échec des cookies). Aucun réseau : les métadonnées et l'enrichissement ID3
// sont remplacés avant le require de extract.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}
async function rejectsWith(promise, code, label) {
  try {
    await promise;
    ok(false, label + ' (aucune erreur)');
  } catch (err) {
    ok(!code || err.code === code, label + ' [' + (err.code || err.message) + ']');
  }
}

// ===== Faux yt-dlp =====
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ytdlp-'));
const bin = path.join(workDir, 'yt-dlp');
const logFile = path.join(workDir, 'calls.log');

const SCRIPT = `#!/bin/sh
LOG="${logFile}"
printf '%s\\n' "$*" >> "$LOG"
OUT=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "-o" ]; then OUT="$a"; fi
  PREV="$a"
done
MODE="\${FAKE_YTDLP_MODE:-ok}"
case "$MODE" in
  antibot) echo "ERROR: Sign in to confirm you\\'re not a bot" >&2; exit 1 ;;
  notfound) echo "ERROR: Private video. Sign in if you\\'ve been granted access" >&2; exit 1 ;;
  ffmpeg) echo "ERROR: ffmpeg not found. Please install it" >&2; exit 1 ;;
  nofile) echo "[ExtractAudio] Destination: $OUT"; exit 0 ;;
  sleep) sleep 5 ;;
  cookiesfail)
    case "$*" in
      *--cookies-from-browser*) echo "ERROR: unable to extract cookies from browser" >&2; exit 1 ;;
    esac ;;
esac
echo "[download]  42.5% of 3.20MiB at 1.00MiB/s"
echo "[ExtractAudio] Destination: $OUT"
FILE=$(printf '%s' "$OUT" | sed 's/%(ext)s/mp3/')
printf 'ID3fakeaudiobytes' > "$FILE"
exit 0
`;
fs.writeFileSync(bin, SCRIPT, { mode: 0o755 });

process.env.YTDLP_BIN = bin;
process.env.YTDLP_COOKIES_BROWSER = 'chrome';

// ===== Doublures des modules voisins, avant le require de extract.js =====
const config = require(path.join(ROOT, 'server/config.js'));
const { CACHE_DIR } = config;
const media = require(path.join(ROOT, 'server/media.js'));
const youtubeMeta = require(path.join(ROOT, 'server/youtube-meta.js'));
const queues = require(path.join(ROOT, 'server/queues.js'));

config.caps.ffmpeg = '6.0';
config.caps.ytdlp = '2024.01.01';

let metaDuration = 200;
let metaCalls = 0;
youtubeMeta.fetchMetaEnriched = async () => { metaCalls += 1; return { duration: metaDuration, title: 'T' }; };
let popupMetaCalls = 0;
youtubeMeta.embedPopupMeta = async () => { popupMetaCalls += 1; };
let thumbnailCalls = 0;
media.embedThumbnail = async () => { thumbnailCalls += 1; };
let pruneCalls = 0;
queues.cacheManager.prune = async () => { pruneCalls += 1; return 0; };

const extract = require(path.join(ROOT, 'server/extract.js'));
const { cachePathFor, hasCached, extractAudio, runExtract, getExtractProgress } = extract;
const progressModule = require(path.join(ROOT, 'server/progress.js'));

const createdIds = new Set();
function cleanup(id) {
  createdIds.add(id);
  try { fs.unlinkSync(cachePathFor(id)); } catch (_) { /* déjà absent */ }
}
function callsLog() {
  try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean); } catch (_) { return []; }
}
function clearLog() { try { fs.unlinkSync(logFile); } catch (_) {} }
function mode(name) {
  if (name) process.env.FAKE_YTDLP_MODE = name;
  else delete process.env.FAKE_YTDLP_MODE;
}

(async function main() {
  // ===== Chemins de cache =====
  ok(cachePathFor('ABC') === path.join(CACHE_DIR, 'ABC.mp3'), 'cachePathFor pointe dans cache/audio');
  ok(hasCached('JAMAISEXTRAIT') === false, 'hasCached faux pour un id inconnu');

  // ===== runExtract : succès =====
  cleanup('EXTOK');
  clearLog();
  mode();
  const file = await runExtract('EXTOK', false);
  ok(file === cachePathFor('EXTOK'), 'runExtract renvoie le chemin du MP3');
  ok(fs.existsSync(file) && fs.statSync(file).size > 0, 'le MP3 existe et n’est pas vide');
  ok(thumbnailCalls === 1 && popupMetaCalls >= 1, 'la pochette et le popup sont embarqués après succès');
  const args = callsLog()[0] || '';
  ok(args.indexOf('-x') !== -1 && args.indexOf('--audio-format mp3') !== -1, 'yt-dlp reçoit -x et --audio-format mp3');
  ok(args.indexOf('--audio-quality 0') !== -1, 'yt-dlp encode en qualité LAME maximale (q0)');
  ok(args.indexOf('--audio-quality 5') === -1, 'l’ancienne qualité q5 n’est plus demandée');
  ok(args.indexOf('https://www.youtube.com/watch?v=EXTOK') !== -1, 'yt-dlp reçoit l’URL canonique');
  ok(args.indexOf('--cookies-from-browser') === -1, 'withCookies=false n’ajoute pas les cookies');
  ok(getExtractProgress('EXTOK') === null, 'l’entrée de progression est nettoyée après succès');

  // ===== runExtract : cookies =====
  cleanup('EXTCOOKIE');
  clearLog();
  await runExtract('EXTCOOKIE', true);
  ok((callsLog()[0] || '').indexOf('--cookies-from-browser chrome') !== -1,
    'withCookies=true ajoute --cookies-from-browser chrome');

  // ===== Progression pendant le téléchargement =====
  const seen = [];
  progressModule.setProgress = ((original) => function (id, patch) {
    seen.push(patch && patch.stage);
    return original.call(progressModule, id, patch);
  })(progressModule.setProgress);
  cleanup('EXTPROG');
  await runExtract('EXTPROG', false);
  ok(seen.indexOf('download') !== -1 && seen.indexOf('convert') !== -1,
    'les lignes [download]/[ExtractAudio] alimentent la progression');

  // ===== Classement des échecs =====
  cleanup('EXTBOT');
  mode('antibot');
  await rejectsWith(runExtract('EXTBOT', false), 'antibot', 'sortie anti-bot → code antibot');
  ok(getExtractProgress('EXTBOT') === null, 'échec anti-bot : progression nettoyée');

  mode('notfound');
  await rejectsWith(runExtract('EXTNOTFOUND', false), 'notfound', 'vidéo privée → code notfound');

  mode('ffmpeg');
  config.caps.ffmpeg = false;
  await rejectsWith(runExtract('EXTFFMPEG', false), 'no-ffmpeg', 'ffmpeg absent → code no-ffmpeg');
  config.caps.ffmpeg = '6.0';

  mode('nofile');
  await rejectsWith(runExtract('EXTNOFILE', false), 'extract', 'aucun fichier produit → code extract');

  // Délai dépassé : le faux binaire dort, la limite est très basse.
  mode('sleep');
  const keepTimeout = config.limits.ytdlpBinTimeoutMs;
  config.limits.ytdlpBinTimeoutMs = 400;
  const started = Date.now();
  await rejectsWith(runExtract('EXTSLOW', false), 'extract-timeout', 'délai dépassé → code extract-timeout');
  ok(Date.now() - started < 4000, 'le dépassement de délai est détecté rapidement');
  config.limits.ytdlpBinTimeoutMs = keepTimeout;
  mode();

  // Échec de spawn : le binaire n'existe pas.
  const keepBin = process.env.YTDLP_BIN;
  fs.renameSync(bin, bin + '.off');
  await rejectsWith(runExtract('EXTNOSPAWN', false), null, 'binaire introuvable → spawn rejette');
  fs.renameSync(bin + '.off', bin);
  process.env.YTDLP_BIN = keepBin;

  // ===== extractAudio : cache disque =====
  cleanup('EXTCACHED');
  fs.writeFileSync(cachePathFor('EXTCACHED'), 'ID3dejadisque');
  clearLog();
  const popupBefore = popupMetaCalls;
  const cached = await extractAudio('EXTCACHED');
  ok(cached === cachePathFor('EXTCACHED'), 'extractAudio sert le fichier déjà en cache');
  ok(callsLog().length === 0, 'aucun appel yt-dlp quand le cache est chaud');
  ok(popupMetaCalls > popupBefore, 'le cache sans tampon de métadonnées est enrichi en arrière-plan');

  // ===== extractAudio : dédup en vol =====
  cleanup('EXTDEDUP');
  clearLog();
  const first = extractAudio('EXTDEDUP');
  const second = extractAudio('EXTDEDUP');
  ok(first === second, 'deux appels simultanés partagent la même promesse');
  ok(extract.extracting.has('EXTDEDUP'), 'l’extraction en vol est suivie dans extracting');
  const dedupFile = await first;
  ok(dedupFile === cachePathFor('EXTDEDUP'), 'la promesse partagée résout le MP3');
  ok(callsLog().length === 1, 'un seul yt-dlp lancé pour deux demandes');
  ok(!extract.extracting.has('EXTDEDUP'), 'extracting est vidé après succès');
  ok(pruneCalls >= 1, 'cacheManager.prune est appelé après extraction');

  // ===== extractAudio : refus de capacité =====
  config.caps.ytdlp = null;
  await rejectsWith(extractAudio('EXTNOLP'), 'no-yt-dlp', 'yt-dlp absent → code no-yt-dlp');
  config.caps.ytdlp = '2024.01.01';
  config.caps.ffmpeg = false;
  await rejectsWith(extractAudio('EXTNOFF'), 'no-ffmpeg', 'ffmpeg absent → code no-ffmpeg');
  config.caps.ffmpeg = '6.0';

  // ===== extractAudio : durée =====
  cleanup('EXTLIVE');
  metaDuration = 0;
  await rejectsWith(extractAudio('EXTLIVE'), 'live-not-supported', 'durée nulle → code live-not-supported');
  metaDuration = 200;
  const keepMax = config.limits.maxTrackDurationSec;
  config.limits.maxTrackDurationSec = 60;
  await rejectsWith(extractAudio('EXTTOOLONG'), 'track-too-long', 'piste trop longue → code track-too-long');
  config.limits.maxTrackDurationSec = keepMax;

  // ===== extractAudio : cookies navigateur indisponibles → retry sans cookies =====
  cleanup('EXTRETRY');
  clearLog();
  mode('cookiesfail');
  const retried = await extractAudio('EXTRETRY');
  const retryLog = callsLog();
  ok(retried === cachePathFor('EXTRETRY'), 'l’échec des cookies retente sans cookies et réussit');
  ok(retryLog.length === 2, 'deux tentatives yt-dlp (' + retryLog.length + ')');
  ok(retryLog[0].indexOf('--cookies-from-browser') !== -1 && retryLog[1].indexOf('--cookies-from-browser') === -1,
    'la seconde tentative n’utilise pas les cookies');
  mode();

  // ===== extractAudio : échec propagé =====
  mode('antibot');
  await rejectsWith(extractAudio('EXTABORT'), 'antibot', 'un échec non lié aux cookies est propagé');
  ok(!extract.extracting.has('EXTABORT'), 'extracting est vidé après échec');
  mode();

  // ===== invalidateOutdatedCache : purge unique du cache audio =====
  // Un MP3 encodé en q5 garde ce son pour toujours : la première exécution qui
  // voit un autre tampon doit vider les .mp3, puis ne plus rien toucher.
  {
    const cacheDir = fs.mkdtempSync(path.join(workDir, 'cache-'));
    const keep = path.join(cacheDir, '.encoder');
    const write = (name) => fs.writeFileSync(path.join(cacheDir, name), 'x'.repeat(64));
    write('AAAAAAAAAAA.mp3');
    write('sc-88335161.mp3');
    write('notes.txt');
    const messages = [];
    fs.writeFileSync(keep, 'lame-q5');
    const removed = extract.invalidateOutdatedCache((m) => messages.push(m), cacheDir);
    ok(removed === 2, 'deux MP3 d’un ancien encodage supprimés (' + removed + ')');
    ok(!fs.existsSync(path.join(cacheDir, 'AAAAAAAAAAA.mp3'))
      && !fs.existsSync(path.join(cacheDir, 'sc-88335161.mp3')),
      'YouTube et SoundCloud purgés ensemble');
    ok(fs.existsSync(path.join(cacheDir, 'notes.txt')), 'les fichiers non audio sont laissés');
    ok(fs.readFileSync(keep, 'utf8').trim() === extract.ENCODER_STAMP, 'le tampon passe à la qualité courante');
    ok(messages.length === 1 && messages[0].indexOf('2') !== -1, 'la purge est annoncée avec son compte');

    // Second démarrage : tampon à jour, le cache survit.
    write('BBBBBBBBBBB.mp3');
    ok(extract.invalidateOutdatedCache(() => {}, cacheDir) === 0, 'aucune purge quand le tampon est à jour');
    ok(fs.existsSync(path.join(cacheDir, 'BBBBBBBBBBB.mp3')), 'le cache reconstruit n’est plus touché');
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }

  // Nettoyage
  createdIds.forEach((id) => { try { fs.unlinkSync(cachePathFor(id)); } catch (_) {} });
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}

  console.log('\nExtract : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
