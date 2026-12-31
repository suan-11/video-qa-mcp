# `video-qa-mcp` 宣传片发布文案包（标题 · 简介 · 标签 · 置顶评论）

> 对应成片：`promo/release/video-qa-mcp-promo.mp4`（40s · 1920×1080 · 30fps · `-14.14 LUFS` · v0.6.0 开头重制版）
> 对应封面：`cover-16x9.png`（1920×1080 横版）、`cover-4x3.png`（1440×1080 B站推荐流）、`cover-3x4.png`（1080×1440 竖版封面）
> 发布前核对成片 SHA-256 `4fabf31cd53326ffd953af76972ea02845c85cbbc4d486d238f1ef89b15453b8`。下方实测数据仅适用于这一版。盲审结果需单独查询。

---

## 一、标题备选（已按信息流截断长度与点击率优化）

### 主推标题（B站 / YouTube 通用）
1. **【开源】工具打了满分，观众却说开头想划走？我给 AI 视频质检 MCP 补上了手机可读性门禁！**
2. **上一版宣传片工具打 100 分，结果真人说想划走——我把它写进了开源质检 MCP 的回归测试**
3. **让 AI 不只出片，更能出好片！零依赖开源视频质检 MCP：开头可读性、踩拍、留存、盲审全打通**

### 短标题（抖音 / 小红书 / 视频号）
- **工具打 100 分，观众却想划走？我给 AI 视频质检 MCP 补上了 360px 手机开头门禁！**
- **不靠玄学剪视频！我给 AI Agent 做了套开源“出好片”自动门禁**

---

## 二、视频简介

### B站 / YouTube 完整简介（可直接复制）

```text
AI 已经能用 Remotion、HyperFrames、raea、Manim 批量写代码出视频了，但「能出片 ≠ 出好片」——没黑屏没报错，照样可能封面没人点、前 3 秒被划走、中段无聊、结尾拖沓，甚至字幕胡编数据。

所以我开源了 video-qa-mcp：一套零第三方 npm 依赖、跨引擎的 AI 视频全链路「出好片」质检门禁（支持 MCP Server + 独立 CLI），只需 Node.js >= 20 + 本机 FFmpeg，10 秒接入 Claude Code / Codex CLI / Cursor / Antigravity。

✨ 这条宣传片也跑了一遍 video-qa-mcp 的 `gate --release`。7 项自动检查全部通过，Readiness 97/100，0 告警。

🔗 开源仓库（MIT 协议，欢迎 Star）：
GitHub: https://github.com/suan-11/video-qa-mcp
npm: @suan-11/video-qa-mcp

⚡ 10 秒快速接入 Claude Code：
claude mcp add video-qa -- npx -y @suan-11/video-qa-mcp

⏱️ 影片时间轴：
00:00 开场：上一版宣传片工具打了 100 分，观众却说开头想划走？
00:04 360px 手机尺寸开头体检：实测抓出 19 行小字（hook.small_text / hook.text_overload），100→75 直接拦下
00:08 渲染前节拍表 beats.json：硬切、闪白与 Drop 精准踩拍
00:12 开头 0–3 秒钩子扫描：拦截标题卡罚站、静音与高光太晚
00:16 逐秒注意力/留存曲线：消除 >2s 低谷与 >1.5s 静态尾板，拉满音效色彩
00:20 240px 封面点击率 + 4:3/9:16 裁切追踪 + B站/抖音/小红书/视频号安全区
00:24 8 种字幕对齐 300–3400Hz 人声频段 + FACTS.md 事实表杜绝编造数字
00:28 多人设隔离盲审 A/B 对决（新增 360px 信息流刷屏者）+ v1/v2 对比 + 真实留存校准
00:32 一条 gate --release 命令跑完统一门禁（17 套测试全绿，本片亲自验收）
00:36 0 依赖 · 12 个工具 · 5 大视频引擎，10 秒接入你的 AI Agent 工作流！
```

### 抖音 / 小红书 / 视频号精简简介

```text
AI 已经能批量做视频了，但能出片 ≠ 出好片！
开源了一套零依赖的视频质检 MCP 门禁「video-qa-mcp」🎬

✅ 渲染前先导节拍表，硬切/闪白/Drop 自动踩拍
✅ 前 3 秒钩子扫描 + 逐秒留存曲线，稳住完播率
✅ 240px 封面体检 + 4:3/9:16 主体追踪 + 国内四大平台安全区
✅ 8 种字幕对齐人声频段 + 事实表核查，绝不胡编数字
✅ 多人设 A/B 匿名盲审 + 导入 B站/YouTube 真实留存自动校准阈值

0 第三方 npm 依赖，只需 Node.js >= 20 + FFmpeg，10 秒接入 Claude Code / Cursor / Codex / Antigravity。
本片通过了 gate --release 的 7 项自动检查，得分 97/100。

GitHub 搜：suan-11/video-qa-mcp（MIT 开源）
```

---

## 三、推荐标签（Tags）

- **B站（最多 10 个）**：`开源项目` `AI视频` `MCP` `ClaudeCode` `Remotion` `FFmpeg` `Agent工作流` `程序员` `自动化剪辑` `开发工具`
- **小红书 / 抖音**：`#开源项目` `#AI视频` `#MCP` `#ClaudeCode` `#AI工作流` `#程序员日常` `#视频剪辑` `#效率工具`

---

## 四、置顶评论（高互动话术）

```text
开源地址放这里啦（MIT 协议，完全免费）👇
GitHub：suan-11/video-qa-mcp
Claude Code 一行接入：claude mcp add video-qa -- npx -y @suan-11/video-qa-mcp

彩蛋：这条 40 秒宣传片本身就是用 video-qa-mcp 自己的 `gate --release` 跑完的——
✅ Readiness 97/100（Floor / Reflex / Finish 全 0 告警）
✅ 0–3s Hook 100 分（0 行手机小字），Cover 100 分（4:3 裁切 0 损失）
✅ 全片切点 & 16s 高潮 Drop 100% 踩拍
✅ 12/12 字幕数字全部对照 FACTS.md 核实，17/17 测试全绿

大家平时用 AI 做视频最头疼哪一关？（前 3 秒没人看 / 节奏脱拍 / 封面裁切 / 字幕瞎编数字）评论区聊聊，下个版本继续加进门禁！
```
