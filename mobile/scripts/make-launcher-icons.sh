#!/usr/bin/env bash
# English summary: Build the Android launcher icon from the web favicon.
#
# Source: ../favicon.ico (a flat DJ-mixer badge on a white field). The white
# field is flood-filled to transparency from the corners, so the badge keeps its
# own outline and the icon does not ship as a white square.
#
# Only the adaptive foreground is generated (`mipmap-*/ic_launcher_foreground`).
# The launcher icon itself is `mipmap-anydpi-v26/ic_launcher{,_round}.xml`, on a
# white background drawable: minSdk is 26, so every supported device understands
# adaptive icons. Legacy per-density `ic_launcher.png` bitmaps must NOT come
# back — a density-specific bitmap wins over `anydpi-v26` during resource
# selection, and the launcher then shows the old square art at 90 % (measured:
# the badge covered 85 % of the circle instead of 58 %).
#
# Requires ImageMagick 7 (`magick`). Rerun after changing the favicon:
#   bash mobile/scripts/make-launcher-icons.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SOURCE="$ROOT/favicon.ico"
RES="$ROOT/mobile/android/app/src/main/res"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

[ -f "$SOURCE" ] || { echo "favicon introuvable : $SOURCE" >&2; exit 1; }
command -v magick >/dev/null || { echo "ImageMagick 7 (magick) requis" >&2; exit 1; }

# 1. Motif seul : le blanc du champ devient transparent, sans toucher au liseré
#    blanc du badge (le remplissage ne traverse pas le contour sombre).
magick "$SOURCE" -alpha set -bordercolor white -border 1 \
  -fuzz 8% -fill none -draw "alpha 0,0 floodfill" \
  -shave 1x1 -trim +repage "$WORK/badge.png"

# 2. Avant-plan adaptatif : canevas 108dp. Le lanceur ne montre que le cercle
#    sûr de 72dp, donc 48 % du canevas donnent un badge à ~70 % du cercle
#    visible — la proportion de l'icône YT Music voisine (mesurée 71,7 %). À
#    58 % le badge occupait 85 % du cercle et paraissait collé aux bords.
for spec in mdpi:48 hdpi:72 xhdpi:96 xxhdpi:144 xxxhdpi:192; do
  density="${spec%%:*}"
  size="${spec##*:}"
  canvas=$(( size * 108 / 48 ))
  inner=$(( canvas * 48 / 100 ))
  magick "$WORK/badge.png" -resize "${inner}x${inner}" \
    -background none -gravity center -extent "${canvas}x${canvas}" \
    -strip "PNG32:$RES/mipmap-$density/ic_launcher_foreground.png"
  # Les anciennes icônes bitmap carrées n'ont plus leur place : elles
  # masqueraient l'icône adaptative (voir l'en-tête).
  rm -f "$RES/mipmap-$density/ic_launcher.png" "$RES/mipmap-$density/ic_launcher_round.png"
done

echo "Avant-plans adaptatifs générés dans $RES (mdpi → xxxhdpi)."
