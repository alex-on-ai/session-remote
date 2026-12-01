#!/usr/bin/env python3
"""Keeps a Whisper speech model loaded between voice messages.

Loading the model is most of the wait when a recording is turned into text. The agent starts this
helper when a recording begins on the watch, with the Python that the installed `mlx_whisper` or
`whisper` command itself uses, and stops it after a few idle minutes. The audio stays on this
computer, exactly as with the command.

    speech-server.py mlx|whisper <model>

One JSON object per line. In: {"id": 1, "file": "/path/voice.m4a"}. Out: {"ready": true} once the
model is loaded, then {"id": 1, "text": "..."} or {"id": 1, "error": "..."}.
It ends when its input closes, so it never outlives the agent.
"""
import json
import sys

kind, model = sys.argv[1], sys.argv[2]
# The libraries print progress; only protocol lines may reach the agent.
proto = sys.stdout
sys.stdout = sys.stderr


def say(obj):
    proto.write(json.dumps(obj) + "\n")
    proto.flush()


if kind == "mlx":
    import mlx_whisper
    import numpy as np

    def transcribe(file):
        return mlx_whisper.transcribe(file, path_or_hf_repo=model, verbose=None)["text"]

    # mlx_whisper keeps the model it used last: one second of silence loads it.
    mlx_whisper.transcribe(np.zeros(16000, dtype=np.float32), path_or_hf_repo=model, verbose=None)
else:
    import whisper

    loaded = whisper.load_model(model)

    def transcribe(file):
        return loaded.transcribe(file, verbose=None)["text"]


say({"ready": True})
for line in sys.stdin:
    try:
        req = json.loads(line)
    except ValueError:
        continue
    try:
        say({"id": req.get("id"), "text": transcribe(req["file"])})
    except Exception as err:  # noqa: BLE001 - the agent falls back to the command
        say({"id": req.get("id"), "error": str(err)[:200]})
