# Saudi male voice-over (reusable)

A clear, natural **Saudi Arabic male** voice-over generator, reusable by any system.
This is the exact voice used for the Bassir system-guide narration.

- **Model:** [`Rabe3/saudi-xtts-v2`](https://huggingface.co/Rabe3/saudi-xtts-v2) — XTTS v2, **24 kHz**. Downloaded and cached on first run (~5.6 GB).
- **Voice:** cloned from `ref_male.wav` (bundled here — a clean male Saudi reference).
- **Default pace:** `speed=0.90` (slightly slow for clarity).

## One-time setup

```bash
pip install -r requirements.txt       # coqui-tts[codec], transformers==4.57.1, torch, torchaudio, soundfile
export HF_HUB_DISABLE_XET=1            # force the classic HF CDN for the download
```

> ⚠️ **transformers must stay on 4.57.x.** XTTS (coqui-tts 0.28) is incompatible with
> transformers 5.x (the generation/cache API changed and inference crashes).

On a **limited-network** cloud environment, allow these hosts for the first-run download:
`huggingface.co`, `cdn-lfs.huggingface.co`, `cdn-lfs-us-1.huggingface.co`,
`us.aws.cdn.hf.co`, `cas-server.xethub.hf.co`, `cas-bridge.xethub.hf.co`.
After the model is cached locally, no network is needed.

## Usage

```bash
# one line → one file
python3 say.py --text "نظام بصير لإدارة المشاريع" --out out.wav

# many lines (one per line) → s0.wav, s1.wav, ... in a folder
python3 say.py --file lines.txt --out-dir aud/

# slower / faster (smaller = slower & clearer)
python3 say.py --text "..." --out out.wav --speed 0.85
```

### As a library

```python
from say import SaudiVoice
v = SaudiVoice()                       # loads the model once
v.to_file("مرحبا بك في النظام", "hello.wav", speed=0.90)
wav = v.say("جملة ثانية")             # -> numpy float32 @ 24 kHz
```

## Change the voice

Replace `ref_male.wav` with any 6–15 s clean mono wav of the target speaker, or pass
`--ref other.wav`. XTTS clones that speaker's timbre; output stays 24 kHz Saudi Arabic.

## Notes
- CPU inference is ~1–2 s of compute per spoken second; a GPU is much faster.
- Env overrides: `SAUDI_XTTS_MODEL`, `SAUDI_XTTS_DIR` (cache path), `SAUDI_XTTS_REF`.
