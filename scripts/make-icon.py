#!/usr/bin/env python3
"""Generate the app icon (256x256 PNG): two overlapping documents on a blue tile. No dependencies."""
import struct, sys, zlib

N = 256
BG = (37, 99, 235, 255)
WHITE = (255, 255, 255, 255)
LINE = (147, 197, 253, 255)
ORANGE = (251, 146, 60, 255)

def rounded(x, y, x0, y0, x1, y1, r):
    if not (x0 <= x < x1 and y0 <= y < y1):
        return False
    cx = min(max(x, x0 + r), x1 - 1 - r)
    cy = min(max(y, y0 + r), y1 - 1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r

def pixel(x, y):
    if not rounded(x, y, 8, 8, 248, 248, 44):
        return (0, 0, 0, 0)
    c = BG
    # back document
    if rounded(x, y, 52, 40, 156, 176, 10):
        c = (219, 234, 254, 255)
    # front document
    if rounded(x, y, 100, 80, 204, 216, 10):
        c = WHITE
        for i, w in enumerate((80, 64, 80, 48)):
            ly = 112 + i * 22
            if ly <= y < ly + 8 and 116 <= x < 116 + w:
                c = ORANGE if i == 1 else LINE
    return c

rows = []
for y in range(N):
    row = bytearray([0])
    for x in range(N):
        row.extend(pixel(x, y))
    rows.append(bytes(row))
raw = b''.join(rows)

def chunk(t, d):
    return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xFFFFFFFF)

png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', N, N, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
open(sys.argv[1], 'wb').write(png)
