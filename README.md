# `@suan-11/video-qa-mcp`

> **Zero-dependency, cross-engine video QA, beat alignment, fact-table verification, and two-stage blind review for AI video agents** (Remotion, HyperFrames, `raea`, Manim, Motion Canvas, `ai-anim`, and FFmpeg/diffusion renders).

[中文文档 (docs/README.zh-CN.md)](./docs/README.zh-CN.md) · [Roadmap & Architecture (docs/ROADMAP.md)](./docs/ROADMAP.md)

## Why This Exists

AI coding agents can now generate videos with Remotion, HyperFrames, or Manim, but they lack an automated quality gate that catches:
- **Dead PPT holds** (`density.static_span` > 3.5s, `density.sparse_windows` > 25%)
- **Mid-video black flashes & silent audio** (`black.mid_film`, `audio.silent`)
- **Uniform drift without visual punctuation** (`motion.uniform_drift`) or **1/3 screen clutter** (`motion.crowded_area`)
- **Weak opening 0–3s hooks & mid-video drop-offs** (`hook.late_payoff`, `hook.text_card`, `hook.small_text`, `hook.text_overload`, `hook.black_flash`, `hook.freeze`, `hook.silent_open`, `attention.valley`, `ending.dead_tail`)
- **Weak thumbnails & 4:3 / 9:16 crop cutoffs** (`cover.low_contrast`, `cover.small_subject`, `cover.crop_cutoff`, `cover.hook_mismatch`, `reframe.subject_cropped`)
- **Off-beat cuts, visual accents & missed musical drops** (pre-render `beats.json` export via `beat_map`, plus `rhythm.off_beat`, `rhythm.accent_off_beat`, `rhythm.drop_miss`, `rhythm.downbeat_ratio`)
- **Hallucinated numbers in subtitles/scripts** (`facts.unverified_number` vs `FACTS.md`)
- **Self-grading bias** (two-stage `review_blind`: anonymous contact-sheet inspection before revealing the brief)

Zero third-party npm dependencies. Requires **Node.js >= 20** and **`ffmpeg` / `ffprobe`** in `PATH` (or `VIDEO_QA_FFMPEG` / `VIDEO_QA_FFPROBE`). Subprocesses default to a 10-minute timeout (override with `VIDEO_QA_TIMEOUT_MS`).

---

## Quick Start (10 Seconds)

### Claude Code
```sh
claude mcp add video-qa -- npx -y @suan-11/video-qa-mcp
```

### Codex CLI (`~/.codex/config.toml`)
```toml
[mcp_servers.video_qa]
command = "npx"
args = ["-y", "@suan-11/video-qa-mcp"]
```

### Cursor / Windsurf / Antigravity (`mcpServers`)
```json
{
  "mcpServers": {
    "video-qa": {
      "command": "npx",
      "args": ["-y", "@suan-11/video-qa-mcp"]
    }
  }
}
```

### Standalone CLI (GitHub Actions / Local)
```sh
npx @suan-11/video-qa-mcp beats bgm.wav -o src/beats.json --fps 60
npx @suan-11/video-qa-mcp hook --strict out.mp4 --max-payoff 1.0
npx @suan-11/video-qa-mcp attention --strict out.mp4
npx @suan-11/video-qa-mcp cover cover.png --video out.mp4 --title "Your video title" --strict
npx @suan-11/video-qa-mcp reframe out.mp4 --strict
npx @suan-11/video-qa-mcp compare v1.mp4 v2.mp4 --platform bilibili --rhythm
npx @suan-11/video-qa-mcp calibrate out.mp4 retention.csv -o .video-qa/calibration.json
npx @suan-11/video-qa-mcp gate out.mp4 --release --platform bilibili --beats src/beats.json --cover cover.png --captions captions.json --facts FACTS.md --external-report check.json
npx @suan-11/video-qa-mcp check --strict out.mp4 --expect-size 1920x1080 --expect-fps 60 --expect-audio required --platform youtube
npx @suan-11/video-qa-mcp rhythm --strict out.mp4 --beats src/beats.json --events both
npx @suan-11/video-qa-mcp captions --strict out.mp4 captions.json --fps 30
npx @suan-11/video-qa-mcp facts FACTS.md captions.json src/Video.tsx render.json index.html scene.py --waivers .video-qa/waivers.json --strict
npx @suan-11/video-qa-mcp blind prepare out.mp4
npx @suan-11/video-qa-mcp blind verify <requestId> --blind-report @blind.json --feed-verdict @feed.json --checks @checks.json --strict
npx @suan-11/video-qa-mcp waivers .video-qa/waivers.json --add --judge external.error --rule text.contrast --guard "neon pill verified" --reason "Neon glow contrast verified manually on frame 12."
```

Give the phone-feed reviewer only `feed_0_3s.jpg` and its timestamps. Save their decision and reason in `feed.json`. Use `swipe_at_sec: null` for a stay. For a swipe, supply a number from 0 to 3 seconds, capped at the end of the video track even if the audio continues. A swipe forces `revise`. If the blind report also includes `feed_verdict`, the two verdicts must agree. Under `blind verify --strict` (or MCP `review_blind` with `strict: true`), `feed_verdict` is required whenever `feed_0_3s.jpg` exists. Sealed single and A/B reviews are write-once and cannot be overwritten by re-verifying the same `requestId`. When using `include_images: true`, pass `artifacts` (e.g. `["feed_0_3s"]`) to isolate returned images; `include_images` also supports A/B `compare_prepare` and compare `status`.

`gate --release` enables strict checks and runs rhythm analysis. When embedded audio has no periodic musical beat (e.g. pure voiceover or talking-head clips) and no explicit `--beats`, `--music`, or `--bpm` is supplied, `qa_rhythm` returns non-failing `NO_RHYTHM` instead of failing `gate --release`. For fact checks, supply `--facts FACTS.md` with `--targets captions.json,src/Video.tsx` or use `--captions` as the default target. The CLI exits with code 2 for unsupported options, blank values or extra positional arguments.

When a probe reports `INSUFFICIENT_DATA`, check the gate's `incompleteProbes` list. A preview can skip that probe and still pass with a reduced readiness score. Strict and release gates fail on insufficient data.

For rhythm checks, `--beats` takes precedence over `--music` and `--bpm`. Explicit `--cuts` take precedence over `--timeline`. The `--events accents` mode skips both cut sources. The CLI lists any ignored options, and the rhythm JSON reports their MCP names in `ignoredInputs`. Cut-only scoring needs two distinct timestamps before the end of the video, or before the end of the audio for an audio-only input.

When comparing versions, a missing measurement on one side cannot establish that an issue was fixed or introduced. If the incomplete probes differ and the floor counts match, the verdict is `MIXED`.

## Pairs With (Multi-Engine Compatibility)

| Engine | Captions / Words | Fact Verification | Timeline Cuts | Upstream Report Ingestion |
|---|---|---|---|---|
| **Remotion** | `@remotion/captions` JSON, SRT/VTT | `.tsx`/`.jsx`/`.ts`/`.js`, `inputProps.json` | `scdet` auto-detect / `--cuts` | — |
| **HyperFrames** | `transcribe --json`, SRT/VTT | `.html`/`.htm`, `data-composition-variables` | `index.html` (`data-start`) | `hyperframes check --json` |
| **`raea`** | `words.json` (sec & frames) | `*.render.json` (run-folded), `words.json` | `scenes.json` | `raea check -o check.json` |
| **Manim** | `.ass`/`.ssa`, `.srt`/`.vtt` | `.py` (`Text`/`Tex`/`voiceover`), `.ass` | `scdet` auto-detect / `--cuts` | — |
| **`ai-anim` / FFmpeg** | `*.narration.json`, Whisper/Deepgram JSON | `*.narration.json`, `.md`, `.srt` | `*.timing.json` / `scdet` | `anim check --report` |

### Include ai-anim project checks

From the ai-anim checkout, with a sibling checkout of this repository:

```sh
node scripts/anim.mjs check example-config-only --report out/example-config-only/engine-check.json
node ../video-qa-mcp/bin/video-qa-mcp.mjs gate out/example-config-only/example-config-only.remotion.mp4 --external-report out/example-config-only/engine-check.json --json
```

`qa_video` accepts the same file in `external_report_path`. The gate combines the encoded media scan with the check report for the corresponding task. It retains the original `floor`, `reflex` and `finish` decisions and validated waivers. Failed or interrupted source runs block the combined gate. `--strict` also blocks reports with skipped checks, quick samples or selected segments. The JSON response includes the renderer, scope and skipped reasons under `externalReport.source`.

### Local Validation Notes (v0.3.0)
- Offline 4-engine examples (`examples/{remotion,raea,hyperframes,manim}/`): all 4 pass `facts --strict` with 0 unverified numbers and 0 false positives on CSS/layout/frame props.
- Real Remotion renders (`paperfold.audio.remotion.draft.mp4` 48s @24fps, `native-full.remotion.draft.mp4` 13.9s @60fps): `gate --platform youtube --strict` caught `black.mid_film`, `density.sparse_windows`, and `rhythm.off_beat` (`103.46` BPM, median `192.7ms` offset) with `0` `floor` errors and `0` `youtube` safe-zone intrusions; `blind prepare` generated `opening_0_3s.jpg` + `contact_sheet.jpg` + SHA-256 cleanly.

---

## Standalone scoring

Score a rendered video or recalculate an existing ai-anim `attention.json` using the original `bit` and `aigen` attention profiles, focus quality, complexity, and repetition formulas.

```sh
node bin/video-qa-mcp.mjs score render.mp4 --events rhythm.json --profile bit --json
node bin/video-qa-mcp.mjs score attention.json --strict --json
```

Video scoring samples frames with FFmpeg and compares motion over a 0.15-second lookback. Supply a complete timeline of `pressure`, `hold`, `release`, and `residue` events to score rhythm. A normalized `focus` box on an event enables focus scoring. Missing evidence is reported as unmeasured. Strict mode applies the original attention-rhythm verdict, including the opening and release-wave checks. Complexity and repetition remain informational. The attention score measures visual saliency as a proxy for attention.

For an existing attention report, omit `--events` to use its embedded timeline. An explicit events file overrides it. An empty array leaves rhythm unmeasured, while JSON `null` is invalid.

When present, sample `concentration`, `focusShare` and both `hotspot` coordinates must be numbers from 0 to 1. A `focus` rectangle needs finite coordinates and positive width and height. Omit unavailable measurements or use `null`.

## 12 MCP Tools

| Tool | Purpose | Key Output |
|---|---|---|
| `beat_map` | Export pre-render beat map (`video-qa.beats/1`) from BGM audio/video: BPM, downbeats, bars, 8-bar phrases, musical drop, and exact frame numbers | `{ ok, bpm, period, phase, beats, bars, phrases, drop, warnings }` |
| `qa_hook` | Opening 0–3s hook audit: late payoff, dark centered text/title card, mobile small-text & text-overload legibility (`hook.small_text`, `hook.text_overload`), black flash, freeze, dim/silent opening, and 0–100 `hookScore` (auto-reads `.video-qa/calibration.json`) | `{ ok, metrics: { firstPayoffSec, textCardTotalSec, legibility, hookScore, ... }, tiers, findings }` |
| `qa_attention` | Per-second attention/retention prediction, top 3 drop-off risks, >2s stimulus valleys, >1.5s dead tail, audio dynamics & SFX coverage, and whole-video RGB brightness/color | `{ ok, attentionScore, deadTailSec, valleys, dropOffRisks, audioDynamics, sfxCoverage, color, curve, findings }` |
| `qa_cover` | Thumbnail audit at 240px feed size: contrast, subject fill, 16:9→4:3 crop safety, title length, and optional 0–3s video hook consistency | `{ ok, metrics: { coverScore, contrastP90, subjectFillRatio, crop4x3LossRatio, hookMatch }, findings }` |
| `qa_compare` | Deterministic A/B version comparison (`v1` vs `v2`) across readiness, hook, attention, findings diff, and per-second deltas | `{ verdict, v1, v2, deltas, fixedFindings, newFindings, perSecondAttentionDelta }` |
| `qa_calibrate` | Import real B站/YouTube retention CSV/JSON, correlate drop-offs with per-second signals, and update `.video-qa/calibration.json` | `{ ok, opening3sDropPct, dropCorrelations, topRealDrops, accountThresholds, calibrationPath }` |
| `qa_score` | Run standalone scoring on a video or sampled attention JSON | `{ ok, rhythmScore, focus, complexity, repetition }` |
| `qa_video` | Single-pass FFmpeg decode, black/freeze, event density, 1/3 area concurrency, C7 drift CV, platform loudness, text-cluster `safe_zone` (`tiktok`/`reels`/`shorts`/`youtube`/`bilibili`/`douyin`/`xiaohongshu`/`channels`), mobile text legibility (`render_json_path`), optional 9:16 `check_reframe`, and expectation checks | `{ ok, tiers, specs, motion, safeZone, reframe, textLegibility, findings }` |
| `qa_rhythm` | Multi-band autocorrelation beat grid (or `beats_path` / `music_path`) + hard-cut & visual-accent alignment + musical drop hit + bar downbeat ratio | `{ ok, status, bpm, medianOffsetMs, onBeatRatio, worstCuts, accents, dropHit, downbeat }` |
| `qa_captions` | Subtitle timing, overlap, EOF, weighted CPS, and 300–3400Hz speech-band voiceover alignment | `{ ok, cue_count, max_weighted_cps, silent_cues, unsubtitled_spans, findings }` |
| `qa_facts` | Strips SRT/VTT cue numbers & timestamps, extracts JSX/TSX visible text & copy keys (ignoring layout/CSS props), and verifies numeric claims against `FACTS.md` | `{ ok, verified_count, unverified_count, unverified, scanned_code_files, unchecked_files }` |
| `review_blind` | Single or A/B (`compare_prepare`/`compare_verify`) isolated blind review with `opening_0_3s.jpg`, 360px phone-feed `feed_0_3s.jpg` (`feed_verdict` stay/swipe gate), `contact_sheet.jpg`, `audio_profile.jpg`, optional `proxy_lowres.mp4`, viral `scorecard`, and multi-persona panel | `{ requestId, status, artifacts, scorecard, feed_verdict, panelSummary, winner, blind_instructions }` |

## Agent Skill & MCP Prompts

- **Install Agent Skill**: `npx skills add suan-11/video-qa-mcp` (or print bundled `SKILL.md` with `npx @suan-11/video-qa-mcp skill`).
- **Built-in MCP Prompts** (`prompts/list`): `video-qa-gate` (deterministic QA + remediation SOP) and `blind-review-sop` (isolated subagent blind review).
- **Plugin & npm Bundle**: Repository and npm package include `skills/video-qa/SKILL.md`, `agents/video-blind-reviewer.md`, and `agents/video-feed-scroller.md` (with `plugin.json`, `.claude-plugin/plugin.json`, `mcp_config.json`, and `server.json` in the repository).

## Three-Tier Verdict Model & Waivers

- **`floor`** (never waivable): `decode.corrupt`, `media.no_video`, `spec.*` mismatches, `waiver.invalid`, `captions.invalid_timing`
- **`reflex`** (warns by default, fails under `--strict`, waivable in `.video-qa/waivers.json` with `judge + guard + reason >= 12 chars`): `black.mid_film`, `freeze.long_hold`, `audio.silent`, `density.static_span`, `density.sparse_windows`, `motion.crowded_area`, `motion.uniform_drift`, `layout.safe_zone_intrusion`, `rhythm.off_beat`, `rhythm.accent_off_beat`, `rhythm.drop_miss`, `hook.late_payoff`, `hook.text_card`, `hook.small_text`, `hook.text_overload`, `hook.black_flash`, `hook.freeze`, `hook.silent_open`, `facts.unverified_number`, `captions.past_eof`, `captions.overlap`, `captions.silent_cue`, `captions.unsubtitled_speech`
- **`finish`** (telemetry only): `black.fade_in`, `black.fade_out`, `audio.loudness_offset`, `audio.lra_wide`, `motion.crowded_blocks`, `loop.seam_gap`, `captions.cps_too_high`, `rhythm.downbeat_ratio`, `hook.dim_open`, `waiver.house_style`

An explicit `--waivers` file must exist. Waiver targets match the exact file. In `.video-qa/waivers.json`, resolve `target` from the project root. In other directories, resolve it from the waiver file's directory. A waiver for `subs/cut.srt` leaves `archive/subs/cut.srt` unchanged.

Waiving `external.error` or `external.warn` requires a specific `rule`. A missing or malformed external report, an explicit failure from the external checker, or a missing fact-check target always blocks the gate.

## Run Tests, Typecheck & Before/After Demo

```sh
npm run check
npm run test:pack
npm run demo
```

## License

MIT
