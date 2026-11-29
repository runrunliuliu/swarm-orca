"""Offline tests for e2e_recording: the discovery order, the concat shape, the drift verdict.

The encoder is faked unless the third discovery level works on this machine, and the fake is
written to *behave* like the failure it stands in for: it refuses a filter chain without `pad=`
with libx264's own message, and it reports `out_time_us` derived from the durations it was given.
That way the odd-width and short-clip tests exercise a mechanism rather than asserting on a string
the tool could drift from.
"""

import hashlib
import io
import json
import os
import stat
import struct
import sys
import tempfile
import unittest
import zlib
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import e2e_recording

PAD = "pad=ceil(iw/2)*2:ceil(ih/2)*2"

FAKE_ENCODER = r'''#!{python}
"""Stands in for ffmpeg: rejects an unpadded filter chain, honours the concat durations."""
import json, sys

argv = sys.argv[1:]
if "-f" in argv and argv[argv.index("-f") + 1] == "null":
    video = argv[argv.index("-i") + 1]
    sidecar = json.loads(open(video + ".fake.json").read())
    total = sidecar["durationSec"]
    for index in range(sidecar["frameCount"]):
        print("frame=%d" % (index + 1))
        print("out_time_us=%d" % (int(total * 1_000_000 / sidecar["frameCount"] * (index + 1))))
    sys.stderr.write("[showinfo @ 0x1] n:0 pts:0 pts_time:0 fmt:yuv420p s:{width}x{height}\n"
                     .format(**sidecar))
    sys.exit({probe_exit})

chain = argv[argv.index("-vf") + 1] if "-vf" in argv else ""
manifest = argv[argv.index("-i") + 1]
output = argv[-1]
text = open(manifest).read()
durations = [float(line.split()[1]) for line in text.splitlines() if line.startswith("duration")]
if "{pad}" not in chain:
    sys.stderr.write("[libx264 @ 0x1] width not divisible by 2 (1111x696)\n")
    sys.exit(1)
fps = 15
for part in chain.split(","):
    if part.startswith("fps="):
        fps = int(part.split("=")[1])
span = sum(durations[:-1]) if len(durations) > 1 else sum(durations)
duration = round(span * {fraction}, 6)
frames = max(1, int(round(duration * fps))) if fps > 0 else max(1, len(durations))
open(output, "wb").write(b"FAKE" + text.encode())
json.dump({{"argv": argv, "manifest": text, "durationSec": duration, "frameCount": frames,
           "width": {width}, "height": {height}}}, open(output + ".fake.json", "w"))
sys.exit(0)
'''


def write_png(path, width, height, rgb=(30, 60, 90)):
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
                     + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


class RecordingTestCase(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.frames = self.root / "frames-a"
        self.frames.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()

    # -- fixtures ---------------------------------------------------------------------------
    def fake_encoder(self, width=1112, height=696, fraction=1.0, name="ffmpeg", probe_exit=0):
        script = self.bin / name
        script.write_text(FAKE_ENCODER.format(python=sys.executable, pad=PAD, fraction=fraction,
                                              width=width, height=height, probe_exit=probe_exit),
                          encoding="utf-8")
        script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        return script

    def write_frames(self, stamps=(0.0, 0.5, 1.0), size=(64, 48)):
        rows = []
        for index, stamp in enumerate(stamps):
            name = "frame-%02d.png" % index
            write_png(self.frames / name, size[0], size[1])
            rows.append(json.dumps({"t": stamp, "file": name}))
        (self.frames / "frames.ndjson").write_text("\n".join(rows) + "\n", encoding="utf-8")
        return self.frames

    def env(self, **extra):
        environ = {"PATH": str(self.bin), "ORCA_FFMPEG_PATH": ""}
        environ.update(extra)
        return environ

    def sidecar(self, output):
        return json.loads(Path(str(output) + ".fake.json").read_text(encoding="utf-8"))

    def run_cli(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = e2e_recording.main(argv)
        return code, out.getvalue(), err.getvalue()

    # -- preflight --------------------------------------------------------------------------
    def test_preflight_prefers_the_configured_path(self):
        script = self.fake_encoder()
        found = e2e_recording.preflight(self.env(ORCA_FFMPEG_PATH=str(script)))
        self.assertEqual(found["encoder"]["discovered"], "ORCA_FFMPEG_PATH")
        self.assertEqual(found["encoder"]["path"], str(script.resolve()))

    def test_preflight_falls_back_to_path_without_the_override(self):
        script = self.fake_encoder()
        found = e2e_recording.preflight(self.env())
        self.assertEqual(found["encoder"]["discovered"], "PATH")
        self.assertEqual(found["encoder"]["path"], str(script.resolve()))

    def test_preflight_falls_back_to_imageio_ffmpeg(self):
        script = self.fake_encoder(name="ffmpeg-from-imageio")
        probe = (sys.executable, "-c", "print(%r)" % str(script))
        with patch.object(e2e_recording, "IMAGEIO_PROBE", probe):
            found = e2e_recording.preflight({"PATH": str(self.root / "empty")})
        self.assertEqual(found["encoder"]["discovered"], "imageio_ffmpeg")
        self.assertEqual([row["level"] for row in found["attempts"]],
                         ["ORCA_FFMPEG_PATH", "PATH", "imageio_ffmpeg"])

    def test_a_missing_encoder_reports_all_three_levels(self):
        probe = (sys.executable, "-c", "import sys; sys.exit('no module named imageio_ffmpeg')")
        with patch.object(e2e_recording, "IMAGEIO_PROBE", probe):
            found = e2e_recording.preflight({"PATH": str(self.root / "empty")})
        self.assertEqual(found["encoder"]["kind"], "none")
        self.assertEqual([row["ok"] for row in found["attempts"]], [False, False, False])
        self.assertIn("ORCA_FFMPEG_PATH", found["encoder"]["reason"])
        self.assertIn("imageio_ffmpeg", found["encoder"]["reason"])

    def test_a_configured_path_that_is_not_executable_falls_through(self):
        script = self.fake_encoder()
        found = e2e_recording.preflight(
            self.env(ORCA_FFMPEG_PATH=str(self.root / "not-here")))
        self.assertEqual(found["encoder"]["discovered"], "PATH")
        self.assertIn("not an executable file", found["attempts"][0]["detail"])
        self.assertEqual(found["encoder"]["path"], str(script.resolve()))

    def test_preflight_cli_reports_three_levels_and_exits_precondition(self):
        probe = (sys.executable, "-c", "raise SystemExit(2)")
        with patch.object(e2e_recording, "IMAGEIO_PROBE", probe), \
                patch.dict(os.environ, {"PATH": str(self.root / "empty")}, clear=True):
            code, stdout, stderr = self.run_cli(["preflight"])
        self.assertEqual(code, e2e_recording.EXIT_PRECONDITION)
        self.assertIn("imageio_ffmpeg", stdout)
        for level in ("ORCA_FFMPEG_PATH", "PATH", "imageio_ffmpeg"):
            self.assertIn(level, stderr)

    # -- the concat shape -------------------------------------------------------------------
    def test_concat_manifest_carries_real_gaps_and_a_final_repeat(self):
        frames = [{"t": 0.0, "file": "/f/0.png"},
                  {"t": 0.5, "file": "/f/1.png"},
                  {"t": 1.5, "file": "/f/2.png"}]
        self.assertEqual(e2e_recording.concat_manifest(frames), "\n".join([
            "ffconcat version 1.0",
            "file '/f/0.png'", "duration 0.500000",
            "file '/f/1.png'", "duration 1.000000",
            "file '/f/2.png'",
            "duration 0.000001", "file '/f/2.png'",
        ]) + "\n")

    def test_a_backwards_timestamp_is_clamped_and_counted_not_reordered(self):
        self.write_frames(stamps=(0.0, 2.0, 1.0))
        report = e2e_recording.read_frames(self.frames)
        self.assertEqual(report["clampedGaps"], 1)
        # The span is the timeline the manifest encodes (2.0 + 0.0), not last - first (1.0):
        # otherwise a longer clip is judged against a shorter span and called a fragment.
        self.assertEqual(report["spanSec"], 2.0)
        self.assertIn("duration 0.000000", e2e_recording.concat_manifest(report["frames"]))

    def test_a_clamped_timeline_still_passes_the_drift_check(self):
        self.fake_encoder()
        self.write_frames(stamps=(0.0, 2.0, 1.0))
        code, payload = e2e_recording.encode(self.frames, self.root / "recording-clamped.mp4",
                                             env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_OK)
        self.assertEqual(payload["verdict"], "recording")
        self.assertEqual(payload["input"]["clampedGaps"], 1)
        self.assertEqual(payload["check"]["spanSec"], 2.0)

    def test_screen_only_entries_are_refused_by_name(self):
        (self.frames / "frames.ndjson").write_text(
            json.dumps({"t": 0.0, "screen": "line one"}) + "\n", encoding="utf-8")
        code, payload = e2e_recording.encode(self.frames, self.root / "out.mp4",
                                             env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_PRECONDITION)
        self.assertEqual(payload["code"], "frames_not_rendered")
        self.assertIn("driver", payload["reason"])

    # -- encode -----------------------------------------------------------------------------
    def test_odd_frame_width_survives_the_codec_check(self):
        self.fake_encoder()
        self.write_frames(stamps=(0.0, 0.5, 1.0), size=(1111, 696))
        code, payload = e2e_recording.encode(self.frames, self.root / "recording-a.mp4",
                                             env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_OK)
        self.assertEqual(payload["verdict"], "recording")
        argv = self.sidecar(self.root / "recording-a.mp4")["argv"]
        self.assertTrue(argv[argv.index("-vf") + 1].endswith(PAD))
        self.assertEqual(payload["width"], 1112)

    def test_the_default_filter_resamples_to_a_constant_rate_then_pads(self):
        self.fake_encoder()
        self.write_frames(stamps=(0.0, 0.5, 1.0))
        code, _ = e2e_recording.encode(self.frames, self.root / "recording-cfr.mp4",
                                       env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_OK)
        argv = self.sidecar(self.root / "recording-cfr.mp4")["argv"]
        self.assertEqual(argv[argv.index("-vf") + 1], "fps=15," + PAD)

    def test_a_variable_rate_clip_is_refused_instead_of_self_rejecting(self):
        # The concat shape and the out_time_us readback only reproduce a constant-rate span;
        # `fps=0` used to encode a clip the tool then rejected as a fragment.
        self.fake_encoder()
        self.write_frames(stamps=(0.0, 1.0, 2.0))
        code, payload = e2e_recording.encode(self.frames, self.root / "recording-vfr.mp4", fps=0,
                                             env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_PRECONDITION)
        self.assertEqual(payload["code"], "fps_not_supported")
        self.assertFalse((self.root / "recording-vfr.mp4").exists())

    def test_a_tiny_span_gets_two_frames_of_slack_not_a_zero_budget(self):
        self.fake_encoder()
        self.write_frames(stamps=(0.0, 0.2))
        code, payload = e2e_recording.encode(self.frames, self.root / "recording-short.mp4",
                                             env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_OK)
        # 2 / fps = 0.1333 s dominates 10% of a 0.2 s span.
        self.assertAlmostEqual(payload["check"]["allowedDriftSec"], round(2.0 / 15, 6), places=6)

    def test_sha256_is_computed_from_the_written_file(self):
        self.fake_encoder()
        self.write_frames()
        output = self.root / "recording-a.mp4"
        code, payload = e2e_recording.encode(self.frames, output, env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_OK)
        self.assertEqual(payload["sha256"], hashlib.sha256(output.read_bytes()).hexdigest())
        self.assertEqual(payload["sizeBytes"], output.stat().st_size)
        self.assertEqual(payload["encoder"]["discovered"], "PATH")

    def test_a_clip_shorter_than_its_span_is_rejected_by_name(self):
        # The measured GIF failure: about an eighth of the real span, 5 of 63 frames.
        self.fake_encoder(fraction=0.125)
        self.write_frames(stamps=(0.0, 0.5, 1.0))
        output = self.root / "recording-a.mp4"
        code, payload = e2e_recording.encode(self.frames, output, env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_FAILED_CHECK)
        self.assertEqual(payload["verdict"], "rejected")
        self.assertAlmostEqual(payload["check"]["driftRatio"], 0.125, places=3)
        self.assertAlmostEqual(payload["check"]["spanRatio"], 8.0, places=2)
        self.assertIn("fragment, not a recording", payload["reason"])
        self.assertTrue(output.exists(), "a rejected clip is still evidence of the attempt")

    def test_no_encoder_is_a_non_zero_exit_with_the_three_levels(self):
        self.write_frames()
        probe = (sys.executable, "-c", "raise SystemExit(2)")
        with patch.object(e2e_recording, "IMAGEIO_PROBE", probe):
            code, out, err = self.run_cli_env_patched(
                ["encode", "--frames-dir", str(self.frames), "--out", str(self.root / "x.mp4")],
                path=str(self.root / "empty"))
        self.assertEqual(code, e2e_recording.EXIT_PRECONDITION)
        payload = json.loads(out)
        self.assertEqual(payload["code"], "no_encoder")
        self.assertEqual(len(payload["preflight"]["attempts"]), 3)
        # A degraded receipt must name the frames tree the caller is asked to keep.
        self.assertEqual(payload["framesDir"], str(self.frames.resolve()))
        self.assertEqual(payload["input"]["count"], 3)
        self.assertIn("imageio_ffmpeg", err)
        self.assertFalse((self.root / "x.mp4").exists())

    def run_cli_env_patched(self, argv, path=None):
        environ = {"PATH": str(self.bin) if path is None else path, "ORCA_FFMPEG_PATH": ""}
        with patch.dict(os.environ, environ, clear=True):
            return self.run_cli(argv)

    def test_an_existing_artefact_is_not_overwritten(self):
        self.fake_encoder()
        self.write_frames()
        output = self.root / "recording-a.mp4"
        output.write_bytes(b"earlier attempt")
        code, payload = e2e_recording.encode(self.frames, output, env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_PRECONDITION)
        self.assertEqual(payload["code"], "output_exists")
        self.assertEqual(output.read_bytes(), b"earlier attempt")

    def test_force_replaces_an_existing_artefact(self):
        self.fake_encoder()
        self.write_frames()
        output = self.root / "recording-a.mp4"
        output.write_bytes(b"earlier attempt")
        code, payload = e2e_recording.encode(self.frames, output, force=True, env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_OK)
        self.assertEqual(payload["verdict"], "recording")
        self.assertNotEqual(output.read_bytes(), b"earlier attempt")

    def test_a_file_that_cannot_be_decoded_back_is_not_a_clip(self):
        self.fake_encoder(probe_exit=1)
        self.write_frames()
        code, payload = e2e_recording.encode(self.frames, self.root / "recording-a.mp4",
                                             env=self.env())
        self.assertEqual(code, e2e_recording.EXIT_FAILED_CHECK)
        self.assertEqual(payload["code"], "probe_failed")
        self.assertIn("could not be decoded back", payload["reason"])

    def test_the_cli_names_the_clip_after_the_frames_directory(self):
        self.fake_encoder()
        self.write_frames()
        code, out, err = self.run_cli_env_patched(
            ["encode", "--frames-dir", str(self.frames)])
        self.assertEqual(code, e2e_recording.EXIT_OK)
        payload = json.loads(out)
        self.assertEqual(payload["file"], "recording-frames-a.mp4")
        self.assertEqual(Path(payload["path"]), self.root / "recording-frames-a.mp4")
        self.assertIn("verdict=recording", err)


class RealEncoderTests(unittest.TestCase):
    """One end-to-end run against whichever encoder this machine actually has.

    The Electron lane's encoder is the reference implementation; this asserts the PTY lane's
    replacement agrees with it on the two facts a manifest needs, using the same discovery order.
    """

    def setUp(self):
        found = e2e_recording.preflight()
        if found["encoder"]["kind"] != "ffmpeg":
            self.skipTest("no ffmpeg encoder on this host")
        self.encoder = found["encoder"]
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.frames = self.root / "frames-odd"
        self.frames.mkdir()

    def test_odd_width_frames_become_a_clip_matching_their_span(self):
        stamps = (0.0, 0.5, 1.0)
        rows = []
        for index, stamp in enumerate(stamps):
            name = "frame-%02d.png" % index
            write_png(self.frames / name, 1111, 696, rgb=(20 + 30 * index, 40, 60))
            rows.append(json.dumps({"t": stamp, "file": name}))
        (self.frames / "frames.ndjson").write_text("\n".join(rows) + "\n", encoding="utf-8")

        output = self.root / "recording-odd.mp4"
        code, payload = e2e_recording.encode(self.frames, output)
        if code == e2e_recording.EXIT_FAILED_CHECK and \
                payload.get("code") == "encoder_failed":
            self.skipTest("this encoder cannot encode H.264: %s" % payload["reason"])
        self.assertEqual(code, e2e_recording.EXIT_OK)
        self.assertEqual(payload["verdict"], "recording")
        self.assertEqual((payload["width"], payload["height"]), (1112, 696))
        self.assertEqual(payload["framesDir"], str(self.frames))
        self.assertAlmostEqual(payload["durationSec"], 1.0, delta=0.2)
        self.assertEqual(payload["sha256"],
                         hashlib.sha256(output.read_bytes()).hexdigest())


if __name__ == "__main__":
    unittest.main()
