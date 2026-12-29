"""One controlling terminal per interactive native shell, owned by its browser session."""
import asyncio
import errno
import fcntl
import os
import re
import struct
import sys
import termios

_active = {}
MAX_INPUT_WAIT = 600
# A PTY has no portable "waiting for a reply" signal. Only grant extra
# time for a visible, unterminated prompt, never silence alone.
# Keep unterminated prompt forms aligned with shellPromptHint in ui/app.js.
_PROMPT = re.compile(
    r"(?:[:?>]|[\[(]\s*y(?:es)?\s*/\s*n(?:o)?\s*[\])]"
    r"|\b(?:press|hit)\s+(?:the\s+)?[<\[]?(?:enter|return)[>\]]?(?: key)?(?: to continue)?[.:…]*"
    r"|\b(?:select|choose|option|choice|enter)\b.*?\b[0-9]\s*[-–]\s*[0-9]\b[)\]]?"
    r"|\b(?:password|passphrase|secret|token|pin|passcode|otp|verification code)\b.*[)\]])\s*$",
    re.IGNORECASE,
)
_ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")


# uvloop invokes preexec_fn before redirecting stdin. Claim the controlling
# terminal after stdio setup, then replace the helper so the PID stays stable.
_EXEC_WITH_TTY = """
import fcntl, os, sys, termios
fcntl.ioctl(0, termios.TIOCSCTTY, 0)
os.execvp(sys.argv[1], sys.argv[1:])
"""


class Terminal:
    def __init__(self, msg_id, owner):
        self.key = (msg_id, owner)
        self.fd = None
        self._waiting_since = None
        self._reader = None
        self._tail = b""
        self.paused = 0.0
        self.interrupted = False

    def observe(self, chunk):
        self._tail = (self._tail + chunk)[-512:].rsplit(b"\n", 1)[-1]
        line = _ANSI.sub(b"", self._tail).rsplit(b"\r", 1)[-1].decode("utf-8", errors="replace")
        if self.paused < MAX_INPUT_WAIT and _PROMPT.search(line):
            self._waiting_since = asyncio.get_running_loop().time()

    def resume(self):
        if self._waiting_since is not None:
            elapsed = asyncio.get_running_loop().time() - self._waiting_since
            self.paused = min(MAX_INPUT_WAIT, self.paused + elapsed)
            self._waiting_since = None

    def allowance(self):
        return MAX_INPUT_WAIT if self._waiting_since is not None else self.paused

    def replied(self):
        self.resume()
        self._tail = b""
        # Recompute the read timeout even if the program produces no output.
        if self._reader is not None and not self._reader.done():
            self._reader.set_result(False)

    async def start(self, *argv, cwd, env):
        master, slave = os.openpty()
        try:
            os.set_blocking(master, False)
            attrs = termios.tcgetattr(slave)
            attrs[1] &= ~termios.ONLCR
            attrs[3] &= ~(termios.ECHO | termios.ECHONL)
            termios.tcsetattr(slave, termios.TCSANOW, attrs)
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
            proc = await asyncio.create_subprocess_exec(
                sys.executable, "-I", "-S", "-c", _EXEC_WITH_TTY, *argv,
                cwd=cwd, env=env, stdin=slave, stdout=slave, stderr=slave,
                start_new_session=True)
        except BaseException:
            os.close(master)
            raise
        finally:
            os.close(slave)
        self.fd = master
        _active[self.key] = self
        return proc

    async def read(self, size, *, allowance=None):
        loop = asyncio.get_running_loop()
        # Input may arrive between calculating the deadline and registering
        # the reader. Never wait on the old extended deadline in that case.
        while allowance is None or allowance == self.allowance():
            try:
                return os.read(self.fd, size)
            except BlockingIOError:
                ready = self._reader = loop.create_future()
                def wake():
                    if not ready.done():
                        ready.set_result(True)
                loop.add_reader(self.fd, wake)
                try:
                    if not await ready:
                        return None
                finally:
                    self._reader = None
                    loop.remove_reader(self.fd)
            except OSError as exc:
                if exc.errno == errno.EIO:  # Linux PTY slave closed
                    return b""
                raise
        return None

    def close(self):
        if self.fd is None:
            return
        if _active.get(self.key) is self:
            del _active[self.key]
        os.close(self.fd)
        self.fd = None


def send(msg_id, owner, data):
    terminal = _active.get((msg_id, owner))
    if not terminal or not owner:
        return False
    try:
        # A program may have restored echo between prompts.
        if data not in (b'\x03', b'\x04'):
            attrs = termios.tcgetattr(terminal.fd)
            attrs[3] &= ~(termios.ECHO | termios.ECHONL)
            termios.tcsetattr(terminal.fd, termios.TCSANOW, attrs)
        if os.write(terminal.fd, data) != len(data):
            return False
        if data == b'\x03':
            terminal.interrupted = True
        terminal.replied()
        return True
    except (OSError, termios.error):
        return False


class ShellText:
    """Decode a shell stream for chat, keeping partial UTF-8 and ANSI state."""

    def __init__(self):
        import codecs
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.state = "text"

    def feed(self, data=b"", *, final=False):
        output = []
        for char in self.decoder.decode(data, final=final):
            if char in "\r\n":
                self.state = "text"
                output.append(char)
            elif self.state == "string":
                if char in "\x07\x9c":
                    self.state = "text"
                elif char == "\x1b":
                    self.state = "terminator"
            elif self.state == "terminator":
                self.state = "text" if char == "\\" else "string"
            elif char == "\x1b":
                self.state = "escape"
            elif char == "\x9b" or (self.state == "escape" and char == "["):
                self.state = "csi"
            elif char in "\x90\x98\x9d\x9e\x9f" or (self.state == "escape" and char in "]PX^_"):
                self.state = "string"
            elif self.state == "escape":
                if not " " <= char <= "/":
                    self.state = "text"
            elif self.state == "csi":
                if not " " <= char <= "?":
                    self.state = "text"
            elif char not in "\x07\x9c":
                output.append(char)
        return "".join(output)
