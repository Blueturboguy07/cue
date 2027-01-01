# Face models

The two ONNX files are conversions of Google MediaPipe's short-range BlazeFace
detector and Face Mesh V2. They retain Google's weights and have no runtime
download path. See the upstream [model cards](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker#models),
[MediaPipe license](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE)
and [model redistribution confirmation](https://github.com/google-ai-edge/mediapipe/issues/6446).
Both models are distributed under Apache-2.0. The license text is in [LICENSE](LICENSE).

Source for both models is Google's [Face Landmarker float16 v1 bundle](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task).
Its SHA-256 is `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`.

| File | Bundle member | Member SHA-256 | Converted SHA-256 |
| --- | --- | --- | --- |
| `face_detector.onnx` | `face_detector.tflite` | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` | `b77e1f071a3e0bb1cdeef86cba2ed0b1ebb4e26cd6785eb0d936d21ae4064ed8` |
| `face_landmarks_detector.onnx` | `face_landmarks_detector.tflite` | `c7d54204ce0448474c7f3fa9af494787c0965cbdd6f20fc72867e43046bd43d5` | `2edcda28964c6390ee427c1afe1bf9e09fb871b7f8a37aca97bf527eb184c826` |

[scripts/convert_face_models.py](../scripts/convert_face_models.py) checks the
bundle hash and converts to ONNX opset 17 with tf2onnx. The conversion expands
float16 weights to float32 and names the mesh presence output explicitly.
The checked-in models are each under 10 MB. The blendshape network and Face
Geometry metadata are unused by cue and are omitted from this distribution.

An optional `eye_warp.onnx` comes from cue's training workflow. Place it beside
the shipped models to select the learned eye correction.

The neutral forehead/chin depth slope used for pitch comes from vertices 10
and 152 of the Apache-2.0
[MediaPipe canonical face mesh](https://github.com/google-ai-edge/mediapipe/blob/master/mediapipe/modules/face_geometry/data/canonical_face_model.obj).

## Eye warp

`eye_warp.onnx` (SHA-256 `fc23521c7b51863cb07e073a4fcdfa71c14f6173937e92dc8e01df830aa0f451`) was trained for cue from
scratch on synthetic faces only: SFHQ-T2I images generated with FLUX.1-schnell, with eye direction changed by
LivePortrait (MIT) and by a 3D eye model. No photos or videos of real people were used for `eye_warp.onnx`. On 128 held-out synthetic
faces the remaining gaze error was 1.91 degrees, against 5.84 uncorrected and 3.95 for a plain iris shift. It is weaker
with strong lens glare, half-closed eyes and glances past about 12 degrees. It has no measured result on real people yet.

## Eye drawing

`eye_draw.onnx` (SHA-256 `731b490f166210bc0ce3e36e2f50f4757f398244445d9d572e6abad1c877b47d`), also from cue's training
workflow, draws the eyes instead of warping them. It takes both eyes of a face in one call (N = 2, row 0 the first eye,
row 1 the second) and mixes the two, so it must never be run one eye at a time. The file is optional: without it the warp
is used. The head pose it is given comes from the Procrustes basis (33 points) of MediaPipe's Face Geometry metadata,
copied into `crates/core/src/face_pose.rs` (Apache-2.0).

This version was trained further on video clips of real people. Each frame was paired with the eye-corrected
picture of the same frame made by another eye-contact app. The statement above that no photos or videos of real
people were used is about `eye_warp.onnx` only, not about this file.

`eye_draw_light.onnx` (SHA-256 `f30e94877666c8348e4929989375aca4026b7ba806a6978c895a89229584b9e7`) is a smaller
drawing model from the same workflow, with the same inputs and outputs. It draws when drawing runs on the processor
(docs/INVARIANTS.md, EC-40). It is a placeholder until a better trained one replaces it.
