"""Draw the reference geometry from numeric guides. Python 3 and Pillow 11.3.0."""
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent


def landscape(size):
    image = Image.new("RGB", size, "#e5f1ee")
    art = ImageDraw.Draw(image)
    w, h = size
    art.polygon([(0, h * .65), (w * .24, h * .38), (w * .43, h * .58),
                 (w * .72, h * .31), (w, h * .56), (w, h), (0, h)], fill="#a9c2ba")
    art.rectangle((0, h * .76, w, h), fill="#bbc8b6")
    return image, art


def hall():
    image, art = landscape((700, 393))
    art.polygon([(86, 309), (491, 309), (562, 344), (141, 344)], fill="#98ab9e")
    art.rectangle((100, 193, 483, 304), fill="#cf9e7b")
    art.polygon([(88, 195), (121, 158), (466, 158), (501, 195)], fill="#425f64")
    for x in range(113, 466, 34):
        for y in [208, 255]:
            art.rectangle((x, y, x+18, y+31), fill="#ece0c2")
            art.rectangle((x+3, y+3, x+15, y+29), fill="#486367")
            art.line((x+3, y+15, x+15, y+15), fill="#c8b89e", width=2)
    art.rectangle((155, 141, 220, 304), fill="#ce9470")
    art.polygon([(147, 144), (187, 105), (229, 144)], fill="#3c575e")
    for x in [166, 190]:
        art.rounded_rectangle((x, 162, x+15, 204), radius=7, fill="#3b565c")
    art.rectangle((155, 216, 220, 222), fill="#ebd6ad")
    art.rectangle((251, 207, 342, 304), fill="#b08064")
    art.rounded_rectangle((281, 236, 311, 304), radius=14, fill="#354b4d")
    for x in [250, 331]:
        art.rectangle((x-3, 193, x+12, 201), fill="#f1ddba")
        art.rectangle((x, 202, x+9, 298), fill="#e6caa4")
        art.rectangle((x-3, 298, x+12, 304), fill="#f1ddba")
    art.polygon([(231, 194), (294, 153), (359, 194)], fill="#3f6066")
    art.polygon([(242, 193), (294, 160), (348, 193)], fill="#d5ad88")
    for step in range(5):
        art.rectangle((257-step*2, 304+step*5, 331+step*2, 308+step*5), fill="#d9ccb0")
        art.line((257-step*2, 308+step*5, 331+step*2, 308+step*5), fill="#9b957e")
    return image


def pavilion():
    image, art = landscape((600, 450))
    art.polygon([(94, 284), (282, 284), (352, 309), (181, 337), (86, 307)], fill="#91a298")
    art.polygon([(98, 280), (175, 266), (309, 266), (343, 282), (282, 300), (137, 300)], fill="#dccaac")
    art.polygon([(98, 280), (137, 300), (282, 300), (343, 282), (343, 291),
                 (283, 310), (137, 310), (98, 289)], fill="#af987e")
    for index in range(5):
        art.polygon([(122-index*6, 290+index*5), (154-index*6, 303+index*5),
                     (148-index*6, 307+index*5), (117-index*6, 295+index*5)], fill="#d9c6a6")
    for x, base in [(187, 275), (213, 270), (258, 270), (285, 275),
                    (162, 286), (304, 286), (193, 296), (273, 296)]:
        art.rectangle((x, 219, x+6, base), fill="#89543e")
        art.rectangle((x-2, base-4, x+8, base), fill="#c4ad92")
    roof = [(142, 218), (175, 210), (205, 189), (235, 153), (266, 189), (296, 210), (329, 218)]
    art.polygon(roof + [(296, 231), (176, 231)], fill="#3d5d61")
    for eave in [(142, 218), (176, 231), (296, 231), (329, 218)]:
        art.line([(235, 154), eave], fill="#668281", width=3)
    art.ellipse((231, 147, 239, 155), fill="#bf975b")
    return image


if __name__ == "__main__":
    front = hall()
    front.save(HERE / "ref-front.png")
    pavilion().save(HERE / "ref-114.png")
    front.resize((240, 134), Image.Resampling.LANCZOS).save(
        HERE.parents[4] / "apps/studio/src/assets/workflow-reference-example.png"
    )
