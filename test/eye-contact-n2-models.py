"""Writes two model folders for eye-contact-n2.test.js: the tracked models with eye_draw.onnx replaced by
a tiny graph with the same names, once with the batch fixed at 1 (must be refused) and once free.

usage: python3 eye-contact-n2-models.py <tracked models folder> <output folder>
"""
import os
import shutil
import sys

import onnx
from onnx import TensorProto, helper

source, out = sys.argv[1], sys.argv[2]
for name, n in (("fixed", 1), ("free", "N")):
    folder = os.path.join(out, name)
    shutil.copytree(source, folder, dirs_exist_ok=True)
    value = lambda label, shape: helper.make_tensor_value_info(label, TensorProto.FLOAT, [n, *shape])
    graph = helper.make_graph(
        [
            helper.make_node("Identity", ["eye_rgb"], ["out_rgb"]),
            helper.make_node("ReduceMean", ["eye_rgb"], ["grey"], axes=[1], keepdims=1),
            helper.make_node("Mul", ["grey", "zero"], ["edit_mask"]),
        ],
        "eye_draw",
        [value("eye_rgb", [3, 96, 192]), value("head_pose", [2]), value("strength", [1])],
        [value("out_rgb", [3, 96, 192]), value("edit_mask", [1, 96, 192])],
        [helper.make_tensor("zero", TensorProto.FLOAT, [], [0.0])],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    onnx.checker.check_model(model)
    onnx.save(model, os.path.join(folder, "eye_draw.onnx"))
