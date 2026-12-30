// English summary: Verify CHAP/CTOC writing on a real MP3, read back and through ffprobe.
// tests/test_id3_chapters.js — Chapitres ID3v2 (js/id3-write.js).
//
// Prouve trois choses sur un vrai MP3 : nos frames CHAP/CTOC se relisent avec
// nos propres yeux, ffprobe (donc n'importe quel lecteur qui suit la norme) les
// voit aussi, et les octets MPEG n'ont pas bougé.
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const Id3Write = require(path.join(ROOT, 'js', 'id3-write'));
const { readFileChapters, embedFileChapters } = require(path.join(ROOT, 'server', 'youtube-chapters'));
const SAMPLE = path.join(ROOT, 'tests', 'samples', '08-piste-8.mp3');

const TRACKS = [
  { start: 0, end: 242, title: 'Love Shine Bright' },
  { start: 242, end: 548, title: 'Mind Who You Beg For Help' },
  { start: 548, end: 695, title: 'Calling Rasta For I' },
];

function tagEndOf(buf) {
  if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = (buf[6] & 0x7f) * 0x200000 + (buf[7] & 0x7f) * 0x4000
    + (buf[8] & 0x7f) * 0x80 + (buf[9] & 0x7f);
  return 10 + size;
}

function ffprobeChapters(file) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_chapters', '-of', 'json', file], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return null;
  try {
    return JSON.parse(probe.stdout || '{}').chapters || [];
  } catch (_) {
    return null;
  }
}

const hasFfprobe = !spawnSync('ffprobe', ['-version']).error;
if (!hasFfprobe) {
  console.log('SKIP: ffprobe absent, la relecture normalisée ne peut pas être prouvée.');
  process.exit(0);
}
if (!fs.existsSync(SAMPLE)) {
  console.log('SKIP: tests/samples/08-piste-8.mp3 absent.');
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-chapters-'));
try {
  const original = fs.readFileSync(SAMPLE);
  const originalAudioStart = tagEndOf(original);

  // --- Écriture ---------------------------------------------------------
  const stamped = Id3Write.chapters(original, TRACKS, { topLevelTitle: 'CULTURE (Roots Reggae)' });
  assert.ok(stamped.length > original.length, 'le tag chapitres ajoute des octets');
  const stampedAudioStart = tagEndOf(Buffer.from(stamped));
  const originalAudio = original.subarray(originalAudioStart);
  const stampedAudio = Buffer.from(stamped).subarray(stampedAudioStart);
  assert.strictEqual(stampedAudio.length, originalAudio.length, 'la taille audio est inchangée');
  assert.ok(stampedAudio.equals(originalAudio), 'les octets MPEG sont identiques, octet pour octet');

  // --- Relecture par notre parseur --------------------------------------
  const read = Id3Write.readChapters(stamped);
  assert.strictEqual(read.length, 3);
  assert.strictEqual(read[0].title, 'Love Shine Bright');
  assert.strictEqual(read[1].start, 242);
  assert.strictEqual(read[1].end, 548);
  assert.strictEqual(read[2].title, 'Calling Rasta For I');

  // --- Relecture par ffprobe (la norme, pas notre code) -----------------
  const out = path.join(dir, 'chapitres.mp3');
  fs.writeFileSync(out, stamped);
  const probed = ffprobeChapters(out);
  assert.ok(probed, 'ffprobe doit lire le fichier');
  assert.strictEqual(probed.length, 3, 'ffprobe voit 3 chapitres (' + (probed ? probed.length : 'aucun') + ')');
  assert.strictEqual(probed[0].tags.title, 'Love Shine Bright');
  assert.strictEqual(Number(probed[1].start_time), 242);
  assert.strictEqual(Number(probed[1].end_time), 548);

  // --- Réécriture : les anciens CHAP/CTOC sont remplacés ----------------
  const again = Id3Write.chapters(stamped, [{ start: 0, end: 100, title: 'Unique' }]);
  assert.strictEqual(Id3Write.readChapters(again).length, 1, 'une réécriture ne cumule pas les frames');

  // --- MP3 sans tag : un tag v2.4 est créé ------------------------------
  let sync = -1;
  for (let i = 0; i + 1 < original.length; i += 1) {
    if (original[i] === 0xff && (original[i + 1] & 0xe0) === 0xe0) { sync = i; break; }
  }
  assert.ok(sync >= 0, 'un flux MPEG a été trouvé dans l\'échantillon');
  const bare = original.subarray(sync);
  const fromBare = Id3Write.chapters(bare, TRACKS);
  assert.strictEqual(fromBare[3], 4, 'un fichier sans tag reçoit un ID3v2.4');
  assert.strictEqual(Id3Write.readChapters(fromBare).length, 3);
  const bareOut = path.join(dir, 'sans-tag.mp3');
  fs.writeFileSync(bareOut, fromBare);
  const bareProbed = ffprobeChapters(bareOut);
  assert.strictEqual(bareProbed.length, 3, 'ffprobe voit les chapitres du fichier sans tag initial');

  // --- Frames existantes préservées (TIT2 + APIC d'une identification) --
  const tagged = Id3Write.stamp(bare, { title: 'CULTURE (Roots Reggae)', artist: 'Culture', album: 'Compilation' });
  const withChapters = Id3Write.chapters(tagged, TRACKS);
  const text = Buffer.from(withChapters).toString('latin1');
  assert.ok(text.indexOf('CULTURE (Roots Reggae)') !== -1, 'le titre du fichier survit à l\'écriture des chapitres');
  assert.ok(text.indexOf('Culture') !== -1, 'l\'artiste survit à l\'écriture des chapitres');
  assert.ok(text.indexOf('Compilation') !== -1, 'l\'album survit à l\'écriture des chapitres');
  assert.strictEqual(Id3Write.readChapters(withChapters).length, 3);

  // --- Refus : liste vide ou bornes incohérentes ------------------------
  assert.throws(() => Id3Write.chapters(original, []), /Aucune piste valide/);
  assert.throws(() => Id3Write.chapters(original, [{ start: 10, end: 5, title: 'x' }]), /Aucune piste valide/);
  assert.throws(() => Id3Write.chapters(original, 'nope'), /Liste de pistes invalide/);

  // --- Source « fichier » : lecture et écriture idempotente --------------
  const fileWithChapters = path.join(dir, 'source-fichier.mp3');
  fs.writeFileSync(fileWithChapters, Id3Write.chapters(original, TRACKS));
  const fromFile = readFileChapters(fileWithChapters);
  assert.strictEqual(fromFile.length, 3, 'readFileChapters lit les trois CHAP du fichier');
  assert.strictEqual(fromFile[0].title, 'Love Shine Bright');
  assert.strictEqual(fromFile[1].dur, 306, 'durée calculée depuis les bornes du fichier');
  assert.strictEqual(embedFileChapters(fileWithChapters, TRACKS), false, 'réécrire la même structure ne touche pas le fichier');

  // Structure brute (numérotée, comme celle que `yt-dlp --embed-metadata`
  // laisse dans le fichier) : la lecture la normalise, donc aucune réécriture
  // n'est nécessaire — le fichier n'est pas modifié pour si peu.
  const numberedFile = path.join(dir, 'numerote.mp3');
  fs.writeFileSync(numberedFile, Id3Write.chapters(original, [
    { start: 0, end: 242, title: '01 Love Shine Bright' },
    { start: 242, end: 548, title: '02 Mind Who You Beg For Help' },
  ]));
  const numberedRead = readFileChapters(numberedFile);
  assert.strictEqual(numberedRead[0].title, 'Love Shine Bright', 'la numérotation est retirée à la lecture');
  assert.strictEqual(numberedRead[0].index, 1, 'le numéro reste un index interne');
  assert.strictEqual(embedFileChapters(numberedFile, TRACKS.slice(0, 2)), false,
    'une structure déjà équivalente n\'est pas réécrite');

  // Fichier sans tag ID3 : liste vide, jamais une exception.
  const untagged = path.join(dir, 'flux-brut.mp3');
  fs.writeFileSync(untagged, bare);
  assert.deepStrictEqual(readFileChapters(untagged), [], 'un MP3 sans tag ne rend aucune piste');
  assert.deepStrictEqual(readFileChapters(path.join(dir, 'inexistant.mp3')), [], 'un chemin absent ne lève pas');

  console.log('Chapitres ID3 : CHAP/CTOC écrits, relus et confirmés par ffprobe.');
} catch (error) {
  console.error('FAIL : ' + error.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
