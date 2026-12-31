"""Stream 32-bit RFB Raw rows at reduced density without changing desktop coordinates."""

import struct


class DesktopScale:
    def __init__(self):
        self.factor = 1
        self.buffer = bytearray()
        self.rectangles = self.remaining = self.stride = self.row = 0
        self.step = 1

    def feed(self, data):
        # Only activated after ServerInit. Buffer at most a partial source row,
        # never an entire desktop. Freeze the sampling step per rectangle.
        buf = self.buffer
        buf.extend(data)
        out = bytearray()
        pos = 0
        while pos < len(buf):
            available = len(buf) - pos
            if self.remaining:
                if self.step > 1:
                    if available < self.stride:
                        break
                    n = self.stride
                    if self.row % self.step == 0:
                        pixels = memoryview(buf)[pos:pos+n].cast("I")
                        out.extend(pixels[::self.step].tobytes())
                        del pixels
                    self.row += 1
                else:
                    n = min(self.remaining, available)
                    out.extend(buf[pos:pos+n])
                self.remaining -= n
                pos += n
                continue

            if self.rectangles:
                if available < 12:
                    break
                _, _, w, h, codec = struct.unpack_from(">HHHHi", buf, pos)
                self.rectangles -= 1
                self.step = 1
                if codec == 0:
                    self.stride = 4 * w
                    self.remaining = self.stride * h
                    self.row = 0
                    if min(w, h) >= 16 and self.factor > 1:
                        self.step = self.factor
                        # Private viewer encoding. Never sent to the Mac.
                        struct.pack_into(">I", buf, pos + 8, 0x53514400 + self.step)
                elif codec == -239:  # cursor pixels and 1-bit mask
                    self.remaining = (4 * w + (w + 7) // 8) * h
                elif codec == -224:  # LastRect
                    self.rectangles = 0
                elif codec != -223:  # DesktopSize has no payload
                    self.remaining = float("inf")  # fall back to transparent forwarding
                n = 12
            else:
                kind = buf[pos]
                n = {0: 4, 1: 6, 2: 1, 3: 8}.get(kind, 1)
                if available < n:
                    break
                self.step = 1
                if kind == 0:
                    self.rectangles = struct.unpack_from(">H", buf, pos + 2)[0]
                elif kind == 1:
                    self.remaining = 6 * struct.unpack_from(">H", buf, pos + 4)[0]
                elif kind == 3:
                    self.remaining = abs(struct.unpack_from(">i", buf, pos + 4)[0])
                elif kind != 2:
                    self.remaining = float("inf")
            out.extend(buf[pos:pos+n])
            pos += n
        del buf[:pos]
        return bytes(out)
