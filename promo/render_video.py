import json
import subprocess
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
TEMPLATE = ROOT / "template.html"
CUES_PATH = ROOT / "cues.json"
AUDIO_PATH = ROOT / "audio_master.wav"
OUT_VIDEO = ROOT / "video-qa-mcp-v0.6.0-promo.mp4"
OUT_COVER = ROOT / "cover.png"

FPS = 30
DURATION = 40.0
TOTAL_FRAMES = int(FPS * DURATION)


def main():
    cues = json.loads(CUES_PATH.read_text(encoding="utf-8"))
    url = TEMPLATE.as_uri()
    t0 = time.time()

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
        page.goto(url, wait_until="networkidle")
        page.evaluate("cues => window.setCues(cues)", cues)

        # Render cover first in a separate page so stage state stays clean
        cover_page = browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
        cover_page.goto(url, wait_until="networkidle")
        cover_page.evaluate("window.showCover()")
        cover_page.screenshot(path=str(OUT_COVER), type="png")
        cover_page.close()
        print(f"Saved cover: {OUT_COVER}")

        # Start FFmpeg pipe for crisp 1080p30 H.264 + AAC 192k
        ffmpeg_cmd = [
            "ffmpeg", "-y", "-v", "error",
            "-f", "image2pipe", "-vcodec", "png", "-framerate", str(FPS), "-i", "-",
            "-i", str(AUDIO_PATH),
            "-map", "0:v:0", "-map", "1:a:0",
            "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p",
            "-r", str(FPS),
            "-c:a", "aac", "-b:a", "192k", "-ar", "44100",
            "-movflags", "+faststart",
            "-shortest",
            str(OUT_VIDEO),
        ]
        proc = subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE)
        assert proc.stdin is not None

        try:
            for f in range(TOTAL_FRAMES):
                page.evaluate("([idx, fps]) => window.renderFrame(idx, fps)", [f, FPS])
                frame_bytes = page.screenshot(type="png")
                proc.stdin.write(frame_bytes)
                if (f + 1) % 150 == 0 or f == TOTAL_FRAMES - 1:
                    elapsed = time.time() - t0
                    print(f"  Rendered {f + 1}/{TOTAL_FRAMES} frames ({elapsed:.1f}s)")
        finally:
            proc.stdin.close()
            rc = proc.wait()
            browser.close()
            if rc != 0:
                raise RuntimeError(f"FFmpeg exited with code {rc}")

    print(f"Done! Master video: {OUT_VIDEO} ({time.time() - t0:.1f}s)")


if __name__ == "__main__":
    main()
