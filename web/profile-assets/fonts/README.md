# Curated profile fonts

20 open-license font families (36 static WOFF2 files) for MTL Minted customizable profiles. In production these files are published to `files.<domain>/fonts/`; in local development the Vite profiles plugin serves them from this directory.

## Upstream source

All source fonts and license texts were downloaded from [`google/fonts`](https://github.com/google/fonts) at pinned commit `97b86ff6f36da243cc5de16185f9e82eebec2970` (2026-12-12).

- 19 families are licensed under the **SIL Open Font License 1.1** (`LICENSES/{id}.txt`).
- `permanent-marker` is licensed under the **Apache License 2.0** (`LICENSES/permanent-marker.txt`).

## Subset and build parameters

- **Unicode subset:** `U+0020-007E,U+00A0-00FF,U+0100-017F,U+2000-206F,U+20AC`
  (Basic Latin, Latin-1 Supplement, Latin Extended-A, General Punctuation, and the Euro sign).
- **French coverage:** Verified across all 36 files for `à é è ê ç œ « »` and `À É È Ê Ç Œ`.
- **Variable fonts:** Instanced to static TTFs at `wght=400` and `wght=700` (with any other axes such as `opsz`, `SOFT`, or `WONK` pinned to their default values) before subsetting. No `fvar` table remains in any output file.
- **OpenType layout features retained:** `kern,liga,clig,mark,mkmk,locl`. Hinting and `DSIG` tables are dropped; only essential `name` IDs (`0,1,2,4,6,13,14`) are kept.

## Reproducing the files

Install `fonttools` and `brotli` in a Python virtual environment outside the repository:

```sh
python3 -m venv /tmp/mtl-fonts-venv
/tmp/mtl-fonts-venv/bin/python -m pip install fonttools brotli
```

For a variable font (example: `inter` at weight `400`), instance first and then subset:

```sh
fonttools varLib.instancer \
  "Inter[opsz,wght].ttf" \
  wght=400 opsz=14 \
  -o Inter-400.ttf

pyftsubset Inter-400.ttf \
  --output-file=web/profile-assets/fonts/inter-400.woff2 \
  --flavor=woff2 \
  --unicodes="U+0020-007E,U+00A0-00FF,U+0100-017F,U+2000-206F,U+20AC" \
  --layout-features="kern,liga,clig,mark,mkmk,locl" \
  --no-hinting \
  --drop-tables+=DSIG \
  --name-IDs="0,1,2,4,6,13,14"
```

For a static font (example: `bebas-neue` at weight `400`), run `pyftsubset` directly on `BebasNeue-Regular.ttf`.

### Verification command

```sh
python3 -c '
from pathlib import Path
from fontTools.ttLib import TTFont

fonts = sorted(Path("web/profile-assets/fonts").glob("*.woff2"))
assert len(fonts) == 36, len(fonts)
for p in fonts:
    assert p.read_bytes()[:4] == b"wOF2", p.name
    f = TTFont(p)
    assert "fvar" not in f, p.name
    cmap = f.getBestCmap()
    missing = [c for c in "àéèêçœ«»ÀÉÈÊÇŒ" if ord(c) not in cmap]
    assert not missing, (p.name, missing)
print("OK:", len(fonts), "WOFF2 files verified.")
'
```

## Inventory

| ID | Category | Upstream path (`google/fonts`) | License | 400 size | 700 size |
| --- | --- | --- | --- | ---: | ---: |
| `inter` | sans | `ofl/inter/Inter[opsz,wght].ttf` | [OFL 1.1](LICENSES/inter.txt) | 16,540 B (16.2 KiB) | 17,052 B (16.7 KiB) |
| `work-sans` | sans | `ofl/worksans/WorkSans[wght].ttf` | [OFL 1.1](LICENSES/work-sans.txt) | 17,844 B (17.4 KiB) | 18,724 B (18.3 KiB) |
| `dm-sans` | sans | `ofl/dmsans/DMSans[opsz,wght].ttf` | [OFL 1.1](LICENSES/dm-sans.txt) | 13,940 B (13.6 KiB) | 14,204 B (13.9 KiB) |
| `space-grotesk` | sans | `ofl/spacegrotesk/SpaceGrotesk[wght].ttf` | [OFL 1.1](LICENSES/space-grotesk.txt) | 13,904 B (13.6 KiB) | 13,316 B (13.0 KiB) |
| `manrope` | sans | `ofl/manrope/Manrope[wght].ttf` | [OFL 1.1](LICENSES/manrope.txt) | 14,636 B (14.3 KiB) | 14,784 B (14.4 KiB) |
| `fraunces` | serif | `ofl/fraunces/Fraunces[SOFT,WONK,opsz,wght].ttf` | [OFL 1.1](LICENSES/fraunces.txt) | 20,328 B (19.9 KiB) | 20,624 B (20.1 KiB) |
| `playfair-display` | serif | `ofl/playfairdisplay/PlayfairDisplay[wght].ttf` | [OFL 1.1](LICENSES/playfair-display.txt) | 21,208 B (20.7 KiB) | 22,776 B (22.2 KiB) |
| `lora` | serif | `ofl/lora/Lora[wght].ttf` | [OFL 1.1](LICENSES/lora.txt) | 21,888 B (21.4 KiB) | 22,100 B (21.6 KiB) |
| `eb-garamond` | serif | `ofl/ebgaramond/EBGaramond[wght].ttf` | [OFL 1.1](LICENSES/eb-garamond.txt) | 22,780 B (22.2 KiB) | 24,348 B (23.8 KiB) |
| `jetbrains-mono` | mono | `ofl/jetbrainsmono/JetBrainsMono[wght].ttf` | [OFL 1.1](LICENSES/jetbrains-mono.txt) | 9,860 B (9.6 KiB) | 10,084 B (9.8 KiB) |
| `ibm-plex-mono` | mono | `ofl/ibmplexmono/IBMPlexMono-{Regular,Bold}.ttf` | [OFL 1.1](LICENSES/ibm-plex-mono.txt) | 9,956 B (9.7 KiB) | 10,016 B (9.8 KiB) |
| `space-mono` | mono | `ofl/spacemono/SpaceMono-{Regular,Bold}.ttf` | [OFL 1.1](LICENSES/space-mono.txt) | 9,152 B (8.9 KiB) | 9,280 B (9.1 KiB) |
| `bebas-neue` | display | `ofl/bebasneue/BebasNeue-Regular.ttf` | [OFL 1.1](LICENSES/bebas-neue.txt) | 8,432 B (8.2 KiB) | — |
| `archivo-black` | display | `ofl/archivoblack/ArchivoBlack-Regular.ttf` | [OFL 1.1](LICENSES/archivo-black.txt) | 11,648 B (11.4 KiB) | — |
| `syne` | display | `ofl/syne/Syne[wght].ttf` | [OFL 1.1](LICENSES/syne.txt) | 11,872 B (11.6 KiB) | 12,576 B (12.3 KiB) |
| `unbounded` | display | `ofl/unbounded/Unbounded[wght].ttf` | [OFL 1.1](LICENSES/unbounded.txt) | 22,324 B (21.8 KiB) | 23,792 B (23.2 KiB) |
| `abril-fatface` | display | `ofl/abrilfatface/AbrilFatface-Regular.ttf` | [OFL 1.1](LICENSES/abril-fatface.txt) | 16,132 B (15.8 KiB) | — |
| `caveat` | handwriting | `ofl/caveat/Caveat[wght].ttf` | [OFL 1.1](LICENSES/caveat.txt) | 27,584 B (26.9 KiB) | 29,624 B (28.9 KiB) |
| `permanent-marker` | handwriting | `apache/permanentmarker/PermanentMarker-Regular.ttf` | [Apache 2.0](LICENSES/permanent-marker.txt) | 29,268 B (28.6 KiB) | — |
| `kalam` | handwriting | `ofl/kalam/Kalam-{Regular,Bold}.ttf` | [OFL 1.1](LICENSES/kalam.txt) | 16,904 B (16.5 KiB) | 15,352 B (15.0 KiB) |

Total across all 36 files: **614,852 bytes (600.4 KiB)**, average **16.7 KiB**, max **28.9 KiB** (`caveat-700.woff2`). Every 2-file combination stays under the 60 KB font budget in `docs/PROFILES_PLAN.md` §3.
