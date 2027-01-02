---
name: video-qa
description: Automated post-render video QA, beat alignment, fact-table verification, and two-stage isolated blind review for Remotion, HyperFrames, raea, Manim, Motion Canvas, FFmpeg, or AI-generated videos. Use after rendering any video draft or before delivering final media.
---

# Video QA & Two-Stage Blind Review

Run deterministic signal checks and isolated blind review before delivering any rendered video.

## Step 0: Export Pre-Render Beat Map (When Using BGM)

Before arranging scenes in Remotion / HyperFrames / Manim, export a beat map so cuts, text pops, and the climax land on beats from frame 0:
- Call `beat_map({ media_path: "bgm.wav", output_path: "src/beats.json", fps: 60 })` (or CLI: `npx @suan-11/video-qa-mcp beats bgm.wav -o src/beats.json --fps 60`).
- Read `beats`, `bars` (downbeats), `phrases` (8-bar boundaries), and `drop` frame numbers (see `examples/remotion/beats-helpers.ts`).

## Step 1: Lock Explicit Specs & Run Deterministic Gate

Never leave `expect_size`, `expect_fps`, or `expect_audio` as `NOT_CHECKED` when known from the brief:
- **Landscape 16:9**: `1920x1080` | **Portrait 9:16**: `1080x1920`
- Call `qa_video({ video_path, expect_size, expect_fps, expect_audio, safe_zone: "auto", platform: "youtube|tiktok|reels|shorts|bilibili|douyin|xiaohongshu|channels", external_report_path, render_json_path, check_reframe, strict: true })`.
- Call `qa_hook({ video_path, strict: true })` and `qa_attention({ video_path, strict: true })` to verify opening 0–3s hook, >2s stimulus valleys, >1.5s static ending tails, audio dynamics/SFX coverage, and RGB brightness.
- If you have a cover thumbnail, call `qa_cover({ cover_path, video_path, title, strict: true })` to check 240px feed readability, 16:9→4:3 crop safety, title length, and 0–3s hook match.
- If the cut has music, call `qa_rhythm({ media_path, events: "both", strict: true })` to check hard cuts, visual accents and musical drops. Supply `beats_path` for an exported beat map or `music_path` for a separate soundtrack. Add `timeline_path` when available. Check `ignoredInputs` if you supplied multiple sources.
- If subtitles/captions exist, call `qa_captions({ media_path, captions_path, granularity: "auto", strict: true })` (supports `.srt`, `.vtt`, `.ass`/`.ssa`, `@remotion/captions`, `raea` `words.json`, HyperFrames `transcribe --json`, Whisper/Deepgram JSON, `ai-anim` `narration.json`).
- If a `FACTS.md` exists, call `qa_facts({ facts_path, target_paths, strict: true })` against subtitles/word JSON, `raea` `render.json`, `.html`, Manim `.py`, `inputProps.json`, or `.tsx`/`.jsx`/`.ts`/`.js`.
- Use `qa_score({ input_path, events_path, profile, strict })` (CLI `score`) to run standalone `ai-anim` attention-rhythm, focus, complexity, and repetition scoring on a video or `attention.json`.
- Use `qa_compare({ video_a, video_b })` to diff v1 vs v2 readiness/hook/attention deltas, and `qa_calibrate({ video_path, retention_path })` after publishing to calibrate thresholds from real retention curves.
- Or run the single-command CLI gate (runs `video + hook + attention` by default; pass `--release` for strict release gate including rhythm + readiness score): `npx @suan-11/video-qa-mcp gate out.mp4 --release --platform bilibili --beats src/beats.json --cover cover.png --captions captions.json --facts FACTS.md`.

## Step 2: Remediate Findings (or Justify Waivers)

| Finding Code | Tier | Remediation in Remotion / Manim / FFmpeg |
|---|---|---|
| `decode.corrupt`, `media.no_video`, `spec.*`, `waiver.invalid` | `floor` | **Never waivable.** Fix render settings, codec, or resolution and re-render. |
| `black.mid_film` | `reflex` | Remove unintended blank gap or extended (>1.5s) black hold; keep fade-in/out <= 1.5s. |
| `freeze.long_hold`, `density.static_span` | `reflex` | Break holds > 3.5s with progressive visual reveals, callouts, or B-roll. **Do NOT** add global constant pan/zoom (triggers `motion.uniform_drift`). |
| `density.sparse_windows` | `reflex` | Tighten dead 2s windows so pacing stays active relative to the video mean. |
| `motion.crowded_area` | `reflex` | Keep simultaneous pixel changes <= 33% of frame area (avoid full-screen background animations behind foreground text). |
| `motion.uniform_drift` | `reflex` | Replace constant linear camera drift (CV < 0.30) with eased beats, holds, and punctuated transitions. |
| `layout.safe_zone_intrusion` | `reflex` | Move text/HUD elements out of portrait top 10% / bottom 20% / right 15% (or landscape 5–10% margins). |
| `audio.silent` | `reflex` | Fix missing mix or muted track (`peak <= -60 dB`). |
| `rhythm.off_beat`, `rhythm.accent_off_beat` | `reflex` | Shift cut/accent timestamps in `worstCuts` / `worstAccents` by `shiftFrames` (or `-offsetMs`) onto `nearestBeatSec`, or drive timing from `beats.json`. |
| `rhythm.drop_miss` | `reflex` | Place a hero visual accent (flash, shatter, climax reveal) within `+-1` beat of `drop.frame` from `beats.json`. |
| `hook.late_payoff` | `reflex` | Move the first real visual payoff/action inside `0–1.0s` instead of opening with slow text or static setup. |
| `hook.text_card` | `reflex` | Replace dark centered text/Logo cards in `0–3s` with live product footage or animated visuals overlaid with concise copy. |
| `hook.black_flash`, `hook.freeze` | `reflex` | Remove unintended black gaps (> 0.5s opening fade) and >= 0.8s frozen holds inside `0–3s`. |
| `hook.silent_open` | `reflex` | Start an audio transient, voiceover, or BGM hit within the first `0.3s`. |
| `hook.small_text`, `hook.text_overload` | `reflex` | Remove dense UI/slide labels in `0–3s`; keep opening copy concise (`< 10` lines) and legible in a 360px mobile feed (`>= 2.5%` frame height, ideally `>= 4%`). |
| `attention.valley` | `reflex` | Add a visual/audio micro-hook (callout, cut, sound accent) so no span exceeds `2.0s` without fresh stimulus. |
| `ending.dead_tail` | `reflex` | Keep static CTA tails `<= 1.5s`, animate the CTA, or loop seamlessly back to frame 0. |
| `audio.loudness_too_quiet` | `reflex` | Master loudness closer to `-14 LUFS` (within 2.5 LU) for UGC platforms (`bilibili`/`douyin`/`tiktok`/`shorts`). |
| `cover.low_contrast`, `cover.small_subject`, `cover.crop_cutoff`, `cover.hook_mismatch` | `reflex` | Boost 240px feed contrast/subject size, keep hero inside center 4:3 crop, and match the opening 0–3s visual promise. |
| `layout.text_too_small`, `reframe.subject_cropped` | `reflex` | Keep rendered text `>= 4%` of frame height for mobile, and center or dynamically pan active subjects for 9:16 vertical cuts. |
| `captions.invalid_timing` | `floor` | **Never waivable.** Fix `end <= start` or out-of-order subtitle timestamps. |
| `captions.silent_cue`, `captions.unsubtitled_speech`, `captions.overlap`, `captions.past_eof` | `reflex` | Re-align subtitle cue timestamps to voiceover speech bursts or add missing cues. |
| `facts.unverified_number` | `reflex` | Fix hallucinated number in captions/script/JSX/HTML/Manim/render.json OR add the verified source figure to `FACTS.md`. |
| `external.error`, `external.warn` | `reflex` | Fix upstream `raea`/`hyperframes` finding OR waive with explicit `rule` (wildcard `*` forbidden) + `guard` + `reason`. |
| `external.invalid_report` | `floor` | **Never waivable.** Provide a valid `raea check` or `hyperframes check --json` file. |

- **Waiver discipline**: Only waive `reflex` findings for intentional editorial choices (e.g., holding a complex equation). Every waiver in `.video-qa/waivers.json` must include `judge`, `guard` (verifiable evidence), `reason` (>= 12 unique chars—never reuse boilerplate), and optional `target`. Waivers for `external.error` / `external.warn` **must** include a specific `rule` field (`*` is rejected).

## Step 3: Two-Stage Isolated Blind Review (Anti-Bias)

**Never** generate `blind_report` in the same creator context that wrote the script or code.

1. **Prepare**: Call `review_blind({ action: "prepare", video_path, audience, personas, include_proxy, mode: "pack" })` with `include_images: false` (generates `opening_0_3s.jpg`, `feed_0_3s.jpg` at 360px phone-feed width, `contact_sheet.jpg`, `audio_profile.jpg`, and optional `proxy_lowres.mp4`). For A/B draft judging, use `action: "compare_prepare"` + `"compare_verify"`.
2. **Delegate Stage 1**:
   - Give an isolated `video-feed-scroller` subagent only `feed_0_3s.jpg` (or retrieve via `include_images: true, artifacts: ["feed_0_3s"]`) and its `timestamps_sec` in row order. Ask for `feed_verdict: { decision: "stay"|"swipe", swipe_at_sec, reason, readable_text }`. Use null for stay or a number within the first three seconds of the video track for swipe. A swipe forces `revise`.
   - Give a fresh, isolated subagent (or multi-persona panel) only the anonymous `opening_0_3s.jpg` and `contact_sheet.jpg` paths (or `artifacts: ["opening_0_3s", "contact_sheet"]`) and their timestamps. Keep scripts, briefs, `FACTS.md`, source files and the phone verdict out of this review.
3. **Unblind & Seal (Stage 2)**: Once the subagents return `blind_report` (with optional viral `scorecard` or `panel_reports`) and `feed_verdict`, compare against the brief/`FACTS.md` and call `review_blind({ action: "verify", requestId, work_dir, blind_report, feed_verdict, panel_reports, script_or_brief_path, facts_path, checks, strict: true })`. With `strict: true`, `feed_verdict` is required whenever `feed_0_3s.jpg` exists; sealed reviews are write-once and cannot be overwritten for the same `requestId`.
