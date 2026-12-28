// English summary: Verify embedded cover extraction for local playlist rows, cached and bounded.
// tests/test_playlist_covers.js — Vignettes des MP3 locaux (js/playlist-covers.js).
//
// La pochette vient de la frame APIC du fichier : lecture disque quand un
// dossier navigateur est associé, sinon HTTP Range sur /api/library/file.
// Ce qui est vérifié ici : un seul décodage par chemin (ID3.pictureUrl),
// lectures simultanées bornées, résultat négatif mis en cache (la note ♪ reste),
// et seconde requête seulement quand le tag dépasse le premier bloc.

'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

// ===== Fichiers ID3 de test =====
function frame(id, body, version) {
  const out = Buffer.alloc(10 + body.length);
  out.write(id, 0, 'ascii');
  if (version === 4) {
    out[4] = (body.length >> 21) & 0x7f; out[5] = (body.length >> 14) & 0x7f;
    out[6] = (body.length >> 7) & 0x7f; out[7] = body.length & 0x7f;
  } else out.writeUInt32BE(body.length, 4);
  body.copy(out, 10);
  return out;
}
function tag(frames, version) {
  const body = Buffer.concat(frames);
  const out = Buffer.alloc(10 + body.length);
  out.write('ID3');
  out[3] = version;
  out[6] = (body.length >> 21) & 0x7f; out[7] = (body.length >> 14) & 0x7f;
  out[8] = (body.length >> 7) & 0x7f; out[9] = body.length & 0x7f;
  body.copy(out, 10);
  return out;
}
const png = Buffer.from([1, 2, 3, 4]);
const apic = Buffer.concat([Buffer.from([3]), Buffer.from('image/png\0'), Buffer.from([3]), Buffer.from('cover\0'), png]);
const WITH_COVER = tag([frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Titre')]), 4), frame('APIC', apic, 4)], 4);
const WITHOUT_COVER = tag([frame('TIT2', Buffer.concat([Buffer.from([3]), Buffer.from('Titre')]), 4)], 4);
const asArrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

// ===== Contexte navigateur factice =====
function makeContext() {
  const revoked = [];
  let blobType = null;
  let created = 0;
  const context = {
    window: {},
    console,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Blob,
    Map,
    Promise,
    Error,
    URL: {
      createObjectURL(blob) { created += 1; blobType = blob && blob.type; return 'blob:' + created; },
      revokeObjectURL(url) { revoked.push(url); },
    },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/id3.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/playlist-covers.js'), 'utf8'), context);
  return {
    covers: context.window.PlaylistCovers,
    window: context.window,
    revoked,
    blobType: () => blobType,
  };
}

function serverStub(context, buffers) {
  const calls = [];
  let inflight = 0;
  let maxInflight = 0;
  context.window.LocalAPI = {
    getToken: () => Promise.resolve('jeton'),
    fetch(url, options) {
      const headers = (options && options.headers) || {};
      calls.push({ url: String(url), range: headers.Range });
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      return new Promise((resolve) => {
        setImmediate(() => {
          inflight -= 1;
          const key = decodeURIComponent(String(url).replace(/^.*path=/, '').replace(/&t=.*$/, ''));
          const entry = buffers[key];
          const buffer = entry === undefined ? null : entry;
          if (!buffer) return resolve({ ok: false, status: 404 });
          const start = 0;
          const end = Number(String(headers.Range || '').replace('bytes=0-', ''));
          const slice = buffer.subarray(start, Math.min(buffer.length, end + 1));
          resolve({ ok: true, status: 206, arrayBuffer: () => Promise.resolve(asArrayBuffer(slice)) });
        });
      });
    },
  };
  context.window.MusicLibrary = {
    url: (rel, token) => '/api/library/file?path=' + encodeURIComponent(String(rel)) + '&t=' + encodeURIComponent(token || ''),
  };
  return { calls, maxInflight: () => maxInflight };
}

(async function () {
  // --- 1. Dossier navigateur : lecture disque, aucune requête -----------
  {
    const ctx = makeContext();
    const server = serverStub(ctx, {});
    let read = 0;
    ctx.window.FolderLibrary = {
      resolve(p) {
        read += 1;
        return Promise.resolve({ slice: () => ({ arrayBuffer: () => Promise.resolve(asArrayBuffer(WITH_COVER)) }) });
      },
    };
    const url = await ctx.covers.get('Album/01 - Titre.mp3');
    ok(url === 'blob:1', 'pochette APIC → object URL');
    ok(ctx.blobType() === 'image/png', 'le Blob porte le type MIME de la pochette');
    ok(read === 1 && server.calls.length === 0, 'dossier associé : lecture disque, zéro requête');
    ok(await ctx.covers.get('Album/01 - Titre.mp3') === 'blob:1', 'une seule lecture pour deux demandes');
    ok(read === 1, 'seconde demande servie par le cache');
  }

  // --- 2. Backend local : HTTP Range borné au tag ------------------------
  {
    const ctx = makeContext();
    const server = serverStub(ctx, { 'a.mp3': WITH_COVER });
    const url = await ctx.covers.get('a.mp3');
    ok(url && url.indexOf('blob:') === 0, 'sans dossier, la pochette vient du backend');
    ok(server.calls.length === 1 && /bytes=0-262143$/.test(server.calls[0].range || ''),
      'première requête bornée à 256 Kio');
    ok(/\/api\/library\/file\?path=a\.mp3&t=jeton$/.test(server.calls[0].url), 'URL de bibliothèque avec jeton');
  }

  // --- 2 bis. Dossier SAF Android : Range sur l'URL du serveur embarqué --
  // Sur l'appareil, `FolderLibrary.resolve` renvoie une URL de streaming, pas un
  // File, et `/api/library` n'existe pas : sans cette branche, toutes les
  // vignettes de la playlist mobile restaient sur la note ♪.
  {
    const ctx = makeContext();
    const calls = [];
    ctx.window.LocalAPI = {
      getToken: () => Promise.resolve('jeton'),
      fetch(url, options) {
        const headers = (options && options.headers) || {};
        calls.push({ url: String(url), range: headers.Range });
        const end = Number(String(headers.Range || '').replace('bytes=0-', ''));
        const slice = WITH_COVER.subarray(0, Math.min(WITH_COVER.length, end + 1));
        return Promise.resolve({ ok: true, status: 206, arrayBuffer: () => Promise.resolve(asArrayBuffer(slice)) });
      },
    };
    ctx.window.FolderLibrary = {
      resolve: (p) => Promise.resolve('/api/mobile-folder/file?path=' + encodeURIComponent(p)),
    };
    const url = await ctx.covers.get('Album/01 - Titre.mp3');
    ok(url === 'blob:1' && ctx.blobType() === 'image/png',
      'Android : la pochette du MP3 du dossier SAF est affichée');
    ok(calls.length === 1 && calls[0].url === '/api/mobile-folder/file?path=Album%2F01%20-%20Titre.mp3',
      'la pochette se lit sur l’URL de streaming du serveur embarqué');
    ok(/bytes=0-262143$/.test(calls[0].range || ''), 'lecture bornée à 256 Kio, jamais le fichier entier');
    ok(!calls.some((call) => call.url.indexOf('/api/library') === 0),
      'aucun appel à la route bibliothèque, absente sur l’appareil');
    // Sans APIC : recours YouTube si le nom porte l'ID, sinon ♪ — jamais de
    // seconde lecture réseau inutile.
    const bare = makeContext();
    const bareCalls = [];
    bare.window.LocalAPI = {
      getToken: () => Promise.resolve('jeton'),
      fetch(url, options) {
        bareCalls.push(String(url));
        return Promise.resolve({ ok: true, status: 206, arrayBuffer: () => Promise.resolve(asArrayBuffer(WITHOUT_COVER)) });
      },
    };
    bare.window.FolderLibrary = { resolve: () => Promise.resolve('/api/mobile-folder/file?path=x.mp3') };
    ok(await bare.covers.get('x.mp3') === null, 'fichier du dossier sans pochette → null (note ♪)');
    ok(bareCalls.length === 1, 'une seule lecture par piste, même sans pochette');
  }

  // --- 3. Tag plus grand que le premier bloc : seconde requête ----------
  {
    const ctx = makeContext();
    const big = Buffer.concat([WITH_COVER, Buffer.alloc(300 * 1024)]);
    const withBigTag = tag([frame('APIC', Buffer.concat([apic, Buffer.alloc(300 * 1024)]), 4)], 4);
    const server = serverStub(ctx, { 'big.mp3': withBigTag, unused: big });
    const url = await ctx.covers.get('big.mp3');
    ok(url && server.calls.length === 2, 'tag plus grand que 256 Kio relu en entier');
    ok(Number(String(server.calls[1].range).replace('bytes=0-', '')) + 1 === withBigTag.length,
      'la seconde requête demande exactement la longueur du tag');
  }

  // --- 4. Pas de pochette : null, mis en cache (la note ♪ reste) --------
  {
    const ctx = makeContext();
    const server = serverStub(ctx, { 'sans.mp3': WITHOUT_COVER });
    ok(await ctx.covers.get('sans.mp3') === null, 'sans APIC ni ID YouTube → null');
    ok(await ctx.covers.get('sans.mp3') === null, 'null mis en cache');
    ok(server.calls.length === 1, 'aucune seconde requête pour la même piste');
    ok(await ctx.covers.get('') === null, 'chemin vide → null sans requête');
  }

  // --- 4 bis. Second recours : miniature YouTube de l'ID du nom ---------
  {
    const ctx = makeContext();
    const server = serverStub(ctx, { '03 Missie bouaffo [0ygGlPLpraM].mp3': WITHOUT_COVER });
    const url = await ctx.covers.get('03 Missie bouaffo [0ygGlPLpraM].mp3');
    ok(url === 'https://i.ytimg.com/vi/0ygGlPLpraM/mqdefault.jpg',
      'sans APIC, la miniature YouTube remplace la note');
    ok(server.calls.length === 1, 'une seule lecture du fichier avant le recours YouTube');
    ok(await ctx.covers.get('03 Missie bouaffo [0ygGlPLpraM].mp3') === url, 'miniature mise en cache');
    ok(ctx.covers.youtubeThumb('Titre [abc123_-XYZ].flac') === 'https://i.ytimg.com/vi/abc123_-XYZ/mqdefault.jpg',
      'youtubeThumb lit un ID de 11 caractères entre crochets');
    ok(ctx.covers.youtubeThumb('Titre [court].mp3') === null, 'un ID trop court est ignoré');
    ok(ctx.covers.youtubeThumb('Titre sans ID.mp3') === null, 'sans crochets, aucun recours');
    ctx.covers.clear();
    ok(ctx.revoked.length === 0, 'clear() ne révoque pas une URL http');
  }

  // --- 4 ter. APIC prioritaire sur l'ID YouTube ------------------------
  {
    const ctx = makeContext();
    serverStub(ctx, { 'Piste [0ygGlPLpraM].mp3': WITH_COVER });
    const url = await ctx.covers.get('Piste [0ygGlPLpraM].mp3');
    ok(url && url.indexOf('blob:') === 0, 'la pochette du fichier passe avant la miniature YouTube');
  }

  // --- 5. Fichier absent / erreur réseau : repli silencieux -------------
  {
    const ctx = makeContext();
    serverStub(ctx, {});
    ok(await ctx.covers.get('absent.mp3') === null, 'fichier absent → null');
    const failing = makeContext();
    failing.window.LocalAPI = { getToken: () => Promise.reject(new Error('session')) };
    ok(await failing.covers.get('erreur.mp3') === null, 'erreur de session → null');
  }

  // --- 6. Lectures simultanées bornées et dédupliquées ------------------
  {
    const ctx = makeContext();
    const buffers = {};
    for (let i = 0; i < 8; i++) buffers['p' + i + '.mp3'] = WITH_COVER;
    const server = serverStub(ctx, buffers);
    const all = await Promise.all(
      [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ctx.covers.get('p' + i + '.mp3'))
        .concat([ctx.covers.get('p0.mp3'), ctx.covers.get('p1.mp3')]),
    );
    ok(all.every((url) => typeof url === 'string' && url.indexOf('blob:') === 0), 'toutes les pochettes résolues');
    // La fenêtre de la playlist va jusqu'à 120 lignes : une pochette se lit
    // pendant que la ligne se construit, la borne évite 120 lectures d'un coup.
    ok(server.maxInflight() <= 6, 'au plus 6 lectures simultanées (' + server.maxInflight() + ')');
    ok(server.maxInflight() > 1, 'les pochettes se lisent en parallèle (' + server.maxInflight() + ')');
    ok(server.calls.length === 8, 'une requête par piste, doublons dédupliqués');
  }

  // --- 7. clear() libère les object URLs --------------------------------
  {
    const ctx = makeContext();
    serverStub(ctx, { 'a.mp3': WITH_COVER });
    const url = await ctx.covers.get('a.mp3');
    ctx.covers.clear();
    ok(ctx.revoked.indexOf(url) !== -1, 'clear() révoque les object URLs');
    const again = await ctx.covers.get('a.mp3');
    ok(again !== url, 'après clear(), la pochette est relue');
  }

  // --- 7 bis. forget() après réécriture du fichier (tags, pochette) -----
  {
    const ctx = makeContext();
    const server = serverStub(ctx, { 'a.mp3': WITH_COVER });
    const url = await ctx.covers.get('a.mp3');
    ok(ctx.covers.forget('a.mp3') === true, 'forget() signale l’entrée oubliée');
    ok(ctx.revoked.indexOf(url) !== -1, 'forget() révoque l’object URL');
    ok(ctx.covers.forget('a.mp3') === false, 'forget() sans entrée : rien à faire');
    ok(ctx.covers.forget('') === false, 'forget() sans chemin : rien à faire');
    const again = await ctx.covers.get('a.mp3');
    ok(again !== url && again && again.indexOf('blob:') === 0, 'la pochette est relue après forget()');
    ok(server.calls.length === 2, 'une seconde lecture du fichier réécrit');
  }

  // --- 8. retryMisses() : le dossier vient d'être réassocié --------------
  // Sans dossier ni bibliothèque, la pochette reste introuvable et le verdict
  // négatif est mis en cache. Le handle retrouvé (ou une autorisation rendue)
  // doit rendre les pochettes relisibles sans recharger la page.
  {
    const ctx = makeContext();
    serverStub(ctx, {});
    ok(await ctx.covers.get('a.mp3') === null, 'sans dossier ni bibliothèque : note ♪');
    ctx.window.FolderLibrary = {
      resolve: () => Promise.resolve({ slice: () => ({ arrayBuffer: () => Promise.resolve(asArrayBuffer(WITH_COVER)) }) }),
    };
    ok(ctx.covers.retryMisses() === 1, 'retryMisses() oublie le verdict négatif');
    ok(await ctx.covers.get('a.mp3') === 'blob:1', 'dossier réassocié : la pochette arrive');
    ok(ctx.covers.retryMisses() === 0, 'retryMisses() garde les pochettes déjà lues');
  }

  console.log('\nPlaylist covers : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
  if (fail) process.exit(1);
})();
