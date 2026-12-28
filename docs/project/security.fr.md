# Invariants de sécurité du backend local

## 🔒 Invariants de sécurité du backend local


Justification complète (CSP, `worker-src`/`blob:` pour l'horloge Tone.js, modèle de jeton) : `SECURITY.md`.

- L'accès est borné par `restrictToPrivateNetwork`, le premier middleware de `createApp()` : tout pair hors loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fe80::/10`, `fc00::/7` reçoit HTTP 403 `private-network-only`. Ne jamais exposer ce serveur sur l'Internet public ; garder le transfert de port du routeur désactivé.
- Aucun contrôle de nom d'hôte : une requête du LAN porte légitimement l'IP du Mac comme `Host` (l'ancien filtre `validateLocalHost` / HTTP 421 a été retiré volontairement et ne doit pas revenir). Les deux couches sont le filtre d'adresse source et `X-Local-Token`.
- Liste blanche statique explicite ; jamais `express.static(ROOT)`. Aucun CORS `*` sur `/api` ; le jeton reste en mémoire uniquement, les cookies sont opt-in.
- Cache borné, tranches de scratch plafonnées à 10 min ; les fichiers locaux n'ont pas de limite de durée.
