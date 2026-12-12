# `@suan-11/video-qa-mcp`

> **零依赖、跨引擎的视频质检、节拍核对、事实表防幻觉与两阶段隔离盲审层**（兼容 Remotion、HyperFrames、`raea`、Manim、Motion Canvas、`ai-anim` 与 FFmpeg/扩散模型成片）。

[English Documentation (README.md)](./README.md)

## 为什么需要它

AI Coding Agent 已经能用 Remotion、HyperFrames 或 Manim 批量生成视频，但普遍缺少独立的成片质检门禁来拦截以下典型“AI 废片”问题：
- **PPT 罚站段**：连续静止超过 `3.5s`（`density.static_span`）或稀薄 2 秒窗口占比过高（`density.sparse_windows`）
- **中段黑闪与静音轨**：`black.mid_film`、`audio.silent`
- **假运动与画面太吵**：全片匀速慢漂（`motion.uniform_drift`，帧差 CV < 0.30）或单帧变化面积超过 1/3（`motion.crowded_area`）
- **剪辑不踩拍**：基于低频底鼓起音重建节拍网格 + 最小二乘精修（`rhythm.off_beat`）
- **字幕/旁白编造数字**：核对 SRT/VTT/文稿中的数字是否全部出自 `FACTS.md`（`facts.unverified_number`）
- **创作者自评放水**：两阶段隔离盲审 `review_blind`（先匿名看首 3 秒连拍与 12 宫格接触表，再揭盲核对叙事四问）

**零第三方 npm 依赖**，只需 **Node.js ≥ 20** 与本机 **`ffmpeg` / `ffprobe`**（支持 `VIDEO_QA_FFMPEG` / `VIDEO_QA_FFPROBE` 环境变量覆盖）。

---

## 10 秒快速接入

### Claude Code
```sh
claude mcp add video-qa -- npx -y @suan-11/video-qa-mcp
```

### Codex CLI（`~/.codex/config.toml`）
```toml
[mcp_servers.video_qa]
command = "npx"
args = ["-y", "@suan-11/video-qa-mcp"]
```

### Cursor / Windsurf / Antigravity（`mcpServers`）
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

### 独立 CLI（CI / 本地脚本）
```sh
npx @suan-11/video-qa-mcp gate --strict out.mp4 --platform tiktok --timeline scenes.json --captions captions.json --facts FACTS.md --external-report check.json
npx @suan-11/video-qa-mcp check --strict out.mp4 --expect-size 1920x1080 --expect-fps 60 --expect-audio required --platform bilibili
npx @suan-11/video-qa-mcp rhythm --strict out.mp4 --timeline scenes.json
npx @suan-11/video-qa-mcp captions --strict out.mp4 captions.json --fps 30
npx @suan-11/video-qa-mcp facts FACTS.md captions.json src/Video.tsx render.json index.html scene.py --waivers .video-qa/waivers.json --strict
npx @suan-11/video-qa-mcp blind prepare out.mp4
npx @suan-11/video-qa-mcp blind verify <requestId> --blind-report @blind.json --checks @checks.json
npx @suan-11/video-qa-mcp waivers .video-qa/waivers.json --add --judge external.error --rule text.contrast --guard "neon pill verified" --reason "Neon glow contrast verified manually on frame 12."
```

## 多引擎兼容矩阵

| 引擎 | 字幕 / 词点 | 事实核查（`qa_facts`） | 时间线切点 | 外部报告融合 |
|---|---|---|---|---|
| **Remotion** | `@remotion/captions` JSON、SRT/VTT | `.tsx`/`.jsx`/`.ts`/`.js`、`inputProps.json` | `scdet` 自动提取 / `--cuts` | — |
| **HyperFrames** | `transcribe --json`、SRT/VTT | `.html`/`.htm`、`data-composition-variables` | `index.html` (`data-start`) | `hyperframes check --json` |
| **`raea`** | `words.json`（秒 / 帧） | `*.render.json`（动态折叠）、`words.json` | `scenes.json` | `raea check -o check.json` |
| **Manim** | `.ass`/`.ssa`、SRT/VTT | `.py`（`Text`/`Tex`/`voiceover`）、`.ass` | `scdet` 自动提取 / `--cuts` | — |
| **`ai-anim` / FFmpeg** | `*.narration.json`、Whisper/Deepgram JSON | `*.narration.json`、`.md`、`.srt` | `*.timing.json` / `scdet` | `anim check --report` |

### 接入 ai-anim 工程判定

将两个仓库放在同级目录，从 ai-anim 仓库运行：

```sh
node scripts/anim.mjs check example-config-only --report out/example-config-only/engine-check.json
node ../video-qa-mcp/bin/video-qa-mcp.mjs gate out/example-config-only/example-config-only.remotion.mp4 --external-report out/example-config-only/engine-check.json --json
```

MCP 的 `qa_video` 也可用 `external_report_path` 传入该报告。统一门禁对成片做媒体检测，同时合并对应任务的工程判定，保留原有的 Floor、Reflex、Finish 级别及已审计的豁免。源检查失败或中断时合并判定会失败。`--strict` 也会拦截有跳过项、快捷采样或仅选了部分镜头的报告。JSON 中的 `externalReport.source` 会列出渲染器、检查范围和跳过原因。

### v0.3.0 本地实测记录
- 四引擎离线夹具（`examples/{remotion,raea,hyperframes,manim}/`）：全部通过 `facts --strict`，0 漏报、0 布局/样式误报。
- 真实 Remotion 渲染成片（`paperfold.audio.remotion.draft.mp4` 48s @24fps、`native-full.remotion.draft.mp4` 13.9s @60fps）：`gate --platform youtube --strict` 准确检出 `black.mid_film`、`density.sparse_windows` 与 `rhythm.off_beat`（103.46 BPM，中位偏移 192.7ms），`floor` 与 `youtube` 安全区均为 0 误报；`blind prepare` 正常生成 `opening_0_3s.jpg`、`contact_sheet.jpg` 与 SHA-256。

---

## 独立评分

评分器可以直接读 MP4，也可以重算 `ai-anim` 的 `attention.json`。两条路径都用原有的 `bit` / `aigen` 注意力节奏、焦点质量、复杂度与重复度公式。

```sh
node bin/video-qa-mcp.mjs score render.mp4 --events rhythm.json --profile bit --json
node bin/video-qa-mcp.mjs score attention.json --strict --json
```

视频输入用 FFmpeg 抽样，运动信号回看 0.15 秒。`rhythm.json` 提供 `pressure`、`hold`、`release`、`residue` 时间段，段中还可声明归一化的 `focus` 框。缺少完整节奏表时，注意力节奏记为未评。缺少可测主体框时，焦点质量也记为未评。`--strict` 沿用原先的注意力验收口径，要求开头、释放波和拟合分同时达线。复杂度与重复度是读数，注意力分是画面显著性的代理指标。

## 6 个 MCP 工具

| 工具 | 核心功能 | 主要输出 |
|---|---|---|
| `qa_score` | 对视频或注意力采样 JSON 运行独立评分 | `{ ok, rhythmScore, focus, complexity, repetition }` |
| `qa_video` | 单次 `ffmpeg` 解码体检、黑场/静帧、事件密度、1/3 并发面积、匀速漂移 CV、EBU R128 响度、可选 `safe_zone` 平台安全区遮挡检测与期望规格核对（未传标 `NOT_CHECKED`） | `{ ok, tiers: { floor, reflex, finish }, specs, motion, safeZone, findings }` |
| `qa_rhythm` | 低频起音节拍网格 + 最小二乘精修；未传 `cuts` 且有视频流时通过 `scdet` 自动提取硬切点 | `{ ok, status, bpm, medianOffsetMs, onBeatRatio, worstCuts }` |
| `qa_captions` | 字幕时间轴合法性、重叠、越界、加权 CPS 语速与 300–3400Hz 语音频带对齐（检出有字无声 / 有声无字） | `{ ok, cue_count, max_weighted_cps, silent_cues, unsubtitled_spans, findings }` |
| `qa_facts` | 剥离 SRT/VTT 序号与时间轴、提取 `.tsx`/`.jsx`/`.ts`/`.js` 可见文案与文案字段（自动忽略布局/CSS 数值）对比 `FACTS.md` | `{ ok, verified_count, unverified_count, unverified, scanned_code_files, unchecked_files }` |
| `review_blind` | `prepare` 抽首 3 秒横条 `opening_0_3s.jpg` + 12 宫格 `contact_sheet.jpg` 并算 SHA-256；`verify` 验哈希防篡改并封存 `blind.json` 与叙事四问 `result.json`（`prepare`/`status` 传 `include_images: true` 可附带 Base64 JPEG 图片块） | `{ requestId, status, artifacts, blind_instructions }` |

## Agent Skill 与 MCP Prompts

- **安装技能包**：`npx skills add suan-11/video-qa-mcp`（或运行 `npx @suan-11/video-qa-mcp skill` 输出内置 `SKILL.md`）。
- **内置 MCP Prompts**（`prompts/list`）：`video-qa-gate`（确定性 QA 与修片门禁）与 `blind-review-sop`（隔离盲审子智能体流程）。
- **插件包**：仓库根目录已附带 `plugin.json`、`mcp_config.json`、`skills/video-qa/SKILL.md` 与 `agents/video-blind-reviewer.md`。

## 运行测试、类型检查与 Before/After 演示

```sh
npm run check
npm run demo
```

## 开源协议

MIT
