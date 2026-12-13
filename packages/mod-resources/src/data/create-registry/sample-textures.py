"""Measure alpha-weighted RGB for the actual static model UVs."""
import base64
import io
import json
import math
import sys

from PIL import Image


def image(encoded):
    return Image.open(io.BytesIO(base64.b64decode(encoded))).convert("RGBA")


def rgb(samples, top):
    weighted = [0, 0, 0]
    weight = 0
    opaque = True
    for face in samples:
        if face["top"] != top:
            continue
        texture = images[face["texture"]]
        width = texture.width
        u1, v1, u2, v2 = face["bounds"]
        # Model UVs reference the first square frame of an animated texture.
        rectangle = (math.floor(u1 * width), math.floor(v1 * width),
                     math.ceil(u2 * width), math.ceil(v2 * width))
        pixels = list(texture.crop(rectangle).getdata())
        if not pixels:
            continue
        for r, g, b, alpha in pixels:
            factor = face["size"] * alpha / (len(pixels) * 255)
            weight += factor
            opaque &= alpha == 255
            for channel, value in enumerate((r, g, b)):
                weighted[channel] += value * factor
    if not weight:
        return None, False
    return "#" + "".join(f"{round(value / weight):02x}" for value in weighted), opaque


source = json.load(sys.stdin)
images = [image(encoded) for encoded in source["textures"]]
output = {}
for block, info in source["examples"].items():
    tone, opaque_side = rgb(info["faces"], False)
    top_tone, opaque_top = rgb(info["faces"], True)
    if tone is None and top_tone is None:
        continue
    output[block] = dict()
    if tone:
        output[block]["tone"] = tone
    if top_tone:
        output[block]["topTone"] = top_tone
    if info["full"] and opaque_side and opaque_top:
        output[block]["full"] = True
json.dump(output, sys.stdout, ensure_ascii=False)
