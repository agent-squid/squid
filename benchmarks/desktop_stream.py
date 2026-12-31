"""Run with python -m benchmarks.desktop_stream. No login or screen capture needed.

Replay deterministic 32-bit RFB rectangles using the installed Uvicorn SansIO
DEFLATE settings. Model a FIFO link overlapping compression with transmission.
Results exclude Mac capture, browser paint, TCP/TLS overhead and packet loss.
"""
import argparse
import math
import random
import struct
import time

from websockets.extensions.permessage_deflate import PerMessageDeflate
from websockets.frames import Frame, Opcode

from agent.desktop_scale import DesktopScale


def workload():
    rng = random.Random(42)
    w, h = 1405, 790
    # Text-like blocks, flat backgrounds and a noisy image panel.
    rows = []
    for y in range(h + 256):
        line = bytearray(b'\xf6\xf6\xf6\0' * w)
        for x in range(12, 1040, 12):
            if y % 25 < 14 and rng.randrange(4):
                line[x*4:x*4+28] = b'\x33\x44\x55\0' * 7
        if 60 <= y < 300:
            line[-1200:] = rng.randbytes(1200)
            line[-1197::4] = bytes(300)
        rows.append(bytes(line))

    def update(width, height, top):
        header = struct.pack(">BBHHHHHi", 0, 0, 1, 0, 0, width, height, 0)
        return header + b''.join(row[:4*width] for row in rows[top:top+height])

    return {'refresh': [update(w, h, 0)],
            'click': [update(180, 48, y) for y in range(0, 80, 10)],
            'scroll': [update(w, 360, y) for y in range(0, 256, 32)]}


def replay(data, step, level):
    scaler = DesktopScale()
    scaler.factor = step
    encoder = PerMessageDeflate(False, False, 12, 12, {'memLevel': 5, 'level': level})
    for kind, frames in data.items():
        for frame in frames:
            chunks = []
            start = time.perf_counter()
            cpu = time.thread_time()
            for i in range(0, len(frame), 65536):
                part = frame[i:i+65536]
                if step > 1:
                    part = scaler.feed(part)
                if part:
                    size = len(encoder.encode(Frame(Opcode.BINARY, part)).data)
                    chunks.append((time.perf_counter() - start, size))
            yield kind, time.thread_time() - cpu, chunks


def delivery(chunks, mbps, rtt):
    end = 0
    for ready, size in chunks:
        end = max(ready, end) + size * 8 / (mbps * 1e6)
    return rtt + 1000 * end


def pair(values):
    ordered = sorted(values)
    return '/'.join(f'{ordered[math.ceil(len(ordered)*p)-1]:.2f}' for p in (.5, .95))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', type=int, default=20)
    parser.add_argument('--mbps', type=float, nargs='+', default=[5, 20, 100])
    parser.add_argument('--rtt', type=float, default=50, help='round trip in ms')
    parser.add_argument('--step', type=int, choices=[2, 3, 4], default=2)
    args = parser.parse_args()
    if args.runs < 1 or min(args.mbps) <= 0 or args.rtt < 0:
        parser.error('use positive runs and rates, and nonnegative RTT')
    data = workload()
    modes = [('native/default', 1, -1), ('native/fast', 1, 1),
             ('scaled/default', args.step, -1), ('scaled/fast', args.step, 1)]
    results = {name: {k: [] for k in data} for name, *_ in modes}
    for run in range(args.runs + 1):
        for name, step, level in modes:
            for kind, cpu, chunks in replay(data, step, level):
                if run:  # discard warm-up
                    results[name][kind].append((cpu, chunks))
        modes.append(modes.pop(0))
    print(f'p50/p95, {args.runs} runs, scale 1/{args.step}, RTT {args.rtt} ms')
    print('mode workload kB CPU_ms', *(f'{m}Mbps_ms' for m in args.mbps), 'scroll_fps_at_each_rate')
    for name, groups in results.items():
        for kind, samples in groups.items():
            times = [[delivery(c, m, args.rtt) for _, c in samples] for m in args.mbps]
            # One outstanding request at a time, as in the viewer's polling loop.
            fps = []
            if kind == 'scroll':
                count = len(data[kind])
                for series in times:
                    fps.append(pair(1000 * count / sum(series[i:i+count])
                                    for i in range(0, len(series), count)))
            print(name, kind, pair(sum(n for _, n in c)/1000 for _, c in samples),
                  pair(cpu*1000 for cpu, _ in samples), *(pair(t) for t in times),
                  *fps)


if __name__ == '__main__':
    main()
