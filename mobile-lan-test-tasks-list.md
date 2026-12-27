# Test du mixer complet sur mobile (Wi-Fi privé)

Objectif : tester depuis le téléphone l’application complète, recherche SoundCloud et lecture DJ comprises. Un aperçu statique ne convient pas.

- [ ] Dans une session dont les consignes actives autorisent le test LAN, ajouter une option `./start.sh --lan` sans argument IP. Garder `127.0.0.1` par défaut. En mode LAN explicite, lancer le serveur Express complet sur `0.0.0.0:5400` à l’aide du réglage `HOST` existant (`server/server.js:60`, `start.sh:32–34`). Afficher l’adresse que le téléphone doit ouvrir, pas `0.0.0.0`. Ne pas toucher à la sélection de yt-dlp ni au séquenceur.
- [ ] Préserver les modifications locales : le filtre Host HTTP 421 est déjà commenté (`server/server.js:894`) et son test vérifie qu’une requête avec l’adresse LAN n’est plus rejetée. Ne pas supprimer le contrôle du jeton API, ni ajouter de serveur secondaire. Mode temporaire sur Wi-Fi privé uniquement, conformément à `CLAUDE.md` et `SECURITY.md`.
- [ ] Tester le lancement normal puis le lancement LAN : contrôler l’adresse d’écoute dans chaque cas. Vérifier sur l’adresse LAN que `/` et `/api/health` répondent, puis faire une recherche SoundCloud et charger un morceau en DJ. Sur le téléphone, ouvrir `http://192.168.1.21:5400` si l’adresse du Mac n’a pas changé. Distinguer les vérifications depuis le Mac de la recette réellement faite sur téléphone. Lancer `npm run check:syntax` et `npm test`.

Retour au mode local : arrêter le serveur et relancer `./start.sh` sans option. Aucun commit ni lancement permanent sans demande distincte.
