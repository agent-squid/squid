const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync('ui/desktop.js', 'utf8');

function setup(sessionStorage = new Map(), showPopup = true, linux = false) {
  const elements = {};
  const element = id => elements[id] ||= {
    style: {}, classList: { toggle(_, value) { this.on = value; }, contains() { return this.on; } },
    querySelector() { return element('canvas'); },
    append(child) { child.parentElement = this; },
    before(...children) {
      for (const child of children) child.parentElement = id === 'messages' ? element('view-chat') : this.parentElement;
    },
    listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, setAttribute() {}, setPointerCapture() {}, focus() {}, reset() {}, replaceChildren() {},
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    clientWidth: 400, clientHeight: 200,
  };
  element('desktop-login').reset = () => {
    element('desktop-user').value = element('desktop-password').value = '';
  };
  let socket;
  class RFB {
    constructor(target, channel, options) { this.options = options; this._rawChannel = channel; this._streamStats = options.streamStats; this._sock = { rQlen: () => 0 }; this._fbWidth = 800; this._fbHeight = 600; socket = this; this.channel = channel; this.url = channel.url; }
    addEventListener(name, fn) { this[name === "disconnect" ? "ondisconnect" : name] = fn; }
    disconnect() { this.closed = true; }
    focus(options) { this.focusOptions = options; }
    blur() {}
    sendCredentials(value) { this.credentials = value; }
    sendKey(value) { this.key = value; }
    _handleMouseMove(x, y) { this.move = [x, y]; }
    _handleMouseButton(x, y, mask) { this._mouseButtonMask = mask; }
  }
  const document = { body: element('body'), getElementById: element, addEventListener(k, fn) { this[k] = fn; } };
  const window = { isSecureContext: true, addEventListener(k, fn) { this[k] = fn; } };
  let timer, now = 1;
  for (const id of ['pin', 'expand']) element('desktop-' + id).parentElement = element('actions');
  element('desktop-close').parentElement = element('actions');
  const transports = [];
  const context = vm.createContext({
    Date: { now: () => now }, performance: { now: () => now },
    setTimeout(fn, ms) { timer = { fn, ms }; return timer; },
    clearTimeout(id) { if (timer === id) timer = null; },
    sessionStorage: { getItem: k => sessionStorage.get(k), setItem: (k, v) => sessionStorage.set(k, v), removeItem: k => sessionStorage.delete(k) },
    localStorage: { getItem(key) { return this[key]; }, setItem(key, value) { this[key] = value; } }, window, document, URL, location: new URL('https://test/'), RFB,
    queueMicrotask, Uint8Array,
    WebSocket: class {
      send() {}
      constructor(url) { this.url = url; transports.push(this); }
      addEventListener(name, fn) { this['on' + name] = fn; }
      close() {}
    },
    ResizeObserver: class { observe() {} disconnect() {} }, isAtBottom: () => false,
  });
  vm.runInContext(source.replace(/await import\(.*?\)/, 'await ({ default: globalThis.RFB })'), context);
  const preview = window.desktopPreview, popup = element('proc-status-popup');
  preview.available(true, linux);
  if (showPopup) preview.show(popup, preview.leave);
  return { transports, get timer() { return timer; }, advance(ms) { now += ms; }, get socket() { return socket; }, document, preview, popup, element, context,
    async frame() { await Promise.resolve(); socket.connect(); } };
}

test('refresh restores a pinned desktop in view-only mode until closed', async () => {
  const storage = new Map();
  const first = setup(storage);
  await first.frame();
  first.element('desktop-pin').onclick();
  first.element('desktop-control').onclick();
  first.context.window.pagehide();
  const next = setup(storage, false);
  await next.frame();
  assert.equal(next.element('desktop-preview').parentElement, next.element('view-chat'));
  assert.equal(next.element('desktop-preview').hidden, false);
  assert.equal(next.socket.viewOnly, true);
  next.element('desktop-close').onclick();
  const closed = setup(storage, false);
  await Promise.resolve();
  assert.equal(closed.socket, undefined);
});

test('cached pages reconnect only visible Desktop panels and never restore control', async () => {
  for (const mode of ['popup', 'pinned', 'closed']) {
    const env = setup();
    await env.frame();
    const { element, context, socket, transports } = env;
    if (mode === 'pinned') element('desktop-pin').onclick();
    element('desktop-control').onclick();
    if (mode === 'closed') element('desktop-close').onclick();
    context.window.pagehide();
    context.window.pageshow({ persisted: true });
    env.preview.available(true);
    await Promise.resolve();
    if (mode === 'closed') {
      assert.equal(transports.length, 1);
      assert.equal(element('desktop-preview').hidden, true);
      continue;
    }
    assert.equal(transports.length, 2);
    assert.notEqual(env.socket, socket);
    await env.frame();
    assert.equal(env.socket.viewOnly, true);
    assert.equal(element('desktop-preview').hidden, false);
    assert.equal(env.preview.inPopup, mode === 'popup');
  }
});

test('Mac authentication, view-only start, control and background timeout', async () => {
  const env = setup();
  await Promise.resolve();
  const { socket, element, document } = env;
  assert.equal(socket.url, 'wss://test/ws/desktop/vnc');
  socket.credentialsrequired({ detail: { types: ['username', 'password'] } });
  element('desktop-user').value = 'test';
  element('desktop-password').value = 'example';
  element('desktop-login').onsubmit({ preventDefault() {} });
  assert.equal(socket.credentials.username, 'test');
  socket.connect();
  assert.equal(socket.credentials.password, undefined);
  assert.equal(socket.viewOnly, true);
  const pan = element('desktop-pan');
  pan.onwheel({ preventDefault() {}, deltaY: -500, clientX: 200, clientY: 100 });
  const view = element('desktop-view').style;
  const before = { ...view };
  assert.ok(parseFloat(view.width) > 200);
  element('desktop-control').onclick();
  assert.equal(socket.viewOnly, false);
  assert.equal(socket.showDotCursor, true);
  assert.equal(socket.focusOptions.preventScroll, true);
  assert.deepEqual(view, before);
  assert.equal(element('desktop-fit').hidden, false);
  assert.equal(element('desktop-fit').disabled, false);
  element('desktop-fit').onclick();
  assert.equal(element('desktop-fit').disabled, true);
  assert.equal(element('desktop-fit').hidden, false);
  assert.equal(view.width, '');
  assert.equal(view.transform, '');
  element('desktop-keyboard').onclick();
  element('desktop-keys').onkeydown({ key: 'Enter', preventDefault() {} });
  assert.equal(socket.key, 0xff0d);
  element('desktop-enter').onclick();
  assert.equal(socket.key, 0xff0d);
  document.hidden = true;
  document.visibilitychange();
  assert.equal(socket.closed, undefined);
  assert.equal(socket.viewOnly, true);
  assert.equal(env.timer.ms, 3600000);
  env.timer.fn();
  assert.equal(socket.closed, true);
  socket.connect();
  assert.equal(element('desktop-preview').hidden, true);
});

test('closing during module load cancels connection', async () => {
  const env = setup();
  env.preview.close();
  await Promise.resolve();
  assert.equal(env.socket, undefined);
});

test('pin moves the live viewer to chat and survives dismissal', async () => {
  const env = setup();
  await env.frame();
  const { preview, popup, element, socket } = env;
  const panel = element('desktop-preview');
  assert.equal(panel.parentElement, popup);
  assert.equal(element('desktop-pin').parentElement, element('actions'));
  element('desktop-expand').onclick();
  assert.equal(element('desktop-expand').parentElement, element('actions'));
  assert.equal(panel.parentElement, element('body'));
  element('desktop-expand').onclick();
  assert.equal(panel.parentElement, popup);
  element('desktop-pin').onclick();
  assert.equal(panel.parentElement, element('view-chat'));

  assert.equal(preview.inPopup, false);
  preview.show(popup, preview.leave);
  preview.leave();
  assert.equal(panel.parentElement, element('view-chat'));
  assert.equal(socket.closed, undefined);
  element('desktop-close').onclick();
  assert.equal(socket.closed, undefined);
  preview.show(popup, preview.leave);
  assert.equal(env.socket, socket);
  assert.equal(env.timer, null);
  element('desktop-disconnect').onclick();
  assert.equal(socket.closed, true);
});

test('status polling preserves Desktop and switching to Flows hides the session', async () => {
  const env = setup();
  await env.frame();
  const { context, popup, socket, element } = env;
  const app = require('node:fs').readFileSync('ui/app.js', 'utf8');
  Object.assign(context, {
    procStatusPopup: popup, procPopupView: 'desktop', currentView: 'chat',
    renderProcFlows: () => 'Flow list',
  });
  popup.contains = () => false;
  popup.querySelectorAll = () => [];
  vm.runInContext(app.slice(app.indexOf('function closeProcPopup()'), app.indexOf('let procPopupOpenedAt')), context);
  context.renderProcPopup([], []);
  assert.equal(popup.innerHTML, undefined);
  context.procPopupView = 'flows';
  context.renderProcPopup([], []);
  assert.equal(socket.closed, undefined);
  assert.equal(element('desktop-preview').hidden, true);
  assert.deepEqual(
    Array.from(popup.innerHTML.matchAll(/<button [^>]*data-proc-view="[^"]+"[^>]*>(.*?)<\/button>/g), match => match[1]),
    ['Status', 'Flows', 'Preview', 'Desktop']
  );
  context.window.desktopPreview.available(false);
  context.renderProcPopup([], []);
  assert.doesNotMatch(popup.innerHTML, /data-proc-view="desktop"/);
});

test('/desk opens Desktop once and handles unavailable hosts locally', async () => {
  const app = require('node:fs').readFileSync('ui/app.js', 'utf8');
  const start = app.indexOf('function parseCommand(');
  const end = app.indexOf('\n}', app.indexOf('async function handleCommand(')) + 2;
  const views = [], errors = [];
  const { preview: desktopPreview, element } = setup();
  desktopPreview.leave();
  const ctx = vm.createContext({
    window: { desktopPreview }, shoreEnabled: false,
    toggleProcPopup(view) { views.push(view); },
    reportComposerError(message) { errors.push(message); },
  });
  vm.runInContext(app.slice(start, end), ctx);
  const cmd = ctx.parseCommand(' /Desk ');
  assert.equal(cmd.command, 'desk');
  assert.equal(ctx.parseCommand('/desktop'), null);
  await ctx.handleCommand(cmd);
  desktopPreview.show(element("proc-status-popup"), desktopPreview.leave);
  await ctx.handleCommand(cmd);
  desktopPreview.available(false);
  await ctx.handleCommand(cmd);
  assert.deepEqual(views, ['desktop']);
  assert.match(errors[0], /unavailable/);
});

test('failed login can retry without stale events closing the next session', async () => {
  const env = setup();
  await Promise.resolve();
  const old = env.socket;
  old.securityfailure();
  old.ondisconnect();
  assert.match(env.element('desktop-state').textContent, /rejected sign-in/);
  await env.element('desktop-retry').onclick();
  env.socket.connect();
  old.ondisconnect();
  assert.equal(env.element('desktop-state').textContent, 'Viewing Mac');
});

test('missing local VNC server explains Mac setup and offers retry', async () => {
  const env = setup();
  await Promise.resolve();
  env.transports[0].onclose({ code: 4503 });
  env.socket.ondisconnect();
  assert.match(env.element('desktop-state').textContent, /VNC server.*System Settings.*Screen Sharing/);
  assert.equal(env.element('desktop-retry').hidden, false);
});

test('display selection matches stacked Retina and external display coordinates', () => {
  const { context } = setup();
  const displays = [
    { id: '1', x: 0, y: 0, width: 2056, height: 1329, scale: 2 },
    { id: '5', x: -269, y: -1440, width: 2560, height: 1440, scale: 1 },
  ];
  const pixels = context.desktopLayout(displays, 4381, 4098);
  assert.equal(pixels.rects[0].x, 269);
  assert.equal(pixels.rects[0].y, 1440);
  assert.equal(pixels.rects[0].width, 4112);
  assert.equal(pixels.rects[1].x, 0);
  assert.equal(context.desktopLayout(displays, 2560, 2769).rects[0].width, 2056);
  assert.equal(context.desktopLayout(displays, 1920, 1080), null);
});

test('reopen checks elapsed time even if the browser suspended the timer', async () => {
  const env = setup();
  await env.frame();
  const { socket, preview, popup } = env;
  preview.leave();
  env.advance(3600001);
  preview.show(popup, preview.leave);
  await Promise.resolve();
  assert.equal(socket.closed, true);
  assert.notEqual(env.socket, socket);
});

test('a dropped hidden session stays hidden and does not reconnect on its own', async () => {
  const env = setup();
  await env.frame();
  env.preview.leave();
  env.socket.ondisconnect();
  assert.equal(env.element('desktop-preview').hidden, true);
  assert.equal(env.timer, null);
});

test('Mac sign-in preserves a browser-filled account over the last username', async () => {
  const env = setup();
  await Promise.resolve();
  env.context.localStorage.setItem('squid.desktop.username', 'previous');
  env.element('desktop-user').value = 'autofilled';
  env.element('desktop-password').value = 'dummy';
  env.socket.credentialsrequired({ detail: { types: ['username', 'password'] } });
  assert.equal(env.socket.credentials, undefined);
  env.element('desktop-login').onsubmit({ preventDefault() {} });
  assert.equal(env.element('desktop-password').value, '');
  assert.equal(env.socket.credentials.username, 'autofilled');
  assert.equal(env.socket.credentials.password, 'dummy');
  env.socket.connect();
  assert.equal(env.socket.credentials.password, undefined);
});

test('only successful Mac sign-in remembers the username and never the password', async () => {
  const env = setup();
  await Promise.resolve();
  const { element, context, preview, popup } = env;
  const prompt = () => env.socket.credentialsrequired({ detail: { types: ['username', 'password'] } });
  prompt();
  element('desktop-user').value = 'saved-user';
  element('desktop-password').value = 'dummy';
  element('desktop-login').onsubmit({ preventDefault() {} });
  assert.equal(context.localStorage.getItem('squid.desktop.username'), undefined);
  env.socket.connect();
  assert.equal(context.localStorage.getItem('squid.desktop.username'), 'saved-user');
  assert.doesNotMatch(JSON.stringify(context.localStorage), /dummy/);
  element('desktop-disconnect').onclick();
  element('desktop-user').value = '';
  preview.show(popup, preview.leave);
  await Promise.resolve();
  prompt();
  assert.equal(element('desktop-user').value, 'saved-user');
});

test('continuous dragging samples the latest viewport without postponing updates', async () => {
  const env = setup();
  await env.frame();
  const { element, socket } = env;
  const pan = element('desktop-pan');
  const canvas = element('canvas');
  let offset = 0;
  canvas.width = 800;
  canvas.height = 400;
  canvas.getBoundingClientRect = () => ({ left: -offset, top: 0, right: 800 - offset, bottom: 400, width: 800, height: 400 });
  element('desktop-stage').getBoundingClientRect = element('desktop-crop').getBoundingClientRect =
    () => ({ left: 0, top: 0, right: 400, bottom: 200 });
  const requests = [];
  socket.setUpdateRegion = (...bounds) => requests.push(bounds);
  const point = { pointerId: 1, button: 0, clientX: 200, clientY: 100 };
  pan.onwheel({ ...point, deltaY: -500, preventDefault() {} });
  env.timer.fn();
  pan.onpointerdown(point);
  pan.onpointermove({ ...point, clientX: 190 });
  const first = env.timer;
  offset = 30;
  pan.onpointermove({ ...point, clientX: 170 });
  assert.equal(env.timer, first);
  first.fn();
  assert.deepEqual(requests.at(-1), [30, 0, 400, 200]);
  pan.onpointermove({ ...point, clientX: 160 });
  assert.notEqual(env.timer, first);
});

test('remote keyboard actions share click recovery and skip local edits', async () => {
  const env = setup();
  await env.frame();
  const { socket, element } = env;
  element('desktop-control').onclick();
  element('desktop-keyboard').onclick();
  const keys = element('desktop-keys');
  const initial = env.timer;
  keys.value = 'a';
  keys.onkeydown({ key: 'Backspace' });
  assert.equal(env.timer, initial);
  let requests = 0;
  socket._requestFreshFrame = () => requests++;
  for (const key of ['Enter', 'Backspace', 'Tab']) {
    const before = env.timer;
    keys.onkeydown({ key, preventDefault() {} });
    assert.notEqual(env.timer, before);
    assert.equal(env.timer.ms, 600);
    env.advance(600);
    env.timer.fn();
  }
  assert.equal(requests, 3);
  element('desktop-enter').onclick();
  assert.equal(socket.key, 0xff0d);
  const stats = socket.options.streamStats;
  stats.rect([0, 0, 10, 10], 0, 0, 5, 5, 'ZRLE');
  stats.processed(2, true, stats.bytes);
  env.advance(600);
  env.timer.fn();
  assert.equal(requests, 3);
});

test('submitted text refreshes a quiet desktop once without replaying input', async () => {
  const env = setup();
  await env.frame();
  const { element, socket } = env;
  let requests = 0;
  const sent = [];
  socket._requestFreshFrame = () => requests++;
  env.context.RFB.prototype.sendKey = key => sent.push(key);
  element('desktop-control').onclick();
  element('desktop-keyboard').onclick();
  function submit() {
    element('desktop-keys').value = 'x';
    element('desktop-enter').onclick();
    env.advance(env.timer.ms);
  }
  env.transports[0].onmessage({ data: { byteLength: 20 } });
  submit();
  env.timer.fn();
  assert.equal(requests, 1);
  assert.deepEqual(sent, [120, 0xff0d]);
  submit();
  env.transports[0].onmessage({ data: { byteLength: 100 } });
  env.timer.fn();
  assert.equal(requests, 1);
  submit();
  const pending = env.timer;
  env.preview.close();
  pending.fn();
  assert.equal(requests, 1);
});

test('Desktop masking preserves the draft and selection without sending keys', async () => {
  const env = setup();
  await env.frame();
  const { element, socket } = env;
  element('desktop-control').onclick();
  element('desktop-keyboard').onclick();
  const keys = element('desktop-keys'), mask = element('desktop-mask');
  const input = require('node:fs').readFileSync('ui/index.html', 'utf8').match(/<input id="desktop-keys"[^>]+>/)[0];
  assert.match(input, /type="text"/);
  assert.match(input, /autocomplete="off"/);
  assert.match(input, /data-1p-ignore/);
  assert.equal(keys.type, 'text');
  assert.equal(keys.autocomplete, 'off');
  keys.value = 'draft';
  keys.selectionStart = 1;
  keys.selectionEnd = 3;
  keys.setSelectionRange = (a, b) => assert.deepEqual([a, b], [1, 3]);
  mask.onclick();
  assert.equal(keys.type, 'password');
  assert.equal(keys.autocomplete, 'current-password');
  assert.equal(mask.title, 'Show typed text');
  mask.onclick();
  assert.equal(keys.type, 'text');
  assert.equal(keys.autocomplete, 'off');
  assert.equal(keys.value, 'draft');
  mask.onclick();
  keys.value = 'filled';
  keys.oninput?.({});
  element('desktop-keyboard').onclick();
  assert.equal(keys.value, '');
  assert.equal(keys.type, 'text');
  assert.equal(keys.autocomplete, 'off');
  assert.equal(socket.key, undefined);
});

test('empty desktop buttons and keyboard actions send standalone keys without refocusing', async () => {
  const env = setup();
  await env.frame();
  const { element, socket } = env;
  element('desktop-control').onclick();
  element('desktop-keyboard').onclick();
  const keys = element('desktop-keys');
  keys.focus = () => assert.fail('reopened phone keyboard');
  const sent = [];
  socket.sendKey = (...args) => sent.push(args);
  for (const id of ['enter', 'backspace']) {
    const button = element('desktop-' + id);
    let prevented = false;
    button.onpointerdown({ preventDefault() { prevented = true; } });
    assert.ok(prevented);
    assert.equal(sent.length, id === 'enter' ? 0 : 1);
    button.onclick();
  }
  keys.onbeforeinput({ inputType: 'insertParagraph', preventDefault() {} });
  keys.onbeforeinput({ inputType: 'deleteContentBackward', preventDefault() {} });
  const pair = [[0xff0d, 'Enter'], [0xff08, 'Backspace']];
  assert.deepEqual(sent, [...pair, ...pair]);
});

test('mobile edits stay local until Enter in control mode', async () => {
  const env = setup();
  await env.frame();
  const { element, socket } = env;
  const sent = [];
  socket.sendKey = key => sent.push(key);
  element('desktop-control').onclick();
  element('desktop-keyboard').onclick();
  const keys = element('desktop-keys');
  keys.value = 'Ab!😀';
  keys.oninput?.({});
  keys.oncompositionend?.();
  keys.onkeydown({ key: 'Enter', isComposing: true });
  keys.onbeforeinput({ inputType: 'deleteContentBackward' });
  keys.selectionStart = keys.selectionEnd = keys.value.length;
  keys.setRangeText = (text, start, end) => {
    keys.value = keys.value.slice(0, start) + text + keys.value.slice(end);
  };
  element('desktop-backspace').onclick();
  assert.equal(keys.value, 'Ab!');
  assert.deepEqual(sent, []);
  element('desktop-enter').onclick();
  assert.equal(keys.value, '');
  assert.deepEqual(sent, [65, 98, 33, 0xff0d]);
  keys.onbeforeinput({ inputType: 'deleteContentBackward', preventDefault() {} });
  keys.value = 'x';
  keys.onbeforeinput({ inputType: 'insertLineBreak', preventDefault() {} });
  assert.equal(keys.value, '');
  keys.value = 'a b';
  keys.onkeydown({ key: 'Enter', preventDefault() {} });
  element('desktop-control').onclick();
  keys.value = 'ignored';
  keys.onkeydown({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(sent, [65, 98, 33, 0xff0d, 0xff08, 120, 97, 32, 98]);
});

test('display crop and zoom intersect in framebuffer coordinates', () => {
  const { desktopRegion } = setup().context;
  const box = (left, top, width, height) => ({
    getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }),
  });
  const canvas = { ...box(-400, 0, 800, 200), width: 3200, height: 800 };
  const crop = box(0, 0, 400, 200);
  assert.deepEqual([...desktopRegion(canvas, crop, crop)], [1600, 0, 1600, 800]);
  assert.deepEqual([...desktopRegion(canvas, crop, box(50, 25, 200, 100))], [1800, 100, 800, 400]);
  assert.equal(desktopRegion(canvas, crop, box(500, 0, 100, 100)), null);
});

test('noVNC requests fresh pixels on pan and restricts both update modes', () => {
  const src = require('node:fs').readFileSync('ui/vendor/novnc-1.7.0/core/rfb.js', 'utf8');
  const RFB = vm.runInNewContext(src.slice(src.indexOf('export default class RFB'))
    .replace('export default ', '') + '\nRFB', { EventTargetMixin: class {} });
  const { desktopClient, desktopStats } = setup().context;
  const stats = desktopStats();
  const packets = [];
  let packet = [];
  const client = Object.assign(Object.create(desktopClient(RFB).prototype), {
    _streamStats: stats,
    _regionalUpdates: true, _rfbConnectionState: 'connected', _fbWidth: 800, _fbHeight: 400,
    _FBU: { rects: 1 }, _framebufferUpdate: () => true,
    _sock: {
      sQpush8(v) { packet.push(Number(v)); }, sQpush16(v) { packet.push(v); },
      flush() { packets.push(packet); packet = []; },
    },
  });
  client.setUpdateRegion(400, 0, 400, 400);
  client.setUpdateRegion(400, 0, 400, 400);
  client._normalMsg();
  client._enabledContinuousUpdates = true;
  client.setUpdateRegion(450, 20, 200, 100);
  client._supportsContinuousUpdates = true;
  client._FBU.rects = 0;
  client._sock.rQshift8 = () => 150;
  client._normalMsg();
  assert.equal(client._enabledContinuousUpdates, false);
  client._FBU.rects = 1;
  client._normalMsg();
  client.setUpdateRegion(460, 30, 200, 100);
  client.setUpdateRegion(0, 0, 100, 100);
  client.setUpdateRegion(0, 0, 800, 400);
  assert.equal(stats.refreshes, 2);
  assert.equal(stats.partial, 4);
  assert.deepEqual(packets, [
    [3, 1, 400, 0, 400, 400],
    [150, 1, 450, 20, 200, 100],
    [3, 0, 450, 20, 200, 100], [3, 1, 450, 20, 200, 100],
    [3, 0, 460, 120, 200, 10], [3, 0, 650, 30, 10, 90],
    [3, 0, 0, 0, 100, 100],
    [3, 0, 0, 100, 800, 300], [3, 0, 100, 0, 700, 100],
  ]);

  // Zooming into an already covered region must replace sampled pixels.
  client.sampleStep = 2;
  client._canvas = { getBoundingClientRect: () => ({ width: 800 }) };
  client._rawChannel = { readyState: 1, send: text => packets.push(text) };
  client.setUpdateRegion(100, 50, 400, 200);
  assert.deepEqual(packets.slice(-2), ['scale 1', [3, 0, 100, 50, 400, 200]]);
  client.sampleStep = 2;
  client.setUpdateRegion(100, 50, 400, 200);
  assert.deepEqual(packets.slice(-2), ['scale 1', [3, 0, 100, 50, 400, 200]]);
  assert.equal(packets.length, 13);
});

test('first request can target the saved Mac display before connect', async () => {
  const env = setup();
  env.context.localStorage.setItem('squid.desktop.display', '1');
  env.context.fetch = async () => ({ ok: true, json: async () => [
    { id: '1', x: 0, y: 0, width: 2056, height: 1329, scale: 2 },
    { id: '5', x: -269, y: -1440, width: 2560, height: 1440, scale: 1 },
  ] });
  await new Promise(resolve => setImmediate(resolve));
  const region = env.socket.options.initialRegion;
  assert.deepEqual([...region(4381, 4098)], [269, 1440, 4112, 2658]);
  assert.equal(region(1920, 1080), null);
});

test('stream stats count a fragmented rectangle once and exclude queued next-frame bytes', async () => {
  const env = setup();
  await env.frame();
  const stats = env.socket.options.streamStats;
  const src = require('node:fs').readFileSync('ui/vendor/novnc-1.7.0/core/rfb.js', 'utf8');
  const RFB = vm.runInNewContext(src.slice(src.indexOf('export default class RFB'))
    .replace('export default ', '') + '\nRFB', { EventTargetMixin: class {}, encodingName: () => 'Raw' });
  const fields = [1, 50, 0, 100, 100];
  const bounds = [0, 0, 100, 100];
  stats.refresh(bounds);
  let unread = 1012, complete = false;
  const client = Object.assign(Object.create(RFB.prototype), {
    _FBU: { rects: 0, encoding: null }, _streamStats: stats, _updateRegion: bounds,
    _decoders: { 0: {} }, _display: { pending: () => false, flip() {} },
    _sock: { rQwait: () => false, rQskipBytes() {}, rQshift16: () => fields.shift(),
      rQshift32: () => 0, rQlen: () => unread },
    _handleRect: () => complete,
  });
  env.transports[0].onmessage({ data: new ArrayBuffer(1016) });
  assert.equal(client._framebufferUpdate(), false);
  env.transports[0].onmessage({ data: new ArrayBuffer(39008) });
  complete = true;
  unread = 8;
  assert.equal(client._framebufferUpdate(), true);
  assert.equal(stats.peak, 40016);
  assert.equal(stats.pixels, 10000);
  env.element('desktop-live').onclick();
  assert.match(env.element('desktop-stats').textContent, /Raw · 50.0% outside request/);
  env.element('desktop-live').onclick();
  assert.equal(env.element('desktop-stats').hidden, true);
  stats.refresh([0, 0, 200, 100]);
  assert.equal(stats.outside, 0);
});

test('Desktop timings exclude queued frames, empty updates and fragment wait time', () => {
  const env = setup();
  const stats = env.context.desktopStats();
  const pixels = () => stats.rect([0, 0, 10, 10], 0, 0, 10, 10, 'ZRLE');
  stats.bytes = 100;
  stats.input();
  env.advance(10);
  pixels();
  stats.processed(3, true, 90);
  stats.processed(1, true, 100);
  assert.doesNotMatch(stats.summary(), /input →/);
  pixels();
  stats.processed(2, false, 104);
  env.advance(80);
  stats.processed(4, true, 104);
  assert.match(stats.summary(), /input → next update p50\/p95 90\/90 ms \(1\)/);
  assert.match(stats.summary(), /frame processing p50\/p95 3\/6 ms \(2\)/);
  stats.input();
  env.advance(6000);
  pixels();
  stats.processed(1, true, 150);
  assert.match(stats.summary(), /90\/90 ms \(1\)/);
});

test('Desktop batches tap and typing packets in order before the next event', async () => {
  const sent = [];
  const socket = { send(data) { sent.push([...data]); } };
  setup().context.batchDesktopInput(socket);
  const pointer = new Uint8Array(6);
  pointer[0] = 5;
  for (const mask of [0, 1, 0]) {
    pointer[1] = mask;
    socket.send(pointer);
  }
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 18);
  assert.deepEqual([sent[0][1], sent[0][7], sent[0][13]], [0, 1, 0]);
  const key = new Uint8Array(8);
  key[0] = 4;
  for (let i = 0; i < 22; i++) socket.send(key);
  socket.send(Uint8Array.of(3, 1));
  assert.deepEqual(sent.map(p => p.length), [18, 176, 2]);
  for (let i = 0; i < 513; i++) socket.send(key);
  await Promise.resolve();
  assert.deepEqual(sent.slice(3).map(p => p.length), [4096, 8]);
});

test('touch aims above the finger, preserves zoom and cancels clicks on pinch', async () => {
  const env = setup();
  await env.frame();
  const { element, socket } = env;
  const stage = element('desktop-stage'), pan = element('desktop-pan');
  for (const el of [stage, element('desktop-crop'), element('canvas')]) {
    el.getBoundingClientRect = () => ({ left: 10, top: 20, right: 410, bottom: 220, width: 400, height: 200 });
  }
  const clicks = [];
  const moves = [];
  socket._handleMouseMove = (...args) => moves.push(args);
  socket._handleMouseButton = (...args) => clicks.push(args);
  element('desktop-cursor-dot').animate = () => ({ cancel() {} });
  const event = { button: 0, pointerId: 1, clientX: 100, clientY: 120, timeStamp: 0 };
  pan.onwheel({ ...event, preventDefault() {}, deltaY: -500 });
  const width = element('desktop-view').style.width;
  for (let i = 0; i < 2; i++) {
    pan.onpointerdown(event);
    pan.onpointerup(event);
  }
  assert.equal(element('desktop-view').style.width, width);
  element('desktop-control').onclick();
  stage.setPointerCapture = () => {};
  assert.equal(element('desktop-cursor').style.width, '120px');
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown']) {
    let stopped = false, prevented = false;
    stage.listeners[type]({ ...event, pointerType: 'touch', cancelable: true,
      stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } });
    assert.ok(stopped && prevented, type);
  }
  stage.listeners.pointermove({ pointerType: 'mouse' });
  assert.deepEqual(moves, [[90, 60]]);
  assert.equal(stage.classList.contains('aiming'), true);
  pan.onpointerup(event);
  assert.equal(stage.classList.contains('aiming'), false);
  pan.onpointerdown(event);
  pan.onpointercancel(event);
  assert.equal(stage.classList.contains('aiming'), false);
  assert.equal(clicks.length, 0);
  assert.equal(element('desktop-cursor').style.top, '60px');
  for (const timeStamp of [10, 180]) {
    pan.onpointerdown({ ...event, timeStamp });
    pan.onpointerup({ ...event, timeStamp: timeStamp + 50 });
  }
  assert.deepEqual(clicks, [[90,60,1],[90,60,0],[90,60,1],[90,60,0]]);
  assert.equal(element('desktop-view').style.width, width);
  pan.onpointerdown(event);
  pan.onpointerup({ ...event, timeStamp: 700 });
  assert.equal(clicks[4][2], 4);
  pan.onpointerdown(event);
  pan.onpointerdown({ ...event, pointerId: 2 });
  assert.equal(stage.classList.contains('aiming'), false);
  pan.onpointerup({ ...event, pointerId: 2 });
  pan.onpointerup(event);
  assert.equal(clicks.length, 6);
  const touch = (x, y) => ({ ...event, clientX: x, clientY: y });
  pan.onpointerdown(touch(300, 190));
  pan.onpointerup(touch(300, 190));
  assert.equal(element('desktop-cursor').style.top, '130px');
  pan.onpointerdown(touch(280, 100));
  socket._display = { scale: 0.25 };
  pan.onpointermove(touch(300, 190));
  assert.deepEqual(moves.at(-1), [310, 199.875]);
  pan.onpointerup(touch(300, 190));
  assert.equal(clicks.length, 6);
  assert.equal(element('desktop-cursor').style.top, '199.875px');
  pan.onpointerdown(touch(310, 165));
  pan.onpointerup(touch(312, 167));
  assert.deepEqual(clicks.slice(-2), [[310,199.875,1],[310,199.875,0]]);
  assert.equal(element('desktop-cursor').hidden, false);
  element('desktop-control').onclick();
  assert.equal(element('desktop-cursor').hidden, true);
});

test('hover retries a missing repaint without clicking', async () => {
  const env = setup();
  await env.frame();
  const { socket, element } = env;
  element('desktop-control').onclick();
  let requests = 0;
  socket._requestFreshFrame = () => requests++;
  socket.options.streamStats.bytes = 100;
  socket._handleMouseMove(90, 60);
  assert.deepEqual(socket.move, [90, 60]);
  env.advance(env.timer.ms);
  env.timer.fn();
  assert.equal(requests, 1);
  assert.ok(!socket._mouseButtonMask);
});

test('click recovery requests pixels once unless a new visible frame arrived', async () => {
  const env = setup();
  await env.frame();
  const { socket, element } = env;
  element('desktop-control').onclick();
  let requests = 0;
  socket._requestFreshFrame = () => requests++;
  const stats = socket.options.streamStats;
  stats.bytes = 100;
  function click() {
    socket._handleMouseButton(1, 2, 1);
    socket._handleMouseButton(1, 2, 0);
    env.advance(env.timer.ms);
  }
  click();
  stats.rect([0, 0, 10, 10], 0, 0, 5, 5, 'ZRLE');
  stats.processed(2, true, 90);
  stats.processed(1, true, 100);
  env.timer.fn();
  assert.equal(requests, 1);
  assert.equal(socket._mouseButtonMask, 0);
  click();
  stats.rect([0, 0, 10, 10], 0, 0, 5, 5, 'ZRLE');
  stats.processed(2, true, 100);
  env.timer.fn();
  assert.equal(requests, 1);
  stats.bytes = 200;
  click();
  const timer = env.timer;
  env.preview.close();
  timer.fn();
  assert.equal(requests, 1);
});

test('Desktop uses remote cursor shapes when visible and a system pointer otherwise', () => {
  const { desktopClient, document } = setup().context;
  let paints = 0;
  const Client = desktopClient(class { _refreshCursor() { paints++; } });
  const client = new Client();
  client._canvas = { style: { cursor: 'none' } };
  client._cursor = { _canvas: { parentNode: document.body } };
  client._cursorImage = { rgbaPixels: [0, 0, 0, 255] };
  client._refreshCursor();
  client._refreshCursor();
  assert.equal(paints, 0);
  assert.equal(client._canvas.style.cursor, 'default');
  client._cursor._canvas.parentNode = null;
  client._canvas.style.cursor = 'none';
  client._refreshCursor();
  assert.equal(paints, 1);
  client._cursorImage.rgbaPixels = [0, 0, 0, 0];
  client._refreshCursor();
  assert.equal(client._canvas.style.cursor, 'default');
  assert.equal(paints, 1);
});

test('a dropped desktop resumes the same decoder in view-only mode without replaying keys', async () => {
  const env = setup();
  await Promise.resolve();
  const { socket, transports, element } = env;
  const sent = [];
  function handshake(ws) {
    ws.readyState = 1;
    ws.send = data => sent.push(data);
    ws.onopen();
    ws.onmessage({ data: 'token' });
    ws.onmessage({ data: 'live' });
  }
  handshake(transports[0]);
  socket.connect();
  element('desktop-control').onclick();
  transports[0].onmessage({ data: new ArrayBuffer(12) });
  transports[0].readyState = 3;
  transports[0].onclose({ code: 1006 });
  assert.equal(socket.viewOnly, true);
  assert.equal(element('desktop-control').disabled, true);
  socket.channel.send(new Uint8Array([4, 1, 0, 0, 0, 0, 0, 32]));
  await Promise.resolve();
  env.timer.fn();
  let refreshed = 0;
  socket._requestFreshFrame = () => refreshed++;
  handshake(transports[1]);
  assert.deepEqual(sent, ['open', 'frame 0 800 600', 'ready', 'token 1']);
  assert.equal(refreshed, 1);
  assert.equal(element('desktop-control').disabled, false);
  assert.equal(env.socket, socket);
  socket.channel.close();
  assert.equal(sent.at(-1), 'stop');
});

test('restored noVNC accepts ServerInit and requests independent fresh pixels', () => {
  const src = require('node:fs').readFileSync('ui/vendor/novnc-1.7.0/core/rfb.js', 'utf8');
  const RFB = vm.runInNewContext(src.slice(src.indexOf('export default class RFB'))
    .replace('export default ', '') + '\nRFB', {
      EventTargetMixin: class {}, Log: { Debug() {}, Info() {} }, decodeUTF8: s => s,
    });
  const { desktopClient } = setup().context;
  const packets = [];
  let packet = [], pos = 0;
  const header = Buffer.from('032002582018000100ff00ff00ff00081000000000000000', 'hex');
  const sock = {
    rQwait: (_, n) => pos + n > header.length,
    rQshift8: () => header[pos++],
    rQshift16: () => header.readUInt16BE((pos += 2) - 2),
    rQshift32: () => header.readUInt32BE((pos += 4) - 4),
    rQskipBytes(n) { pos += n; }, rQshiftStr: () => '',
    sQpush8(v) { packet.push(Number(v)); }, sQpush16(v) { packet.push(v); },
    sQpush32(v) { packet.push(v); }, flush() { packets.push(packet); packet = []; },
  };
  const client = Object.assign(Object.create(desktopClient(RFB).prototype), {
    _rawChannel: { restoring: true }, _sock: sock, _viewOnly: true,
    _rfbConnectionState: 'connecting', _rfbInitState: '',
    _setDesktopName() {}, _resize(w, h) { this._fbWidth = w; this._fbHeight = h; },
    _updateConnectionState(state) { this._rfbConnectionState = state; },
  });
  client._socketOpen();
  client._initMsg();
  assert.equal(client._rfbConnectionState, 'connected');
  assert.deepEqual(packets.map(p => p[0]), [0, 2, 3]);
  assert.deepEqual(packets[2], [3, 0, 0, 0, 800, 600]);
});

test('touch sampling restores detail on zoom and expands partial edge blocks', () => {
  const { context } = setup();
  context.window.devicePixelRatio = 3;
  assert.equal(context.desktopSampleStep(1405, 390), 2);
  assert.equal(context.desktopSampleStep(1405, 780), 1);
  assert.equal(context.desktopSampleStep(5000, 390), 4);
  const decoder = context.sampledDesktopDecoder(2);
  const rows = [], data = [];
  const sock = { rQwait: (_, n) => data.length < n, rQshiftBytes: n => data.splice(0, n) };
  const display = { blitImage(x, y, w, h, block) {
    rows.push([x, y, w, h, ...block.slice(0, w*h*4).filter((_, i) => i % 4 === 0)]);
  }};
  data.push(1,0,0,0,2,0,0,0);
  assert.equal(decoder.decodeRect(5, 8, 3, 3, sock, display), false);
  data.push(3,0,0,0,4,0,0,0);
  assert.equal(decoder.decodeRect(5, 8, 3, 3, sock, display), true);
  assert.deepEqual(rows, [[5,8,3,2,1,1,2,1,1,2], [5,10,3,1,3,3,4]]);
});

test('full refresh counts complete coverage once, excluding queued frames and duplicates', () => {
  const env = setup();
  let start = 10;
  const stats = env.context.desktopStats(() => null, () => start);
  const bounds = [10, 20, 100, 50];
  stats.bytes = 20;
  stats.refresh(bounds);
  stats.rect(bounds, ...bounds, 'Raw');
  stats.processed(1, true, start);
  start = 20;
  for (let i = 0; i < 2; i++) {
    env.advance(30);
    stats.rect(bounds, 0, 0, 80, 100, 'Raw');
    stats.processed(1, true, start);
  }
  assert.doesNotMatch(stats.summary(), /full refresh p50/);
  stats.rect(bounds, 80, 20, 30, 50, 'Raw');
  stats.processed(1, false, start);
  assert.doesNotMatch(stats.summary(), /full refresh p50/);
  env.advance(40);
  stats.processed(1, true, start);
  assert.match(stats.summary(), /full refresh p50\/p95 100\/100 ms \(1\)/);
});

test('wire samples stay outside the decoder and the resume token', async () => {
  const env = setup();
  await Promise.resolve();
  const ws = env.transports[0], sent = [];
  ws.readyState = 1;
  ws.send = value => sent.push(value);
  ws.onopen();
  for (const data of ['wire 0 100', 'token', 'live', 'wire 125000 1100']) ws.onmessage({ data });
  env.socket.connect();
  env.element('desktop-live').onclick();
  const summary = env.element('desktop-stats').textContent;
  assert.match(summary, /0.13 MB WS payload · 1.00 Mbps/);
  assert.equal(env.socket.options.streamStats.bytes, 0);
  assert.equal(sent.at(-1), 'wire');
  assert.equal(sent.some(value => String(value).startsWith('frame NaN')), false);
});

test('desktop gestures blur only the prompt composer in view and control modes', async () => {
  const env = setup();
  await env.frame();
  env.socket._handleMouseMove = () => {};
  const { element, document } = env;
  const pan = element('desktop-pan');
  const point = { pointerId: 1, pointerType: 'touch', button: 0, clientX: 100, clientY: 100 };
  element('input').blur = () => { document.activeElement = document.body; };
  element('desktop-keys').blur = () => assert.fail('blurred remote keyboard');
  for (const control of [false, true]) {
    if (control) element('desktop-control').onclick();
    document.activeElement = element('input');
    pan.onpointerdown(point);
    assert.equal(document.activeElement, document.body);
    pan.onpointercancel(point);
    document.activeElement = element('desktop-keys');
    pan.onpointerdown(point);
    pan.onpointercancel(point);
    assert.equal(document.activeElement, element('desktop-keys'));
  }
});

test('Linux desktop identifies the local VNC endpoint and retries view-only', async () => {
  const env = setup(new Map(), true, true);
  await Promise.resolve();
  env.transports[0].onclose({ code: 4503 });
  env.socket.ondisconnect();
  assert.match(env.element('desktop-state').textContent, /127\.0\.0\.1:5901/);
  await env.element('desktop-retry').onclick();
  env.socket.connect();
  assert.equal(env.element('desktop-state').textContent, 'Viewing Linux desktop');
  assert.equal(env.socket.viewOnly, true);
});
