import json
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

from install_outputs import install_outputs

ROOT = Path(__file__).resolve().parent
TEMPLATE = ROOT / "template.html"
CUES_PATH = ROOT / "cues.json"
AUDIO_PATH = ROOT / "audio_master.wav"
OUT_VIDEO = ROOT / "video-qa-mcp-v0.6.0-promo.mp4"
OUT_COVER = ROOT / "cover.png"

FPS = 30
DURATION = 40.0
TOTAL_FRAMES = int(FPS * DURATION)


def launch_browser(playwright):
    # Partial repainting can change a few antialiased pixels on the phone
    # insert's clipped corners, even after the current JPEG has decoded.
    return playwright.chromium.launch(headless=True, args=["--disable-partial-raster"])


def check_master(video):
    # FFmpeg's -shortest can finish successfully with a truncated soundtrack.
    metadata = subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,nb_frames,duration",
        "-of", "json", str(video),
    ])
    streams = {s["codec_type"]: s for s in json.loads(metadata)["streams"]}
    frames = streams.get("video", {}).get("nb_frames")
    audio = float(streams.get("audio", {}).get("duration", 0))
    if frames != str(TOTAL_FRAMES) or not abs(audio - DURATION) <= 1 / FPS:
        raise RuntimeError(f"Incomplete promo. Expected {TOTAL_FRAMES} frames and {DURATION}s audio, got {frames} and {audio}s")


def main():
    # Chromium can render a broken <img> without raising an error. Check the
    # entire four-second background sequence before writing the cover or MP4.
    opening = ROOT / "assets" / "prev_open"
    frames = [opening / f"f_{index:03}.jpg" for index in range(1, 121)]
    for source in (TEMPLATE, CUES_PATH, AUDIO_PATH, *frames):
        if not source.is_file() or not source.stat().st_size:
            raise FileNotFoundError(f"Missing or empty promo input {source}. See promo/README.md")
    cues = json.loads(CUES_PATH.read_text(encoding="utf-8"))
    t0 = time.time()
    # A non-empty JPEG can still fail to decode halfway through rendering.
    # Keep existing outputs intact until both new files have been produced.
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".render-") as tmp:
        video = Path(tmp) / OUT_VIDEO.name
        cover = Path(tmp) / OUT_COVER.name
        render(cues, video, cover, t0)
        check_master(video)
        install_outputs(Path(tmp), ROOT, (OUT_VIDEO.name, OUT_COVER.name), "render")
    print(f"Saved cover: {OUT_COVER}")
    print(f"Done! Master video: {OUT_VIDEO} ({time.time() - t0:.1f}s)")


def render(cues, video, cover, t0):
    url = TEMPLATE.as_uri()
    with sync_playwright() as p:
        browser = launch_browser(p)
        page = browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
        page.goto(url, wait_until="networkidle")
        page.evaluate("cues => window.setCues(cues)", cues)

        # Render cover first in a separate page so stage state stays clean
        cover_page = browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
        cover_page.goto(url, wait_until="networkidle")
        cover_page.evaluate("window.showCover()")
        cover_page.screenshot(path=str(cover), type="png")
        cover_page.close()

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
            str(video),
        ]
        with subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE) as proc:
            assert proc.stdin is not None
            for f in range(TOTAL_FRAMES):
                page.evaluate("([idx, fps]) => window.renderFrame(idx, fps)", [f, FPS])
                frame_bytes = page.screenshot(type="png")
                proc.stdin.write(frame_bytes)
                if (f + 1) % 150 == 0 or f == TOTAL_FRAMES - 1:
                    elapsed = time.time() - t0
                    print(f"  Rendered {f + 1}/{TOTAL_FRAMES} frames ({elapsed:.1f}s)")
        browser.close()
        if proc.returncode != 0:
            raise RuntimeError(f"FFmpeg exited with code {proc.returncode}")


if __name__ == "__main__":
    main()
