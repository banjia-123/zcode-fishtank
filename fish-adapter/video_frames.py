# Sample evenly-spaced frames from a local video file via PyAV -> JPEG frames.
# Usage: python -I video_frames.py <src_mp4> <out_dir> <base_name> <max_frames>
# Prints JSON to stdout: {"frames": [...], "durationSec": 1.23}
import json
import os
import sys

import av


def grab_at(container, sec):
    try:
        container.seek(int(max(0.0, sec) * 1_000_000))
    except Exception:
        pass
    for fr in container.decode(video=0):
        return fr
    return None


def main():
    src = sys.argv[1]
    out_dir = sys.argv[2]
    base_name = sys.argv[3]
    k = max(1, min(int(sys.argv[4]), 4))
    os.makedirs(out_dir, exist_ok=True)
    container = av.open(src)
    dur = float(container.duration or 0) / 1_000_000.0
    container.close()
    if dur <= 0:
        container = av.open(src)
        try:
            first = next(container.decode(video=0), None)
            fps = float(container.streams.video[0].average_rate or 25)
            dur = (first.pts * container.streams.video[0].time_base if first is not None and first.pts is not None else 1.0) * k / fps
        finally:
            container.close()
        if not dur or dur <= 0 or dur != dur:
            dur = 2.0
    fracs = [0.02] if k == 1 else [0.03 + (0.93 * i / (k - 1)) for i in range(k)]
    files = []
    container = av.open(src)
    try:
        for i, f in enumerate(fracs):
            img = grab_at(container, dur * f)
            if img is None:
                continue
            pil = img.to_image().convert("RGB")
            w, h = pil.size
            if w > 640:
                pil = pil.resize((640, max(1, round(h * 640 / w))))
            p = os.path.join(out_dir, "%s-vf%d.jpg" % (base_name, i))
            pil.save(p, "JPEG", quality=82)
            files.append(p)
    finally:
        container.close()
    if not files:
        raise RuntimeError("no frames decoded")
    sys.stdout.write(json.dumps({"frames": files, "durationSec": round(dur, 2)}))


if __name__ == "__main__":
    main()
