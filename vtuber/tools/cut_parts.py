"""Cut the source illustration into rig layers for the web VTuber rig.

Run:  python3 vtuber/tools/cut_parts.py
Needs: pillow, numpy, opencv-python-headless

Writes vtuber/parts/<layer>.png (each cropped to its bounding box) and
vtuber/parts/rig.json (layer offsets plus pivots, eyes and mouth in source
pixel coordinates). Everything the rig hides behind a moving part (the body
behind the arms, the neck under the head, the tail behind the paw) is
painted in here so no holes open up when parts move.
"""
import json
import os

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "parts")
SRC = os.path.join(HERE, "source.png")

im = np.array(Image.open(SRC).convert("RGBA"))
H, W = im.shape[:2]
alpha = im[..., 3]
FUR = (46, 43, 46)  # dark fur tone used where nothing else is known
OUTLINE = (22, 20, 22)


def poly_mask(points, feather=0):
    m = Image.new("L", (W, H), 0)
    ImageDraw.Draw(m).polygon(points, fill=255)
    if feather:
        m = m.filter(ImageFilter.GaussianBlur(feather))
    return np.array(m)


# ---- region outlines (source pixel coordinates) ------------------------------
# Head: everything above the chin cut, whiskers and ears included.
HEAD = [(0, 0), (W, 0), (W, 880), (1275, 880), (1195, 925), (1115, 938),
        (1030, 915), (872, 918), (715, 915), (635, 938), (555, 925), (470, 880),
        (0, 880)]
ARM_L = [(700, 905), (630, 930), (540, 1010), (300, 1380), (300, 1600),
         (500, 1600), (585, 1470), (615, 1395), (640, 1315), (668, 1180),
         (690, 1040)]
ARM_R = [(1040, 905), (1110, 905), (1236, 1040), (1238, 1120), (1246, 1160),
         (1262, 1200), (1278, 1240), (1292, 1280), (1302, 1315), (1325, 1350),
         (1352, 1368), (1373, 1390), (1381, 1420), (1379, 1450), (1367, 1478),
         (1346, 1500), (1312, 1516), (1285, 1530), (1250, 1526), (1200, 1482), (1185, 1440), (1165, 1400),
         (1140, 1360), (1120, 1320), (1080, 1200), (1055, 1040)]
TAIL = [(1260, 960), (1400, 900), (1560, 930), (1560, 1120), (1450, 1220),
        (1450, 1570), (1340, 1690), (1230, 1740), (1166, 1740), (1166, 1560),
        (1200, 1540), (1250, 1528), (1300, 1315), (1292, 1280), (1278, 1240),
        (1262, 1200), (1246, 1160), (1238, 1120), (1236, 1040)]
# Where the body continues underneath each arm, and the neck under the head.
BODY_UNDER_ARM_L = [(655, 940), (900, 940), (900, 1600), (600, 1600), (640, 1320)]
BODY_UNDER_ARM_R = [(1090, 940), (850, 940), (850, 1600), (1150, 1600), (1110, 1340)]
TAIL_UNDER_PAW = [(1300, 1310), (1350, 1330), (1412, 1380), (1418, 1545), (1290, 1545)]
NECK = [(700, 790), (1045, 790), (1080, 870), (1085, 945), (660, 945), (665, 870)]
# Gap between the right arm and the body: only stray outline fringe lives here.
GAP_R = [(1172, 1150), (1500, 1150), (1500, 1600), (1172, 1600)]

head_m = poly_mask(HEAD, feather=5)
arm_l_m = poly_mask(ARM_L, feather=2)
arm_r_m = poly_mask(ARM_R, feather=2)
tail_m = poly_mask(TAIL, feather=2)

rgb = im[..., :3].copy()
# The source has a light fringe left over from background removal; pull edge
# pixels toward the darkest nearby colour so the outline stays dark on any bg.
lum = rgb.astype(np.float32).mean(axis=2)
dark = ((alpha == 255) & (lum < 70)).astype(np.uint8)
near_dark = cv2.dilate(dark, np.ones((5, 5), np.uint8)) > 0
fringe = (alpha < 250) & (alpha > 0) & near_dark
rgb[fringe] = cv2.erode(rgb, np.ones((5, 5), np.uint8))[fringe]
rgb[alpha < 20] = FUR  # so inpainting never pulls in the background


def grow(mask_bool, px=4):
    k = np.ones((2 * px + 1, 2 * px + 1), np.uint8)
    return cv2.dilate(mask_bool.astype(np.uint8), k) > 0


def inpaint(base_rgb, known_alpha, fill_mask, radius=9):
    """Fill fill_mask from the surrounding opaque pixels of base_rgb."""
    img = base_rgb.copy()
    img[known_alpha < 128] = FUR
    return cv2.inpaint(img, (fill_mask > 0).astype(np.uint8) * 255, radius,
                       cv2.INPAINT_TELEA)


def layer(rgb_img, a):
    return np.dstack([rgb_img, a.clip(0, 255).astype(np.uint8)])


f = lambda m: m.astype(np.float32) / 255.0

# ---- arms and head: original pixels -------------------------------------------
arm_l = layer(rgb, alpha * f(arm_l_m))
arm_r = layer(rgb, alpha * f(arm_r_m))
head = layer(rgb, alpha * f(head_m))

# ---- tail: original pixels plus what the paw hides ----------------------------
# Layers behind a cut stay solid under the front layer's soft edge, so the
# two never add up to a see-through seam.
def core(points, px=3):
    return 1 - grow(poly_mask(points) == 0, px).astype(np.float32)


tail_only = f(tail_m) * (1 - f(arm_r_m))
tail_a = alpha * grow(poly_mask(TAIL) > 0, 3) * (1 - core(ARM_R))
paw_hole = (poly_mask(TAIL_UNDER_PAW) > 0) & grow(poly_mask(ARM_R) > 0)
tail_rgb = inpaint(rgb, tail_a, paw_hole)
tail_a = np.where(paw_hole, 255, tail_a)
tail = layer(tail_rgb, tail_a)

# ---- body: everything else, with the hidden areas painted in ------------------
hard_head = poly_mask(HEAD) > 0
body_a = alpha * (1 - core(ARM_L)) * (1 - core(ARM_R)) * (1 - tail_only)
body_a = np.where(hard_head, 0, body_a)
body_a = np.where(poly_mask(GAP_R) > 0, 0, body_a)
fill = np.zeros((H, W), bool)
fill |= (poly_mask(BODY_UNDER_ARM_L) > 0) & grow(poly_mask(ARM_L) > 0)
fill |= (poly_mask(BODY_UNDER_ARM_R) > 0) & grow(poly_mask(ARM_R) > 0)
neck = poly_mask(NECK) > 0
fill |= neck & hard_head
fill |= neck & (alpha > 0)
body_rgb = inpaint(rgb, np.where(fill, 0, body_a), fill, radius=15)
body_a = np.where(fill, 255, body_a)
# Soften the neck's top edge so it never reads as a hard shape.
neck_soft = np.array(Image.fromarray((neck * 255).astype(np.uint8)).filter(
    ImageFilter.GaussianBlur(10)))
body_a = np.where(neck & ~(alpha > 0) | (neck & hard_head), np.minimum(body_a, neck_soft), body_a)
# Draw the body's own edge line where it used to be hidden under each arm.
body_img = Image.fromarray(layer(body_rgb, body_a))
d = ImageDraw.Draw(body_img)
d.line([(660, 1000), (650, 1150), (641, 1318)], fill=OUTLINE + (255,), width=6)
d.line([(1088, 1000), (1098, 1150), (1110, 1335)], fill=OUTLINE + (255,), width=6)
body = np.array(body_img)

# ---- export --------------------------------------------------------------------
rig = {"width": W, "height": H, "layers": []}
os.makedirs(OUT, exist_ok=True)
for name, arr in [("tail", tail), ("body", body), ("arm_l", arm_l),
                  ("arm_r", arm_r), ("head", head)]:
    ys, xs = np.nonzero(arr[..., 3] > 2)
    x0, y0 = max(xs.min() - 4, 0), max(ys.min() - 4, 0)
    x1, y1 = min(xs.max() + 5, W), min(ys.max() + 5, H)
    arr = arr.copy()
    arr[arr[..., 3] <= 2] = 0
    Image.fromarray(arr[y0:y1, x0:x1]).save(os.path.join(OUT, name + ".png"), optimize=True)
    rig["layers"].append({"name": name, "file": name + ".png", "x": int(x0), "y": int(y0),
                          "w": int(x1 - x0), "h": int(y1 - y0)})

rig.update({
    "pivots": {"neck": [872, 905], "hips": [872, 1880], "shoulder_l": [672, 1010],
               "shoulder_r": [1072, 1010], "tail": [1180, 1650], "face": [872, 690]},
    "eyes": [{"cx": 737, "cy": 676, "rx": 70, "ry": 64},
             {"cx": 1008, "cy": 674, "rx": 70, "ry": 63}],
    "mouth": {"cx": 872, "cy": 826, "w": 56, "h": 46},
    "fur": [round(c / 255, 3) for c in (58, 55, 59)],
})
with open(os.path.join(OUT, "rig.json"), "w") as fh:
    json.dump(rig, fh, indent=1)
print(json.dumps(rig["layers"], indent=1))
