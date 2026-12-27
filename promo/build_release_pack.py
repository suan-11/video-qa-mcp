import hashlib
import json
import shutil
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
RELEASE = ROOT / "release"

MASTER_SRC = ROOT / "video-qa-mcp-v0.5.0-promo.mp4"
MASTER_DST = RELEASE / "video-qa-mcp-promo.mp4"
CAPTIONS_SRC = ROOT / "captions.srt"
CAPTIONS_DST = RELEASE / "captions.srt"
TEMPLATE = ROOT / "template.html"

COVER_4X3_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --paper: #F4F1EA;
    --ink: #111318;
    --scope: #141821;
    --red: #E8351E;
    --green: #009E60;
    --blue: #1856F5;
    --font-sans: 'Noto Sans SC', 'Microsoft YaHei', sans-serif;
    --font-mono: 'Cascadia Code', 'Consolas', monospace;
    --font-num: 'Bahnschrift', 'Arial Narrow', 'Noto Sans SC', sans-serif;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1440px; height: 1080px; overflow: hidden;
    background: var(--paper);
    background-image:
      linear-gradient(to right, rgba(17,19,24,0.05) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(17,19,24,0.05) 1px, transparent 1px);
    background-size: 48px 48px;
    font-family: var(--font-sans); color: var(--ink);
  }
  .wrap {
    width: 1440px; height: 1080px; padding: 68px 72px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .num-big { font-family: var(--font-num); font-weight: 800; line-height: 1; }
</style>
</head>
<body>
<div class="wrap">
  <div style="display:flex; justify-content:space-between; align-items:center;">
    <div style="background:var(--ink); color:#FFF; font-family:var(--font-mono); font-size:36px; font-weight:800; padding:14px 30px; border-radius:12px; display:inline-flex; align-items:center; gap:16px;">
      <span style="width:22px; height:22px; border-radius:50%; background:#35D492; display:inline-block;"></span>
      video-qa-mcp
    </div>
    <div style="background:var(--red); color:#FFF; font-size:36px; font-weight:900; padding:14px 30px; border-radius:12px; border:4px solid var(--ink);">
      开源 · 0 依赖 · 12 工具
    </div>
  </div>

  <div style="display:grid; grid-template-columns:1.06fr 0.94fr; gap:34px; align-items:center;">
    <div style="display:flex; flex-direction:column; gap:20px;">
      <div style="font-size:126px; font-weight:900; line-height:1.02; letter-spacing:-0.03em;">
        让AI<span style="color:var(--red);">出好片</span>
      </div>
      <div style="font-size:54px; font-weight:900; color:var(--blue); line-height:1.15;">
        开源视频质检 MCP 门禁
      </div>
      <div style="display:flex; gap:14px; margin-top:8px;">
        <span style="background:#FFF; border:4px solid var(--ink); padding:11px 22px; border-radius:10px; font-size:32px; font-weight:900;">3秒钩子</span>
        <span style="background:#FFF; border:4px solid var(--ink); padding:11px 22px; border-radius:10px; font-size:32px; font-weight:900;">留存曲线</span>
        <span style="background:#FFF; border:4px solid var(--ink); padding:11px 22px; border-radius:10px; font-size:32px; font-weight:900;">A/B盲审</span>
      </div>
    </div>

    <div style="background:var(--scope); border:6px solid var(--ink); border-radius:24px; padding:34px; box-shadow:14px 14px 0px rgba(17,19,24,0.22); display:flex; flex-direction:column; gap:22px;">
      <div style="display:flex; justify-content:space-between; align-items:center; background:rgba(232,53,30,0.22); border:4px solid var(--red); border-radius:14px; padding:16px 22px;">
        <span style="font-family:var(--font-mono); font-size:38px; font-weight:900; color:#FF7866; text-decoration:line-through;">FLAT 38</span>
        <span style="font-size:40px; color:#FFF; font-weight:900;">→</span>
        <span style="font-family:var(--font-mono); font-size:44px; font-weight:900; color:#5CF2B0;">HIT 96</span>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        <div style="background:#009E60; border-radius:14px; padding:22px 16px; text-align:center; color:#FFF;">
          <div style="font-family:var(--font-mono); font-size:25px; font-weight:700;">HOOK 0-3s</div>
          <div class="num-big" style="font-size:78px; margin-top:6px;">92</div>
        </div>
        <div style="background:#1856F5; border-radius:14px; padding:22px 16px; text-align:center; color:#FFF;">
          <div style="font-family:var(--font-mono); font-size:25px; font-weight:700;">ATTENTION</div>
          <div class="num-big" style="font-size:78px; margin-top:6px;">94</div>
        </div>
      </div>
    </div>
  </div>

  <div style="background:var(--green); color:#FFF; border:5px solid var(--ink); border-radius:14px; padding:16px 26px; display:flex; justify-content:space-between; align-items:center; font-size:28px; font-weight:900; white-space:nowrap;">
    <span>✓ Remotion · HyperFrames · raea · Manim · ai-anim</span>
    <span style="font-family:var(--font-mono); background:var(--ink); color:#5CF2B0; padding:4px 16px; border-radius:8px; font-size:25px;">gate --release PASS</span>
  </div>
</div>
</body>
</html>"""

COVER_3X4_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --paper: #F4F1EA;
    --ink: #111318;
    --scope: #141821;
    --red: #E8351E;
    --green: #009E60;
    --blue: #1856F5;
    --font-sans: 'Noto Sans SC', 'Microsoft YaHei', sans-serif;
    --font-mono: 'Cascadia Code', 'Consolas', monospace;
    --font-num: 'Bahnschrift', 'Arial Narrow', 'Noto Sans SC', sans-serif;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 1440px; overflow: hidden;
    background: var(--paper);
    background-image:
      linear-gradient(to right, rgba(17,19,24,0.05) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(17,19,24,0.05) 1px, transparent 1px);
    background-size: 48px 48px;
    font-family: var(--font-sans); color: var(--ink);
  }
  .wrap {
    width: 1080px; height: 1440px; padding: 72px 68px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .num-big { font-family: var(--font-num); font-weight: 800; line-height: 1; }
</style>
</head>
<body>
<div class="wrap">
  <div style="display:flex; justify-content:space-between; align-items:center;">
    <div style="background:var(--ink); color:#FFF; font-family:var(--font-mono); font-size:34px; font-weight:800; padding:14px 28px; border-radius:12px; display:inline-flex; align-items:center; gap:14px;">
      <span style="width:20px; height:20px; border-radius:50%; background:#35D492; display:inline-block;"></span>
      video-qa-mcp
    </div>
    <div style="background:var(--red); color:#FFF; font-size:32px; font-weight:900; padding:14px 26px; border-radius:12px; border:4px solid var(--ink);">
      0 依赖 · 12 工具
    </div>
  </div>

  <div style="display:flex; flex-direction:column; gap:24px; text-align:center; align-items:center;">
    <div style="font-size:154px; font-weight:900; line-height:1.0; letter-spacing:-0.03em;">
      让AI<span style="color:var(--red);">出好片</span>
    </div>
    <div style="font-size:62px; font-weight:900; color:var(--blue); line-height:1.15;">
      开源视频质检 MCP 门禁
    </div>
    <div style="display:flex; gap:18px; margin-top:6px;">
      <span style="background:#FFF; border:4px solid var(--ink); padding:14px 28px; border-radius:12px; font-size:36px; font-weight:900;">3秒钩子</span>
      <span style="background:#FFF; border:4px solid var(--ink); padding:14px 28px; border-radius:12px; font-size:36px; font-weight:900;">留存曲线</span>
      <span style="background:#FFF; border:4px solid var(--ink); padding:14px 28px; border-radius:12px; font-size:36px; font-weight:900;">A/B盲审</span>
    </div>
  </div>

  <div style="background:var(--scope); border:6px solid var(--ink); border-radius:26px; padding:42px; box-shadow:16px 16px 0px rgba(17,19,24,0.22); display:flex; flex-direction:column; gap:28px;">
    <div style="display:flex; justify-content:space-between; align-items:center; background:rgba(232,53,30,0.22); border:4px solid var(--red); border-radius:16px; padding:22px 32px;">
      <span style="font-family:var(--font-mono); font-size:50px; font-weight:900; color:#FF7866; text-decoration:line-through;">FLAT 38</span>
      <span style="font-size:54px; color:#FFF; font-weight:900;">→</span>
      <span style="font-family:var(--font-mono); font-size:58px; font-weight:900; color:#5CF2B0;">HIT 96</span>
    </div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:22px;">
      <div style="background:#009E60; border-radius:16px; padding:28px; text-align:center; color:#FFF;">
        <div style="font-family:var(--font-mono); font-size:30px; font-weight:700;">HOOK 0-3s</div>
        <div class="num-big" style="font-size:96px; margin-top:8px;">92</div>
      </div>
      <div style="background:#1856F5; border-radius:16px; padding:28px; text-align:center; color:#FFF;">
        <div style="font-family:var(--font-mono); font-size:30px; font-weight:700;">ATTENTION</div>
        <div class="num-big" style="font-size:96px; margin-top:8px;">94</div>
      </div>
    </div>
  </div>

  <div style="background:var(--green); color:#FFF; border:5px solid var(--ink); border-radius:16px; padding:20px 28px; display:flex; flex-direction:column; gap:10px; align-items:center; text-align:center;">
    <div style="font-size:30px; font-weight:900;">✓ Remotion · HyperFrames · raea · Manim · ai-anim</div>
    <div style="font-family:var(--font-mono); background:var(--ink); color:#5CF2B0; padding:6px 22px; border-radius:8px; font-size:28px; font-weight:800;">gate --release · READINESS {{SCORE}}/100 PASS</div>
  </div>
</div>
</body>
</html>"""


def check_release(video, captions, cover):
    """Run the automatic gate on the exact files destined for the release."""
    result = subprocess.run([
        "node", ROOT.parent / "bin" / "video-qa-mcp.mjs", "gate", video,
        "--release", "--json", "--expect-size", "1920x1080", "--expect-fps", "30",
        "--expect-duration", "40", "--expect-audio", "required", "--cover", cover,
        "--events", "both", "--beats", ROOT / "beats.json",
        "--captions", captions, "--facts", ROOT / "FACTS.md",
    ], cwd=ROOT, stdout=subprocess.PIPE, encoding="utf-8")
    if result.returncode:
        if result.stdout:
            print(result.stdout)
        raise RuntimeError(f"Release gate failed (exit {result.returncode})")
    report = json.loads(result.stdout)
    if (not isinstance(report, dict) or report.get("profile") != "release"
            or report.get("ok") is not True or report.get("strict") is not True
            or report.get("incompleteProbes") != []):
        raise RuntimeError("Incomplete release gate")
    score = report.get("readinessScore")
    if type(score) is not int or not 0 <= score <= 100:
        raise RuntimeError("Invalid release readiness score")
    return score


def build_pack(stage):
    video = stage / MASTER_DST.name
    captions = stage / CAPTIONS_DST.name
    shutil.copy2(MASTER_SRC, video)
    shutil.copy2(CAPTIONS_SRC, captions)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)

        # 1. 16:9 Cover (1920x1080)
        p169 = browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
        p169.goto(TEMPLATE.as_uri(), wait_until="networkidle")
        p169.evaluate("window.showCover()")
        out169 = stage / "cover-16x9.png"
        p169.screenshot(path=str(out169), type="png")
        p169.close()
        score = check_release(video, captions, out169)

        # 2. 4:3 Cover (1440x1080)
        p43 = browser.new_page(viewport={"width": 1440, "height": 1080}, device_scale_factor=1)
        p43.set_content(COVER_4X3_HTML, wait_until="networkidle")
        out43 = stage / "cover-4x3.png"
        p43.screenshot(path=str(out43), type="png")
        p43.close()

        # 3. 3:4 Vertical Cover (1080x1440)
        p34 = browser.new_page(viewport={"width": 1080, "height": 1440}, device_scale_factor=1)
        p34.set_content(COVER_3X4_HTML.replace("{{SCORE}}", str(score)), wait_until="networkidle")
        out34 = stage / "cover-3x4.png"
        p34.screenshot(path=str(out34), type="png")
        p34.close()

        browser.close()
    return score


def install_pack(stage):
    names = (MASTER_DST.name, CAPTIONS_DST.name, "cover-16x9.png", "cover-4x3.png", "cover-3x4.png")
    for name in names:
        if not (stage / name).is_file() or not (stage / name).stat().st_size:
            raise RuntimeError(f"Missing or empty release file: {name}")

    # Keep backups outside the disposable stage in case rollback itself fails.
    backup = Path(tempfile.mkdtemp(dir=ROOT, prefix=".release-backup-"))
    try:
        with ExitStack() as rollback:
            if not RELEASE.exists():
                RELEASE.mkdir()
                rollback.callback(RELEASE.rmdir)
            for name in names:
                target = RELEASE / name
                had_original = target.is_file() or target.is_symlink()
                if had_original:
                    original = target.replace(backup / name)
                    rollback.callback(original.replace, target)
                (stage / name).replace(target)
                if not had_original:
                    rollback.callback(target.unlink, missing_ok=True)
            rollback.pop_all()
    except BaseException as error:
        if any(backup.iterdir()):
            raise RuntimeError(f"Release rollback incomplete. Recover original files from {backup}") from error
        backup.rmdir()
        raise
    shutil.rmtree(backup)


def main():
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".release-") as tmp:
        stage = Path(tmp)
        score = build_pack(stage)
        with (stage / MASTER_DST.name).open("rb") as video:
            digest = hashlib.sha256()
            for block in iter(lambda: video.read(1024 * 1024), b""):
                digest.update(block)
        install_pack(stage)
    print(f"Automatic gate passed ({score}/100). Video SHA-256 {digest.hexdigest()}")
    print("Check the copy against this build. Blind review is separate.")


if __name__ == "__main__":
    main()
