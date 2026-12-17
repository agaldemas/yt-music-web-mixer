/* English summary: Define mixer defaults, storage keys, API endpoints, and playback settings. */
/* config.js — constantes, lecture clé API depuis localStorage */
window.YT_CONFIG = {
  STORAGE_KEYS: {
    API_KEY: 'youtubeApiKey',
    ACOUSTID_APP_KEY: 'acoustidAppKey',
    ACOUSTID_USER_KEY: 'acoustidUserKey',
    LAST_VIDEO_A: 'lastVideoIdA',
    LAST_VIDEO_B: 'lastVideoIdB',
    LAST_QUERY_A: 'lastSearchQueryA',
    LAST_QUERY_B: 'lastSearchQueryB',
    LAST_SEEK_A: 'lastSeekA',
    LAST_SEEK_B: 'lastSeekB',
    CROSSFADE_STEP_PERCENT: 'crossfadeStepPercent',
    CROSSFADE_STEP_INTERVAL_MS: 'crossfadeStepIntervalMs',
    AUTO_XF: 'autoXf', // crossfade progressif armé (case à cocher)
    FORCE_PIPED: 'forcePipedSearch', // forcer la recherche via Piped même si clé API présente
    PLAYER_MODE: 'playerMode', // mode de lecture : 'auto' | 'piped' | 'iframe'
    LANGUAGE: 'ytwm.language',
    // Mode Piped DJ (phase 6) : EQ 3 bandes + filtre DJ par voie.
    EQ_LOW_A: 'eqLowA', EQ_MID_A: 'eqMidA', EQ_HIGH_A: 'eqHighA', DJ_FILTER_A: 'djFilterA',
    EQ_LOW_B: 'eqLowB', EQ_MID_B: 'eqMidB', EQ_HIGH_B: 'eqHighB', DJ_FILTER_B: 'djFilterB',
    // Mode Piped DJ (16.6) : gain de voie (défaut 0 dB = neutre).
    GAIN_A: 'gainA', GAIN_B: 'gainB',
    // Mode Piped DJ (phase 7) : pitch / tempo par voie (en %, -8..+8).
    PITCH_A: 'pitchA', PITCH_B: 'pitchB',
    // Mode Piped DJ (phase 10) : cue points & boucles par voie.
    CUE_A: 'cueA', CUE_B: 'cueB',
    LOOP_IN_A: 'loopInA', LOOP_OUT_A: 'loopOutA',
    LOOP_IN_B: 'loopInB', LOOP_OUT_B: 'loopOutB',
    // Voice-Over (micro) : état armé + balance musique ↔ micro (0..100).
    VOICEOVER_ENABLED: 'voiceoverEnabled',
    VOICEOVER_BALANCE: 'voiceoverBalance',
    // Voice FX (Phase 2) : mode d'effet + paramètres.
    VOICEOVER_EFFECT: 'voiceoverEffect',
    VOICEOVER_PITCH: 'voiceoverPitch',
    VOICEOVER_DISTORTION: 'voiceoverDistortion',
    // Mix automatique de la playlist : durée du crossfade en secondes.
    PLAYLIST_MIX_FADE_SEC: 'playlistMixFadeSec',
  },
  // Vidéos de test chargées au démarrage (cue, sans lecture auto)
  TEST_VIDEO_A: 'lfmxnzJAbl8',
  TEST_VIDEO_B: 'sBBxnnIQ-Vk',
  // Mode de lecture par défaut quand aucune préférence n'est persistée.
  // 'auto' → Piped Audio (DSP) si reachable, sinon IFrame YouTube (volume-only).
  // Valeurs possibles : 'auto' | 'piped' | 'iframe' | 'soundcloud'.
  PLAYER_MODE_DEFAULT: 'auto',
  // Crossfade progressif par paliers. La valeur cible du slider est atteinte
  // par incréments de stepPercent toutes les stepIntervalMs ms (via setInterval).
  // Si stepPercent >= 100 ou stepIntervalMs <= 0 → application instantanée.
  CROSSFADE_STEP_PERCENT: 100,
  CROSSFADE_STEP_INTERVAL_MS: 0,
  // Crossfade progressif armé (tâche 18) : quand true (case « Auto XF »
  // cochée dans la barre de mixage), déplacer le slider crossfade atteint sa
  // cible par paliers (stepPercent / stepIntervalMs) au lieu d'un saut
  // instantané. Applicable dans les deux modes (Piped + IFrame).
  AUTO_XF_DEFAULT: false,
  // Mix automatique de la playlist (tâche 28) : durée du fondu enchaîné entre
  // deux morceaux, en secondes. Bornes volontairement étroites : en dessous de
  // 1 s c'est un saut, au-delà de 15 s le mix n'enchaîne plus.
  PLAYLIST_MIX_FADE_SEC_DEFAULT: 4,
  PLAYLIST_MIX_FADE_SEC_MIN: 1,
  PLAYLIST_MIX_FADE_SEC_MAX: 15,
  // ===== Enchaînement sans blanc (mix de playlist, §28.12) =====
  // On supprime les blancs, pas l'imprécision d'horloge : perdre jusqu'à ~1 s de
  // musique par transition est acceptable. Voir js/track-silence.js.
  // Seuil et fenêtres de mesure du signal.
  MIX_SILENCE_DB: -45,          // RMS par trame sous lequel on ne considère plus de son
  MIX_SILENCE_MIN_SEC: 0.25,    // en dessous : creux musical, pas un trou
  MIX_SILENCE_MEASURE_SEC: 12,  // fenêtre analysée autour du cue de départ
  MIX_SILENCE_HEAD_MAX_SEC: 30, // jamais plus de 30 s de tête sautées
  MIX_SILENCE_TAIL_MAX_SEC: 30, // jamais plus de 30 s de fin retirées
  MIX_TAIL_WINDOW_SEC: 45,      // fenêtre analysée avant la fin programmée
  MIX_TAIL_GUARD_SEC: 0.3,      // marge rendue pour ne pas couper un son perceptible
  // Analyse spectrale de la fin (FFT radix-2 maison, 8 kHz).
  MIX_SPECTRUM_FFT: 1024,
  MIX_SPECTRUM_HOP: 512,
  MIX_END_MEDIAN_DROP_DB: 25,   // sous la médiane du morceau : plus de la musique
  MIX_END_HIGH_RATIO_MIN: 0.05, // part minimale de 2–8 kHz pour rester « musical »
  MIX_END_CENTROID_MIN_HZ: 300, // ou centroïde au-dessus de 300 Hz
  // Buffer complet gardé pour la mesure : au-delà, on ne mesure plus que sur
  // les pics du tracé d'onde (2,4 Ko, indépendant de la durée).
  MIX_MEASURE_BUFFER_MAX_BYTES: 64 * 1024 * 1024,
  // Rendez-vous de bascule (s) et seuil d'écriture des bornes mesurées.
  MIX_LOOKAHEAD_SEC: 1.5,
  MIX_CUE_WRITE_MIN_DELTA_SEC: 1,
  // Timeout de chargement de l'API IFrame (ms)
  API_LOAD_TIMEOUT_MS: 10000,
  // Pitch / tempo (phase 7) : plage du slider en % autour de 0.
  // ±8% est le standard des sliders pitch DJ physiques (Technics SL-1200),
  // mais on l'élargit à ±15% pour permettre des ajustements de tempo plus
  // larges (beatmatch entre morceaux éloignés, transitions rapide/lent).
  PITCH_RANGE_PERCENT: 15,
  // Gain de voie (16.6) : plage ±dB du slider et valeur par défaut (neutre).
  // Le gain sert à compenser le volume entre les 2 voies AVANT le crossfader.
  GAIN_RANGE_DB: 10,
  GAIN_DEFAULT_DB: 0,
  // Scratch PCM complet uniquement pour les pistes de 10 minutes maximum.
  SCRATCH_MAX_DURATION_SEC: 10 * 60,
  // Limite produit du mode DJ local.
  MAX_TRACK_DURATION_SEC: 30 * 60,
  // playerVars minimum vital. `origin` est ajouté au runtime par youtube.js
  // uniquement quand on est en http(s) ; en file:// il déclenche l'erreur 153.
  PLAYER_VARS: {
    rel: 0,
    playsinline: 1,
  },
  // ===== Constantes partagées Piped (search.js + piped-streams.js) =====
  //
  // Instances de l'API Piped (frontend YouTube alternatif). CORS activé (*),
  // renvoie du JSON propre. On les essaie en cascade : la première qui répond
  // gagne.
  //
  // ⚠ Au 2026-08-12, sondage multi-instances : seule `api.piped.private.coffee`
  // répond réellement. Les 4 autres de la liste originale (kavin.rocks,
  // reallyaweso.me, leptons.org, adminforge.de) sont HS (502 / fetch failed /
  // 404). On garde une liste courte avec un seul fallback connu — ajouter
  // plus d'instances mortes ne fait que perdre 8s à chaque requête (timeout).
  // À mettre à jour régulièrement (cf. issues GitHub Piped-Instances).
  PIPED_INSTANCES: [
    'api.piped.private.coffee',  // seule instance publique fiable au 2026-08-12
  ],
  // Timeout par tentative d'instance Piped (ms). On reste court pour enchaîner
  // vite sur la suivante si elle ne répond pas.
  PIPED_INSTANCE_TIMEOUT_MS: 8000,
  // Durée de validité estimée d'une URL de flux Piped (avant expiration,
  // après laquelle un re-fetch est requis). Les URLs CDN YouTube expirent
  // généralement au bout de quelques heures ; on reste conservateur à 2h.
  PIPED_STREAM_TTL_MS: 2 * 60 * 60 * 1000,

  // ===== Backend d'extraction local (server/server.js — yt-dlp) =====
  //
  // Contourne le blocage anti-bot YouTube des instances Piped publiques :
  // l'extraction yt-dlp tourne en local, sur l'IP de l'utilisateur. Le
  // serveur Express sert AUSSI le frontend en statique, donc quand l'app
  // est servie par ce backend, app + API sont same-origin (le relais audio
  // /api/audio/:id rend le flux exploitable par Web Audio sans taint).
  //
  // On n'active le backend local QUE si l'app est servie en http(s) —
  // /api/streams/:id est relatif et n'existerait pas en file://.
  //
  // Timeout généreux : yt-dlp peut mettre 20-30s (extraction + résolution
  // anti-bot éventuelle). On reste sous les 45s pour ne pas bloquer l'UI
  // indéfiniment avant de retomber sur la cascade Piped.
  LOCAL_BACKEND_TIMEOUT_MS: 45000,
};
