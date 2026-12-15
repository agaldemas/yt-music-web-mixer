/* English summary: Verify keyless local Shazam signatures and metadata. */
'use strict';

const assert = require('assert');
const { createMusicRecognition } = require('../server/music-recognition');

function jsonReply(body, status) {
  return {
    ok: !status || (status >= 200 && status < 300),
    status: status || 200,
    headers: { get: () => 'application/json' },
    json: async () => body,
    arrayBuffer: async () => Buffer.alloc(0),
    text: async () => JSON.stringify(body),
  };
}
function imageReply(bytes, mimeType) {
  return { ok: true, status: 200, headers: { get: () => mimeType }, arrayBuffer: async () => bytes };
}

(async function main() {
  const calls = [];
  const audioBytes = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]);
  const coverBytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  const coverUrl = 'https://is1-ssl.mzstatic.com/image/thumb/test/400x400cc.jpg';
  let signatureFreed = 0;
  const recognition = createMusicRecognition({
    appKey: '', userKey: '',
    readFile: () => audioBytes,
    recognizeBytes: (bytes, offset, seconds) => {
      assert.strictEqual(Buffer.from(bytes).toString('hex'), audioBytes.toString('hex'));
      assert.strictEqual(offset, 0);
      assert.strictEqual(seconds, 8);
      return [{
        uri: 'data:audio/vnd.shazam.sig;base64,dGVzdA==',
        samplems: 8000,
        free: () => { signatureFreed += 1; },
      }];
    },
    fetch: async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).startsWith('https://amp.shazam.com/discovery/v5/')) {
        return jsonReply({
          matches: [{ id: '307872733', offset: 0 }],
          track: {
            key: '93293428', title: 'Coupé bibamba', subtitle: 'Awilo Longomba',
            images: { coverart: coverUrl }, genres: { primary: 'African' },
            sections: [{ type: 'SONG', metadata: [
              { title: 'Album', text: 'Coupé bibamba' }, { title: 'Released', text: '1998' },
            ] }],
          },
        });
      }
      if (String(url) === coverUrl) return imageReply(coverBytes, 'image/jpeg');
      throw new Error('Unexpected URL: ' + url);
    },
  });

  assert.deepStrictEqual(recognition.status(), { configured: true, acoustidFallbackAvailable: false }, 'aucune clé n’est requise pour Shazam');
  const matches = await recognition.identifyFile('/music/piste 1.mp3');
  assert.strictEqual(signatureFreed, 1, 'la mémoire WASM de la signature est libérée');
  assert.deepStrictEqual(matches, [{
    recordingId: 'shazam-93293428', title: 'Coupé bibamba', artist: 'Awilo Longomba',
    album: 'Coupé bibamba', date: '1998', genre: 'African', track: '', provider: 'Shazam',
  }]);

  const lookup = calls[0];
  const lookupUrl = new URL(lookup.url);
  assert.strictEqual(lookupUrl.hostname, 'amp.shazam.com');
  assert(lookupUrl.pathname.includes('/discovery/v5/en/US/iphone/-/tag/'));
  assert.strictEqual(lookup.options.method, 'POST');
  assert.strictEqual(lookup.options.headers['Content-Type'], 'application/json');
  const body = JSON.parse(lookup.options.body);
  assert.strictEqual(body.signature.uri, 'data:audio/vnd.shazam.sig;base64,dGVzdA==');
  assert.strictEqual(body.signature.samplems, 8000);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(body, 'audio'), false, 'l’audio n’est pas envoyé au service');
  assert.strictEqual(lookupUrl.searchParams.has('client'), false, 'aucune clé client/API n’est transmise');

  const recording = await recognition.getRecording('shazam-93293428');
  assert.deepStrictEqual(recording, {
    recordingId: 'shazam-93293428', title: 'Coupé bibamba', artist: 'Awilo Longomba',
    album: 'Coupé bibamba', date: '1998', genre: 'African', track: '', artwork: { mimeType: 'image/jpeg', data: coverBytes },
    artworkUrl: coverUrl, releaseId: '',
  });
  assert.strictEqual(calls[1].url, coverUrl, 'la pochette Shazam est récupérée côté serveur');
  await recognition.getRecording('shazam-93293428');
  assert.strictEqual(calls.length, 2, 'les métadonnées et la pochette sont mises en cache');
  await assert.rejects(recognition.getRecording('not-a-shazam-id'), /Identifiant de correspondance invalide/);

  const noMatch = createMusicRecognition({
    appKey: '', userKey: '', readFile: () => audioBytes,
    recognizeBytes: () => [{ uri: 'data:audio/vnd.shazam.sig;base64,eA==', samplems: 8000, free() {} }],
    fetch: async () => jsonReply({ matches: [] }),
  });
  assert.deepStrictEqual(noMatch.status(), { configured: true, acoustidFallbackAvailable: false });
  assert.deepStrictEqual(await noMatch.identifyFile('/music/unknown.mp3'), []);

  let acoustidRequest;
  const fpcalcCalls = [];
  const mbid = 'f06d4b49-7209-4263-961c-f5aa14b73e9f';
  const releaseId = 'b1f1b1f1-1234-4abc-9def-0123456789ab';
  const acoustidFallback = createMusicRecognition({
    appKey: 'registered-client-key', userKey: '', fpcalcBin: '/mock/fpcalc',
    readFile: () => audioBytes,
    recognizeBytes: () => [{ uri: 'data:audio/vnd.shazam.sig;base64,eA==', samplems: 8000, free() {} }],
    execFile: (bin, args, execOptions, callback) => {
      fpcalcCalls.push({ bin, args, execOptions });
      callback(null, 'DURATION=312\nFINGERPRINT=AQADtJK3_4-aa\n', '');
    },
    fetch: async (url, options) => {
      const target = String(url);
      calls.push({ url: target, options });
      if (target.startsWith('https://amp.shazam.com/')) return jsonReply({ matches: [] });
      if (target === 'https://api.acoustid.org/v2/lookup') {
        acoustidRequest = { url: target, options };
        return jsonReply({ status: 'ok', results: [{ score: 0.94, recordings: [{
          id: mbid, title: 'Gombo', artists: [{ name: 'Africando' }],
          releases: [{ id: releaseId, title: 'Gombo Salsa', date: '1996' }],
        }] }] });
      }
      if (target.startsWith('https://musicbrainz.org/ws/2/recording/')) return jsonReply({
        id: mbid, title: 'Gombo', 'artist-credit': [{ name: 'Africando' }],
        releases: [{ id: releaseId, title: 'Gombo Salsa', date: '1996', media: [{ tracks: [{ number: '02' }] }] }],
        genres: [{ name: 'Salsa' }],
      });
      if (target === 'https://coverartarchive.org/release/' + releaseId + '/front-500') return imageReply(coverBytes, 'image/jpeg');
      throw new Error('Unexpected URL: ' + target);
    },
  });
  assert.deepStrictEqual(acoustidFallback.status(), { configured: true, acoustidFallbackAvailable: true });
  const fallbackMatches = await acoustidFallback.identifyFile('/music/gombo.mp3', '', 'optional-user-key');
  assert.strictEqual(fallbackMatches[0].provider, 'AcoustID');
  assert.strictEqual(fallbackMatches[0].recordingId, 'mb-' + mbid);
  assert.strictEqual(fallbackMatches[0].score, 0.94);
  assert.strictEqual(acoustidRequest.options.headers['Acoustid-App-Key'], 'registered-client-key');
  assert.strictEqual(acoustidRequest.options.headers['Acoustid-User-Key'], 'optional-user-key');
  assert.strictEqual(fpcalcCalls[0].bin, '/mock/fpcalc');
  assert.deepStrictEqual(fpcalcCalls[0].args, ['/music/gombo.mp3']);
  assert.strictEqual(acoustidRequest.url.includes('registered-client-key'), false, 'la clé ne figure pas dans l’URL');
  const acoustidForm = new URLSearchParams(acoustidRequest.options.body);
  assert.strictEqual(acoustidForm.get('duration'), '312');
  assert.strictEqual(acoustidForm.get('fingerprint'), 'AQADtJK3_4-aa');
  assert.strictEqual(acoustidForm.get('meta'), 'recordings releases tracks', 'les métadonnées sont séparées par des espaces dans le formulaire');
  const acoustidRecording = await acoustidFallback.getRecording('mb-' + mbid);
  const musicBrainzRequest = calls.find((call) => String(call.url).startsWith('https://musicbrainz.org/ws/2/recording/'));
  assert.ok(musicBrainzRequest, 'MusicBrainz complète les métadonnées');
  assert.strictEqual(new URL(musicBrainzRequest.url).searchParams.get('inc'), 'artist-credits releases genres tags');
  assert.strictEqual(acoustidRecording.title, 'Gombo');
  assert.strictEqual(acoustidRecording.artist, 'Africando');
  assert.strictEqual(acoustidRecording.album, 'Gombo Salsa');
  assert.strictEqual(acoustidRecording.artwork.data.toString('hex'), coverBytes.toString('hex'));

  const rejected = createMusicRecognition({
    readFile: () => audioBytes,
    recognizeBytes: () => [{ uri: 'data:audio/vnd.shazam.sig;base64,eA==', samplems: 8000, free() {} }],
    fetch: async () => jsonReply({}, 429),
  });
  await assert.rejects(rejected.identifyFile('/music/a.mp3'), /Shazam a refusé la recherche/);
  await assert.rejects(rejected.lookup({ uri: 'not-a-signature', samplems: 8000 }), /Signature Shazam invalide/);

  console.log('Music recognition: Shazam sans clé, métadonnées, pochette et erreurs vérifiés.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
