# Changelog

## Unreleased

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
