/* English summary: Create the shared Web Audio graph and apply crossfade, EQ, filter, and master-volume processing. */
/* audio-engine.js — moteur Web Audio API partagé (crossfade DSP)
 *
 * Module pur vanilla. Expose window.AudioEngine avec :
 *   - init()                            : crée l'AudioContext (lazy, idempotent)
 *   - resume()                          : débloque l'autoplay (geste utilisateur)
 *   - createDeckChain(deckId, audioEl)  : construit le graphe pour une voie
 *   - destroyDeckChain(deckId)          : teardown propre (changement de vidéo)
 *   - applyCrossfade(p)                 : 0..1 → equal-power sur les deckGain
 *   - applyMasterVolume(v)              : 0..100 → gain master (multiplicatif)
 *   - setEQ(deck, band, gainDb)         : low/mid/high (-12..+12 dB)
 *   - setDeckTrim(deck, gainDb)         : gain de voie (±10 dB, avant crossfade)
 *   - setDjFilter(deck, position)       : -1..+1 (lowpass ↔ bypass ↔ highpass)
 *   - setPitch(deck, pitchPct)          : -8..+8 % → audioEl.playbackRate (tempo)
 *   - getPitch(deck)                    : pitch courant en % (0 = vitesse native)
 *   - resetPitch(deck)                  : remet le tempo à 0 % (playbackRate = 1)
 *   - getAnalyser(deck)                 : AnalyserNode par voie (visualizer)
 *   - getMasterAnalyser()               : AnalyserNode global (master spectrum)
 *   - decodeDeckBuffer(deckId, url)     : fetch + decodeAudioData → AudioBuffer
 *                                         en mémoire (scratch, Approche C hybride)
 *   - engageScratch(deckId)             : bascule la source vers AudioBufferSourceNode
 *   - disengageScratch(deckId, posSec)  : rebascule vers MediaElementSource,
 *                                         remet audio.currentTime à posSec
 *   - setScratchRate(deckId, rate)      : playbackRate du scratch (peut être < 0)
 *   - seekScratch(deckId, sec)          : recrée l'AudioBufferSourceNode à sec
 *   - isScratchEngaged(deckId)          : true si le scratch est actif
 *   - getDeckBuffer(deckId)             : AudioBuffer du deck (ou null)
 *   - clearDeckBuffer(deckId)           : libère le buffer (changement de morceau)
 *
 * Graphe par voie :
 *   source → sourceMuteGain → scratchGain → lowShelf → midPeak → highShelf → djFilter ─┬→ deckTrim → deckGain → masterGain
 *                                                                                       │                        → masterAnalyser → ctx.destination
 *                                                                                       └→ analyser (tap pre-fader, visualiseur de voie)
 *
 * `sourceMuteGain` : GainNode (gain=1 par défaut) servant de VRAI point de
 * coupure du MediaElementSource, à la place d'un `disconnect()` violent.
 * Bug Chrome snap-back : quand on déconnecte brutalement le MES pendant un
 * scratch, son buffer interne (~800 ms de samples) reste en mémoire et est
 * rejoué d'un coup au prochain `connect()` — la lecture redémarre depuis
 * l'ancienne position. Solution : on ne déconnecte PLUS le MES, on met juste
 * sourceMuteGain.gain=0 pendant toute la durée du scratch (le MES continue
 * de jouer en silence, son buffer se vide). Au disengage, on garde le
 * sourceMuteGain à 0 pendant ~800 ms (drain du buffer stale) PUIS on seek
 * sur l'<audio> (qui continue de jouer en silence) → le seek est honoré
 * par le moteur — on remonte sourceMuteGain à 1, l'audio reprend à la
 * position finale, sans snap-back.
 *
 * `scratchGain` est un GainNode intermédiaire (gain=1 en mode normal) servant
 * de point d'entrée commun à la chaîne EQ. En mode scratch, on y branche un
 * AudioBufferSourceNode à la place du MediaElementSource : on déconnecte ce
 * dernier de scratchGain et on connecte le buffer source. Au relâchement, on
 * fait l'inverse. Le ducking (~10-30 ms) au point de bascule évite le clic.
 *
 * Le visualiseur de voie tapote AVANT le deckTrim/deckGain : il reste actif
 * même si le crossfader coupe la voie (deckGain ≈ 0) ou si le gain de voie
 * est baissé. Le masterAnalyser, lui, est post-masterGain et reflète le
 * mix de sortie effectif.
 *
 * Conventions : see search.js / piped-streams.js (camelCase, IIFE, window.X).
 */

(function () {
  // ===== Constantes DSP =====
  //
  // Plages/paramètres typiques console DJ. Documentés ici (et plus tard
  // exportés via window.YT_CONFIG si besoin) — l'audio-engine ne dépend pas
  // de config.js pour pouvoir être testé en isolation.
  const EQ_FREQ_LOW = 200;       // Hz (crossover graves/mediums)
  const EQ_FREQ_MID = 1000;      // Hz (centre peaking)
  const EQ_FREQ_HIGH = 4000;     // Hz (crossover mediums/aigus)
  const EQ_MID_Q = 1.0;          // facteur de qualité peaking
  const EQ_RANGE_DB = 12;        // ±12 dB par bande

  // Filtre DJ : plage de fréquences balayée par le knob
  const DJ_FILTER_LP_MAX = 200;       // position -1 → freq = 200 Hz (lowpass très fermé)
  const DJ_FILTER_LP_BYPASS = 20000;  // position 0  → freq = 20 kHz (transparent)
  const DJ_FILTER_HP_MIN = 20;        // position 0  → freq = 20 Hz (transparent)
  const DJ_FILTER_HP_MAX = 5000;      // position +1 → freq = 5 kHz (highpass très ouvert)

  // Ramping : timeConstant pour setTargetAtTime. 15ms = compromis naturel/
  // réactivité, comparable à un fader physique qui amortit légèrement.
  const RAMP_TC = 0.015;

  // Scratch (phase 11) — constantes. Le scratch hybride bascule la source
  // entre le MediaElementAudioSourceNode (streaming normal) et un
  // AudioBufferSourceNode (vrai scratch bidirectionnel, pitch variable).
  //   - DUCK_TC : timeConstant du ducking au moment du swap de source
  //     (~15 ms). On ramp le scratchGain à ~0, on swap, puis on remonte.
  //     Évite le clic audible lié à la reconnexion d'un nœud source.
  //   - DUCK_HOLD_MS : durée où le gain reste proche de 0 pendant le swap.
  //   - SCRATCH_MAX_RATE : borne du playbackRate du scratch (avant/arrière).
  const DUCK_TC = 0.012;
  const DUCK_HOLD_MS = 16;
  const SCRATCH_MAX_RATE = 3;

  // ===== État interne =====

  let ctx = null;                  // AudioContext unique
  let masterGain = null;           // GainNode master partagé entre voies
  let masterAnalyser = null;       // AnalyserNode post-master (spectre global)
  const chains = Object.create(null); // { A: { ...nodes }, B: { ... } }
  let crossfadeP = 0.5;            // 0..1 mémorisé pour applyCrossfade idempotent

  // ===== Voice-Over (micro) =====
  // Capture micro via getUserMedia. Routage parallèle au masterGain vers le
  // masterAnalyser, avec son propre gainNode pour doser musique ↔ voix.
  // p=0 → 100% musique, 0% micro ; p=1 → 0% musique, 100% micro.
  // Phase 2 : chaîne FX voix (pitch + distortion optionnels) insérée entre
  // la source micro et micGain.
  let micStream = null;
  let micSource = null;
  let micGain = null;              // gainNode pour balance micro vs musique
  let musicDuckGain = null;        // gainNode sur le bus musique (ducking)
  // Chaîne FX voix (créée paresseusement dans startVoiceOver)
  let micPitch = null;             // BiquadFilter allpass + playbackRate pour décaler le pitch
  let micDistortion = null;        // WaveShaperNode pour l'effet radio/Dalek
  let voiceOverActive = false;
  let voiceOverBalance = 0.5;      // 0..1 mémorisé (0.5 par défaut)
  let voiceEffect = 'off';         // 'off' | 'pitch' | 'distortion' | 'both'
  let voicePitchSemitones = 0;     // -12..+12, défaut 0
  let voiceDistortionAmount = 0.5; // 0..1, défaut 0.5
  const VOICE_TC = 0.015;          // ramping identique au crossfade A↔B

  // ===== Init / Resume =====

  // Crée l'AudioContext si pas déjà fait. Appelé automatiquement par
  // createDeckChain et resume(). Idempotent.
  function init() {
    if (ctx) return ctx;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) {
      throw new Error('Web Audio API non supportée par ce navigateur');
    }
    ctx = new Ctor();

    // masterGain : un seul no partagé entre les 2 voies. C'est ici qu'on
    // applique le volume master (multiplicatif sur les deux deckGain).
    masterGain = ctx.createGain();
    masterGain.gain.value = 1.0;

    // masterAnalyser : placé APRÈS le masterGain (cf. spec section 2) pour
    // pouvoir visualiser ce que l'utilisateur entend vraiment (master mix).
    masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 2048;
    masterAnalyser.smoothingTimeConstant = 0.8;

    // masterGain → masterAnalyser → destination
    masterGain.connect(masterAnalyser);
    masterAnalyser.connect(ctx.destination);

    return ctx;
  }

  // Débloque l'audio après un geste utilisateur (politique autoplay). À
  // appeler depuis le premier play() / click sur play.
  async function resume() {
    if (!ctx) init();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    return ctx.state;
  }

  function getContext() {
    return ctx;
  }

  // ===== Création du graphe par voie =====

  // Crée toute la chaîne audio pour une voie (deckId = 'A' ou 'B'). Branche
  // l'élément <audio> (audioEl) dans Web Audio via MediaElementAudioSourceNode.
  //
  // ⚠️ Contrainte Web Audio API : un élément <audio> ne peut être connecté
  // qu'UNE SEULE FOIS à un MediaElementAudioSourceNode. Si on appelle
  // createDeckChain deux fois pour le même deckId, le 2e appel throw.
  // Pour changer de vidéo : NE PAS recréer la chaîne, changer `audioEl.src`.
  // Pour détruire une voie : destroyDeckChain(deckId).
  function createDeckChain(deckId, audioEl) {
    if (!audioEl || (!(audioEl instanceof HTMLAudioElement) && !audioEl.addEventListener)) {
      throw new Error('createDeckChain: audioEl doit être un élément <audio>');
    }
    if (chains[deckId]) {
      throw new Error('createDeckChain: deck "' + deckId + '" a déjà une chaîne active. '
        + 'Appeler destroyDeckChain() d\'abord.');
    }
    if (!ctx) init();

    // Source (entrée du graphe depuis l'<audio>)
    const source = ctx.createMediaElementSource(audioEl);

    // Source mute gain : VRAI point de coupure du MES (pas de disconnect
    // violent). gain=1 en mode normal ; mis à 0 pendant le scratch et le
    // drain post-disengage (voir doc en-tête du fichier).
    const sourceMuteGain = ctx.createGain();
    sourceMuteGain.gain.value = 1.0;

    // Scratch gain : point d'entrée commun de la chaîne EQ. En mode normal
    // (streaming), le MediaElementSource s'y connecte. En mode scratch, on
    // le déconnecte et on y branche un AudioBufferSourceNode. gain=1 par
    // défaut ; ducking temporaire au moment du swap (cf. engage/disengage).
    const scratchGain = ctx.createGain();
    scratchGain.gain.value = 1.0;

    // EQ 3 bandes
    const lowShelf = ctx.createBiquadFilter();
    lowShelf.type = 'lowshelf';
    lowShelf.frequency.value = EQ_FREQ_LOW;
    lowShelf.gain.value = 0;

    const midPeak = ctx.createBiquadFilter();
    midPeak.type = 'peaking';
    midPeak.frequency.value = EQ_FREQ_MID;
    midPeak.Q.value = EQ_MID_Q;
    midPeak.gain.value = 0;

    const highShelf = ctx.createBiquadFilter();
    highShelf.type = 'highshelf';
    highShelf.frequency.value = EQ_FREQ_HIGH;
    highShelf.gain.value = 0;

    // Filtre DJ : type dynamique selon position. Démarre en bypass (allpass).
    const djFilter = ctx.createBiquadFilter();
    djFilter.type = 'allpass';
    djFilter.frequency.value = DJ_FILTER_LP_BYPASS;
    djFilter.Q.value = 0.707; // Q par défaut raisonnable

    // Gain du crossfade (deckGain). Part à 0.5 (centre) pour ne pas avoir
    // de silence au boot si l'utilisateur appuie play avant d'avoir touché
    // le crossfader.
    const deckGain = ctx.createGain();
    deckGain.gain.value = 0.5;

    // Mute indépendant du crossfader et du volume natif de l'élément audio.
    const muteGain = ctx.createGain();
    muteGain.gain.value = 1.0;

    // Trim de voie (gain individuel, 16.6). Placé AVANT le deckGain pour
    // ne pas interférer avec le crossfader : il compense le volume entre les
    // deux voies (0 dB = neutre, ~+2 dB par cran). Rampping identique.
    const deckTrim = ctx.createGain();
    deckTrim.gain.value = 1.0;

    // Analyser pour visualisation par voie (spectre + waveform)
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.8;

    // Connexion : source → sourceMuteGain → scratchGain → EQ → djFilter, puis split pre-fader.
    //   - Une branche → deckTrim → deckGain → masterGain (chemin audio : trim de
    //     voie puis niveau crossfade).
    //   - Une branche → analyser (tap PRE-trim/PRE-fader : visualise le flux en
    //     lecture, indépendamment du trim/deckGain/crossfader). Ainsi le
    //     visualiseur d'une voie reste actif même si son crossfade est à 0.
    // sourceMuteGain = point de coupure doux (gain=0 = mute silencieux, sans
    // disconnect violent du MES qui causerait le snap-back).
    // scratchGain sert de pivot : en mode scratch, on y branche un
    // AudioBufferSourceNode à la place du MediaElementSource.
    source.connect(sourceMuteGain);
    sourceMuteGain.connect(scratchGain);
    scratchGain.connect(lowShelf);
    lowShelf.connect(midPeak);
    midPeak.connect(highShelf);
    highShelf.connect(djFilter);

    // Branche audio (trim de voie → niveau dépendant du crossfader + master).
    djFilter.connect(deckTrim);
    deckTrim.connect(muteGain);
    muteGain.connect(deckGain);
    deckGain.connect(masterGain);

    // Tap pre-fader : l'analyser voit le signal post-EQ/filtre mais AVANT
    // le deckGain. Insensible au crossfade et au volume master.
    djFilter.connect(analyser);

    chains[deckId] = {
      audioEl: audioEl,
      source: source,
      sourceMuteGain: sourceMuteGain,
      scratchGain: scratchGain,
      scratchEngaged: false,
      scratchBuffer: null,
      scratchBufferGeneration: 0,
      scratchNode: null,
      scratchOffset: 0,
      scratchStartTime: 0,
      scratchSyncRaf: 0,   // handle du requestAnimationFrame de synchro audio↔scratch
      curveEndsAt: 0,      // fin (ctx.currentTime) de la courbe rampCrossfade en cours
      wasPlayingBeforeScratch: false,  // pour le play() au disengage
      lowShelf: lowShelf,
      midPeak: midPeak,
      highShelf: highShelf,
      djFilter: djFilter,
      deckTrim: deckTrim,
      muteGain: muteGain,
      deckGain: deckGain,
      analyser: analyser,
      scratchRate: 0,        // dernier rate POSÉ (pour accumulateOffset en arrière)
    };

    // Si crossfadeP a déjà été réglé avant la création de la chaîne,
    // on l'applique tout de suite pour rester cohérent.
    if (crossfadeP !== 0.5) {
      applyDeckGain(deckId, deckGainFromP(crossfadeP, deckId));
    }

    return chains[deckId];
  }

  // Détruit proprement la chaîne d'une voie. disconnect() tous les nœuds,
  // supprime la référence. À appeler quand on bascule une voie en IFrame ou
  // qu'on veut la nettoyer complètement.
  function destroyDeckChain(deckId) {
    const chain = chains[deckId];
    if (!chain) return false;
    // Si un scratch est en cours, on libère d'abord le nœud scratch.
    try {
      if (chain.scratchNode) {
        chain.scratchNode.onended = null;
        chain.scratchNode.stop();
        chain.scratchNode.disconnect();
      }
    } catch (e) { /* already stopped */ }
    try {
      chain.source.disconnect();
      chain.sourceMuteGain.disconnect();
      chain.scratchGain.disconnect();
      chain.lowShelf.disconnect();
      chain.midPeak.disconnect();
      chain.highShelf.disconnect();
      chain.djFilter.disconnect();
      chain.deckTrim.disconnect();
      chain.muteGain.disconnect();
      chain.deckGain.disconnect();
      chain.analyser.disconnect();
    } catch (e) {
      // disconnect() throw si déjà déconnecté — pas grave, on continue.
    }
    // Libère la mémoire du buffer scratch (important : ~10 Mo/min).
    chain.scratchBuffer = null;
    chain.scratchNode = null;
    chain.scratchEngaged = false;
    delete chains[deckId];
    return true;
  }

  // ===== Crossfade =====

  // Calcule le gain d'une voie pour une position p ∈ [0..1].
  // Equal-power : vA = cos(p·π/2), vB = sin(p·π/2).
  // Convention de l'app : p=0 → full A, p=1 → full B.
  function deckGainFromP(p, deckId) {
    const clamped = Math.max(0, Math.min(1, Number(p) || 0));
    if (deckId === 'A') return Math.cos(clamped * Math.PI / 2);
    if (deckId === 'B') return Math.sin(clamped * Math.PI / 2);
    throw new Error('deckId inconnu : ' + deckId);
  }

  function applyDeckGain(deckId, value) {
    const chain = chains[deckId];
    if (!chain || !ctx) return;
    // Ramping fluide via setTargetAtTime : évite les clics si on drag le
    // crossfader rapidement. timeConstant=0.015s → ~50ms de transition.
    const param = chain.deckGain.gain;
    // Une courbe de rampCrossfade encore en cours interdit tout
    // setTargetAtTime qui la chevaucherait (NotSupportedError). Le fondu
    // programmé se termine souvent à quelques ms de ce recalage : on coupe
    // la courbe en gardant la valeur atteinte, puis on repart en ramping.
    if (chain.curveEndsAt && ctx.currentTime < chain.curveEndsAt) {
      cancelCurve(param, ctx.currentTime);
      chain.curveEndsAt = 0;
    }
    try {
      param.setTargetAtTime(value, ctx.currentTime, RAMP_TC);
    } catch (e) {
      // Filet : courbe planifiée par un autre chemin que rampCrossfade.
      cancelCurve(param, ctx.currentTime);
      chain.curveEndsAt = 0;
      try { param.setTargetAtTime(value, ctx.currentTime, RAMP_TC); } catch (_) { /* ignore */ }
    }
  }

  // Interrompt la courbe (setValueCurveAtTime) d'un AudioParam en conservant
  // la valeur courante : cancelAndHoldAtTime quand il existe, sinon purge
  // complète des événements planifiés.
  function cancelCurve(param, at) {
    if (typeof param.cancelAndHoldAtTime === 'function') {
      try { param.cancelAndHoldAtTime(at); return; } catch (_) { /* ignore */ }
    }
    try { param.cancelScheduledValues(0); } catch (_) { /* ignore */ }
  }

  // Applique un crossfade à p ∈ [0..1]. 0 = full A, 1 = full B.
  // Met à jour immédiatement la valeur des deux deckGain (avec ramping).
  function applyCrossfade(p) {
    crossfadeP = Math.max(0, Math.min(1, Number(p) || 0));
    if (!ctx) return;
    if (chains.A) applyDeckGain('A', deckGainFromP(crossfadeP, 'A'));
    if (chains.B) applyDeckGain('B', deckGainFromP(crossfadeP, 'B'));
  }

  // Crossfade programmé sur `seconds` (mix automatique de la playlist) :
  // courbe equal-power échantillonnée, écrite directement dans les deux
  // deckGain. À utiliser AU LIEU de applyCrossfade pendant un fondu : un
  // setTargetAtTime en cours serait écrasé par la courbe, et inversement.
  function rampCrossfade(toP, seconds) {
    const target = Math.max(0, Math.min(1, Number(toP) || 0));
    const dur = Number(seconds);
    if (!ctx || !(dur > 0)) {
      applyCrossfade(target);
      return target;
    }
    const from = crossfadeP;
    const POINTS = 64;
    const now = ctx.currentTime;
    ['A', 'B'].forEach(function (deckId) {
      const chain = chains[deckId];
      if (!chain) return;
      const param = chain.deckGain.gain;
      const curve = new Float32Array(POINTS);
      for (let i = 0; i < POINTS; i += 1) {
        const p = from + (target - from) * (i / (POINTS - 1));
        curve[i] = deckGainFromP(p, deckId);
      }
      try { param.cancelScheduledValues(now); } catch (_) { /* ignore */ }
      // Ancre la valeur de départ : sans ça un setTargetAtTime lancé plus tôt
      // reste planifié et la courbe qui suit produit une discontinuité.
      try { param.setValueAtTime(curve[0], now); } catch (_) { /* ignore */ }
      chain.curveEndsAt = now + dur;
      try {
        param.setValueCurveAtTime(curve, now, dur);
      } catch (_) {
        // Repli sans courbe : rampe linéaire vers le gain d'arrivée.
        try { param.linearRampToValueAtTime(curve[curve.length - 1], now + dur); } catch (_) { /* ignore */ }
      }
    });
    crossfadeP = target;
    return target;
  }

  // ===== Master volume =====

  // Applique le volume master v ∈ [0..100]. Multiplicatif (gain = v/100).
  function applyMasterVolume(v) {
    if (!ctx) return;
    const value = Math.max(0, Math.min(1, (Number(v) || 0) / 100));
    masterGain.gain.setTargetAtTime(value, ctx.currentTime, RAMP_TC);
  }

  // ===== EQ 3 bandes =====

  // band = 'low' | 'mid' | 'high'
  // gainDb ∈ [-12..+12] (clampé). Ramping court pour éviter clics.
  function setEQ(deckId, band, gainDb) {
    const chain = chains[deckId];
    if (!chain || !ctx) return;
    const clamped = Math.max(-EQ_RANGE_DB, Math.min(EQ_RANGE_DB, Number(gainDb) || 0));
    const node = band === 'low' ? chain.lowShelf
      : band === 'mid' ? chain.midPeak
      : band === 'high' ? chain.highShelf
      : null;
    if (!node) throw new Error('setEQ: band inconnue "' + band + '"');
    node.gain.setTargetAtTime(clamped, ctx.currentTime, RAMP_TC);
  }

  // ===== Trim de voie (gain individuel, 16.6) =====
  //
  // gainDb en dB autour de 0 (0 = neutre). On clamp ±EQ_RANGE_DB (12) comme
  // garde-fou, mais l'UI expose ±10 dB. Converti en amplitude linéaire puis
  // ramping court (RAMP_TC) — même douceur que l'EQ, pas de clic au drag.
  // Agit sur deckTrim, placé AVANT deckGain : indépendant du crossfader.
  function setDeckTrim(deckId, gainDb) {
    const chain = chains[deckId];
    if (!chain || !ctx) return;
    const clamped = Math.max(-EQ_RANGE_DB, Math.min(EQ_RANGE_DB, Number(gainDb) || 0));
    const linear = Math.pow(10, clamped / 20);
    chain.deckTrim.gain.setTargetAtTime(linear, ctx.currentTime, RAMP_TC);
  }

  function setMuted(deckId, muted) {
    const chain = chains[deckId];
    if (!chain || !ctx) return;
    chain.muteGain.gain.setTargetAtTime(muted ? 0 : 1, ctx.currentTime, RAMP_TC);
  }

  // Fondu d'une seule voie, hors crossfader : sert au changement de piste
  // d'une compilation, qui se joue sur la voie qui porte déjà le fichier.
  // Rampe le gain de muteGain (gain dédié, 1 = audible) sur `seconds` et
  // résout à la fin du fondu. `to` = 0 coupe, `to` = valeur d'origine remet.
  function fadeDeck(deckId, to, seconds) {
    const chain = chains[deckId];
    const target = Math.max(0, Math.min(1, Number(to)));
    if (!chain || !ctx) return Promise.resolve(target);
    const dur = Math.max(0, Number(seconds) || 0);
    const param = chain.muteGain.gain;
    const now = ctx.currentTime;
    try { param.cancelScheduledValues(now); } catch (_) { /* ignore */ }
    try { param.setValueAtTime(param.value, now); } catch (_) { /* ignore */ }
    if (!(dur > 0)) {
      try { param.setValueAtTime(target, now); } catch (_) { /* ignore */ }
      return Promise.resolve(target);
    }
    try { param.linearRampToValueAtTime(target, now + dur); } catch (_) { /* ignore */ }
    return new Promise(function (resolve) {
      window.setTimeout(function () { resolve(target); }, dur * 1000);
    });
  }

  // ===== Pitch / Tempo (phase 7) =====
  //
  // Agit sur audioEl.playbackRate pour le beatmatching. Le pitch est donné
  // en pourcentage (-8..+8 typiquement) : playbackRate = 1 + pitch/100.
  // La préservation de la hauteur (pas d'effet "chipmunk") est posée sur
  // l'élément <audio> dès sa création dans audio-player.js (preservesPitch).
  // Les préfixes moz/webkit sont gérés là-bas — ici on ne fait que la vitesse.
  function setPitch(deckId, pitchPercent) {
    const chain = chains[deckId];
    if (!chain || !chain.audioEl) return;
    const p = Number(pitchPercent) || 0;
    // On clamp conservative via PITCH_RANGE_PERCENT si dispo, sinon ±8%.
    const limit = (window.YT_CONFIG && window.YT_CONFIG.PITCH_RANGE_PERCENT) || 8;
    const clamped = Math.max(-limit, Math.min(limit, p));
    const rate = 1 + clamped / 100;
    // Garde-fou : ne jamais tomber à 0 ou négatif (lecture cassée).
    chain.audioEl.playbackRate = Math.max(0.0625, rate);
  }

  function getPitch(deckId) {
    const chain = chains[deckId];
    if (!chain || !chain.audioEl) return 0;
    const rate = chain.audioEl.playbackRate;
    return isFinite(rate) ? (rate - 1) * 100 : 0;
  }

  function resetPitch(deckId) {
    setPitch(deckId, 0);
  }

  // ===== Filtre DJ (sweep LowPass ↔ Bypass ↔ HighPass) =====

  // position ∈ [-1..+1]
  //   -1 → lowpass très fermé (200 Hz)
  //    0 → bypass (transparent, allpass à 20 kHz)
  //   +1 → highpass très ouvert (5 kHz)
  function setDjFilter(deckId, position) {
    const chain = chains[deckId];
    if (!chain || !ctx) return;
    const pos = Math.max(-1, Math.min(1, Number(position) || 0));
    const node = chain.djFilter;

    if (pos < 0) {
      // Lowpass : position [-1..0] → freq [200..20000 Hz] (log scale)
      // pos=0 → freq=20000 (transparent), pos=-1 → freq=200 (très fermé).
      // On interpole en domaine log pour une sensation régulière du knob :
      // freq = exp(maxLog - t * (maxLog - minLog)) avec t=-pos ∈ [0..1].
      const t = -pos; // 0..1
      const minLog = Math.log(DJ_FILTER_LP_MAX);    // log(200)
      const maxLog = Math.log(DJ_FILTER_LP_BYPASS); // log(20000)
      const freq = Math.exp(maxLog + t * (minLog - maxLog));
      node.type = 'lowpass';
      node.frequency.setTargetAtTime(freq, ctx.currentTime, RAMP_TC);
    } else if (pos > 0) {
      // Highpass : position [0..+1] → freq [20..5000 Hz]
      // pos=0 → freq=20 (transparent), pos=+1 → freq=5000 (très ouvert).
      const t = pos; // 0..1
      const minLog = Math.log(DJ_FILTER_HP_MIN);  // log(20)
      const maxLog = Math.log(DJ_FILTER_HP_MAX);  // log(5000)
      const freq = Math.exp(minLog + t * (maxLog - minLog));
      node.type = 'highpass';
      node.frequency.setTargetAtTime(freq, ctx.currentTime, RAMP_TC);
    } else {
      // Bypass : allpass (transparent) — on laisse lowpass à 20 kHz pour
      // éviter de changer le type inutilement (et garder la résonance neutre).
      node.type = 'lowpass';
      node.frequency.setTargetAtTime(DJ_FILTER_LP_BYPASS, ctx.currentTime, RAMP_TC);
    }
  }

  // ===== Scratch / platine vinyle (phase 11) — Approche C hybride =====
  //
  // Mode normal : MediaElementAudioSourceNode (streaming, économique).
  // Mode scratch : AudioBufferSourceNode (PCM en mémoire, lecture avant/
  // arrière, pitch variable — le vrai son de scratch). On bascule l'un par
  // l'autre au moment de l'engage, avec ducking pour éviter le clic.
  //
  // ⚠️ AudioBufferSourceNode est one-shot : un seul start()/stop() par
  // instance. seekScratch() doit donc recréer le nœud (stop → nouveau →
  // connecter → start(0, offset)).
  //
  // ⚠️ Conflit preservesPitch : le beatmatch (setPitch) veut preservesPitch
  // =true, le scratch veut le pitch variable. AudioBufferSourceNode ne
  // préserve JAMAIS le pitch → c'est ce qu'on veut pour le scratch. Les
  // deux modes sont mutuellement exclusifs sur une voix à un instant t.

  // Ducking : ramp scratchGain → ~0, hold, swap de source, remontée → 1.
  // On renvoie une promesse résolue quand le gain est effectivement ~0
  // (safe pour déconnecter/reconnecter sans clic).
  function duckDown(chain) {
    const t = ctx.currentTime;
    chain.scratchGain.gain.setTargetAtTime(0.0001, t, DUCK_TC);
    return new Promise(function (resolve) {
      setTimeout(resolve, DUCK_HOLD_MS + 6);
    });
  }

  function duckUp(chain, target) {
    const t = ctx.currentTime;
    chain.scratchGain.gain.setTargetAtTime(target == null ? 1 : target, t, DUCK_TC);
  }

  // Pré-charge un AudioBuffer pour le scratch. XMLHttpRequest + progress +
  // decodeAudioData. Stocké dans chains[deck].scratchBuffer.
  //
  // ⚠️ On utilise XHR (et pas fetch+arrayBuffer) car res.arrayBuffer() met
  // ~100 s sur 3 Mo via le relais /api/audio — le CDN YouTube throttle la
  // 2e connexion (l'<audio> streame déjà la 1re). XHR avec responseType=
  // 'arraybuffer' + onprogress permet aussi d'afficher la progression.
  //
  // onProgress(fraction 0..1) est appelé pendant le téléchargement.
  function decodeDeckBuffer(deckId, url, onProgress) {
    const chain = chains[deckId];
    if (!ctx) init();
    if (!chain || !url) throw new Error('decodeDeckBuffer: deck ou url manquant');

    return new Promise(function (resolve, reject) {
      var _t0 = performance.now();
      console.debug('%c[scratch:' + deckId + '] decodeDeckBuffer START (XHR) — url='
        + (url.length > 80 ? url.slice(0, 80) + '…' : url), 'color:#e80');

      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      // Range: bytes=0- → force une réponse 206 (pleine vitesse). Sans ce header,
      // le CDN YouTube throttle les downloads complets (200) à ~30 Ko/s — le
      // scratch reste bloqué à ~14% (cf. fetch principal dans audio-player.js).
      // Ce chemin XHR n'est qu'un SECOURS quand le tee échoue ; il doit rester
      // aussi rapide que le fetch principal.
      xhr.setRequestHeader('Range', 'bytes=0-');
      xhr.responseType = 'arraybuffer';

      xhr.onprogress = function (e) {
        if (e.lengthComputable) {
          var pct = (e.loaded / e.total * 100).toFixed(0);
          var mo = (e.loaded / 1024 / 1024).toFixed(1);
          var totalMo = (e.total / 1024 / 1024).toFixed(1);
          console.debug('[scratch:' + deckId + '] download ' + pct + '%  (' + mo + '/' + totalMo + ' Mo)');
          if (typeof onProgress === 'function') onProgress(e.loaded / e.total);
        }
      };

      xhr.onload = function () {
        if (xhr.status !== 200 && xhr.status !== 206) {
          console.error('[scratch:' + deckId + '] XHR HTTP ' + xhr.status);
          reject(new Error('decodeDeckBuffer: HTTP ' + xhr.status));
          return;
        }
        var arr = xhr.response;
        var dlMs = (performance.now() - _t0).toFixed(0);
        console.debug('%c[scratch:' + deckId + '] ← XHR ' + (arr.byteLength / 1024 / 1024).toFixed(2)
          + ' Mo en ' + dlMs + 'ms', 'color:#08e;font-weight:bold');

        console.debug('[scratch:' + deckId + '] → ctx.decodeAudioData('
          + (arr.byteLength / 1024 / 1024).toFixed(2) + ' Mo)…');
        var _tdec = performance.now();
        var isSlice = !!xhr.getResponseHeader('X-Scratch-Start');
        var sliceStart = parseFloat(xhr.getResponseHeader('X-Scratch-Start')) || 0;
        ctx.decodeAudioData(arr).then(function (decoded) {
          var decMs = (performance.now() - _tdec).toFixed(0);
          console.debug('%c[scratch:' + deckId + '] ← decodeAudioData en ' + decMs + 'ms'
            + '  → duration=' + decoded.duration.toFixed(1) + 's'
            + '  channels=' + decoded.numberOfChannels
            + '  sampleRate=' + decoded.sampleRate
            + '  PCM=' + (decoded.length * decoded.numberOfChannels * 4 / 1024 / 1024).toFixed(1) + ' Mo',
            'color:#0a0;font-weight:bold');
          chain.scratchBuffer = decoded;
          chain.scratchBufferSliceOffset = isSlice ? sliceStart : 0;
          console.debug('%c[scratch:' + deckId + '] decodeDeckBuffer TOTAL '
            + (performance.now() - _t0).toFixed(0) + 'ms', 'color:#e80;font-weight:bold');
          resolve(decoded);
        }).catch(function (err) {
          console.error('[scratch:' + deckId + '] decodeAudioData ÉCHEC:', err);
          reject(err);
        });
      };

      xhr.onerror = function () {
        console.error('[scratch:' + deckId + '] XHR réseau erreur');
        reject(new Error('decodeDeckBuffer: erreur réseau (XHR)'));
      };
      xhr.ontimeout = function () {
        console.error('[scratch:' + deckId + '] XHR timeout');
        reject(new Error('decodeDeckBuffer: timeout réseau (XHR)'));
      };

      // Transmission du token X-Local-Token si l'API locale est disponible
      var sendXhr = function () {
        xhr.send();
      };
      if (window.LocalAPI && typeof window.LocalAPI.getToken === 'function') {
        window.LocalAPI.getToken(false).then(function (token) {
          if (token) xhr.setRequestHeader('X-Local-Token', token);
          sendXhr();
        }).catch(function () {
          sendXhr();
        });
      } else {
        sendXhr();
      }
    });
  }

  // Bascule vers le scratch. À l'engage :
  //   1. PAUSE le MES tout de suite (capture currentTime + mémorise wasPlaying).
  //   2. Démarre la synchro continue audio.currentTime ↔ position scratch
  //      (~60 Hz via rAF) — pendant que le MES est en pause, ces seeks sont
  //      gratuits et inaudibles. Ça garantit qu'au release, l'audio est DÉJÀ
  //      à la bonne position → play() direct, pas de snap-back (bug Chrome
  //      où un MES avec buffer stale rejoue l'ancienne position au seek).
  //   3. Déconnecte sourceMuteGain de scratchGain (le MES reste connecté
  //      au sourceMuteGain, mais comme il est en pause, aucun sample ne sort).
  //   4. Crée un AudioBufferSourceNode branché sur scratchGain, démarre à
  //      scratchOffset (= audio.currentTime au moment du pause).
  //   5. Remonte scratchGain → 1.
  //   6. À chaque tick rAF, force audio.currentTime = getScratchPosition().
  async function engageScratch(deckId) {
    const chain = chains[deckId];
    if (!ctx || !chain) throw new Error('engageScratch: deck "' + deckId + '" absent');
    if (chain.scratchEngaged) return;
    if (!chain.scratchBuffer) {
      throw new Error('engageScratch: buffer non décodé (appeler decodeDeckBuffer)');
    }
    console.log('%c[scratch:' + deckId + '] engageScratch: swap source → AudioBufferSourceNode'
      + '  buffer.duration=' + chain.scratchBuffer.duration.toFixed(1) + 's',
      'color:#e80');

    // === NOUVEAU : on PAUSE le MES tout de suite (capture sa position) ===
    // Le MES en pause pendant le scratch = pas de buffer stale qui se vide =
    // pas de snap-back au disengage. La synchro continue maintiendra
    // audio.currentTime sur la position calculée du scratch.
    const audio = chain.audioEl;
    chain.wasPlayingBeforeScratch = !audio.paused;
    const globalOffset = isFinite(audio.currentTime) ? audio.currentTime : 0;
    try { audio.pause(); } catch (e) { /* ignore */ }
    const sliceStart = chain.scratchBufferSliceOffset || 0;
    const localOffset = Math.max(0, Math.min(globalOffset - sliceStart, chain.scratchBuffer.duration));
    chain.scratchOffset = globalOffset;
    chain.scratchLocalOffset = localOffset;

    // Duck rapide sur scratchGain (avant le swap de source) pour éviter
    // le clic de reconnexion. Puis on déconnecte sourceMuteGain de
    // scratchGain (= ferme la porte du MES vers la chaîne EQ). Le MES
    // reste vivant : source → sourceMuteGain (silencieux, son buffer
    // interne se vide).
    await duckDown(chain);
    try { chain.sourceMuteGain.disconnect(); } catch (e) { /* déjà déconnecté */ }

    // Crée le nœud scratch.
    const node = ctx.createBufferSource();
    node.buffer = chain.scratchBuffer;
    node.playbackRate.value = 0; // figé au départ
    node.connect(chain.scratchGain);
    try {
      node.start(0, chain.scratchLocalOffset);
    } catch (e) {
      node.disconnect();
      duckUp(chain, 1);
      throw e;
    }
    chain.scratchNode = node;
    chain.scratchEngaged = true;
    chain.scratchStartTime = ctx.currentTime;

    // Démarre la synchro continue audio.currentTime ↔ position scratch
    // (~60 Hz via rAF). Comme le MES est en pause, ces seeks sont
    // instantanés et inaudibles. Ça garantit qu'au release, l'audio est
    // DÉJÀ à la bonne position → play() direct, pas de snap-back.
    startScratchSync(chain);

    // Remonte le gain (le swap est fait, on peut réentendre le scratch).
    duckUp(chain, 1);

    return {
      offset: chain.scratchOffset,
      wasPlaying: chain.wasPlayingBeforeScratch,
    };
  }

  // Démarre la boucle rAF qui maintient audio.currentTime aligné sur la
  // position calculée du scratch. Pendant que le MES est en pause, ces
  // seeks sont gratuits (le moteur média n'a aucun sample à vider).
  function startScratchSync(chain) {
    stopScratchSync(chain);
    const tick = function () {
      if (!chain.scratchEngaged) return; // disengage a stoppé la boucle
      const audio = chain.audioEl;
      const want = getScratchPositionFromChain(chain);
      if (isFinite(want) && isFinite(audio.currentTime)) {
        // On ne seek que si l'écart est notable (>30 ms) pour ne pas
        // martyriser Chrome avec des seeks à 60 Hz identiques.
        if (Math.abs(audio.currentTime - want) > 0.03) {
          try { audio.currentTime = want; } catch (e) { /* ignore */ }
        }
      }
      chain.scratchSyncRaf = requestAnimationFrame(tick);
    };
    chain.scratchSyncRaf = requestAnimationFrame(tick);
  }

  function stopScratchSync(chain) {
    if (chain.scratchSyncRaf) {
      try { cancelAnimationFrame(chain.scratchSyncRaf); } catch (e) { /* ignore */ }
      chain.scratchSyncRaf = 0;
    }
  }

  // Variante locale de getScratchPosition qui prend chain direct (évite
  // un lookup par deckId à chaque tick rAF).
  function getScratchPositionFromChain(chain) {
    if (!chain || !chain.scratchBuffer) return chain ? chain.scratchOffset : 0;
    if (!chain.scratchEngaged) return chain.scratchOffset;
    const rate = chain.scratchRate || 0;
    const dt = ctx.currentTime - chain.scratchStartTime;
    let pos = chain.scratchOffset + dt * rate;
    const dur = chain.scratchBuffer.duration;
    if (dur > 0) pos = ((pos % dur) + dur) % dur;
    return pos;
  }

  // Rebascule vers le streaming. KISS : audio.pause() → currentTime = target
  // → audio.play() (si wasPlaying). C'est le pattern standard recommandé
  // contre le snap-back Chrome (le MES a un buffer stale interne qui n'est
  // vidé que par pause + seek + play). On utilise sourceMuteGain pour
  // silent-er la transition (~30 ms) et éviter le clic audible.
  //
  // Pourquoi pause + seek + play :
  //   - audio.pause() vide le buffer stale du MES (force le moteur média à
  //     "lâcher" les samples accumulés).
  //   - audio.currentTime = target sur élément paused → seek honoré à
  //     coup sûr (le moteur ne peut pas ignorer le seek).
  //   - audio.play() reprend la lecture à target.
  //   - Pendant la transition (~30 ms), sourceMuteGain maintient le silence.
  function disengageScratch(deckId, posSec, wasPlaying) {
    const chain = chains[deckId];
    if (!ctx || !chain || !chain.scratchEngaged) return;
    const dur = isFinite(chain.audioEl.duration) ? chain.audioEl.duration : 0;
    // posSec est ignoré comme valeur de vérité : audio.currentTime a été
    // maintenu synchro avec le scratch pendant toute la durée via
    // startScratchSync → il est DÉJÀ à la bonne position. On utilise posSec
    // juste pour borner/clamp si fourni.
    const target = Math.max(0, Math.min(Number(posSec) || chain.audioEl.currentTime,
      dur > 0 ? dur : Infinity));
    var audio = chain.audioEl;

    // 1. Stoppe la synchro continue (audio.currentTime figé sur la position
    //    calculée du scratch, qui correspond à `target` à ±30 ms).
    stopScratchSync(chain);

    // 2. MUTE INSTANTANÉ du sourceMuteGain (absorbe la transition).
    try {
      chain.sourceMuteGain.gain.cancelScheduledValues(ctx.currentTime);
      chain.sourceMuteGain.gain.cancelAndHoldAtTime(ctx.currentTime);
      chain.sourceMuteGain.gain.value = 0;
    } catch (e) { /* fallback */ }
    console.log('[scratch:' + deckId + '] disengageScratch: sourceMuteGain.gain=0 IMMÉDIAT (transition silencieuse)');

    // 3. Duck rapide sur scratchGain (le nœud scratch y est encore branché).
    duckDown(chain).then(function () {
      // 4. Stoppe et libère le nœud scratch (one-shot → irréutilisable).
      try {
        if (chain.scratchNode) {
          chain.scratchNode.onended = null;
          chain.scratchNode.stop();
          chain.scratchNode.disconnect();
        }
      } catch (e) { /* déjà stoppé */ }
      chain.scratchNode = null;
      chain.scratchEngaged = false;
      chain.scratchOffset = target;
      chain.scratchStartTime = ctx.currentTime;
      chain.scratchRate = 0;

      // 5. Reconnecte sourceMuteGain → scratchGain (gain reste à 0).
      try { chain.sourceMuteGain.connect(chain.scratchGain); } catch (e) { /* déjà connecté */ }

      // 6. Force un dernier seek à target (la synchro rAF a pu laisser un
      //    petit écart, on veut être EXACT au sample près). L'audio est
      //    déjà en pause (depuis engageScratch) → seek honoré à coup sûr.
      try {
        try { audio.currentTime = target; } catch (e) { /* ignore */ }
      } catch (e) { /* ignore */ }

      // 7. Play si l'audio jouait avant le scratch. Pas de pause préalable
      //    (l'audio est déjà en pause depuis engageScratch). Pas de pattern
      //    pause+seek+play violent : on est déjà à la bonne position.
      if (chain.wasPlayingBeforeScratch) {
        try {
          var pr = audio.play();
          if (pr && typeof pr.then === 'function') {
            pr.catch(function () { /* autoplay rejeté, on ignore */ });
          }
        } catch (e) { /* ignore */ }
      }

      // 8. Remonte sourceMuteGain → 1. ~30 ms de transition silencieuse
      //    (le temps que play() démarre vraiment la lecture).
      setTimeout(function () {
        var c = chains[deckId];
        if (!c) return;
        try {
          c.sourceMuteGain.gain.cancelScheduledValues(ctx.currentTime);
          c.sourceMuteGain.gain.setTargetAtTime(1, ctx.currentTime, DUCK_TC);
        } catch (e) {}
        duckUp(c, 1);
        console.log('[scratch:' + deckId + '] disengageScratch FINAL currentTime='
          + (isFinite(audio.currentTime) ? audio.currentTime.toFixed(2) : '?')
          + 's (target=' + target.toFixed(2) + '  paused=' + audio.paused
          + '  wasPlaying=' + chain.wasPlayingBeforeScratch + ')');
      }, 30);
    });
  }

  // Ajuste le playbackRate du scratch (vitesse + direction). rate=0 fige,
  // rate<0 = lecture arrière (vrai scratch), rate>0 = avant.
  //
  // ⚠️ Avant chaque changement de rate, on ACCUMULE la position réelle
  // avancée depuis le dernier ancrage (scratchOffset += dt × oldRate), puis
  // on re-ancre scratchStartTime = maintenant. On lit oldRate sur la valeur
  // POSÉE (setValueAtTime, instantané) — pas sur un ramp — pour que
  // l'accumulation soit EXACTE sur plusieurs tours (1 tour = SEC_PER_TURN s).
  // Sans accumulation, getScratchPosition ferait totalElapsed × currentRate
  // (faux : le rate change tout le temps) → la position retombait à l'initial.
  function setScratchRate(deckId, rate) {
    const chain = chains[deckId];
    if (!ctx || !chain || !chain.scratchNode) return;
    const t = ctx.currentTime;
    // Accumule la position réelle depuis le dernier ancrage. On utilise le
    // dernier rate POSÉ (chain.scratchRate) — pas .value qui peut être en
    // plein ramp et donnerait une accumulation inexacte (problème multi-tours).
    if (chain.scratchStartTime && chain.scratchBuffer) {
      const oldRate = chain.scratchRate || 0;
      const dt = t - chain.scratchStartTime;
      chain.scratchOffset = chain.scratchOffset + dt * oldRate;
      // Boucle multi-tours : quand on dépasse la fin (plusieurs tours en
      // avant) ou le début (plusieurs tours en arrière), on reboucle
      // modulo la durée du morceau — vraie platine qui n'a pas de "bord".
      const dur = chain.scratchBuffer.duration;
      if (dur > 0) {
        chain.scratchOffset = ((chain.scratchOffset % dur) + dur) % dur;
      } else {
        chain.scratchOffset = 0;
      }
    }
    chain.scratchStartTime = t;
    const r = Math.max(-SCRATCH_MAX_RATE, Math.min(SCRATCH_MAX_RATE, Number(rate) || 0));
    chain.scratchRate = r;
    // setValueAtTime (instantané) : l'accumulation reste exacte. Le lissage
    // est déjà fait côté scratch.js (low-pass SMOOTH) → pas de ramp AudioParam.
    chain.scratchNode.playbackRate.setValueAtTime(r, t);
  }

  // Recrée le nœud scratch à un offset précis (seek scratch). Comme
  // AudioBufferSourceNode est one-shot, on stoppe l'ancien et on en crée
  // un nouveau démarré à `sec`. Utilisé quand l'utilisateur déplace
  // violemment la platine (saut de position).
  function seekScratch(deckId, sec) {
    const chain = chains[deckId];
    if (!ctx || !chain || !chain.scratchEngaged || !chain.scratchBuffer) return;
    const offset = Math.max(0, Math.min(Number(sec) || 0,
      chain.scratchBuffer.duration));
    // Ducking court, swap, remontée — pour éviter le clic du stop/start.
    duckDown(chain).then(function () {
      try {
        if (chain.scratchNode) {
          chain.scratchNode.onended = null;
          chain.scratchNode.stop();
          chain.scratchNode.disconnect();
        }
      } catch (e) { /* déjà stoppé */ }
      const node = ctx.createBufferSource();
      node.buffer = chain.scratchBuffer;
      node.playbackRate.value = 0;
      node.connect(chain.scratchGain);
      try {
        node.start(0, offset);
      } catch (e) {
        node.disconnect();
        duckUp(chain, 1);
        return;
      }
      chain.scratchNode = node;
      chain.scratchOffset = offset;
      chain.scratchStartTime = ctx.currentTime;
      duckUp(chain, 1);
    });
  }

  // Position de lecture courante du scratch (pour affichage et reprise au
  // disengage). scratchOffset est ACCUMULÉ à chaque setScratchRate (vrai
  // delta intégré) ; on ajoute seulement l'avance depuis le dernier ancrage.
  // Au relâchement → disengageScratch reçoit la position réelle, pas l'initiale.
  function getScratchPosition(deckId) {
    const chain = chains[deckId];
    if (!chain || !chain.scratchBuffer) return chain ? chain.scratchOffset : 0;
    if (!chain.scratchEngaged) return chain.scratchOffset;
    // Rate POSÉ (pas .value en plein ramp) pour une position exacte multi-tours.
    const rate = chain.scratchRate || 0;
    const dt = ctx.currentTime - chain.scratchStartTime;
    let pos = chain.scratchOffset + dt * rate;
    const dur = chain.scratchBuffer.duration;
    if (dur > 0) pos = ((pos % dur) + dur) % dur;  // boucle (vraie platine)
    return pos;
  }

  function isScratchEngaged(deckId) {
    return !!(chains[deckId] && chains[deckId].scratchEngaged);
  }

  function getDeckBuffer(deckId) {
    return chains[deckId] ? chains[deckId].scratchBuffer : null;
  }

  // Libère le buffer scratch d'une voie (changement de morceau / mode).
  function clearDeckBuffer(deckId) {
    const chain = chains[deckId];
    if (!chain) return;
    if (chain.scratchEngaged) {
      // Si le scratch est actif, on le désengage proprement avant.
      try { disengageScratch(deckId, chain.scratchOffset, false); } catch (e) {}
    }
    chain.scratchBuffer = null;
    chain.scratchLoadPromise = null; // tee: invalide aussi la promesse de décodage en cours
    chain.scratchBufferGeneration += 1;
  }

  // ===== Tee: décodage du buffer scratch à partir d'un ArrayBuffer déjà téléchargé =====
  //
  // Évite la 2e requête XHR (throttle CDN YouTube). audio-player.js fetch() une
  // seule fois le flux, partage les octets : un Blob pour la lecture (audio.src)
  // et ce tableau pour le scratch via decodeAudioData. Dédupliqué via
  // chain.scratchLoadPromise : si l'utilisateur clique la platine avant la fin
  // du décodage, scratch.js récupère la même promesse (getDeckBufferLoadPromise).
  // Décode un ArrayBuffer déjà téléchargé en AudioBuffer scratch. Pure décodage
  // (pas de dedup ici) : la promesse est enregistrée tôt par audio-player.js via
  // setDeckBufferLoadPromise() DÈS LE DÉBUT du download → ensureBuffer() la trouve
  // pendant le fetch et attend au lieu de relancer un 2e XHR (throttle CDN).
  // decodeAudioData peut neutered son entrée → on passe une copie.
  function loadDeckBufferFromBlob(deckId, arrayBuffer) {
    const chain = chains[deckId];
    if (!ctx) init();
    if (!chain) throw new Error('loadDeckBufferFromBlob: deck absent');
    if (chain.scratchBuffer) return Promise.resolve(chain.scratchBuffer);
    const generation = chain.scratchBufferGeneration;
    const isCurrent = () => chains[deckId] === chain && chain.scratchBufferGeneration === generation;

    var copy = arrayBuffer.slice(0);
    var _t0 = performance.now();
    console.debug('%c[scratch:' + deckId + '] loadDeckBufferFromBlob START — '
      + (copy.byteLength / 1024 / 1024).toFixed(2) + ' Mo (tee, pas de re-fetch)', 'color:#e80');

    return ctx.decodeAudioData(copy).then(function (decoded) {
      if (!isCurrent()) return null;
      chain.scratchBuffer = decoded;
      chain.scratchLoadPromise = null;
      console.debug('%c[scratch:' + deckId + '] loadDeckBufferFromBlob ✓ PRÊT'
        + '  duration=' + decoded.duration.toFixed(1) + 's'
        + '  PCM=' + (decoded.length * decoded.numberOfChannels * 4 / 1024 / 1024).toFixed(1) + ' Mo'
        + '  decode=' + (performance.now() - _t0).toFixed(0) + 'ms', 'color:#0a0;font-weight:bold');
      return decoded;
    }).catch(function (err) {
      if (!isCurrent()) return null;
      chain.scratchLoadPromise = null;
      console.error('[scratch:' + deckId + '] loadDeckBufferFromBlob decodeAudioData ÉCHEC:', err);
      throw err;
    });
  }

  // ===== Tracé d'onde : décodage basse fréquence =====
  //
  // Le tracé n'a besoin que de pics relatifs : décoder le morceau entier en
  // 44,1 kHz stéréo coûte ~99 Mo de PCM par voie (mesuré sur 271 s) et faisait
  // tuer le renderer Android par le lowmemorykiller. Un OfflineAudioContext
  // mono 8 kHz ramène ça à ~17 Mo pour un tracé visuellement identique (600
  // barres). Aucun node n'est branché sur le graphe : rien n'est audible.
  var PEAKS_SAMPLE_RATE = 8000;

  function decodePeaksBuffer(arrayBuffer) {
    if (!arrayBuffer) return Promise.resolve(null);
    var OfflineCtor = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtor) return Promise.resolve(null);
    var offline;
    try {
      offline = new OfflineCtor(1, 1, PEAKS_SAMPLE_RATE);
    } catch (e) {
      return Promise.resolve(null);
    }
    var copy = arrayBuffer.slice(0);
    var t0 = performance.now();
    return offline.decodeAudioData(copy).then(function (decoded) {
      console.debug('%c[waveform] pics décodés en ' + (performance.now() - t0).toFixed(0) + 'ms'
        + '  rate=' + decoded.sampleRate + 'Hz'
        + '  PCM=' + (decoded.length * decoded.numberOfChannels * 4 / 1024 / 1024).toFixed(1) + ' Mo',
        'color:#08e');
      return decoded;
    }).catch(function (err) {
      console.warn('[waveform] décodage des pics échoué:', err && err.message);
      return null;
    });
  }

  // Tracé progressif : décodage par tranches, seuls les pics sont gardés.
  //
  // Un mix de 3 h décodé d'un bloc coûte 3,8 Go en 44,1 kHz stéréo et 346 Mo
  // même en 8 kHz : de quoi tuer le renderer Android. On découpe donc le
  // fichier en tranches de `chunkSec`, décodées une par une en 8 kHz, et on ne
  // conserve que la crête de chaque barre (Float32Array de `bars` valeurs).
  // Mémoire : une tranche à la fois (≈ 4 Mo), indépendamment de la durée.
  var PEAKS_CHUNK_SEC = 120;

  function decodePeaksProgressive(arrayBuffer, durationSec, bars, onProgress) {
    var totalBars = Math.max(1, Math.floor(bars) || 600);
    var peaks = new Float32Array(totalBars);
    var totalDur = Number(durationSec) || 0;
    var OfflineCtor = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!arrayBuffer || !OfflineCtor) return Promise.resolve(peaks);

    // Durée inconnue : on se rabat sur une tranche bornée (2 min).
    var usableDur = totalDur > 0 ? totalDur : PEAKS_CHUNK_SEC;
    var chunks = [];
    if (window.Mp3Slice && totalDur > PEAKS_CHUNK_SEC * 1.5) {
      for (var start = 0; start < usableDur; start += PEAKS_CHUNK_SEC) {
        chunks.push(start);
      }
    } else {
      chunks.push(0);
    }

    function decodeChunk(rangeStartSec) {
      var slice;
      if (chunks.length === 1 && !(window.Mp3Slice && totalDur > PEAKS_CHUNK_SEC * 1.5)) {
        // decodeAudioData détache son entrée : on lui passe une copie pour que
        // l'appelant garde ses octets (découpes de scratch, mesure du silence).
        slice = { buffer: arrayBuffer.slice(0), sliceStartSec: 0, sliceDurationSec: usableDur };
      } else {
        var half = PEAKS_CHUNK_SEC / 2;
        slice = window.Mp3Slice.sliceMp3Window(
          arrayBuffer, usableDur, rangeStartSec + half,
          PEAKS_CHUNK_SEC, { beforeSec: half, afterSec: half }
        );
      }
      var offline;
      try {
        offline = new OfflineCtor(1, 1, PEAKS_SAMPLE_RATE);
      } catch (err) {
        return Promise.resolve();
      }
      return offline.decodeAudioData(slice.buffer).then(function (decoded) {
        var sliceStart = slice.sliceStartSec || 0;
        var sliceDur = decoded.duration || slice.sliceDurationSec || PEAKS_CHUNK_SEC;
        if (!usableDur) usableDur = sliceStart + sliceDur;
        var fromBar = Math.max(0, Math.floor(sliceStart / usableDur * totalBars));
        var toBar = Math.min(totalBars, Math.ceil((sliceStart + sliceDur) / usableDur * totalBars));
        var barCount = Math.max(1, toBar - fromBar);
        for (var ch = 0; ch < decoded.numberOfChannels; ch++) {
          var data = decoded.getChannelData(ch);
          var perBar = data.length / barCount;
          for (var bar = 0; bar < barCount; bar++) {
            var from = Math.floor(bar * perBar);
            var to = Math.floor((bar + 1) * perBar);
            var peak = peaks[fromBar + bar];
            for (var i = from; i < to; i++) {
              var v = data[i] < 0 ? -data[i] : data[i];
              if (v > peak) peak = v;
            }
            peaks[fromBar + bar] = peak;
          }
        }
      }).catch(function () { /* tranche illisible : on garde les autres */ });
    }

    var index = 0;
    var startedAt = performance.now();
    function next() {
      if (index >= chunks.length) {
        console.debug('%c[waveform] tracé progressif : ' + chunks.length + ' tranche(s) de '
          + PEAKS_CHUNK_SEC + 's en ' + (performance.now() - startedAt).toFixed(0) + 'ms'
          + '  (pics=' + totalBars + ', PCM conservé=' + (totalBars * 4 / 1024).toFixed(0) + ' Ko)',
          'color:#08e');
        return Promise.resolve(peaks);
      }
      var rangeStart = chunks[index++];
      return decodeChunk(rangeStart).then(function () {
        if (typeof onProgress === 'function') {
          try { onProgress(index / chunks.length); } catch (err) { /* ignore */ }
        }
        return next();
      });
    }
    return next();
  }

  // Pics du tracé d'onde conservés par voie (600 valeurs, 2,4 Ko) : ils servent
  // de repli à js/track-silence.js quand le buffer complet n'est plus gardé.
  var deckPeaks = { A: null, B: null };

  function setDeckPeaks(deckId, peaks, durationSec) {
    if (deckId !== 'A' && deckId !== 'B') return null;
    deckPeaks[deckId] = peaks && peaks.length
      ? { peaks: peaks, duration: Number(durationSec) || 0 }
      : null;
    return deckPeaks[deckId];
  }

  function getDeckPeaks(deckId) {
    return deckPeaks[deckId] || null;
  }

  // Enregistre la promesse de décodage scratch AVANT que le download ne termine.
  // audio-player.js compose : scratchPromise = fetchDownload.then(decode), puis
  // appelle setDeckBufferLoadPromise(deck, scratchPromise) dès le début du fetch.
  // Ainsi getDeckBufferLoadPromise() retourne non-null pendant tout le download →
  // ensureBuffer() attend le tee au lieu de relancer un XHR parallèle.
  function setDeckBufferLoadPromise(deckId, promise) {
    const chain = chains[deckId];
    if (chain) chain.scratchLoadPromise = promise;
  }

  // Renvoie la promesse de décodage tee en vol (ou null) → scratch.js attend
  // le même décodage au lieu de relancer fetch/XHR.
  function getDeckBufferLoadPromise(deckId) {
    return chains[deckId] ? chains[deckId].scratchLoadPromise : null;
  }

  function setDeckBufferSliceOffset(deckId, offsetSec) {
    if (chains[deckId]) {
      chains[deckId].scratchBufferSliceOffset = Number(offsetSec) || 0;
    }
  }

  // ===== Accesseurs =====

  function getAnalyser(deckId) {
    return chains[deckId] ? chains[deckId].analyser : null;
  }

  function getMasterAnalyser() {
    return masterAnalyser;
  }

  function hasDeck(deckId) {
    return !!chains[deckId];
  }

  function getDeckAudioElement(deckId) {
    return chains[deckId] ? chains[deckId].audioEl : null;
  }

  // ===== Voice-Over (micro) =====

  // Construit la courbe WaveShaper pour l'effet distortion.
// amount = 0 → passthrough (k=1), amount = 1 → forte saturation (k ≈ 50).
function makeDistortionCurve(amount) {
  const n = 1024;
  const curve = new Float32Array(n);
  const k = 1 + amount * 49; // 1..50
  const deg = Math.PI / 180;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = ((3 + k) * x * 20 * deg) / (Math.PI + k * Math.abs(x));
  }
  return curve;
}

  // Démarre la capture micro via getUserMedia et branche le flux dans le
  // graphe Web Audio. Idempotent : un 2e appel sans stop() est un no-op.
  // Retourne une Promise<boolean> (true si activé, false si erreur).
  async function startVoiceOver() {
    if (voiceOverActive) return true;
    if (!ctx) init();
    if (!navigator || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('getUserMedia non supporté par ce navigateur');
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      throw new Error('Accès micro refusé ou indisponible : ' + (err && err.message ? err.message : err));
    }

    // Création paresseuse des gainNodes micro + ducking musique.
    if (!micGain) {
      micGain = ctx.createGain();
      micGain.gain.value = voiceOverBalance; // démarre à la balance mémorisée
      micGain.connect(masterAnalyser);
    }
    if (!musicDuckGain) {
      // Ducking : préleve sur masterGain, applique atténuation, renvoie vers analyser.
      // On connecte musicDuckGain en parallèle de masterGain → masterAnalyser.
      musicDuckGain = ctx.createGain();
      musicDuckGain.gain.value = 1.0 - voiceOverBalance;
      // Insertion en série via disconnect/reconnect : on déconnecte masterGain
      // de masterAnalyser, on insère musicDuckGain entre les deux, puis on
      // reconnecte. Le test test_audio_engine vérifie que masterAnalyser
      // reçoit toujours les 2 sources (musique duckée + micro).
      try { masterGain.disconnect(masterAnalyser); } catch (e) { /* pas connecté */ }
      masterGain.connect(musicDuckGain);
      musicDuckGain.connect(masterAnalyser);
    }

    // Chaîne FX voix (Phase 2) — créée paresseusement.
    // Pipeline : micSource → [pitch] → [distortion] → micGain → masterAnalyser
    // Les noeuds sont créés une seule fois ; on les bypasse en ajustant
    // `micDistortion.bypass` (biquad allpass=transparent) ou `distortion.oversample='none'`
    // avec curve=pass-through.
    if (!micPitch) {
      // Pitch shift via BiquadFilter allpass + ajustement playbackRate.
      // Truc KISS : on chaîne 4 allpass avec Q et freq répartis pour décaler
      // la phase (effet pseudo-pitch). Combiné à un léger gain correctif.
      // NOTE : ce n'est pas un vrai pitch-shift (il faudrait des grains/partiels),
      // mais ça donne un effet "voix transformée" audible et musical.
      micPitch = ctx.createBiquadFilter();
      micPitch.type = 'allpass';
      micPitch.frequency.value = 1000;
      micPitch.Q.value = 1;
      micPitch.connect(micGain);
      applyVoicePitch(voicePitchSemitones);
    }
    if (!micDistortion) {
      // WaveShaper pour distortion saturée (type radio / Dalek).
      // bypass = courbe identité (linear passthrough), via amount = 0.
      micDistortion = ctx.createWaveShaper();
      micDistortion.curve = makeDistortionCurve(voiceDistortionAmount);
      micDistortion.oversample = '2x';
      micDistortion.connect(micPitch);
    }

    micSource = ctx.createMediaStreamSource(micStream);
    // Routage : micSource → micDistortion (si actif) → micPitch (si actif) → micGain
    // Quand l'effet est OFF, on bypasse les noeuds en remettant leur curve
    // en passthrough (déjà géré par applyVoiceEffect au démarrage).
    micSource.connect(micDistortion);
    applyVoiceEffect(voiceEffect);

    voiceOverActive = true;
    return true;
  }

  // Stoppe la capture micro et libère les ressources (tracks + nœuds).
  function stopVoiceOver() {
    if (!voiceOverActive) return false;
    try { if (micSource) micSource.disconnect(); } catch (e) { /* */ }
    micSource = null;
    if (micStream) {
      try { micStream.getTracks().forEach(t => t.stop()); } catch (e) { /* */ }
    }
    micStream = null;
    voiceOverActive = false;
    return true;
  }

  function isVoiceOverActive() {
    return voiceOverActive;
  }

  // Ajuste la balance musique ↔ micro. pct = 0 → musique seule ; pct = 100
  // → micro seul. Ramping doux pour éviter les clics.
  function setVoiceOverBalance(pct) {
    let p = Number(pct);
    if (!Number.isFinite(p)) return;
    if (p < 0) p = 0;
    if (p > 100) p = 100;
    voiceOverBalance = p / 100;
    if (!ctx) return;
    const t = ctx.currentTime;
    if (micGain) micGain.gain.setTargetAtTime(voiceOverBalance, t, VOICE_TC);
    if (musicDuckGain) musicDuckGain.gain.setTargetAtTime(1.0 - voiceOverBalance, t, VOICE_TC);
  }

  function getVoiceOverBalance() {
    return Math.round(voiceOverBalance * 100);
  }

  // ===== Voice FX (Phase 2) =====

  // Active/désactive les FX voix. mode ∈ {'off','pitch','distortion','both'}.
  // 'off' = passthrough total (pitch et distortion = identité).
  // 'pitch' = décalage de pitch (micPitch actif).
  // 'distortion' = saturation (micDistortion actif).
  // 'both' = les deux.
  function setVoiceEffect(mode) {
    const allowed = ['off', 'pitch', 'distortion', 'both'];
    if (allowed.indexOf(mode) === -1) return;
    voiceEffect = mode;
    applyVoiceEffect(mode);
  }

  function getVoiceEffect() {
    return voiceEffect;
  }

  function applyVoiceEffect(mode) {
    if (!ctx) return;
    // Bypass pitch : on reconnecte micDistortion → micGain quand pitch est OFF,
    // sinon micDistortion → micPitch → micGain.
    // Bypass distortion : on reconnecte micSource → micPitch quand distortion
    // est OFF, sinon micSource → micDistortion → micPitch.
    if (!micDistortion || !micPitch || !micGain) return;
    // Déconnexions défensives (connect() idempotent n'existe pas en Web Audio).
    try { micSource && micSource.disconnect(); } catch (e) { /* */ }
    try { micDistortion.disconnect(); } catch (e) { /* */ }
    try { micPitch.disconnect(); } catch (e) { /* */ }

    const useDist = mode === 'distortion' || mode === 'both';
    const usePitch = mode === 'pitch' || mode === 'both';

    if (useDist) {
      // Génère la courbe selon le niveau actuel (déjà mémorisé).
      micDistortion.curve = makeDistortionCurve(voiceDistortionAmount);
      if (micSource) micSource.connect(micDistortion);
      if (usePitch) {
        micDistortion.connect(micPitch);
        micPitch.connect(micGain);
      } else {
        micDistortion.connect(micGain);
      }
    } else {
      // Pas de distortion → bypasse via curve identité (= passthrough).
      micDistortion.curve = makeDistortionCurve(0);
      if (micSource) {
        if (usePitch) {
          micSource.connect(micPitch);
          micPitch.connect(micGain);
        } else {
          micSource.connect(micGain);
        }
      }
    }
  }

  function setVoicePitch(semitones) {
    let s = Number(semitones);
    if (!Number.isFinite(s)) return;
    if (s < -12) s = -12;
    if (s > 12) s = 12;
    voicePitchSemitones = s;
    applyVoicePitch(s);
  }

  function getVoicePitch() {
    return voicePitchSemitones;
  }

  // Pseudo pitch-shift via Biquad allpass + compensation de gain.
  // Approche KISS : pour chaque demi-ton on monte la freq allpass de ~15% et
  // on ajuste Q pour conserver une réponse stable. Le pitch n'est pas parfait
  // (granulaire requis pour du vrai pitch-shift) mais l'effet est audible.
  function applyVoicePitch(semitones) {
    if (!micPitch) return;
    // Mapping : -12..+12 demi-tons → freq 200..5000 Hz (log).
    const minF = 200, maxF = 5000;
    const ratio = (semitones + 12) / 24; // 0..1
    const freq = minF * Math.pow(maxF / minF, ratio);
    if (micPitch.frequency) {
      try { micPitch.frequency.setTargetAtTime(freq, ctx.currentTime, VOICE_TC); } catch (e) { /* */ }
    }
    if (micPitch.Q) {
      try { micPitch.Q.setTargetAtTime(1, ctx.currentTime, VOICE_TC); } catch (e) { /* */ }
    }
  }

  function setVoiceDistortion(amount) {
    let a = Number(amount);
    if (!Number.isFinite(a)) return;
    if (a < 0) a = 0;
    if (a > 1) a = 1;
    voiceDistortionAmount = a;
    if (micDistortion) {
      micDistortion.curve = makeDistortionCurve(a);
    }
  }

  function getVoiceDistortion() {
    return voiceDistortionAmount;
  }

  // ===== API publique =====
  window.AudioEngine = {
    init: init,
    resume: resume,
    getContext: getContext,
    createDeckChain: createDeckChain,
    destroyDeckChain: destroyDeckChain,
    applyCrossfade: applyCrossfade,
    rampCrossfade: rampCrossfade,
    applyMasterVolume: applyMasterVolume,
    setEQ: setEQ,
    setDeckTrim: setDeckTrim,
    setMuted: setMuted,
    fadeDeck: fadeDeck,
    setDjFilter: setDjFilter,
    setPitch: setPitch,
    getPitch: getPitch,
    resetPitch: resetPitch,
    getAnalyser: getAnalyser,
    getMasterAnalyser: getMasterAnalyser,
    hasDeck: hasDeck,
    getDeckAudioElement: getDeckAudioElement,
    // Scratch / platine (phase 11)
    decodeDeckBuffer: decodeDeckBuffer,
    engageScratch: engageScratch,
    disengageScratch: disengageScratch,
    setScratchRate: setScratchRate,
    seekScratch: seekScratch,
    getScratchPosition: getScratchPosition,
    isScratchEngaged: isScratchEngaged,
    getDeckBuffer: getDeckBuffer,
    clearDeckBuffer: clearDeckBuffer,
    loadDeckBufferFromBlob: loadDeckBufferFromBlob,
    decodePeaksBuffer: decodePeaksBuffer,
    decodePeaksProgressive: decodePeaksProgressive,
    setDeckPeaks: setDeckPeaks,
    getDeckPeaks: getDeckPeaks,
    setDeckBufferLoadPromise: setDeckBufferLoadPromise,
    getDeckBufferLoadPromise: getDeckBufferLoadPromise,
    setDeckBufferSliceOffset: setDeckBufferSliceOffset,
    // Voice-Over (micro) — Phase 1
    startVoiceOver: startVoiceOver,
    stopVoiceOver: stopVoiceOver,
    isVoiceOverActive: isVoiceOverActive,
    setVoiceOverBalance: setVoiceOverBalance,
    getVoiceOverBalance: getVoiceOverBalance,
    // Voice FX (Phase 2)
    setVoiceEffect: setVoiceEffect,
    getVoiceEffect: getVoiceEffect,
    setVoicePitch: setVoicePitch,
    getVoicePitch: getVoicePitch,
    setVoiceDistortion: setVoiceDistortion,
    getVoiceDistortion: getVoiceDistortion,
    // Constantes exportées (debug / config UI)
    CONST: {
      EQ_FREQ_LOW: EQ_FREQ_LOW,
      EQ_FREQ_MID: EQ_FREQ_MID,
      EQ_FREQ_HIGH: EQ_FREQ_HIGH,
      EQ_MID_Q: EQ_MID_Q,
      EQ_RANGE_DB: EQ_RANGE_DB,
      DJ_FILTER_LP_MAX: DJ_FILTER_LP_MAX,
      DJ_FILTER_HP_MAX: DJ_FILTER_HP_MAX,
    },
  };
})();