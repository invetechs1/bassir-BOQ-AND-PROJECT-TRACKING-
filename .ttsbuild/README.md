# Build the walkthrough video with a Saudi Arabic voice-over

This folder lets a session that CAN reach Hugging Face (the `tts-voice` environment)
produce the Bassir system-guide video narrated by a **Saudi** TTS model. The video
recorder, the narration text and the exact pipeline are all here — a fresh session only
needs to synthesize the Saudi audio and mux it.

> Why it lives here: the original session's environment blocks Hugging Face and external
> TTS APIs, so the Saudi voice has to be produced from an environment that allows them.

## What's in this folder
- `narration.txt` — the 12 narration lines (one per section, in order 0..11).
- `make-video.js` — records the silent walkthrough (1280×800) with Arabic caption
  overlays. It seeds its own demo project via the API, so it needs the app running.
  It reads `./durs.json` (per-section audio seconds) to size each section to its clip,
  and writes `offsets.json` (ms from recording start, per section) next to the video.

## Prerequisites (run on the `tts-voice` environment)
```bash
cd <repo>
npm install                     # app deps (express, bcryptjs, jsonwebtoken)
python3 -m pip install -q torch transformers soundfile   # for a VITS Saudi model
# ffmpeg is used for muxing; node + a pre-installed Chromium are already present.
```

## Step 1 — Synthesize the Saudi narration
Pick ONE Saudi model (listed best-first; verify one sample before doing all 12):
- `wasmdashai/lahja-sa-huba-v1` or `wasmdashai/lahja-sa-ahmad-v1` — Saudi VITS (easiest).
- `NAMAA-Space/NAMAA-Saudi-TTS-V2` — Saudi.
- `Wittify/Fasee7-Najdi-Small` — فصيح نجدي.
- XTTS/Magpie (`Rabe3/saudi-xtts-v2`, `AhmedEladl/saudi-tts`) — higher quality but need a
  reference speaker wav; use only if the VITS ones disappoint.

VITS synth (adjust the model id if needed; some Saudi models want diacritized text):
```python
# synth_saudi.py
import os, torch, soundfile as sf
from transformers import VitsModel, AutoTokenizer
MODEL = "wasmdashai/lahja-sa-huba-v1"
os.makedirs("aud", exist_ok=True)
model = VitsModel.from_pretrained(MODEL); tok = AutoTokenizer.from_pretrained(MODEL)
lines = [l.strip() for l in open(".ttsbuild/narration.txt", encoding="utf-8") if l.strip()]
assert len(lines) == 12, len(lines)
for i, line in enumerate(lines):
    inp = tok(line, return_tensors="pt")
    with torch.no_grad():
        wav = model(**inp).waveform[0].cpu().numpy()
    sf.write(f"aud/s{i}.wav", wav, model.config.sampling_rate)
    print("s%d ok" % i)
```
Run it, then LISTEN to `aud/s0.wav` to confirm the Saudi voice is acceptable before continuing.

## Step 2 — Write durs.json (per-section seconds) next to make-video.js
```bash
python3 - <<'PY'
import json, subprocess
def d(f): return float(subprocess.run(['ffprobe','-i',f,'-show_entries','format=duration','-v','quiet','-of','csv=p=0'],capture_output=True,text=True).stdout.strip())
json.dump({str(i): d(f"aud/s{i}.wav") for i in range(12)}, open(".ttsbuild/durs.json","w"))
print("durs.json written")
PY
```

## Step 3 — Record the silent video (sized to the narration)
```bash
DD=/tmp/ttsbuild-data; rm -rf "$DD"
DATA_DIR="$DD" PORT=4330 ADMIN_PASSWORD=admin123 node server.js >/tmp/ttssrv.log 2>&1 &
sleep 2
OUTDIR=/tmp/ttsvid PORT=4330 node .ttsbuild/make-video.js      # prints VIDEO_WEBM and OFFSETS
kill %1 2>/dev/null || true
```

## Step 4 — Build the narration track at the offsets and mux
```bash
python3 - <<'PY'
import json, glob, subprocess
webm = glob.glob("/tmp/ttsvid/*.webm")[0]
subprocess.run(["ffmpeg","-y","-i",webm,"-an","-movflags","+faststart","-pix_fmt","yuv420p","-c:v","libx264","-preset","medium","-crf","23","/tmp/ttsvid/vonly.mp4"], check=True)
vdur = float(subprocess.run(["ffprobe","-i","/tmp/ttsvid/vonly.mp4","-show_entries","format=duration","-v","quiet","-of","csv=p=0"],capture_output=True,text=True).stdout.strip())
off = json.load(open("/tmp/ttsvid/offsets.json"))
ins = []
for i in range(12): ins += ["-i", f"aud/s{i}.wav"]
parts = [f"[{i}:a]adelay={int(off[str(i)])}[a{i}]" for i in range(12)]
mix = "".join(f"[a{i}]" for i in range(12)) + f"amix=inputs=12:normalize=0:dropout_transition=0[m];[m]apad,atrim=0:{vdur:.3f}[out]"
subprocess.run(["ffmpeg","-y",*ins,"-filter_complex",";".join(parts)+";"+mix,"-map","[out]","-ac","1","-ar","22050","/tmp/ttsvid/narration.wav"], check=True)
subprocess.run(["ffmpeg","-y","-i","/tmp/ttsvid/vonly.mp4","-i","/tmp/ttsvid/narration.wav","-c:v","copy","-c:a","aac","-b:a","160k","-movflags","+faststart","-shortest","/tmp/ttsvid/Bassir-System-Guide-Saudi.mp4"], check=True)
print("DONE /tmp/ttsvid/Bassir-System-Guide-Saudi.mp4")
PY
```

## Step 5 — Deliver
Send `/tmp/ttsvid/Bassir-System-Guide-Saudi.mp4` to the user (SendUserFile).

## Notes
- If a narration clip ends up LONGER than its section after synthesis, `make-video.js`
  already sized sections from `durs.json`, so just make sure Step 2 ran before Step 3.
- The caption titles (short, on-screen) are inside `make-video.js`; the spoken lines are
  in `narration.txt`. Keep them consistent if you edit either.
- This whole `.ttsbuild/` folder is scaffolding; it can be deleted once the video is produced.
