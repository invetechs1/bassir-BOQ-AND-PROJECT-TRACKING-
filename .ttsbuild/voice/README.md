# Saudi male voice-over (reusable)

A clear, natural **Saudi Arabic male** voice-over generator, reusable by any system.
This is the exact voice used for the Bassir system-guide narration.

- **Model:** [`Rabe3/saudi-xtts-v2`](https://huggingface.co/Rabe3/saudi-xtts-v2) — XTTS v2, **24 kHz**. Downloaded and cached on first run (~5.6 GB).
- **Voice:** cloned from `ref_male.wav` (bundled here — a natural male Saudi reference,
  bootstrapped from XTTS itself for higher naturalness).
- **Default pace:** `speed=0.95`.
- **Tuning:** `temperature=0.80, top_p=0.88, top_k=50, repetition_penalty=5.0` — the
  settings that scored the highest predicted naturalness (SQUIM-MOS ≈ **4.1/5**, up from
  ≈3.8 with the first XTTS pass and ≈2.8 with the earlier VITS model).

### Naturalness, honestly
This is close to natural human speech but not a guaranteed 100% indistinguishable voice —
that ceiling isn't reliably reachable with current open models. The biggest remaining
lever is the **reference**: the bundled one is bootstrapped/synthetic because no real
human *male* Saudi reference ships with the model (the model's own references are female).
Drop in a clean 6–20 s recording of a real male speaker (`--ref yours.wav`) for the most
natural result. To re-measure after any change, score candidates with torchaudio's
`SQUIM_SUBJECTIVE` MOS and keep the highest.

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
python3 say.py --text "..." --out out.wav --speed 0.90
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
