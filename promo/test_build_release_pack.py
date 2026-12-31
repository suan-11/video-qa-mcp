"""Offline tests for the release builder. Run with python -I -S promo/test_build_release_pack.py."""
import hashlib
import io
import json
import runpy
import shutil
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import MagicMock, patch


class ReleasePackTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="promo test ")
        self.addCleanup(tmp.cleanup)
        # Match the builder's resolved __file__ when the temp directory has an alias.
        self.root = Path(tmp.name).resolve()
        # Only run a private copy.
        self.script = self.root / "build_release_pack.py"
        shutil.copyfile(Path(__file__).with_name(self.script.name), self.script)
        (self.root / "video-qa-mcp-v0.6.0-promo.mp4").write_bytes(b"new video")
        (self.root / "captions.srt").write_bytes(b"new captions")
        self.release = self.root / "release"
        self.release.mkdir()
        self.video = "video-qa-mcp-promo.mp4"
        self.covers = ("cover-16x9.png", "cover-4x3.png", "cover-3x4.png")
        for name in (self.video, "captions.srt", *self.covers, "copy.md"):
            (self.release / name).write_bytes(b"old " + name.encode())

        self.report = dict(ok=True, strict=True, profile="release", incompleteProbes=[], readinessScore=83)
        self.exit_code = 0
        self.playwright = MagicMock()
        browser = self.playwright.sync_playwright.return_value.__enter__.return_value.chromium.launch.return_value
        self.page = browser.new_page.return_value
        self.page.screenshot.side_effect = lambda path, **kw: Path(path).write_bytes(b"new cover")
        self.output = io.StringIO()

    def gate(self, args, **kwargs):
        self.assertIn("--release", args)
        self.assertIn("--json", args)
        video = args[args.index("gate") + 1]
        captions = args[args.index("--captions") + 1]
        cover = args[args.index("--cover") + 1]
        self.assertEqual(video.parent.parent, self.root)
        self.assertNotEqual(video.parent, self.release)
        self.assertEqual((captions, cover), (video.parent / "captions.srt", video.parent / self.covers[0]))
        self.assertEqual([p.read_bytes() for p in (video, captions, cover)],
                         [b"new video", b"new captions", b"new cover"])
        return CompletedProcess(args, self.exit_code, json.dumps(self.report))

    def build(self):
        with patch.dict("sys.modules", {"playwright.sync_api": self.playwright}), \
                patch("subprocess.run", side_effect=self.gate) as gate, redirect_stdout(self.output):
            runpy.run_path(str(self.script), run_name="__main__")
            gate.assert_called_once()

    def contents(self):
        return {p.name: p.read_bytes() for p in self.release.iterdir()}

    def assert_preserved(self, error):
        before = self.contents()
        with self.assertRaises(error):
            self.build()
        self.assertEqual(self.contents(), before)
        self.assertFalse(list(self.root.glob(".release-*")))
        self.assertNotIn("Automatic gate passed", self.output.getvalue())

    def test_gate_failure_preserves_pack(self):
        self.exit_code = 1
        self.assert_preserved(RuntimeError)

    def test_incomplete_or_invalid_gate_preserves_pack(self):
        for change in (dict(ok=False), dict(strict=False), dict(incompleteProbes=["audio"]),
                       dict(profile="default"), dict(ok="false"), dict(incompleteProbes=None),
                       dict(readinessScore=True), dict(readinessScore=101), dict(readinessScore=-1),
                       dict(readinessScore="83"), dict(readinessScore=None)):
            with self.subTest(change=change), patch.dict(self.report, change):
                self.assert_preserved(RuntimeError)

    def test_late_render_failure_preserves_pack(self):
        self.page.set_content.side_effect = [None, RuntimeError("vertical cover failed")]
        self.assert_preserved(RuntimeError)

    def test_missing_cover_preserves_pack(self):
        def skip_last(path, **kwargs):
            if Path(path).name != self.covers[-1]:
                Path(path).write_bytes(b"new cover")

        self.page.screenshot.side_effect = skip_last
        self.assert_preserved(RuntimeError)

    def test_failed_replace_restores_old_files_and_removes_new_ones(self):
        (self.release / "captions.srt").unlink()
        replace = Path.replace

        def fail_once(path, target):
            if target == self.release / self.covers[0] and path.read_bytes() == b"new cover":
                raise PermissionError("cover locked")
            return replace(path, target)

        with patch.object(Path, "replace", fail_once):
            self.assert_preserved(PermissionError)

    def test_failed_rollback_keeps_backup(self):
        replace = Path.replace

        def fail_twice(path, target):
            if target == self.release / "captions.srt":
                raise PermissionError("cannot install or restore captions")
            return replace(path, target)

        with patch.object(Path, "replace", fail_twice), self.assertRaisesRegex(RuntimeError, "rollback") as caught:
            self.build()
        self.assertEqual((self.release / self.video).read_bytes(), b"old " + self.video.encode())
        backup, = self.root.glob(".release-backup-*")
        self.assertIn(str(backup), str(caught.exception))
        self.assertEqual((backup / "captions.srt").read_bytes(), b"old captions.srt")

    def test_first_build(self):
        self.release.rename(self.root / "unrelated")
        self.report["readinessScore"] = 100
        self.build()
        self.assertEqual(set(self.contents()), {self.video, "captions.srt", *self.covers})
        self.assertIn("READINESS 100/100 PASS", self.page.set_content.call_args.args[0])
        self.assertIn("100/100", self.output.getvalue())

    def test_success_uses_gate_score_and_keeps_copy(self):
        self.build()
        self.assertEqual(self.contents(), {
            self.video: b"new video", "captions.srt": b"new captions", "copy.md": b"old copy.md",
            **{name: b"new cover" for name in self.covers},
        })
        html = self.page.set_content.call_args.args[0]
        self.assertIn("READINESS 83/100 PASS", html)
        self.assertNotIn("{{SCORE}}", html)
        self.assertIn("83/100", self.output.getvalue())
        self.assertIn(hashlib.sha256(b"new video").hexdigest(), self.output.getvalue())
        self.assertFalse(list(self.root.glob(".release-*")))


if __name__ == "__main__":
    unittest.main()
