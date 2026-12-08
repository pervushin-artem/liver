"""Local speech-to-text for voice messages (faster-whisper, model "small", CPU).

    python transcribe_voice.py <audio file> [--language ru|en|auto]

Prints one JSON line: {"text": ..., "language": ..., "duration": ...}.
Used by the Codex bridge and the Claude chat router (voice-transcriber.mjs).
Only one transcription runs at a time on the machine: a file lock in the user's
cache folder, so several agents do not load several models at once.
"""
import argparse
import io
import json
import sys
import time
from pathlib import Path

from faster_whisper import WhisperModel

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", write_through=True)
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", write_through=True)

LOCK_WAIT_SECONDS = 10 * 60


def lock(handle):
    if sys.platform == "win32":
        import msvcrt
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def unlock(handle):
    if sys.platform == "win32":
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("audio_path")
    parser.add_argument("--language", default="ru")
    args = parser.parse_args()
    language = None if args.language == "auto" else args.language

    lock_path = Path.home() / ".cache" / "liver" / "whisper.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+b") as lock_file:
        if lock_file.tell() == 0:
            lock_file.write(b"0")
            lock_file.flush()
        lock_file.seek(0)
        deadline = time.monotonic() + LOCK_WAIT_SECONDS
        while True:
            try:
                lock(lock_file)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("Timed out waiting for the shared Whisper lock")
                time.sleep(0.25)
        try:
            model = WhisperModel("small", device="cpu", compute_type="int8", cpu_threads=2, num_workers=1, local_files_only=True)
            segments, info = model.transcribe(args.audio_path, language=language, beam_size=1, vad_filter=True,
                                              condition_on_previous_text=False)
            text = " ".join(segment.text.strip() for segment in segments if segment.text.strip())
        finally:
            unlock(lock_file)
    print(json.dumps({"text": text, "language": info.language, "duration": info.duration}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
