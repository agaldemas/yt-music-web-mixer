/* English summary: Verify the SoundCloud widget wrapper matches the shared player interface. */
'use strict';
/* test_soundcloud_player.js — wrapper SoundCloud Widget (SDK simulé)
 *
 * Vérifie le contrat d'interface partagé avec YTWrapper / AudioPlayer :
 * chargement du SDK une seule fois, iframe créée à la première piste puis
 * réutilisée via widget.load(), single_active=false partout, conversions
 * ms ↔ s, cache position/durée, états publiés, ignore des callbacks périmés.
 */
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');

let scripts = 0;
const iframes = [];

function makeContainer() {
  return {
    innerHTML: '',
    children: [],
    appendChild(el) { this.children.push(el); el.parentNode = this; },
    removeChild(el) { el.parentNode = null; this.children = this.children.filter((c) => c !== el); },
  };
}

function makeIframe() {
  const el = {
    tagName: 'IFRAME', className: '', title: '', src: '', attrs: {},
    parentNode: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    removeAttribute(k) { delete this.attrs[k]; if (k === 'src') this.src = ''; },
  };
  iframes.push(el);
  return el;
}

const widgets = [];
function makeWidget() {
  const handlers = {};
  const calls = { play: 0, pause: 0, seekTo: [], setVolume: [], load: [], unbind: [] };
  const w = {
    calls,
    handlers,
    bind(name, fn) { (handlers[name] = handlers[name] || []).push(fn); },
    unbind(name) { calls.unbind.push(name); delete handlers[name]; },
    emit(name, data) { (handlers[name] || []).slice().forEach((fn) => fn(data)); },
    play() { calls.play += 1; },
    pause() { calls.pause += 1; },
    seekTo(ms) { calls.seekTo.push(ms); },
    setVolume(v) { calls.setVolume.push(v); },
    load(url, opts) { calls.load.push({ url, opts }); },
    getDuration(cb) { cb(246382); },
    getPosition(cb) { cb(12000); },
  };
  widgets.push(w);
  return w;
}

global.window = {
  location: { protocol: 'http:', origin: 'http://127.0.0.1:5400' },
  YT_CONFIG: { API_LOAD_TIMEOUT_MS: 50 },
};
global.document = {
  createElement(tag) { return tag === 'iframe' ? makeIframe() : { tagName: tag.toUpperCase(), src: '', onload: null, onerror: null }; },
  head: { appendChild() { scripts += 1; } },
  getElementById() { return null; },
};
global.URL = URL;

require(path.join(ROOT, 'js/soundcloud.js'));
const SCW = window.SCWrapper;
assert.ok(SCW, 'SCWrapper exposé');

// 1) SDK déjà présent → aucun script supplémentaire, deux init ne rechargent rien.
const SC = { Widget: function (iframe) { const w = makeWidget(); w.iframe = iframe; return w; } };
SC.Widget.Events = {
  READY: 'ready', PLAY: 'play', PAUSE: 'pause', FINISH: 'finish',
  PLAY_PROGRESS: 'progress', SEEK: 'seek', ERROR: 'error',
};
window.SC = SC;
SCW.init(() => {});
SCW.init(() => {});
assert.strictEqual(scripts, 0, 'SDK déjà chargé : aucun script ajouté');

// 2) Construction : pas d'iframe avant la première piste.
const states = [];
const errors = [];
let readyCount = 0;
const container = makeContainer();
const player = SCW.createPlayer(container, {
  color: '#ec4899',
  onReady() { readyCount += 1; },
  onStateChange(e) { states.push(e.data); },
  onError(e) { errors.push(e); },
});
assert.strictEqual(iframes.length, 0, 'aucune iframe avant chargement');

// 3) Chargement d'une piste → iframe + widget, embed URL conforme.
player.loadVideoById('88335161');
assert.strictEqual(iframes.length, 1, 'une iframe créée à la première piste');
const f = iframes[0];
assert.ok(f.src.startsWith('https://w.soundcloud.com/player/?url='), 'URL du widget');
assert.ok(f.src.includes(encodeURIComponent('https://api.soundcloud.com/tracks/88335161')), 'piste encodée');
assert.ok(f.src.includes('single_active=false'), 'single_active=false dans l’embed');
assert.ok(f.src.includes('auto_play=false'), 'auto_play=false dans l’embed');
assert.ok(f.src.includes(encodeURIComponent('#ec4899')), 'couleur de voie');
assert.strictEqual(f.attrs.allow, 'autoplay; encrypted-media');
assert.strictEqual(states[states.length - 1], SCW.STATE.UNSTARTED, 'état initial UNSTARTED');

// 4) READY → CUED, durée/position en secondes, reprise de la lecture demandée.
const w = widgets[0];
assert.strictEqual(w.iframe, f);
w.emit('ready');
assert.strictEqual(states[states.length - 1], SCW.STATE.CUED, 'READY → CUED');
assert.strictEqual(readyCount, 1, 'onReady appelé');
assert.strictEqual(player.getDuration(), 246.382, 'durée ms → s');
assert.strictEqual(player.getCurrentTime(), 12, 'position ms → s');
assert.strictEqual(w.calls.play, 1, 'lecture demandée relancée au READY');

// 5) États publiés.
w.emit('play'); assert.strictEqual(player.getPlayerState(), SCW.STATE.PLAYING);
w.emit('pause'); assert.strictEqual(player.getPlayerState(), SCW.STATE.PAUSED);
w.emit('progress', { currentPosition: 45000, relativePosition: 0.18 });
assert.strictEqual(player.getDuration(), 246.382, 'la progression relative ne remplace pas la durée');
assert.strictEqual(player.getCurrentTime(), 45, 'PLAY_PROGRESS met à jour la position');
w.emit('seek', { currentPosition: 90000 });
assert.strictEqual(player.getCurrentTime(), 90, 'SEEK met à jour la position');

// 6) seekTo en millisecondes, volumes bornés, mute/unmute.
player.seekTo(30.5);
assert.deepStrictEqual(w.calls.seekTo, [30500], 'seekTo converti en ms');
assert.strictEqual(w.calls.setVolume.at(-1), 0, 'le widget démarre muet');
player.setVolume(55);
assert.strictEqual(w.calls.setVolume.at(-1), 0, 'le mixer ne lève pas le mute');
player.unMute();
assert.strictEqual(w.calls.setVolume[w.calls.setVolume.length - 1], 55);
player.setVolume(1000);
assert.strictEqual(w.calls.setVolume[w.calls.setVolume.length - 1], 100, 'volume borné à 100');
player.mute();
assert.strictEqual(w.calls.setVolume[w.calls.setVolume.length - 1], 0, 'mute → 0');
player.unMute();
assert.strictEqual(w.calls.setVolume[w.calls.setVolume.length - 1], 100, 'unMute → volume mémorisé');
player.setVolume(-5);
assert.strictEqual(w.calls.setVolume[w.calls.setVolume.length - 1], 0, 'volume borné à 0');

// 7) Deuxième piste → widget.load(), pas de nouvelle iframe.
player.loadVideoById('340009161');
assert.strictEqual(iframes.length, 1, 'iframe réutilisée');
assert.strictEqual(w.calls.load.length, 1, 'widget.load appelé');
assert.strictEqual(w.calls.load[0].url, 'https://api.soundcloud.com/tracks/340009161');
assert.strictEqual(w.calls.load[0].opts.single_active, false, 'single_active=false aussi sur load()');
assert.strictEqual(w.calls.load[0].opts.auto_play, false, 'auto_play reste désactivé');
player.cueVideoById('688089022');
w.emit('progress', { currentPosition: 99000 });
assert.strictEqual(player.getCurrentTime(), 0, 'progression ancienne ignorée');
w.calls.load[0].opts.callback();
assert.strictEqual(readyCount, 1, 'chargement remplacé ignoré');
assert.strictEqual(w.calls.load[1].opts.auto_play, false, 'cueVideoById → auto_play=false');
w.calls.load[1].opts.callback();
assert.strictEqual(readyCount, 2, 'seul le nouveau chargement est confirmé');

// 8) FINISH → ENDED avec position = durée.
w.emit('finish');
assert.strictEqual(player.getPlayerState(), SCW.STATE.ENDED);
assert.strictEqual(player.getCurrentTime(), player.getDuration());

// 9) Piste invalide refusée sans toucher au widget.
const before = w.calls.load.length;
player.loadVideoById('https://example.com/fake');
assert.strictEqual(w.calls.load.length, before, 'URL non SoundCloud refusée');
assert.strictEqual(errors[errors.length - 1].code, 'invalid-track');
assert.strictEqual(SCW.buildTrackUrl('https://soundcloud.com/a/b'), 'https://soundcloud.com/a/b');

// 10) dispose : unbind de tous les événements, iframe retirée, callbacks ignorés.
const positionBefore = player.getCurrentTime();
player.dispose();
assert.ok(w.calls.unbind.includes('ready') && w.calls.unbind.includes('progress'), 'écouteurs retirés');
assert.strictEqual(container.children.length, 0, 'iframe retirée du DOM');
assert.strictEqual(player.getPlayerState(), SCW.STATE.UNSTARTED, 'état neutre après dispose');
assert.strictEqual(player.getCurrentTime(), positionBefore, 'position figée après dispose');
w.handlers && w.handlers.play && w.emit('play');
assert.strictEqual(player.getPlayerState(), SCW.STATE.UNSTARTED, 'callbacks ignorés après dispose');

// 11) Pas de SDK → chargement différé, aucun crash.
delete window.SC;
const pendingContainer = makeContainer();
let sdkErrors = 0;
const pending = SCW.createPlayer(pendingContainer, { onError() { sdkErrors += 1; } });
pending.loadVideoById('88335161');
assert.strictEqual(pendingContainer.children.length, 0, 'pas d’iframe sans SDK');
assert.strictEqual(sdkErrors, 0, 'chargement mis en file, pas d’erreur immédiate');
setTimeout(() => assert.strictEqual(sdkErrors, 1, 'timeout SDK signalé une seule fois'), 80);
assert.strictEqual(scripts, 1, 'un seul script demandé');

console.log('SCWrapper: interface, unités, états, single_active et dispose validés.');