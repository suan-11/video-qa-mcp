# Changelog

## [0.6.1] - 2027-01-02

### Added
- **Official MCP Registry metadata**: Added `server.json` (`2025-12-11` schema) and `package.json#mcpName` (`io.github.suan-11/video-qa-mcp`) for npm ownership verification.
- **Configurable subprocess timeouts & line-ending policy**: Added `DEFAULT_TIMEOUT_MS` (respecting `VIDEO_QA_TIMEOUT_MS`, defaulting to 10 minutes, with explicit opt-out via `timeout: 0` or `Infinity`) across `tryRun` and `tryRunAsync`, plus `.gitattributes` locking LF line endings for source/config/scripts/docs and binary handling for media/archives.

### Security & Hardening
- **Blind-review write-once sealing & anti-override**: Sealed single and A/B blind reviews (`result.json`, `worker_result.json`, `compare_result.json`) can no longer be overwritten; manual verification cannot bypass or contradict sealed external worker verdicts (`worker_result.json` / `blind.json`).
- **Strict `feed_verdict` enforcement & isolated multimodal images**: Added `strict` support to `review_blind(action="verify")` (and CLI `blind verify --strict` pass-through) requiring `feed_verdict` whenever `feed_0_3s.jpg` exists; hardened `readBlindArtifactImages` with `realpath` job-directory containment, selective `artifacts` filtering, and A/B compare image support; stripped metadata (`-map_metadata -1`) from blind proxy/image artifacts.
- **Subprocess & Windows hygiene**: Added `/[\r\n\0]/` control-character argument validation to sync `tryRun` (matching `spawnCommand`), migrated `src/lib/score.mjs` video decoding onto `runAsync` for full Windows `.cmd` process-tree cleanup and timeout safety, and stripped leading UTF-8 BOM (`\uFEFF`) in JSON readers (`src/cli.mjs` `readJsonOption` and `src/lib/blind-review.mjs`).

### Fixed
- **Non-rhythmic audio beat handling (`beat_map`, `qa_rhythm`)**: Fixed `beatSalience` baseline inflation and fallback grid periodicity checks so white noise and pure voiceover no longer hallucinate BPM grids or falsely fail `gate --release` (returning non-failing `NO_RHYTHM` on embedded audio without explicit `--beats`/`--music`/`--bpm`), and added an energy floor to `beat_map` drop detection so near-silent intros cannot outrank real drops.
- **Attention valley detection on steady BGM (`qa_attention`)**: Added syllabic amplitude-modulation gating to speech detection so continuous tones or flat background pads no longer mask `attention.valley`.
- **Media scan, opening legibility & complexity edge cases**: Ignored `attached_pic` album-art streams in `media-scan.mjs`, handled `-Infinity` loudness/peak digital silence without silent bypass, aligned default closing fade-out tail window with `maxFadeOut` (`1.5s`), closed unclosed freeze intervals against video duration, fixed `opening-legibility.mjs` so large 2-character CJK titles are detected alongside more tightly spaced light/dark titles (reporting `decode.corrupt` on incomplete legibility decodes), and fixed `rhythm-complexity.mjs` so identical constant block sequences report `sequenceRepetition = 1`.
- **Phone-feed review & promo pipeline**: Phone-feed reviews cap timestamps to the first three seconds of the video track, reject contradictory verdicts and invalid swipe times, and surface blind-report verdicts in status summaries. The promo renderer waits for indexed background images, verifies frame count and audio duration, and restores previous outputs on replacement failure.
- **Plugin manifest & npm README packaging**: Fixed `.claude-plugin/plugin.json` root-relative paths (`./mcp_config.json`, `./skills/video-qa`, `./agents/*`), moved `README.zh-CN.md` to `docs/README.zh-CN.md` so npm displays the English `README.md` by default, and included `agents/` in npm `files`.

## 0.6.0

### Added
- **Opening mobile legibility & text-overload probe (`src/lib/opening-legibility.mjs` inside `qa_hook` / `hook`)**: Samples 0–3s at 3fps (`960x540` landscape / `540x960` portrait), detects persistent text lines with zero dependencies, and flags `hook.small_text` (`reflex`, `>= 4` lines `< 2.5%` frame height) and `hook.text_overload` (`reflex`, `>= 10` simultaneous text lines) with `metrics.legibility` (`smallLineBoxes`, `minLineHeightPct`, `maxTextLines`, `smallTextLines`) and `--min-text-pct` / `--max-text-lines` overrides.
- **Impatient phone-feed scroller blind persona (`video-feed-scroller`, `feed_0_3s.jpg`, `feed_verdict`)**: `review_blind` (`pack` mode) now generates a 360px-wide 0–3s phone-feed strip (`feed_0_3s.jpg`, also returned when `include_images: true`) and accepts `feed_verdict: { decision: "stay"|"swipe", swipe_at_sec, reason, readable_text }` via MCP `review_blind(action="verify")` and CLI `blind verify --feed-verdict`.
- **Human-feedback calibration sample & regression fixture**: Added `promo/feedback/2026-12-31-opening-swipe.json` and `test/fixtures/promo-v050-opening.mp4` regression coverage in `unit-hook.test.mjs`.

### Changed
- **Behavior change in `review_blind(action="verify")`**: When `feed_verdict.decision === "swipe"`, the sealed review status is forced to `"revise"` even if all four narrative checks pass.

## 0.5.0

### Added
- **Attention / retention curve, audio dynamics & RGB color probe (`qa_attention` / `attention`)**: Per-second fused attention curve (motion + scene novelty + audio dynamics + 300–3400Hz speech), top 3 drop-off risks, `attention.valley` (>2s without stimulus), `ending.dead_tail` (>1.5s static ending tail), `audio.flat_dynamics`, visual-accent `audio.low_sfx_coverage`, and whole-video RGB brightness/colorfulness (`visual.dark_video`).
- **Cover & title CTR audit (`qa_cover` / `cover`)**: Evaluates thumbnails at 240px feed size for contrast (`cover.low_contrast`), subject fill (`cover.small_subject`), 16:9→4:3 center-crop loss (`cover.crop_cutoff`), title length (`cover.title_issue`), dim feed look (`cover.dim_feed`), clutter (`cover.cluttered`), and optional 0–3s video hook consistency (`cover.hook_mismatch`).
- **Blind review v2 (`review_blind`)**: Generates audio waveform profile (`audio_profile.jpg`) and optional low-res proxy video (`include_proxy`), supports structured viral `scorecard` (`hook_score`, `drop_off_sec`, `takeaway`, `share_target`, `comment_trigger`), multi-persona `personas`/`panel_reports`, and anonymized A/B pairwise judging (`compare_prepare` / `compare_verify`).
- **Text-cluster safe-zone engine, CN platforms, platform loudness & mobile legibility**: Filters out flat desktop taskbars/window borders in `analyzeSafeZones`, adds `douyin`, `xiaohongshu`, `channels` presets and B站 `top_danmaku`/`bottom_bar` zones, escalates >2.5 LU quiet mixes on UGC platforms to `audio.loudness_too_quiet` (`reflex`), and checks `raea` `render.json` mobile text height `< 4%` (`layout.text_too_small`).
- **Vertical 16:9→9:16 reframe check (`reframe` / `check_reframe`)**: Measures 9:16 center-crop active-subject retention (`reframe.subject_cropped`) and emits a per-second optimal dynamic pan `cropTrack`.
- **Version comparison & release readiness (`qa_compare` / `compare`, `gate --release`)**: Computes 0–100 `readinessScore` on `gate`, adds `--release` strict profile, and diffs v1 vs v2 across readiness, hook, attention, findings, and per-second curves.
- **Retention data calibration loop (`qa_calibrate` / `calibrate`)**: Imports B站/YouTube Studio retention CSV/JSON, correlates viewer drop-offs with per-second signals, and persists `.video-qa/calibration.json` auto-loaded by `qa_hook` and `qa_attention`.

## 0.4.0

### Added
- **Pre-render beat map export (`beat_map` MCP tool & `beats` CLI)**: Multi-band onset strength autocorrelation tempo tracker with per-section phase tracking, bar downbeats, 8-bar phrases, musical drop detection, tempo-drift warning, and exact frame numbers (`video-qa.beats/1`), plus Remotion helper example (`examples/remotion/beats-helpers.ts`).
- **Visual-accent beat alignment & drop-hit check (`qa_rhythm` / `rhythm`)**: Added `music_path` (`--music`), `beats_path` (`--beats`), and `events: 'cuts'|'accents'|'both'` (`--events`) to evaluate motion bursts, flashes, and pop-ins alongside hard cuts (`rhythm.accent_off_beat`, `rhythm.drop_miss`, `rhythm.downbeat_ratio`) with per-event `shiftFrames` guidance.
- **Opening 0–3s hook probe (`qa_hook` MCP tool & `hook` CLI)**: Parallel opening RGB + whole-film coarse motion + opening audio scan checking `hook.late_payoff`, `hook.text_card`, `hook.black_flash`, `hook.freeze`, `hook.silent_open`, and `hook.dim_open`, plus informational `hookScore` (0–100).
- **Default hook gate & warning visibility**: `gate` now runs `qa_hook` by default (disable with `--no-hook`), and non-strict CLI verdicts print `PASS (N warnings)` instead of bare `PASS` when active `reflex` findings exist.
- Import ai-anim engine checks through `--external-report` and MCP `external_report_path`, including source verdicts, rule tiers, audited waivers, and skipped coverage.
- Run the original ai-anim attention-rhythm, focus, complexity, and repetition scores using `score` or MCP `qa_score`, with direct video sampling or existing attention JSON.

## 0.3.0

### Added
- **8-format captions & word-timestamp compatibility (`qa_captions` / `captions`)**: Added `.ass`/`.ssa`, `@remotion/captions` JSON (`startMs`/`endMs`), `raea` `words.json` (seconds and frame-based with `--fps`), HyperFrames `transcribe --json`, Whisper (`segments`/`words`), Deepgram JSON, and `ai-anim` `*.narration.json`, with `groupWordCues()` smart phrase grouping (`granularity: 'auto'|'cue'|'word'`) and two-stage timing/EOF vs grouped CPS validation.
- **Multi-engine fact verification (`qa_facts` / `facts`)**: Added zero-dependency extractors for `raea` `*.render.json` (folding counter/typewriter runs across frames), HyperFrames `.html`/`.htm` (stripping `<style>`/`<script>`/attrs + reading `data-composition-variables`), Manim `.py`, `.ass`/`.ssa`, and `inputProps.json`/`variables.json`.
- **External QA report ingestion & rule-scoped waivers (`external_report_path`)**: Ingests `raea check -o check.json` and `hyperframes check --json` into `external.error` (`reflex`), `external.warn` (`reflex`), `external.note` (`finish`), and `external.invalid_report` (`floor`). Waivers for `external.error` and `external.warn` require a specific non-wildcard `rule` field (`--rule`).
- **Platform safe-zone presets (`platform`)**: Added `tiktok`, `reels`, `shorts`, `youtube`, and `bilibili` UI hazard presets reusing the single-pass `8fps 480x270` grayscale buffer.
- **Timeline cut extraction & unified `gate` CLI**: Added `timeline_path` (`--timeline`) in `qa_rhythm` for `raea` `scenes.json`, HyperFrames `index.html`, and `ai-anim` `*.timing.json`; added `video-qa-mcp gate <video.mp4>` combining all probes in one command.
- **Ecosystem distribution & 4-engine fixtures**: Added `.claude-plugin/plugin.json`, `.agents/plugins/marketplace.json`, and offline examples under `examples/{remotion,raea,hyperframes,manim}/`.

## 0.2.0

### Added
- **Platform safe-zone intrusion probe (`safe_zone` in `qa_video` & `--safe-zone` in CLI)**: Reuses the decoded `8fps 480x270` grayscale buffer (zero extra FFmpeg passes) to detect high-contrast foreground intrusion inside portrait (9:16) and landscape (16:9) UI hazard margins (`layout.safe_zone_intrusion`).
- **Voiceover & caption alignment tool (`qa_captions` & CLI `captions`)**: Parses `.srt`/`.vtt` cues and compares timing, overlap, EOF overrun, weighted CPS, and `300Hz–3400Hz` speech-band audio energy (`captions.invalid_timing`, `captions.overlap`, `captions.past_eof`, `captions.silent_cue`, `captions.unsubtitled_speech`, `captions.cps_too_high`).
- **JSX/TSX/JS/TS visible-text & copy-key fact scanning (`qa_facts`)**: Zero-dependency state-machine scanner extracts visible JSX text children and copy properties (`caption`, `text`, `title`, `narration`, etc.) while ignoring CSS/layout props (`style={{ width: 1920 }}`, `durationInFrames={150}`) and comments, recording scanned files in `scanned_code_files`.

## 0.1.1

### Fixed & Improved
- **Single-pass async `qa_video` decode**: Consolidated decode check, `blackdetect`, `freezedetect`, `8fps 480x270` motion/density buffer, `volumedetect`, and EBU R128 `loudnorm` into one async FFmpeg `-filter_complex` pass (`scanVideoFullAsync`), avoiding MCP event-loop blocking.
- **Black interval & loop seam accuracy**: Prevented extended opening black (`> 1.5s`) and full-black videos from being masked as `black.fade_in`; added `0/0` `avg_frame_rate` fallback to `r_frame_rate`; switched `checkLoopSeamAsync` to `-sseof -0.15` last-frame extraction.
- **Native-FPS rhythm cut detection (`qa_rhythm`)**: Switched auto-cut extraction to FFmpeg `scdet=t=10` in a single async pass with audio extraction (falling back to high-FPS `detectHardCuts` if `scdet` is unavailable), and replaced `onsets[0] % period` with circular mean phase fitting for custom `bpm`.
- **Unit-aware `qa_facts` verification**: Fixed hyphenated dates/ranges/IDs (`2026-12-06`, `10-20%`, `UTF-8`) and word-initial `m`/`b` collisions (`100 models`, `10,000 benchmarks`), and prevented unitless facts (`50 ms`) from matching suffixed claims (`50%`, `50亿`).
- **Unified waivers & strict gates**: Added `waivers_path` + `target` scoping across `qa_video`, `qa_rhythm`, and `qa_facts`; preserved `floor` `waiver.invalid` priority over `waiver.reused_reason`; defaulted `qa_facts` `strict` to `true`.
- **CLI & blind review**: Refactored CLI parsing onto `node:util` `parseArgs`, added `blind verify` and `waivers --add --target`, aligned exit codes with `res.ok`, enforced `requestId` validation against path traversal, and used hardlink-first candidate snapshots.

### Engineering
- Added `jsconfig.json` + `npm run typecheck` (`tsc --noEmit` with zero runtime dependencies).
- Added cross-platform GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`) and `prepublishOnly` check gate.

### Agent Ecosystem
- **MCP Prompts (`prompts/list` & `prompts/get`)**: Added `video-qa-gate` and `blind-review-sop` prompt templates without increasing `tools/list` schema overhead.
- **Multimodal `review_blind`**: Added `include_images` (`prepare` / `status`) returning base64 JPEG MCP image content blocks (`opening_0_3s.jpg`, `contact_sheet.jpg`).
- **Universal Skill & Plugin Bundle**: Added `skills/video-qa/SKILL.md` (bundled in npm package + printable via `video-qa-mcp skill`), `agents/video-blind-reviewer.md`, `plugin.json`, and `mcp_config.json`.

## 0.1.0
- Initial release of `@suan-11/video-qa-mcp` with `qa_video`, `qa_rhythm`, `qa_facts`, `review_blind`, three-tier verdict model, waiver audit, and standalone CLI.
