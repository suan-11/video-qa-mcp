# `@suan-11/video-qa-mcp`

> **零依赖、跨引擎的视频质检、节拍核对、事实表防幻觉与两阶段隔离盲审层**（兼容 Remotion、HyperFrames、`raea`、Manim、Motion Canvas、`ai-anim` 与 FFmpeg/扩散模型成片）。

[English Documentation (README.md)](../README.md) · [路线图与架构演进 (ROADMAP.md)](./ROADMAP.md)

## 为什么需要它

AI Coding Agent 已经能用 Remotion、HyperFrames 或 Manim 批量生成视频，但普遍缺少独立的成片质检门禁来拦截以下典型“AI 废片”问题：
- **PPT 罚站段**：连续静止超过 `3.5s`（`density.static_span`）或稀薄 2 秒窗口占比过高（`density.sparse_windows`）
- **中段黑闪与静音轨**：`black.mid_film`、`audio.silent`
- **假运动与画面太吵**：全片匀速慢漂（`motion.uniform_drift`，帧差 CV < 0.30）或单帧变化面积超过 1/3（`motion.crowded_area`）
- **开头 3 秒钩子与中段流失风险**：高光太晚（`hook.late_payoff`）、暗底居中文字/标题卡（`hook.text_card`）、手机小字与同屏文字过载（`hook.small_text`、`hook.text_overload`）、开场黑闪/静帧/静音（`hook.black_flash`、`hook.freeze`、`hook.silent_open`）、连续 >2s 无刺激低谷（`attention.valley`）与 >1.5s 静态尾板（`ending.dead_tail`）
- **封面点击率与 4:3 / 9:16 裁切风险**：240px 信息流可读性、4:3 封面裁切与前 3 秒兑现核对（`qa_cover`）、16:9→9:16 竖屏主体裁切与动态平移轨道（`reframe`）
- **剪辑/动效不踩拍与错失高潮 Drop**：渲染前通过 `beat_map` 导出 `beats.json` 节拍表；渲染后核对硬切、文字弹出/闪白等视觉重音对拍（`rhythm.off_beat`、`rhythm.accent_off_beat`、`rhythm.drop_miss`、`rhythm.downbeat_ratio`）
- **字幕/旁白编造数字**：核对 SRT/VTT/文稿中的数字是否全部出自 `FACTS.md`（`facts.unverified_number`）
- **创作者自评放水**：两阶段隔离盲审 `review_blind`（先匿名看首 3 秒连拍与 12 宫格接触表，再揭盲核对叙事四问）

**零第三方 npm 依赖**，只需 **Node.js ≥ 20** 与本机 **`ffmpeg` / `ffprobe`**（支持 `VIDEO_QA_FFMPEG` / `VIDEO_QA_FFPROBE` 环境变量覆盖）。子进程默认超时为 10 分钟（可通过 `VIDEO_QA_TIMEOUT_MS` 覆盖）。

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
npx @suan-11/video-qa-mcp beats bgm.wav -o src/beats.json --fps 60
npx @suan-11/video-qa-mcp hook --strict out.mp4 --max-payoff 1.0
npx @suan-11/video-qa-mcp attention --strict out.mp4
npx @suan-11/video-qa-mcp cover cover.png --video out.mp4 --title "你的视频标题" --strict
npx @suan-11/video-qa-mcp reframe out.mp4 --strict
npx @suan-11/video-qa-mcp compare v1.mp4 v2.mp4 --platform bilibili --rhythm
npx @suan-11/video-qa-mcp calibrate out.mp4 retention.csv -o .video-qa/calibration.json
npx @suan-11/video-qa-mcp gate out.mp4 --release --platform bilibili --beats src/beats.json --cover cover.png --captions captions.json --facts FACTS.md --external-report check.json
npx @suan-11/video-qa-mcp check --strict out.mp4 --expect-size 1920x1080 --expect-fps 60 --expect-audio required --platform bilibili
npx @suan-11/video-qa-mcp rhythm --strict out.mp4 --beats src/beats.json --events both
npx @suan-11/video-qa-mcp captions --strict out.mp4 captions.json --fps 30
npx @suan-11/video-qa-mcp facts FACTS.md captions.json src/Video.tsx render.json index.html scene.py --waivers .video-qa/waivers.json --strict
npx @suan-11/video-qa-mcp blind prepare out.mp4
npx @suan-11/video-qa-mcp blind verify <requestId> --blind-report @blind.json --feed-verdict @feed.json --checks @checks.json --strict
npx @suan-11/video-qa-mcp waivers .video-qa/waivers.json --add --judge external.error --rule text.contrast --guard "neon pill verified" --reason "Neon glow contrast verified manually on frame 12."
```

手机信息流评审只看 `feed_0_3s.jpg` 和各帧时间，将决定和理由写入 `feed.json`。选择停留时将 `swipe_at_sec` 设为 `null`。选择划走时填入 0 到 3 秒内的数字，即使音频更长，也不能超过视频轨时长。划走会使结果变为 `revise`。如果盲审报告也包含 `feed_verdict`，两处判定须一致。使用 `blind verify --strict`（或 MCP `review_blind` 传 `strict: true`）且存在 `feed_0_3s.jpg` 时，必须提供 `feed_verdict`；单视频与 A/B 盲审封印均为一次性写入，不可用同一 `requestId` 覆写。调用 `include_images: true` 时可通过 `artifacts`（如 `["feed_0_3s"]`）筛选返回图片，并同时支持 A/B `compare_prepare` 与比对 `status`。

`gate --release` 会开启严格检查并执行节奏分析；对于纯口播/无周期性节拍的内嵌音频（且未显式传入 `--beats`/`--music`/`--bpm`），`qa_rhythm` 返回不阻断发布的 `NO_RHYTHM`。核验事实时，可用 `--facts FACTS.md --targets captions.json,src/Video.tsx` 指定核验对象。省略 `--targets` 时，默认核验 `--captions` 指定的字幕。传入当前命令不支持的选项、空白参数值或多余的位置参数时，CLI 返回退出码 2。

探针返回 `INSUFFICIENT_DATA` 时，可在门禁结果的 `incompleteProbes` 中查看哪些检查缺少数据。预览模式允许跳过这些检查并降低就绪分，严格模式和发布模式都会判定失败。

节奏检查优先使用 `--beats`，其次才是 `--music` 和 `--bpm`。手填的 `--cuts` 优先于 `--timeline`。`--events accents` 只检查视觉重音，跳过这两种切点来源。命令行会列出忽略的选项，节奏报告的 `ignoredInputs` 字段会列出对应的 MCP 参数名。只检查切点时，至少需要两个不同且早于片尾的时间点。纯音频输入以音频结束时间为准。

对比两个版本时，如果一侧缺少对应的检测结果，就不能据此判定问题已修复或新增。两版缺测项目不同且 `floor` 数量相同时，结论为 `MIXED`。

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

对现有注意力报告评分时，省略 `--events` 会使用报告内置的节奏表。显式指定的事件文件会覆盖内置表。空数组表示节奏未评，JSON `null` 会报错。

采样中的 `concentration`、`focusShare` 和 `hotspot` 的两个坐标都应为 0 到 1 之间的数值。`focus` 框的坐标必须是有限数值，宽高必须为正数。缺少测量数据时可省略相应字段或填 `null`。

## 12 个 MCP 工具

| 工具 | 核心功能 | 主要输出 |
|---|---|---|
| `beat_map` | 渲染前从 BGM 导出 `beats.json`（`video-qa.beats/1`）：BPM、每小节第 1 拍强拍、8 小节乐句、音乐高潮 drop 与精确帧号 | `{ ok, bpm, period, phase, beats, bars, phrases, drop, warnings }` |
| `qa_hook` | 开头 0–3 秒钩子专项检查：高光延迟、暗底居中文字/标题卡、手机端小字与文字过载（`hook.small_text`/`hook.text_overload`）、开场黑闪/静帧/静音、首秒亮度饱和度与 0–100 `hookScore`（自动读取 `.video-qa/calibration.json`） | `{ ok, metrics: { firstPayoffSec, textCardTotalSec, legibility, hookScore, ... }, tiers, findings }` |
| `qa_attention` | 逐秒注意力/留存曲线预测、Top 3 划走高风险时刻、>2s 无刺激低谷、>1.5s 静态尾板、音频动态/SFX 覆盖率与全片 RGB 亮度色彩 | `{ ok, attentionScore, deadTailSec, valleys, dropOffRisks, audioDynamics, sfxCoverage, color, curve, findings }` |
| `qa_cover` | 240px 信息流封面可读性检查：对比度、主体占比、16:9→4:3 裁切安全、标题长度与前 3 秒画面兑现度 | `{ ok, metrics: { coverScore, contrastP90, subjectFillRatio, crop4x3LossRatio, hookMatch }, findings }` |
| `qa_compare` | 两版成片确定性对比（`v1` vs `v2`）：可发布度/钩子/注意力分差值、已修与新增问题、逐秒注意力差值 | `{ verdict, v1, v2, deltas, fixedFindings, newFindings, perSecondAttentionDelta }` |
| `qa_calibrate` | 导入 B站 / YouTube 真实留存曲线 CSV/JSON，与逐秒信号做相关性分析并写入 `.video-qa/calibration.json` 校准阈值 | `{ ok, opening3sDropPct, dropCorrelations, topRealDrops, accountThresholds, calibrationPath }` |
| `qa_score` | 对视频或注意力采样 JSON 运行独立评分 | `{ ok, rhythmScore, focus, complexity, repetition }` |
| `qa_video` | 单次 `ffmpeg` 解码、黑场/静帧、事件密度、1/3 面积并发、匀速漂移、平台响度门禁、文字聚类安全区（支持 `bilibili`/`douyin`/`xiaohongshu`/`channels` 等）、手机字号核查（`render_json_path`）与 9:16 竖屏裁切检查（`check_reframe`） | `{ ok, tiers, specs, motion, safeZone, reframe, textLegibility, findings }` |
| `qa_rhythm` | 多频带起音自相关节拍网格（支持 `beats_path` / `music_path`）+ 硬切与视觉重音对拍 + 音乐 drop 命中与小节强拍比例 | `{ ok, status, bpm, medianOffsetMs, onBeatRatio, worstCuts, accents, dropHit, downbeat }` |
| `qa_captions` | 字幕时间轴合法性、重叠、越界、加权 CPS 语速与 300–3400Hz 语音频带对齐（检出有字无声 / 有声无字） | `{ ok, cue_count, max_weighted_cps, silent_cues, unsubtitled_spans, findings }` |
| `qa_facts` | 剥离 SRT/VTT 序号与时间轴、提取 `.tsx`/`.jsx`/`.ts`/`.js` 可见文案与文案字段（自动忽略布局/CSS 数值）对比 `FACTS.md` | `{ ok, verified_count, unverified_count, unverified, scanned_code_files, unchecked_files }` |
| `review_blind` | 单片或 A/B 两两隔离盲审（`compare_prepare`/`compare_verify`）：含首 3 秒条、360px 手机信息流图 `feed_0_3s.jpg`（`feed_verdict` 留/划二选一门禁）、12 宫格、音频波形图 `audio_profile.jpg`、可选低清代理视频、爆款打分卡与多人设评审团 | `{ requestId, status, artifacts, scorecard, feed_verdict, panelSummary, winner, blind_instructions }` |

## Agent Skill 与 MCP Prompts

- **安装技能包**：`npx skills add suan-11/video-qa-mcp`（或运行 `npx @suan-11/video-qa-mcp skill` 输出内置 `SKILL.md`）。
- **内置 MCP Prompts**（`prompts/list`）：`video-qa-gate`（确定性 QA 与修片门禁）与 `blind-review-sop`（隔离盲审子智能体流程）。
- **插件与 npm 分发包**：仓库与 npm 包均内置 `skills/video-qa/SKILL.md`、`agents/video-blind-reviewer.md` 与 `agents/video-feed-scroller.md`（仓库另含 `plugin.json`、`.claude-plugin/plugin.json`、`mcp_config.json` 与 `server.json`）。

## 三级判定与豁免

- **floor** 一旦触发就会阻止通过，不能豁免。例如指定的外部报告缺失、格式损坏、外部检查明确失败或事实核验对象缺失。
- **reflex** 默认给出警告，严格模式下未豁免的警告会阻止通过。豁免需提供 `judge`、可核验的 `guard` 和至少 12 个字符的 `reason`。豁免 `external.error` 或 `external.warn` 还需写明具体的 `rule`。
- **finish** 记录观察结果，不影响是否通过。

显式传给 `--waivers` 的文件必须存在。豁免项的 `target` 按完整路径匹配。在 `.video-qa/waivers.json` 中，相对路径从项目根目录解析。在其他目录中，从豁免文件所在目录解析。豁免 `subs/cut.srt` 不会影响 `archive/subs/cut.srt`。

## 运行测试、类型检查与 Before/After 演示

```sh
npm run check
npm run test:pack
npm run demo
```

## 开源协议

MIT
