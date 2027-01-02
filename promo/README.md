# Rebuild and verify the v0.6.0 promo

Run the commands below from the repository root in a separate working copy.
Rendering replaces the local master and cover. Packaging replaces the release
video, subtitles and three covers. Keep the original masters and review evidence
outside the working copy before rebuilding.

## Recreate the inputs

The 40-second composition uses Node.js 20+, FFmpeg, FFprobe and Python with
Playwright and Chromium. The Windows rebuild used FFmpeg 8.1.2, Python 3.13.13
and Playwright 1.65.3. In a fresh Python environment run
`python -m pip install playwright` and `python -m playwright install chromium`.
The template prefers Noto Sans SC or Microsoft YaHei. Keep FFmpeg, the browser
and the installed fonts consistent when comparing renders.

1. Restore the **full v0.5.0 master** at `promo/video-qa-mcp-v0.5.0-promo.mp4`.
   Its SHA-256 is in [the feedback record](feedback/2026-12-31-opening-swipe.json).
   The tracked three-second regression fixture ends 30 frames too early for
   the four-second background. Create the empty `promo/assets/prev_open`
   directory, then extract the 120 JPEGs at 30 fps. The commands below work
   from the repository root in PowerShell or a POSIX shell.

   ```sh
   python -c "from pathlib import Path; Path('promo/assets/prev_open').mkdir(parents=True, exist_ok=True)"
   ffmpeg -n -v error -i promo/video-qa-mcp-v0.5.0-promo.mp4 -an -vf "fps=30,scale=1280:720" -frames:v 120 -q:v 3 promo/assets/prev_open/f_%03d.jpg
   ```

2. For an offline rebuild restore `promo/audio_master.wav` and `promo/bgm.wav`
   from the same build as `cues.json` and `captions.srt`. To regenerate the
   audio instead, install NumPy, SciPy and edge-tts, then run
   `python promo/build_audio.py`. Voice generation can contact Edge TTS and
   rewrite both timing files. Review those changes before rendering.

   The archived inputs for the December 31, 2026 release have these SHA-256 hashes.

   | File | SHA-256 |
   | --- | --- |
   | `audio_master.wav` | `51462d079bc2970bb1d7f8f2196b5bd0d4c67527faf6eb7db386bb56852609d4` |
   | `bgm.wav` | `4bbb727212d0c1ff5267d925cd962e722e173d6e539dcda8c1d97034dfd90766` |

3. Recreate the local beat map, test the template in Chromium, render the
   master and stage the release pack. The beat map records the absolute
   `source` path. Compare the other fields when rebuilding in a different directory.

   ```sh
   node bin/video-qa-mcp.mjs beats promo/bgm.wav --fps 30 -o promo/beats.json
   python -B promo/test_render_video.py
   python promo/render_video.py
   python promo/build_release_pack.py
   ```

The renderer checks for 1,200 frames and 40 seconds of audio before replacing
the master and cover. The pack builder checks the staged video, subtitle copy
and 16:9 cover. Both scripts roll back earlier replacements if a later file is
locked. If restoration fails, the error gives the backup directory to recover.

The current template selects background frames by index and waits for JPEG
decoding. A rebuild can therefore differ from the original December MP4.
The builder leaves [PUBLISH_COPY.md](release/PUBLISH_COPY.md) alone. Recheck
the hash, scores and claims before using it with a new file.

## Verify an existing pack

These checks use the local checkout. Save each run separately if you need an
audit trail. The release gate includes the cover score. The two-video comparison
uses a different set of probes and can give a different readiness score.

```sh
node bin/video-qa-mcp.mjs gate promo/release/video-qa-mcp-promo.mp4 --release --platform bilibili --expect-size 1920x1080 --expect-fps 30 --expect-duration 40 --expect-audio required --events both --beats promo/beats.json --cover promo/release/cover-16x9.png --captions promo/release/captions.srt --facts promo/FACTS.md --json
node bin/video-qa-mcp.mjs compare promo/video-qa-mcp-v0.5.0-promo.mp4 promo/release/video-qa-mcp-promo.mp4 --platform bilibili --json
python -I -B -S promo/test_build_release_pack.py
```

## Keep review evidence tied to the video

Start a new job for each release candidate. Give one reviewer only the
360-pixel feed strip and its timestamps. Give a second reviewer only the
opening and contact sheet with the corresponding timestamps.
Follow the [two-stage review instructions](../skills/video-qa/SKILL.md) and
verify that the candidate SHA-256 matches the release file before sealing.

```sh
node bin/video-qa-mcp.mjs blind prepare promo/release/video-qa-mcp-promo.mp4 --work-dir promo --json
```

Save the returned reports as `feed.json` and `blind.json`. After checking
the observations against the source, save the four narrative checks in
`checks.json`. Replace `REQUEST_ID` with the value from the prepare step.
Run these commands from the repository root with the three JSON files there,
or substitute their paths. An overall `revise` result exits with code 1 under
`--strict` even when all seven automatic checks pass.

```sh
node bin/video-qa-mcp.mjs blind verify REQUEST_ID --work-dir promo --blind-report "@blind.json" --feed-verdict "@feed.json" --checks "@checks.json" --script promo/captions.srt --facts promo/FACTS.md --strict --json
node bin/video-qa-mcp.mjs blind status REQUEST_ID --work-dir promo --strict --json
```

The generated beat map and subtitle copy can be rebuilt. Preserve the original
review notes, comparisons and gate reports separately, including the source
hash and tool revision. Reports can contain absolute local paths. Inspect them
before sharing. The older `blind-final/` and `blind-v2-prepare.json` records
refer to the v0.5.0 master. Keep `compare-v1-v2.json` with those historical
records. The December `compare-v050-v060.json` and `gate-final.json` describe
the original v0.6.0 build. Save fresh reports for each new hash under
`promo/.video-qa/`, which is ignored by Git.
