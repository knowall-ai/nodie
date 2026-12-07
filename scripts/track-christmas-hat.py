#!/usr/bin/env python3
"""Measure how the top of Nodie's head moves in each bundled idle clip, for the Christmas hat.

The hat (assets/christmas/hat.webp) is a separate layer above the face; it follows
the idle glances and tilt using this track instead of re-rendering any video. Phase correlation of
two upper-hair patches against the neutral portrait gives a shift (in % of the avatar width) and a
roll (degrees, clockwise positive) per 25 fps frame. Paste the output into HEAD_TRACKS in
modules/theme-manager.js after re-rendering the idle clips. Needs numpy, Pillow and ffmpeg.
"""
import json, subprocess, sys
from pathlib import Path
import numpy as np
from PIL import Image

AVATARS = Path(__file__).resolve().parent.parent / 'assets' / 'avatars'
SIZE = 768  # the idle clips are encoded at 768x768
CLIPS = ['nodie-idle', 'nodie-idle-blink', 'nodie-look-left', 'nodie-look-right', 'nodie-head-tilt']
LEFT, RIGHT = (slice(40, 200), slice(200, 360)), (slice(40, 200), slice(408, 568))
PATCH_GAP = 208  # pixels between the two patch centres


def frames(name):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(AVATARS / f'{name}.mp4'), '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, SIZE, SIZE).astype(np.float32)


def shift(a, b):
    """Sub-pixel (dx, dy) that moves patch a onto patch b."""
    window = np.outer(np.hanning(a.shape[0]), np.hanning(a.shape[1]))
    fa, fb = np.fft.fft2((a - a.mean()) * window), np.fft.fft2((b - b.mean()) * window)
    cross = fa * np.conj(fb)
    surface = np.fft.ifft2(cross / (np.abs(cross) + 1e-9)).real
    y, x = np.unravel_index(np.argmax(surface), surface.shape)

    def refine(peak, line):
        n = len(line); left, mid, right = line[(peak - 1) % n], line[peak], line[(peak + 1) % n]
        curve = left - 2 * mid + right
        value = peak + (0.5 * (left - right) / curve if curve else 0)
        return value - n if value > n / 2 else value
    return -refine(x, surface[y, :]), -refine(y, surface[:, x])


def main():
    reference = np.asarray(Image.open(AVATARS / 'nodie-default.png').convert('L').resize((SIZE, SIZE), Image.LANCZOS), dtype=np.float32)
    tracks = {}
    for name in CLIPS:
        track = []
        for frame in frames(name):
            lx, ly = shift(reference[LEFT], frame[LEFT]); rx, ry = shift(reference[RIGHT], frame[RIGHT])
            track.append([round((lx + rx) / 2 / SIZE * 100, 2), round((ly + ry) / 2 / SIZE * 100, 2), round(float(np.degrees(np.arctan2(ry - ly, PATCH_GAP))), 2)])
        # A clip whose head never moves (blink-only) needs no track.
        if any(abs(v) >= 0.05 for pose in track for v in pose): tracks[name] = track
    json.dump(tracks, sys.stdout, separators=(',', ':'))
    print()


if __name__ == '__main__':
    main()
