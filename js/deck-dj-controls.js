/* English summary: Per-deck DJ controls — EQ, filter, trim, pitch, cue points, loops, BPM sync. */
/* js/deck-dj-controls.js — Contrôles DJ par voie (mode Piped uniquement)
 *
 * Surface extraite de `app.js` (étape 4 de `improve-app.js.md`) : EQ 3 bandes,
 * filtre sweep, gain de voie, pitch/tempo, cue points et boucles, bandeau BPM
 * et bouton SYNC BPM. Tout est persisté en `localStorage` et ré-appliqué après
 * chaque création de chaîne audio (`restoreDeckDj` au `onReady` du lecteur).
 *
 * ⚠️ Une seule `requestAnimationFrame` par famille pour les DEUX voies :
 * `state.bpmRafId` et `state.loopRafId` sont partagés. Ne jamais les
 * dédoubler par deck — cela doublerait le coût et casserait l'arrêt à la
 * bascule de mode (`stopBpmDetection` / `stopLoopWatch`).
 *
 * Dépendances reçues une fois par `init(deps)` : `lsGet`, `lsSet`, `lsRemove`
 * (helpers de `app.js`). Globals lus sur `window` par `bind()` : YT_CONFIG,
 * BPMDetector, AudioEngine. État partagé : `window.state`.
 *
 * Contrat : `window.DeckDj = { init, startBpmDetection, stopBpmDetection,
 * applyEq, applyDjFilter, applyGain, applyPitch, restoreDeckDj,
 * updateCueLoopUI, startLoopWatch, stopLoopWatch, flashLoopStatus,
 * persistCuePoint, persistLoopMarker, loadCuePoint, loadLoopMarker,
 * setLoopActive, clearLoop }`.
 */

'use strict';

(function () {
  var deps = {};
  var CFG, BPMDetector, AudioEngine;

  function bind() {
    CFG = window.YT_CONFIG;
    BPMDetector = window.BPMDetector;
    AudioEngine = window.AudioEngine;
  }
  bind();

  function S() { return window.state; }

  // ===== Détection BPM & affichage (phase 9) =====
  //
  // Le BPMDetector échantillonne les AnalyserNode à ~50 ms. On démarre/
  // arrête la détection en même temps que les visualiseurs (mode Piped
  // uniquement — en IFrame il n'y a pas d'AnalyserNode).
  // Une boucle requestAnimationFrame légère (throttlée ~10 Hz) rafraîchit
  // les badges BPM par voie : on affiche le BPM effectif (tenant compte du
  // pitch courant) plutôt que le BPM brut, pour que l'utilisateur voie le
  // tempo réel de sortie.
  function startBpmDetection() {
    if (!BPMDetector) return;
    ['A', 'B'].forEach(function (deck) {
      BPMDetector.reset(deck);
      BPMDetector.start(deck);
    });
    startBpmDisplayLoop();
  }

  function stopBpmDetection() {
    if (!BPMDetector) return;
    BPMDetector.stopAll();
    stopBpmDisplayLoop();
    // Remet les badges à l'état inactif (pas de calcul en cours).
    ['A', 'B'].forEach(function (deck) {
      var badge = document.querySelector('.dj-bpm[data-deck="' + deck + '"]');
      if (badge) badge.setAttribute('data-bpm-state', 'idle');
      var el = badge ? badge.querySelector('.dj-bpm-value') : null;
      if (el) el.textContent = '—';
    });
  }

  function startBpmDisplayLoop() {
    if (S().bpmRafId) return;
    var last = 0;
    var INTERVAL = 250; // ~4 Hz : plus réactif pendant la phase d'estimation
    function loop(t) {
      S().bpmRafId = requestAnimationFrame(loop);
      if (t - last < INTERVAL) return;
      last = t;
      ['A', 'B'].forEach(function (deck) {
        var el = document.querySelector('.dj-bpm[data-deck="' + deck + '"] .dj-bpm-value');
        if (!el) return;
        if (!BPMDetector) return;
        var st = BPMDetector.getState(deck);
        var badge = el.parentElement;
        if (badge) badge.setAttribute('data-bpm-state', st);

        if (st === 'locked') {
          // BPM verrouillé (vert) : on ne met à jour le chiffre QUE s'il a
          // vraiment changé (> 3 % OU > 1 BPM absolu pour suivre le pitch).
          // Sinon on garde le chiffre affiché tel quel — le compteur ne
          // clignote pas.
          var changed = BPMDetector.getEffectiveBPMIfChanged(deck);
          if (changed !== null) {
            // Pas de suffixe « BPM » : l'étiquette est déjà sous la valeur, et
            // trois caractères de plus débordaient du cadre du deck.
            el.textContent = String(changed);
          }
        } else if (st === 'estimating') {
          // BPM provisoire (orange) : on affiche la valeur provisoire dès
          // qu'elle est dispo. On utilise le BPM provisoire EFFECTIF (tenant
          // compte du pitch) pour rester cohérent avec l'état 'locked'.
          var prov = (typeof BPMDetector.getProvisionalBPMEffective === 'function')
            ? BPMDetector.getProvisionalBPMEffective(deck)
            : BPMDetector.getProvisionalBPM(deck);
          if (prov > 0) {
            el.textContent = String(prov);
          }
        } else {
          // idle / detecting : aucune mesure. Le tiret ne remplace pas une
          // valeur déjà affichée (elle reste lisible, simplement en rouge).
          if (!el.textContent) {
            el.textContent = '—';
          }
        }
      });
    }
    S().bpmRafId = requestAnimationFrame(loop);
  }

  function stopBpmDisplayLoop() {
    if (S().bpmRafId) {
      cancelAnimationFrame(S().bpmRafId);
      S().bpmRafId = null;
    }
  }

  // Bouton SYNC BPM (beatmatch B→A) dans la barre de mixage.
  // Ajuste le playbackRate de B pour matcher le BPM de A (±8 %). Affiche
  // un retour statut dans la zone sync-ba (réutilise le statut du sync
  // positionnel, sans ajouter de nouveau bloc DOM).
  function wireSyncBpmButton() {
    var btn = document.getElementById('sync-bpm');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (!BPMDetector) return;
      var res = BPMDetector.syncBtoA();
      // Reflète le pitch résultant sur le slider PITCH de B (si sync ok).
      if (res.ok && AudioEngine && typeof AudioEngine.getPitch === 'function') {
        var pitchPct = AudioEngine.getPitch('B');
        applyPitch('B', pitchPct);
        persistPitch('B', pitchPct);
      }
      // Retour visuel : on clignote le bouton brièvement + message.
      btn.classList.toggle('is-error', !res.ok);
      btn.classList.add('is-pulsing');
      setTimeout(function () { btn.classList.remove('is-pulsing'); }, 500);
      var statusEl = document.getElementById('sync-status');
      if (statusEl) {
        statusEl.textContent = res.message || (res.ok ? 'Sync BPM OK' : 'Sync BPM impossible');
        statusEl.hidden = false;
        clearTimeout(statusEl._t);
        statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
      }
    });
    // Create reset buttons if they don't exist
    var resetBtnA = document.querySelector('.deck[data-deck="A"] .dj-bpm .dj-reset');
    if (!resetBtnA) {
      resetBtnA = document.createElement('button');
      resetBtnA.className = 'dj-reset';
      resetBtnA.textContent = '↺';
      if (window.I18n) window.I18n.bindAttribute(resetBtnA, 'title', 'tooltips.dj.recalculateBpm');
      resetBtnA.style.marginLeft = '5px';
      resetBtnA.addEventListener('click', function () {
        if (!BPMDetector) return;
        BPMDetector.reset('A');
        BPMDetector.start('A');
        var statusEl = document.getElementById('sync-status');
        if (statusEl) {
          statusEl.textContent = 'Recalcul du BPM en cours...';
          statusEl.hidden = false;
          clearTimeout(statusEl._t);
          statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
        }
      });
      var bpmContainerA = document.querySelector('.deck[data-deck="A"] .dj-bpm');
      if (bpmContainerA) {
        bpmContainerA.appendChild(resetBtnA);
      }
    }
    
    var resetBtnB = document.querySelector('.deck[data-deck="B"] .dj-bpm .dj-reset');
    if (!resetBtnB) {
      resetBtnB = document.createElement('button');
      resetBtnB.className = 'dj-reset';
      resetBtnB.textContent = '↺';
      if (window.I18n) window.I18n.bindAttribute(resetBtnB, 'title', 'tooltips.dj.recalculateBpm');
      resetBtnB.style.marginLeft = '5px';
      resetBtnB.addEventListener('click', function () {
        if (!BPMDetector) return;
        BPMDetector.reset('B');
        BPMDetector.start('B');
        var statusEl = document.getElementById('sync-status');
        if (statusEl) {
          statusEl.textContent = 'Recalcul du BPM en cours...';
          statusEl.hidden = false;
          clearTimeout(statusEl._t);
          statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
        }
      });
      var bpmContainerB = document.querySelector('.deck[data-deck="B"] .dj-bpm');
      if (bpmContainerB) {
        bpmContainerB.appendChild(resetBtnB);
      }
    }
    
    // Function to update reset button visibility based on BPM state
    function updateResetButtonVisibility(deck) {
      var bpmValueDiv = document.querySelector('.deck[data-deck="' + deck + '"] .dj-bpm-value');
      var resetBtn = document.querySelector('.deck[data-deck="' + deck + '"] .dj-bpm .dj-reset');
      if (bpmValueDiv && resetBtn) {
        var bpmValue = bpmValueDiv.textContent.trim();
        // Show button only when BPM is stable (not calculating or '--')
        if (bpmValue && bpmValue !== '--' && bpmValue !== 'Calcul...') {
          resetBtn.style.display = 'inline-block';
          // Add green color to indicate BPM is stable
          bpmValueDiv.style.color = '#4CAF50';
        } else {
          resetBtn.style.display = 'none';
          bpmValueDiv.style.color = '';
        }
      }
    }
    
    // Initial visibility check - hide buttons initially
    var resetBtnA = document.querySelector('.deck[data-deck="A"] .dj-bpm .dj-reset');
    var resetBtnB = document.querySelector('.deck[data-deck="B"] .dj-bpm .dj-reset');
    if (resetBtnA) resetBtnA.style.display = 'none';
    if (resetBtnB) resetBtnB.style.display = 'none';
    
    // Update button visibility when BPM changes
    if (BPMDetector) {
      BPMDetector.onBPMUpdate = function(deck) {
        updateResetButtonVisibility(deck);
      };
    }
  }

  // ===== Contrôles DJ par voie (EQ 3 bandes + filtre DJ) — phase 6 =====
  //
  // Visible uniquement en mode Piped (Web Audio DSP). En IFrame, pas de DSP
  // possible → le bloc .deck-dj reste masqué (CSS body.mode-iframe).
  // On câble les faders EQ (low/mid/high, -12..+12 dB) et le knob filtre DJ
  // (-1..+1) vers AudioEngine.setEQ / setDjFilter, avec :
  //   - double-clic = reset à 0 (EQ neutre / filtre bypass)
  //   - persistance localStorage (EQ_*_A/B, DJ_FILTER_A/B)
  //   - restauration au chargement + ré-application après bascule de mode
  //     (l'AudioContext recrée les nœuds, il faut repousser les valeurs).

  var EQ_BANDS = ['low', 'mid', 'high'];

  function eqStorageKey(deck, band) {
    return CFG.STORAGE_KEYS['EQ_' + band.toUpperCase() + '_' + deck];
  }

  function djFilterStorageKey(deck) {
    return CFG.STORAGE_KEYS['DJ_FILTER_' + deck];
  }

  function pitchStorageKey(deck) {
    return CFG.STORAGE_KEYS['PITCH_' + deck];
  }

  function gainStorageKey(deck) {
    return CFG.STORAGE_KEYS['GAIN_' + deck];
  }

  // Plage du gain de voie (±dB) — source de vérité dans config.js.
  function gainRangeDb() {
    return Math.abs(Number(CFG.GAIN_RANGE_DB) || 10);
  }

  // Lit la valeur persistée d'une bande d'EQ (number, défaut 0).
  function loadEqValue(deck, band) {
    var v = deps.lsGet(eqStorageKey(deck, band), null);
    if (v !== null) return parseFloat(v) || 0;
    return 0;
  }

  function loadDjFilterValue(deck) {
    var v = deps.lsGet(djFilterStorageKey(deck), null);
    if (v !== null) return (parseFloat(v) || 0) / 100; // stocké en -100..+100
    return 0;
  }

  function loadPitchValue(deck) {
    var v = deps.lsGet(pitchStorageKey(deck), null);
    if (v !== null) return parseFloat(v) || 0;
    return 0;
  }

  // Lit le gain de voie persisté (dB, défaut 0 = neutre).
  function loadGainValue(deck) {
    var v = deps.lsGet(gainStorageKey(deck), null);
    if (v !== null) return Math.max(-gainRangeDb(), Math.min(gainRangeDb(), parseFloat(v) || 0));
    return CFG.GAIN_DEFAULT_DB || 0;
  }

  // Pousse une valeur d'EQ vers l'AudioEngine + met à jour le fader DOM + label dB.
  function applyEq(deck, band, value) {
    var fader = document.querySelector(
      '.deck-dj[data-deck="' + deck + '"] .dj-band[data-band="' + band + '"] .dj-fader');
    var valEl = document.querySelector(
      '.deck-dj[data-deck="' + deck + '"] .dj-band[data-band="' + band + '"] .dj-band-value');
    if (fader) fader.value = value;
    if (valEl) {
      var db = Number(value) || 0;
      var sign = db >= 0 ? '+' : '-';
      valEl.textContent = sign + Math.abs(db).toFixed(1) + ' dB';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setEQ(deck, band, value); } catch (e) { /* deck pas prêt */ }
    }
  }

  function applyDjFilter(deck, position) {
    var knob = document.querySelector('.deck-dj[data-deck="' + deck + '"] .dj-knob');
    var valEl = document.querySelector('.deck-dj[data-deck="' + deck + '"] .dj-filter .dj-band-value');
    if (knob) knob.value = Math.round(position * 100);
    if (valEl) {
      // Position -1..+1 → libellé lisible : LP x% (lowpass) / HP x% (highpass) / OFF (bypass).
      var pos = Number(position) || 0;
      if (pos < -0.005) valEl.textContent = 'LP ' + Math.round(-pos * 100) + '%';
      else if (pos > 0.005) valEl.textContent = 'HP ' + Math.round(pos * 100) + '%';
      else valEl.textContent = 'OFF';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setDjFilter(deck, position); } catch (e) { /* deck pas prêt */ }
    }
  }

  // Pousse le gain de voie (dB) vers l'AudioEngine + met à jour fader + label.
  function applyGain(deck, value) {
    var root = document.querySelector('.deck-dj[data-deck="' + deck + '"]');
    var fader = root ? root.querySelector('.dj-gain-fader') : null;
    var valEl = root ? root.querySelector('.dj-gain-value') : null;
    var db = Number(value) || 0;
    if (fader) fader.value = db;
    if (valEl) {
      var sign = db >= 0 ? '+' : '-';
      valEl.textContent = sign + Math.abs(db).toFixed(1) + ' dB';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setDeckTrim(deck, db); } catch (e) { /* deck pas prêt */ }
    }
  }

  // Pousse la valeur de pitch vers l'AudioEngine + met à jour fader + affichage.
  // L'ajustement de tempo ne fonctionne qu'en mode Piped (playbackRate <audio>).
  // En mode IFrame, l'<iframe> YouTube n'expose pas playbackRate → no-op.
  function applyPitch(deck, value) {
    var root = document.querySelector('.deck-dj[data-deck="' + deck + '"]');
    var fader = root ? root.querySelector('.dj-pitch-fader') : null;
    var valEl = root ? root.querySelector('.dj-pitch-value') : null;
    if (fader) fader.value = value;
    if (valEl) {
      var sign = value > 0 ? '+' : '';
      valEl.textContent = sign + value.toFixed(1) + '%';
    }
    if (AudioEngine && AudioEngine.hasDeck(deck)) {
      try { AudioEngine.setPitch(deck, value); } catch (e) { /* deck pas prêt */ }
    }
    // Force le rafraîchissement du badge BPM effectif : le playbackRate vient
    // de changer, on réinitialise la mémoire du dernier affichage pour que la
    // boucle d'affichage (getEffectiveBPMIfChanged) renvoie la nouvelle valeur
    // dès le prochain tick au lieu d'attendre que l'écart dépasse 3 %.
    if (BPMDetector && typeof BPMDetector.resetEffectiveDisplay === 'function') {
      try { BPMDetector.resetEffectiveDisplay(deck); } catch (e) { /* ignore */ }
    }
  }

  // Restore toutes les valeurs DJ persistées d'un deck vers l'AudioEngine.
  // Appelé après création de la chaîne (onReady) et après bascule de mode.
  function restoreDeckDj(deck) {
    EQ_BANDS.forEach(function (band) { applyEq(deck, band, loadEqValue(deck, band)); });
    applyDjFilter(deck, loadDjFilterValue(deck));
    applyPitch(deck, loadPitchValue(deck));
    applyGain(deck, loadGainValue(deck));
  }

  function persistEq(deck, band, value) {
    deps.lsSet(eqStorageKey(deck, band), value);
  }

  function persistDjFilter(deck, position) {
    deps.lsSet(djFilterStorageKey(deck), Math.round(position * 100));
  }

  function persistPitch(deck, value) {
    deps.lsSet(pitchStorageKey(deck), value);
  }

  function persistGain(deck, value) {
    deps.lsSet(gainStorageKey(deck), value);
  }

  function wireDeckDj(deck) {
    var root = document.querySelector('.deck-dj[data-deck="' + deck + '"]');
    if (!root) return;

    // --- Fader gain de voie (16.6) ---
    var gainFader = root.querySelector('.dj-gain-fader');
    if (gainFader) {
      var gainRange = gainRangeDb();
      gainFader.min = String(-gainRange);
      gainFader.max = String(gainRange);
      gainFader.value = loadGainValue(deck);
      gainFader.addEventListener('input', function () {
        var v = parseFloat(gainFader.value) || 0;
        applyGain(deck, v);
        persistGain(deck, v);
      });
      // Double-clic = reset à 0 dB (neutre)
      gainFader.addEventListener('dblclick', function () {
        gainFader.value = 0;
        applyGain(deck, 0);
        persistGain(deck, 0);
      });
    }

    // --- Faders EQ ---
    EQ_BANDS.forEach(function (band) {
      var fader = root.querySelector('.dj-band[data-band="' + band + '"] .dj-fader');
      if (!fader) return;
      // Valeur initiale depuis le localStorage (cohérence au reload).
      fader.value = loadEqValue(deck, band);

      fader.addEventListener('input', function () {
        var v = parseFloat(fader.value) || 0;
        applyEq(deck, band, v);
        persistEq(deck, band, v);
      });
      // Double-clic = reset à 0 (EQ neutre)
      fader.addEventListener('dblclick', function () {
        fader.value = 0;
        applyEq(deck, band, 0);
        persistEq(deck, band, 0);
      });
    });

    // --- Knob filtre DJ ---
    var knob = root.querySelector('.dj-knob');
    if (knob) {
      knob.value = Math.round(loadDjFilterValue(deck) * 100);
      knob.addEventListener('input', function () {
        var pos = (parseFloat(knob.value) || 0) / 100;
        applyDjFilter(deck, pos);
        persistDjFilter(deck, pos);
      });
      knob.addEventListener('dblclick', function () {
        knob.value = 0;
        applyDjFilter(deck, 0);
        persistDjFilter(deck, 0);
      });
    }

    // --- Fader pitch / tempo (phase 7) ---
    // Slider vertical centré à 0. La plage min/max est pilotée par
    // config.PITCH_RANGE_PERCENT (source de vérité unique) : les attributs
    // HTML restent à -8/+8 par défaut, on les remet à jour ici au boot pour
    // que tout changement de PITCH_RANGE_PERCENT se répercute sans toucher
    // au HTML. Double-clic = reset.
    // ⚠️ Ne fonctionne qu'en mode Piped (playbackRate <audio>). En IFrame,
    // le fader reste visible dans .deck-dj (masqué en IFrame via CSS).
    var pitchFader = root.querySelector('.dj-pitch-fader');
    if (pitchFader) {
      var pitchRange = CFG.PITCH_RANGE_PERCENT || 8;
      pitchFader.min = String(-pitchRange);
      pitchFader.max = String(pitchRange);
      pitchFader.value = loadPitchValue(deck);
      pitchFader.addEventListener('input', function () {
        var v = parseFloat(pitchFader.value) || 0;
        applyPitch(deck, v);
        persistPitch(deck, v);
      });
      pitchFader.addEventListener('dblclick', function () {
        pitchFader.value = 0;
        applyPitch(deck, 0);
        persistPitch(deck, 0);
      });
    }

    // --- Boutons RAZ (reset) par slider vertical (phase 7/9) ---
    // data-reset="eq-low" | "eq-mid" | "eq-high" | "filter" | "pitch" | "gain"
    var resetBtns = root.querySelectorAll('.dj-reset[data-reset]');
    Array.prototype.forEach.call(resetBtns, function (btn) {
      btn.addEventListener('click', function () {
        var target = btn.getAttribute('data-reset');
        if (target === 'eq-low' || target === 'eq-mid' || target === 'eq-high') {
          var band = target.replace('eq-', '');
          applyEq(deck, band, 0);
          persistEq(deck, band, 0);
        } else if (target === 'filter') {
          applyDjFilter(deck, 0);
          persistDjFilter(deck, 0);
        } else if (target === 'pitch') {
          applyPitch(deck, 0);
          persistPitch(deck, 0);
        } else if (target === 'gain') {
          applyGain(deck, 0);
          persistGain(deck, 0);
        }
      });
    });
  }

  // ===== Cue points & boucles (phase 10) — mode Piped uniquement =====
  //
  // Fonctions DJ de navigation dans le morceau. Disponible uniquement en
  // mode Piped (l'IFrame ne permet pas un loop précis ni l'accès au
  // currentTime à la milliseconde). Le bloc .deck-cue-loop est masqué en
  // IFrame via CSS (body.mode-iframe).
  //
  // - CUE : bouton par voie. Premier clic = mémorise la position courante.
  //   Re-clic = seek au point mémorisé. Double-clic = play depuis le cue.
  // - LOOP IN / OUT : 2 marqueurs par voie. Quand les deux sont posés, on
  //   peut activer la boucle (bouton LOOP) : l'audio rejoue de loopIn dès
  //   qu'on atteint loopOut. Une boucle de surveillance (requestAnimationFrame)
  //   vérifie currentTime à ~60 Hz pour une transition quasi sample-accurate.
  // - Loop de N beats : 1/2/4/8 → calcule la durée d'un beat à partir du BPM
  //   détecté (BPMDetector.getBPM) et pose loopIn=position actuelle,
  //   loopOut=loopIn + N beats. Active immédiatement la boucle.
  // - Persistance : cueA/B, loopInA/OutA, loopInB/OutB en localStorage. Les
  //   marqueurs sont restaurés au démarrage mais restent inactifs tant que
  //   l'utilisateur ne relance pas la boucle (une boucle auto-active au
  //   reload serait surprenante).

  function cueStorageKey(deck) { return CFG.STORAGE_KEYS['CUE_' + deck]; }
  function loopInStorageKey(deck) { return CFG.STORAGE_KEYS['LOOP_IN_' + deck]; }
  function loopOutStorageKey(deck) { return CFG.STORAGE_KEYS['LOOP_OUT_' + deck]; }

  function loadCuePoint(deck) {
    var v = deps.lsGet(cueStorageKey(deck), null);
    if (v !== null) { var f = parseFloat(v); if (isFinite(f) && f >= 0) return f; }
    return null;
  }

  function loadLoopMarker(deck, which) {
    var key = (which === 'in') ? loopInStorageKey(deck) : loopOutStorageKey(deck);
    var v = deps.lsGet(key, null);
    if (v !== null) { var f = parseFloat(v); if (isFinite(f) && f >= 0) return f; }
    return null;
  }

  function persistCuePoint(deck, sec) {
    if (sec == null) deps.lsRemove(cueStorageKey(deck));
    else deps.lsSet(cueStorageKey(deck), sec);
  }

  function persistLoopMarker(deck, which, sec) {
    var key = (which === 'in') ? loopInStorageKey(deck) : loopOutStorageKey(deck);
    if (sec == null) deps.lsRemove(key);
    else deps.lsSet(key, sec);
  }

  // Met à jour l'aspect visuel des boutons cue/loop selon l'état.
  function updateCueLoopUI(deck) {
    var root = document.querySelector('.deck-cue-loop[data-deck="' + deck + '"]');
    if (!root) return;

    var cueBtn = root.querySelector('.cl-cue');
    if (cueBtn) cueBtn.classList.toggle('is-set', S().cue[deck] != null);

    var inBtn = root.querySelector('.cl-loop-in');
    if (inBtn) inBtn.setAttribute('aria-pressed', S().loopIn[deck] != null ? 'true' : 'false');

    var outBtn = root.querySelector('.cl-loop-out');
    if (outBtn) outBtn.setAttribute('aria-pressed', S().loopOut[deck] != null ? 'true' : 'false');

    var toggleBtn = root.querySelector('.cl-loop-toggle');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-pressed', S().loopActive[deck] ? 'true' : 'false');
      // On n'active la boucle que si les deux marqueurs sont posés.
      var canLoop = (S().loopIn[deck] != null && S().loopOut[deck] != null
        && S().loopOut[deck] > S().loopIn[deck]);
      toggleBtn.disabled = !canLoop;
      toggleBtn.style.opacity = canLoop ? '1' : '0.5';
    }
  }

  // Active/désactive la boucle A↔B d'une voie. Si active, la boucle de
  // surveillance (startLoopWatch) la prend en charge.
  function setLoopActive(deck, active) {
    S().loopActive[deck] = active;
    updateCueLoopUI(deck);
    if (active) startLoopWatch();
  }

  // Efface les marqueurs de boucle ET le cue point d'une voie, puis désactive la boucle.
  function clearLoop(deck) {
    S().cue[deck] = null;
    persistCuePoint(deck, null);
    S().loopIn[deck] = null;
    S().loopOut[deck] = null;
    S().loopActive[deck] = false;
    persistLoopMarker(deck, 'in', null);
    persistLoopMarker(deck, 'out', null);
    updateCueLoopUI(deck);
  }

  // Pose un loop de N beats à partir de la position actuelle. Nécessite le
  // BPM détecté (BPMDetector.getBPM) ; si non acquis, on signale l'utilisateur.
  function setBeatLoop(deck, beats) {
    var player = S().players[deck];
    if (!player || !S().ready[deck]) return;
    var bpm = BPMDetector ? BPMDetector.getBPM(deck) : 0;
    if (!bpm) {
      // BPM non verrouillé : on tente le provisoire (moins fiable mais utile).
      if (BPMDetector && typeof BPMDetector.getProvisionalBPM === 'function') {
        bpm = BPMDetector.getProvisionalBPM(deck);
      }
    }
    if (!bpm) {
      flashLoopStatus(deck, 'BPM non détecté — impossible de calibrer la boucle.');
      return;
    }
    var beatSec = 60 / bpm;
    var pos = player.getCurrentTime() || 0;
    var loopIn = pos;
    var loopOut = Math.min(pos + beats * beatSec, player.getDuration() || Infinity);
    if (!(loopOut > loopIn)) {
      flashLoopStatus(deck, 'Impossible de définir la boucle (durée insuffisante).');
      return;
    }
    S().loopIn[deck] = loopIn;
    S().loopOut[deck] = loopOut;
    persistLoopMarker(deck, 'in', loopIn);
    persistLoopMarker(deck, 'out', loopOut);
    setLoopActive(deck, true);
    flashLoopStatus(deck, 'Boucle ' + beats + ' beat' + (beats > 1 ? 's' : '') + ' activée (' + bpm + ' BPM).');
  }

  // Affiche un message temporaire sous le bloc cue/loop (zone de statut sync
  // réutilisée si elle existe, sinon on bascule une classe sur le bloc).
  function flashLoopStatus(deck, msg) {
    var statusEl = document.getElementById('sync-status');
    if (statusEl) {
      statusEl.textContent = msg;
      statusEl.hidden = false;
      clearTimeout(statusEl._t);
      statusEl._t = setTimeout(function () { statusEl.hidden = true; }, 2500);
    }
  }

  // Boucle de surveillance des loops (une seule rAF pour les 2 voies).
  // Vérifie currentTime à ~60 Hz ; si on atteint loopOut, on re-seek loopIn.
  function startLoopWatch() {
    if (S().loopRafId) return;
    function tick() {
      S().loopRafId = requestAnimationFrame(tick);
      ['A', 'B'].forEach(function (deck) {
        if (!S().loopActive[deck]) return;
        if (S().loopIn[deck] == null || S().loopOut[deck] == null) return;
        var player = S().players[deck];
        if (!player || !S().ready[deck]) return;
        var cur = player.getCurrentTime();
        if (!isFinite(cur)) return;
        // Si on dépasse loopOut (ou qu'on est avant loopIn après un seek
        // manuel), on reboucle vers loopIn.
        if (cur >= S().loopOut[deck] || cur < S().loopIn[deck] - 0.05) {
          if (typeof player.seekTo === 'function') {
            player.seekTo(S().loopIn[deck]);
          }
        }
      });
    }
    S().loopRafId = requestAnimationFrame(tick);
  }

  function stopLoopWatch() {
    if (S().loopRafId) {
      cancelAnimationFrame(S().loopRafId);
      S().loopRafId = null;
    }
  }

  function wireDeckCueLoop(deck) {
    var root = document.querySelector('.deck-cue-loop[data-deck="' + deck + '"]');
    if (!root) return;

    // --- Bouton CUE ---
    // Clic simple : si pas de cue → mémorise la position. Si cue existe →
    // seek au cue. Double-clic → play depuis le cue (comportement console DJ).
    var cueBtn = root.querySelector('.cl-cue');
    if (cueBtn) {
      var lastCueClick = 0;
      cueBtn.addEventListener('click', function () {
        var player = S().players[deck];
        if (!player || !S().ready[deck]) return;
        var now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        var dbl = (now - lastCueClick) < 350;
        lastCueClick = now;

        if (dbl && S().cue[deck] != null) {
          // Double-clic : play depuis le cue.
          player.seekTo(S().cue[deck]);
          if (typeof player.playVideo === 'function') player.playVideo();
          return;
        }
        if (S().cue[deck] == null) {
          // Premier posé : mémorise la position courante.
          S().cue[deck] = player.getCurrentTime() || 0;
          persistCuePoint(deck, S().cue[deck]);
          updateCueLoopUI(deck);
          flashLoopStatus(deck, 'Cue point défini à ' + formatTime(S().cue[deck]) + '.');
        } else {
          // Cue déjà posé : seek au cue.
          player.seekTo(S().cue[deck]);
        }
      });
      // Maintien long (clic droit similaire) = reset du cue. On l'obtient
      // via un bouton dédié ? Non : on garde le cue simple. Reset = double
      // clic sans cue existant → on clear.
      cueBtn.addEventListener('dblclick', function (e) {
        e.preventDefault();
        // Le dblclick natif arrive APRÈS le 2e click ; si pas de cue, on
        // n'a rien à clearer — le handler click a déjà posé le cue.
        // On ne clear donc que via le bouton LOOP CLEAR (qui clear tout).
      });
    }

    // --- LOOP IN ---
    var inBtn = root.querySelector('.cl-loop-in');
    if (inBtn) {
      inBtn.addEventListener('click', function () {
        var player = S().players[deck];
        if (!player || !S().ready[deck]) return;
        var pos = player.getCurrentTime() || 0;
        // Si loopOut existe et est avant pos → on clear loopOut (invalide).
        if (S().loopOut[deck] != null && S().loopOut[deck] <= pos) {
          S().loopOut[deck] = null;
          persistLoopMarker(deck, 'out', null);
        }
        S().loopIn[deck] = pos;
        persistLoopMarker(deck, 'in', pos);
        // Invalide la boucle active si les marqueurs ne sont plus cohérents.
        if (S().loopActive[deck] && !(S().loopOut[deck] > pos)) {
          S().loopActive[deck] = false;
        }
        updateCueLoopUI(deck);
        flashLoopStatus(deck, 'Loop In à ' + formatTime(pos) + '.');
      });
    }

    // --- LOOP OUT ---
    var outBtn = root.querySelector('.cl-loop-out');
    if (outBtn) {
      outBtn.addEventListener('click', function () {
        var player = S().players[deck];
        if (!player || !S().ready[deck]) return;
        var pos = player.getCurrentTime() || 0;
        if (S().loopIn[deck] != null && pos <= S().loopIn[deck]) {
          // loopOut avant loopIn → on clear loopIn (invalide).
          S().loopIn[deck] = null;
          persistLoopMarker(deck, 'in', null);
        }
        S().loopOut[deck] = pos;
        persistLoopMarker(deck, 'out', pos);
        if (S().loopActive[deck] && !(pos > S().loopIn[deck])) {
          S().loopActive[deck] = false;
        }
        updateCueLoopUI(deck);
        flashLoopStatus(deck, 'Loop Out à ' + formatTime(pos) + '.');
      });
    }

    // --- Loop de N beats (1/2/4/8) ---
    var beatBtns = root.querySelectorAll('.cl-beat-loop');
    Array.prototype.forEach.call(beatBtns, function (btn) {
      btn.addEventListener('click', function () {
        var beats = parseInt(btn.getAttribute('data-beats'), 10);
        if (!beats) return;
        setBeatLoop(deck, beats);
      });
    });

    // --- LOOP toggle ---
    var toggleBtn = root.querySelector('.cl-loop-toggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', function () {
        if (S().loopIn[deck] == null || S().loopOut[deck] == null) return;
        if (!(S().loopOut[deck] > S().loopIn[deck])) return;
        setLoopActive(deck, !S().loopActive[deck]);
      });
    }

    // --- LOOP CLEAR ---
    var clearBtn = root.querySelector('.cl-loop-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        clearLoop(deck);
        flashLoopStatus(deck, 'Boucle effacée.');
      });
    }

    // Restauration initiale depuis le localStorage (sans activer la boucle).
    S().cue[deck] = loadCuePoint(deck);
    S().loopIn[deck] = loadLoopMarker(deck, 'in');
    S().loopOut[deck] = loadLoopMarker(deck, 'out');
    S().loopActive[deck] = false;
    updateCueLoopUI(deck);
  }

  function init(options) {
    bind();
    deps = options || {};
    wireDeckDj('A');
    wireDeckDj('B');
    wireDeckCueLoop('A');
    wireDeckCueLoop('B');
    wireSyncBpmButton();
  }

  window.DeckDj = {
    init: init,
    startBpmDetection: startBpmDetection,
    stopBpmDetection: stopBpmDetection,
    applyEq: applyEq,
    applyDjFilter: applyDjFilter,
    applyGain: applyGain,
    applyPitch: applyPitch,
    restoreDeckDj: restoreDeckDj,
    updateCueLoopUI: updateCueLoopUI,
    startLoopWatch: startLoopWatch,
    stopLoopWatch: stopLoopWatch,
    flashLoopStatus: flashLoopStatus,
    persistCuePoint: persistCuePoint,
    persistLoopMarker: persistLoopMarker,
    loadCuePoint: loadCuePoint,
    loadLoopMarker: loadLoopMarker,
    setLoopActive: setLoopActive,
    clearLoop: clearLoop,
  };
})();
