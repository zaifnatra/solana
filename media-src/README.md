# Source media

This directory holds the original PNG source images moved out of `web/public/images/` so Vite builds no longer copy unused multi-megabyte PNGs into `web/dist/`.

To regenerate the display-sized WebP files in `web/public/images/`, install Pillow in a Python environment and run:

```sh
python3 scripts/optimize-media.py
```

`web/public/images/background.mp4` remains in `web/public/images/` because the app serves it directly.
