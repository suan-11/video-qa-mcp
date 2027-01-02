# `@suan-11/video-qa-mcp` Architecture Audit Baseline & Roadmap

This document captures the verified engineering baseline established in **v0.6.1** and outlines the prioritized technical and product roadmap for **v0.7 → v1.0+**.

---

## 1. v0.6.1 Hardening Baseline (Shipped & Verified)

The `v0.6.1` release closed all P0 correctness/integrity blockers, hardened subprocess & Windows behavior, and prepared ecosystem distribution across npm and the Official MCP Registry:

- **Blind-review protocol integrity (`src/lib/blind-review.mjs`, `src/mcp-server.mjs`, `src/cli.mjs`)**:
  - Enforced write-once atomic exclusive sealing (`flag: 'wx'`) for `result.json`, `worker_result.json`, `blind.json`, and `compare_result.json` so sealed single and A/B reviews cannot be overwritten.
  - Prevented manual verification from bypassing or contradicting sealed external worker verdicts (`worker_result.json` / `blind.json`), while preserving late-worker fallback handling.
  - Added `strict: true` enforcement (MCP + CLI `blind verify --strict`) requiring a valid `feed_verdict` whenever `feed_0_3s.jpg` exists.
  - Hardened `readBlindArtifactImages` with `realpath` containment inside `jobDir`, selective `artifacts` filtering (`opening_0_3s`, `contact_sheet`, `feed_0_3s`, `audio_profile`), and A/B compare image support; stripped container metadata (`-map_metadata -1`) from blind proxy/JPEG artifacts.
- **Core QA probe accuracy (`beat-map`, `rhythm-probe`, `attention-probe`, `media-scan`, `opening-legibility`, `rhythm-complexity`)**:
  - Eliminated beat-grid hallucinations on non-rhythmic audio (white noise, pure voiceover) via matched-window `beatSalience` null baselines, harmonic periodicity/inlier gates in `fitBeatGrid`, and non-failing `NO_RHYTHM` status on embedded audio during `gate --release` (when `--beats`/`--music`/`--bpm` are not forced).
  - Added an energy floor to `beat_map` drop detection so near-silent intros cannot outrank real musical drops.
  - Added 3–8 Hz syllabic envelope modulation gating to `qa_attention` so steady BGM or continuous tones no longer blind `attention.valley`.
  - Excluded `attached_pic` album-art streams, handled `-Infinity` digital silence without silent bypass, aligned closing `black.fade_out` tail (`1.5s`) with `maxFadeOut`, closed unclosed freeze spans against video duration, fixed 2-character large CJK title detection in `opening-legibility.mjs`, and fixed constant block `sequenceRepetition = 1` in `rhythm-complexity.mjs`.
- **Subprocess, Windows & packaging hygiene (`proc.mjs`, `score.mjs`, `.gitattributes`, manifests, `server.json`)**:
  - Added configurable default subprocess timeouts (`DEFAULT_TIMEOUT_MS` / `VIDEO_QA_TIMEOUT_MS`, default 10 min, opt-out via `0` / `Infinity`) across `tryRun` and `tryRunAsync`, control-character (`/[\r\n\0]/`) argument validation in sync `tryRun`, and migrated `score.mjs` decoding onto `runAsync` for full Windows `.cmd` process-tree cleanup.
  - Added UTF-8 BOM (`\uFEFF`) stripping in JSON readers (`cli.mjs`, `blind-review.mjs`) and `.gitattributes` LF line-ending rules.
  - Fixed `.claude-plugin/plugin.json` root-relative (`./`) paths, moved `README.zh-CN.md` to `docs/README.zh-CN.md` so npm renders the English `README.md` by default, bundled `agents/` in npm `files`, and added Official MCP Registry `server.json` (`2025-12-11` schema) + `package.json#mcpName`.

---

## 2. Remaining Engineering & Algorithm Backlog (Targeted for v0.7)

| Area | Concrete Gap | Planned Resolution |
|---|---|---|
| **FFmpeg Decode Redundancy** | A single `gate --release` currently spawns 4 `ffprobe` + 11 `ffmpeg` processes (up to 7 `ffprobe` + 16 `ffmpeg` with optional probes, decoding the full video 5–6 times and full audio 3–4 times, buffering ~115–345 MB PCM on 30-min videos). | Build a **Shared Decode Bus** (`1× ffprobe` + `1×` shared 8fps/4fps + `loudnorm` + streaming audio envelope pass + `1×` combined `scdet` + accent pass), cutting decodes by **65–75%**. |
| **CLI / MCP Orchestration Split** | `gate` (`readinessScore`), standalone `reframe`, and `waivers --add` exist only in CLI; `compare.mjs` bypasses `dispatchToolCall` and skips waivers/calibration; `qa_compare --rhythm` bursts up to 16 concurrent child processes. | Extract unified `src/lib/gate.mjs`, expose MCP `qa_gate`, `qa_reframe`, and `qa_waivers`, share waiver/calibration resolution in `compare.mjs`, and enforce a zero-dep concurrency semaphore (`min(4, cpus)`). |
| **MCP Stdio Transport** | `mcp-server.mjs` serializes all JSON-RPC requests behind one promise queue (blocking `ping`/`tools/list`/`qa_facts`), drops `notifications/cancelled`, lacks disconnect abort/`EPIPE` handling, skips recursive nested object validation, and omits tool annotations. | Decouple lightweight vs heavy request dispatch, wire `notifications/cancelled` + `stdin` close to `AbortSignal`, add recursive schema validation, negotiate protocol version, and add `readOnlyHint`/`destructiveHint` annotations. |
| **Config Root Discovery** | Probes search `dirname(videoPath)/.video-qa/` while `waivers` writes `<cwd>/.video-qa/`, silently missing project-root config when renders live in `out/` or `dist/`. | Walk upward from target path to project/Git root when auto-discovering `.video-qa/waivers.json` and `.video-qa/calibration.json`. |
| **Retention Calibration (`qa_calibrate`)** | Natural 0–2s opening bounce pegs `valleyAttentionThr` to its cap (`45`) regardless of correlation sign; RFC 4180 quoted CSV throws; YouTube >100% replay spikes get clamped. | Exclude 0–2s bounce window from mid-video valley fitting, validate correlation direction, parse quoted CSV properly, preserve replay spikes, and require minimum samples or damped updates. |
| **Fact Checking (`qa_facts`)** | Scientific notation (`1.5e-5`), magnitude units (`50 ms` vs `50 s`, `10 KB` vs `10 GB`), and semver (`0.6.0`) lose precision; SRT tag stripping (`/<[^>]+>/g`) erases comparison expressions (`if a < 5 and b > 2`); JSX/JSON extractors miss some numeric/constant expressions. | Normalize scientific notation & SI/time/storage units, restrict SRT/VTT tag stripping to valid HTML/ASS formatting tags, and expand JSX/JSON extraction coverage. |
| **Geometry, Timing & Speech** | Rotation (`side_data_list`), SAR, and portrait safe-zone scaling (`scale=480:270`) distort non-16:9 media across probes; non-zero `start_time` shifts timestamps; `hook-probe` hardcodes `freezedetect d=0.4` and uses container `duration`; `qa_captions` bandpass energy still confuses loud BGM with speech. | Share canonical display geometry (`width`/`height`/SAR/rotation) from `probeMediaInfo`, preserve aspect ratio in safe-zone/reframe/cover analysis, apply `start_time=0`, honor `freeze_min_sec` + `videoDuration`, and add ZCR + syllabic modulation gating to `qa_captions`. |
| **Waiver Registry & Disk Hygiene** | `ai-anim.*` codes are unregistered in `FINDING_CODES` (attempting to waive triggers `floor: waiver.invalid`); failed `review_blind` prep leaves orphan directories with no prune/TTL. | Register `ai-anim.*` in `FINDING_CODES` and add cleanup-on-error + optional retention pruning for `.video-qa/reviews/`. |
| **Type Safety & Test Coverage** | `jsconfig.json` has `strict: false` (hiding 114 `strictNullChecks` issues); 3/12 MCP tools (`qa_cover`, `qa_calibrate`, `qa_captions`) lack stdio E2E calls; 25/67 finding codes lack direct assertions; `npm run demo` has no CI assertions. | Enable `strictNullChecks: true` incrementally, add stdio E2E tests for all 12 tools, close the 25/67 finding-code & multi-persona/proxy/worker-error test gaps, and assert demo + 4-engine example invariants in CI. |

---

## 3. Algorithmic Ceiling Map

Understanding where deterministic JS + FFmpeg excels versus where higher-level models are required keeps the core fast, honest, and zero-dependency:

| QA Dimension | Deterministic JS / FFmpeg Ceiling | Recommended Upgrade Path |
|---|---|---|
| Container specs, black/freeze, loop seams, EBU R128 loudness, hard cuts, caption structure | **High** — fully solvable deterministically | Shared Decode Bus + geometry/SAR/`start_time=0` cleanup |
| Pacing density, uniform drift, crowded motion area | **Medium** — strong on 2D motion graphics; live-action/3D/GenAI camera moves can over-trigger `crowded_area` | Lightweight block phase-correlation / global camera-motion compensation before frame differencing |
| Beat tracking & drop alignment | **High on steady BGM**; ceiling on rubato/tempo-drifting or heavy speech-over-music mixes | Deterministic salience + periodicity + drop floor (done in v0.6.1); optional external beat/stem adapters (e.g., ONNX Beat This! / Demucs) |
| Mobile legibility & safe-zone text occlusion | **Hard ceiling** on busy photographic/textured backgrounds via connected components alone | Prefer engine render manifests (`render.json`/DOM) first; optional OCR bridge (ONNX DBNet / PaddleOCR) for pixel-only renders |
| Voiceover-caption alignment (speech vs BGM) | **Low–Medium ceiling** via raw 300–3400 Hz energy | Deterministic ZCR + 3–8 Hz syllabic modulation; optional external Silero VAD (ONNX) / Whisper forced alignment |
| Numeric fact verification (`qa_facts`) | **Medium ceiling** via regex/static scanning (misses rendered-only pixels & complex runtime expressions) | Unit/sci-notation normalization + engine AST/manifest export; end-to-end pixel/audio verification via optional OCR/ASR + LLM claim binding |
| Hook appeal, semantic retention, thumbnail CTR, subject reframe | **Hard ceiling** — pixel saliency is a proxy, not semantic or emotional comprehension | Position deterministic probes as a **$0 pre-filter + telemetry layer** feeding targeted VLM blind review and regularized retention calibration |
| Anti-bias blind review (`review_blind`) | **High (protocol-enforced)** | Write-once sealing, external anti-override, strict `feed_verdict`, and stripped metadata (shipped in v0.6.1) |

---

## 4. Strategic Positioning & Competitive Moat

As native multimodal VLMs become cheaper and faster at generic video commentary, `video-qa-mcp` intentionally avoids competing as a generic "watch my video and give opinions" wrapper. Instead, it acts as the **deterministic compiler + anti-sycophancy review protocol** for AI video pipelines, anchored on four durable moats:

1. **Offline, $0-Token, Millisecond & Pixel-Exact CI Gating**: EBU R128 loudness, black/freeze frames, exact geometric UI safe zones, millisecond beat offsets, and source-linked numeric fact checks cannot be replaced by stochastic VLM calls in automated CI.
2. **Protocol-Level Anti-Sycophancy Blind Review**: Smarter creator models become *better* at rationalizing their own drafts. Enforcing anonymous artifacts, phone-feed 3-second swipe gates, and write-once cryptographic/file sealing solves self-grading bias structurally.
3. **Global + Chinese Dual-Platform & Real Retention Loop**: Uniquely combines Western (`YouTube`, `TikTok`, `Reels`, `Shorts`) and Chinese (`Bilibili`, `Douyin`, `Xiaohongshu`, `WeChat Channels`) safe-zone/loudness standards with real creator retention-curve calibration.
4. **Zero Runtime Dependencies & Cross-Engine Neutrality**: Zero third-party npm packages (`npm publish --provenance` ready) provides immediate supply-chain trust across Remotion, HyperFrames, `raea`, Manim, Motion Canvas, `ai-anim`, and hybrid generative-video pipelines.

---

## 5. Phased Roadmap (`v0.7` → `v1.0+`)

```mermaid
flowchart LR
  V061["v0.6.1 (Done)\nP0 Fixes, Hardening & MCP Registry"] --> V07["v0.7\nShared Decode Bus, qa_gate & Source Fix Packets"]
  V07 --> V08["v0.8\ndoctor/init, GitHub Action/SARIF & GenAI/C2PA Probes"]
  V08 --> V10["v0.9-v1.0+\nMCP Apps UI, MCP Tasks & VLM Triage Protocol"]
```

### `v0.7` — Shared Decode Bus, Unified `qa_gate`, MCP Transport & Source-Aware Fix Packets
- **Shared FFmpeg Decode Bus & Bounded Concurrency**: Deduplicate `ffprobe` and video/audio passes across `video`, `hook`, `attention`, `reframe`, and `rhythm` (65–75% fewer decodes); add a zero-dependency process semaphore and streaming audio envelope accumulation for long videos.
- **Unified `src/lib/gate.mjs` & MCP Parity**: Expose `qa_gate`, `qa_reframe`, and `qa_waivers` as first-class MCP tools; route `qa_compare` through the shared pipeline with upward `.video-qa/` root discovery.
- **MCP Stdio Modernization**: Non-blocking dispatch for lightweight tools, `notifications/cancelled` + disconnect `AbortSignal` cleanup, protocol version negotiation, recursive schema validation, and standard tool annotations.
- **Source-Aware Fix Packets**: Accept lightweight engine render/timeline manifests (reusing `raea` `scenes.json`, HyperFrames `index.html` `data-start`, Remotion composition maps, and Manim scene metadata) so findings emit `sourceFile`, `sceneId`, `frameRange`, and actionable deltas (`shiftFrames`, `minFontSizePx`).
- **Algorithm & Type/Test Closure**: Redesign `qa_calibrate`, normalize units/sci-notation and SRT tags in `qa_facts`, fix rotation/SAR/portrait safe zones, register `ai-anim.*` in `FINDING_CODES`, enable `strictNullChecks`, and close remaining MCP E2E & finding-code test gaps.

### `v0.8` — Zero-Friction Onboarding, CI/CD & Hybrid Generative-Video Probes
- **Developer Onboarding (`doctor` & `init`)**:
  - `video-qa-mcp doctor`: Verify Node, `ffmpeg`/`ffprobe`, and filter availability (`scdet`, `loudnorm`, `libvmaf`) with actionable setup hints.
  - `video-qa-mcp init`: Auto-detect Remotion / HyperFrames / `raea` / Manim workspaces and scaffold `.video-qa/`, a **Claude Code `PostToolUse` post-render QA hook**, and a CI workflow.
- **Composite GitHub Action & SARIF / PR Comments**: Official GitHub Action with `--format sarif|markdown` posting Readiness Score, v1→v2 deltas, and failure timestamps directly on pull requests.
- **Hybrid Generative-Video Probes (Zero-Dep Core + Optional External Adapters)**:
  - **C2PA Content Credentials compliance**: Auto-detect optional `c2patool` to catch stripped or broken AI provenance manifests after FFmpeg re-encoding (`compliance.c2pa_missing`, `compliance.c2pa_broken`).
  - **Generative seam & flicker probes**: Deterministic cross-shot exposure/color histogram jump detection, high-frequency temporal texture flicker ("AI boil") scoring, and optional `libvmaf` encoding regression checks when present in the host FFmpeg build.

### `v0.9–v1.0+` — MCP Apps Visual Inspector, Async Tasks & Ecosystem Flywheel
- **MCP Apps Interactive Visual Inspector (`ui://video-qa/report`)**: Zero-dependency single-file HTML/Canvas/SVG inspector rendered inline in MCP Apps-capable hosts—showing synchronized attention curves, contact-sheet scrubbers, beat-alignment rulers, live global/CN safe-zone overlay toggles, and A/B sliders—with automatic JSON fallback for non-UI clients.
- **MCP Tasks (`io.modelcontextprotocol/tasks`) & Stateless Streamable HTTP**: Native cancellable async task handles and HTTP transport for 10–30 minute renders and cloud pipelines (e.g., Remotion Lambda).
- **Two-Tier Deterministic-Triage → Targeted Blind VLM Protocol**: Export compact anomaly slices (flagged timestamps + cropped ROIs + 360px phone-feed strip) so multimodal VLMs inspect only high-risk moments at ~10% token cost.
- **Remotion Companion Hooks**: Lightweight companion helpers (`useBeat()`, `usePulse()`, `<SafeZoneOverlay />`, and source-manifest export) connecting `beats.json` and safe-zone presets directly into React video compositions.
