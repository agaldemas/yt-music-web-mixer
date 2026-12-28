# Local backend security invariants

## 🔒 Local backend security invariants


Full rationale (CSP, `worker-src`/`blob:` for the Tone.js clock, token model): `SECURITY.md`.

- Access is bounded by `restrictToPrivateNetwork`, the first middleware in `createApp()`: any peer outside loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fe80::/10`, `fc00::/7` gets HTTP 403 `private-network-only`. Never expose this to the public Internet; keep router port forwarding off.
- No hostname check: a LAN request legitimately carries the Mac's IP as `Host` (the old `validateLocalHost` / HTTP 421 filter was removed on purpose and must not come back). The two layers are the source-address filter and `X-Local-Token`.
- Explicit static allowlist; never `express.static(ROOT)`. No wildcard CORS on `/api`; the token stays in memory only, cookies are opt-in.
- Bounded cache, scratch slices capped at 10 min; local files have no duration limit.
