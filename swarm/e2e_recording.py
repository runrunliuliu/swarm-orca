#!/usr/bin/env python3
"""Turn a directory of timestamped frames into a clip, and measure what the clip contains.

Why: a PTY-driven E2E run can capture frames but has no way to produce a clip, so every driver
script grew its own renderer and the usual answer to "where is the video" was "this machine has no
ffmpeg". That answer was measurably wrong (2026-11-29: `ffmpeg` and `ffprobe` absent from `PATH`,
`python3 -c "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"` returning a full build
with libx264), and the GIFs that stood in for the missing clip were not a weaker video: 5/2/7 frames
for 23.3/22.8/31.1 s spans, squashed to 1111x50 by a renderer that sized every frame from a blank
first frame, with one fixed `duration=140` for all of them. The mechanism is the problem, so the
mechanism is what this module replaces: real per-frame timestamps, one measured artefact, and a
verdict that refuses the word "recording" for a file whose duration does not match the span it
claims to record.

What it enforces: the encoder discovery order and the concat shape of
`orca/tests/e2e/helpers/sim-remote/screencast-encoder.ts` (that file stays the single implementation
for the Electron lane; this one is the PTY lane's, and neither is restated in prose), `pad=` so an
odd frame width does not die on `width not divisible by 2`, and a decode-based readback
(`-f null - -progress pipe:1`) instead of trusting the encoder.

What it does not do: it does not render text into images (that is the driver's job, and `swarm/` is
standard-library only), it does not pick evidence lanes, and it grants nothing. A `rejected` verdict
is a statement about the file it just produced, not about the run.

Exit codes: 0 the product passes the check, 2 usage, 78 it never got to run (no encoder, unreadable
inputs, refusing to overwrite), 1 it ran and the product failed the check.

Usage:

    python3 e2e_recording.py preflight
    python3 e2e_recording.py encode --frames-dir pr-evidence/run-1/frames-a

`frames.ndjson` holds one JSON object per line, `{"t": <seconds>, "file": "<image beside it>"}`.
An entry with `screen` but no `file` is refused by name: the frames were captured but never
rendered, and rendering is not this tool's job.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

EXIT_OK = 0
EXIT_FAILED_CHECK = 1
EXIT_PRECONDITION = 78

FRAMES_MANIFEST = "frames.ndjson"

# Same rate the recorder asks for. The clip is always resampled to a constant rate: the concat
# shape below only reproduces the span under `fps=`, and `out_time_us` (the readback the reference
# encoder also uses) over-reports a variable-rate clip's duration, so `fps < 1` is refused rather
# than producing a clip the verdict then rejects. Both paths get the pad filter, so an odd frame
# width never reaches libx264.
DEFAULT_FPS = 15
DEFAULT_MAX_DRIFT_RATIO = 0.10
DEFAULT_TIMEOUT_SEC = 180

# The third discovery level, verbatim from the Electron lane's `discoverEncoder()`. A test that
# wants to exercise the level without this machine's packages patches this tuple.
IMAGEIO_PROBE = (
    "python3",
    "-c",
    "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())",
)
INFO_TIMEOUT_SEC = 10
REASON_MAX_LINES = 2
REASON_MAX_CHARS = 400

PAD_FILTER = "pad=ceil(iw/2)*2:ceil(ih/2)*2"

PROGRESS_DURATION = re.compile(r"^out_time_us=(\d+)$", re.MULTILINE)
PROGRESS_FRAMES = re.compile(r"^frame=(\d+)$", re.MULTILINE)
# `showinfo` prints `s:1112x696` once per decoded frame; the stream header line is the fallback
# for builds whose `showinfo` is unavailable.
SHOWINFO_SIZE = re.compile(r"\bs:(\d{2,5})x(\d{2,5})\b")
STREAM_SIZE = re.compile(r"Video:.*?(\d{2,5})x(\d{2,5})")


class InputError(ValueError):
    """The inputs cannot become a clip. `code` is the machine-readable reason."""

    def __init__(self, code, detail=""):
        super().__init__("%s: %s" % (code, detail) if detail else code)
        self.code = code
        self.detail = detail


def _executable(value):
    try:
        path = Path(value)
        return path.is_file() and os.access(str(path), os.X_OK)
    except (OSError, ValueError):
        return False


def summarize_reason(text):
    """First two non-empty lines, capped: a failing ffmpeg puts its whole stderr in one message."""
    lines = [line.strip() for line in str(text).splitlines() if line.strip()][:REASON_MAX_LINES]
    summary = " | ".join(lines)
    return summary[:REASON_MAX_CHARS] + "…" if len(summary) > REASON_MAX_CHARS else summary


def _run(argv, timeout, env=None):
    return subprocess.run(
        list(argv), capture_output=True, text=True, timeout=timeout, env=env, check=False
    )


def _first_line(text):
    for line in str(text).splitlines():
        if line.strip():
            return line.strip()
    return None


def preflight(env=None):
    """The three discovery levels, reported whether or not one of them succeeds.

    Returns `{"encoder": {...}, "attempts": [...]}`. The encoder dict is
    `{"kind": "ffmpeg", "path": ..., "discovered": <level>}` or `{"kind": "none", "reason": ...}`
    and never raises: a caller that cannot encode needs the three answers, not a traceback.
    """
    environ = dict(os.environ if env is None else env)
    attempts = []

    configured = (environ.get("ORCA_FFMPEG_PATH") or "").strip()
    if not configured:
        attempts.append({"level": "ORCA_FFMPEG_PATH", "ok": False, "detail": "unset"})
    elif not _executable(configured):
        attempts.append(
            {"level": "ORCA_FFMPEG_PATH", "ok": False,
             "detail": "set but not an executable file: %s" % configured}
        )
    else:
        attempts.append({"level": "ORCA_FFMPEG_PATH", "ok": True, "detail": configured})
        return {"encoder": {"kind": "ffmpeg", "path": str(Path(configured).resolve()),
                            "discovered": "ORCA_FFMPEG_PATH"},
                "attempts": attempts}

    try:
        found = shutil.which("ffmpeg", path=environ.get("PATH") or os.defpath)
    except (OSError, TypeError) as error:
        found = None
        attempts.append({"level": "PATH", "ok": False, "detail": "probe failed (%s)" % error})
    else:
        if found:
            attempts.append({"level": "PATH", "ok": True, "detail": found})
            return {"encoder": {"kind": "ffmpeg", "path": str(Path(found).resolve()),
                                "discovered": "PATH"},
                    "attempts": attempts}
        attempts.append({"level": "PATH", "ok": False, "detail": "ffmpeg is not on PATH"})

    try:
        result = _run(IMAGEIO_PROBE, INFO_TIMEOUT_SEC, environ)
    except (OSError, subprocess.SubprocessError) as error:
        attempts.append({"level": "imageio_ffmpeg", "ok": False,
                         "detail": "probe failed (%s)" % summarize_reason(error)})
    else:
        candidate = _first_line(result.stdout) if result.returncode == 0 else None
        if candidate and _executable(candidate):
            attempts.append({"level": "imageio_ffmpeg", "ok": True, "detail": candidate})
            return {"encoder": {"kind": "ffmpeg", "path": str(Path(candidate).resolve()),
                                "discovered": "imageio_ffmpeg"},
                    "attempts": attempts}
        detail = ("imageio_ffmpeg returned no usable executable"
                  if result.returncode == 0
                  else summarize_reason(result.stderr) or "returned %d" % result.returncode)
        attempts.append({"level": "imageio_ffmpeg", "ok": False, "detail": detail})

    return {"encoder": {"kind": "none",
                        "reason": summarize_reason(
                            "No ffmpeg encoder available: "
                            + "; ".join("%s: %s" % (row["level"], row["detail"]) for row in attempts))},
            "attempts": attempts}


def read_frames(frames_dir):
    """Read `frames.ndjson` into `[{t, file}]` plus the facts a manifest needs.

    Timestamps must be seconds; a backwards gap is clamped to zero and counted, which is what the
    Electron lane's concat writer does. `spanSec` is the sum of the clamped gaps, i.e. exactly the
    timeline `concat_manifest` encodes, so the drift check compares the clip against the duration
    the input asked for even when one frame ordering is odd.
    """
    root = Path(frames_dir)
    if not root.is_dir():
        raise InputError("frames_directory_missing", str(root))
    manifest = root / FRAMES_MANIFEST
    if not manifest.is_file():
        raise InputError("frames_manifest_missing", str(manifest))

    frames = []
    clamped = 0
    for number, line in enumerate(manifest.read_text(encoding="utf-8").splitlines(), start=1):
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError as error:
            raise InputError("frames_manifest_invalid", "line %d: %s" % (number, error)) from error
        if not isinstance(entry, dict):
            raise InputError("frames_manifest_invalid", "line %d: not an object" % number)
        stamp = entry.get("t")
        if isinstance(stamp, bool) or not isinstance(stamp, (int, float)):
            raise InputError("frame_timestamp_invalid",
                             "line %d: t must be seconds, got %r" % (number, stamp))
        name = entry.get("file")
        if not isinstance(name, str) or not name:
            if "screen" in entry:
                raise InputError(
                    "frames_not_rendered",
                    "line %d: entry carries 'screen' but no rendered 'file'; "
                    "drawing text into images is the driver's step, not this tool's" % number,
                )
            raise InputError("frame_file_missing", "line %d: no 'file' field" % number)
        image = (root / name).resolve()
        if not image.is_file():
            raise InputError("frame_file_missing", "line %d: %s does not exist" % (number, image))
        if frames and stamp < frames[-1]["t"]:
            clamped += 1
        frames.append({"t": float(stamp), "file": str(image)})

    if not frames:
        raise InputError("frames_empty", "%s has no frame entries" % manifest)
    gaps = [max(0.0, b["t"] - a["t"]) for a, b in zip(frames, frames[1:])]
    return {
        "frames": frames,
        "dir": str(root.resolve()),
        "count": len(frames),
        "spanSec": round(sum(gaps), 6),
        "largestGapSec": round(max(gaps), 6) if gaps else 0.0,
        "clampedGaps": clamped,
    }


def _concat_path(value):
    return str(value).replace("\\", "/").replace("'", "'\\''")


def concat_manifest(frames):
    """One `file` line per frame with the gap to the next, then a final repeat with its own gap.

    The repeat needs a duration of its own: without it the concat demuxer hands the previous gap
    to the repeated frame and the file comes out `span + 2 x lastGap` long.
    """
    lines = ["ffconcat version 1.0"]
    for index, frame in enumerate(frames):
        lines.append("file '%s'" % _concat_path(frame["file"]))
        following = frames[index + 1] if index + 1 < len(frames) else None
        if following is not None:
            lines.append("duration %.6f" % max(0.0, following["t"] - frame["t"]))
    if len(frames) > 1:
        lines.append("duration 0.000001")
        lines.append("file '%s'" % _concat_path(frames[-1]["file"]))
    return "\n".join(lines) + "\n"


def video_filter(fps):
    # A constant output rate is not optional: see DEFAULT_FPS. `encode` refuses `fps < 1`.
    return "fps=%d,%s" % (fps, PAD_FILTER)


def probe_video(path, executable, timeout=INFO_TIMEOUT_SEC):
    """Decode the file and read its facts instead of trusting the encoder's intent.

    `out_time_us` only reaches the end of the last frame when the file is decoded, which is why
    this is `-f null` and not a stream copy.
    """
    argv = [executable, "-v", "info", "-i", str(path), "-map", "0:v:0",
            "-vf", "showinfo", "-f", "null", "-", "-progress", "pipe:1", "-nostats"]
    try:
        result = _run(argv, timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    durations = [int(value) for value in PROGRESS_DURATION.findall(result.stdout)]
    frames = [int(value) for value in PROGRESS_FRAMES.findall(result.stdout)]
    sizes = SHOWINFO_SIZE.findall(result.stderr) or STREAM_SIZE.findall(result.stderr)
    if not durations or not frames or not sizes:
        return None
    width, height = sizes[-1]
    return {
        "width": int(width),
        "height": int(height),
        "frameCount": frames[-1],
        "durationSec": round(durations[-1] / 1_000_000, 6),
    }


def _facts(verdict, output, sha256, size, probe, report, encoder, check, reason=None):
    facts = {
        "kind": "e2e_recording_facts",
        "verdict": verdict,
        "file": output.name,
        "path": str(output),
        "width": probe["width"],
        "height": probe["height"],
        "frameCount": probe["frameCount"],
        "durationSec": probe["durationSec"],
        "sha256": sha256,
        "sizeBytes": size,
        "encoder": encoder,
        "framesDir": report["dir"],
        "input": {key: report[key] for key in
                  ("count", "spanSec", "largestGapSec", "clampedGaps")},
        "check": check,
    }
    if reason:
        facts["reason"] = reason
    return facts


def encode(frames_dir, output, fps=DEFAULT_FPS, max_drift_ratio=DEFAULT_MAX_DRIFT_RATIO,
           timeout=DEFAULT_TIMEOUT_SEC, force=False, env=None):
    """Encode one clip and return `(exit_code, payload)`; never raises for a failed check.

    `payload` is the JSON a manifest can carry: on success the measured facts, on refusal the
    reason plus the three-level preflight. A refusal that got as far as reading the frames also
    carries `framesDir` and `input`, so the degraded contract ("no video, keep the frames tree")
    can be filled in from this receipt alone.
    """
    if isinstance(fps, bool) or not isinstance(fps, int) or fps < 1:
        return EXIT_PRECONDITION, {
            "kind": "e2e_recording_error", "code": "fps_not_supported",
            "reason": "fps must be >= 1: the concat shape and the out_time_us readback only "
                      "reproduce a constant-rate clip's span, so a variable-rate clip would be "
                      "rejected by this tool's own check"}
    # Inputs are read before discovery: "your frames were never rendered" is a more specific
    # answer than "no encoder", and it does not depend on this machine's packages.
    try:
        report = read_frames(frames_dir)
    except InputError as error:
        return EXIT_PRECONDITION, {"kind": "e2e_recording_error", "code": error.code,
                                   "reason": error.detail or error.code}
    found = preflight(env)
    encoder = found["encoder"]

    def refused(code, reason, exit_code=EXIT_PRECONDITION, **extra):
        payload = {"kind": "e2e_recording_error", "code": code, "reason": reason,
                   "framesDir": report["dir"],
                   "input": {key: report[key] for key in
                             ("count", "spanSec", "largestGapSec", "clampedGaps")},
                   "preflight": found}
        payload.update(extra)
        return exit_code, payload

    if encoder["kind"] != "ffmpeg":
        return refused("no_encoder", encoder["reason"])

    destination = Path(output)
    if destination.exists() and not force:
        return refused("output_exists",
                       "%s exists; pass --force to replace an artefact" % destination)
    destination.parent.mkdir(parents=True, exist_ok=True)

    try:
        work = Path(tempfile.mkdtemp(prefix="e2e-recording-"))
    except OSError as error:
        return refused("temp_directory_failed", summarize_reason(error))
    try:
        try:
            manifest = work / "timings.ffconcat"
            manifest.write_text(concat_manifest(report["frames"]), encoding="utf-8")
        except OSError as error:
            return refused("temp_manifest_failed", summarize_reason(error))
        argv = [encoder["path"], "-y", "-f", "concat", "-safe", "0", "-i", str(manifest),
                "-vf", video_filter(fps), "-c:v", "libx264", "-pix_fmt", "yuv420p",
                "-movflags", "+faststart", str(destination)]
        try:
            result = _run(argv, timeout)
        except (OSError, subprocess.SubprocessError) as error:
            # The encoder could not be started: "never got to run", not a failed check.
            return refused("encoder_unavailable", summarize_reason(error),
                           exit_code=EXIT_PRECONDITION, command=argv[:-1])
    finally:
        shutil.rmtree(work, ignore_errors=True)
    if result.returncode != 0:
        return refused("encoder_failed",
                       summarize_reason(result.stderr) or "ffmpeg exited %d" % result.returncode,
                       exit_code=EXIT_FAILED_CHECK, command=argv[:-1])

    probe = probe_video(destination, encoder["path"])
    data = destination.read_bytes()
    if probe is None:
        return refused("probe_failed",
                       "the encoded file could not be decoded back; treat it as no clip",
                       exit_code=EXIT_FAILED_CHECK,
                       file=destination.name, path=str(destination))

    span = report["spanSec"]
    drift = abs(probe["durationSec"] - span)
    # Two output frames of slack: `fps=N` quantises the timeline, so a 0.4 s span cannot land
    # closer than one frame to its own length and must not be judged as a broken recording.
    floor = 2.0 / fps
    allowed = max(max_drift_ratio * span, floor)
    check = {"spanSec": span, "durationSec": probe["durationSec"], "driftSec": round(drift, 6),
             "allowedDriftSec": round(allowed, 6),
             # Both directions, because "1/8 of the span" and "ratio 0.125" get read as different
             # claims: `spanRatio` is the span divided by the clip, the number the GIF table used.
             "driftRatio": round(probe["durationSec"] / span, 4) if span > 0 else None,
             "spanRatio": round(span / probe["durationSec"], 4) if probe["durationSec"] else None}
    sha256 = hashlib.sha256(data).hexdigest()
    verdict = "recording" if drift <= allowed else "rejected"
    reason = None
    if verdict == "rejected":
        reason = summarize_reason(
            "the clip is %.3f s for a %.3f s span (dur/span %s, span/dur %s, allowed drift %.3f s); "
            "this is a fragment, not a recording of the run"
            % (probe["durationSec"], span, check["driftRatio"], check["spanRatio"], allowed))
    payload = _facts(verdict, destination, sha256, len(data), probe, report, encoder, check, reason)
    return (EXIT_OK if verdict == "recording" else EXIT_FAILED_CHECK), payload


def encode_report_line(payload):
    """The one-line human summary printed to stderr; stdout stays machine-readable JSON."""
    if payload.get("kind") != "e2e_recording_facts":
        return "%s: %s" % (payload.get("code", "error"), payload.get("reason", ""))
    check = payload["check"]
    return ("%s %dx%d %d frames %.3fs sha256=%s span %.3fs drift %+.3fs "
            "(dur/span %s, span/dur %s) encoder=%s verdict=%s"
            % (payload["file"], payload["width"], payload["height"], payload["frameCount"],
               payload["durationSec"], payload["sha256"][:16], check["spanSec"],
               check["durationSec"] - check["spanSec"], check["driftRatio"], check["spanRatio"],
               payload["encoder"].get("discovered"), payload["verdict"]))


def _build_parser():
    parser = argparse.ArgumentParser(
        prog="e2e_recording.py",
        description="Turn timestamped frames into a clip and report what the clip contains. "
                    "Does not render text into images and grants no evidence lane.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    probe = subparsers.add_parser(
        "preflight", help="print the ORCA_FFMPEG_PATH / PATH / imageio_ffmpeg answers")
    probe.add_argument("--json", action="store_true", help="print the JSON receipt only")

    run = subparsers.add_parser("encode", help="encode one frames directory into one clip")
    run.add_argument("--frames-dir", required=True,
                     help="directory holding frames.ndjson and the rendered frames")
    run.add_argument("--scenario", default=None,
                     help="names the clip recording-<scenario>.mp4 (default: the frames directory)")
    run.add_argument("--out", default=None, help="output path (default: beside the frames directory)")
    run.add_argument("--fps", type=int, default=DEFAULT_FPS,
                     help="output frame rate, must be >= 1 (default %d)" % DEFAULT_FPS)
    run.add_argument("--max-drift-ratio", type=float, default=DEFAULT_MAX_DRIFT_RATIO,
                     help="allowed |duration - span| / span (default %.2f)"
                          % DEFAULT_MAX_DRIFT_RATIO)
    run.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT_SEC,
                     help="encoder timeout in seconds (default %d)" % DEFAULT_TIMEOUT_SEC)
    run.add_argument("--force", action="store_true", help="replace an existing output file")
    return parser


def main(argv=None):
    args = _build_parser().parse_args(argv)

    if args.command == "preflight":
        found = preflight()
        if not args.json:
            for row in found["attempts"]:
                print("%-16s %-5s %s" % (row["level"], "ok" if row["ok"] else "no", row["detail"]),
                      file=sys.stderr)
            print(json.dumps(found["encoder"], ensure_ascii=False, sort_keys=True))
        else:
            print(json.dumps(found, ensure_ascii=False, sort_keys=True))
        return EXIT_OK if found["encoder"]["kind"] == "ffmpeg" else EXIT_PRECONDITION

    frames_dir = Path(args.frames_dir)
    scenario = args.scenario or frames_dir.resolve().name
    output = Path(args.out) if args.out else \
        frames_dir.resolve().parent / ("recording-%s.mp4" % scenario)
    code, payload = encode(frames_dir, output, fps=args.fps,
                           max_drift_ratio=args.max_drift_ratio, timeout=args.timeout,
                           force=args.force)
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True))
    print(encode_report_line(payload), file=sys.stderr)
    if payload.get("kind") == "e2e_recording_error" and payload.get("code") == "no_encoder":
        for row in payload["preflight"]["attempts"]:
            print("%-16s %-5s %s" % (row["level"], "ok" if row["ok"] else "no", row["detail"]),
                  file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
