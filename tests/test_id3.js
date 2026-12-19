/* English summary: Verify ID3 tag parsing and writing for supported versions. */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
let pass = 0;
function ok(value, message) { if (!value) throw new Error(message); pass += 1; }
const context = { window: {}, TextDecoder, Uint8Array, URL: { createObjectURL: () => 'blob:cover' }, Blob };
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/id3.js'), 'utf8'), context);
function frame(id, body, version) {
  const out = Buffer.alloc(10 + body.length); out.write(id, 0, 'ascii');
  if (version === 4) {
    out[4] = (body.length >> 21) & 0x7f; out[5] = (body.length >> 14) & 0x7f;
    out[6] = (body.length >> 7) & 0x7f; out[7] = body.length & 0x7f;
  } else out.writeUInt32BE(body.length, 4);
  body.copy(out, 10); return out;
}
function tag(frames, version) {
  const body = Buffer.concat(frames); const out = Buffer.alloc(10 + body.length);
  out.write('ID3'); out[3] = version; out[6] = (body.length >> 21) & 0x7f;
  out[7] = (body.length >> 14) & 0x7f; out[8] = (body.length >> 7) & 0x7f; out[9] = body.length & 0x7f;
  body.copy(out, 10); return out;
}
const title = Buffer.concat([Buffer.from([3]), Buffer.from('Titre UTF-8')]);
const artist = Buffer.concat([Buffer.from([3]), Buffer.from('Artiste')]);
const parsed = context.window.ID3.metadata(tag([frame('TIT2', title, 3), frame('TPE1', artist, 3)], 3), 'fallback.mp3');
ok(parsed.title === 'Titre UTF-8', 'octet encodage non retiré');
ok(parsed.artist === 'Artiste', 'artiste incorrect');
const fullMetadata = context.window.ID3.metadata(tag([
  frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Piste renommée')]), 4),
  frame('TPE1', Buffer.concat([Buffer.from([3]), Buffer.from('Artiste complet')]), 4),
  frame('TALB', Buffer.concat([Buffer.from([3]), Buffer.from('Album')]), 4),
  frame('TDRC', Buffer.concat([Buffer.from([3]), Buffer.from('2024-02-01')]), 4),
  frame('TCON', Buffer.concat([Buffer.from([3]), Buffer.from('Jazz')]), 4),
  frame('TRCK', Buffer.concat([Buffer.from([3]), Buffer.from('4/12')]), 4),
], 4), 'piste 1.mp3');
ok(fullMetadata.title === 'Piste renommée' && fullMetadata.artist === 'Artiste complet', 'titre tagué prioritaire sur le nom du fichier');
ok(fullMetadata.album === 'Album' && fullMetadata.date === '2024-02-01', 'album et date ID3 extraits');
ok(fullMetadata.genre === 'Jazz' && fullMetadata.track === '4/12', 'genre et numéro de piste extraits');
const ytwmJson = JSON.stringify({ version: 2, id: 'abcdefghijk', views: 42, uploadDate: '2024-02-01' });
const ytwmBody = Buffer.concat([Buffer.from([3]), Buffer.from('engYTWM\0YTWM:' + ytwmJson)]);
const descriptionBody = Buffer.concat([Buffer.from([3]), Buffer.from('engdescription\0Description conservée en entier')]);
const txxxBody = Buffer.concat([Buffer.from([3]), Buffer.from('purl\0https://youtube.com/watch?v=abcdefghijk')]);
const infoTag = tag([frame('COMM', descriptionBody, 4), frame('COMM', ytwmBody, 4), frame('TXXX', txxxBody, 4)], 4);
const infoMetadata = context.window.ID3.metadata(infoTag, 'track.mp3');
ok(infoMetadata.ytwm && infoMetadata.ytwm.views === 42, 'le commentaire de provenance YTWM est décodé');
ok(infoMetadata.comments.some((row) => row.description === 'description' && row.text === 'Description conservée en entier'), 'le commentaire ID3 complet est lisible');
ok(infoMetadata.userText.some((row) => row.description === 'purl' && row.text.includes('abcdefghijk')), 'les champs TXXX restent consultables');
const png = Buffer.from([1,2,3,4]);
const apic = Buffer.concat([Buffer.from([3]), Buffer.from('image/png\0'), Buffer.from([3]), Buffer.from('cover\0'), png]);
const pic = context.window.ID3.picture(tag([frame('APIC', apic, 4)], 4));
ok(pic.mime === 'image/png', 'MIME APIC incorrect');
ok(Buffer.from(pic.bytes).equals(png), 'données APIC incorrectes');
ok(context.window.ID3.parseTag(Buffer.from('invalid')) === null, 'tag invalide accepté');

// Blob + object URL centralisés : plus de construction dans local-load.js ni
// dans playlist-covers.js.
let coverBlob = null;
const realCreate = context.URL.createObjectURL;
context.URL.createObjectURL = (blob) => { coverBlob = blob; return 'blob:pochette'; };
const withArt = tag([frame('APIC', apic, 4)], 4);
ok(context.window.ID3.pictureUrl(withArt) === 'blob:pochette', 'pictureUrl produit un object URL');
ok(coverBlob && coverBlob.type === 'image/png', 'pictureUrl conserve le type MIME de la pochette');
ok(context.window.ID3.pictureUrl(tag([frame('TIT2', title, 3)], 3)) === null, 'sans APIC, pictureUrl renvoie null');
ok(context.window.ID3.pictureUrl(Buffer.from('invalid')) === null, 'sans tag, pictureUrl renvoie null');
context.URL.createObjectURL = realCreate;

ok(context.window.ID3.tagLength(withArt) === withArt.length, 'tagLength rend la longueur du tag complet');
ok(context.window.ID3.tagLength(Buffer.from('invalid')) === 0, 'sans tag, tagLength vaut 0');
console.log(`ID3: ${pass} assertions passées.`);
