/* English summary: Verify ID3 text updates preserve audio bytes and unrelated frames. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseId3v2, readId3TextTags, rewriteId3Tags, rewriteMissingId3Tags, writeId3Tags } = require('../server/media');

function frame(id, body, version) {
  const out = Buffer.alloc(10 + body.length);
  out.write(id, 0, 'ascii');
  if (version === 4) {
    out[4] = (body.length >> 21) & 0x7f;
    out[5] = (body.length >> 14) & 0x7f;
    out[6] = (body.length >> 7) & 0x7f;
    out[7] = body.length & 0x7f;
  } else {
    out.writeUInt32BE(body.length, 4);
  }
  body.copy(out, 10);
  return out;
}

function tag(frames, version, flags) {
  const body = Buffer.concat(frames);
  const out = Buffer.alloc(10 + body.length);
  out.write('ID3');
  out[3] = version;
  out[5] = flags || 0;
  out[6] = (body.length >> 21) & 0x7f;
  out[7] = (body.length >> 14) & 0x7f;
  out[8] = (body.length >> 7) & 0x7f;
  out[9] = body.length & 0x7f;
  body.copy(out, 10);
  return out;
}

function decodeFrame(frame) {
  const encoding = frame.body[0];
  if (encoding === 3) return frame.body.subarray(1).toString('utf8').replace(/\0+$/g, '');
  if (encoding === 1) return frame.body.subarray(3).toString('utf16le').replace(/\0+$/g, '');
  throw new Error('Encodage inattendu: ' + encoding);
}

(async function main() {
  const audio = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]);
  const coverBody = Buffer.from([3, ...Buffer.from('image/jpeg\0'), 3, ...Buffer.from('cover\0'), 9, 8, 7]);
  const privateFrame = frame('PRIV', Buffer.from('opaque-frame'), 4);
  const oldTitle = frame('TIT2', Buffer.from([3, ...Buffer.from('Ancien')]), 4);
  const oldArtist = frame('TPE1', Buffer.from([3, ...Buffer.from('Ancien artiste')]), 4);
  const apic = frame('APIC', coverBody, 4);
  const comm = frame('COMM', Buffer.from([3, 0x65, 0x6e, 0x67, 0, ...Buffer.from('commentaire')]), 4);
  const original = Buffer.concat([tag([oldTitle, oldArtist, apic, privateFrame, comm], 4), audio]);

  const rewritten = rewriteId3Tags(original, { title: 'Été nouveau', artist: 'Nouvel artiste' });
  const parsed = parseId3v2(rewritten);
  assert.strictEqual(parsed.version, 4, 'la version ID3v2.4 est conservée');
  const titles = parsed.frames.filter((item) => item.id === 'TIT2');
  const artists = parsed.frames.filter((item) => item.id === 'TPE1');
  assert.strictEqual(titles.length, 1, 'l’ancien titre est remplacé, pas dupliqué');
  assert.strictEqual(artists.length, 1, 'l’ancien artiste est remplacé, pas dupliqué');
  assert.strictEqual(decodeFrame(titles[0]), 'Été nouveau', 'le texte UTF-8 est exact');
  assert.strictEqual(decodeFrame(artists[0]), 'Nouvel artiste', 'l’artiste UTF-8 est exact');
  assert.deepStrictEqual(parsed.frames.find((item) => item.id === 'APIC').body, coverBody, 'la pochette est préservée octet pour octet');
  assert.deepStrictEqual(rewritten.subarray(parsed.tagEnd), audio, 'les octets audio sont préservés');
  assert.deepStrictEqual(readId3TextTags(original), { title: 'Ancien', artist: 'Ancien artiste' }, 'les tags textuels existants sont lus');
  const untagged = Buffer.concat([audio, Buffer.from([5, 6])]);
  const id3v1 = Buffer.alloc(128, 0);
  id3v1.write('TAG', 0, 'ascii');
  id3v1.write('Old Title', 3, 'latin1');
  id3v1.write('Old Artist', 33, 'latin1');
  id3v1.write('1999', 93, 'latin1');
  id3v1[125] = 0;
  id3v1[126] = 7;
  id3v1[127] = 17;
  const v1Input = Buffer.concat([audio, id3v1]);
  assert.deepStrictEqual(readId3TextTags(v1Input), { title: 'Old Title', artist: 'Old Artist', date: '1999', track: '7', genre: 'Rock' }, 'les champs ID3v1 sont aussi lus');
  const v1Fill = rewriteMissingId3Tags(v1Input, { title: 'Replace me', artist: 'Replace me', album: 'New Album', date: '2025', track: '2', genre: 'Pop' });
  assert.deepStrictEqual(v1Fill.written, ['title', 'artist', 'album', 'date', 'track', 'genre'], 'les champs édités remplacent les valeurs existantes');
  assert.deepStrictEqual(readId3TextTags(v1Fill.buffer), { title: 'Replace me', artist: 'Replace me', album: 'New Album', date: '2025', track: '2', genre: 'Pop' }, 'les nouvelles valeurs sont relues');
  const edited = rewriteMissingId3Tags(original, { title: 'Titre corrigé', album: 'Album ajouté' });
  assert.deepStrictEqual(edited.written, ['title', 'album'], 'seuls les champs modifiés sont écrits');
  assert.strictEqual(readId3TextTags(edited.buffer).title, 'Titre corrigé', 'le titre existant peut être remplacé');
  assert.strictEqual(readId3TextTags(edited.buffer).artist, 'Ancien artiste', 'un champ non fourni reste intact');
  assert.strictEqual(readId3TextTags(edited.buffer).album, 'Album ajouté', 'le nouvel album est écrit');
  const artworkBytes = Buffer.from([0xff, 0xd8, 0xff, 0x11, 0x22, 0x33]);
  const withArtwork = rewriteMissingId3Tags(untagged, { title: 'Titre', artist: 'Artiste' }, { mimeType: 'image/jpeg', data: artworkBytes });
  assert.deepStrictEqual(withArtwork.written, ['title', 'artist', 'artwork'], 'l’écriture signale tags et pochette ajoutés');
  const newCover = parseId3v2(withArtwork.buffer).frames.find((item) => item.id === 'APIC');
  assert(newCover, 'une frame APIC est ajoutée au MP3 sans pochette');
  const coverAt = newCover.body.indexOf(artworkBytes);
  assert(coverAt >= 0 && newCover.body.subarray(coverAt).equals(artworkBytes), 'la vignette est intégrée sans altération');
  assert.deepStrictEqual(withArtwork.buffer.subarray(parseId3v2(withArtwork.buffer).tagEnd), untagged, 'les données audio restent identiques avec la pochette');
  const coverPreserved = rewriteMissingId3Tags(original, { album: 'Album ajouté' }, { mimeType: 'image/jpeg', data: artworkBytes });
  assert.deepStrictEqual(coverPreserved.written, ['album'], 'une pochette existante n’est jamais remplacée');
  assert.deepStrictEqual(parseId3v2(coverPreserved.buffer).frames.find((item) => item.id === 'APIC').body, coverBody, 'la pochette existante est préservée');
  assert.throws(() => rewriteMissingId3Tags(untagged, { title: 'Titre' }, { mimeType: 'text/plain', data: artworkBytes }), /pochette invalide/);
  assert(rewritten.includes(privateFrame), 'la frame inconnue est préservée');
  assert(rewritten.includes(comm), 'la frame COMM existante est préservée');

  const v23 = Buffer.concat([
    tag([frame('TIT2', Buffer.from([0, ...Buffer.from('Old')]), 3)], 3),
    audio,
  ]);
  const rewritten23 = rewriteId3Tags(v23, { title: 'Café' });
  const parsed23 = parseId3v2(rewritten23);
  assert.strictEqual(parsed23.version, 3, 'la version ID3v2.3 est conservée');
  assert.strictEqual(decodeFrame(parsed23.frames.find((item) => item.id === 'TIT2')), 'Café', 'ID3v2.3 utilise un texte UTF-16 valide');
  assert.strictEqual(readId3TextTags(rewritten23).title, 'Café', 'les tags ID3v2.3 UTF-16 sont relus');
  const dated23 = rewriteId3Tags(v23, { date: '2024-10-23' });
  assert.strictEqual(readId3TextTags(dated23).date, '2024', 'la date est stockée au format année ID3v2.3');
  assert(!parseId3v2(dated23).frames.some((item) => item.id === 'TDRC'), 'aucune frame TDRC invalide en ID3v2.3');
  assert.deepStrictEqual(rewritten23.subarray(parsed23.tagEnd), audio, 'l’audio d’un tag v2.3 reste intact');

  const tagged = rewriteId3Tags(untagged, { title: 'Sans tags' });
  const parsedNew = parseId3v2(tagged);
  assert.strictEqual(parsedNew.version, 4, 'un tag ID3v2.4 est créé pour un fichier sans tags');
  assert.strictEqual(decodeFrame(parsedNew.frames.find((item) => item.id === 'TIT2')), 'Sans tags');
  assert.deepStrictEqual(tagged.subarray(parsedNew.tagEnd), untagged, 'le flux MP3 non tagué est conservé');

  assert.throws(() => rewriteId3Tags(original, { comment: 'non autorisé' }), /[Cc]hamp ID3 non autorisé/);
  assert.throws(() => rewriteId3Tags(original, { title: 'x'.repeat(4097) }), /trop long/);
  assert.throws(() => rewriteId3Tags(tag([frame('TT2', Buffer.from('old'), 3)], 2), { title: 'Titre' }), /ID3v2\.2/);
  assert.throws(() => rewriteId3Tags(tag([oldTitle], 4, 0x40), { title: 'Titre' }), /[Ss]tructure ID3 non prise en charge/);
  const truncated = tag([oldTitle], 4);
  truncated[9] = 127;
  assert.throws(() => rewriteId3Tags(truncated, { title: 'Titre' }), /Tag ID3 existant tronqué/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-id3-write-'));
  const file = path.join(dir, 'piste 1.mp3');
  try {
    fs.writeFileSync(file, original);
    writeId3Tags(file, { title: 'Sauvegardé' });
    const written = fs.readFileSync(file);
    assert.strictEqual(decodeFrame(parseId3v2(written).frames.find((item) => item.id === 'TIT2')), 'Sauvegardé');
    assert.deepStrictEqual(written.subarray(parseId3v2(written).tagEnd), audio, 'l’écriture sur disque ne réencode pas l’audio');
    assert.deepStrictEqual(fs.readdirSync(dir), ['piste 1.mp3'], 'aucun fichier temporaire ne reste après sauvegarde');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('ID3 writer: frames textuelles, artwork, audio et écriture atomique vérifiés.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
