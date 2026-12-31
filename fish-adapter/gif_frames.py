# Extract up to N evenly-spaced frames from an animated image (GIF/WebP) as RGB PNG files.
# Invoked via: python -I gif_frames.py <src_path> <out_dir> <max_frames>
# Prints a single JSON object to stdout: {"frames": [abs_png_path, ...], "n_frames": total_frames}
import json
import os
import sys

from PIL import Image


def main():
    src = sys.argv[1]
    out_dir = sys.argv[2]
    max_frames = max(1, min(int(sys.argv[3]), 4))
    os.makedirs(out_dir, exist_ok=True)
    im = Image.open(src)
    n = int(getattr(im, "n_frames", 1) or 1)
    if n > 1 and max_frames > 1:
        idxs = sorted(set(round(i * (n - 1) / (max_frames - 1)) for i in range(max_frames)))
    else:
        idxs = [0]
    resampling = getattr(getattr(Image, "Resampling", Image), "LANCZOS", 1)
    files = []
    for i, idx in enumerate(idxs):
        im.seek(idx)
        fr = im.convert("RGBA")
        w, h = fr.size
        if w > 480:
            fr = fr.resize((480, max(1, round(h * 480 / w))), resampling)
        bg = Image.new("RGB", fr.size, (255, 255, 255))
        bg.paste(fr, mask=fr.split()[3])
        p = os.path.join(out_dir, "frame-%d.png" % i)
        bg.save(p, "PNG")
        files.append(p)
    sys.stdout.write(json.dumps({"frames": files, "n_frames": n}))


if __name__ == "__main__":
    main()
