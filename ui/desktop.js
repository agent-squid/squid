'use strict';

function desktopGestures(stage, pan, screen, reset, aspect, changed, aim) {
  const points = new Map();
  let width = 0, height = 0, zoom = 1, x = 0, y = 0;
  let tap;
  function setTap(value) {
    tap = value;
    stage.classList.toggle('aiming', !!tap);
  }
  const clamp = (value, size, extent) => size <= extent
    ? (extent - size) / 2 : Math.max(extent - size, Math.min(0, value));

  function draw(from, to, factor, panning = false) {
    if (!stage.clientWidth || !stage.clientHeight) return;
    const previous = zoom;
    zoom = Math.min(8, Math.max(1, zoom * factor));
    reset.disabled = zoom === 1;
    width = stage.clientWidth;
    height = stage.clientHeight;
    x = clamp(to.x - (from.x - x) * zoom / previous, width * zoom, width);
    y = clamp(to.y - (from.y - y) * zoom / previous, height * zoom, height);
    // Let noVNC measure the zoomed viewport so input uses the same scale.
    screen.style.width = screen.style.height = zoom * 100 + '%';
    screen.style.transform = `translate(${x}px, ${y}px)`;
    changed(panning);
  }

  function resize() {
    if (!stage.clientWidth || !stage.clientHeight) return;
    // Preserve the viewport center when a phone keyboard changes the stage.
    if (width && height) {
      const ratio = aspect() || width / height;
      const scale = Math.min(stage.clientWidth / ratio, stage.clientHeight)
        / Math.min(width / ratio, height);
      x = (x + (zoom - 1) * width / 2) * scale - (zoom - 1) * stage.clientWidth / 2;
      y = (y + (zoom - 1) * height / 2) * scale - (zoom - 1) * stage.clientHeight / 2;
    }
    draw({ x: 0, y: 0 }, { x: 0, y: 0 }, 1);
  }
  function fit() {
    zoom = 1;
    x = y = 0;
    reset.disabled = true;
    screen.style.width = screen.style.height = screen.style.transform = '';
    cancelGesture();
    changed();
  }
  function cancelGesture() {
    setTap(null);
    points.clear();
    aim(null);
  }
  new ResizeObserver(resize).observe(stage);
  function position(e) {
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  function gesture() {
    const [a, b] = points.values();
    return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, span: Math.max(1, distance(a, b)) }
      : { ...a, span: 1 };
  }
  pan.onpointerdown = e => {
    if (e.button !== 0 || points.size >= 2) return;
    // Captured touch gestures can leave the chat keyboard focused on Android.
    if (!points.size && document.activeElement === document.getElementById('input')) {
      document.activeElement.blur();
    }
    const controlling = pan.hidden;
    (controlling ? stage : pan).setPointerCapture(e.pointerId);
    points.set(e.pointerId, position(e));
    setTap(controlling && points.size === 1 ? { ...position(e), time: e.timeStamp } : null);
    if (tap) aim(e, tap);
  };
  pan.onpointermove = e => {
    if (!points.has(e.pointerId)) return;
    const before = gesture();
    points.set(e.pointerId, position(e));
    const after = gesture();
    if (tap) {
      if (distance(tap, after) > 4) tap.moved = true;
      if (tap.moved) aim(e, tap);
      return;
    }
    if (!pan.hidden || points.size === 2) draw(before, after, after.span / before.span, points.size === 1);
  };
  pan.onpointerup = e => {
    if (!points.delete(e.pointerId) || !tap) return;
    if (distance(tap, position(e)) > 4) tap.moved = true;
    const click = tap.near && !tap.moved;
    aim(e, tap, click ? (e.timeStamp - tap.time >= 600 ? 4 : 1) : 0);
    setTap(null);
  };
  pan.onpointercancel = pan.onlostpointercapture = e => {
    if (points.delete(e.pointerId)) {
      setTap(null);
    }
  };
  // In control mode leave real mouse events to noVNC. Consume touch before
  // its canvas gesture recognizer can also send a click at the fingertip.
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(type, e => {
      if (!pan.hidden || e.pointerType !== 'touch') return;
      e.stopPropagation();
      e.preventDefault();
      pan['on' + type](e);
    }, true);
  }
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    stage.addEventListener(type, e => {
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
    }, { capture: true, passive: false });
  }
  pan.onwheel = e => {
    e.preventDefault();
    const p = position(e);
    draw(p, p, Math.exp(-e.deltaY / 500));
  };
  return { fit, cancelGesture };
}

// Mac Screen Sharing can send logical points or Retina backing pixels.
function desktopLayout(displays, width, height) {
  function layout(native) {
    const left = Math.min(...displays.map(d => d.x));
    const top = Math.min(...displays.map(d => d.y));
    const rects = displays.map(d => ({
      id: d.id, x: d.x - left, y: d.y - top,
      width: d.width * (native ? d.scale : 1),
      height: d.height * (native ? d.scale : 1),
    }));
    const w = Math.max(...rects.map(d => d.x + d.width));
    const h = Math.max(...rects.map(d => d.y + d.height));
    return { rects, w, h, error: Math.abs(w / h * height / width - 1) };
  }
  const points = layout(false), pixels = layout(true);
  const best = points.error <= pixels.error ? points : pixels;
  // A different remote session can expose a different desktop.
  return best.error < 0.01 ? best : null;
}

// Translate the two CSS clips into framebuffer pixels, including edge pixels.
function desktopRegion(canvas, crop, stage) {
  const image = canvas.getBoundingClientRect();
  if (!image.width || !image.height) return null;
  const clips = [image, crop.getBoundingClientRect(), stage.getBoundingClientRect()];
  function axis(start, end, size) {
    const scale = canvas[size] / image[size];
    const first = Math.max(...clips.map(r => r[start]));
    const last = Math.min(...clips.map(r => r[end]));
    const low = Math.floor((first - image[start]) * scale);
    const high = Math.min(canvas[size], Math.ceil((last - image[start]) * scale));
    return [low, high - low];
  }
  const [x, w] = axis('left', 'right', 'width');
  const [y, h] = axis('top', 'bottom', 'height');
  return w > 0 && h > 0 ? [x, y, w, h] : null;
}

// Private encodings on the Squid link only. Preserve native framebuffer
// coordinates so pointer input, display crops and partial refreshes still agree.
const desktopSampleBase = 0x53514400;
function desktopSampleStep(width, cssWidth) {
  if (!cssWidth) return 1;
  const density = Math.min(window.devicePixelRatio || 1, 2);
  return Math.min(4, Math.max(1, Math.round(width / (cssWidth * density))));
}

function sampledDesktopDecoder(step) {
  let row = 0, block;
  return {
    decodeRect(x, y, width, height, sock, display) {
      const count = Math.ceil(width / step);
      if (!block || block.length !== width * step * 4) block = new Uint8Array(width * step * 4);
      while (row < height) {
        if (sock.rQwait('sampled row', count * 4)) return false;
        const pixels = sock.rQshiftBytes(count * 4, false);
        for (let i = 0; i < width; i++) {
          const src = Math.floor(i / step) * 4;
          block[i * 4] = pixels[src];
          block[i * 4 + 1] = pixels[src + 1];
          block[i * 4 + 2] = pixels[src + 2];
          block[i * 4 + 3] = 255;
        }
        const rows = Math.min(step, height - row);
        for (let i = 1; i < rows; i++) block.copyWithin(i * width * 4, 0, width * 4);
        display.blitImage(x, y + row, width, rows, block, 0);
        row += rows;
      }
      row = 0;
      return true;
    },
  };
}

// Keep protocol adaptation here so the bundled noVNC modules stay unchanged.
function desktopClient(RFB, afterInput) {
  return class extends RFB {
    _socketOpen() {
      super._socketOpen();
      if (this._rawChannel.restoring) this._rfbInitState = 'ServerInitialisation';
    }

    _sendEncodings() {
      if (this._rawChannel.scalable && this._fbDepth === 24) {
        for (let step = 2; step <= 4; step++) {
          this._decoders[desktopSampleBase + step] = sampledDesktopDecoder(step);
        }
        const region = this._initialRegion?.(this._fbWidth, this._fbHeight);
        this.sampleStep = desktopSampleStep(region?.[2] || this._fbWidth, window.innerWidth);
        this._rawChannel.send('scale ' + this.sampleStep);
        RFB.messages.clientEncodings(this._sock, [0, -223, -224, -239]);
        return;
      }
      // Hextile, RRE and Raw need neither previous pixels nor a persistent
      // compression dictionary. Keep desktop resize, LastRect and cursor.
      RFB.messages.clientEncodings(this._sock, [5, 2, 0, -223, -224, -239]);
    }

    _checkpoint() {
      this._rawChannel?.checkpoint?.(this._streamStats.bytes - this._sock.rQlen(),
        this._fbWidth, this._fbHeight);
    }

    _normalMsg() {
      const complete = super._normalMsg();
      if (complete) this._checkpoint();
      return complete;
    }

    _refreshCursor() {
      // The body-level touch fallback belongs outside the preview; touch uses
      // the stage indicator. Use a system pointer for transparent cursors.
      const pixels = this._cursorImage?.rgbaPixels;
      let visible = false;
      for (let i = 3; pixels && i < pixels.length; i += 4) {
        if (pixels[i]) { visible = true; break; }
      }
      if (visible && this._cursor?._canvas?.parentNode !== document.body) {
        super._refreshCursor();
      } else if (this._canvas) {
        this._canvas.style.cursor = 'default';
      }
    }

    sendKey(keysym, code, down) {
      if (down && !this.viewOnly) this._streamStats?.input();
      const result = super.sendKey(keysym, code, down);
      if (down !== false && !this.viewOnly) afterInput?.();
      return result;
    }

    _handleMouseMove(x, y) {
      super._handleMouseMove(x, y);
      if (!this.viewOnly && !this._mouseButtonMask) afterInput?.();
    }

    _handleMouseButton(x, y, mask) {
      if (mask && !this.viewOnly) this._streamStats?.input();
      const released = !this.viewOnly && !mask && (this._mouseButtonMask & 7);
      super._handleMouseButton(x, y, mask);
      if (released) afterInput?.();
    }

    _framebufferUpdate() {
      const start = performance.now();
      const complete = super._framebufferUpdate();
      this._streamStats?.processed(performance.now() - start, complete, this._frameStart);
      return complete;
    }

    setUpdateRegion(...bounds) {
      if (this.sampleStep && this._rawChannel.readyState === 1) {
        const step = desktopSampleStep(this._fbWidth, this._canvas.getBoundingClientRect().width);
        if (step !== this.sampleStep) {
          const sharpen = step < this.sampleStep;
          this.sampleStep = step;
          this._rawChannel.send('scale ' + step);
          if (sharpen) {
            const before = this._updateBounds();
            super.setUpdateRegion(...bounds);
            if (before.every((v, i) => v === bounds[i])) super._requestFreshFrame();
            return;
          }
        }
      }
      this.previousRegion = this._updateBounds();
      try {
        super.setUpdateRegion(...bounds);
      } finally {
        this.previousRegion = null;
      }
    }

    _requestFreshFrame() {
      if (!this.previousRegion) return super._requestFreshFrame();
      const [ox, oy, ow, oh] = this.previousRegion;
      const bounds = this._updateBounds();
      const [x, y, w, h] = bounds;
      const left = Math.max(x, ox), right = Math.min(x + w, ox + ow);
      const top = Math.max(y, oy), bottom = Math.min(y + h, oy + oh);
      if (left >= right || top >= bottom) return super._requestFreshFrame();

      // Top and bottom span the new width. Side strips exclude those corners.
      const strips = [
        [x, y, w, top - y],
        [x, bottom, w, y + h - bottom],
        [x, top, left - x, bottom - top],
        [right, top, x + w - right, bottom - top],
      ].filter(([, , width, height]) => width && height);
      this._streamStats?.refresh(bounds, strips.length);
      for (const strip of strips) {
        RFB.messages.fbUpdateRequest(this._sock, false, ...strip);
      }
      // On a pure zoom-in the outstanding poll already covers the new view.
      // noVNC uses the new bounds for its next incremental request.
    }
  };
}

// Keep noVNC's decoder alive across transport drops. Only server-to-browser
// chunks are replayed. Never queue user input for a later connection.
function desktopChannel(url, offline, resumed) {
  let transport, token, received = 0, authenticated = false, retry, deadline, delay = 500;
  const listeners = {};
  const protocols = window.matchMedia?.('(pointer: coarse)').matches
    ? ['squid-vnc-v2', 'squid-vnc-v1'] : ['squid-vnc-v1'];
  protocols.push('squid-stats-v1');
  const channel = {
    url, binaryType: 'arraybuffer', protocol: '', readyState: 0,
    onmessage: null, onopen: null, onclose: null, onerror: null,
    addEventListener(name, fn) { listeners[name] = fn; },
    send(data) {
      if (transport.readyState === 1) transport.send(data);
    },
    checkpoint(offset, width, height) {
      channel.send('frame ' + offset + ' ' + width + ' ' + height);
    },
    detach() {
      if (!authenticated) return;
      clearTimeout(retry);
      channel.readyState = 3;
      if (transport.readyState === 1) transport.send('detach');
      transport.close(4001);
    },
    authenticated() {
      authenticated = true;
      channel.send('ready');
    },
    close() {
      if (channel.readyState === 3) return;
      clearTimeout(retry);
      channel.readyState = 3;
      if (transport.readyState === 1) transport.send('stop');
      transport.close(4000);
      queueMicrotask(() => channel.onclose?.({ code: 1000 }));
    },
  };
  function finish(event) {
    channel.readyState = 3;
    listeners.close?.(event);
    channel.onclose?.(event);
  }
  function connect() {
    if (deadline && Date.now() >= deadline) return finish({ code: 1008 });
    channel.metered = false;
    const ws = transport = new WebSocket(url, protocols);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      channel.scalable = ws.protocol === 'squid-vnc-v2';
      if (channel.readyState !== 3) ws.send(token ? token + ' ' + received : 'open');
    };
    ws.onmessage = event => {
      if (channel.readyState === 3) return;
      if (typeof event.data === 'string') {
        if (event.data.startsWith('wire ')) {
          const [, bytes, ms] = event.data.split(' ');
          channel.onwire?.(Number(bytes), Number(ms), !channel.metered);
          channel.metered = true;
          return;
        }
        if (event.data !== 'live' && event.data !== 'restore') {
          token = event.data;
        } else if (deadline) {
          deadline = 0;
          delay = 500;
          resumed();
        } else {
          channel.restoring = event.data === 'restore';
          channel.readyState = 1;
          channel.onopen?.(event);
        }
        return;
      }
      listeners.message?.(event);
      channel.onmessage?.(event);
      if (++received % 16 === 0 && ws.readyState === 1) ws.send(String(received));
    };
    ws.onclose = event => {
      if (channel.readyState === 3) return;
      if (!authenticated || !token || [1000, 1003, 1008, 4503].includes(event.code)) {
        return finish(event);
      }
      if (!deadline) {
        deadline = Date.now() + 30 * 60 * 1000;
        offline();
      }
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10000);
    };
  }
  connect();
  return channel;
}

// The bridge forwards a byte stream. Combine synchronous key and pointer
// packets before the next browser event, preserving order with other messages.
function batchDesktopInput(socket) {
  const send = socket.send.bind(socket);
  const buffer = new Uint8Array(4096);
  let used = 0, scheduled = false;
  function flush() {
    if (!used) return;
    send(buffer.subarray(0, used));
    buffer.fill(0, 0, used);
    used = 0;
  }
  socket.send = data => {
    // Standard RFB KeyEvent and PointerEvent. Extensions pass through.
    if (!(data instanceof Uint8Array) ||
        !((data[0] === 4 && data.length === 8) || (data[0] === 5 && data.length === 6))) {
      flush();
      return send(data);
    }
    if (used + data.length > buffer.length) flush();
    // noVNC reuses its send buffer immediately.
    buffer.set(data, used);
    used += data.length;
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        flush();
      });
    }
  };
}

// Subtract a decoded rectangle from the missing area. Overlapping updates
// must not count twice, and an update can span more than one RFB message.
function desktopUncovered(missing, x, y, width, height) {
  const rest = [];
  for (const [l, t, r, b] of missing) {
    const a = Math.max(l, x), c = Math.min(r, x + width);
    const u = Math.max(t, y), v = Math.min(b, y + height);
    if (a >= c || u >= v) {
      rest.push([l, t, r, b]);
      continue;
    }
    if (t < u) rest.push([l, t, r, u]);
    if (v < b) rest.push([l, v, r, b]);
    if (l < a) rest.push([l, u, a, v]);
    if (c < r) rest.push([c, u, r, v]);
  }
  return rest;
}

// Session-local counters only. Never retain pixel data or input events.
function desktopStats(currentEncoding = () => null, frameStart = () => Infinity) {
  const latency = [], processing = [], refreshTimes = [];
  let refresh, wire;
  let pending, work = 0, hasPixels = false;
  function record(samples, ms) {
    samples.push(ms);
    if (samples.length > 60) samples.shift();
  }
  function timing(label, samples) {
    if (!samples.length) return '';
    const sorted = [...samples].sort((a, b) => a - b);
    const percentile = p => Math.round(sorted[Math.ceil(sorted.length * p) - 1]);
    return label + ' ' + percentile(.5) + '/' + percentile(.95) + ' ms (' + samples.length + ')';
  }
  return {
    bytes: 0, frames: 0, refreshes: 0, partial: 0, peak: 0, outside: 0, pixels: 0,
    region: '', codecs: new Set(), lastVisibleStart: -1,
    wire(bytes, ms, reset) {
      const rate = !reset && wire && ms > wire.ms ? (bytes - wire.bytes) * 8 / (ms - wire.ms) / 1000 : null;
      wire = { bytes, ms, rate };
    },
    input() {
      pending = { time: performance.now(), offset: this.bytes };
    },
    processed(ms, complete, start) {
      work += ms;
      if (!complete) return;
      if (hasPixels) {
        if (refresh && !refresh.missing.length && start >= refresh.offset) {
          record(refreshTimes, performance.now() - refresh.time);
          refresh = null;
        }
        this.lastVisibleStart = start;
        record(processing, work);
        // Ignore updates already in flight locally when input was sent.
        if (pending && start >= pending.offset) {
          const elapsed = performance.now() - pending.time;
          if (elapsed < 5000) record(latency, elapsed);
          pending = null;
        }
      }
      work = 0;
      hasPixels = false;
    },
    refresh([x, y, w, h], strips) {
      refresh = strips === undefined ? { time: performance.now(), offset: this.bytes,
        missing: [[x, y, x + w, y + h]] } : null;
      if (strips === undefined) this.refreshes++;
      else this.partial += strips;
      this.region = w + '×' + h;
      this.pixels = this.outside = 0;
      this.codecs.clear();
    },
    rect([left, top, w, h], x, y, width, height, codec) {
      const dx = Math.max(0, Math.min(left + w, x + width) - Math.max(left, x));
      const dy = Math.max(0, Math.min(top + h, y + height) - Math.max(top, y));
      if (dx && dy) hasPixels = true;
      if (refresh && frameStart() >= refresh.offset) {
        refresh.missing = desktopUncovered(refresh.missing, x, y, width, height);
        // Drop pathological samples rather than slowing down rendering.
        if (refresh.missing.length > 256) refresh = null;
      }
      this.pixels += width * height;
      this.outside += width * height - dx * dy;
      const step = currentEncoding() - desktopSampleBase;
      this.codecs.add(step >= 2 && step <= 4 ? 'Raw 1/' + step : codec);
    },
    frame(bytes) {
      this.frames++;
      this.peak = Math.max(this.peak, bytes);
    },
    summary() {
      const outside = this.pixels ? (100 * this.outside / this.pixels).toFixed(1) + '%' : '—';
      return [this.region, [...this.codecs].join('/'), outside + ' outside request',
        this.frames + ' updates', this.refreshes + ' full requests', this.partial + ' partial requests',
        wire && (wire.bytes / 1e6).toFixed(2) + ' MB WS payload',
        wire && wire.rate !== null && wire.rate.toFixed(2) + ' Mbps',
        (this.bytes / 1e6).toFixed(1) + ' MB decoded', (this.peak / 1e6).toFixed(2) + ' MB largest update',
        timing('full refresh p50/p95', refreshTimes),
        timing('input → next update p50/p95', latency), timing('frame processing p50/p95', processing)]
        .filter(Boolean).join(' · ');
    },
  };
}

window.desktopPreview = (() => {
  const el = name => document.getElementById('desktop-' + name);
  const panel = el('preview'), stage = el('stage');
  const screen = el('screen'), pan = el('pan'), state = el('state'), live = el('live');
  const stats = el('stats');
  function showStats(show) {
    clearTimeout(statsTimer);
    stats.hidden = !show;
    live.setAttribute('aria-expanded', String(show));
    if (show) {
      if (connection.socket.metered) connection.socket.send('wire');
      stats.textContent = connection.stats.summary();
      statsTimer = setTimeout(() => showStats(true), 1000);
    }
  }
  let statsTimer;
  live.onclick = () => showStats(stats.hidden);
  const form = el('login'), user = el('user'), password = el('password');
  const control = el('control'), keys = el('keys'), keyboard = el('keyboard');
  let host = 'Mac';
  let connection, popup, dismiss, enabled = false, pinned = false;
  const picker = el('display'), crop = el('crop');
  const typing = el('typing');
  const usernameKey = 'squid.desktop.username';
  const displayKey = 'squid.desktop.display';
  let layout;
  const selectedDisplay = () => layout?.rects.find(d => d.id === picker.value);
  const { fit, cancelGesture } = desktopGestures(stage, pan, el('view'), el('fit'), () => {
    const rect = selectedDisplay() || screen.querySelector('canvas');
    return rect && rect.width / rect.height;
  }, scheduleRegion, aim);
  const cursor = el('cursor');
  const dragRadius = 60;
  cursor.style.width = 2 * dragRadius + 'px';
  let pointer, ripple;
  function aim(e, tap, button) {
    if (!connection?.canvas || connection.client.viewOnly) {
      pointer = null;
      cursor.hidden = true;
      return;
    }
    const frame = connection.canvas.getBoundingClientRect();
    const clip = crop.getBoundingClientRect();
    const box = stage.getBoundingClientRect();
    const left = Math.max(frame.left, clip.left, box.left);
    const top = Math.max(frame.top, clip.top, box.top);
    const right = Math.min(frame.right, clip.right, box.right);
    const bottom = Math.min(frame.bottom, clip.bottom, box.bottom);
    if (right <= left || bottom <= top) return;
    // Store the target in framebuffer proportions across zoom and resize.
    let x = pointer && frame.left + pointer.x * frame.width;
    let y = pointer && frame.top + pointer.y * frame.height;
    const visible = pointer && x >= left && x < right && y >= top && y < bottom;
    if (!tap) {
      cursor.hidden = !visible;
      if (!visible) return;
    } else {
      if (tap.near === undefined) {
        tap.near = !!visible && Math.hypot(e.clientX - x, e.clientY - y) <= dragRadius;
        tap.startX = tap.near ? x : e.clientX;
        tap.startY = tap.near ? y : e.clientY - 40;
      }
      // Resting a finger near the target must not move it or introduce tap jitter.
      x = tap.startX + (tap.moved ? e.clientX - box.left - tap.x : 0);
      y = tap.startY + (tap.moved ? e.clientY - box.top - tap.y : 0);
      // A CSS pixel can span several remote pixels on a phone.
      // Aim inside the final pixel so fractional layout rounding cannot
      // push noVNC's integer coordinate into the preceding pixel.
      const inset = Math.min(1, (connection.client._display?.scale || 1) / 2);
      x = Math.max(left, Math.min(right - inset, x));
      y = Math.max(top, Math.min(bottom - inset, y));
      pointer = { x: (x - frame.left) / frame.width, y: (y - frame.top) / frame.height };
    }
    cursor.style.left = x - box.left + 'px';
    cursor.style.top = y - box.top + 'px';
    cursor.hidden = false;
    if (!tap) return;
    x -= frame.left;
    y -= frame.top;
    const client = connection.client;
    if (!button) {
      if ((!tap.near || tap.moved) && (x !== tap.lastX || y !== tap.lastY)) {
        client._handleMouseMove(x, y);
        tap.lastX = x;
        tap.lastY = y;
      }
      return;
    }
    client._handleMouseButton(x, y, button);
    client._handleMouseButton(x, y, 0);
    ripple?.cancel();
    ripple = el('cursor-dot').animate([{ scale: 1 }, { scale: 2, opacity: 0.4 }, { scale: 1 }],
      { duration: 300 });
  }
  function scheduleRegion(panning = false) {
    const current = connection;
    if (!current?.canvas) return;
    // Sample the latest drag position even if movement never pauses.
    // Keep zoom and layout changes debounced to avoid repeated large requests.
    if (panning === true && current.regionTimer != null) return;
    clearTimeout(current.regionTimer);
    current.regionTimer = setTimeout(() => {
      current.regionTimer = null;
      if (connection !== current) return;
      if (pointer) aim(null);
      const region = desktopRegion(current.canvas, crop, stage);
      if (region) current.client.setUpdateRegion(...region);
    }, panning === true ? 50 : 80);
  }
  function applyDisplay() {
    picker.title = picker.selectedOptions?.[0]?.title || 'All displays';
    scheduleRegion();
    const rect = selectedDisplay();
    if (!rect) {
      crop.style.cssText = screen.style.cssText = '';
      return;
    }
    // Size noVNC's own viewport so it maps control events at the crop scale.
    if (!stage.clientWidth || !stage.clientHeight) return;
    const scale = Math.min(stage.clientWidth / rect.width, stage.clientHeight / rect.height);
    crop.style.width = rect.width * scale / stage.clientWidth * 100 + '%';
    crop.style.height = rect.height * scale / stage.clientHeight * 100 + '%';
    screen.style.width = layout.w / rect.width * 100 + '%';
    screen.style.height = layout.h / rect.height * 100 + '%';
    screen.style.left = -rect.x / rect.width * 100 + '%';
    screen.style.top = -rect.y / rect.height * 100 + '%';
  }
  new ResizeObserver(() => {
    if (layout && picker.value) applyDisplay();
  }).observe(stage);
  picker.onchange = () => {
    fit();
    try { localStorage.setItem(displayKey, picker.value); } catch {}
    applyDisplay();
    if (!connection.client.viewOnly) connection.client.focus({ preventScroll: true });
  };
  async function discoverDisplays(current) {
    try {
      const response = await fetch('/desktop/displays', { cache: 'no-store' });
      if (!response.ok) return;
      const displays = await response.json();
      if (connection !== current || displays.length < 2) return;
      current.displays = displays;
    } catch { /* Fall back to the full desktop. */ }
  }
  function initialRegion(displays, width, height) {
    if (!displays) return null;
    let id;
    try { id = localStorage.getItem(displayKey); } catch { return null; }
    const map = desktopLayout(displays, width, height);
    const rect = map?.rects.find(d => d.id === id);
    if (!rect) return null;
    const x = Math.floor(rect.x * width / map.w);
    const y = Math.floor(rect.y * height / map.h);
    return [x, y, Math.ceil((rect.x + rect.width) * width / map.w) - x,
      Math.ceil((rect.y + rect.height) * height / map.h) - y];
  }
  async function loadDisplays(current) {
    await current.discovery;
    const displays = current.displays;
    if (connection !== current || !displays) return;
    try {
      const canvas = current.canvas;
      const refresh = () => {
        if (connection !== current) return;
        layout = desktopLayout(displays, canvas.width, canvas.height);
        picker.hidden = !layout;
        state.hidden = !!layout;
        picker.replaceChildren(new Option('All', ''));
        let external = 0;
        for (const d of displays) {
          const name = d.builtin ? 'Built-in' : 'Ext ' + ++external;
          const option = new Option(name, d.id);
          option.title = name + ' · ' + d.width + '×' + d.height;
          picker.add(option);
        }
        try { picker.value = localStorage.getItem(displayKey) || ''; } catch {}
        if (picker.selectedIndex < 0) picker.value = '';
        applyDisplay();
      };
      current.observer = new MutationObserver(refresh);
      current.observer.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
      refresh();
    } catch { /* Keep the full desktop when display discovery is unavailable. */ }
  }
  function label(name, title) {
    el(name).title = title;
    el(name).setAttribute('aria-label', title);
  }
  const pinKey = 'squid.desktop.pinned';
  function setPinned(value) {
    pinned = value;
    try {
      if (value) sessionStorage.setItem(pinKey, '1');
      else sessionStorage.removeItem(pinKey);
    } catch {}
    updatePin();
  }
  function updatePin() {
    label('pin', pinned ? 'Unpin desktop' : 'Pin desktop');
    el('pin').setAttribute('aria-pressed', String(pinned));
  }
  function place() {
    if (popup) popup.append(panel);
    else document.getElementById('messages').before(panel);
  }
  function expand(value) {
    if (value) document.body.append(panel);
    else if (panel.parentElement === document.body) place();
    panel.classList.toggle('expanded', value);
    label('expand', value ? 'Shrink desktop' : 'Expand desktop');
  }
  const idleLimit = 60 * 60 * 1000;
  let idleTimer, expiresAt = 0;
  function clearIdle() {
    clearTimeout(idleTimer);
    expiresAt = 0;
  }
  function idle() {
    if (live.hidden || expiresAt) return;
    setControl(false);
    expiresAt = Date.now() + idleLimit;
    idleTimer = setTimeout(stop, idleLimit);
  }
  function resume() {
    // A background tab may have had its timers suspended.
    if (expiresAt && Date.now() >= expiresAt) stop();
    clearIdle();
  }
  function clearCredentials(session) {
    // noVNC keeps the object passed to sendCredentials for the session.
    if (session?.credentials) {
      delete session.credentials.password;
      delete session.credentials.username;
      delete session.credentials;
    }
  }
  function close(error) {
    clearIdle();
    el('disconnect').hidden = true;
    showStats(false);
    const old = connection;
    connection = null;
    if (old?.client) old.client.disconnect();
    else old?.socket?.close();
    clearCredentials(old);
    old?.observer?.disconnect();
    old?.sizeObserver?.disconnect();
    clearTimeout(old?.regionTimer);
    clearTimeout(old?.inputTimer);
    fit();
    layout = null;
    picker.hidden = true;
    state.hidden = false;
    applyDisplay();
    screen.replaceChildren();
    form.reset();
    keys.value = '';
    setMasked(false);
    typing.hidden = keyboard.hidden = control.hidden = form.hidden = true;
    stage.hidden = live.hidden = el('fit').hidden = true;
    el('pin').hidden = el('expand').hidden = true;
    el('retry').hidden = !error;
    expand(false);
    panel.hidden = !error || (!popup && !pinned);
    state.textContent = error || '';
    updatePin();
  }
  function setControl(value) {
    const client = connection.client;
    client.viewOnly = !value;
    control.title = value ? `Controlling ${host} · Switch to view only` : `View only · Control ${host}`;
    control.setAttribute('aria-pressed', String(value));
    state.textContent = value ? `Controlling ${host}` : `Viewing ${host}`;
    keys.value = '';
    setMasked(false);
    typing.hidden = true;
    keyboard.disabled = !value;
    keyboard.setAttribute('aria-pressed', 'false');
    cancelGesture();
    pan.hidden = value;
    if (value) client.focus({ preventScroll: true });
    else client.blur();
  }
  async function open() {
    close();
    panel.hidden = false;
    state.textContent = `Connecting to ${host}…`;
    const current = connection = {};
    try {
      if (!window.isSecureContext) return close('Use HTTPS or localhost for Screen Sharing.');
      const { default: RFB } = await import('./vendor/novnc-1.7.0/core/rfb.js?v=3');
      if (connection !== current) return;
      const url = new URL('/ws/desktop/vnc', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      // noVNC's disconnect event omits the WebSocket close code.
      const socket = current.socket = desktopChannel(url.href, () => {
        if (connection !== current) return;
        setControl(false);
        control.disabled = true;
        picker.hidden = true;
        state.hidden = false;
        state.textContent = `Reconnecting to ${host}…`;
      }, () => {
        if (connection !== current) return;
        control.disabled = false;
        state.textContent = `Viewing ${host}`;
        state.hidden = !!layout;
        picker.hidden = !layout;
        current.client._requestFreshFrame();
      });
      current.stats = desktopStats(() => current.client?._FBU?.encoding, () => current.client?._frameStart);
      socket.onwire = (bytes, ms, reset) => current.stats.wire(bytes, ms, reset);
      // Register before noVNC so the decoder can subtract its unread queue.
      socket.addEventListener('message', e => {
        current.stats.bytes += e.data.byteLength;
        current.lastData = Date.now();
      });
      socket.addEventListener('close', event => {
        if (event.code === 4503) {
          current.error = host === 'Linux desktop'
            ? 'Start the local VNC server on 127.0.0.1:5901 (display :1), then retry.'
            : 'A VNC server is required. On the Mac, open System Settings > General > Sharing, turn on Screen Sharing, then retry.';
        }
      });
      // Discover displays during authentication so the first frame can be cropped.
      current.discovery = discoverDisplays(current);
      const DesktopRFB = desktopClient(RFB, () => {
        // A cursor-only reply or a frame already queued before input
        // cannot confirm a repaint. Coalesce input bursts and retry pixels once.
        const offset = current.stats.bytes;
        clearTimeout(current.inputTimer);
        current.inputTimer = setTimeout(() => {
          if (connection !== current || panel.hidden || document.hidden ||
              current.stats.lastVisibleStart >= offset || Date.now() - current.lastData < 150) return;
          current.client._requestFreshFrame();
        }, 600);
      });
      const client = current.client = new DesktopRFB(screen, socket, {
        regionalUpdates: true,
        streamStats: current.stats,
        initialRegion: (w, h) => initialRegion(current.displays, w, h),
      });
      client.viewOnly = true;
      client.showDotCursor = true;
      client.scaleViewport = true;
      client.background = 'var(--surface-2)';
      const on = (name, fn) => client.addEventListener(name, event => {
        if (connection === current) fn(event);
      });
      on('credentialsrequired', event => {
        state.textContent = host === 'Mac' ? 'Sign in to Mac Screen Sharing' : 'Sign in to Linux VNC';
        user.hidden = user.disabled = !event.detail.types.includes('username');
        if (!user.hidden && !user.value && !password.value) {
          try { user.value = localStorage.getItem(usernameKey) || ''; } catch {}
        }
        form.hidden = false;
        (user.hidden || user.value ? password : user).focus();
      });
      on('securityfailure', () => {
        current.error = 'Desktop rejected sign-in. Check credentials and access.';
      });
      on('connect', () => {
        client._checkpoint();
        socket.authenticated();
        control.disabled = false;
        batchDesktopInput(socket);
        if (current.credentials?.username) {
          try { localStorage.setItem(usernameKey, current.credentials.username); } catch {}
        }
        clearCredentials(current);
        form.hidden = true;
        stage.hidden = live.hidden = control.hidden = false;
        el('pin').hidden = el('expand').hidden = false;
        keyboard.hidden = el('fit').hidden = el('disconnect').hidden = false;
        setControl(false);
        if (document.hidden) idle();
        current.canvas = screen.querySelector('canvas');
        current.sizeObserver = new ResizeObserver(scheduleRegion);
        current.sizeObserver.observe(current.canvas);
        loadDisplays(current);
      });
      on('disconnect', () => {
        current.client = null;
        close(current.error || (live.hidden
          ? (host === 'Mac' ? 'Cannot connect. Check Screen Sharing on the Mac.' : 'Cannot connect. Check Linux VNC authentication.') : 'Screen Sharing disconnected.'));
      });
    } catch {
      if (connection === current) close('Cannot start Screen Sharing. Reload and retry.');
    }
  }
  form.onsubmit = e => {
    e.preventDefault();
    const credentials = { password: password.value };
    if (!user.disabled) credentials.username = user.value;
    form.reset();
    form.hidden = true;
    state.textContent = 'Signing in…';
    connection.credentials = credentials;
    connection.client.sendCredentials(credentials);
  };
  el('retry').onclick = open;
  control.onclick = () => setControl(connection.client.viewOnly);
  function setMasked(masked) {
    keys.autocomplete = masked ? 'current-password' : 'off';
    keys.type = masked ? 'password' : 'text';
    label('mask', masked ? 'Show typed text' : 'Hide typed text');
    el('slash').style.display = masked ? 'none' : '';
  }
  el('mask').onmousedown = e => e.preventDefault();
  el('mask').onclick = () => {
    const { selectionStart, selectionEnd } = keys;
    setMasked(keys.type !== 'password');
    keys.focus({ preventScroll: true });
    keys.setSelectionRange(selectionStart, selectionEnd);
  };
  keyboard.onclick = () => {
    typing.hidden = !typing.hidden;
    keyboard.setAttribute('aria-pressed', String(!typing.hidden));
    keys.value = '';
    if (typing.hidden) setMasked(false);
    else keys.focus({ preventScroll: true });
  };
  function sendKey(symbol, code) {
    if (!typing.hidden && connection?.client && !connection.client.viewOnly) {
      connection.client.sendKey(symbol, code);
    }
  }
  function submitKeys(enter = false) {
    if (typing.hidden || !connection?.client || connection.client.viewOnly) return;
    for (const char of keys.value) {
      const code = char.codePointAt(0);
      sendKey(code <= 255 ? code : 0x01000000 + code);
    }
    keys.value = '';
    if (enter) sendKey(0xff0d, 'Enter');
  }
  // Leave edits and IME composition local until the user submits.
  function handleKey(e, key) {
    if (e.isComposing) return;
    if (key === 'Enter') {
      e.preventDefault();
      // Send a draft as text only. An empty keyboard action is Return.
      submitKeys(!keys.value);
    } else if (!keys.value && (key === 'Backspace' || key === 'Tab')) {
      e.preventDefault();
      sendKey(key === 'Tab' ? 0xff09 : 0xff08, key);
    }
  }
  keys.onkeydown = e => handleKey(e, e.key);
  // Android keyboards may only identify the action in beforeinput.
  keys.onbeforeinput = e => handleKey(e, {
    deleteContentBackward: 'Backspace', insertParagraph: 'Enter', insertLineBreak: 'Enter',
  }[e.inputType]);
  for (const id of ['backspace', 'enter']) {
    // Keep the keyboard from resizing the viewport between press and click.
    // A standalone key should also work with the phone keyboard dismissed.
    el(id).onpointerdown = e => e.preventDefault();
    el(id).onclick = () => {
      if (id === 'enter') return submitKeys(true);
      if (!keys.value) return sendKey(0xff08, 'Backspace');
      let start = keys.selectionStart;
      const end = keys.selectionEnd;
      if (start === end && start) start -= Array.from(keys.value.slice(0, start)).pop().length;
      keys.setRangeText('', start, end, 'end');
    };
  }
  function leave() {
    if (!popup) return;
    popup = dismiss = null;
    expand(false);
    place();
    if (!pinned) hide();
  }
  function hide() {
    setPinned(false);
    if (dismiss) dismiss();
    else {
      panel.hidden = true;
      expand(false);
      if (live.hidden) close();
      else idle();
    }
  }
  function stop() {
    setPinned(false);
    if (dismiss) dismiss();
    close();
  }
  el('disconnect').onclick = stop;
  el('pin').onclick = () => {
    const follow = isAtBottom();
    setPinned(!pinned);
    if (!pinned) {
      expand(false);
      if (!popup) toggleProcPopup('desktop');
      return;
    }
    dismiss();
    if (follow) scrollToBottom(true);
  };
  el('close').onclick = hide;
  el('fit').onclick = fit;
  el('expand').onclick = () => expand(!panel.classList.contains('expanded'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) idle();
    else if (!panel.hidden) resume();
  });
  window.addEventListener('pagehide', () => {
    connection?.socket?.detach();
    close();
  });
  // A back/forward cache restore retains the capability and panel placement,
  // but pagehide detached the old connection.
  window.addEventListener('pageshow', e => {
    if (e.persisted && enabled && (pinned || popup) && !connection) open();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) expand(false); });
  close();
  return {
    close: hide, leave,
    retry() {
      if (enabled && popup && !connection) open();
    },
    get enabled() { return enabled; },
    get inPopup() { return !!popup; },
    available(value, linux = false) {
      host = linux ? 'Linux desktop' : 'Mac';
      const newlyEnabled = value && !enabled;
      enabled = value;
      const button = document.getElementById('proc-status');
      button.title = value ? 'Status, Flows & Desktop' : 'Status & Flows';
      button.setAttribute('aria-label', button.title);
      if (!value) stop();
      else if (newlyEnabled && !popup && !connection) {
        try { pinned = sessionStorage.getItem(pinKey) === '1'; } catch {}
        if (pinned) {
          place();
          open();
        }
      }
    },
    show(container, onDismiss) {
      if (!enabled || popup) return;
      resume();
      popup = container;
      dismiss = onDismiss;
      expand(false);
      place();
      if (!connection) open();
      else panel.hidden = false;
    },
  };
})();
