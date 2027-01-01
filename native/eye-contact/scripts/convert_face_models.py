#!/usr/bin/env python3
"""Rebuild cue's MediaPipe ONNX weights from Google's pinned task bundle.

Requires Python 3.12, tensorflow==2.19.0, tf2onnx==1.17.0, onnx==1.22.0.
Run from any directory. The shipped helper does not use this script.
"""

import hashlib
import io
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

import onnx
import tf2onnx

SOURCE = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
    "face_landmarker/float16/1/face_landmarker.task"
)
SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"
MODELS = Path(__file__).resolve().parents[1] / "models"


def main():
    with urlopen(SOURCE, timeout=60) as response:
        bundle = response.read(4_000_000)
    if hashlib.sha256(bundle).hexdigest() != SHA256:
        raise ValueError("MediaPipe bundle SHA-256 does not match the pinned release")

    with ZipFile(io.BytesIO(bundle)) as archive, TemporaryDirectory(dir=MODELS) as temporary:
        work = Path(temporary)
        for stem in ("face_detector", "face_landmarks_detector"):
            tflite = work / f"{stem}.tflite"
            tflite.write_bytes(archive.read(tflite.name))
            model, _ = tf2onnx.convert.from_tflite(str(tflite), opset=17)
            if stem == "face_landmarks_detector":
                # Identity_1 is the second TFLite output, a face-presence logit.
                original = "Identity_1"
                output = next(value for value in model.graph.output if value.name == original)
                output.name = "presence"
                for node in model.graph.node:
                    for ports in (node.input, node.output):
                        for i, name in enumerate(ports):
                            if name == original:
                                ports[i] = "presence"
            model.doc_string = "Google MediaPipe model, Apache-2.0. Converted from TFLite for cue."
            onnx.checker.check_model(model)
            data = model.SerializeToString(deterministic=True)
            if len(data) >= 10_000_000:
                raise ValueError(f"{stem} exceeds the checked-in model size limit")
            destination = MODELS / f"{stem}.onnx"
            staged = work / destination.name
            staged.write_bytes(data)
            staged.replace(destination)
            print(hashlib.sha256(data).hexdigest(), destination.name)


if __name__ == "__main__":
    main()
