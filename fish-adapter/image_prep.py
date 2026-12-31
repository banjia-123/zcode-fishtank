# Inbound image prep for vision models that only accept jpeg/png:
#   - animated image (GIF/WebP with >1 frame): extract 3 evenly-spaced frames -> RGB PNG (width <= 480)
#   - oversized still image (> max_bytes arg, default 3.5MB): downscale to width <= 1600 -> JPG (quality 82)
#   - normal small still image: no new files, kind="static"
# Usage: python -I image_prep.py <src_path> <out_dir> <base_name> <max_bytes>
# Prints JSON: {"kind": "animated"|"shrunk"|"static", "files": [abs_path, ...]}
import json
import os
import sys

from PIL import Image


def main():
    src = sys.argv[1]
    out_dir = sys.argv[2]
    base_name = sys.argv[3]
    max_bytes = int(sys.argv[4]) if len(sys.argv) > 4 else int(3.5 * 1024 * 1024)
    os.makedirs(out_dir, exist_ok=True)
    im = Image.open(src)
    n = int(getattr(im, "n_frames", 1) or 1)
    resampling = getattr(getattr(Image, "Resampling", Image), "LANCZOS", 1)
    files = []
    if n > 1:
        idxs = sorted(set(round(i * (n - 1) / 2) for i in range(3)))
        for i, idx in enumerate(idxs):
            im.seek(idx)
            fr = im.convert("RGBA")
            w, h = fr.size
            if w > 480:
                fr = fr.resize((480, max(1, round(h * 480 / w))), resampling)
            bg = Image.new("RGB", fr.size, (255, 255, 255))
            bg.paste(fr, mask=fr.split()[3])
            p = os.path.join(out_dir, "%s-f%d.png" % (base_name, i))
            bg.save(p, "PNG")
            files.append(p)
        sys.stdout.write(json.dumps({"kind": "animated", "files": files, "n_frames": n}))
        return
    if os.path.getsize(src) > max_bytes:
        fr = im.convert("RGB")
        w, h = fr.size
        if w > 1600:
            fr = fr.resize((1600, max(1, round(h * 1600 / w))), resampling)
        p = os.path.join(out_dir, "%s-small.jpg" % base_name)
        fr.save(p, "JPEG", quality=82)
        files.append(p)
        sys.stdout.write(json.dumps({"kind": "shrunk", "files": files}))
        return
    sys.stdout.write(json.dumps({"kind": "static", "files": []}))


if __name__ == "__main__":
    main()
