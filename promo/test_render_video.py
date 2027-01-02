"""Chromium integration checks. Restore the JPEGs as described in promo/README.md."""
import hashlib
import json
import unittest
from pathlib import Path

from playwright.sync_api import sync_playwright

from render_video import launch_browser

ROOT = Path(__file__).resolve().parent


class FrameTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        browser = launch_browser(playwright)
        cls.addClassCleanup(browser.close)
        cls.page = browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
        cls.page.goto((ROOT / "template.html").as_uri(), wait_until="networkidle")
        cls.page.evaluate("cues => window.setCues(cues)", json.loads((ROOT / "cues.json").read_text("utf-8")))

    def test_background_frame_sequence(self):
        # Play one four-second loop, restart at the phone insert, then hold frame 61.
        expected = [*range(1, 121), *range(1, 61), 61, 61, 61]
        for frame, source in enumerate(expected):
            name = self.page.evaluate("""async frame => {
                await window.renderFrame(frame, 30);
                const image = document.querySelector('.scene.active img');
                return image.complete && image.naturalWidth > 0 && image.currentSrc.split('/').pop();
            }""", frame)
            self.assertEqual(name, f"f_{source:03}.jpg", f"output frame {frame}")

    def test_repeatable_frames(self):
        # Cross both JPEG sequences, the scan overlay and the animated crop.
        frames = [0, 20, 119, *range(120, 161), 179, 180, 239, 630, 631, 632, 675, 676]

        def capture():
            self.page.reload(wait_until="networkidle")
            self.page.evaluate("cues => window.setCues(cues)", json.loads((ROOT / "cues.json").read_text("utf-8")))
            hashes = {}
            for frame in frames:
                self.page.evaluate("frame => window.renderFrame(frame, 30)", frame)
                hashes[frame] = hashlib.sha256(self.page.screenshot(type="png")).digest()
            return hashes

        first, second = capture(), capture()
        self.assertEqual([f for f in frames if first[f] != second[f]], [])


if __name__ == "__main__":
    unittest.main()
