---
status: accepted
date: 2026-12-29
updated: 2027-01-02
---
# 0067 Desktop access

The initial read-only implementation streamed JPEGs from ScreenCaptureKit.
It could show blank app windows and could not handle remote input. Desktop
now uses macOS Screen Sharing for a single shared desktop. See the
[setup and migration instructions](../../README.md#mac-screen-sharing).

## Access boundary

Desktop is available on macOS unless `server.desktop_control: false` is set.
Linux requires explicit `server.desktop_control: true` and a user-managed
[virtual desktop](../../README.md#linux-desktop-and-headed-playwright).
Local agents inherit display `:1` so headed tests can run before a viewer
connects. Linux uses the full framebuffer without Core Graphics discovery.
Both platforms need a local VNC server. A failed connection to it returns close
code 4503 so the viewer can explain how to enable Screen Sharing.
The direct realtime handshake advertises availability. The binary WebSocket
at `/ws/desktop/vnc` independently requires a paired browser and matching
origin. It rejects query parameters and only connects to loopback (macOS port 5900, Linux port 5901).
Each viewer gets a separate TCP connection. Session revocation is checked
every second, including while detached. With the squid-vnc-v1 WebSocket
subprotocol, the server retains the Mac connection for up to 30 minutes
after transport loss. The surviving decoder presents an in-memory token and
received chunk count over the same paired session. The bridge replays only
missing server bytes and caps outstanding data at 64 chunks (4 MiB).
A fresh viewer can reclaim the most recently detached connection owned by
its paired session. Detaching replaces any older detached connection for
that pairing. Explicit disconnect also clears that pairing’s detached
connection. Other active viewers are never displaced. The browser reports
the byte offset and dimensions at each complete RFB message. The bridge
retains the unfinished suffix separately from transport acknowledgements.
Above 32 MiB it disables reload recovery until the next complete boundary.
On reload it rotates the token and sends a synthetic ServerInit followed by
that suffix. The viewer requests a full repaint. Hextile, RRE and Raw allow
a fresh decoder to start without compression history, at a potential cost
in bandwidth. The server does not decode pixels or store Mac passwords.

Explicit disconnect, revocation and Mac EOF terminate the stream. Frames
and credentials stay out of chat history and relay traffic.

The Mac authenticates the user and determines the desktop available to
them. The view-only toggle prevents accidental input in the UI. It is
not an authorization boundary. A paired client can speak RFB directly.
Use HTTPS remotely and restrict the Mac’s own Screen Sharing service.

## Client and maintenance

Load the unmodified JavaScript dependency graph of `@novnc/novnc@1.7.0`
only when opening Desktop. Keep the unminified modules, authors, license
texts and pako notices together in the versioned UI vendor directory.
On upgrades, check package integrity, update the dynamic import and shell
cache version, then test Mac authentication, session revocation, touch
input, pinning and reconnects. Check locked-session behavior separately
from sleep and pre-boot disk authentication.
