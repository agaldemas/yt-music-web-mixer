/* English summary: Verify AudioPlayer playback, local-file loading, and source changes. */
'use strict';
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function assert(label, cond) { if (cond) { pass++; console.log('✓', label); } else { fail++; console.error('✗', label); } }
class MockAudioElement {
  constructor(){ this.src=''; this.volume=1; this.paused=true; this.readyState=0; this.playCalls=0; this.currentTime=0; this.duration=180; this.error=null; this.style={}; this._listeners={}; this.parentNode=null; }
  addEventListener(n,h){(this._listeners[n]||(this._listeners[n]=[])).push(h)}
  removeEventListener(n,h){this._listeners[n]=(this._listeners[n]||[]).filter(x=>x!==h)}
  _emit(n){(this._listeners[n]||[]).slice().forEach(h=>h({target:this}))}
  _triggerError(code){this.error={code};this._emit('error')}
  load(){} play(){this.paused=false;return Promise.resolve()} pause(){this.paused=true} removeAttribute(n){if(n==='src')this.src=''}
}
global.window={}; global.HTMLAudioElement=MockAudioElement;
global.document={createElement:t=>t==='audio'?new MockAudioElement():{},getElementById:()=>null,querySelector:()=>null,body:{appendChild(){}},readyState:'complete'};
global.performance={now:()=>Date.now()};
let blobSeq=0; global.URL={createObjectURL:()=>`blob:mock-${++blobSeq}`,revokeObjectURL(){}}; global.Blob=class {constructor(parts,o){this.parts=parts;this.type=o&&o.type}};
const STATE={UNSTARTED:-1,ENDED:0,PLAYING:1,PAUSED:2,BUFFERING:3,CUED:5}; window.YTWrapper={STATE};
let setMutedCalls=[]; const chains={};
window.AudioEngine={
 createDeckChain(id,a){chains[id]={audioEl:a};return chains[id]},destroyDeckChain(id){delete chains[id]},hasDeck:id=>!!chains[id],
 clearDeckBuffer(){},setDeckBufferLoadPromise(){},loadDeckBufferFromBlob(){return Promise.resolve({duration:100})},
 resume(){return Promise.resolve()},setMuted(id,v){setMutedCalls.push([id,v])},getPitch(){return 0},setPitch(){},getAnalyser(){return null},getContext(){return {}}
};
let progressCalls = [];
const waveforms = {};
// Décodage du tracé : pics progressifs (600 barres) par défaut, remplaçables
// par une promesse contrôlée pour prouver qu'un décodage périmé est ignoré.
const controlledDecodes = [];
window.AudioEngine.decodePeaksProgressive = (buffer, duration, bars) => {
  if (controlledDecodes.length) return controlledDecodes.shift();
  return Promise.resolve(new Float32Array(bars || 600).fill(0.4));
};
window.AudioEngine.decodePeaksBuffer = () => Promise.resolve(new Float32Array(600).fill(0.4));
window.DeckTransport = {
  setWaveform: (deck, buffer) => { waveforms[deck] = buffer; },
  setDownloadProgress: (deck, percent, loaded, total, label) => {
    progressCalls.push({ deck, percent, loaded, total, label });
  },
  setDownloadError: () => {}
};
let streamImpl=id=>Promise.resolve({videoId:id,bestAudio:{stream:{url:'/api/audio/'+id}},scratchEligible:true});
window.PipedStreams={fetchStreamInfo:(id,signal)=>streamImpl(id,signal),refreshStream:(id,signal)=>streamImpl(id,signal),getCorsSafeUrl:(e,s)=>s&&s.url||'',classifyError:e=>({message:e&&e.message||'Erreur réseau'})};
let fetchImpl=(url,opts)=>Promise.resolve({ok:true,status:200,headers:{get:n=>n==='content-type'?'audio/mpeg':null},arrayBuffer:()=>Promise.resolve(new Uint8Array([1,2,3]).buffer)});
window.LocalAPI={fetch:(u,o)=>fetchImpl(u,o)};
window.state={players:{},sourceKind:{},backendMode:{}};
require(path.join(ROOT,'js/audio-player.js'));
const AP=window.AudioPlayer;
(async function(){
 assert('API exposée',!!AP&&typeof AP.createAudioPlayer==='function');
 assert('mapping playing',AP._audioEventToState('playing')===1);
 let ready=0, errors=[]; const p=AP.createAudioPlayer('A',{onReady:()=>ready++,onError:e=>errors.push(e)}); window.state.players.A=p;
 p.loadVideoById('abc123XYZ_-'); await new Promise(r=>setTimeout(r,10));
 assert('source convertie en Blob',p._getAudioElement().src==='blob:mock-1');
 assert('progression téléchargement émise',progressCalls.length > 0 && progressCalls[0].deck === 'A');
 assert('backend/source renseignés',window.state.backendMode.A==='piped'&&window.state.sourceKind.A==='youtube');
 p.mute(); p.unMute(); assert('mute via AudioEngine',setMutedCalls.length===2&&setMutedCalls[0][1]===true&&setMutedCalls[1][1]===false);
 p._getAudioElement()._emit('canplay'); assert('onReady sur canplay',ready===1);
 let resolveFirst;
 fetchImpl=(url,opts)=>{
   if(url.includes('first')) return new Promise((resolve,reject)=>{resolveFirst=()=>resolve({ok:true,status:200,headers:{get:()=> 'audio/mpeg'},arrayBuffer:()=>Promise.resolve(new Uint8Array([1]).buffer)}); if(opts.signal)opts.signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'})));});
   return Promise.resolve({ok:true,status:200,headers:{get:()=> 'audio/mpeg'},arrayBuffer:()=>Promise.resolve(new Uint8Array([2]).buffer)});
 };
 streamImpl=id=>Promise.resolve({videoId:id,bestAudio:{stream:{url:'/api/audio/'+id}},scratchEligible:true});
 p.loadVideoById('first00001'); await new Promise(r=>setTimeout(r,0)); p.loadVideoById('second00002'); await new Promise(r=>setTimeout(r,10)); if(resolveFirst)resolveFirst(); await new Promise(r=>setTimeout(r,10));
 assert('chargement obsolète ignoré',p._getAudioElement().src==='blob:mock-2');
 const cueAudio = p._getAudioElement();
 cueAudio.play = () => { cueAudio.playCalls++; cueAudio.paused = false; return Promise.resolve(); };
 p.cueVideoById('cue00000001'); await new Promise(r=>setTimeout(r,10));
 assert('cue ne lance pas la lecture sans demande', cueAudio.playCalls === 0);
 // Une source fraîchement cue n'a pas encore de durée connue.
 cueAudio.duration = 0;
 const playAfterLoad = p.playVideo();
 await new Promise(r=>setImmediate(r));
 assert('play demandé pendant le chargement attend canplay', cueAudio.playCalls === 0);
 cueAudio.readyState = 4; cueAudio._emit('canplay');
 await playAfterLoad; await new Promise(r=>setImmediate(r));
 assert('la demande play en attente démarre au premier canplay', cueAudio.playCalls === 1 && !cueAudio.paused);
 // Un contexte Web Audio suspendu (page cachée) laisse ctx.resume() en attente
 // pour toujours : la reprise demandée par une touche média ne doit pas être
 // bloquée derrière cette promesse, sinon « play » ne fait rien.
 const realResume = window.AudioEngine.resume;
 let resumeCalls = 0;
 window.AudioEngine.resume = () => { resumeCalls++; return new Promise(() => {}); };
 cueAudio.readyState = 4; cueAudio.paused = true; cueAudio.playCalls = 0;
 const stuckResume = p.playVideo();
 await new Promise(r => setImmediate(r));
 assert('play lancé sans attendre resume()', cueAudio.playCalls === 1 && !cueAudio.paused);
 await stuckResume;
 assert('playVideo résout malgré un contexte muet', resumeCalls >= 1);
 // Reprise d'une piste déjà chargée dont le tampon a été évincé (page
 // cachée) : readyState est retombé, mais la durée est connue — la lecture
 // doit repartir, sinon la touche du casque ne relance rien en mode DJ.
 cueAudio.readyState = 2; cueAudio.duration = 180; cueAudio.paused = true;
 cueAudio.playCalls = 0;
 const bufferEvicted = p.playVideo();
 await new Promise(r => setImmediate(r));
 assert('reprise malgré un tampon évincé', cueAudio.playCalls === 1 && !cueAudio.paused);
 await bufferEvicted;
 window.AudioEngine.resume = realResume;
 streamImpl=()=>Promise.resolve({bestAudio:null}); p.loadVideoById('nostream001'); await new Promise(r=>setTimeout(r,10)); assert('erreur sans flux explicite',errors.some(e=>/Aucun flux/.test(e.message)));

 // Test chargement fichier local (loadLocalFile)
 const localMockFile = {
   name: 'sample-track.mp3',
   type: 'audio/mpeg',
   size: 1024 * 1024,
   slice: (from, to) => ({ arrayBuffer: () => Promise.resolve(new Uint8Array([10, 20, 30]).buffer.slice(0)) }),
   arrayBuffer: () => Promise.resolve(new Uint8Array([10, 20, 30]).buffer)
 };
 const pLocal = AP.createAudioPlayer('B', {});
 await pLocal.loadLocalFile(localMockFile);
 assert('loadLocalFile charge le Blob audio', pLocal._getAudioElement().src.startsWith('blob:mock-'));
 assert('loadLocalFile marque sourceKind et backendMode', window.state.sourceKind.B === 'local' && window.state.backendMode.B === 'piped');
 pLocal._getAudioElement()._emit('loadedmetadata');
 await new Promise(resolve => setImmediate(resolve));
 assert('les pics décodés du fichier choisi sont transmis au transport B',
   waveforms.B instanceof Float32Array && waveforms.B.length === 600 && waveforms.A === null);

// Aucune limite de durée sur un MP3 local : un album complet (46 min) se
// charge et reste chargé, comme une piste de trois minutes.
const longErrors = [];
const pLong = AP.createAudioPlayer('D', { onError: (e) => longErrors.push(e) });
const longFile = {
  name: 'Kokoroko - Could We Be More (Full Album).mp3',
  type: 'audio/mpeg',
  size: 90 * 1024 * 1024,
  slice: () => ({ arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) }),
  arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer),
};
await pLong.loadLocalFile(longFile);
const longAudio = pLong._getAudioElement();
longAudio.duration = 46 * 60 + 12;
longAudio._emit('loadedmetadata');
await new Promise((r) => setTimeout(r, 10));
assert('un MP3 local de plus de 30 minutes se charge sans erreur de durée',
  longAudio.src.startsWith('blob:') && !longErrors.some((e) => /limite de/.test(e.message)));

 const pUrlLocal = AP.createAudioPlayer('C', { onError: (err) => errors.push(err) });
 await pUrlLocal.loadLocalFile('/api/library/file?path=missing');
 pUrlLocal._getAudioElement()._triggerError(4);
 await new Promise(resolve => setImmediate(resolve));
 assert('une URL de MP3 locale introuvable remonte comme erreur de lecture', errors.some(e => e.code === 'local-file'));

 // Clé USB démontée : la piste du dossier SAF reste « introuvable » pour
 // `audio.error`, la sonde HEAD de la route doit nommer la vraie cause.
 const probeCases = [
   { status: 410, pattern: /clé USB injoignable/, code: 'folder-unreachable', label: 'un dossier SAF démonté est nommé (410)' },
   { status: 404, pattern: /absent du dossier associé/, code: 'local-file', label: 'un fichier retiré du dossier est distingué (404)' },
 ];
 for (const c of probeCases) {
   const pGone = AP.createAudioPlayer('D', { onError: (err) => errors.push(err) });
   fetchImpl = (url, opts) => Promise.resolve({
     ok: true, status: 200, headers: { get: () => 'audio/mpeg' },
     arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
   });
   await pGone.loadLocalFile('/api/mobile-folder/file?path=Piste-1.mp3');
   fetchImpl = (url, opts) => Promise.resolve({ ok: false, status: c.status, headers: { get: () => null } });
   pGone._getAudioElement()._triggerError(4);
   await new Promise((resolve) => setTimeout(resolve, 10));
   const last = errors.at(-1) || {};
   assert(c.label, c.pattern.test(last.message || '') && last.code === c.code);
   pGone.dispose();
 }
 const pDead = AP.createAudioPlayer('D', { onError: (err) => errors.push(err) });
 fetchImpl = (url, opts) => Promise.resolve({
   ok: true, status: 200, headers: { get: () => 'audio/mpeg' },
   arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
 });
 await pDead.loadLocalFile('/api/mobile-folder/file?path=Piste-2.mp3');
 fetchImpl = () => Promise.reject(new Error('réseau coupé'));
 pDead._getAudioElement()._triggerError(4);
 await new Promise((resolve) => setTimeout(resolve, 10));
 assert('une sonde muette garde le message générique', /introuvable ou illisible/.test((errors.at(-1) || {}).message || ''));
 pDead.dispose();

 const pNamedLocal = AP.createAudioPlayer('C', {});
 window.state.players.C = pNamedLocal;
 await pNamedLocal.loadLocalFile('/api/library/file?path=Album%2F01%20-%20Titre.mp3&t=jeton');
 assert('une piste locale servie par le serveur affiche son nom de fichier',
   window.state.players.C.lastLocalTitle === '01 - Titre.mp3');
 assert('le chemin relatif du fichier local est conservé pour l’affichage',
   window.state.players.C.lastLocalPath === 'Album/01 - Titre.mp3');
 await pNamedLocal.loadLocalFile(localMockFile);
 assert('un fichier choisi dans le navigateur n’affiche pas un ancien chemin',
   window.state.players.C.lastLocalPath === '');

 // Mémoire annoncée par la machine (navigator.deviceMemory, en Gio).
 const setDeviceMemory = (gib) => {
   try {
     Object.defineProperty(globalThis, 'navigator', {
       value: { deviceMemory: gib }, configurable: true, writable: true });
   } catch (_) { /* environnement sans navigator inscriptible */ }
 };

 // Fichier choisi : lecture par URL objet (le File EST le Blob), tags lus dans
 // une tête bornée, octets complets gardés seulement si la machine les tient.
 const headRanges = [];
 const metaInputs = [];
 window.extractAudioMetadata = (buf, mime, name) => {
   metaInputs.push({ bytes: buf && buf.byteLength, name });
   return { title: 'Titre ID3', artist: 'Artiste ID3' };
 };
 window.extractCoverImage = () => null;
 assert('le fichier choisi garde ses octets quand la machine les tient',
   pLocal._getState().localArrayBuffer && pLocal._getState().localArrayBuffer.byteLength === 3);

 // Un vrai File/Blob (ici une sous-classe du Blob global du test) déclenche la
 // lecture par URL objet, sans lecture complète.
 class MockFileBlob extends Blob {
   constructor(props) { super([], { type: props.type }); Object.assign(this, props); }
 }
 const bigFile = new MockFileBlob({
   name: 'gros-mix.wav',
   type: 'audio/wav',
   size: 512 * 1024 * 1024,
   slice: (from, to) => {
     headRanges.push([from, to]);
     return { arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer) };
   },
   arrayBuffer: () => Promise.reject(new Error('le fichier entier ne doit pas être lu'))
 });
 setDeviceMemory(2);
 const pBigFile = AP.createAudioPlayer('H', {});
 window.state.players.H = pBigFile;
 await pBigFile.loadLocalFile(bigFile);
 await new Promise(resolve => setTimeout(resolve, 10));
 assert('un gros fichier local démarre sans charger le fichier entier',
   pBigFile._getAudioElement().src.startsWith('blob:mock-')
   && !pBigFile._getState().localArrayBuffer
   && !(waveforms.H instanceof Float32Array));
 assert('les tags sont lus dans une tête bornée (4 Mio)',
   headRanges.length === 1 && headRanges[0][0] === 0 && headRanges[0][1] === 4 * 1024 * 1024
   && metaInputs.length === 1 && metaInputs[0].bytes === 2
   && window.state.players.H.lastLocalTitle === 'Titre ID3');
 setDeviceMemory(0);

 // Changement de source : les octets du morceau précédent sont libérés.
 await pBigFile.loadLocalFile(localMockFile);
 assert('les octets du morceau précédent sont libérés au changement de source',
   pBigFile._getState().localArrayBuffer && pBigFile._getState().localArrayBuffer.byteLength === 3);
 await pBigFile.loadLocalFile('/api/library/file?path=Suivant%2Fpiste.mp3&t=jeton');
 assert('une piste du serveur chasse les octets du fichier choisi',
   !pBigFile._getState().localArrayBuffer && !pBigFile._getState().localFile);

 // Tracé d'une piste de la PLAYLIST (fichier servi par le serveur) : les pics
 // viennent des octets du fichier, pas du fichier choisi dans le navigateur.
 const traceCalls = [];
 const defaultFetch = fetchImpl;
 fetchImpl = (url, opts) => {
   traceCalls.push([url, opts && opts.headers && opts.headers.Range]);
   return Promise.resolve({
     ok: true,
     status: 206,
     headers: { get: (name) => name === 'content-type' ? 'audio/mpeg'
       : name === 'content-range' ? 'bytes 0-1023/1024' : null },
     arrayBuffer: () => Promise.resolve(new Uint8Array([7, 8, 9]).buffer)
   });
 };
 const pPlaylist = AP.createAudioPlayer('D', {});
 window.state.players.D = pPlaylist;
 await pPlaylist.loadLocalFile('/api/library/file?path=Album%2F01%20-%20Titre.mp3&t=jeton');
 await new Promise(resolve => setTimeout(resolve, 10));
 pPlaylist._getAudioElement()._emit('loadedmetadata');
 await new Promise(resolve => setTimeout(resolve, 10));
 assert('une piste de playlist récupère ses octets en Range pour le tracé',
   traceCalls.filter(([, range]) => range === 'bytes=0-').length === 1
   && traceCalls[0][0] === '/api/library/file?path=Album%2F01%20-%20Titre.mp3&t=jeton'
   && traceCalls[0][1] === 'bytes=0-');
 assert('une piste de playlist transmet ses pics au transport de sa voie',
   waveforms.D instanceof Float32Array && waveforms.D.length === 600);
 assert('la lecture d’une piste de playlist reste en streaming (pas de Blob)',
   pPlaylist._getAudioElement().src === '/api/library/file?path=Album%2F01%20-%20Titre.mp3&t=jeton');

 // Un fichier trop volumineux pour le tracé n'empêche pas la lecture.
 traceCalls.length = 0;
 fetchImpl = (url, opts) => {
   traceCalls.push([url, opts && opts.headers && opts.headers.Range]);
   return Promise.resolve({
     ok: true,
     status: 206,
     headers: { get: (name) => name === 'content-type' ? 'audio/mpeg'
       : name === 'content-range' ? 'bytes 0-0/536870912' : null },
     arrayBuffer: () => { throw new Error('le corps ne doit pas être lu'); }
   });
 };
 const pBig = AP.createAudioPlayer('E', {});
 window.state.players.E = pBig;
 await pBig.loadLocalFile('/api/library/file?path=Gros%2Fmix.wav&t=jeton');
 await new Promise(resolve => setTimeout(resolve, 10));
 pBig._getAudioElement()._emit('loadedmetadata');
 await new Promise(resolve => setTimeout(resolve, 10));
 assert('un fichier trop gros est écarté du tracé sans bloquer la lecture',
   traceCalls.filter(([, range]) => range === 'bytes=0-').length === 1
   && !(waveforms.E instanceof Float32Array)
   && pBig._getAudioElement().src.indexOf('/api/library/file?path=Gros') === 0);

 // Budget mémoire piloté par la machine : 40 Mio passent sur une machine de
 // bureau, pas sur un téléphone à 2 Go (plafond 32 Mio).
 const fetchTotal = (bytes) => (url, opts) => {
   traceCalls.push([url, opts && opts.headers && opts.headers.Range]);
   return Promise.resolve({
     ok: true,
     status: 206,
     headers: { get: (name) => name === 'content-type' ? 'audio/mpeg'
       : name === 'content-range' ? ('bytes 0-0/' + bytes) : null },
     arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer)
   });
 };
 const TRACE_40_MIO = 40 * 1024 * 1024;
 setDeviceMemory(2);
 traceCalls.length = 0;
 fetchImpl = fetchTotal(TRACE_40_MIO);
 const pPhone = AP.createAudioPlayer('F', {});
 window.state.players.F = pPhone;
 await pPhone.loadLocalFile('/api/library/file?path=Moyen%2Fpiste.mp3&t=jeton');
 await new Promise(resolve => setTimeout(resolve, 10));
 pPhone._getAudioElement()._emit('loadedmetadata');
 await new Promise(resolve => setTimeout(resolve, 10));
 assert('un téléphone à 2 Go écarte un fichier de 40 Mio du tracé',
   !(waveforms.F instanceof Float32Array));

 setDeviceMemory(8);
 traceCalls.length = 0;
 const pDesk = AP.createAudioPlayer('G', {});
 window.state.players.G = pDesk;
 await pDesk.loadLocalFile('/api/library/file?path=Moyen%2Fpiste.mp3&t=jeton');
 await new Promise(resolve => setTimeout(resolve, 10));
 pDesk._getAudioElement()._emit('loadedmetadata');
 await new Promise(resolve => setTimeout(resolve, 10));
 assert('la même piste garde son tracé sur une machine à 8 Go',
   waveforms.G instanceof Float32Array && waveforms.G.length === 600);
 setDeviceMemory(0);
 fetchImpl = defaultFetch;

 // Une piste servie par le serveur (bibliothèque, dossier Android) lit son
// en-tête ID3 : le deck montre le titre, l'artiste et la pochette enregistrés,
// pas le nom de fichier avec la note ♪.
{
  const tagCalls = [];
  fetchImpl = (url, opts) => {
    tagCalls.push([url, opts && opts.headers && opts.headers.Range]);
    return Promise.resolve({
      ok: true, status: 206, headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
    });
  };
  window.extractCoverImage = () => 'blob:cover-url';
  const repainted = [];
  window.updateNowPlaying = (deck) => { repainted.push(deck); };
  const pTags = AP.createAudioPlayer('I', {});
  window.state.players.I = pTags;
  await pTags.loadLocalFile('/api/library/file?path=Tag%2Fpiste.mp3&t=jeton');
  assert('le nom du fichier s’affiche tout de suite sur une piste servie par le serveur',
    window.state.players.I.lastLocalTitle === 'piste.mp3');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert('la piste servie par le serveur prend le titre et l’artiste ID3',
    window.state.players.I.lastLocalTitle === 'Titre ID3'
    && window.state.players.I.lastLocalArtist === 'Artiste ID3');
  assert('la pochette ID3 remplace la note du deck',
    window.state.players.I.lastLocalCover === 'blob:cover-url');
  assert('le bandeau du deck est redessiné après lecture des tags',
    repainted.indexOf('I') !== -1);
  assert('les tags sont lus dans une seule plage bornée du fichier servi',
    tagCalls.filter(([, range]) => range === 'bytes=0-4194303').length === 1);
  assert('la plage des tags vise bien la piste chargée',
    tagCalls.some(([url]) => url === '/api/library/file?path=Tag%2Fpiste.mp3&t=jeton'));
  window.extractCoverImage = () => null;
  delete window.updateNowPlaying;
  fetchImpl = defaultFetch;
}

// Décodage périmé : la piste a changé avant la fin du décodage.
 let resolveOldTrace;
 controlledDecodes.push(new Promise(resolve => { resolveOldTrace = resolve; }));
 await pLocal.loadLocalFile(localMockFile);
 await new Promise(resolve => setImmediate(resolve));
 pLocal._getAudioElement()._emit('loadedmetadata');
 await new Promise(resolve => setImmediate(resolve));
 await pLocal.loadLocalFile(localMockFile);
 assert('la forme d’onde est effacée au changement de source', waveforms.B === null);
 pLocal._getAudioElement()._emit('loadedmetadata');
 await new Promise(resolve => setImmediate(resolve));
 const currentTrace = waveforms.B;
 resolveOldTrace(new Float32Array(600).fill(0.9));
 await new Promise(resolve => setImmediate(resolve));
 assert('un décodage périmé ne restaure pas l’ancienne forme d’onde',
   currentTrace instanceof Float32Array && waveforms.B === currentTrace);

 const calls = [];
 window.AudioEngine.loadDeckBufferFromBlob = () => Promise.resolve(null);
 streamImpl = () => { throw new Error('Le parcours SoundCloud ne doit pas appeler Piped'); };
 fetchImpl = async (url, opts) => {
   calls.push([url, opts.headers.Range]);
   await new Promise(resolve => setTimeout(resolve, 340));
   return { ok: false, status: 422, json: async () => ({ code: 'preview-only', error: 'Extrait seulement.' }) };
 };
 await p.cueVideoById('88335161', 'soundcloud');
 assert('SoundCloud utilise le relais Range local sans polling YouTube', JSON.stringify(calls) === JSON.stringify([['/api/audio/88335161?src=sc', 'bytes=0-']]));
 assert('SoundCloud conserve le code métier du serveur', errors.at(-1)?.code === 'preview-only' && errors.at(-1)?.message === 'Extrait seulement.');
 assert('La source du deck reste SoundCloud', window.state.sourceKind.A === 'soundcloud');
 p.dispose(); assert('dispose marque le player',p._getState().disposed===true);
 pLocal.dispose();
 console.log(`AudioPlayer: ${pass} pass / ${fail} fail`); process.exit(fail?1:0);
})().catch(e=>{console.error(e);process.exit(1)});
