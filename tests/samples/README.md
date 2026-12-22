# tests/samples — fixtures audio réelles

Fichiers audio servant aux tests d'identification (`tests/test_identify_samples.js`).
Ils vivent dans le dépôt : **aucun test ne dépend du volume USB `MUSIC_DIV3`**
ni d'un fichier présent sur la machine.

| Fichier | Format | Rôle |
|---|---|---|
| `08-piste-8.mp3` | MP3 | Nom neutre, cas réel du volume (aucune identité garantie) |
| `09-piste-9.mp3` | MP3 | Nom neutre, cas réel du volume |
| `10-piste-10.mp3` | MP3 | Nom neutre, cas réel du volume |
| `awilo-longomba-coupe-bibamba.mp3` | MP3 | Identité connue : Awilo Longomba — Coupé Bibamba |
| `awilo-coupe-bibamba-30s.wav` | WAV | 30 premières secondes du titre précédent, converti avec ffmpeg : prouve qu'un WAV est identifiable |
| `papi.wav` | WAV | WAV réel du volume, conservé comme exemple de fichier réel pour les fonctions à venir (identité non garantie) |

## Conventions

- **Jamais de chemin absolu** vers un volume externe dans un test : copier la
  fixture dans un dossier temporaire (`fs.mkdtempSync`) quand il faut un
  dossier musique.
- Une fixture absente ne doit pas faire échouer la suite : le test s'arrête en
  succès avec un message `SKIP:`.
- L'identification en ligne (Shazam, puis AcoustID si les clés sont fournies)
  est facultative :

  ```bash
  YTWM_ONLINE_TESTS=1 node tests/test_identify_samples.js
  ```

- Poids : ces six fichiers pèsent ~19 Mo. Ils sont volontairement complets
  (empreinte Chromaprint sur la durée réelle), sauf le WAV de 30 s.

## Lecture réelle (voie DJ)

`tests/test_library_samples.js` sert ces fixtures par la vraie route du backend
(`MUSIC_ROOT=tests/samples`, donc `GET /api/library/file`) et vérifie : octets
identiques au fichier, `Range` → 206 avec `Content-Range` juste, jeton exigé,
traversée `..` et chemin absolu refusés. C'est la moitié serveur de la lecture
locale, celle que consomme `loadLocalUrl` (`js/deck-playback.js`).

⚠️ **Un navigateur sans pipeline média ne peut pas jouer ces fichiers**, même en
`blob:`. Vérifié le 2026-12-21 sur HeadlessChrome 159 utilisé par l'outillage :
un `<audio>` neuf, créé avec une URL `blob:` pourtant valide, reste à
`readyState 0` et n'émet aucun événement, alors que `fetch()` sur la même route
rend 6,9 Mo de WAV et que `AudioContext.decodeAudioData()` décode le MP3
(264,0 s, 2 canaux, 44,1 kHz, RMS 0,208, crête 1,0). Pour une vérification de
lecture *avec* son, il faut un navigateur en mode fenêtré.

