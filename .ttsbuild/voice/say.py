#!/usr/bin/env python3
"""
Reusable Saudi Arabic voice-over generator (male) using XTTS v2.

Model : Rabe3/saudi-xtts-v2  (XTTS v2, 24 kHz) — downloaded & cached on first run.
Voice : cloned from ref_male.wav (a clean male Saudi reference next to this file).

This is the exact setup used for the Bassir system-guide narration. It is written to
be reused by ANY system that needs a clear, natural Saudi male voice-over.

Usage
-----
  # one line to one file
  python3 say.py --text "نظام بصير لإدارة المشاريع" --out out.wav

  # many lines (one per line) to a folder: writes s0.wav, s1.wav, ...
  python3 say.py --file lines.txt --out-dir aud/

  # tune pace (smaller = slower/clearer; 0.90 is the Bassir default)
  python3 say.py --text "..." --out out.wav --speed 0.90

Environment (see README.md for the one-time setup)
--------------------------------------------------
  pip install "coqui-tts[codec]" torchaudio "transformers==4.57.1" soundfile
  export HF_HUB_DISABLE_XET=1           # force classic HF CDN (Xet host may be blocked)
Networks that are "limited" must allow these hosts for the first-run download:
  huggingface.co, cdn-lfs.huggingface.co, cdn-lfs-us-1.huggingface.co,
  us.aws.cdn.hf.co, cas-server.xethub.hf.co, cas-bridge.xethub.hf.co
"""
import os, sys, argparse, time
import numpy as np, soundfile as sf, torch

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_ID  = os.environ.get("SAUDI_XTTS_MODEL", "Rabe3/saudi-xtts-v2")
CACHE_DIR = os.environ.get("SAUDI_XTTS_DIR", "/tmp/xtts/rabe3")
DEF_REF   = os.environ.get("SAUDI_XTTS_REF", os.path.join(HERE, "ref_male.wav"))
SR = 24000

# torch >= 2.6 defaults weights_only=True which breaks the XTTS checkpoint load.
_orig_load = torch.load
def _patched_load(*a, **k):
    k["weights_only"] = False
    return _orig_load(*a, **k)
torch.load = _patched_load


def _ensure_model():
    if os.path.exists(os.path.join(CACHE_DIR, "model.pth")):
        return CACHE_DIR
    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
    from huggingface_hub import snapshot_download
    for attempt in range(6):
        try:
            return snapshot_download(MODEL_ID, local_dir=CACHE_DIR)
        except Exception as e:
            print(f"[download retry {attempt}] {str(e)[:100]}", flush=True)
            time.sleep(60)
    raise SystemExit("Could not download the XTTS model.")


class SaudiVoice:
    """Load once, synthesize many times."""
    def __init__(self, ref=DEF_REF):
        from TTS.tts.configs.xtts_config import XttsConfig
        from TTS.tts.models.xtts import Xtts
        mdir = _ensure_model()
        cfg = XttsConfig(); cfg.load_json(os.path.join(mdir, "config.json"))
        self.cfg = cfg
        self.model = Xtts(cfg)
        self.model.load_checkpoint(cfg, checkpoint_dir=mdir, eval=True, use_deepspeed=False)
        self.model.cpu()
        self.gpt_latent, self.spk_emb = self.model.get_conditioning_latents(audio_path=[ref])

    def say(self, text, speed=0.95, temperature=0.80, top_p=0.88, top_k=50,
            repetition_penalty=5.0):
        # Defaults tuned for maximum naturalness (highest SQUIM-MOS in sweeps).
        out = self.model.inference(
            text, "ar", self.gpt_latent, self.spk_emb,
            temperature=temperature, length_penalty=1.0,
            repetition_penalty=repetition_penalty, top_p=top_p, top_k=top_k,
            speed=speed, enable_text_splitting=True,
        )
        wav = np.asarray(out["wav"], dtype=np.float32)
        peak = float(np.abs(wav).max())
        if peak > 1e-4:
            wav = wav / peak * 0.95
        return wav

    def to_file(self, text, path, **kw):
        sf.write(path, self.say(text, **kw), SR)
        return path


def main():
    ap = argparse.ArgumentParser(description="Saudi male XTTS voice-over")
    ap.add_argument("--text")
    ap.add_argument("--file", help="UTF-8 file, one line per clip")
    ap.add_argument("--out", default="out.wav", help="output wav (with --text)")
    ap.add_argument("--out-dir", help="output folder for s0.wav.. (with --file)")
    ap.add_argument("--ref", default=DEF_REF, help="speaker reference wav")
    ap.add_argument("--speed", type=float, default=0.95)
    a = ap.parse_args()
    if not a.text and not a.file:
        ap.error("provide --text or --file")

    v = SaudiVoice(ref=a.ref)
    if a.file:
        lines = [l.strip() for l in open(a.file, encoding="utf-8") if l.strip()]
        out_dir = a.out_dir or "."
        os.makedirs(out_dir, exist_ok=True)
        for i, line in enumerate(lines):
            p = os.path.join(out_dir, f"s{i}.wav")
            v.to_file(line, p, speed=a.speed)
            print(f"s{i} -> {p}", flush=True)
    else:
        v.to_file(a.text, a.out, speed=a.speed)
        print("wrote", a.out, flush=True)


if __name__ == "__main__":
    main()
