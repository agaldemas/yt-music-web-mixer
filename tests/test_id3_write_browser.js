/* English summary: Verify the in-page ID3v2 writer keeps audio and third-party frames. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readId3TextTags, parseId3v2 } = require('../server/media');

// Le writer est chargé par la page (navigateur) comme par les tests (Node) :
// même contexte `vm` que `test_id3.js`, avec le vrai parseur `js/id3.js` en
// face pour relire ce qui a été écrit.
const context = { window: {}, TextDecoder, TextEncoder, Uint8Array, Blob, URL: { createObjectURL: () => 'blob:cover' } };
vm.createContext(context);
for (const name of ['id3.js', 'id3-write.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', name), 'utf8'), context);
}
const ID3 = context.window.ID3;
const Id3Write = context.window.Id3Write;

function frame(id, body, version) {
  const out = Buffer.alloc(10 + body.length);
  out.write(id, 0, 'ascii');
  if (version === 4) {
    out[4] = (body.length >> 21) & 0x7f;
    out[5] = (body.length >> 14) & 0x7f;
    out[6] = (body.length >> 7) & 0x7f;
    out[7] = body.length & 0x7f;
  } else out.writeUInt32BE(body.length, 4);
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

// Un vrai début de trame MPEG (0xFFEx) : suffisant pour vérifier que le flux
// audio traverse la réécriture octet pour octet.
const audio = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8]);
const cover = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);
const otherCover = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1]);

function bodyOf(bytes) { return Buffer.from(bytes); }

// 1. Aucun tag au départ : le tag est créé, l'audio suit à l'identique.
{
  const stamped = bodyOf(Id3Write.stamp(new Uint8Array(audio), { title: 'Titre', artist: 'Artiste' }));
  const parsed = ID3.metadata(new Uint8Array(stamped), 'fallback.mp3');
  assert.equal(parsed.title, 'Titre');
  assert.equal(parsed.artist, 'Artiste');
  const end = 10 + ((stamped[6] & 0x7f) * 0x200000 + (stamped[7] & 0x7f) * 0x4000 + (stamped[8] & 0x7f) * 0x80 + (stamped[9] & 0x7f));
  assert.deepEqual(bodyOf(stamped.subarray(end)), audio, 'le flux MPEG reste intact');
  assert.equal(stamped[3], 4, 'un fichier sans tag reçoit un ID3v2.4');
}

// 2. Tag v2.4 existant : frames tierces et pochette conservées, texte remplacé.
{
  const existing = Buffer.concat([
    tag([
      frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Ancien titre')]), 4),
      frame('TPE1', Buffer.concat([Buffer.from([3]), Buffer.from('Ancien artiste')]), 4),
      frame('APIC', Buffer.concat([Buffer.from([0]), Buffer.from('image/jpeg\0'), Buffer.from([3]), Buffer.from('Cover\0'), cover]), 4),
      frame('PRIV', Buffer.from('proprietaire-opaque'), 4),
    ], 4),
    audio,
  ]);
  const stamped = bodyOf(Id3Write.stamp(new Uint8Array(existing), {
    title: 'Été nouveau', artist: 'Nouvel artiste', album: 'Album', date: '2024-02-01', genre: 'Jazz', track: '4/12',
  }));
  const parsed = ID3.metadata(new Uint8Array(stamped), 'x.mp3');
  assert.equal(parsed.title, 'Été nouveau');
  assert.equal(parsed.artist, 'Nouvel artiste');
  assert.equal(parsed.album, 'Album');
  assert.equal(parsed.date, '2024-02-01');
  assert.equal(parsed.genre, 'Jazz');
  assert.equal(parsed.track, '4/12');
  assert.equal(stamped[3], 4, 'la version du tag existant est conservée');
  const frames = parseId3v2(stamped).frames.map((item) => item.id);
  assert.ok(frames.includes('PRIV'), 'une frame inconnue survit à la réécriture');
  assert.equal(frames.filter((id) => id === 'TIT2').length, 1, 'aucun doublon de titre');
  const picture = ID3.picture(new Uint8Array(stamped));
  assert.deepEqual(Array.from(picture.bytes), Array.from(cover), 'la pochette existante est conservée sans nouvelle image');
  // Le parseur du serveur desktop relit les mêmes valeurs : les deux écritures
  // restent interchangeables.
  const desktop = readId3TextTags(stamped);
  assert.equal(desktop.title, 'Été nouveau');
  assert.equal(desktop.artist, 'Nouvel artiste');
  assert.equal(desktop.album, 'Album');
  assert.equal(desktop.genre, 'Jazz');
  assert.equal(desktop.track, '4/12');
  assert.equal(desktop.date, '2024-02-01');
}

// 3. Tag v2.3 : année seule dans TYER, texte UTF-16, accents préservés.
{
  const existing = Buffer.concat([
    tag([frame('TIT2', Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('Vieux', 'utf16le')]), 3)], 3),
    audio,
  ]);
  const stamped = bodyOf(Id3Write.stamp(new Uint8Array(existing), { title: 'Café crémeux', date: '1999-05-04' }));
  assert.equal(stamped[3], 3, 'la version 2.3 est conservée');
  const parsed = parseId3v2(stamped);
  const ids = parsed.frames.map((item) => item.id);
  assert.ok(ids.includes('TYER'), 'la date v2.3 passe par TYER');
  assert.ok(!ids.includes('TDRC'), 'aucune frame TDRC en v2.3');
  const title = parsed.frames.find((item) => item.id === 'TIT2');
  assert.equal(title.body[0], 1, 'le texte v2.3 est écrit en UTF-16');
  assert.equal(title.body[1], 0xff);
  assert.equal(title.body[2], 0xfe);
  const reread = ID3.metadata(new Uint8Array(stamped), 'x.mp3');
  assert.equal(reread.title, 'Café crémeux');
  assert.equal(reread.date, '1999');
}

// 4. Pochette fournie : elle remplace l'ancienne (même type, bons octets).
{
  const existing = Buffer.concat([
    tag([frame('APIC', Buffer.concat([Buffer.from([0]), Buffer.from('image/jpeg\0'), Buffer.from([3]), Buffer.from('Cover\0'), cover]), 4)], 4),
    audio,
  ]);
  const stamped = bodyOf(Id3Write.stamp(new Uint8Array(existing), { title: 'Avec image' }, {
    mimeType: 'image/png', data: new Uint8Array(otherCover),
  }));
  const picture = ID3.picture(new Uint8Array(stamped));
  assert.equal(picture.mime, 'image/png');
  assert.deepEqual(Array.from(picture.bytes), Array.from(otherCover), 'la nouvelle pochette est écrite');
  const apic = parseId3v2(stamped).frames.filter((item) => item.id === 'APIC');
  assert.equal(apic.length, 1, 'une seule frame APIC');
  const desktop = readId3TextTags(stamped);
  assert.equal(desktop.title, 'Avec image');
}

// 5. Refus explicites : rien n'est écrit plutôt que de risquer le fichier.
{
  assert.throws(() => Id3Write.stamp(new Uint8Array(audio), {}), /Aucune métadonnée/, 'aucun champ → refus');
  assert.throws(() => Id3Write.stamp(new Uint8Array(audio), { title: 'x' }, {
    mimeType: 'image/png', data: new Uint8Array([1, 2, 3, 4]),
  }), /pochette invalide/, 'signature d’image incohérente → refus');
  const v22 = Buffer.concat([tag([frame('TT2', Buffer.from('vieux'), 3)], 2), audio]);
  assert.throws(() => Id3Write.stamp(new Uint8Array(v22), { title: 'x' }), /v2\.2/, 'ID3v2.2 refusé');
  const unsync = Buffer.concat([tag([frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('x')]), 3)], 3, 0x80), audio]);
  assert.throws(() => Id3Write.stamp(new Uint8Array(unsync), { title: 'x' }), /Structure ID3/, 'tag unsynchronisé refusé');
}

// 6. Commentaire de provenance : les anciens stamps YTWM partent, le reste reste.
{
  const existing = Buffer.concat([
    tag([
      frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Boucle')]), 4),
      frame('COMM', Buffer.concat([Buffer.from([3]), Buffer.from('eng'), Buffer.from('YTWM\0'), Buffer.from('YTWM:{"id":"ancien"}')]), 4),
      frame('COMM', Buffer.concat([Buffer.from([3]), Buffer.from('eng'), Buffer.from('note\0'), Buffer.from('garde-moi')]), 4),
    ], 4),
    audio,
  ]);
  const stamped = bodyOf(Id3Write.comment(new Uint8Array(existing), 'YTWM:{"id":"abc","in":1,"out":9,"bpm":128}'));
  const parsed = ID3.metadata(new Uint8Array(stamped), 'x.mp3');
  assert.equal(parsed.title, 'Boucle', 'le tag existant survit');
  assert.equal(JSON.stringify(parsed.ytwm), JSON.stringify({ id: 'abc', in: 1, out: 9, bpm: 128 }), 'le nouveau stamp est relu');
  const comments = parsed.comments.map((row) => row.text);
  assert.ok(!comments.some((text) => text.indexOf('ancien') !== -1), 'l’ancien stamp est retiré');
  assert.ok(comments.some((text) => text === 'garde-moi'), 'un commentaire étranger est conservé');
  assert.deepEqual(bodyOf(stamped.subarray(stamped.length - audio.length)), audio, 'audio intact après stamp');
}

console.log('test_id3_write_browser: OK');
