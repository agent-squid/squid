const { test, expect } = require('@playwright/test');

// Backend mocks must not be replaced by a service-worker activation reload.
test.use({ serviceWorkers: 'block' });

// ── SSE helpers ───────────────────────────────────────────────────────────────

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  'X-Accel-Buffering': 'no',
};

function sse(...events) {
  return events.map(({ event, data }) => {
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    const fields = str.split('\n').map(line => `data: ${line}\n`).join('');
    return `${event ? `event: ${event}\n` : ''}${fields}\n`;
  }).join('');
}

const META  = { event: 'meta',  data: { agent: 'claude', backend: 'claude', msg_id: 1, adhoc: false } };
const STATS = { event: 'stats', data: { session_id: 'test-sid', input_tokens: 10, output_tokens: 5, adhoc: false, lookback: 0 } };
const DONE  = { event: 'done',  data: '' };

// ── mock setup ────────────────────────────────────────────────────────────────

async function mockBackend(page) {
  // Exercise SSE turn streaming; dedicated WebSocket tests override this route.
  await page.route('**/config/realtime', r => r.fulfill({ json: { transport: 'sse' } }));
  await page.route('**/health',        r => r.fulfill({ json: { status: 'ok', boot_time: new Date().toISOString() } }));
  await page.route('**/history**',     r => r.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/quota**',       r => r.fulfill({ json: {} }));
  await page.route('**/topics',        r => r.fulfill({ json: [] }));
  await page.route('**/topics/*/memory', r => r.fulfill({ json: {
    topic: 'squid', exists: true, content: '---\nsquid:\n  code_roots_skipped: true\n---\n', path: '~/.squid/context/topics/squid/memory.md',
    squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
  }}));
  await page.route('**/topics/**',     r => r.fulfill({ json: [] }));
  await page.route('**/config/agents', r => r.fulfill({ json: [] }));
  await page.route('**/chat/*/status', r => r.fulfill({ json: { status: 'pending', content: '' } }));
}

// Returns { intercepted, fulfill } — intercepted resolves when the /chat
// request is received; calling fulfill(body) sends the SSE response.
function holdChat(page) {
  let _fulfill;
  const intercepted = new Promise(resolve => {
    page.route('**/chat', route => {
      _fulfill = body => route.fulfill({ status: 200, headers: SSE_HEADERS, body });
      resolve();
    });
  });
  return { intercepted, fulfill: body => _fulfill(body) };
}

async function sendMsg(page, text = 'hello') {
  await page.fill('#input', text);
  await page.keyboard.press('Enter');
}

async function setPageHidden(page, hidden) {
  await page.evaluate(hiddenValue => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hiddenValue });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

// Pause so you can see what's on screen before moving on
const look = (page, ms = 2500) => page.waitForTimeout(ms);

// ── selectors ─────────────────────────────────────────────────────────────────

const THINKING  = '.msg.assistant.msg-thinking';
const RESPONSE  = '.msg.assistant:not(.msg-thinking)';
const MSG_ERROR = '.msg-error';

// ── tests ─────────────────────────────────────────────────────────────────────

test('response images open a zoomable viewer and return focus on close', async ({ page }) => {
  await mockBackend(page);
  const chat = holdChat(page);
  await page.goto('/');
  await sendMsg(page, 'Show an image');
  await chat.intercepted;
  await chat.fulfill(sse(META, {
    data: '![Example image](/favicon.png)\n\n[![Linked image](/favicon.png)](/other-page)',
  }, STATS, DONE));

  const response = page.locator(RESPONSE);
  const trigger = response.getByRole('button', { name: 'Open image: Example image' });
  await expect(response.getByRole('link', { name: 'Linked image' })).toHaveAttribute('href', '/other-page');
  const frame = response.locator('.response-image');
  const inlineControls = frame.getByRole('group', { name: 'Image controls' });
  const inlineCanvas = frame.locator('.media-zoom-viewport > div');
  await page.mouse.move(0, 0);
  await expect(inlineControls).toHaveCSS('opacity', '0');
  await frame.hover();
  await expect(inlineControls).toHaveCSS('opacity', '1');
  const frameBounds = await frame.boundingBox();
  const toolbarBounds = await inlineControls.boundingBox();
  expect(frameBounds.x + frameBounds.width - toolbarBounds.x - toolbarBounds.width).toBeCloseTo(6);
  expect(frameBounds.y + frameBounds.height - toolbarBounds.y - toolbarBounds.height).toBeCloseTo(6);
  await inlineControls.getByRole('button', { name: 'Zoom in' }).click();
  await expect(inlineCanvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
  await page.mouse.move(0, 0);
  await page.locator('#input').focus();
  await expect(inlineControls).toHaveCSS('opacity', '1');
  expect((await frame.boundingBox()).height).toBeCloseTo(frameBounds.height);
  const expand = inlineControls.getByRole('button', { name: 'Expand image' });
  await expand.click();
  const viewer = page.getByRole('dialog', { name: 'Image viewer' });
  await expect(viewer).toHaveId('file-modal-box');
  const close = viewer.getByRole('button', { name: 'Close', exact: true });
  const viewport = viewer.locator('#file-modal-body .media-zoom-viewport');
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(viewport).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  const canvas = viewport.locator(':scope > div');
  await expect(viewer.getByRole('img', { name: 'Example image' })).toBeVisible();
  const desktopBounds = await viewer.boundingBox();
  const desktop = page.viewportSize();
  expect(desktopBounds.x * 2 + desktopBounds.width).toBeCloseTo(desktop.width);
  expect(desktopBounds.y * 2 + desktopBounds.height).toBeCloseTo(desktop.height);
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
  await viewport.press('ArrowRight');
  await expect(canvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 32, 0)');
  await viewer.getByRole('button', { name: 'Reset image view' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  await page.keyboard.press('Control+f');
  expect(await page.evaluate(() => searchPanelOpen)).toBe(false);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(expand).toBeFocused();
  await expect(inlineCanvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
  await inlineControls.getByRole('button', { name: 'Reset image view' }).click();
  await trigger.press('Enter');
  await expect(viewer).toBeVisible();
  const pageScale = await page.evaluate(() => visualViewport.scale);
  const pinchCaptured = await viewport.evaluate(el => {
    const touches = distance => [{ clientX: 0, clientY: 0 }, { clientX: distance, clientY: 0 }];
    el.dispatchEvent(new TouchEvent('touchstart', {
      bubbles: true, touches: touches(40).map((point, identifier) => new Touch({ target: el, identifier, ...point })),
    }));
    const move = new TouchEvent('touchmove', {
      bubbles: true, cancelable: true,
      touches: touches(80).map((point, identifier) => new Touch({ target: el, identifier, ...point })),
    });
    return !el.dispatchEvent(move);
  });
  expect(pinchCaptured).toBe(true);
  await expect(canvas).toHaveCSS('transform', 'matrix(2, 0, 0, 2, 0, 0)');
  expect(await page.evaluate(() => visualViewport.scale)).toBe(pageScale);
  await page.goBack();
  await expect(viewer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => visualViewport.scale)).toBe(pageScale);
  await trigger.press('Enter');
  await expect(canvas).toHaveCSS('transform', 'none');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => viewer.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  const closeBounds = await close.boundingBox();
  expect(390 - closeBounds.x - closeBounds.width).toBeLessThan(16);
  expect(closeBounds.y).toBeLessThan(16);
  const imageBounds = await viewer.getByRole('img', { name: 'Example image' }).boundingBox();
  expect(imageBounds.x * 2 + imageBounds.width).toBeCloseTo(390, 0);
  const previewBounds = await viewport.boundingBox();
  expect(imageBounds.y * 2 + imageBounds.height).toBeCloseTo(previewBounds.y * 2 + previewBounds.height, 0);
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect(close).toBeVisible();
  expect(await close.boundingBox()).toEqual(closeBounds);
  await viewport.press('ArrowRight');
  await expect(canvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 32, 0)');
  expect(await close.boundingBox()).toEqual(closeBounds);
  await close.click();
  await expect(viewer).toHaveCount(0);
});

test('completed Mermaid chat diagrams can be zoomed, panned, and reset', async ({ page }) => {
  await mockBackend(page);
  const chat = holdChat(page);
  await page.goto('/');
  await sendMsg(page, 'Show a flowchart');
  await chat.intercepted;
  await chat.fulfill(sse(META, {
    data: '```mermaid\nflowchart LR\n  A[Start] --> B[Finish]\n```',
  }, STATS, DONE));

  const diagram = page.locator(RESPONSE).locator('.fv-mermaid');
  const viewport = diagram.locator('.media-zoom-viewport');
  const canvas = viewport.locator(':scope > div');
  await expect(viewport.locator('svg')).toBeVisible();
  const chartBounds = await diagram.boundingBox();
  const viewportBounds = await viewport.boundingBox();
  const controls = diagram.getByRole('group', { name: 'Mermaid diagram controls' });
  await page.mouse.move(0, 0);
  await expect(controls).toHaveCSS('opacity', '0');
  await diagram.hover();
  await expect(controls).toHaveCSS('opacity', '1');
  const controlsBounds = await controls.boundingBox();
  expect(viewportBounds).toEqual(chartBounds);
  expect(controlsBounds.width).toBeLessThanOrEqual(162);
  expect(controlsBounds.height).toBeLessThanOrEqual(34);
  expect(chartBounds.x + chartBounds.width - controlsBounds.x - controlsBounds.width).toBeCloseTo(6);
  expect(chartBounds.y + chartBounds.height - controlsBounds.y - controlsBounds.height).toBeCloseTo(6);

  await diagram.getByRole('button', { name: 'Zoom in' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
  await diagram.getByRole('button', { name: 'Zoom out' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');

  const pan = diagram.getByRole('button', { name: 'Pan diagram' });
  await pan.click();
  await expect(pan).toHaveAttribute('aria-pressed', 'true');
  const box = await viewport.boundingBox();
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y + 20);
  await page.mouse.up();
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 40, 20)');

  await viewport.press('ArrowLeft');
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 8, 20)');
  await diagram.getByRole('button', { name: 'Zoom in' }).click();
  await diagram.getByRole('button', { name: 'Reset diagram view' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');

  const expand = diagram.getByRole('button', { name: 'Expand diagram' });
  await viewport.locator('svg').evaluate(svg => { svg.dataset.expansionTest = 'original'; });
  await expand.click();
  const viewer = page.getByRole('dialog', { name: 'Mermaid diagram viewer' });
  await expect(viewer.locator('svg[data-expansion-test="original"]')).toBeVisible();
  await expect(viewer).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(viewport.locator('svg')).toHaveCount(0);
  expect((await viewport.boundingBox()).height).toBeCloseTo(viewportBounds.height);
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect(viewer.locator('.media-zoom-viewport > div')).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(viewport.locator('svg[data-expansion-test="original"]')).toBeVisible();
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  await expect(expand).toBeFocused();
});

test('websocket transport starts and completes a new chat without POST /chat', async ({ page }) => {
  await page.addInitScript(() => {
    window.__chatStartFrame = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          window.__chatStartFrame = frame;
          setTimeout(() => {
            this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, msg_id: 83, flow_run_id: null } });
            setTimeout(() => {
              this.receive({ v: 1, type: 'chat.text', event_id: 1, msg_id: 83, run_seq: 0,
                payload: { text: 'WebSocket response' } });
              this.receive({ v: 1, type: 'chat.done', event_id: 2, msg_id: 83, run_seq: 1, payload: {} });
            });
          });
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  let httpChatRequests = 0;
  await page.route('**/chat', route => {
    httpChatRequests++;
    return route.abort();
  });
  await page.route('**/chat/83/status', route => route.fulfill({ json: {
    id: 83,
    role: 'assistant',
    reply_to: 82,
    topic: 'default',
    agent: 'claude',
    backend: 'claude',
    adhoc: false,
    status: 'done',
    prompt: 'hello over ws',
    content: 'WebSocket response',
    completed_at: new Date().toISOString(),
  }}));

  await page.goto('/');
  await sendMsg(page, 'hello over ws');

  await expect(page.locator(RESPONSE).filter({ hasText: 'WebSocket response' })).toBeVisible();
  expect(httpChatRequests).toBe(0);
  expect(await page.evaluate(() => ({
    type: window.__chatStartFrame?.type,
    hasRequestId: !!window.__chatStartFrame?.request_id,
    message: window.__chatStartFrame?.payload?.message,
  }))).toEqual({ type: 'chat.start', hasRequestId: true, message: 'hello over ws' });
});

test('websocket auto-resolve and worktree events converge the rendered diff', async ({ page }) => {
  await page.addInitScript(() => {
    window.__autoResolveFrame = null;
    window.__activeRealtimeSocket = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__activeRealtimeSocket = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'worktree.auto_resolve') {
          window.__autoResolveFrame = frame;
          // Force global discovery to win the race with command.result.
          this.receive({ v: 1, type: 'message.changed', event_id: 1, msg_id: 91,
            scope: { topic: 'default', agent: 'claude' },
            payload: { role: 'assistant', status: 'pending' } });
        }
      }
      finishAutoResolveCommand() {
        const frame = window.__autoResolveFrame;
        this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
          payload: { ok: true, msg_id: 91, worktree_msg_id: 1,
            agent: 'claude', provider: 'anthropic' } });
      }
      completeAutoResolve() {
        this.receive({ v: 1, type: 'chat.text', event_id: 2, msg_id: 91, run_seq: 0,
          payload: { text: 'Resolved over WebSocket' } });
        this.receive({ v: 1, type: 'chat.done', event_id: 3, msg_id: 91, run_seq: 1, payload: {} });
        this.receive({ v: 1, type: 'worktree.changed', event_id: 4, msg_id: 1,
          payload: { repo: '/tmp/repo/', status: 'resolved' } });
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  await page.route('**/history**', route => route.fulfill({ json: {
    items: [{
      id: 1, topic: 'default', agent: 'claude', backend: 'claude', status: 'done',
      prompt: 'change app', content: 'Original response', timestamp: new Date().toISOString(), adhoc: false,
      context: JSON.stringify([{
        name: 'GitDiff', repo: '/tmp/repo', worktree_repo: '/tmp/worktree', worktree_status: 'conflict',
        worktree_conflicts: ['ui/app.js'], integration_worktree_path: '/tmp/integration',
        file_count: 1, additions: 1, deletions: 0, files: [{ status: 'M', path: 'ui/app.js' }],
        diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+changed',
      }]),
    }],
    has_more: false,
  }}));
  let revertStatus = 'revertable';
  await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
    json: { 'ui/app.js': revertStatus },
  }));
  let resolveStatus = 'pending';
  await page.route('**/chat/91/status', route => route.fulfill({ json: {
    id: 91, role: 'assistant', topic: 'default', agent: 'claude', backend: 'claude', adhoc: true,
    source: 'diff_viewer', status: resolveStatus, prompt: 'Auto-resolve merge conflict',
    content: resolveStatus === 'done' ? 'Resolved over WebSocket' : '',
    completed_at: resolveStatus === 'done' ? new Date().toISOString() : null,
  }}));
  let autoResolveHttpRequests = 0;
  await page.route('**/chat/1/worktree/auto-resolve', route => {
    autoResolveHttpRequests++;
    route.abort();
  });

  await page.goto('/');
  const block = page.locator('.tool-block-history').first();
  await block.getByRole('button', { name: 'Auto-Resolve' }).click({ noWaitAfter: true });
  // message.changed discovers the pending assistant before command.result.
  await expect(page.locator(`${THINKING}[data-msg-id="91"]`)).toHaveAttribute('data-agent', 'claude');
  await page.evaluate(() => window.__activeRealtimeSocket.finishAutoResolveCommand());
  const resolveUser = page.locator('.msg.user').filter({ hasText: 'Auto-resolve merge conflict' });
  await expect(resolveUser).toHaveCount(1);
  expect(await resolveUser.evaluate(el => {
    const messageSiblings = [...el.parentElement.children].filter(child => child.classList.contains('msg'));
    return messageSiblings[messageSiblings.indexOf(el) + 1]?.dataset.msgId;
  })).toBe('91');
  await expect(page.locator('.msg[data-msg-id="91"]')).toHaveCount(1);
  resolveStatus = 'done';
  await page.evaluate(() => window.__activeRealtimeSocket.completeAutoResolve());
  await expect(page.locator(RESPONSE).filter({ hasText: 'Resolved over WebSocket' })).toBeVisible();
  await expect(block.locator('.tool-toggle')).toContainText('Conflict Resolved');
  await expect(block.getByRole('button', { name: 'revert' })).toBeVisible();
  expect(autoResolveHttpRequests).toBe(0);
  expect(await page.evaluate(() => ({
    type: window.__autoResolveFrame?.type,
    payload: window.__autoResolveFrame?.payload,
    hasRequestId: !!window.__autoResolveFrame?.request_id,
  }))).toEqual({
    type: 'worktree.auto_resolve',
    payload: { msg_id: 1, topic: 'default', repo: '/tmp/repo' },
    hasRequestId: true,
  });

  revertStatus = 'reverted';
  await page.evaluate(() => window.__activeRealtimeSocket.receive({
    v: 1, type: 'diff.reverted', event_id: 5, msg_id: 1,
    payload: { repo: '/tmp/repo', files: ['ui/app.js'] },
  }));
  await expect(block.locator('.gitdiff-file-row')).toHaveClass(/gitdiff-file-row--reverted/);
  await expect(block.getByRole('button', { name: 'revert' })).toHaveCount(0);
});

test('websocket tall response scrolls to reveal its top even if the reveal rAF fires late', async ({ page }) => {
  // sendMessage() schedules a one-shot requestAnimationFrame right when the
  // thinking bubble is created, to follow *it* into view. It's guarded by
  // thinkingFrozen so a late-firing callback (completion already rendered
  // and positioned the response bubble by the time the browser gets around
  // to it) no-ops instead of stomping that positioning back to the literal
  // bottom. Hold every rAF scheduled from send-time onward so this test
  // controls exactly when that callback fires, instead of hoping real
  // scheduling exposes the race — a passing test here means the guard
  // actually works, not that the mock happened to be fast enough.
  await page.addInitScript(() => {
    window.__heldRafs = [];
    window.__holdRafs = false;
    const realRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = cb => {
      if (window.__holdRafs) { window.__heldRafs.push(cb); return window.__heldRafs.length; }
      return realRaf(cb);
    };
    window.__flushRafs = () => { window.__heldRafs.splice(0).forEach(cb => cb()); };

    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          setTimeout(() => {
            this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, msg_id: 85, flow_run_id: null } });
            setTimeout(() => {
              this.receive({ v: 1, type: 'chat.done', event_id: 1, msg_id: 85, run_seq: 1, payload: {} });
            });
          });
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  const longContent = Array.from({ length: 200 }, (_, i) =>
    `Paragraph sentence number ${i + 1} with several words to force wrapping across many lines in the bubble.`
  ).join(' ');
  await page.route('**/chat/85/status', route => route.fulfill({ json: {
    id: 85, role: 'assistant', reply_to: 84, topic: 'default', agent: 'claude', backend: 'claude',
    adhoc: false, status: 'done', prompt: 'hello over ws', content: longContent,
    completed_at: new Date().toISOString(),
  }}));

  await page.goto('/');
  await page.evaluate(() => { window.__holdRafs = true; });
  await sendMsg(page, 'hello over ws');

  const response = page.locator(RESPONSE).filter({ hasText: 'Paragraph sentence number 1 ' });
  await expect(response).toBeVisible();

  const readPositions = () => page.evaluate(() => {
    const el = document.querySelector('.msg.assistant:not(.msg-thinking)');
    const container = document.getElementById('messages');
    return {
      bubbleTop: el.getBoundingClientRect().top,
      messagesTop: container.getBoundingClientRect().top,
      atBottom: container.scrollHeight - container.scrollTop - container.clientHeight < 150,
    };
  });

  const before = await readPositions();
  expect(Math.abs(before.bubbleTop - before.messagesTop)).toBeLessThan(2);
  expect(before.atBottom).toBe(false);

  // Flush the held rAFs, including the stale "reveal thinking bubble" one
  // queued at send time — confirm it doesn't override the positioning above.
  await page.evaluate(() => window.__flushRafs());

  const after = await readPositions();
  expect(Math.abs(after.bubbleTop - after.messagesTop)).toBeLessThan(2);
});

test('websocket processing event starts the native shell timeout clock', async ({ page }) => {
  await page.addInitScript(() => {
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          setTimeout(() => {
            this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, msg_id: 84, flow_run_id: null } });
            setTimeout(() => this.receive({
              v: 1, type: 'chat.processing', event_id: 1, msg_id: 84, run_seq: 0,
              payload: { topic: 'default' },
            }));
          });
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.goto('/');
  const replies = [];
  await page.route('**/chat/84/shell-input', route => {
    replies.push([route.request().headers()['x-squid-shell-action'], route.request().postData()]);
    return route.fulfill({ json: { ok: true } });
  });
  await sendMsg(page, '! read answer');

  const status = page.locator('.shell-running-status');
  await expect(status).toContainText('Running · 2:00 runtime limit · up to 10 min extra for prompts');
  const reply = page.getByPlaceholder('Reply to command');
  await expect(reply).toHaveAttribute('type', 'password');
  await reply.fill('sample-answer');
  const show = page.getByRole('button', { name: 'Show reply', exact: true });
  await show.click();
  await expect(reply).toHaveAttribute('type', 'text');
  await expect(reply).toHaveValue('sample-answer');
  await page.getByRole('button', { name: 'Hide reply', exact: true }).click();
  await expect(reply).toHaveAttribute('type', 'password');
  await show.click();
  await reply.press('Enter');
  await expect.poll(() => replies).toEqual([['line', 'sample-answer']]);
  await expect(reply).toHaveValue('');
  await expect(reply).toHaveAttribute('type', 'password');
  await expect(page.locator('body')).not.toContainText('sample-answer');
});

test('websocket transport cancels a running chat without POST /cmd', async ({ page }) => {
  await page.addInitScript(() => {
    window.__chatCancelFrame = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, msg_id: 85, flow_run_id: null } }));
        } else if (frame.type === 'chat.cancel') {
          window.__chatCancelFrame = frame;
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, cancelled: true, killed: true, msg_id: 85 } }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  let cmdRequests = 0;
  await page.route('**/cmd', route => { cmdRequests++; return route.abort(); });

  await page.goto('/');
  await sendMsg(page, 'cancel over ws');
  await expect(page.locator(THINKING).locator('.thinking-kill-btn')).toBeVisible();
  await page.locator(THINKING).locator('.thinking-kill-btn').click();

  await expect(page.locator(THINKING)).toContainText('Cancelled.');
  expect(cmdRequests).toBe(0);
  expect(await page.evaluate(() => ({
    type: window.__chatCancelFrame?.type,
    hasRequestId: !!window.__chatCancelFrame?.request_id,
    msgId: window.__chatCancelFrame?.payload?.msg_id,
    source: window.__chatCancelFrame?.payload?.source,
  }))).toEqual({ type: 'chat.cancel', hasRequestId: true, msgId: 85, source: 'live_bubble_stop' });
});

test('auto transport falls back to POST /cmd when websocket cancel is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    class FailedWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = FailedWebSocket.CONNECTING;
        setTimeout(() => { this.readyState = 3; this.onclose?.(); });
      }
      close() {}
    }
    window.WebSocket = FailedWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
  let cmdBody = null;
  await page.route('**/cmd', async route => {
    cmdBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, killed: 1 } });
  });

  await page.goto('/');
  expect(await page.evaluate(() => cancelRealtimeMessage(86, 'squid', 'codex'))).toBe(true);
  expect(cmdBody).toEqual({ command: 'stop_msg', topic: 'squid', msg_id: 86, source: 'unspecified' });
});

test('auto transport falls back to POST /cmd when websocket cancel times out after send', async ({ page }) => {
  await page.addInitScript(() => {
    class UnacknowledgedCancelWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = UnacknowledgedCancelWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = UnacknowledgedCancelWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        }
        // The server receives chat.cancel but its command.result is lost.
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = UnacknowledgedCancelWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
  let cmdBody = null;
  await page.route('**/cmd', async route => {
    cmdBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, killed: 1 } });
  });

  await page.goto('/');
  expect(await page.evaluate(() => cancelRealtimeMessage(88, 'squid', 'codex'))).toBe(true);
  expect(cmdBody).toEqual({ command: 'stop_msg', topic: 'squid', msg_id: 88, source: 'unspecified' });
});

test('failed websocket cancel keeps the running chat retryable and shows the error', async ({ page }) => {
  await page.addInitScript(() => {
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, msg_id: 87, flow_run_id: null } }));
        } else if (frame.type === 'chat.cancel') {
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: false, error: 'cancel rejected by server' } }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.goto('/');
  await sendMsg(page, 'cancel should fail visibly');
  const thinking = page.locator(THINKING);
  const killBtn = thinking.locator('.thinking-kill-btn');
  await expect(killBtn).toBeVisible();
  await killBtn.click();

  await expect(thinking.locator('.cancel-error')).toHaveText('cancel rejected by server');
  await expect(killBtn).toBeEnabled();
  await expect(thinking).toBeVisible();
});

test('websocket submission sends an attachment once without rewriting the displayed prompt', async ({ page }) => {
  await page.addInitScript(() => {
    window.__chatStartFrames = [];
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          window.__chatStartFrames.push(frame);
          const msgId = 90 + window.__chatStartFrames.length;
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, msg_id: msgId, flow_run_id: null } }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  await page.route('**/localfile/check-paths', async route => {
    const { paths } = route.request().postDataJSON();
    await route.fulfill({ json: { paths: paths.map(path => ({ path, resolved_path: path, exists: true, is_file: true })) } });
  });

  await page.goto('/');
  await page.evaluate(() => {
    setAttachedFiles([{ path: '/tmp/screenshot.png', name: 'screenshot.png' }], 'squid');
    updatePinCount();
  });
  await sendMsg(page, '#squid@claude first prompt');
  await page.waitForFunction(() => window.__chatStartFrames.length === 1);
  await expect(page.locator('#pin-btn')).toHaveClass(/has-context-pending/);
  await sendMsg(page, '#squid@claude second prompt');
  await page.waitForFunction(() => window.__chatStartFrames.length === 2);

  const payloads = await page.evaluate(() => window.__chatStartFrames.map(frame => frame.payload));
  expect(payloads[0].message).toBe('first prompt');
  expect(payloads[0].attached_paths).toEqual(['/tmp/screenshot.png']);
  expect(payloads[1].message).toBe('#squid@claude second prompt');
  expect(payloads[1].attached_paths).toBeUndefined();
});

test('auto transport falls back to POST /chat when websocket fails before subscribe', async ({ page }) => {
  await page.addInitScript(() => {
    class FailedWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = FailedWebSocket.CONNECTING;
        setTimeout(() => { this.readyState = 3; this.onclose?.(); });
      }
      close() {}
    }
    window.WebSocket = FailedWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
  let httpChatRequests = 0;
  await page.route('**/chat', route => {
    httpChatRequests++;
    return route.fulfill({ status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'SSE fallback response' }, DONE) });
  });

  await page.goto('/');
  await sendMsg(page, 'fallback safely');

  await expect(page.locator(RESPONSE)).toContainText('SSE fallback response');
  expect(httpChatRequests).toBe(1);
});

test('auto transport falls back when websocket opens but never subscribes', async ({ page }) => {
  test.setTimeout(15_000);
  await page.addInitScript(() => {
    class StalledWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = StalledWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = StalledWebSocket.OPEN;
          this.onopen?.();
        });
      }
      send() {}
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = StalledWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
  let httpChatRequests = 0;
  await page.route('**/chat', route => {
    httpChatRequests++;
    return route.fulfill({ status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'SSE timeout fallback' }, DONE) });
  });

  await page.goto('/');
  await sendMsg(page, 'fallback after timeout');

  await expect(page.locator(RESPONSE)).toContainText('SSE timeout fallback', { timeout: 10_000 });
  expect(httpChatRequests).toBe(1);
});

test('auto transport does not resubmit a command that times out after send', async ({ page }) => {
  test.setTimeout(15_000);
  await page.addInitScript(() => {
    const schedule = window.setTimeout.bind(window);
    let shortenDeadline = true;
    window.setTimeout = (callback, delay, ...args) => {
      if (shortenDeadline && delay === 5 * 60 * 1000) {
        shortenDeadline = false;
        return schedule(callback, 5000, ...args);
      }
      return schedule(callback, delay, ...args);
    };
    class StalledResultWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = StalledResultWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = StalledResultWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = StalledResultWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
  let httpChatRequests = 0;
  await page.route('**/chat', route => {
    httpChatRequests++;
    return route.abort();
  });

  await page.goto('/');
  await sendMsg(page, 'do not duplicate after timeout');

  await expect(page.locator(MSG_ERROR)).toContainText('timed out after submission', { timeout: 10_000 });
  await expect(page.locator(THINKING)).toHaveCount(0);
  await expect(page.locator(RESPONSE)).toHaveCount(1);
  expect(httpChatRequests).toBe(0);
});

test('process row appearing just after command timeout keeps the turn recovering', async ({ page }) => {
  test.setTimeout(25_000);
  await page.addInitScript(() => {
    const schedule = window.setTimeout.bind(window);
    let shortenDeadline = true;
    window.setTimeout = (callback, delay, ...args) => {
      if (shortenDeadline && delay === 5 * 60 * 1000) {
        shortenDeadline = false;
        return schedule(callback, 5000, ...args);
      }
      return schedule(callback, delay, ...args);
    };
    class StalledResultWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = StalledResultWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = StalledResultWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        }
        if (frame.type === 'chat.start') {
          setTimeout(() => { window.acceptedProcessVisible = true; }, 5500);
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = StalledResultWebSocket;
  });
  // The accepted process becomes authoritative shortly after the client-side
  // command timeout, as can happen while the server is restarting.
  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, opts) => {
      if (url === '/processes') {
        const rows = window.acceptedProcessVisible
          ? [{ topic: 'default', agent: 'claude', adhoc: true, msg_id: 989, state: 'running' }]
          : [];
        return Promise.resolve(new Response(JSON.stringify(rows), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        }));
      }
      return realFetch(url, opts);
    };
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
  await page.route('**/chat', route => route.abort());

  await page.goto('/');
  await sendMsg(page, 'race between timeout error and late process row');

  await expect(page.locator(THINKING)).toContainText('Connection interrupted — recovering…', { timeout: 18_000 });
  await expect(page.locator(THINKING)).toHaveAttribute('data-msg-id', '989');
  await expect(page.locator(MSG_ERROR)).toHaveCount(0);
});

for (const { timedOut, status, label } of [
  { timedOut: false, status: 'done', label: 'before timeout' },
  { timedOut: true, status: 'done', label: 'after timeout' },
  { timedOut: false, status: 'error', label: 'after discovery of a failed turn' },
  { timedOut: false, status: 'cancelled', label: 'after discovery of a cancelled turn' },
]) {
  test(`WebSocket start reply reconciles a discovered turn ${label}`, async ({ page }) => {
    test.setTimeout(15_000);
    await page.addInitScript(timedOut => {
      const schedule = window.setTimeout.bind(window);
      // Shorten the five-minute chat.start deadline for this test.
      let shortenDeadline = timedOut;
      window.setTimeout = (callback, delay, ...args) => {
        if (shortenDeadline && delay === 5 * 60 * 1000) {
          shortenDeadline = false;
          return schedule(callback, 500, ...args);
        }
        return schedule(callback, delay, ...args);
      };
      class LateResultWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = LateResultWebSocket.CONNECTING;
          setTimeout(() => {
            this.readyState = LateResultWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') {
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          } else if (frame.type === 'chat.start') {
            setTimeout(() => this.receive({
              v: 1, type: 'message.changed', event_id: 1, msg_id: 89,
              scope: { topic: 'squid', agent: 'claude' },
              payload: { id: 89, role: 'assistant', status: 'pending', content: '' },
            }), 600);
            window.deliverLateStartResult = () => this.receive({
              v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, msg_id: 89, flow_run_id: null },
            });
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = LateResultWebSocket;
    }, timedOut);
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    let completed = !timedOut;
    const content = status === 'done' ? 'Recovered authoritative response'
      : status === 'error' ? 'Agent execution failed' : 'Cancelled';
    await page.route('**/chat/89/status', route => route.fulfill({ json: {
      id: 89, topic: 'squid', status: completed ? status : 'pending',
      content: completed ? content : '', agent: 'claude',
      session_id: 'late-session', session_turn_count: 1, completed_at: new Date().toISOString(),
    } }));

    await page.goto('/');
    await page.evaluate(() => {
      const original = sendMessage;
      sendMessage = async (...args) => {
        const result = await original(...args);
        window.submittedTurnResult = result;
        return result;
      };
    });
    await sendMsg(page, '#squid@claude delayed start reply');
    if (timedOut) {
      await expect(page.locator(THINKING)).toHaveCount(2);
    } else {
      await expect(page.locator(RESPONSE)).toContainText(content);
    }
    completed = true;
    await page.evaluate(() => window.deliverLateStartResult());
    if (!timedOut) {
      await expect.poll(() => page.evaluate(() => window.submittedTurnResult)).toMatchObject({ msgId: 89 });
    }

    await expect(page.locator(RESPONSE)).toContainText(content, { timeout: 7000 });
    await expect(page.locator(MSG_ERROR)).toHaveCount(status === 'done' ? 0 : 1);
    await expect(page.locator(THINKING)).toHaveCount(0);
    await expect(page.locator(RESPONSE)).toHaveCount(1);
  });
}

test('auto transport does not resubmit a rejected websocket command over HTTP', async ({ page }) => {
  await page.addInitScript(() => {
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          setTimeout(() => this.receive({
            v: 1, type: 'command.result', request_id: frame.request_id,
            payload: {
              ok: false, status: 409, msg_id: 84,
              error: 'worktree sync requires attention',
              worktrees: [{ repo_root: '/repo', worktree_path: '/worktree', status: 'pending' }],
            },
          }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
  let httpChatRequests = 0;
  await page.route('**/chat', route => {
    httpChatRequests++;
    return route.abort();
  });

  await page.goto('/');
  await sendMsg(page, 'blocked once');

  await expect(page.locator('.msg-error')).toContainText('worktree sync requires attention');
  await expect(page.locator('.tool-block')).toHaveCount(1);
  expect(httpChatRequests).toBe(0);
});

test.describe('response bubble', () => {
  test.beforeEach(async ({ page }) => {
    await mockBackend(page);
    await page.goto('/');
  });

  test('does not appear in DOM before done', async ({ page }) => {
    const { intercepted, fulfill } = holdChat(page);

    await sendMsg(page);
    await intercepted;

    // ── LOOK: thinking bubble visible, response bubble absent ────────────────
    await expect(page.locator(THINKING)).toBeVisible();
    await expect(page.locator(RESPONSE)).not.toBeAttached();
    await look(page);  // pause — observe: only thinking bubble, no response bubble yet

    await fulfill(sse(META, { data: 'Hello!' }, DONE));

    await expect(page.locator(RESPONSE)).toBeVisible();
    await look(page);  // pause — observe: response bubble now at bottom
  });

  test('context indicator is available while thinking and moves to the response', async ({ page }) => {
    const { intercepted, fulfill } = holdChat(page);

    await sendMsg(page);
    await intercepted;

    const thinkingCtx = page.locator(`${THINKING} .response-header .user-ctx`);
    await expect(thinkingCtx).toBeVisible();
    await expect(thinkingCtx).toHaveText(/^ctx:/);
    await thinkingCtx.click();
    await expect(page.locator('#ctx-popup')).toBeVisible();
    await thinkingCtx.click();

    await fulfill(sse(META, { data: 'Hello!' }, STATS, DONE));

    await expect(page.locator(THINKING)).not.toBeAttached();
    await expect(page.locator(`${RESPONSE} .response-header .user-ctx`)).toBeVisible();
    await expect(page.locator(`${RESPONSE} .response-header .user-ctx`)).toHaveCount(1);
  });

  test('thinking bubble height can be doubled', async ({ page }) => {
    const { intercepted } = holdChat(page);

    await sendMsg(page);
    await intercepted;

    const thinking = page.locator(THINKING);
    const live = thinking.locator('.thinking-live');
    const normalMax = await live.evaluate(el => parseFloat(getComputedStyle(el).maxHeight));
    const heightBtn = thinking.getByRole('button', { name: 'Double thinking height' });
    await expect(heightBtn).not.toBeVisible();
    await thinking.evaluate(el => {
      const liveEl = el.querySelector('.thinking-live');
      liveEl.textContent = Array.from({ length: 16 }, (_, i) => `thinking line ${i + 1}`).join('\n');
      window.updateThinkingHeightButton(el);
    });
    await expect(heightBtn).toBeVisible();
    expect(await thinking.evaluate(el => {
      const bubble = el.getBoundingClientRect();
      const btn = el.querySelector('.thinking-height-btn').getBoundingClientRect();
      return btn.bottom <= bubble.bottom && btn.bottom >= bubble.bottom - 12 && btn.right <= bubble.right;
    })).toBe(true);
    await heightBtn.click();

    await expect(thinking).toHaveClass(/thinking-tall/);
    await expect(thinking.getByRole('button', { name: 'Normal thinking height' })).toBeVisible();
    const tallMax = await live.evaluate(el => parseFloat(getComputedStyle(el).maxHeight));
    expect(tallMax).toBeGreaterThan(normalMax * 1.8);
  });

  test('appears at bottom of #messages on done', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'Response text' }, STATS, DONE),
    }));

    await sendMsg(page);
    await expect(page.locator(RESPONSE)).toBeVisible();

    const last = page.locator('#messages > *').last();
    await expect(last).toHaveClass(/stats/);
    await look(page);  // pause — observe: stats line is last child, bubble above it
  });

  test('stats footer shows unknown tokens as em-dash instead of zero', async ({ page }) => {
    // A stats event with no token fields: the backend didn't record usage, so
    // the footer must not invent "0 tokens in/out" — it shows "—" instead.
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'Response text' }, { event: 'stats', data: { session_id: 'test-sid', duration_ms: 500 } }, DONE),
    }));

    await sendMsg(page);
    const stats = page.locator('#messages > .stats');
    await expect(stats).toBeVisible();
    await expect(stats).toContainText('↑ —');
    await expect(stats).toContainText('↓ —');
    await expect(stats).not.toContainText('↑ 0');
    await expect(stats).not.toContainText('↓ 0');
  });

  test('response taller than the viewport scrolls to reveal its top, not its tail', async ({ page }) => {
    const longText = Array.from({ length: 200 }, (_, i) =>
      `Paragraph sentence number ${i + 1} with several words to force wrapping across many lines in the bubble.`
    ).join(' ');
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: longText }, DONE),
    }));

    await sendMsg(page);
    const response = page.locator(RESPONSE);
    await expect(response).toBeVisible();
    await expect(response).toContainText('Paragraph sentence number 1 ');

    // Landing at the literal bottom would skip past the whole response,
    // requiring a scroll back up to read it. Land on its top instead, so
    // scrolling down keeps reading in the natural direction.
    const { bubbleTop, messagesTop, atBottom } = await page.evaluate(() => {
      const el = document.querySelector('.msg.assistant:not(.msg-thinking)');
      const container = document.getElementById('messages');
      return {
        bubbleTop: el.getBoundingClientRect().top,
        messagesTop: container.getBoundingClientRect().top,
        atBottom: container.scrollHeight - container.scrollTop - container.clientHeight < 150,
      };
    });
    expect(Math.abs(bubbleTop - messagesTop)).toBeLessThan(2);
    expect(atBottom).toBe(false);
    await look(page);  // pause — observe: top of the long response visible, not its tail
  });

  for (const width of [390, 1280]) {
    test(`Markdown tables remain readable and scroll within the bubble at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const markdown = '| What children inherit | Requests per briefing | Exegesis time | Exegesis cost |\n'
        + '| --- | --- | --- | --- |\n'
        + '| Today | 44 | ~106 min | ~$196 |\n'
        + '| Playbooks + shared contract investigation (definitions, cross-references, closing conditions and remedies) | ~25–30 if most reading is shared | ~60–75 min | ~$120–150 if the shared opening stays small |';
      await page.route('**/chat', r => r.fulfill({
        status: 200, headers: SSE_HEADERS, body: sse(META) + 'data: ' + markdown.replaceAll('\n', '\ndata: ') + '\n\n' + sse(DONE),
      }));
      await sendMsg(page);
      const scroller = page.locator(`${RESPONSE} .markdown-table-scroll`);
      await expect(scroller.locator('table')).toBeVisible();
      const sizes = await scroller.evaluate(el => {
        const headers = [...el.querySelectorAll('th')];
        const bubble = el.closest('.msg');
        const messages = document.getElementById('messages');
        el.scrollLeft = el.scrollWidth;
        return {
          scrollLeft: el.scrollLeft,
          headerWidths: headers.map(th => th.getBoundingClientRect().width),
          bubbleRight: bubble.getBoundingClientRect().right,
          messagesRight: messages.getBoundingClientRect().right,
          pageWidth: document.documentElement.scrollWidth,
          viewport: innerWidth,
        };
      });
      expect(Math.min(...sizes.headerWidths)).toBeGreaterThan(70);
      expect(sizes.bubbleRight).toBeLessThanOrEqual(sizes.messagesRight + 1);
      expect(sizes.pageWidth).toBeLessThanOrEqual(sizes.viewport);
      if (width === 390) expect(sizes.scrollLeft).toBeGreaterThan(0);
      await scroller.evaluate(el => { el.scrollLeft = 0; });
      await page.screenshot({ path: test.info().outputPath('table.png') });
    });
  }

  test('typesets inline and display LaTeX while preserving code and prices', async ({ page }) => {
    const formula = String.raw`Escapes arr\[0\] and fn\(x\). Inline \(P=|\alpha|^2\) and $x_i$.

\[
\boxed{P=\det\begin{pmatrix}a & -b\\b & a\end{pmatrix}=a^2+b^2}
\]

$$y^2$$

\[
a~x
- b
\]

Use $HOME/.config:$PATH. Prices $5 and $10.` + '\n\n`$x$`\n\n```tex\n$$z$$\n```';
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS, body: sse(META, { data: formula }, DONE),
    }));
    await sendMsg(page);
    const response = page.locator(RESPONSE);
    await expect(response).toContainText('Escapes arr[0] and fn(x).');
    await expect(response.locator('.katex')).toHaveCount(5);
    await expect(response.locator('.katex-display')).toHaveCount(3);
    await expect(response.locator('.katex-display .mtable')).toBeVisible();
    await expect(response.locator('code')).toHaveText(['$x$', '$$z$$']);
    await expect(response).toContainText('Use $HOME/.config:$PATH. Prices $5 and $10.');
    await expect(response.locator('.katex-display annotation').last()).toHaveText('a~x - b');
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.fonts.check('16px KaTeX_Main'))).toBe(true);
  });

  test('renders response tildes literally instead of strikethrough', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(META, { data: 'Use ~/Work/squid and ~~do not strike~~ here.' }, DONE),
    }));

    await sendMsg(page);
    const response = page.locator(RESPONSE);
    await expect(response).toContainText('Use ~/Work/squid and ~~do not strike~~ here.');
    await expect(response.locator('del')).toHaveCount(0);
  });

  test('context indicator exposes the Squid message ID', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'Response text' }, STATS, DONE),
    }));

    await sendMsg(page);
    const ctx = page.locator(RESPONSE).locator('.user-ctx');
    await expect(ctx).toHaveText(/^ctx:/);
    await expect(ctx).not.toContainText('#1');

    await ctx.click();
    await expect(page.locator('#ctx-popup')).toContainText('message#1');
  });

  test('clicking a header route sets composer route without filtering history', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'Hello' }, DONE),
    }));

    await sendMsg(page, '#squid@claude remember this route');
    await expect(page.locator(`${RESPONSE} .response-header .tag-topic`)).not.toHaveClass(/clickable/);
    await expect(page.locator(`${RESPONSE} .response-header .tag-agent`)).not.toHaveClass(/clickable/);
    let historyReloads = 0;
    await page.route('**/history**', r => {
      historyReloads++;
      return r.fulfill({ json: { items: [], has_more: false } });
    });
    await page.locator(`${RESPONSE} .response-header .tag-topic`).click();
    await page.waitForTimeout(300);

    await expect(page.locator('#topic-chip')).toHaveClass(/visible/);
    await expect(page.locator('#topic-chip')).toContainText('#squid');
    await expect(page.locator('#topic-chip')).toContainText('@claude');
    await expect(page.locator('#messages')).not.toHaveClass(/history-filtered/);
    await expect(page.locator(RESPONSE)).toContainText('Hello');
    expect(historyReloads).toBe(0);
  });

  test('filter round-trip keeps an older live prompt above newer completed history', async ({ page }) => {
    await page.addInitScript(() => {
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') {
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          } else if (frame.type === 'chat.start') {
            // The live prompt gets msg_id 5, older than the completed history
            // below. Never send chat.done — the turn stays in flight.
            setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, msg_id: 5, flow_run_id: null } }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    // Completed messages newer than the in-flight prompt (msg 5).
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [
        { id: 7, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done', content: 'Done 7', prompt: 'p7', timestamp: '2026-08-15T12:00:00Z' },
        { id: 6, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done', content: 'Done 6', prompt: 'p6', timestamp: '2026-08-15T11:00:00Z' },
      ],
      has_more: false,
    }}));

    await page.goto('/');
    await sendMsg(page, 'slow live prompt');
    await expect(page.locator('.msg.assistant.msg-thinking[data-msg-id="5"]')).toBeAttached();

    // Toggle a filter on and back off. reloadHistory() preserves the live group
    // but clears completed history, which loadHistory() must re-anchor below the
    // older live prompt — not above it.
    await page.evaluate(() => applyHistoryFilter({ topic: 'squid', agent: null, adhoc: null, flow_route: null }));
    await page.evaluate(() => clearFilter());
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="6"]')).toBeAttached({ timeout: 5_000 });
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="7"]')).toBeAttached({ timeout: 5_000 });

    const order = await page.locator('#messages > .msg.assistant[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    );
    expect(order).toEqual([5, 6, 7]);
  });

  test('filter round-trip does not flip a completed response above its own user prompt', async ({ page }) => {
    await page.addInitScript(() => {
      let startCount = 0;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__mockWs = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') {
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          } else if (frame.type === 'chat.start') {
            startCount++;
            const msgId = startCount === 1 ? 6 : 7;
            setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, msg_id: msgId, flow_run_id: null } }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/chat/6/status', route => route.fulfill({ json: {
      id: 6, role: 'assistant', reply_to: 5, topic: 'default', agent: 'claude', backend: 'claude',
      adhoc: false, status: 'done', prompt: "what's your model?", content: 'Done 6',
      completed_at: '2026-08-15T12:00:00Z',
    }}));
    let exposeHistory = false;
    await page.route('**/history**', route => route.fulfill({ json: {
      items: exposeHistory ? [{
        id: 6, role: 'assistant', topic: 'default', agent: 'claude', status: 'done',
        content: 'Done 6', prompt: "what's your model?", timestamp: '2026-08-15T12:00:00Z',
      }] : [],
      has_more: false,
    }}));

    await page.goto('/');
    await sendMsg(page, "what's your model?");
    await expect(page.locator('.msg.assistant.msg-thinking[data-msg-id="6"]')).toBeAttached();
    await sendMsg(page, 'hi');
    await expect(page.locator('.msg.assistant.msg-thinking[data-msg-id="7"]')).toBeAttached();

    // Complete msg 6 *after* msg 7 has started, so its completed response is
    // inserted below the still-live msg 7 group and the two user bubbles end up
    // adjacent with no assistant element between them.
    await page.evaluate(() => {
      window.__mockWs.receive({ v: 1, type: 'chat.text', event_id: 1, msg_id: 6, run_seq: 0, payload: { text: 'Done 6' } });
      window.__mockWs.receive({ v: 1, type: 'chat.done', event_id: 2, msg_id: 6, run_seq: 1, payload: {} });
    });
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="6"]')).toBeAttached({ timeout: 5_000 });

    const preOrder = await page.locator('#messages > .msg.assistant[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    );
    expect(preOrder).toEqual([7, 6]);

    exposeHistory = true;
    await page.evaluate(() => applyHistoryFilter({ topic: 'squid', agent: null, adhoc: null, flow_route: null }));
    await page.evaluate(() => clearFilter());
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="6"]')).toBeAttached({ timeout: 5_000 });

    const order = await page.locator('#messages > .msg.assistant[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    );
    expect(order).toEqual([6, 7]);
    // The completed turn's standalone user bubble must be gone — its prompt is
    // embedded in the re-fetched history item. A leftover "what's your model?"
    // bubble here is the flipped "response first, then user prompt" symptom.
    const userTexts = await page.locator('#messages > .msg.user').evaluateAll(
      nodes => nodes.map(node => node.textContent.trim()),
    );
    expect(userTexts).toHaveLength(1);
    expect(userTexts[0]).toContain('hi');
    expect(userTexts[0]).not.toContain("what's your model?");
  });

  test('Today stays above a live prompt when another reply arrives', async ({ page }) => {
    await mockBackend(page);
    await page.goto('/');
    await page.evaluate(async () => {
      await firstHistoryPage;
      const today = new Date();
      const yesterday = new Date(today);
      yesterday.setDate(today.getDate() - 1);
      const older = { id: 80, topic: 'squid', timestamp: yesterday.toISOString(), content: 'older', status: 'done' };
      messages.replaceChildren();
      insertCompletedHistoryItem(older);
      const prompt = makeUserBubble('build it', 'squid', 'deepseek');
      messages.appendChild(prompt);
      addTimestamp(prompt, today.toISOString(), true);
      const thinking = document.createElement('div');
      thinking.className = 'msg assistant msg-thinking';
      thinking.dataset.orderAt = older.timestamp;
      messages.appendChild(thinking);
      insertCompletedHistoryItem({ ...older, id: 82, timestamp: today.toISOString(), status: 'cancelled' });
    });
    await expect(page.locator('#messages > .date-divider')).toHaveCount(2);
    await expect(page.locator('#messages > .date-divider + .msg.user')).toHaveCount(1);
    await expect(page.locator('#messages > .msg.user + .msg-time + .msg-thinking')).toHaveCount(1);
    await expect(page.locator('#messages > .date-divider').last()).toHaveText('Today');
  });

  test('older global updates stay above a prompt submitted under a route filter', async ({ page }) => {
    await mockBackend(page);
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse({ event: 'meta', data: { agent: 'deepseek', backend: 'claude', msg_id: 83, adhoc: true } }),
    }));
    let globalHistory = false;
    await page.route('**/history**', route => route.fulfill({ json: {
      items: globalHistory ? [{
        id: 80, topic: 'other', agent: 'deepseek', status: 'done', content: 'finished later',
        timestamp: '2025-01-01T00:00:00Z', completed_at: '2025-01-01T00:00:02Z',
      }] : [],
      pending_items: globalHistory ? [{
        id: 83, topic: 'squid', agent: 'deepseek', status: 'pending', prompt: 'running',
        timestamp: '2025-01-01T00:00:01.500Z',
      }] : [],
      has_more: false,
    }}));
    await page.goto('/');
    await page.evaluate(async () => {
      applyHistoryFilter({ topic: 'squid' });
      await firstHistoryPage;
    });
    await sendMsg(page, '#squid running');
    await expect(page.locator('.msg-thinking[data-msg-id="83"]')).toBeAttached();
    globalHistory = true;
    const order = await page.evaluate(async () => {
      clearFilter();
      await firstHistoryPage;
      const older = { topic: 'other', agent: 'deepseek', timestamp: '2025-01-01T00:00:01Z', prompt: 'older' };
      insertCompletedHistoryItem({ ...older, id: 81, status: 'done', content: 'done' }, { reconcile: true });
      insertPendingHistoryItem({ ...older, id: 82, status: 'pending' });
      return [...messages.querySelectorAll(':scope > .msg')].map(row => row.classList.contains('user') ? 'prompt' : row.dataset.msgId);
    });
    expect(order).toEqual(['81', '82', 'prompt', '83', '80']);
  });

  test('filter round-trip keeps the newest live prompt at the bottom when history includes it as pending', async ({ page }) => {
    // The real /history endpoint returns the still-running turn as a pending row
    // (its completed_at falls back to created_at, the newest timestamp), so it
    // sorts to the top of the page. Anchoring to that pending row must NOT treat
    // the live group as "not newer than the page" and push completed history
    // below it — the running prompt has the latest timestamp and stays at the
    // bottom.
    await mockBackend(page);
    let exposeHistory = false;
    await page.route('**/history**', route => route.fulfill({ json: {
      items: exposeHistory ? [
        { id: 8, role: 'assistant', topic: 'squid', agent: 'deepseek', status: 'pending', content: '', prompt: 'running', timestamp: '2026-08-15T12:00:00Z', completed_at: '2026-08-15T12:00:00Z' },
        { id: 7, role: 'assistant', topic: 'squid', agent: 'opencode', status: 'done', content: 'Pushed', prompt: 'push', timestamp: '2026-08-15T11:30:00Z', completed_at: '2026-08-15T11:30:00Z' },
        { id: 6, role: 'assistant', topic: 'squid', agent: 'deepseek', status: 'done', content: 'Hi', prompt: 'say hi', timestamp: '2026-08-15T11:00:00Z', completed_at: '2026-08-15T11:00:00Z' },
        { id: 5, role: 'assistant', topic: 'squid', agent: 'deepseek', status: 'done', content: 'Hi', prompt: 'say hi', timestamp: '2026-08-15T11:00:00Z', completed_at: '2026-08-15T11:00:00Z' },
      ] : [],
      has_more: false,
    }}));

    await page.goto('/');

    let chatReq = 0;
    const prompts = ['say hi', 'say hi', 'push', 'running'];
    const agents = ['deepseek', 'deepseek', 'opencode', 'deepseek'];
    await page.route('**/chat', route => {
      chatReq++;
      const id = chatReq; // 1-based turn -> msg_id 5..8 below
      const meta = { event: 'meta', data: { agent: agents[id - 1] ?? 'deepseek', backend: 'claude', msg_id: id + 4, adhoc: true } };
      // Turns 5, 6, 7 complete; turn 8 stays in flight (no done).
      if (chatReq <= 3) {
        return route.fulfill({ status: 200, headers: SSE_HEADERS, body: sse(meta, { data: 'done-' + (id + 4) }, DONE) });
      }
      return route.fulfill({ status: 200, headers: SSE_HEADERS, body: sse(meta, { data: 'streaming...' }) });
    });

    await sendMsg(page, 'say hi');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="5"]')).toBeAttached();
    await sendMsg(page, 'say hi');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="6"]')).toBeAttached();
    await sendMsg(page, 'push');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="7"]')).toBeAttached();
    await sendMsg(page, 'running');
    await expect(page.locator('.msg.assistant.msg-thinking[data-msg-id="8"]')).toBeAttached();

    exposeHistory = true;
    await page.evaluate(() => applyHistoryFilter({ topic: 'squid', agent: null, adhoc: null, flow_route: null }));
    await page.evaluate(() => clearFilter());
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="5"]')).toBeAttached({ timeout: 5_000 });
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="6"]')).toBeAttached({ timeout: 5_000 });
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="7"]')).toBeAttached({ timeout: 5_000 });

    const order = await page.locator('#messages > .msg.assistant[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    );
    expect(order).toEqual([5, 6, 7, 8]);

    // The live group keeps its standalone user bubble; completed turns re-fetch
    // with the prompt embedded, so no leftover "say hi"/"push" user bubbles.
    const userTexts = await page.locator('#messages > .msg.user').evaluateAll(
      nodes => nodes.map(node => node.textContent.trim()),
    );
    expect(userTexts).toHaveLength(1);
    expect(userTexts[0]).toContain('running');
  });

  test('context indicator shows compact session turn, memory, and pin counts', async ({ page }) => {
    await page.route('**/topics/*/memory', r => r.fulfill({ json: {
      topic: 'squid',
      exists: true,
      content: 'Project preference',
      path: '~/.squid/context/topics/squid/memory.md',
    }}));
    await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({ json: { session_id: null, cwd: null } }));
    await page.evaluate(() => {
      localStorage.setItem('pinnedItems', JSON.stringify([
        { id: 7, topic: 'squid', agent: 'claude', session_id: 'other', content: 'Pinned one', selectedTrees: ['squid'] },
        { id: 8, topic: 'squid', agent: 'claude', session_id: 'other', content: 'Pinned two', selectedTrees: ['squid'] },
      ]));
    });
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(
        META,
        { data: 'Response text' },
        { event: 'stats', data: { session_id: 'test-sid', input_tokens: 10, output_tokens: 5, adhoc: false, lookback: 0, session_turn_count: 18 } },
        DONE,
      ),
    }));

    await sendMsg(page, '#squid@claude hello');
    const ctx = page.locator(RESPONSE).locator('.user-ctx');
    await expect(ctx).toHaveText('ctx: sess 18t · mem · 2p');

    await ctx.click();
    await expect(page.locator('#ctx-popup')).toContainText('session context18 turns');
    const regularLinkColor = await page.locator('#ctx-popup .ctx-popup-link').first()
      .evaluate(el => getComputedStyle(el).color);
    await expect(page.locator('#ctx-popup .ctx-popup-tag').first()).toHaveCSS('color', regularLinkColor);

    await page.locator('#ctx-popup .ctx-popup-pin[data-pin-id="7"]').click();
    await expect(page.locator('#msg-modal')).toHaveClass(/open/);
    await expect(page.locator('#msg-modal-title')).toContainText('Message #7');
    await expect(page.locator('#ctx-popup')).not.toHaveClass(/open/);
  });

  test('context popup shows flow run id when present', async ({ page }) => {
    await page.unroute('**/history**');
    await page.route('**/history**', r => r.fulfill({ json: {
      items: [{
        id: 42,
        role: 'assistant',
        topic: 'squid',
        agent: 'codex',
        adhoc: false,
        status: 'done',
        content: 'Flow response',
        prompt: 'Flow prompt',
        prompt_source: 'human',
        flow_run_id: 'flow-test-123',
        flow_route: '#squid@codex>@review',
        timestamp: '2026-07-16T12:00:00Z',
      }],
      has_more: false,
    }}));
    await page.reload();

    const ctx = page.locator('.msg.assistant.history-item .user-ctx');
    await expect(ctx).toBeVisible();
    await ctx.click();

    await expect(page.locator('#ctx-popup')).toContainText('flow run');
    await expect(page.locator('#ctx-popup')).toContainText('flow-test-123');
  });

  test('context sources distinguish session reuse and fresh retry and preview saved instructions', async ({ page }) => {
    const instruction = {
      source: 'agent/runtime/worktree.md', revision: 'saved-revision',
      content: 'Saved instruction for /isolated/original <literal>', delivery: 'injected',
    };
    await page.route('**/chat/42/context', r => r.fulfill({ json: { attempts: [
      { resume_session_id: 'same-session', sources: [{ message_id: 7, label: 'Flow starting message', delivery: 'session history' }], instructions: [instruction] },
      { resume_session_id: null, sources: [{ message_id: 7, label: 'Flow starting message', delivery: 'injected' }], instructions: [instruction] },
    ] } }));
    await page.evaluate(() => Promise.all([initialHistoryReady, historyBootstrapSettled, bootBannerSettled]));
    await page.evaluate(() => {
      const anchor = document.createElement('span');
      anchor.className = 'user-ctx';
      anchor.dataset.msgId = '42';
      anchor.textContent = 'ctx';
      document.getElementById('messages').appendChild(anchor);
      scrollToBottom(true);
      showCtxPopup(anchor);
      window._sourceJump = null;
      jumpToMessage = id => { window._sourceJump = id; };
    });
    const section = page.locator('#ctx-sources-section');
    await expect(section).toContainText('Launch 1 · resume');
    await expect(section).toContainText('Launch 2 · fresh');
    await expect(section).toContainText('#7 · session history');
    await expect(section).toContainText('#7 · injected');
    await expect(page.locator('#ctx-popup .ctx-popup-pin')).toHaveCount(0);
    await section.getByTitle('agent/runtime/worktree.md · injected', { exact: true }).first().click();
    await expect(page.locator('#msg-modal')).toHaveClass(/open/);
    await expect(page.locator('#msg-modal-title')).toHaveText('agent/runtime/worktree.md');
    await expect(page.locator('#msg-modal-body')).toContainText('saved-revision');
    await expect(page.locator('#msg-modal-body')).toContainText('/isolated/original <literal>');
    await expect(page.locator('#msg-modal-body literal')).toHaveCount(0);
    await page.evaluate(() => {
      document.getElementById('msg-modal').classList.remove('open');
      showCtxPopup(document.querySelector('#messages > .user-ctx'));
    });
    await page.locator('#ctx-sources-section .ctx-popup-link').filter({ hasText: '#7 · session history' }).click();
    await expect.poll(() => page.evaluate(() => window._sourceJump)).toBe(7);
  });

  test('ctx popup near the top stays below the topbar on desktop and mobile', async ({ page }) => {
    for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 700 }]) {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await page.evaluate(() => {
        document.getElementById('top-test-ctx')?.remove();
        const app = document.getElementById('app');
        const appRect = app.getBoundingClientRect();
        const topbarRect = document.getElementById('topbar').getBoundingClientRect();
        const anchor = document.createElement('span');
        anchor.id = 'top-test-ctx';
        anchor.className = 'user-ctx';
        anchor.textContent = 'ctx: top';
        anchor.dataset.msgId = '99';
        anchor.style.position = 'absolute';
        anchor.style.right = '1rem';
        anchor.style.top = `${topbarRect.bottom - appRect.top + 2}px`;
        anchor.addEventListener('click', e => {
          e.stopPropagation();
          showCtxPopup(anchor);
        });
        app.appendChild(anchor);
      });

      await page.locator('#top-test-ctx').click();
      await expect(page.locator('#ctx-popup')).toHaveClass(/open/);
      await expect.poll(() => page.evaluate(() => {
        const popup = document.getElementById('ctx-popup').getBoundingClientRect();
        const topbar = document.getElementById('topbar').getBoundingClientRect();
        return {
          belowTopbar: popup.top >= topbar.bottom,
          insideBottom: popup.bottom <= window.innerHeight,
        };
      })).toEqual({ belowTopbar: true, insideBottom: true });
      await page.locator('#ctx-popup').evaluate(popup => popup.classList.remove('open'));
    }
  });

  test('ctx popup exposes a thought trace link when tool calls or status text were recorded', async ({ page }) => {
    await page.route('**/chat/1/events**', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(
        { event: 'status', data: 'Checking the repo first.' },
        { event: 'tool', data: { name: 'Bash', command: 'ls -la' } },
        { event: 'status', data: 'Now reading the target file.' },
        { data: 'Final answer text' },
        { event: 'done', data: '' },
      ),
    }));
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'status', data: 'Checking the repo first.' },
        { event: 'tool', data: { name: 'Bash', command: 'ls -la' } },
        { event: 'status', data: 'Now reading the target file.' },
        { data: 'Final answer text' },
        STATS,
        DONE,
      ),
    }));

    await sendMsg(page);
    const ctx = page.locator(RESPONSE).locator('.user-ctx');
    await ctx.click();

    const traceRow = page.locator('#ctx-popup .ctx-popup-trace-row');
    await expect(traceRow).toBeVisible();
    await expect(traceRow).toContainText('trace');
    await expect(traceRow).toContainText('thoughts');

    await traceRow.click();
    await expect(page.locator('#msg-modal')).toHaveClass(/open/);
    await expect(page.locator('#msg-modal-title')).toContainText('thought trace');
    await expect(page.locator('#ctx-popup')).not.toHaveClass(/open/);

    // Narration and tool calls render interleaved in true chronological order,
    // not grouped into two separate blocks — and the final answer text (a
    // plain 'text' event) is excluded since it's already shown in the bubble.
    const children = page.locator('#msg-modal-body > *');
    await expect(children).toHaveCount(3);
    await expect(children.nth(0)).toHaveClass(/trace-status/);
    await expect(children.nth(0)).toContainText('Checking the repo first.');
    await expect(children.nth(1)).toHaveClass(/tool-block/);
    await expect(children.nth(1)).toContainText('Bash: ls -la');
    await expect(children.nth(2)).toHaveClass(/trace-status/);
    await expect(children.nth(2)).toContainText('Now reading the target file.');
    await expect(page.locator('#msg-modal-body')).not.toContainText('Final answer text');

    await children.nth(1).locator('.tool-toggle').click();
    await expect(children.nth(1).locator('.trace-tool-pre')).toHaveText('ls -la');
    await expect(children.nth(1).getByRole('button', { name: 'Copy command' })).toBeVisible();
  });

  test('ctx popup has no thought trace link when nothing was recorded', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'Just an answer, no tools used' }, STATS, DONE),
    }));

    await sendMsg(page);
    const ctx = page.locator(RESPONSE).locator('.user-ctx');
    await ctx.click();

    await expect(page.locator('#ctx-popup')).toBeVisible();
    await expect(page.locator('#ctx-popup .ctx-popup-trace-row')).not.toBeAttached();
  });

  test('content is markdown-rendered in final bubble', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: '**bold** and `code`' }, DONE),
    }));

    await sendMsg(page);
    const bubble = page.locator(RESPONSE);
    await expect(bubble.locator('strong')).toHaveText('bold');
    await expect(bubble.locator('code')).toHaveText('code');
    await look(page);  // pause — observe: bold and inline code rendered in bubble
  });

  test('wide markdown tables scroll horizontally with readable columns on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    const table = [
      '| What children inherit | Requests per briefing | Exegesis time | Exegesis cost |',
      '|---|---|---|---|',
      '| Today | 44 | ~106 min | ~$196 |',
      '| **Playbooks only** (≈6.8K tokens) | ~37 (−7 playbook reads) | ~90 min | ~$170–180 |',
      '| Large shared opening (e.g. 50K+ tokens of findings) | fewer requests, but each one bigger | could be slower | could go up |',
    ].join('\n');
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      // Multi-line content arrives as consecutive data: fields, like the server sends it.
      body: sse(META) + `Estimates:\n\n${table}`.split('\n').map(l => `data: ${l}\n`).join('') + '\n' + sse(DONE),
    }));

    await sendMsg(page);
    const wrap = page.locator(`${RESPONSE} .md-table-wrap`);
    await expect(wrap.locator('table')).toBeVisible();

    const m = await wrap.evaluate(el => ({
      scroll: el.scrollWidth,
      client: el.clientWidth,
      bubbleRight: el.closest('.msg').getBoundingClientRect().right,
      wrapRight: el.getBoundingClientRect().right,
      minCell: Math.min(...[...el.querySelectorAll('th, td')].map(c => c.getBoundingClientRect().width)),
      timeHeaderHeight: el.querySelectorAll('th')[2].getBoundingClientRect().height,
      bodyHeight: el.querySelector('td').getBoundingClientRect().height,
      firstCellWidth: el.querySelector('td').getBoundingClientRect().width,
    }));
    expect(m.scroll).toBeGreaterThan(m.client);          // table scrolls instead of squeezing
    expect(m.wrapRight).toBeLessThanOrEqual(m.bubbleRight + 1);  // never overflows the bubble
    expect(m.firstCellWidth).toBeLessThan(m.client * 0.65);  // pinned labels leave room for data
    expect(m.minCell).toBeGreaterThanOrEqual(90);         // columns keep a readable width
    expect(m.timeHeaderHeight).toBeLessThan(m.bodyHeight * 2.5);  // "Exegesis" is not split per letter

    await expect(wrap).toHaveCSS('background-image', /rgba\(0, 0, 0, 0\.667\)/);
    await page.evaluate(() => squidTheme.set('light'));
    await expect(wrap).toHaveCSS('background-image', /rgba\(40, 35, 25, 0\.12\)/);
    await expect(wrap).toHaveCSS('background-size', /, 10px 100%$/);
    await expect(wrap).toHaveCSS('background-attachment', 'local, scroll');

    const firstCell = wrap.locator('td').first();
    const before = (await firstCell.boundingBox()).x;
    await wrap.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    expect(Math.abs((await firstCell.boundingBox()).x - before)).toBeLessThanOrEqual(1);  // first column pinned
    await look(page);  // pause — observe: table scrolls sideways, row labels stay visible
  });

  test('local file links with line suffix route through /localfile', async ({ page }) => {
    await page.goto('/');
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: '[app.js](/Users/haebin/Work/squid/ui/app.js:470)' }, DONE),
    }));

    await sendMsg(page);
    const href = await page.locator(`${RESPONSE} a`).getAttribute('href');
    expect(href).toContain('/localfile?path=');
    expect(decodeURIComponent(href)).toContain('/Users/haebin/Work/squid/ui/app.js');
    expect(decodeURIComponent(href)).not.toContain('app.js:470');
    expect(new URL(href, page.url()).hash).toBe('#L470');
  });

  test('Squid worktree links are not rewritten to local file links', async ({ page }) => {
    await page.goto('/');
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: '[app.py](/Users/haebin/.squid/worktrees/ef27c425/sqd-squid-2066-921e61/app.py:12)' }, DONE),
    }));

    await sendMsg(page);
    const href = await page.locator(`${RESPONSE} a`).getAttribute('href');
    expect(href).toBe('#');
    expect(href).not.toContain('/localfile?path=');
    expect(await page.evaluate(() => _isSquidWorktreePath('/mnt/ssd/ef27c425/sqd-squid-2066-921e61/app.py'))).toBe(true);
  });

  test('external links leave the loaded transcript open at the reading position', async ({ page }) => {
    await page.context().route('https://example.org/article', route => route.fulfill({ body: 'Article' }));
    await page.evaluate(() => {
      messages.innerHTML = '<div style="min-height: 120px"></div><a href="https://example.org/article">Article</a><div style="min-height: 2000px"></div>';
      messages.scrollTop = 80;
      messages.dispatchEvent(new Event('scroll'));
    });
    const popup = page.waitForEvent('popup');
    await page.getByRole('link', { name: 'Article' }).click();
    const article = await popup;
    await expect(article).toHaveURL('https://example.org/article');
    await article.close();
    const pane = page.locator('#messages');
    expect(await pane.evaluate(el => el.scrollTop)).toBe(80);
    await pane.evaluate(el => { el.scrollTop -= 40; });
    expect(await pane.evaluate(el => el.scrollTop)).toBe(40);
  });

  test('returning from another tab preserves scrolled-up chat position', async ({ page }) => {
    await page.evaluate(() => {
      const messages = document.getElementById('messages');
      messages.innerHTML = '';
      for (let i = 0; i < 20; i++) {
        const bubble = document.createElement('div');
        bubble.className = 'msg assistant';
        bubble.style.minHeight = '120px';
        bubble.textContent = `older response ${i} `.repeat(20);
        messages.appendChild(bubble);
      }
      messages.scrollTop = 120;
    });

    const before = await page.locator('#messages').evaluate(el => el.scrollTop);
    await setPageHidden(page, true);
    const growth = await page.locator('#messages').evaluate(el => {
      const height = el.scrollHeight;
      const row = document.createElement('div');
      row.style.minHeight = '90px';
      el.prepend(row);
      // The chat header can change height while the page is hidden.
      el.style.marginTop = '36px';
      el.scrollTop = el.scrollHeight;
      return el.scrollHeight - height;
    });
    await setPageHidden(page, false);

    const pane = page.locator('#messages');
    await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(before + growth);
    await pane.evaluate(el => { el.scrollTop -= 60; });
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBe(before + growth - 60);
  });

  test('mobile scroll-to-bottom button stays above composer controls', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(() => {
      const messages = document.getElementById('messages');
      messages.innerHTML = '';
      for (let i = 0; i < 20; i++) {
        const bubble = document.createElement('div');
        bubble.className = 'msg assistant';
        bubble.style.minHeight = '120px';
        bubble.textContent = `older response ${i} `.repeat(20);
        messages.appendChild(bubble);
      }
      messages.scrollTop = 0;
      document.getElementById('topic-chip').classList.add('visible');
      document.getElementById('topic-chip').textContent = '#squid @claude';
      messages.dispatchEvent(new Event('scroll'));
    });

    await expect(page.locator('#scroll-btn')).toBeVisible();
    const boxes = await page.evaluate(() => {
      const rect = id => {
        const { top, bottom, left, right } = document.getElementById(id).getBoundingClientRect();
        return { top, bottom, left, right };
      };
      return {
        scroll: rect('scroll-btn'),
        inputArea: rect('input-area'),
        chipActions: rect('chip-actions'),
      };
    });

    expect(boxes.scroll.bottom).toBeLessThanOrEqual(boxes.inputArea.top - 8);
    expect(boxes.scroll.bottom).toBeLessThanOrEqual(boxes.chipActions.top - 8);
  });

  test('returning from another tab keeps following chat when already at bottom', async ({ page }) => {
    await page.evaluate(() => {
      const messages = document.getElementById('messages');
      messages.innerHTML = '';
      for (let i = 0; i < 20; i++) {
        const bubble = document.createElement('div');
        bubble.className = 'msg assistant';
        bubble.style.minHeight = '120px';
        bubble.textContent = `new response ${i} `.repeat(20);
        messages.appendChild(bubble);
      }
      messages.scrollTop = messages.scrollHeight;
    });

    await setPageHidden(page, true);
    await page.evaluate(() => {
      const messages = document.getElementById('messages');
      const bubble = document.createElement('div');
      bubble.className = 'msg assistant';
      bubble.style.minHeight = '120px';
      bubble.textContent = 'late update '.repeat(80);
      messages.appendChild(bubble);
    });
    await setPageHidden(page, false);

    await expect.poll(() => page.locator('#messages').evaluate(el => (
      el.scrollHeight - el.scrollTop - el.clientHeight
    ))).toBeLessThan(150);
  });

  test('completed response scrolls to reveal its top when its insertion exceeds the threshold', async ({ page }) => {
    // Landing at the literal bottom would skip past a tall completed item
    // entirely, forcing a scroll back up to read it from the start. This
    // applies to any completed-item insertion the user was following at the
    // bottom for — not just their own just-sent message — including a turn
    // discovered from another tab/session via the realtime layer.
    await expect(page.locator('#messages')).toBeVisible();
    await page.evaluate(() => {
      const messages = document.getElementById('messages');
      messages.innerHTML = '';
      for (let i = 0; i < 12; i++) {
        const bubble = document.createElement('div');
        bubble.className = 'msg assistant';
        bubble.style.minHeight = '100px';
        bubble.textContent = `older response ${i}`;
        messages.appendChild(bubble);
      }
      messages.scrollTop = messages.scrollHeight;
      insertCompletedHistoryItem({
        id: 999,
        topic: 'squid',
        agent: 'codex',
        content: 'large completed response '.repeat(150),
        completed_at: '2026-08-14T12:00:00Z',
      });
    });

    const { bubbleTop, messagesTop, atBottom } = await page.evaluate(() => {
      const el = document.querySelector('[data-msg-id="999"]');
      const container = document.getElementById('messages');
      return {
        bubbleTop: el.getBoundingClientRect().top,
        messagesTop: container.getBoundingClientRect().top,
        atBottom: container.scrollHeight - container.scrollTop - container.clientHeight < 2,
      };
    });
    expect(Math.abs(bubbleTop - messagesTop)).toBeLessThan(2);
    expect(atBottom).toBe(false);
  });

  test('renders Codex unified diff tool blocks', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: { name: 'Diff', file: 'ui/app.js', diff: '@@ -1 +1 @@\n-old\n+new' } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const block = page.locator('.tool-block-history').first();
    await expect(block.locator('.tool-toggle')).toContainText('Diff: ui/app.js');
    await block.locator('.tool-toggle').click();
    await expect(block.locator('.diff-hunk')).toContainText('@@ -1 +1 @@');
    await expect(block.locator('.diff-remove')).toContainText('-old');
    await expect(block.locator('.diff-add')).toContainText('+new');
  });

  test('renders GitDiff changed files before legacy edit tools', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: { name: 'Edit', file: 'ui/app.js', old: 'old', new: 'new' } },
        { event: 'tool', data: {
          name: 'GitDiff',
          file_count: 1,
          additions: 1,
          deletions: 1,
          files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n-old\n+new',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const blocks = page.locator('.tool-block-history');
    await expect(blocks).toHaveCount(1);
    const block = blocks.first();
    await expect(block.locator('.tool-toggle')).toContainText('Changed files: 1 file, +1 -1');
    const fileToggle = block.locator('.gitdiff-file-toggle');
    await expect(fileToggle).toContainText('M ui/app.js');
    await expect(fileToggle).toBeVisible();
    const topToggleBox = await block.locator('.tool-toggle').boundingBox();
    const fileToggleBox = await fileToggle.boundingBox();
    expect(fileToggleBox.x - topToggleBox.x).toBeGreaterThanOrEqual(6);
    await fileToggle.click();
    const fileMetaBox = await block.locator('.gitdiff-file-body .diff-header-summary').boundingBox();
    expect(fileMetaBox.x - fileToggleBox.x).toBeGreaterThanOrEqual(6);
    await expect(block.locator('.diff-hunk')).toContainText('@@ -1 +1 @@');
  });

  test('large GitDiff loads and pages inline on demand', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    const offsets = [];
    let changed = false;
    await page.route('**/chat/1/diff-file?**', route => {
      const query = new URL(route.request().url()).searchParams;
      expect(query.get('repo')).toBe('/tmp/repo');
      expect(query.get('path')).toBe('ui/app.js');
      const offset = query.get('offset');
      offsets.push(offset);
      expect(query.get('cursor')).toBe(offset === '0' ? null : 'first-cursor');
      if (changed && offset !== '0') {
        return route.fulfill({ status: 409, json: { error: 'The diff changed. Reload it to continue.' } });
      }
      return route.fulfill({
        json: offset === '0'
          ? { diff: '@@ -1 +1 @@\n+first page\n', next_offset: 22, next_cursor: 'first-cursor' }
          : { diff: '+second page\n', next_offset: null, next_cursor: null },
      });
    });
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff', repo: '/tmp/repo', diff_deferred: true,
          file_count: 1, additions: 9000, deletions: 1,
          files: [{ status: 'M', path: 'ui/app.js', additions: 9000, deletions: 1, binary: false }],
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const file = page.locator('.gitdiff-file-toggle');
    await expect(file).toContainText('M app.js  +9000 -1');
    expect(offsets).toEqual([]);
    await file.click();
    const viewer = page.locator('.gitdiff-file-body');
    await expect(file).toHaveAttribute('aria-expanded', 'true');
    await expect(viewer.locator('.diff-add')).toHaveText('+first page');
    await file.click();
    await expect(viewer).toBeHidden();
    await expect(file).toHaveAttribute('aria-expanded', 'false');
    await file.click();
    await expect(viewer.locator('.diff-add')).toHaveText('+first page');
    expect(offsets).toEqual(['0']);

    changed = true;
    await viewer.getByRole('button', { name: 'Load more' }).click();
    await expect(viewer.getByRole('status')).toContainText('The diff changed');
    await expect(viewer.locator('.diff-add')).toHaveCount(0);
    await viewer.getByRole('button', { name: 'Reload diff' }).click();
    await expect(viewer.locator('.diff-add')).toHaveText('+first page');

    changed = false;
    await viewer.getByRole('button', { name: 'Load more' }).click();
    await expect(viewer.locator('.diff-add')).toHaveText(['+first page', '+second page']);
    await expect(viewer.getByRole('button', { name: 'Load more' })).toBeHidden();
    expect(offsets).toEqual(['0', '22', '0', '22']);
  });

  test('deferred tool diff fetches its stored patch only when opened', async ({ page }) => {
    let reads = 0;
    await page.route('**/chat/1/diff-tool/0?**', route => {
      reads++;
      return route.fulfill({ json: {
        diff: '@@ -1 +1 @@\n-old line\n+new line\n', next_offset: null, next_cursor: null,
      } });
    });
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [{
        id: 1, role: 'assistant', status: 'done', agent: 'codex', topic: 'default',
        prompt: 'Change app.js', content: 'Done', timestamp: new Date().toISOString(),
        context: JSON.stringify([{ name: 'Diff', file: 'ui/app.js', detail_index: 0 }]),
      }],
      has_more: false,
    } }));

    await page.reload();
    const toggle = page.getByRole('button', { name: /Diff: ui\/app\.js$/ });
    await expect(toggle).toBeVisible();
    expect(reads).toBe(0);
    await toggle.click();
    const viewer = page.locator('.tool-block').filter({ has: toggle }).locator('.tool-body');
    await expect(viewer.locator('.diff-remove')).toHaveText('-old line');
    await expect(viewer.locator('.diff-add')).toHaveText('+new line');
    expect(reads).toBe(1);
  });

  test('suppresses legacy edit list when GitDiff reports no net changes', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: { name: 'Edit', file: 'ui/app.js', old: 'old', new: 'new' } },
        { event: 'tool', data: {
          name: 'GitDiff',
          file_count: 0,
          additions: 0,
          deletions: 0,
          files: [],
          diff: '',
          no_changes: true,
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    await expect(page.locator(RESPONSE)).toContainText('Done');
    await expect(page.locator('.tool-block-history')).toHaveCount(0);
  });

  test('dedupes repeated legacy edit tool records', async ({ page }) => {
    const writeTool = {
      name: 'Write',
      tool_use_id: 'toolu_duplicate',
      file: '/tmp/repo/line.txt',
      content: 'new line\n',
    };
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: writeTool },
        { event: 'tool', data: writeTool },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const blocks = page.locator('.tool-block-history');
    await expect(blocks).toHaveCount(1);
    await expect(blocks.first().locator('.tool-toggle')).toContainText('Write: /tmp/repo/line.txt');
  });

  test('dedupes repeated legacy edit tool records from history', async ({ page }) => {
    const writeTool = {
      name: 'Write',
      tool_use_id: 'toolu_duplicate_history',
      file: '/tmp/repo/line.txt',
      content: 'new line\n',
    };
    await page.unroute('**/history**');
    await page.route('**/history**', r => r.fulfill({ json: {
      items: [{
        id: 8484,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'done',
        prompt: 'fix conflict',
        content: 'Done',
        context: JSON.stringify([writeTool, writeTool]),
        timestamp: new Date().toISOString(),
        adhoc: false,
      }],
      has_more: false,
    }}));

    await page.reload();
    await expect(page.locator(RESPONSE)).toContainText('Done');
    const blocks = page.locator('.tool-block-history');
    await expect(blocks).toHaveCount(1);
    await expect(blocks.first().locator('.tool-toggle')).toContainText('Write: /tmp/repo/line.txt');
  });

  test('GitDiff renders text diffs for files with generic trailing suffixes', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'config/squid.yaml.example' }],
          diff: 'diff --git a/config/squid.yaml.example b/config/squid.yaml.example\n@@ -1 +1,2 @@\n old\n+new',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const block = page.locator('.tool-block-history').first();
    await block.locator('.tool-toggle').click();
    await expect(block.locator('.gitdiff-file-toggle')).not.toHaveClass(/gitdiff-file-toggle--no-diff/);
    await expect(block.locator('.gitdiff-binary-badge')).toHaveCount(0);
    await expect(block.locator('.diff-add')).toContainText('+new');
  });

  test('GitDiff mobile labels shorten paths and keep long names clear of actions', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    const longPath = 'tests/test_deal_2822_tipt_unplaced_security_claim_with_a_very_long_file_name.py';
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { [longPath]: 'revertable', 'ui/app.js': 'revertable' },
    }));
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          file_count: 4,
          additions: 149,
          deletions: 1,
          files: [
            { status: 'M', path: 'ui/app.js' },
            { status: 'M', path: 'src/components/Button/index.ts' },
            { status: 'M', path: 'src/pages/Button/index.ts' },
            { status: 'A', path: longPath, additions: 148, deletions: 0, binary: false },
          ],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n-old\n+new',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const rows = page.locator('.gitdiff-file-toggle');
    await expect(rows).toContainText([
      'M app.js',
      'M components/Button/index.ts',
      'M pages/Button/index.ts',
      'A ' + longPath.split('/').pop(),
    ]);
    await expect(rows.nth(1)).toHaveAttribute('title', 'src/components/Button/index.ts');

    const row = page.locator('.gitdiff-file-row').last();
    await expect(row.locator('.gitdiff-file-toggle')).toHaveAttribute('title', longPath);
    const name = row.locator('.gitdiff-file-path');
    const counts = row.locator('.gitdiff-file-counts');
    const revert = row.getByRole('button', { name: 'revert', exact: true });
    const view = row.getByRole('button', { name: `Open ${longPath} in file viewer` });
    await expect(revert).toBeVisible();
    await expect(view).toBeVisible();
    await expect(counts).toHaveText('+148 -0');
    await expect(name).toHaveCSS('text-overflow', 'ellipsis');
    expect(await name.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);

    const [nameBox, countsBox, revertBox, viewBox] = await Promise.all(
      [name, counts, revert, view].map(el => el.boundingBox()),
    );
    for (const action of [revert, view]) {
      await expect(action).toHaveCSS('width', '24px');
      expect(await action.evaluate(el => getComputedStyle(el, '::before').maskImage)).toContain('image/svg+xml');
    }
    expect(viewBox.height).toBe((await rows.last().boundingBox()).height);
    expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(countsBox.x);
    expect(countsBox.x + countsBox.width).toBeLessThanOrEqual(revertBox.x);
    expect(revertBox.x + revertBox.width).toBeLessThanOrEqual(viewBox.x);
    const viewOnly = page.locator('.gitdiff-file-row').nth(1).locator('.gitdiff-file-open');
    expect((await viewOnly.boundingBox()).x).toBe(viewBox.x);
    expect((await rows.nth(1).boundingBox()).width).toBe((await rows.last().boundingBox()).width + revertBox.width);
    const revertAll = page.locator('.gitdiff-revert-all-btn');
    for (const prop of ['color', 'opacity']) {
      await expect(revertAll).toHaveCSS(prop, await revert.evaluate((el, key) => getComputedStyle(el)[key], prop));
    }
    expect(Math.abs(countsBox.y + countsBox.height / 2 - (viewBox.y + viewBox.height / 2))).toBeLessThan(1);

    const actionColors = () => Promise.all([view, revert, revertAll].map(button =>
      button.evaluate(el => {
        const { color, opacity } = getComputedStyle(el);
        return { color, opacity };
      })
    ));
    const mobileColors = await actionColors();
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await actionColors()).toEqual(mobileColors);
  });

  test('GitDiff file-open control is visible and opens the file viewer', async ({ page }) => {
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { 'ui/app.js': 'revertable' },
    }));
    await page.route('**/localfile**', route => route.fulfill({
      status: 200, contentType: 'text/plain', body: 'const opened = true;',
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+const opened = true;',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const openButton = page.getByRole('button', { name: 'Open ui/app.js in file viewer' });
    await expect(openButton).toBeVisible();
    await expect(openButton).toHaveText('view');
    const revertButton = page.getByRole('button', { name: 'revert' });
    await expect(revertButton).toBeVisible();
    await expect(page.locator('.gitdiff-file-row').locator('button')).toHaveText([
      'M ui/app.js  +1 -0',
      'revert',
      'view',
    ]);
    const [viewSize, revertSize] = await Promise.all([
      openButton.boundingBox(),
      revertButton.boundingBox(),
    ]);
    expect(viewSize.width).toBeCloseTo(revertSize.width, 0);
    expect(viewSize.height).toBeCloseTo(revertSize.height, 0);
    await openButton.click();

    await expect(page.locator('#file-modal-breadcrumb')).toContainText('tmp/repo/ui/app.js');
    await expect(page.locator('#file-modal-body')).toContainText('const opened = true;');
    await expect(page.locator('#file-modal-body .fv-changed')).toContainText('const opened = true;');
  });

  test('GitDiff opens binary media in the file viewer', async ({ page }) => {
    await page.route('**/localfile?**', route => route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64'),
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          file_count: 4,
          files: [
            { status: 'A', path: 'images/screenshot.png', binary: true },
            { status: 'M', path: 'videos/clip.mp4', binary: true },
            { status: 'A', path: 'archive.zip', binary: true },
            { status: 'D', path: 'images/removed.png', binary: true },
          ],
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    await expect(page.getByRole('button', { name: 'Open videos/clip.mp4 in file viewer' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open archive.zip in file viewer' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open images/removed.png in file viewer' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Open images/screenshot.png in file viewer' }).click();
    const preview = page.locator('#file-modal-body').getByRole('img', { name: 'screenshot.png' });
    await expect(preview).toBeVisible();
    await expect.poll(() => preview.evaluate(img => img.naturalWidth)).toBe(1);
    const viewer = page.getByRole('dialog', { name: 'File viewer' });
    await viewer.getByRole('button', { name: 'Zoom in' }).click();
    const canvas = viewer.locator('.media-zoom-viewport > div');
    await expect(canvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
    await canvas.evaluate(element => {
      for (const key of ['ArrowRight', 'ArrowDown', 'ArrowRight']) {
        element.parentElement.dispatchEvent(new KeyboardEvent('keydown', { key }));
      }
    });
    await expect(canvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 64, 32)');
    await viewer.getByRole('button', { name: 'Reset image view' }).click();
    await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');

    await viewer.getByRole('button', { name: 'Pan image' }).click();
    const cdp = await page.context().newCDPSession(page);
    const box = await canvas.boundingBox();
    const point = (id, dx) => ({ id, x: box.x + box.width / 2 + dx, y: box.y + box.height / 2 });
    const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    await touch('touchStart', point(1, -40));
    await touch('touchStart', point(1, -40), point(2, 40));
    await touch('touchMove', point(1, -80), point(2, 80));
    await touch('touchEnd');
    await expect(canvas).toHaveCSS('transform', 'matrix(2, 0, 0, 2, 0, 0)', { timeout: 2000 });
  });

  test('GitDiff file-open control is visible for mjs text diffs', async ({ page }) => {
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'scripts/build.mjs' }],
          diff: 'diff --git a/scripts/build.mjs b/scripts/build.mjs\n@@ -1 +1 @@\n+export const opened = true;',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const row = page.locator('.gitdiff-file-row');
    await expect(row.locator('.gitdiff-binary-badge')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open scripts/build.mjs in file viewer' })).toBeVisible();
  });

  test('streamed empty blocker retains the original turn and missing base reason', async ({ page }) => {
    const reason = 'Squid cannot read the original base commit.';
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff', repo: '/tmp/repo', worktree_repo: '/tmp/wt',
          worktree_blocker: true, worktree_msg_id: '7282', files: [], file_count: 0,
          worktree_status: 'promotion_failed', worktree_reason: reason,
        } },
        { data: 'Blocked' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const block = page.locator('[data-worktree-msg-id="7282"]');
    await expect(block.locator('.gitdiff-sync-notice')).toContainText(reason);
    await expect(block.locator('.tool-toggle')).not.toContainText('Changed files');
    await expect(block.getByRole('button', { name: 'Discard Turn' })).toBeVisible();
  });

  test('GitDiff uses streamed worktree sync status before showing actions', async ({ page }) => {
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { 'ui/app.js': 'revertable' },
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          worktree_repo: '/tmp/.squid/worktrees/topic/repo',
          worktree_status: 'pending',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+const opened = true;',
        } },
        { event: 'tool', data: {
          name: 'WorktreeSync',
          status: 'synced',
          repo: '/tmp/repo',
          worktree_repo: '/tmp/.squid/worktrees/topic/repo',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    await expect(page.locator('.tool-toggle')).toContainText('Changed files: 1 file, +1 -0');
    await expect(page.locator('.tool-toggle')).not.toContainText('pending');
    await expect(page.getByRole('button', { name: 'Open ui/app.js in file viewer' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'revert' })).toBeVisible();
  });

  test('GitDiff surfaces streamed worktree sync conflicts', async ({ page }) => {
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { 'ui/app.js': 'revertable' },
    }));
    let discardBody = null;
    await page.route('**/chat/1/worktree/retry', route => route.fulfill({
      status: 404,
      json: { error: 'worktree not found' },
    }));
    await page.route('**/chat/1/worktree/discard', route => {
      discardBody = route.request().postDataJSON();
      route.fulfill({ json: { ok: true } });
    });
    await page.route('**/localfile**', route => route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: 'line 1\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> turn\nline 7\n<<<<<<< HEAD\nours 2\n=======\ntheirs 2\n>>>>>>> turn\n',
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          worktree_repo: '/tmp/.squid/worktrees/topic/repo',
          worktree_status: 'pending',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+const opened = true;',
        } },
        { event: 'tool', data: {
          name: 'WorktreeSync',
          status: 'conflict',
          repo: '/tmp/repo',
          worktree_repo: '/tmp/.squid/worktrees/topic/repo',
          integration_worktree_path: '/tmp/.squid/worktrees/topic/repo-integration',
          conflicts: ['ui/app.js'],
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const block = page.locator('.tool-block-history').first();
    await expect(block.locator('.tool-toggle')).toContainText('Changed files: 1 file, +1 -0 · conflict');
    await expect(block.locator('.gitdiff-sync-notice')).toContainText('Worktree sync conflict: ui/app.js');
    await expect(block.locator('.gitdiff-sync-path')).toContainText('/tmp/.squid/worktrees/topic/repo-integration');
    await expect(page.getByRole('button', { name: 'Open ui/app.js in file viewer' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'revert' })).toHaveCount(0);
    await block.getByRole('button', { name: 'Conflicts' }).click();
    await expect(page.locator('#file-modal-breadcrumb')).toContainText('/tmp/.squid/worktrees/topic/repo-integration/ui/app.js');
    await expect(page.locator('.fv-edit-find')).toHaveValue('<<<<<<<');
    await expect(page.locator('#file-modal-body .fv-target')).toContainText('<<<<<<< HEAD');
    await expect(page.locator('.fv-edit-line')).toHaveValue('2');
    await page.locator('.fv-edit-tool-btn[aria-label="Next match"]').click();
    await expect(page.locator('#file-modal-body .fv-target')).toContainText('<<<<<<< HEAD');
    await expect(page.locator('.fv-edit-line')).toHaveValue('8');
    await page.locator('#file-modal-close').click();
    await expect(block.getByRole('button', { name: 'Auto-Resolve' })).toHaveAttribute('title', /Ask the model to merge both sides directly in the integration worktree/);
    await block.getByRole('button', { name: 'Resolve', exact: true }).click();
    await expect(block.locator('.gitdiff-sync-notice')).toContainText('Resolve failed: worktree not found');
    await expect(block.getByRole('button', { name: 'Discard Turn' })).toHaveAttribute('title', /already-applied main checkout changes are not reverted/);
    await block.getByRole('button', { name: 'Discard Turn' }).click();
    await expect(block.locator('.gitdiff-sync-notice')).toContainText('Worktree discarded');
    expect(discardBody).toEqual({ topic: 'default', repo: '/tmp/repo' });
  });

  test('auto-resolve reconciles its globally discovered bubble by message id', async ({ page }) => {
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({ json: {} }));
    await page.route('**/chat/1/worktree/auto-resolve', async route => {
      await page.evaluate(() => {
        const recovered = makeWipBubble({ id: 91, topic: 'default', agent: 'claude', adhoc: true,
          prompt: 'Auto-resolve merge conflict', content: '' });
        messages.appendChild(recovered);
      });
      await route.fulfill({
        status: 200,
        headers: { ...SSE_HEADERS, 'X-Squid-Msg-Id': '91' },
        body: sse(
          { event: 'meta', data: { agent: 'claude', msg_id: 91, adhoc: true } },
          { event: 'processing', data: { topic: 'default' } },
          { data: 'Resolved exactly once' },
          DONE,
          { event: 'resolve_result', data: { ok: true, files: ['ui/app.js'] } },
        ),
      });
    });
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff', repo: '/tmp/repo', worktree_repo: '/tmp/worktree', worktree_status: 'pending',
          file_count: 1, additions: 1, deletions: 0, files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+changed',
        } },
        { event: 'tool', data: {
          name: 'WorktreeSync', status: 'conflict', repo: '/tmp/repo', worktree_repo: '/tmp/worktree',
          integration_worktree_path: '/tmp/integration', conflicts: ['ui/app.js'],
        } },
        { data: 'Original response' }, DONE,
      ),
    }));

    await sendMsg(page);
    await page.getByRole('button', { name: 'Auto-Resolve' }).click();
    const resolved = page.locator('.msg.assistant[data-msg-id="91"]');
    await expect(resolved).toHaveCount(1);
    await expect(resolved).toContainText('Resolved exactly once');
    await expect(resolved).not.toContainText('{"topic":"default"}');
    await expect(page.locator(`${THINKING}[data-msg-id="91"]`)).not.toBeAttached();
  });

  test('realtime worktree and revert changes converge an existing GitDiff block', async ({ page }) => {
    let revertStatus = { 'ui/app.js': 'revertable' };
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({ json: revertStatus }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff', repo: '/tmp/repo', worktree_repo: '/tmp/worktree', worktree_status: 'pending',
          file_count: 1, additions: 1, deletions: 0, files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+changed',
        } },
        { event: 'tool', data: {
          name: 'WorktreeSync', status: 'conflict', repo: '/tmp/repo', worktree_repo: '/tmp/worktree',
          integration_worktree_path: '/tmp/integration', conflicts: ['ui/app.js'],
        } },
        { data: 'Original response' }, DONE,
      ),
    }));

    await sendMsg(page);
    const block = page.locator('.tool-block-history').first();
    await expect(block.getByRole('button', { name: 'Auto-Resolve' })).toBeVisible();

    // A trailing slash in an event's canonical repo must still match the
    // rendered tool's source repo and update the existing DOM in place.
    await page.evaluate(() => applyRealtimeWorktreeChange({
      msg_id: 1, payload: { repo: '/tmp/repo/', status: 'resolved' },
    }));
    await expect(block.locator('.tool-toggle')).toContainText('Conflict Resolved');
    await expect(block.getByRole('button', { name: 'Auto-Resolve' })).toHaveCount(0);
    await expect(block.getByRole('button', { name: 'revert' })).toBeVisible();

    revertStatus = { 'ui/app.js': 'reverted' };
    await page.evaluate(() => refreshAllRevertButtons({ force: true }));
    await expect(block.locator('.gitdiff-file-row')).toHaveClass(/gitdiff-file-row--reverted/);
    await expect(block.getByRole('button', { name: 'revert' })).toHaveCount(0);
  });

  test('blocked worktree response renders controls for original turn', async ({ page }) => {
    let retryUrl = null;
    let retryBody = null;
    await page.route('**/chat/*/worktree/retry', route => {
      retryUrl = route.request().url();
      retryBody = route.request().postDataJSON();
      route.fulfill({ json: { ok: true } });
    });
    await page.route('**/localfile**', route => route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: 'line 1\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> turn\n',
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 409,
      json: {
        error: 'worktree sync requires attention before starting another turn',
        worktrees: [{
          repo_root: '/tmp/repo',
          worktree_path: '/tmp/.squid/worktrees/topic/repo',
          integration_worktree_path: '/tmp/.squid/worktrees/topic/repo-integration',
          status: 'conflict',
          msg_id: '7282',
          conflicts: ['ui/app.js'],
        }],
      },
    }));

    await sendMsg(page);
    await expect(page.locator(MSG_ERROR)).toContainText('worktree sync requires attention');
    const block = page.locator('.tool-block-history').first();
    await expect(block.locator('.gitdiff-sync-notice')).toContainText('Worktree sync conflict: ui/app.js');
    await expect(block.getByRole('button', { name: 'Conflicts' })).toBeVisible();
    await expect(block.getByRole('button', { name: 'Auto-Resolve' })).toBeVisible();
    await expect(block.getByRole('button', { name: 'Discard Turn' })).toHaveAttribute(
      'title',
      /later blocked message points at turn #7282.*Discard only this isolated turn's pending worktree changes/,
    );
    await block.evaluate(el => el.after(el.cloneNode(true)));
    await expect(page.locator('.tool-block-history .gitdiff-sync-notice')).toHaveCount(2);
    await block.getByRole('button', { name: 'Resolve', exact: true }).click();
    await expect(page.locator('.tool-block-history .gitdiff-sync-notice')).toHaveText([
      /Worktree resolved and synced/,
      /Worktree resolved and synced/,
    ]);
    await expect(page.locator('.tool-block-history').nth(0).locator('.gitdiff-resolved-label')).toHaveText('Resolved');
    await expect(page.locator('.tool-block-history').nth(1).locator('.gitdiff-resolved-label')).toHaveText('Resolved');
    expect(retryUrl).toContain('/chat/7282/worktree/retry');
    expect(retryBody).toEqual({ topic: 'default', repo: '/tmp/repo', force: false });
  });

  test('active worktree blocker offers retry sync and discard controls', async ({ page }) => {
    let retryBody = null;
    await page.route('**/chat/*/worktree/retry', route => {
      retryBody = route.request().postDataJSON();
      route.fulfill({ json: { ok: true } });
    });
    await page.route('**/chat', route => route.fulfill({
      status: 409,
      json: {
        error: 'worktree sync requires attention before starting another turn',
        worktrees: [{
          repo_root: '/tmp/repo',
          worktree_path: '/tmp/.squid/worktrees/topic/repo',
          status: 'active',
          msg_id: '7283',
        }],
      },
    }));

    await sendMsg(page);
    const block = page.locator('.tool-block-history').first();
    await expect(block.locator('.gitdiff-sync-notice')).toContainText('Worktree sync active');
    await expect(block.getByRole('button', { name: 'Retry Sync' })).toBeVisible();
    await expect(block.getByRole('button', { name: 'Discard Turn' })).toBeVisible();
    await expect(block.getByRole('button', { name: 'Resolve', exact: true })).toHaveCount(0);
    await expect(block.getByRole('button', { name: 'Conflicts' })).toHaveCount(0);
    await expect(block.getByRole('button', { name: 'Open worktree changes in file viewer' })).toHaveCount(0);
    await expect(block.getByRole('button', { name: 'revert' })).toHaveCount(0);

    await block.getByRole('button', { name: 'Retry Sync' }).click();
    await expect(block.locator('.gitdiff-sync-notice')).toContainText('Worktree synced');
    expect(retryBody).toEqual({ topic: 'default', repo: '/tmp/repo', force: false });
  });

  test('mobile browser back closes GitDiff file viewer back to diff list', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { 'ui/app.js': 'revertable' },
    }));
    await page.route('**/localfile**', route => route.fulfill({
      status: 200, contentType: 'text/plain', body: 'const opened = true;',
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+const opened = true;',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    await page.getByRole('button', { name: 'Open ui/app.js in file viewer' }).click();
    await expect(page.locator('#file-modal-box')).toBeVisible();
    await expect(page.locator('#file-modal-body')).toContainText('const opened = true;');

    await page.evaluate(() => history.back());
    await expect(page.locator('#file-modal-box')).toHaveCount(0);
    await expect(page.locator('.gitdiff-file-row')).toContainText('M app.js');
    await expect(page.locator('#view-chat')).toHaveClass(/active/);
  });

  test('GitDiff file-open uses source repo instead of worktree repo', async ({ page }) => {
    const openedPaths = [];
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { 'ui/app.js': 'revertable' },
    }));
    await page.route('**/localfile**', route => {
      const url = new URL(route.request().url());
      openedPaths.push(url.searchParams.get('path'));
      route.fulfill({ status: 200, contentType: 'text/plain', body: 'const opened = true;' });
    });
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/Users/haebin/.squid/worktrees/ef27c425/sqd-squid-2066-921e61',
          source: '/Users/haebin/Work/squid',
          worktree_repo: '/Users/haebin/.squid/worktrees/ef27c425/sqd-squid-2066-921e61',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+const opened = true;',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    await page.getByRole('button', { name: 'Open ui/app.js in file viewer' }).click();

    await expect(page.locator('#file-modal-breadcrumb')).toContainText('Work/squid/ui/app.js');
    expect(openedPaths[0]).toBe('/Users/haebin/Work/squid/ui/app.js');
    expect(openedPaths[0]).not.toContain('/.squid/worktrees/');
  });

  test('revert eligibility is refreshed for new GitDiff blocks and after a revert', async ({ page }) => {
    const statusRequests = [];
    await page.route('**/chat/*/diff-revert-status**', route => {
      const msgId = route.request().url().match(/\/chat\/(\d+)\//)[1];
      statusRequests.push(msgId);
      route.fulfill({ json: { 'ui/app.js': 'revertable' } });
    });
    await page.route('**/chat/1/revert', route => route.fulfill({ json: { ok: true, reverted: ['ui/app.js'] } }));

    const gitDiffTool = {
      name: 'GitDiff', repo: '/tmp/repo', file_count: 1, additions: 1, deletions: 0,
      files: [{ status: 'M', path: 'ui/app.js' }],
      diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+const opened = true;',
    };

    // First message completes with a GitDiff tool block (msg_id 1).
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { event: 'tool', data: gitDiffTool }, { data: 'Done' }, DONE),
    }), { times: 1 });
    await sendMsg(page, 'first');
    await expect(page.locator('.tool-block-history')).toHaveCount(1);
    await expect.poll(() => statusRequests).toEqual(['1']);

    const original = await page.locator('.gitdiff-revert-btn').elementHandle();
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        { event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 3, adhoc: false } },
        { data: 'Text only response' }, DONE,
      ),
    }), { times: 1 });
    await sendMsg(page, 'no edits');
    await expect(page.getByText('Text only response', { exact: true })).toBeVisible();
    expect(statusRequests).toEqual(['1']);

    // Second message completes with its own GitDiff tool block (msg_id 2).
    // Rendering it can retroactively change older blocks' eligibility, so the
    // existing block is rechecked along with the new one.
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        { event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 2, adhoc: false } },
        { event: 'tool', data: gitDiffTool },
        { data: 'Done' },
        DONE,
      ),
    }));
    await sendMsg(page, 'second');
    await expect(page.locator('.tool-block-history')).toHaveCount(2);
    await expect.poll(() => statusRequests).toEqual(['1', '1', '2']);
    await expect(page.locator('.tool-block-history[data-revert-checked="1"]')).toHaveCount(2);
    expect(await original.evaluate(btn => btn.isConnected)).toBe(true);

    // Reverting changes the working tree, so eligibility for every block -
    // including the already-checked one - needs a fresh check.
    await page.locator('.tool-block-history').first().getByRole('button', { name: 'revert' }).click();
    await expect(page.locator('#restart-modal')).toHaveClass(/open/);
    await expect(page.locator('#restart-modal-title')).toHaveText('Revert ui/app.js?');
    await page.locator('#restart-modal-confirm').click();
    await expect.poll(() => statusRequests).toEqual(['1', '1', '2', '1', '2']);
  });

  test('single-file revert can be cancelled before request', async ({ page }) => {
    let revertRequests = 0;
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { 'ui/app.js': 'revertable' },
    }));
    await page.route('**/chat/1/revert', route => {
      revertRequests++;
      route.fulfill({ json: { ok: true, reverted: ['ui/app.js'] } });
    });
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          file_count: 1,
          additions: 1,
          deletions: 0,
          files: [{ status: 'M', path: 'ui/app.js' }],
          diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n+const opened = true;',
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    await page.getByRole('button', { name: 'revert' }).click();
    await expect(page.locator('#restart-modal-title')).toHaveText('Revert ui/app.js?');
    await page.locator('#restart-modal-cancel').click();
    await expect(page.locator('#restart-modal')).not.toHaveClass(/open/);
    expect(revertRequests).toBe(0);
  });

  test('revert all does not show success when no files reverted', async ({ page }) => {
    await page.route('**/chat/1/diff-revert-status**', route => route.fulfill({
      json: { 'ui/app.js': 'revertable', 'ui/style.css': 'revertable' },
    }));
    await page.route('**/chat/1/revert', route => route.fulfill({
      json: {
        ok: true,
        reverted: [],
        failed: [{ file: 'ui/app.js', error: 'patch does not apply' }],
      },
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'tool', data: {
          name: 'GitDiff',
          repo: '/tmp/repo',
          file_count: 2,
          additions: 2,
          deletions: 0,
          files: [
            { status: 'M', path: 'ui/app.js' },
            { status: 'M', path: 'ui/style.css' },
          ],
          diff: [
            'diff --git a/ui/app.js b/ui/app.js',
            '@@ -1 +1 @@',
            '+const opened = true;',
            'diff --git a/ui/style.css b/ui/style.css',
            '@@ -1 +1 @@',
            '+body { color: red; }',
          ].join('\n'),
        } },
        { data: 'Done' },
        DONE,
      ),
    }));

    await sendMsg(page);
    const revertAll = page.getByRole('button', { name: 'Revert all 2 files' });
    await revertAll.click();
    await expect(page.locator('#restart-modal-title')).toHaveText('Revert 2 files?');
    await page.locator('#restart-modal-confirm').click();

    await expect(revertAll).toBeEnabled();
    await expect(revertAll).toHaveText('Revert all 2 files');
    await expect(revertAll).toHaveAttribute('title', 'patch does not apply');
  });

  test('recovered completion restores GitDiff and renders one end timestamp', async ({ page }) => {
    const gitDiff = {
      name: 'GitDiff',
      file_count: 1,
      additions: 1,
      deletions: 1,
      files: [{ status: 'M', path: 'ui/app.js' }],
      diff: 'diff --git a/ui/app.js b/ui/app.js\n@@ -1 +1 @@\n-old\n+new',
    };
    await page.route('**/chat/*/status', r => r.fulfill({ json: {
      status: 'done',
      content: 'Recovered response',
      context: JSON.stringify([gitDiff]),
    } }));
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(META, { data: 'Partial response' }),
    }));

    await sendMsg(page);
    await expect(page.locator('.tool-block-history')).toHaveCount(1, { timeout: 5_000 });
    await expect(page.locator(RESPONSE)).toContainText('Recovered response');
    await expect(page.locator('.msg-time')).toHaveCount(2); // user start + assistant completion
    await page.waitForTimeout(2_200);
    await expect(page.locator('.msg-time')).toHaveCount(2);
  });

  test('live recovery retries a failed status request until final completion', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: { ...SSE_HEADERS, 'X-Squid-Msg-Id': '90' },
      body: '',
    }));

    let statusCalls = 0;
    await page.route('**/chat/90/status', r => {
      statusCalls++;
      if (statusCalls === 1) {
        return r.fulfill({ json: { id: 90, status: 'pending', content: 'Partial response' } });
      }
      if (statusCalls === 2) {
        return r.fulfill({ status: 503 });
      }
      return r.fulfill({ json: {
        id: 90,
        topic: 'default',
        agent: 'claude',
        backend: 'claude',
        status: 'done',
        content: 'Recovered final response',
        adhoc: false,
        timestamp: new Date().toISOString(),
      }});
    });

    await sendMsg(page);

    await expect(page.locator(RESPONSE).filter({ hasText: 'Recovered final response' })).toBeVisible({ timeout: 8_000 });
    await expect(page.locator(MSG_ERROR).filter({ hasText: 'Response interrupted.' })).not.toBeAttached();
    expect(statusCalls).toBeGreaterThanOrEqual(3);
  });

  test('a late status poll cannot overwrite a completed response', async ({ page }) => {
    await page.route('**/chat', route => route.fulfill({
      status: 200,
      headers: { ...SSE_HEADERS, 'X-Squid-Msg-Id': '90' },
      body: '',
    }));

    let statusCalls = 0;
    let holdPoll;
    const heldPoll = new Promise(resolve => { holdPoll = resolve; });
    await page.route('**/chat/90/status', route => {
      statusCalls++;
      if (statusCalls === 1) return route.fulfill({ json: { status: 'pending' } });
      if (statusCalls === 2) {
        holdPoll(route);
        return;
      }
      return route.fulfill({ json: {
        id: 90, topic: 'default', agent: 'claude', status: 'done', content: 'Recovered final response',
      } });
    });

    await sendMsg(page);
    await expect.poll(() => statusCalls).toBe(1);
    const thinking = await page.locator(THINKING).elementHandle();
    await page.evaluate(() => { window.delayedStatusPoll = _activePollImmediate(); });
    const delayed = await heldPoll;
    await page.evaluate(() => _activePollImmediate());
    await expect(page.locator(RESPONSE)).toContainText('Recovered final response');

    await delayed.fulfill({ json: { status: 'error', content: 'Stale status error' } });
    await page.evaluate(() => window.delayedStatusPoll);
    expect(await thinking.evaluate(el => el.classList.contains('msg-thinking-done'))).toBe(false);
    await expect(page.locator(RESPONSE)).toContainText('Recovered final response');
    await expect(page.locator(MSG_ERROR)).toHaveCount(0);
  });

  test('stream error after partial content keeps partial in thinking bubble only', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(META, { data: 'Partial answer' }, { event: 'error', data: 'Connection lost' }),
    }));

    await sendMsg(page);

    const statusBubble = page.locator('.msg-thinking-done');
    await expect(statusBubble).toContainText('Partial answer');
    await expect(statusBubble).toContainText('Connection lost');
    await expect(page.locator(RESPONSE)).not.toBeAttached();
    await expect(page.locator(MSG_ERROR)).not.toBeAttached();
  });

  test('stream error with message id keeps polling until final completion', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: { ...SSE_HEADERS, 'X-Squid-Msg-Id': '92' },
      body: sse(
        { event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 92, adhoc: false } },
        { event: 'status', data: 'Wrapping up...' },
        { event: 'error', data: 'Connection lost' },
      ),
    }));

    let statusCalls = 0;
    await page.route('**/chat/92/status', r => {
      statusCalls++;
      if (statusCalls === 1) {
        return r.fulfill({ json: { id: 92, status: 'pending', content: '' } });
      }
      if (statusCalls === 2) {
        return r.fulfill({ status: 503 });
      }
      return r.fulfill({ json: {
        id: 92,
        topic: 'default',
        agent: 'claude',
        backend: 'claude',
        status: 'done',
        content: 'Recovered final response',
        adhoc: false,
        timestamp: new Date().toISOString(),
      }});
    });

    await sendMsg(page);

    await expect(page.locator(RESPONSE).filter({ hasText: 'Recovered final response' })).toBeVisible({ timeout: 8_000 });
    await expect(page.locator(MSG_ERROR).filter({ hasText: 'Connection lost' })).not.toBeAttached();
    expect(statusCalls).toBeGreaterThanOrEqual(3);
  });

  test('polling error after partial content keeps partial in thinking bubble only', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: { ...SSE_HEADERS, 'X-Squid-Msg-Id': '91' },
      body: '',
    }));

    let statusCalls = 0;
    await page.route('**/chat/91/status', r => {
      statusCalls++;
      if (statusCalls === 1) {
        return r.fulfill({ json: { id: 91, status: 'pending', content: 'Partial response' } });
      }
      return r.fulfill({ json: { id: 91, status: 'error', content: 'Partial response' } });
    });

    await sendMsg(page);

    const statusBubble = page.locator('.msg-thinking-done');
    await expect(statusBubble).toContainText('Partial response', { timeout: 5_000 });
    await expect(statusBubble).toContainText('Connection interrupted.');
    await expect(page.locator(RESPONSE)).not.toBeAttached();
    await expect(page.locator(MSG_ERROR)).not.toBeAttached();
  });

  test('status events are hidden after final response completes', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { event: 'status', data: 'Thinking...' }, { data: 'Result' }, DONE),
    }));

    await sendMsg(page);
    await expect(page.locator(RESPONSE)).toBeVisible();
    await expect(page.locator(RESPONSE)).toContainText('Result');
    await expect(page.locator(RESPONSE)).not.toContainText('Thinking...');
    await expect(page.locator(THINKING)).not.toBeAttached();
    await expect(page.locator('.msg-thinking-done')).not.toBeAttached();
    await look(page);  // pause — observe: only final response bubble
  });

  test('status streaming preserves newlines and adjacent delta chunks', async ({ page }) => {
    const body = sse(META)
      + 'event: status\ndata: first line\ndata: sec\n\n'
      + 'event: status\ndata: ond line\n\n'
      + sse({ data: 'Final response' }, DONE);
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS, body,
    }));

    await sendMsg(page);

    await expect(page.locator(THINKING)).not.toBeAttached();
    await expect(page.locator(RESPONSE)).toContainText('Final response');
    await expect(page.locator(RESPONSE)).not.toContainText('first line');
  });

  test('partial status remains in status bubble when the response errors', async ({ page }) => {
    const statusEvents = Array.from({ length: 40 }, (_, i) => ({
      event: 'status',
      data: `Checking the code ${i + 1}...`,
    }));
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        ...statusEvents,
        { event: 'error', data: 'Backend unavailable' },
      ),
    }));

    await sendMsg(page);

    const statusBubble = page.locator('.msg-thinking-done');
    await expect(statusBubble.locator('.thinking-body')).toContainText('Checking the code 1...');
    await expect(statusBubble.getByRole('button', { name: 'Double thinking height' })).not.toBeVisible();
    await statusBubble.locator('.thinking-toggle').click();
    await expect(statusBubble.getByRole('button', { name: 'Double thinking height' })).toBeVisible();
    const normalMax = await statusBubble.locator('.thinking-body').evaluate(el => parseFloat(getComputedStyle(el).maxHeight));
    await statusBubble.getByRole('button', { name: 'Double thinking height' }).click();
    await expect(statusBubble).toHaveClass(/thinking-tall/);
    const tallMax = await statusBubble.locator('.thinking-body').evaluate(el => parseFloat(getComputedStyle(el).maxHeight));
    expect(tallMax).toBeGreaterThan(normalMax * 1.8);
    const response = page.locator(RESPONSE);
    await expect(response.locator(MSG_ERROR)).toHaveText('Backend unavailable');
    await expect(response).not.toContainText('Checking the code...');
  });

  test('agent-prefixed status appears in the thought bubble', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'status', data: '[Agent: scan panels] Searching file viewer code...' },
        { event: 'error', data: 'Backend unavailable' },
      ),
    }));

    await sendMsg(page);

    const statusBubble = page.locator('.msg-thinking-done');
    await expect(statusBubble.locator('.thinking-body')).toContainText('[Agent: scan panels] Searching file viewer code...');
    const response = page.locator(RESPONSE);
    await expect(response.locator(MSG_ERROR)).toHaveText('Backend unavailable');
    await expect(response).not.toContainText('Searching file viewer code...');
  });

  test('terminated response error removes the status bubble', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        META,
        { event: 'status', data: 'Let me find the file browser header.' },
        { event: 'error', data: 'CLI exited -15: ' },
      ),
    }));

    await sendMsg(page);

    await expect(page.locator(THINKING)).not.toBeAttached();
    await expect(page.locator(RESPONSE)).toHaveCount(1);
    await expect(page.locator(RESPONSE).locator(MSG_ERROR)).toHaveText('Response interrupted.');
  });

  test('websocket recovery replaces its connection error with waiting state', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSocket = null;
      window.__webSockets = [];
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          window.__webSockets.push(this);
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: {} });
          });
        }
        send() {}
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [{ id: 86, topic: 'squid', agent: 'claude', backend: 'claude', status: 'pending',
        prompt: 'recover me', content: '', adhoc: false }],
      has_more: false,
    }}));

    await page.goto('/');
    await page.waitForFunction(() => window.__webSocket?.readyState === 1);
    const live = page.locator(`${THINKING}[data-msg-id="86"] .thinking-live`);
    await page.evaluate(() => window.__webSocket.onclose?.());
    await expect(live).toContainText('WebSocket connection failed; retrying…');
    await page.waitForFunction(() => window.__webSockets.length >= 2 && window.__webSocket.readyState === 1);
    await page.evaluate(() => window.__webSocket.receive({ v: 1, type: 'subscribed', payload: {} }));
    await expect(live).toContainText('Waiting for new updates…');
    await expect(live).not.toContainText('WebSocket connection failed');
  });

  test('interrupted stream before meta keeps a recovering status bubble', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: { ...SSE_HEADERS, 'X-Squid-Msg-Id': '88' },
      body: '',
    }));
    await page.route('**/chat/88/status', r => r.fulfill({ json: {
      id: 88,
      status: 'pending',
      content: '',
    }}));

    await sendMsg(page);

    const statusBubble = page.locator(THINKING);
    await expect(statusBubble).toBeVisible();
    await expect(statusBubble).toContainText('Connection interrupted');
    await expect(page.locator(RESPONSE)).not.toBeAttached();
  });

  test('interrupted stream without headers recovers message id from process tracker', async ({ page }) => {
    let submitted = false;
    await page.route('**/chat', r => {
      submitted = true;
      return r.fulfill({
        status: 200,
        headers: SSE_HEADERS,
        body: '',
      });
    });
    // A matching process already in the pre-submission baseline belongs to
    // older work and must not be adopted by this new command.
    await page.route('**/processes', r => r.fulfill({ json: submitted ? [
      { topic: 'default', agent: 'claude', adhoc: true, msg_id: 89, state: 'running' },
    ] : [] }));
    await page.route('**/chat/89/status', r => r.fulfill({ json: {
      id: 89,
      status: 'pending',
      content: '',
    }}));

    await sendMsg(page);

    const statusBubble = page.locator(THINKING);
    await expect(statusBubble).toBeVisible();
    await expect(statusBubble).toContainText('Connection interrupted');
    await expect(statusBubble).toHaveAttribute('data-msg-id', '89');
  });

  test('thinking bubble removed when no status events', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'Hello' }, DONE),
    }));

    await sendMsg(page);
    await expect(page.locator(RESPONSE)).toBeVisible();
    await expect(page.locator(THINKING)).not.toBeAttached();
    await look(page);  // pause — observe: only response bubble, thinking bubble gone
  });

  test('error appears at bottom in bubble', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { event: 'error', data: 'Backend unavailable' }),
    }));

    await sendMsg(page);
    const errorBubble = page.locator(RESPONSE);
    await expect(errorBubble).toBeVisible();
    await expect(errorBubble.locator(MSG_ERROR)).toContainText('Backend unavailable');
    const last = page.locator('#messages > *').last();
    await expect(last).toHaveClass(/assistant/);
    await look(page);  // pause — observe: error message in bubble at bottom
  });

  test('auth-required error shows login button before the error text', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { event: 'error', data: '[[cli-auth-required:claudecode]] Not logged in — run /login' }),
    }));

    await sendMsg(page);
    const errorBubble = page.locator(RESPONSE);
    await expect(errorBubble).toBeVisible();
    const loginBtn = errorBubble.locator('.auth-login-btn');
    await expect(loginBtn).toHaveText('Log in to Claude Code');
    await expect(errorBubble.locator(MSG_ERROR)).toContainText('Not logged in — run /login');

    // Button must render first so it leads the message, not trail it.
    const order = await errorBubble.locator('.auth-login-btn, .msg-error').evaluateAll(
      els => els.map(el => el.className),
    );
    expect(order[0]).toContain('auth-login-btn');
    await look(page);  // pause — observe: login button leads the error text
  });

  test('dedicated Claude login retries the failed prompt on its original route', async ({ page }) => {
    const turns = [];
    await page.route('**/chat', route => {
      turns.push(route.request().postDataJSON());
      const meta = { ...META, data: { ...META.data, agent: 'clape', msg_id: turns.length } };
      return route.fulfill({
        status: 200, headers: SSE_HEADERS,
        body: turns.length === 1
          ? sse(meta, {
            event: 'error',
            data: '[[cli-auth-required:claudecode:anthropic_pers]] Sign in to this subscription provider.',
          })
          : sse(meta, { data: 'Retried response' }, STATS, DONE),
      });
    });
    let loginResult = '1';
    await page.route('**/auth/session', route => route.fulfill({
      json: { id: 'claude-login', command: 'claude auth login' },
    }));
    await page.route('**/auth/session/claude-login', route => route.fulfill({ json: { state: 'running' } }));
    await page.route('**/auth/session/claude-login/events', route => route.fulfill({
      status: 200, headers: SSE_HEADERS, body: sse({ event: 'exit', data: loginResult }),
    }));

    await page.route('**/localfile/check-paths', route => route.fulfill({ json: {
      paths: route.request().postDataJSON().paths.map(path => ({
        path, resolved_path: path, exists: true, is_file: true,
      })),
    }}));
    await page.evaluate(() => setAttachedFiles([{ path: '/original.txt' }], 'original'));
    await sendMsg(page, '#original@clape Run this prompt');
    const login = page.locator(RESPONSE).locator('.auth-login-btn');
    await expect(login).toBeVisible();
    await page.evaluate(() => {
      setTopicChip('other', 'other-agent');
      setAttachedFiles([{ path: '/new.txt' }]);
    });
    const authRequest = page.waitForRequest('**/auth/session');
    await login.click();
    expect((await authRequest).postDataJSON()).toMatchObject({
      harness: 'claudecode', provider: 'anthropic_pers', mode: 'login',
    });
    const retryLogin = page.locator('#auth-panel-retry-btn');
    await expect(retryLogin).toBeVisible();
    expect(turns).toHaveLength(1);

    loginResult = '0';
    await retryLogin.click();
    await expect(page.locator(RESPONSE)).toHaveCount(2);
    await expect(page.locator(RESPONSE).last()).toContainText('Retried response');
    expect(turns).toHaveLength(2);
    expect(turns[0].attached_paths).toEqual(['/original.txt']);
    expect(turns[1].attached_paths).toEqual(['/original.txt']);
    expect(turns[1]).toMatchObject({
      topic: 'original', agent: 'clape', message: 'Run this prompt', adhoc: false,
    });
  });

  test('login from history retries with the stored request context', async ({ page }) => {
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [{
        id: 86, topic: 'original', agent: 'clape', status: 'error', adhoc: true,
        prompt: 'Retry this from history', prompt_lookback: 2,
        prompt_context: JSON.stringify({ pins: [14, 22], mem: true, attached_paths: ['/original.txt'] }),
        content: '[[cli-auth-required:claudecode:anthropic_pers]] Sign in to this subscription provider.',
      }],
      has_more: false,
    }}));
    await page.route('**/auth/session', route => route.fulfill({
      json: { id: 'claude-login', command: 'claude auth login' },
    }));
    await page.route('**/auth/session/claude-login', route => route.fulfill({ json: { state: 'running' } }));
    await page.route('**/auth/session/claude-login/events', route => route.fulfill({
      status: 200, headers: SSE_HEADERS, body: sse({ event: 'exit', data: '0' }),
    }));
    await page.route('**/chat', route => route.fulfill({
      status: 200, headers: SSE_HEADERS, body: sse(META, { data: 'Retried response' }, STATS, DONE),
    }));

    await page.reload();
    const retry = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/chat');
    await page.locator('.history-item[data-msg-id="86"] .auth-login-btn').click();
    expect((await retry).postDataJSON()).toMatchObject({
      topic: 'original', agent: 'clape', message: 'Retry this from history',
      adhoc: true, lookback: 2, lookback_via_pins: true,
      pinned_ids: [14, 22], include_topic_memory: true, attached_paths: ['/original.txt'],
    });
  });

  test('locked Cursor keychain error offers unlock instead of login', async ({ page }) => {
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(META, {
        event: 'error',
        data: '[[cli-auth-required:cursor]] Error: Your macOS login keychain is locked.',
      }),
    }));

    await sendMsg(page);
    const authBtn = page.locator(RESPONSE).locator('.auth-login-btn');
    await expect(authBtn).toHaveText('Unlock keychain');
    await expect(authBtn).toHaveAttribute('data-auth-mode', 'unlock');
    await expect(authBtn).not.toContainText('Log in');
  });
});

test.describe('parallel responses', () => {
  test.beforeEach(async ({ page }) => {
    await mockBackend(page);
    await page.goto('/');
  });

  test('two concurrent responses both land at bottom without early bubble insertion', async ({ page }) => {
    const routes = [];
    const bothIntercepted = new Promise(resolve => {
      page.route('**/chat', route => {
        routes.push(route);
        if (routes.length === 2) resolve();
      });
    });

    await sendMsg(page, '#a hello');
    await sendMsg(page, '#b world');
    await bothIntercepted;

    // ── LOOK: both requests in flight, no response bubbles yet ───────────────
    await expect(page.locator(RESPONSE)).not.toBeAttached();
    await look(page);  // pause — observe: two thinking bubbles, zero response bubbles

    await routes[1].fulfill({ status: 200, headers: SSE_HEADERS, body: sse(META, { data: 'Second done first' }, DONE) });
    await expect(page.locator(RESPONSE)).toHaveCount(1);
    await look(page);  // pause — observe: one bubble at bottom, other still thinking

    await routes[0].fulfill({ status: 200, headers: SSE_HEADERS, body: sse(META, { data: 'First done second' }, DONE) });
    await expect(page.locator(RESPONSE)).toHaveCount(2);
    await look(page);  // pause — observe: both bubbles at bottom in completion order
  });

  test('stats and diff blocks stay anchored to their own bubble when a concurrent turn finishes first', async ({ page }) => {
    const routes = [];
    const bothIntercepted = new Promise(resolve => {
      page.route('**/chat', route => {
        routes.push(route);
        if (routes.length === 2) resolve();
      });
    });

    await sendMsg(page, '#a hello');
    await sendMsg(page, '#b world');
    await bothIntercepted;

    // #b finishes first and its bubble becomes the last child of #messages —
    // the exact condition under which a tail-append would misplace #a's stats/diff.
    await routes[1].fulfill({ status: 200, headers: SSE_HEADERS, body: sse(META, { data: 'B done first' }, DONE) });
    await expect(page.locator(RESPONSE)).toHaveCount(1);

    await routes[0].fulfill({ status: 200, headers: SSE_HEADERS, body: sse(
      META,
      { event: 'stats', data: { session_id: 'sid-a', input_tokens: 10, output_tokens: 5 } },
      { event: 'tool', data: {
        name: 'GitDiff',
        file_count: 1,
        additions: 1,
        deletions: 0,
        files: [{ status: 'M', path: 'a.py' }],
        diff: 'diff --git a/a.py b/a.py\n@@ -0,0 +1 @@\n+new',
      } },
      { data: 'A done second' },
      DONE,
    ) });
    await expect(page.locator(RESPONSE)).toHaveCount(2);
    await expect(page.locator('.tool-block-history')).toHaveCount(1);

    // #a's bubble, its stats footer, and its diff block must sit consecutively
    // — not #a's bubble, then #b's whole message, then #a's stats/diff at the tail.
    const order = await page.evaluate(() => [...document.getElementById('messages').children].map(el =>
      el.classList.contains('tool-block-history') ? 'diff'
        : el.classList.contains('stats') ? 'stats'
        : el.matches('.msg.assistant') ? `bubble:${el.textContent.includes('A done second') ? 'a' : el.textContent.includes('B done first') ? 'b' : '?'}`
        : el.tagName.toLowerCase()));
    const aIdx = order.indexOf('bubble:a');
    const diffIdx = order.indexOf('diff');
    expect(aIdx).toBeGreaterThanOrEqual(0);
    expect(diffIdx).toBeGreaterThan(aIdx);
    // Nothing (in particular, not #b's bubble) sits between #a's bubble and
    // its own diff block — only its own stats footer, if present.
    expect(order.slice(aIdx + 1, diffIdx).every(x => x === 'stats')).toBe(true);
  });

});

test.describe('recovered pending responses', () => {
  test('healthy realtime Flow watcher expires without HTTP polling', async ({ page }) => {
    await page.addInitScript(() => {
      const nativeSetInterval = window.setInterval.bind(window);
      window.setInterval = (callback, delay, ...args) =>
        nativeSetInterval(callback, delay === 1500 ? 1 : delay, ...args);
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          if (JSON.parse(data).type === 'subscribe') {
            this.serverSubscribed = true;
            this.receive({ v: 1, type: 'subscribed', payload: {} });
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
    let polls = 0;
    await page.route('**/chat/flow/run-expire/steps**', route => {
      polls++;
      route.fulfill({ json: { messages: [], complete: false } });
    });

    await page.goto('/');
    await page.waitForFunction(() => window.__webSocket?.serverSubscribed);
    await page.evaluate(() => watchFlowRun('run-expire', 10));
    await expect.poll(() => page.evaluate(
      () => _flowRunWatchers.has('run-expire'),
    ), { timeout: 4000 }).toBe(false);
    expect(polls).toBe(0);
  });

  test('auto mode resumes Flow polling when realtime disconnects', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSockets = [];
      window.__allowSockets = true;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSockets.push(this);
          window.__activeWebSocket = this;
          if (window.__allowSockets) setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          if (JSON.parse(data).type === 'subscribe') {
            this.serverSubscribed = true;
            this.receive({ v: 1, type: 'subscribed', payload: {} });
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() {
          this.readyState = 3;
          const handler = this.onclose;
          setTimeout(() => handler?.());
        }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'auto' } }));
    let polls = 0;
    await page.route('**/chat/flow/run-auto/steps**', route => {
      polls++;
      route.fulfill({ json: { messages: [], complete: false } });
    });

    await page.goto('/');
    await page.waitForFunction(() => window.__activeWebSocket?.serverSubscribed);
    expect(await page.evaluate(() => realtimeTransportMode)).toBe('auto');
    expect(await page.evaluate(() => realtimeV1.isActive())).toBe(true);
    await page.evaluate(() => watchFlowRun('run-auto', 10));
    await page.waitForTimeout(1700);
    const activePolls = polls;
    await page.waitForTimeout(1700);
    expect(polls).toBe(activePolls);
    await page.evaluate(() => {
      window.__allowSockets = false;
      window.__activeWebSocket.close();
    });
    await expect.poll(() => polls, { timeout: 4000 }).toBeGreaterThan(activePolls);
  });

  test('Flow snapshot state stays out of transcript and live steps use completion order', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSocket = null;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          if (JSON.parse(data).type === 'subscribe') {
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    let statusRequests = 0;
    const completions = { 400: '00:00:00.500', 401: '00:00:01', 402: '00:00:02', 403: '00:00:03' };
    for (const [id, completed] of Object.entries(completions)) {
      await page.route(`**/chat/${id}/status`, route => {
        statusRequests++;
        route.fulfill({ json: {
          id: Number(id), role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
          prompt: `Flow handoff ${id}`, content: `Flow result ${id}`, source: 'workflow',
          flow_run_id: 'run-401', flow_step_id: `step-${id}`,
          timestamp: '2027-01-01T00:00:00Z', completed_at: `2027-01-01T${completed}Z`,
        }});
      });
    }

    await page.goto('/');
    await page.waitForFunction(() => window.__webSocket?.readyState === 1);
    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'snapshot', event_id: 10, payload: {
        conversations: [{ messages: [{
          id: 400, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
        }] }],
        flow_steps: [401, 403, 402].map(assistant_msg_id => ({ assistant_msg_id })),
      },
    }));
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="400"]'))
      .toContainText('Flow result 400');
    expect(statusRequests).toBe(1);
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="401"]')).not.toBeAttached();
    await page.evaluate(() => {
      for (const [event_id, assistant_msg_id] of [[11, 401], [12, 403], [13, 402]]) {
        window.__webSocket.receive({
          v: 1, type: 'flow.step.created', event_id, msg_id: assistant_msg_id,
          scope: { topic: 'squid', agent: 'claude' },
          payload: { flow_run_id: 'run-401', step_id: `step-${assistant_msg_id}`, assistant_msg_id },
        });
      }
    });

    await expect(page.locator('.msg.assistant.history-item[data-msg-id]')).toHaveCount(4);
    expect(await page.locator('.msg.assistant.history-item[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    )).toEqual([400, 401, 402, 403]);
  });

  test('reconnecting websocket replays without duplicating an already-attached flow step', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSockets = [];
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSockets.push(this);
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: {} });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') {
            this.subscribe = frame;
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() {
          this.readyState = 3;
          const handler = this.onclose;
          setTimeout(() => handler?.());
        }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/chat/601/status', route => route.fulfill({ json: {
      id: 601, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
      prompt: 'Flow handoff 601', content: 'Flow result 601', source: 'workflow',
      flow_run_id: 'run-601', flow_step_id: 'step-601',
      timestamp: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:00:01Z',
    }}));
    await page.route('**/chat/602/status', route => route.fulfill({ json: {
      id: 602, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
      prompt: 'Flow handoff 602', content: 'Flow result 602', source: 'workflow',
      flow_run_id: 'run-601', flow_step_id: 'step-602',
      timestamp: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:00:02Z',
    }}));

    await page.goto('/');
    await page.evaluate(() => initialHistoryReady);
    await page.waitForFunction(() => window.__webSockets.at(-1)?.subscribe);
    await page.evaluate(() => window.__webSockets.at(-1).receive({
      v: 1, type: 'flow.step.created', event_id: 30, msg_id: 601,
      scope: { topic: 'squid', agent: 'claude' },
      payload: { flow_run_id: 'run-601', step_id: 'step-601', assistant_msg_id: 601 },
    }));
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="601"]'))
      .toContainText('Flow result 601');

    // The connection drops and a fresh socket reconnects. The server replays
    // from the last acknowledged cursor, which includes the event already
    // applied plus the next one — the applied cursor must suppress the replay.
    const disconnected = await page.evaluate(() => {
      window.__webSockets.at(-1).close();
      return window.__webSockets.length;
    });
    await page.waitForFunction(count => window.__webSockets.length > count && window.__webSockets.at(-1)?.subscribe, disconnected);
    await page.evaluate(() => {
      const resumed = window.__webSockets.at(-1);
      resumed.receive({
        v: 1, type: 'flow.step.created', event_id: 30, msg_id: 601,
        scope: { topic: 'squid', agent: 'claude' },
        payload: { flow_run_id: 'run-601', step_id: 'step-601', assistant_msg_id: 601 },
      });
      resumed.receive({
        v: 1, type: 'flow.step.created', event_id: 31, msg_id: 602,
        scope: { topic: 'squid', agent: 'claude' },
        payload: { flow_run_id: 'run-601', step_id: 'step-602', assistant_msg_id: 602 },
      });
    });

    await expect(page.locator('.msg.assistant.history-item[data-msg-id="602"]'))
      .toContainText('Flow result 602');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id]')).toHaveCount(2);
    expect(await page.locator('.msg.assistant.history-item[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    )).toEqual([601, 602]);
  });

  test('flow snapshot rollover preserves an already-attached step and resumes live delivery', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSocket = null;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          if (JSON.parse(data).type === 'subscribe') {
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/chat/701/status', route => route.fulfill({ json: {
      id: 701, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
      prompt: 'Flow handoff 701', content: 'Flow result 701', source: 'workflow',
      flow_run_id: 'run-701', flow_step_id: 'step-701',
      timestamp: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:00:01Z',
    }}));
    await page.route('**/chat/702/status', route => route.fulfill({ json: {
      id: 702, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
      prompt: 'Flow handoff 702', content: 'Flow result 702', source: 'workflow',
      flow_run_id: 'run-701', flow_step_id: 'step-702',
      timestamp: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:00:02Z',
    }}));

    await page.goto('/');
    await page.waitForFunction(() => window.__webSocket?.readyState === 1);
    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'flow.step.created', event_id: 40, msg_id: 701,
      scope: { topic: 'squid', agent: 'claude' },
      payload: { flow_run_id: 'run-701', step_id: 'step-701', assistant_msg_id: 701 },
    }));
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="701"]'))
      .toContainText('Flow result 701');

    // The server decides the retained range is unavailable and rolls over to
    // a fresh snapshot instead of replaying. Flow state in a snapshot stays
    // out of the transcript (verified above), so the already-applied step
    // must survive the rollover untouched rather than being duplicated or
    // dropped.
    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'snapshot', event_id: 45, payload: {
        cursor_reset: true,
        conversations: [{ messages: [] }],
        flow_steps: [{ assistant_msg_id: 701 }],
      },
    }));
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="701"]'))
      .toContainText('Flow result 701');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id]')).toHaveCount(1);

    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'flow.step.created', event_id: 46, msg_id: 702,
      scope: { topic: 'squid', agent: 'claude' },
      payload: { flow_run_id: 'run-701', step_id: 'step-702', assistant_msg_id: 702 },
    }));

    await expect(page.locator('.msg.assistant.history-item[data-msg-id="702"]'))
      .toContainText('Flow result 702');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id]')).toHaveCount(2);
    expect(await page.locator('.msg.assistant.history-item[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    )).toEqual([701, 702]);
  });

  test('websocket delivers a completed flow step through the live event path', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSocket = null;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          if (JSON.parse(data).type === 'subscribe') {
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/chat/801/status', route => route.fulfill({ json: {
      id: 801, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
      prompt: 'Flow handoff 801', content: 'Flow result 801', source: 'workflow',
      flow_run_id: 'run-801', flow_step_id: 'step-801',
      timestamp: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:00:01Z',
    }}));

    await page.goto('/');
    await page.waitForFunction(() => window.__webSocket?.readyState === 1);
    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'flow.step.created', event_id: 50, msg_id: 801,
      scope: { topic: 'squid', agent: 'claude' },
      payload: { flow_run_id: 'run-801', step_id: 'step-801', assistant_msg_id: 801 },
    }));

    // Same final assertion as the sse-mode parity test below: both
    // transports must converge on one normalized turn for the same step.
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="801"]'))
      .toContainText('Flow result 801');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id]')).toHaveCount(1);
  });

  test('sse-mode flow polling renders the same completed flow step as websocket delivery', async ({ page }) => {
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'sse' } }));
    await page.route('**/chat/801/status', route => route.fulfill({ json: {
      id: 801, role: 'assistant', topic: 'squid', agent: 'claude', status: 'done',
      prompt: 'Flow handoff 801', content: 'Flow result 801', source: 'workflow',
      flow_run_id: 'run-801', flow_step_id: 'step-801',
      timestamp: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:00:01Z',
    }}));
    await page.route('**/chat/flow/run-801/steps**', route => route.fulfill({ json: {
      messages: [{ id: 801, role: 'assistant' }], complete: true,
    }}));

    await page.goto('/');
    await page.evaluate(() => watchFlowRun('run-801', 800));

    // Same final assertion as the websocket-mode parity test above: both
    // transports must converge on one normalized turn for the same step.
    await expect(page.locator('.msg.assistant.history-item[data-msg-id="801"]'))
      .toContainText('Flow result 801');
    await expect(page.locator('.msg.assistant.history-item[data-msg-id]')).toHaveCount(1);
  });

  test('initial history installs before global snapshot discovery', async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 500 });
    await page.addInitScript(() => {
      window.__webSocket = null;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') {
            this.subscribe = frame;
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    let releaseHistory;
    let historyRequestedResolve;
    const historyRequested = new Promise(resolve => { historyRequestedResolve = resolve; });
    await page.route('**/history**', route => {
      releaseHistory = () => route.fulfill({ json: { items: [
        { id: 202, role: 'assistant', topic: 'squid', agent: 'codex', status: 'done',
          prompt: 'newest', content: 'response 202\n'.repeat(80), timestamp: '2027-01-01T00:00:00Z',
          completed_at: '2027-01-01T00:00:03Z' },
        { id: 200, role: 'assistant', topic: 'squid', agent: 'codex', status: 'done',
          prompt: 'oldest', content: 'response 200', timestamp: '2027-01-01T00:00:00Z',
          completed_at: '2027-01-01T00:00:01Z' },
      ], has_more: false } });
      historyRequestedResolve();
    });
    await page.route('**/chat/198/status', route => route.fulfill({ json: {
      id: 198, role: 'assistant', topic: 'squid', agent: 'codex', status: 'done',
      prompt: 'middle', content: 'response 198', timestamp: '2027-01-01T00:00:00Z',
      completed_at: '2027-01-01T00:00:02Z',
    }}));

    await page.goto('/');
    await historyRequested;
    expect(await page.evaluate(() => !!resolveInitialHistoryReady)).toBe(true);
    await releaseHistory();
    await page.evaluate(() => initialHistoryReady);
    await page.waitForFunction(() => window.__webSocket?.subscribe);
    await page.locator('#messages').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'snapshot', event_id: 10, payload: { conversations: [{ messages: [
        { id: 198, role: 'assistant', topic: 'squid', agent: 'codex', status: 'done' },
      ] }] },
    }));

    await expect(page.locator('.msg.assistant.history-item[data-msg-id]')).toHaveCount(3);
    expect(await page.locator('.msg.assistant.history-item[data-msg-id]').evaluateAll(
      nodes => nodes.map(node => Number(node.dataset.msgId)),
    )).toEqual([200, 198, 202]);
    await expect.poll(() => page.locator('#messages').evaluate(
      el => el.scrollHeight - el.scrollTop - el.clientHeight,
    )).toBeLessThan(2);
  });

  test('empty reconnect snapshot shows a waiting state until activity resumes', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSocket = null;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: {} });
          });
        }
        send() {}
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [{ id: 85, topic: 'squid', agent: 'claude', backend: 'claude', status: 'pending',
        prompt: 'idle mobile', content: '', adhoc: false }],
      has_more: false,
    }}));

    await page.goto('/');
    await page.waitForFunction(() => window.__webSocket?.readyState === 1);
    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'snapshot', event_id: 10, payload: { conversations: [{
        messages: [{ id: 85, status: 'pending', content: '' }],
      }] },
    }));
    const live = page.locator(`${THINKING}[data-msg-id="85"] .thinking-live`);
    await expect(live.locator('.loader')).toBeVisible();
    await expect(live).toContainText('Waiting for new updates…');

    await page.evaluate(() => window.__webSocket.receive({
      v: 1, type: 'chat.status', event_id: 11, msg_id: 85, payload: { text: 'Working again' },
    }));
    await expect(live).toHaveText('Working again');
    await expect(live.locator('.thinking-waiting')).not.toBeAttached();
  });

  test('global lifecycle discovers a desktop turn and reconnect completion stays deduplicated', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSockets = [];
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSockets.push(this);
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: {} });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') {
            this.subscribe = frame;
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() {
          this.readyState = 3;
          const handler = this.onclose;
          setTimeout(() => handler?.());
        }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    let completed = false;
    let routeTurnCount = 0;
    await page.route('**/topics/desktop/session?agent=codex', route => route.fulfill({ json: {
      session_id: 'desktop-session', session_turn_count: routeTurnCount, cwd: null,
    }}));
    await page.route('**/chat/91/status', route => route.fulfill({ json: {
      id: 91, role: 'assistant', reply_to: 90, topic: 'desktop', agent: 'codex', adhoc: false,
      prompt: 'started elsewhere', status: completed ? 'done' : 'pending',
      content: completed ? 'Finished while asleep' : 'Started on desktop',
      completed_at: completed ? new Date().toISOString() : null,
    }}));
    const discoveredCompletions = {
      100: { delay: 80, completed_at: '2027-01-01T00:00:01Z' },
      102: { delay: 5, completed_at: '2027-01-01T00:00:02Z' },
      104: { delay: 30, completed_at: '2027-01-01T00:00:03Z' },
    };
    for (const [id, completion] of Object.entries(discoveredCompletions)) {
      await page.route(`**/chat/${id}/status`, async route => {
        await new Promise(resolve => setTimeout(resolve, completion.delay));
        await route.fulfill({ json: {
          id: Number(id), role: 'assistant', topic: 'desktop', agent: 'codex', adhoc: false,
          prompt: `turn ${id}`, status: 'done', content: `response ${id}`,
          timestamp: '2027-01-01T00:00:00Z', completed_at: completion.completed_at,
        }});
      });
    }
    const discoveredPending = {
      106: { delay: 60, timestamp: '2027-01-02T00:00:01Z' },
      108: { delay: 5, timestamp: '2027-01-02T00:00:02Z' },
    };
    for (const [id, pending] of Object.entries(discoveredPending)) {
      await page.route(`**/chat/${id}/status`, async route => {
        await new Promise(resolve => setTimeout(resolve, pending.delay));
        await route.fulfill({ json: {
          id: Number(id), role: 'assistant', topic: 'desktop', agent: 'codex', adhoc: false,
          prompt: `turn ${id}`, status: 'pending', content: `working ${id}`, timestamp: pending.timestamp,
        }});
      });
    }

    await page.goto('/');
    await page.evaluate(() => initialHistoryReady);
    await page.waitForFunction(() => window.__webSockets.at(-1)?.subscribe);
    await page.evaluate(() => setTopicChip('desktop', 'codex', false));
    await expect(page.locator('#topic-chip .chip-turn-count')).toHaveText('·0t');
    expect(await page.evaluate(() => window.__webSockets.at(-1).subscribe.payload.scopes))
      .toContainEqual({ lifecycle: 'global' });
    await page.evaluate(() => window.__webSockets.at(-1).receive({
      v: 1, type: 'chat.tool', event_id: 1, msg_id: 91, run_seq: 0,
      scope: { topic: 'desktop', agent: 'codex' },
      payload: { name: 'Bash', command: 'echo discovered without message.changed' },
    }));
    await expect(page.locator(`${THINKING}[data-msg-id="91"]`)).toContainText('Started on desktop');

    await setPageHidden(page, true);
    await setPageHidden(page, false);
    await page.waitForFunction(() => window.__webSockets.length >= 2 && window.__webSockets.at(-1)?.subscribe);
    completed = true;
    routeTurnCount = 1;
    await page.evaluate(() => {
      const resumed = window.__webSockets.at(-1);
      resumed.receive({ v: 1, type: 'snapshot', event_id: 4, payload: { conversations: [{
        messages: [{ id: 91, role: 'assistant', topic: 'desktop', agent: 'codex',
          status: 'pending', content: 'Finished while asleep', run_seq: 3 }],
      }] } });
      const done = { v: 1, type: 'message.changed', event_id: 5, msg_id: 91,
        scope: { topic: 'desktop', agent: 'codex' },
        payload: { id: 91, role: 'assistant', status: 'done', content: 'Finished while asleep' } };
      resumed.receive(done);
      resumed.receive(done);
    });

    await expect(page.locator(`${RESPONSE}[data-msg-id="91"]`)).toHaveCount(1);
    await expect(page.locator(`${RESPONSE}[data-msg-id="91"]`)).toContainText('Finished while asleep');
    await expect(page.locator(`${THINKING}[data-msg-id="91"]`)).not.toBeAttached();
    await expect(page.locator('#topic-chip .chip-turn-count')).toHaveText('·1t');

    await page.evaluate(() => window.__webSockets.at(-1).receive({
      v: 1, type: 'snapshot', event_id: 6, payload: { conversations: [{ messages: [
        { id: 100, role: 'assistant', status: 'done' },
        { id: 102, role: 'assistant', status: 'done' },
        { id: 104, role: 'assistant', status: 'done' },
      ] }] },
    }));
    await expect(page.locator(`${RESPONSE}[data-msg-id="100"], ${RESPONSE}[data-msg-id="102"], ${RESPONSE}[data-msg-id="104"]`))
      .toHaveCount(3);
    expect(await page.locator(`${RESPONSE}[data-msg-id]`).evaluateAll(nodes =>
      nodes.map(node => Number(node.dataset.msgId)).filter(id => [100, 102, 104].includes(id))))
      .toEqual([100, 102, 104]);

    await page.evaluate(() => window.__webSockets.at(-1).receive({
      v: 1, type: 'snapshot', event_id: 7, payload: { conversations: [{ messages: [
        { id: 106, role: 'assistant', status: 'pending' },
        { id: 108, role: 'assistant', status: 'pending' },
      ] }] },
    }));
    await expect(page.locator(`${THINKING}[data-msg-id="106"], ${THINKING}[data-msg-id="108"]`)).toHaveCount(2);
    expect(await page.locator(`${THINKING}[data-msg-id]`).evaluateAll(nodes =>
      nodes.map(node => Number(node.dataset.msgId)).filter(id => [106, 108].includes(id))))
      .toEqual([106, 108]);

    expect(await page.evaluate(() => {
      _sessionIds['desktop@codex'] = 'current-session';
      _setKnownSessionTurnCount('desktop', 'codex', 3, 'current-session');
      _setKnownSessionTurnCount('desktop', 'codex', 12, 'historical-session');
      return {
        route: _knownSessionTurnCount('desktop', 'codex'),
        historical: _sessionTurnCounts['historical-session'],
      };
    })).toEqual({ route: 3, historical: 12 });
  });

  test('foreground resume replaces a stale websocket and restores missed content from snapshot', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSockets = [];
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSockets.push(this);
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: {} });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') {
            this.subscribe = frame;
            setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          }
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() {
          this.readyState = 3;
          const closeHandler = this.onclose;
          setTimeout(() => closeHandler?.());
        }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [{ id: 84, topic: 'squid', agent: 'claude', backend: 'claude', status: 'pending',
        prompt: 'mobile suspension', content: 'Before lock', adhoc: false }],
      has_more: false,
    }}));

    await page.goto('/');
    await page.waitForFunction(() => window.__webSockets[0]?.subscribe);
    await page.evaluate(() => {
      const first = window.__webSockets[0];
      first.receive({ v: 1, type: 'snapshot', event_id: 20, payload: { conversations: [{
        messages: [{ id: 84, status: 'pending', content: 'Before lock', run_seq: 2 }],
      }] } });
    });
    await setPageHidden(page, true);
    await setPageHidden(page, false);
    await page.waitForFunction(() => window.__webSockets.length >= 2 && window.__webSockets.at(-1)?.subscribe);
    await page.evaluate(() => {
      const resumed = window.__webSockets.at(-1);
      resumed.receive({ v: 1, type: 'snapshot', event_id: 24, payload: { conversations: [{
        messages: [{ id: 84, status: 'pending', content: 'Before lock and while asleep', run_seq: 6 }],
      }] } });
      resumed.receive({ v: 1, type: 'chat.text', event_id: 25, msg_id: 84, run_seq: 7,
        payload: { text: ' plus live' } });
    });

    await expect(page.locator(`${THINKING}[data-msg-id="84"] .thinking-live`))
      .toHaveText('Before lock and while asleep plus live');
    expect(await page.evaluate(() => localStorage.getItem('squid-realtime-v1-cursor'))).toBe('25');
  });

  test('websocket snapshots advance the applied cursor and text replay deduplicates by run sequence', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSocketSent = [];
      window.__webSocket = null;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          this.readyState = MockWebSocket.CONNECTING;
          window.__webSocket = this;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: {} });
          });
        }
        send(data) { window.__webSocketSent.push(JSON.parse(data)); }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [{
        id: 82,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'deduplicate replay',
        content: '',
        adhoc: false,
      }],
      has_more: false,
    }}));

    await page.goto('/');
    await page.waitForFunction(() => window.__webSocketSent.some(frame => frame.type === 'subscribe'));
    await page.evaluate(() => {
      window.__webSocket.receive({
        v: 1,
        type: 'snapshot',
        event_id: 10,
        payload: { conversations: [{ messages: [{ id: 82, status: 'pending', content: 'Base', run_seq: 4 }] }] },
      });
      window.__webSocket.receive({
        v: 1, type: 'chat.text', event_id: 11, msg_id: 82, run_seq: 4, payload: { text: ' BAD_REPLAY' },
      });
      window.__webSocket.receive({
        v: 1, type: 'chat.text', event_id: 12, msg_id: 82, run_seq: 5, payload: { text: ' plus' },
      });
    });

    await expect(page.locator(THINKING)).toContainText('Base plus');
    await expect(page.locator(THINKING)).not.toContainText('BAD_REPLAY');
    expect(await page.evaluate(() => ({
      cursor: localStorage.getItem('squid-realtime-v1-cursor'),
      ackIds: window.__webSocketSent.filter(frame => frame.type === 'ack').map(frame => frame.payload.event_id),
    }))).toEqual({ cursor: '12', ackIds: [10, 11, 12] });
  });

  test('sse transport streams pending output over SSE while enabling lifecycle WebSocket discovery', async ({ page }) => {
    await page.addInitScript(() => {
      window.__webSocketCount = 0;
      window.__eventSources = [];
      window.WebSocket = class {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() { this.readyState = 0; window.__webSocketCount++; }
        close() { if (this.readyState !== 3) window.__webSocketCount--; this.readyState = 3; }
      };
      window.EventSource = class {
        constructor(url) {
          this.url = url;
          this.listeners = {};
          window.__eventSources.push(this);
        }
        addEventListener(type, callback) { this.listeners[type] = callback; }
        close() { this.closed = true; }
      };
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'sse' } }));
    await page.route('**/history**', route => route.fulfill({ json: {
      items: [{
        id: 81,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'transport toggle',
        content: 'History partial',
        adhoc: false,
      }],
      has_more: false,
    }}));

    await page.goto('/');
    await expect.poll(() => page.evaluate(() => ({
      sources: window.__eventSources.filter(source => !source.closed).length, sockets: window.__webSocketCount,
    }))).toEqual({ sources: 1, sockets: 1 });
    expect(await page.evaluate(() => ({
      webSockets: window.__webSocketCount,
      eventSourceUrl: window.__eventSources[0].url,
    }))).toEqual({ webSockets: 1, eventSourceUrl: '/chat/81/events' });
  });

  test('poll fallback keeps retrying after transient status failure', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'EventSource', { configurable: true, value: undefined });
      const realSetInterval = window.setInterval.bind(window);
      window.setInterval = (callback, delay, ...args) => realSetInterval(callback, delay === 2000 ? 20 : delay, ...args);
    });
    await mockBackend(page);

    await page.route('**/history**', r => r.fulfill({ json: {
      items: [{
        id: 79,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'long-running task',
        content: 'History partial',
        adhoc: false,
      }],
      has_more: false,
    }}));
    let statusCalls = 0;
    await page.route('**/chat/79/status', r => {
      statusCalls++;
      if (statusCalls === 1) return r.fulfill({ status: 500, body: '' });
      if (statusCalls === 2) return r.fulfill({ json: { id: 79, status: 'pending', content: 'Still working' } });
      return r.fulfill({ json: {
        id: 79,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'done',
        prompt: 'long-running task',
        content: 'Recovered after transient failure',
        adhoc: false,
        timestamp: new Date().toISOString(),
      }});
    });

    await page.goto('/');

    await expect(page.locator(RESPONSE).filter({ hasText: 'Recovered after transient failure' })).toBeVisible({ timeout: 5_000 });
    expect(statusCalls).toBeGreaterThanOrEqual(3);
    await expect(page.locator(THINKING)).not.toBeAttached();
  });

  test('pageshow reconnects stale pending event watcher', async ({ page }) => {
    await page.addInitScript(() => {
      window.__eventSources = [];
      window.EventSource = class {
        constructor(url) {
          this.url = url;
          this.closed = false;
          this.listeners = {};
          window.__eventSources.push(this);
        }
        addEventListener(type, callback) {
          this.listeners[type] = callback;
        }
        close() {
          this.closed = true;
        }
      };
    });
    await mockBackend(page);

    await page.route('**/history**', r => r.fulfill({ json: {
      items: [{
        id: 80,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'long-running task',
        content: 'History partial',
        adhoc: false,
      }],
      has_more: false,
    }}));

    await page.goto('/');
    await expect(page.locator(`${THINKING}[data-msg-id="80"]`)).toBeVisible();
    await page.waitForFunction(() => window.__eventSources.at(-1)?.closed === false);

    await page.evaluate(() => {
      window.__previousEventSource = window.__eventSources.at(-1);
      window.dispatchEvent(new Event('pageshow'));
    });

    await expect.poll(() => page.evaluate(() => {
      const current = window.__eventSources.at(-1);
      return window.__previousEventSource.closed && current !== window.__previousEventSource && current.url;
    })).toBe('/chat/80/events');
  });

  test('refresh recovery streams pending status from event replay', async ({ page }) => {
    await mockBackend(page);

    await page.route('**/history**', r => r.fulfill({ json: {
      items: [{
        id: 77,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'long-running task',
        content: 'History partial',
        adhoc: false,
      }],
      has_more: false,
    }}));
    let eventsRequested = false;
    await page.route('**/chat/77/events', r => {
      eventsRequested = true;
      return r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(
        { event: 'status', data: 'Still connected after refresh' },
        { data: 'Recovered stream text' },
        DONE,
      ),
    });
    });
    await page.route('**/chat/77/status', r => r.fulfill({ json: {
      id: 77,
      topic: 'squid',
      agent: 'claude',
      backend: 'claude',
      status: 'done',
      prompt: 'long-running task',
      content: 'Recovered final response',
      adhoc: false,
      timestamp: new Date().toISOString(),
    }}));

    await page.goto('/');

    await expect(page.locator(RESPONSE).filter({ hasText: 'Recovered final response' })).toBeVisible();
    expect(eventsRequested).toBe(true);
    await expect(page.locator(THINKING)).not.toBeAttached();
  });

  test('refresh polling does not finalize an empty interrupted error', async ({ page }) => {
    await mockBackend(page);

    await page.route('**/history**', r => r.fulfill({ json: {
      items: [{
        id: 78,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'long-running task',
        content: 'History partial',
        adhoc: false,
      }],
      has_more: false,
    }}));
    await page.route('**/chat/78/events', r => r.fulfill({ status: 500, body: '' }));
    let statusCalls = 0;
    await page.route('**/chat/78/status', r => {
      statusCalls++;
      if (statusCalls === 1) {
        return r.fulfill({ json: { id: 78, status: 'pending', content: 'History partial' } });
      }
      if (statusCalls === 2) {
        return r.fulfill({ json: { id: 78, status: 'error', content: '' } });
      }
      return r.fulfill({ json: {
        id: 78,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'done',
        prompt: 'long-running task',
        content: 'Recovered final response',
        adhoc: false,
        timestamp: new Date().toISOString(),
      }});
    });

    await page.goto('/');

    await expect(page.locator(RESPONSE).filter({ hasText: 'Recovered final response' })).toBeVisible({ timeout: 8_000 });
    await expect(page.locator(MSG_ERROR).filter({ hasText: 'Response interrupted.' })).not.toBeAttached();
    await expect(page.locator(THINKING)).not.toBeAttached();
  });

  test('search back keeps one status bubble when live meta arrives after history', async ({ page }) => {
    await mockBackend(page);

    let exposePending = false;
    await page.route('**/history**', r => r.fulfill({ json: {
      items: exposePending ? [{
        id: 1,
        topic: 'default',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'long-running task',
        content: 'Working from history...',
        adhoc: false,
      }] : [],
      has_more: false,
    }}));
    await page.route('**/search**', r => r.fulfill({ json: { items: [] } }));

    const { intercepted, fulfill } = holdChat(page);
    await page.goto('/');
    await sendMsg(page, 'long-running task');
    await intercepted;

    // The pending row becomes visible to history before the held SSE sends meta.
    exposePending = true;
    await page.evaluate(() => startSearch('needle'));
    await page.evaluate(() => clearSearch());
    await expect(page.locator(`${THINKING}[data-msg-id="1"]`)).toHaveCount(1);
    await expect(page.locator(THINKING)).toHaveCount(2); // live (unidentified) + recovered WIP
    const recovered = page.locator(`${THINKING}[data-msg-id="1"]`);
    await expect(recovered.locator('.response-header')).toBeVisible();
    await expect(recovered.locator('.response-header-text')).toContainText('long-running task');
    await expect(recovered.locator('.history-prompt')).toBeVisible();
    expect(await recovered.evaluate(el => getComputedStyle(el).color)).toBe('rgb(136, 136, 136)');
    expect(await recovered.locator('.history-prompt').evaluate(el => getComputedStyle(el).color)).toBe('rgb(102, 102, 102)');
    await recovered.locator('.history-prompt').click();
    await expect(recovered.locator('.history-prompt-full.visible')).toHaveText('long-running task');
    expect(await recovered.locator('.history-prompt.expanded').evaluate(el => getComputedStyle(el).color)).toBe('rgb(136, 136, 136)');
    expect(await recovered.locator('.history-prompt-full.visible').evaluate(el => getComputedStyle(el).color)).toBe('rgb(136, 136, 136)');

    await fulfill(sse(META, { event: 'status', data: 'Still working...' }));

    // meta.msg_id reconciles the recovered WIP into the live SSE bubble.
    await expect(page.locator(THINKING)).toHaveCount(1);
    await expect(page.locator(`${THINKING}[data-msg-id="1"]`)).toHaveCount(1);
    await expect(page.locator(THINKING)).toContainText('Still working...');
  });

  test('completed response moves to bottom instead of replacing its status bubble', async ({ page }) => {
    await mockBackend(page);

    let recovered = false;
    await page.route('**/history**', r => r.fulfill({ json: {
      items: [{
        id: 41,
        topic: 'squid',
        agent: 'claude',
        backend: 'claude',
        status: 'pending',
        prompt: 'long-running task',
        content: 'Working...',
        adhoc: false,
      }],
      has_more: false,
    }}));
    await page.route('**/chat/41/status', r => r.fulfill({ json: recovered ? {
      id: 41,
      topic: 'squid',
      agent: 'claude',
      backend: 'claude',
      status: 'done',
      prompt: 'long-running task',
      content: 'Recovered final response',
      adhoc: false,
      timestamp: new Date().toISOString(),
    } : {
      id: 41,
      status: 'pending',
      content: 'Working...',
    }}));
    await page.route('**/chat', r => r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: sse(META, { data: 'Newer response' }, DONE),
    }));

    await page.goto('/');
    await expect(page.locator(THINKING)).toContainText('Working...');

    await sendMsg(page, 'new request');
    await expect(page.locator(RESPONSE).filter({ hasText: 'Newer response' })).toBeVisible();

    recovered = true;
    const recoveredBubble = page.locator(`${RESPONSE}[data-msg-id="41"]`);
    await expect(recoveredBubble).toContainText('Recovered final response', { timeout: 5_000 });
    await expect(page.locator(THINKING)).not.toBeAttached();
    await expect(page.locator('#messages > .msg.assistant').last()).toContainText('Recovered final response');
  });
});

// ── CLI auth panel transport (ADR-0040 step 1) ───────────────────────────────

test.describe('Claude web login', () => {
  test.use({ serviceWorkers: 'block' });
test('websocket transport drives the auth panel over WS without POST /auth/session', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    window.__authFrames = [];
    window.__ws = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__ws = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'auth.start') {
          window.__authFrames.push(frame);
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, session_id: 'sess-1', harness: 'claudecode', command: 'claude auth login --claudeai' } }));
        } else if (frame.type === 'auth.input' || frame.type === 'auth.resize' || frame.type === 'auth.cancel') {
          window.__authFrames.push(frame);
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  await page.route('**/auth/session/sess-1', route => route.fulfill({ json: { state: 'running', returncode: null } }));
  let submittedCode;
  await page.route('**/auth/session/sess-1/input', route => {
    submittedCode = route.request().postDataJSON().data;
    return route.fulfill({ json: { ok: true } });
  });
  let httpAuthRequests = 0;
  await page.route('**/auth/session', route => {
    httpAuthRequests++;
    return route.abort();
  });

  await page.goto('/');
  await page.evaluate(() => openAuthPanel('claudecode', null));

  await page.waitForFunction(() => window.__authFrames.some(f => f.type === 'auth.start'));
  expect(httpAuthRequests).toBe(0);
  const start = await page.evaluate(() => window.__authFrames.find(f => f.type === 'auth.start'));
  expect(start.payload).toMatchObject({ harness: 'claudecode', mode: 'login' });
  expect(typeof start.request_id).toBe('string');
  expect(start.request_id.length).toBeGreaterThan(0);

  await page.evaluate(() => window.__ws.receive({ v: 1, type: 'auth.output', payload: {
    session_id: 'sess-1', data: btoa('Visit: https://claude.com/cai/oauth/authorize?client_id=test\r\n  &code_challenge=test'),
  } }));
  const loginLink = page.locator('#codex-device-link');
  await expect(loginLink).toBeHidden();
  await page.evaluate(() => window.__ws.receive({ v: 1, type: 'auth.output', payload: {
    session_id: 'sess-1', data: btoa('&sta\r\n  te=test\r\nPaste code here if prompted > '),
  } }));
  await expect(loginLink).toBeVisible();
  await expect(loginLink).toHaveAttribute('target', '_blank');
  await expect(loginLink).toHaveAttribute('href', 'https://claude.com/cai/oauth/authorize?client_id=test&code_challenge=test&state=test');
  // The CLI may print a short label and put the full URL only in OSC 8.
  const target = 'https://claude.com/cai/oauth/authorize?client_id=test&code_challenge=other&state=new%2Bstate';
  await page.evaluate(url => {
    for (const chunk of ['\x1b]8;;' + url.slice(0, 50), url.slice(50) + '\x07Sign in\x1b]8;;\x07']) {
      window.__ws.receive({ v: 1, type: 'auth.output', payload: { session_id: 'sess-1', data: btoa(chunk) } });
    }
  }, target);
  await expect(loginLink).toHaveAttribute('href', target);
  const renewed = target.replace('new%2Bstate', 'renewed');
  await page.evaluate(url => window.__ws.receive({ v: 1, type: 'auth.output', payload: {
    session_id: 'sess-1', data: btoa('\r\nVisit: ' + url + '\r\nPaste code here > '),
  } }), renewed);
  await expect(loginLink).toHaveAttribute('href', renewed);
  await page.locator('#claude-login-code').fill('code#state');
  await page.locator('#claude-login-submit').click();
  await expect.poll(() => submittedCode).toBe('code#state\r');
  await expect(page.locator('#claude-login-code')).toHaveValue('');
  await expect(page.locator('#auth-panel-keypad')).not.toBeVisible();
  await page.locator('#codex-device-details').click();

  const keypad = page.locator('#auth-panel-keypad');
  await expect(keypad).toBeVisible();
  await keypad.getByRole('button', { name: 'Escape' }).click();
  await keypad.getByRole('button', { name: 'Up arrow' }).click();
  await keypad.getByRole('button', { name: 'Down arrow' }).click();
  await keypad.getByRole('button', { name: 'Enter' }).click();
  await expect.poll(() => page.evaluate(() => window.__authFrames
    .filter(f => f.type === 'auth.input').map(f => f.payload.data)))
    .toEqual(['\x1b', '\x1b[A', '\x1b[B', '\r']);

  // Streamed output + done arrive over the socket; a clean exit (0) on the
  // login flow shows confirmation and closes without cancelling the CLI.
  await page.evaluate(() => {
    window.__ws.receive({ v: 1, type: 'auth.output', payload: { session_id: 'sess-1', data: btoa('login output') } });
    window.__ws.receive({ v: 1, type: 'auth.done', payload: { session_id: 'sess-1', returncode: 0 } });
  });
  await expect(page.locator('#auth-panel')).not.toHaveClass(/open/);
  await expect(page.locator('.cmd-feedback').filter({ hasText: 'Claude login successful.' })).toHaveCount(1);
  expect(await page.evaluate(() => window.__authFrames.some(f => f.type === 'auth.cancel'))).toBe(false);
});

});

test('foreground resume() resends the live auth.start so the server can re-attach', async ({ page }) => {
  await page.addInitScript(() => {
    window.__authFrames = [];
    window.__ws = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__ws = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'auth.start') {
          window.__authFrames.push(frame);
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, session_id: 'sess-1', harness: 'claudecode', command: 'claude auth login --claudeai' } }));
        } else if (frame.type === 'auth.input' || frame.type === 'auth.resize' || frame.type === 'auth.cancel') {
          window.__authFrames.push(frame);
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.goto('/');
  await page.evaluate(() => openAuthPanel('claudecode', null));
  await page.waitForFunction(() => window.__authFrames.some(f => f.type === 'auth.start'));
  const firstStart = await page.evaluate(() => window.__authFrames.find(f => f.type === 'auth.start'));
  const socketBeforeResume = await page.evaluateHandle(() => window.__ws);

  // Simulate the visibilitychange handler backgrounding then foregrounding
  // the tab (e.g. to complete an OAuth redirect) — resume() force-closes the
  // socket and opens a new one, per ui/app.js's visibilitychange listener.
  // (The page's own pageshow/visibilitychange listeners may also fire their
  // own resume() calls independently in this headless environment — that's
  // fine, every resend still carries the same idempotent request_id.)
  await page.evaluate(() => realtimeV1.resume());

  // Wait for a *new* socket (identity, not count, since background
  // recovery listeners may cycle through more than one) to come up and
  // carry a resent auth.start with the original request_id.
  await page.waitForFunction(
    ([staleSocket, requestId]) => window.__ws && window.__ws !== staleSocket
      && window.__ws.readyState === 1
      && window.__authFrames.filter(f => f.type === 'auth.start' && f.request_id === requestId).length >= 2,
    [socketBeforeResume, firstStart.request_id],
  );

  const frames = await page.evaluate(() => window.__authFrames.filter(f => f.type === 'auth.start'));
  expect(frames.length).toBeGreaterThanOrEqual(2);
  // Every resend must be the *same* idempotent request, not a new spawn.
  for (const frame of frames) expect(frame.request_id).toBe(firstStart.request_id);

  // The panel is still usable on the new socket after the reattach.
  await page.evaluate(() => {
    window.__ws.receive({ v: 1, type: 'auth.output', payload: { session_id: 'sess-1', data: btoa('still here') } });
  });
  await expect(page.locator('#auth-panel')).toHaveClass(/open/);
});

test('websocket auth.done with null returncode reports failure, not success', async ({ page }) => {
  await page.addInitScript(() => {
    window.__ws = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__ws = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'auth.start') {
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, session_id: 'sess-1', harness: 'claudecode', command: 'claude auth login --claudeai' } }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.goto('/');
  await page.evaluate(() => openAuthPanel('claudecode', null));

  // A reaped session (idle timeout / server-side cancel) arrives with returncode
  // null; Number(null) === 0 would read as success and close the panel + fire the
  // retry. The client must report Exited (-1) and keep the panel open instead.
  await page.evaluate(() => window.__ws.receive({ v: 1, type: 'auth.done', payload: { session_id: 'sess-1', returncode: null } }));
  await expect(page.locator('#auth-panel-title')).toHaveText('Exited (-1)');
  await expect(page.locator('#auth-panel')).toHaveClass(/open/);
  await expect(page.locator('#auth-panel-retry-btn')).toBeVisible();
});

test('sse transport keeps the auth panel on the HTTP path', async ({ page }) => {
  await page.addInitScript(() => {
    // No WebSocket should be created in sse mode; record any auth.start just
    // in case so the assertion below is meaningful rather than vacuously empty.
    window.__authFrames = [];
  });
  await mockBackend(page); // defaults to transport: sse
  let httpAuthRequests = 0;
  await page.route('**/auth/session', route => {
    httpAuthRequests++;
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json' },
      json: { id: 'http-sess-1', harness: 'claudecode', command: 'claude auth login --claudeai' } });
  });

  await page.goto('/');
  await page.evaluate(() => openAuthPanel('claudecode', null));

  await expect.poll(() => httpAuthRequests).toBe(1);
  expect(await page.evaluate(() => window.__authFrames.length)).toBe(0);
  await expect(page.locator('#auth-panel')).toHaveClass(/open/);
});

// ── Keychain-unlock remediation (docs/plans/cursor-keychain-unlock-remediation.md) ──

const KEYCHAIN_LOCKED_OUTPUT =
  'Error: Your macOS login keychain is locked.\nRun security unlock-keychain and try again.';

for (const exitCode of [0, 1]) {
  test(`Cursor web login waits for a complete URL and handles exit ${exitCode}`, async ({ page }) => {
    await page.addInitScript(() => {
      window.__authStarted = false;
      class MockWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor() {
          window.__ws = this;
          this.readyState = MockWebSocket.CONNECTING;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen?.();
            this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
          });
        }
        send(data) {
          const frame = JSON.parse(data);
          if (frame.type === 'subscribe') setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
          if (frame.type === 'auth.start') setTimeout(() => {
            this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, session_id: 'cursor-session', command: 'cursor-agent login' } });
            window.__authStarted = true;
          });
        }
        receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
        close() { this.readyState = 3; this.onclose?.(); }
      }
      window.WebSocket = MockWebSocket;
    });
    await mockBackend(page);
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
    await page.route('**/auth/session/cursor-session', route => route.fulfill({ json: { state: 'running' } }));
    await page.goto('/');
    await page.evaluate(() => openAuthPanel('cursor', null));
    await page.waitForFunction(() => window.__authStarted);
    const output = text => page.evaluate(value => window.__ws.receive({ v: 1, type: 'auth.output',
      payload: { session_id: 'cursor-session', data: btoa(value) } }), text);
    const link = page.locator('#codex-device-link');
    await output('Open https://cursor.com/loginDeepControl');
    await expect.poll(() => page.evaluate(() => authPromptText(_authSession.term.buffer.active))).toContain('loginDeepControl');
    await expect(link).toBeHidden();
    await output('?uuid=abc');
    await expect.poll(() => page.evaluate(() => authPromptText(_authSession.term.buffer.active))).toContain('uuid=abc');
    await expect(link).toBeHidden();
    await output('&cha\r\n  llenge=def\r\n');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', 'https://cursor.com/loginDeepControl?uuid=abc&challenge=def');
    await page.evaluate(code => window.__ws.receive({ v: 1, type: 'auth.done',
      payload: { session_id: 'cursor-session', returncode: code } }), exitCode);
    if (exitCode === 0) {
      await expect(page.locator('.cmd-feedback').filter({ hasText: 'Cursor login successful.' })).toHaveCount(1);
      await expect(page.locator('#auth-panel')).not.toHaveClass(/open/);
    } else {
      await expect(page.locator('#codex-device-status')).toContainText('Login did not complete');
      await expect(page.locator('#auth-panel-retry-btn')).toBeVisible();
    }
  });
}

test('locked-keychain cursor login output shows the unlock affordance', async ({ page }) => {
  await page.addInitScript(() => {
    window.__authFrames = [];
    window.__ws = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__ws = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'auth.start') {
          window.__authFrames.push(frame);
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, session_id: `sess-${window.__authFrames.length}`, harness: frame.payload.harness, command: 'cursor login' } }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.goto('/');
  await page.evaluate(() => openAuthPanel('cursor', null));
  await page.waitForFunction(() => window.__authFrames.some(f => f.type === 'auth.start'));

  await expect(page.locator('#auth-panel-unlock-btn')).toBeHidden();
  await page.evaluate((output) => {
    window.__ws.receive({ v: 1, type: 'auth.output', payload: { session_id: 'sess-1', data: btoa(output) } });
  }, KEYCHAIN_LOCKED_OUTPUT);
  await expect(page.locator('#auth-panel-unlock-btn')).toBeVisible();
});

test('completing the unlock (exit 0) auto-retries the original cursor login', async ({ page }) => {
  await page.addInitScript(() => {
    window.__authFrames = [];
    window.__ws = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__ws = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'auth.start') {
          // Reconnection replays the same request_id. Match the server's
          // idempotency instead of inventing another session for that replay.
          let index = window.__authFrames.findIndex(item => item.request_id === frame.request_id);
          if (index < 0) {
            index = window.__authFrames.length;
            window.__authFrames.push(frame);
          }
          const command = frame.payload.mode === 'unlock' ? 'security unlock-keychain' : 'cursor login';
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
            payload: { ok: true, session_id: `sess-${index + 1}`, harness: frame.payload.harness, command } }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.goto('/');
  await page.evaluate(() => openAuthPanel('cursor', null));
  await page.waitForFunction(() => window.__authFrames.length === 1);

  await page.evaluate((output) => {
    window.__ws.receive({ v: 1, type: 'auth.output', payload: { session_id: 'sess-1', data: btoa(output) } });
  }, KEYCHAIN_LOCKED_OUTPUT);
  await page.click('#auth-panel-unlock-btn');

  await page.waitForFunction(() => window.__authFrames.length === 2);
  const unlockStart = await page.evaluate(() => window.__authFrames[1]);
  expect(unlockStart.payload.mode).toBe('unlock');
  await expect(page.locator('#auth-panel-title')).toHaveText('Unlock macOS keychain');

  // The unlock exits 0 (password accepted) — the original cursor login must
  // be automatically re-issued, not just close the panel.
  await page.evaluate(() => {
    window.__ws.receive({ v: 1, type: 'auth.done', payload: { session_id: 'sess-2', returncode: 0 } });
  });
  await page.waitForFunction(() => window.__authFrames.length === 3);
  const retryStart = await page.evaluate(() => window.__authFrames[2]);
  expect(retryStart.payload).toMatchObject({ harness: 'cursor', mode: 'login' });
  await expect(page.locator('#auth-panel')).toHaveClass(/open/);
});

test('server unlock_requires_local refusal is surfaced without a password prompt', async ({ page }) => {
  await page.addInitScript(() => {
    window.__authFrames = [];
    window.__ws = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__ws = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'auth.start') {
          window.__authFrames.push(frame);
          const payload = frame.payload.mode === 'unlock'
            ? { ok: false, error: 'unlock_requires_local',
                detail: 'Keychain unlock is only available from a loopback client unless auth.allow_remote_keychain_unlock is enabled.' }
            : { ok: true, session_id: `sess-${window.__authFrames.length}`, harness: frame.payload.harness, command: 'cursor login' };
          setTimeout(() => this.receive({ v: 1, type: 'command.result', request_id: frame.request_id, payload }));
        } else if (frame.type === 'auth.input') {
          window.__authFrames.push(frame);
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.goto('/');
  await page.evaluate(() => openAuthPanel('cursor', null));
  await page.waitForFunction(() => window.__authFrames.length === 1);

  await page.evaluate((output) => {
    window.__ws.receive({ v: 1, type: 'auth.output', payload: { session_id: 'sess-1', data: btoa(output) } });
  }, KEYCHAIN_LOCKED_OUTPUT);
  await page.click('#auth-panel-unlock-btn');

  await page.waitForFunction(() => window.__authFrames.length === 2);
  // The refusal detail goes to the terminal body; the panel title stays a
  // short, stable label instead of echoing the full message.
  await expect(page.locator('#auth-panel-title')).toHaveText('Failed to start');
  await expect(page.locator('#auth-panel-retry-btn')).toBeVisible();

  // No onData listener is ever wired for a session that failed to start, so
  // typing at the terminal cannot reach the server as a password.
  await page.locator('#auth-panel-term').click();
  await page.keyboard.type('hunter2');
  expect(await page.evaluate(() => window.__authFrames.some(f => f.type === 'auth.input'))).toBe(false);
});

test('cancelling during the auth.start round-trip cancels the spawned session, not resurrects the panel', async ({ page }) => {
  await page.addInitScript(() => {
    window.__authFrames = [];
    window.__ws = null;
    window.__pendingAuthStart = null;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__ws = this;
        this.readyState = MockWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'auth.start') {
          window.__authFrames.push(frame);
          // Hold the command.result open so the test can cancel while the
          // auth.start round-trip is still in flight.
          window.__pendingAuthStart = frame;
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));

  await page.route('**/auth/session/sess-1/cancel', route => route.fulfill({ json: { ok: true } }));
  await page.goto('/');
  await page.evaluate(async () => {
    const opening = openAuthPanel('claudecode', null);
    await closeAuthPanel();
    await opening;
  });
  expect(await page.evaluate(() => window.__authFrames)).toEqual([]);

  // Don't await the panel open — it blocks on the held command.result.
  await page.evaluate(() => { window.__openAuthPanel = openAuthPanel('claudecode', null); });
  await page.waitForFunction(() => window.__pendingAuthStart);

  // Cancel while auth.start is in flight; the server has already spawned the
  // PTY, but the client doesn't have its session_id yet.
  await page.evaluate(() => closeAuthPanel());

  const cancellation = page.waitForRequest('**/auth/session/sess-1/cancel');

  // The command.result finally lands for the session that was just spawned.
  await page.evaluate(() => {
    const frame = window.__pendingAuthStart;
    window.__ws.receive({ v: 1, type: 'command.result', request_id: frame.request_id,
      payload: { ok: true, session_id: 'sess-1', harness: 'claudecode', command: 'claude auth login' } });
  });

  // The orphaned session must be cancelled, and the panel must stay closed
  // (no resurrection onto the disposed terminal).
  expect((await cancellation).method()).toBe('POST');
  await expect(page.locator('#auth-panel')).not.toHaveClass(/open/);
});

test('first prompt waits for code roots to be saved, then later prompts send directly', async ({ page }) => {
  await mockBackend(page);
  let roots = [];
  await page.route('**/topics/project/memory', route => route.fulfill({ json: {
    topic: 'project',
    exists: roots.length > 0,
    squid: { code_roots: roots, code_roots_missing: roots.length === 0 },
  } }));
  let finishSave;
  let saveReceived;
  const saving = new Promise(resolve => { saveReceived = resolve; });
  await page.route('**/topics/project/memory/squid/code-roots', route => {
    roots = route.request().postDataJSON().code_roots;
    return new Promise(resolve => {
      finishSave = () => resolve(route.fulfill({ json: {
        topic: 'project', exists: true, squid: { code_roots: roots, code_roots_missing: false },
      } }));
      saveReceived();
    });
  });
  await page.route('**/topics/other/memory', route => route.fulfill({ json: {
    topic: 'other', exists: true, squid: { code_roots_skipped: true },
  } }));
  const submitted = [];
  await page.route('**/chat', route => {
    const { topic, message } = route.request().postDataJSON();
    submitted.push([topic, message]);
    return route.fulfill({ headers: SSE_HEADERS, body: sse(META, DONE) });
  });
  await page.goto('/');
  await page.evaluate(() => reloadHistory({ topic: 'unrelated' }));
  await sendMsg(page, '#project Edit the README');
  const setup = page.getByRole('form', { name: 'Code roots for #project' });
  await expect(page.locator('#messages').getByRole('form', { name: 'Code roots for #project' })).toBeVisible();
  await expect(setup).toContainText('Edit the README');
  await expect(page.locator('#input')).toHaveValue('Edit the README');
  expect(submitted).toEqual([]);

  await page.evaluate(() => reloadHistory({ topic: 'elsewhere' }));
  await expect(setup).toBeHidden();
  await page.evaluate(() => reloadHistory({ topic: 'unrelated' }));
  await expect(setup).toBeVisible();

  await setup.getByRole('button', { name: 'Cancel' }).click();
  await expect(setup).toBeHidden();
  await expect(page.locator('#topic-chip')).toContainText('#project');
  await expect(page.locator('#input')).toHaveValue('Edit the README');
  expect(submitted).toEqual([]);

  await page.locator('#input').press('Enter');
  await setup.getByLabel('Local folder paths, separated by commas').fill('~/Work/project');
  await setup.getByRole('button', { name: 'Save and send' }).click();
  await saving;
  await page.locator('#topic-chip').click();
  await sendMsg(page, '#other Reply meanwhile');
  await expect.poll(() => submitted).toEqual([['other', 'Reply meanwhile']]);
  await expect(setup).toBeVisible();
  await page.fill('#input', 'Other draft');
  expect(roots).toEqual(['~/Work/project']);
  finishSave();

  await expect.poll(() => submitted).toEqual([['other', 'Reply meanwhile'], ['project', 'Edit the README']]);
  await expect(page.locator('#topic-chip')).toContainText('#other');
  await expect(page.locator('#input')).toHaveValue('Other draft');
  await page.locator('#topic-chip').click();
  await sendMsg(page, '#project Update the docs');
  await expect.poll(() => submitted.at(-1)).toEqual(['project', 'Update the docs']);
  await expect(setup).toBeHidden();
});

test('skipping code roots saves the decision before submitting the first prompt', async ({ page }) => {
  await mockBackend(page);
  const requests = [];
  await page.route('**/topics/notes/memory', route => route.fulfill({ json: {
    topic: 'notes', exists: false, squid: { code_roots_missing: true },
  } }));
  await page.route('**/topics/notes/memory/squid/code-roots', route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { topic: 'notes', exists: true, squid: { code_roots_skipped: true } } });
  });
  await page.route('**/chat', route => {
    requests.push(route.request().postDataJSON().message);
    return route.fulfill({ headers: SSE_HEADERS, body: sse(META, DONE) });
  });
  await page.goto('/');
  await sendMsg(page, '#notes Draft a note');
  const setup = page.getByRole('form', { name: 'Code roots for #notes' });
  await setup.getByRole('button', { name: 'Not a code project' }).click();
  await expect.poll(() => requests).toEqual([{ code_roots_skipped: true }, 'Draft a note']);
  await expect(setup).toBeHidden();
});

test('a stale first-prompt memory lookup honors code roots saved while it was pending', async ({ page }) => {
  await mockBackend(page);
  const missing = { topic: 'project', exists: false, squid: { code_roots_missing: true } };
  const saved = {
    topic: 'project', exists: true, content: 'squid:\n  code_roots: [~/Work/project]',
    squid: { code_roots: ['~/Work/project'], code_roots_missing: false },
  };
  let releaseLookup;
  const lookupGate = new Promise(resolve => { releaseLookup = resolve; });
  let lookupStarted;
  const lookupPending = new Promise(resolve => { lookupStarted = resolve; });
  let holdLookup = false;
  let memory = missing;
  await page.route('**/topics/project/memory', async route => {
    if (route.request().method() === 'PUT') {
      memory = saved;
      await route.fulfill({ json: saved });
      return;
    }
    const snapshot = memory;
    if (holdLookup) {
      holdLookup = false;
      lookupStarted();
      await lookupGate;
    }
    await route.fulfill({ json: snapshot });
  });
  await page.route('**/topics/project/memory/squid/seed', route => route.fulfill({ json: memory }));
  const chat = holdChat(page);

  await page.goto('/');
  await page.fill('#input', '#project ');
  await expect.poll(() => page.evaluate(() => _knownMemoryMeta('project')?.squid?.code_roots_missing)).toBe(true);
  holdLookup = true;
  await sendMsg(page, 'Edit the README');
  await lookupPending;

  await page.click('#pin-btn');
  await page.locator('[data-memory-add]').click();
  await page.fill('#memory-editor', saved.content);
  await page.click('#memory-save');
  await expect(page.locator('#memory-save')).toHaveText('Saved');
  await page.click('#memory-modal-close');
  releaseLookup();

  await chat.intercepted;
  await chat.fulfill(sse(META, DONE));
  await expect(page.locator(RESPONSE)).toBeVisible();
  await expect(page.getByRole('form', { name: 'Code roots for #project' })).toHaveCount(0);
});

test('a stalled code-root lookup does not hold the first prompt indefinitely', async ({ page }) => {
  await mockBackend(page);
  let stallLookup = false;
  let didStall = false;
  await page.route('**/topics/project/memory', route => {
    if (stallLookup && !didStall) {
      didStall = true;
      // Leave this request pending until the browser aborts it.
      return;
    }
    return route.fulfill({ json: { topic: 'project', exists: false, squid: { code_roots_missing: true } } });
  });
  await page.route('**/chat', route => route.fulfill({
    headers: SSE_HEADERS,
    body: sse(META, { data: 'Prompt received' }, DONE),
  }));

  await page.goto('/');
  await page.fill('#input', '#project ');
  await expect.poll(() => page.evaluate(() => _knownMemoryMeta('project')?.squid?.code_roots_missing)).toBe(true);
  stallLookup = true;
  await sendMsg(page, 'Check the README');
  await expect(page.locator(RESPONSE)).toContainText('Prompt received', { timeout: 15_000 });
  expect(didStall).toBe(true);
  await expect(page.getByRole('form', { name: 'Code roots for #project' })).toHaveCount(0);
});

test('broadcast code-root lookups overlap while setup forms stay in route order', async ({ page }) => {
  await mockBackend(page);
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const requests = [];
  let submitting = false;
  await page.route(/\/topics\/(first|second)\/memory$/, async route => {
    const topic = new URL(route.request().url()).pathname.split('/')[2];
    if (submitting) {
      requests.push(topic);
      if (topic === 'first') await firstGate;
    }
    await route.fulfill({ json: { topic, squid: { code_roots_missing: true } } });
  });
  await page.route('**/topics/*/memory/squid/code-roots', route => {
    const topic = new URL(route.request().url()).pathname.split('/')[2];
    return route.fulfill({ json: { topic, squid: { code_roots_skipped: true } } });
  });

  await page.goto('/');
  await page.fill('#input', '#first@claude,#second@codex Review these');
  await expect.poll(() => page.evaluate(() => ['first', 'second'].every(
    topic => _knownMemoryMeta(topic)?.squid?.code_roots_missing,
  ))).toBe(true);
  submitting = true;
  await page.locator('#input').press('Enter');
  await expect.poll(() => [...new Set(requests)].sort()).toEqual(['first', 'second']);
  const second = page.getByRole('form', { name: 'Code roots for #second' });
  await expect(second).toHaveCount(0);
  releaseFirst();
  const first = page.getByRole('form', { name: 'Code roots for #first' });
  await first.getByRole('button', { name: 'Not a code project' }).click();
  await expect(second).toBeVisible();
  await second.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('#input')).toHaveValue('Review these');
});

test('the original loop prompt keeps its pass count in live chat and history', async ({ page }) => {
  await mockBackend(page);
  const chat = holdChat(page);
  await page.goto('/');
  await sendMsg(page, '#squid@claude*3 review this');
  await chat.intercepted;
  const original = page.locator('.msg.user .topic-tag');
  await expect(original).toContainText('#squid@claude*3');
  await expect(page.locator('.msg-thinking .response-header-text .topic-tag')).toContainText('#squid@claude*3 · 1/3');
  await chat.fulfill(sse(META, { data: 'Reviewed.' }, STATS, DONE));
  await expect(page.getByText('Reviewed.', { exact: true })).toBeVisible();
  await expect(original).toContainText('#squid@claude*3');

  await expect(page.locator('.msg.assistant:not(.msg-thinking) .response-header-text .topic-tag')).toContainText('#squid@claude*3 · 1/3');
  await page.route('**/history**', route => route.fulfill({ json: {
    items: [{
      id: 2, topic: 'squid', agent: 'claude', prompt: 'review this', content: 'Second review.',
      status: 'done', timestamp: '2026-12-10T12:01:00Z', loop_passes: 3, loop_pass: 2,
      source: 'continuation', adhoc: true, loop_adhoc: false,
    }, {
      id: 1, topic: 'squid', agent: 'claude', prompt: 'review this', content: 'Reviewed.',
      status: 'done', timestamp: '2026-12-10T12:00:00Z', loop_passes: 3,
    }],
    has_more: false,
  } }));
  await page.reload();
  await expect(page.locator('.history-item[data-msg-id="1"] .response-header-text .topic-tag')).toContainText('#squid@claude*3 · 1/3');
  await expect(page.locator('.history-item[data-msg-id="2"] .response-header-text .topic-tag')).toContainText('#squid@claude*3 · 2/3');
});

test('remote Claude login uses the selected alias for slash command and retry', async ({ page }) => {
  const remote = { alias: 'rclape', destination: 'desk:443/clape' };
  await page.route('**/config/agents', route => route.fulfill({ json: [
    { name: remote.alias, harness: 'squid', destination: remote.destination, login_harness: 'claudecode' },
  ] }));
  await page.route('**/auth/session', route => route.fulfill({ status: 400, json: { error: 'Test retry' } }));
  await page.goto('/');
  const request = () => page.waitForRequest('**/auth/session');
  const start = request();
  await page.evaluate(() => handleCommand(parseCommand('/login claude'), 'squid', 'rclape'));
  const body = (await start).postDataJSON();
  expect(body).toMatchObject({ remote, mode: 'login', harness: 'claudecode' });
  expect(body.provider).toBeUndefined();
  const retry = request();
  await page.locator('#auth-panel-retry-btn').click();
  expect((await retry).postDataJSON()).toMatchObject({ remote });
});

test('remote login error uses the recorded endpoint and retries the original prompt', async ({ page }) => {
  await mockBackend(page);
  const destination = 'desk:443/clape';
  await page.route('**/history**', route => route.fulfill({ json: { items: [{
    id: 91, topic: 'squid', agent: 'rclape', destination, status: 'error', prompt: 'hello',
    content: '[[cli-auth-required:claudecode:anthropic_pers]] Sign in to this subscription provider.',
  }], has_more: false } }));
  await page.route('**/auth/session', route => route.fulfill({ json: { id: 'peer-login', command: 'remote login' } }));
  await page.route('**/auth/session/peer-login/events', route => route.fulfill({
    headers: SSE_HEADERS, body: sse({ event: 'exit', data: '0' }),
  }));
  await page.route('**/auth/session/peer-login', route => route.fulfill({ json: { state: 'running' } }));
  await page.route('**/chat', route => route.fulfill({ headers: SSE_HEADERS, body: sse(META, DONE) }));
  await page.goto('/');
  const start = page.waitForRequest('**/auth/session');
  const retry = page.waitForRequest('**/chat');
  await page.getByRole('button', { name: 'Log in on @rclape' }).click();
  const body = (await start).postDataJSON();
  expect(body.remote).toEqual({ alias: 'rclape', destination });
  expect(body.provider).toBeUndefined();
  expect((await retry).postDataJSON()).toMatchObject({ agent: 'rclape', topic: 'squid', message: 'hello' });
});

test('remote code roots wait for the desktop decision and preserve a cancelled draft', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'deskbot', harness: 'squid', destination: 'desktop:443/bot' },
  ] }));
  const sent = [], saved = [];
  let missing = true;
  await page.route('**/topics/project.feature/remote-code-roots?*', r => {
    const body = r.request().postDataJSON();
    if (body.action === 'suggest') return r.fulfill({ json: { paths: ['~/Work/'] } });
    if (body.action !== 'check') {
      saved.push(body);
      missing = false;
    }
    return r.fulfill({ json: { missing } });
  });
  await page.route('**/chat', r => {
    sent.push(r.request().postDataJSON().message);
    return r.fulfill({ headers: SSE_HEADERS, body: sse(META, DONE) });
  });
  await page.goto('/');
  await page.evaluate(() => setTopicChip('project.feature', 'deskbot', false));
  await sendMsg(page, 'Hello');
  const form = page.getByRole('form', { name: 'Code roots for #project on desktop:443' });
  await form.getByText('Cancel').click();
  await expect(page.locator('#input')).toHaveValue('Hello');
  await page.locator('#input').press('Enter');
  await form.locator('input').fill('~/W');
  await expect(form.locator('option')).toHaveCount(1);
  expect(sent).toEqual([]);
  await form.locator('input').fill('~/Work');
  await form.getByText('Save and send').click();
  await expect.poll(() => sent).toEqual(['Hello']);
  expect(saved).toEqual([{ action: 'save', code_roots: ['~/Work'] }]);
});

test('remote code roots retry offline checks and skip on the remote host', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'deskbot', harness: 'squid', destination: 'desktop:443/bot' },
  ] }));
  const actions = [];
  await page.route('**/topics/notes/remote-code-roots?*', r => {
    const { action } = r.request().postDataJSON();
    actions.push(action);
    if (actions.length === 1) return r.fulfill({ status: 503, json: { error: 'offline' } });
    return r.fulfill({ json: { missing: action === 'check' } });
  });
  await page.route('**/chat', r => {
    actions.push('send');
    return r.fulfill({ headers: SSE_HEADERS, body: sse(META, DONE) });
  });
  await page.goto('/');
  await page.evaluate(() => setTopicChip('notes', 'deskbot', false));
  await sendMsg(page, 'Hello');
  const form = page.getByRole('form', { name: 'Code roots for #notes on desktop:443' });
  await expect(form).toContainText('Waiting for the remote host');
  await expect(form.locator('input')).toBeHidden();
  await form.getByText('Not a code project').click();
  await expect.poll(() => actions).toEqual(['check', 'check', 'skip', 'send']);
});

test('remote setup notice follows the composer route and preserves the draft', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'deskbot', harness: 'squid', destination: 'desktop:443/bot' },
  ] }));
  await page.route('**/topics/project/remote-code-roots?*', r => r.fulfill({
    json: { error: 'Update the remote Squid host to enable code root setup.' },
  }));
  await page.goto('/');
  const select = agent => page.evaluate(a => setTopicChip('project', a), agent);
  await select('deskbot');
  await sendMsg(page, 'Hello');
  const notice = page.locator('#tag-bar > #route-advisory');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('#project@deskbot');
  await expect(page.locator('#composer-error')).toBeHidden();
  await select('other');
  await expect(notice).toBeHidden();
  await select('deskbot');
  await expect(notice).toBeVisible();
  await page.locator('#route-advisory-dismiss').click();
  await expect(notice).toBeHidden();
  await expect(page.locator('#input')).toHaveValue('Hello');
});

test('remote topic memory previews and saves on the selected desktop', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'deskbot', harness: 'squid', destination: 'desktop:443/bot' },
  ] }));
  let content = '';
  await page.route('**/topics/project.feature/remote-code-roots?*', r => {
    const body = r.request().postDataJSON();
    if (body.action === 'check') return r.fulfill({ json: { missing: false } });
    if (body.action === 'memory_write') content = body.content;
    return r.fulfill({ json: { content, topic: 'project', path: '~/project/memory.md' } });
  });
  const chat = holdChat(page);
  await page.goto('/');
  await page.evaluate(() => setTopicChip('project.feature', 'deskbot', false));
  await page.click('#pin-btn');
  const row = page.locator('#pin-panel-list .memory-item');
  await expect(row).toContainText('Remote · desktop:443');
  await expect(row).toContainText('No memory yet');
  await expect(row.locator('input')).toBeDisabled();
  await row.locator('.memory-item-preview').click();
  await expect(page.locator('#memory-modal-title')).toContainText('Remote · desktop:443');
  await page.fill('#memory-editor', 'Desktop only');
  await page.click('#memory-save');
  await expect(page.locator('#memory-save')).toHaveText('Saved');
  expect(content).toBe('Desktop only');
  await page.click('#memory-modal-close');
  await page.click('#pin-btn');
  await expect(row).toContainText('Desktop only');
  await page.click('#pin-btn');
  const sent = page.waitForRequest(r => r.url().endsWith('/chat'));
  await sendMsg(page, 'Hello');
  expect((await sent).postDataJSON().include_topic_memory).toBeUndefined();
  await chat.fulfill(sse(META, DONE));
});

test('delayed remote saves keep newer drafts unsaved and refresh a reopened cart', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'deskbot', harness: 'squid', destination: 'desktop:443/bot' },
  ] }));
  let content = 'Original';
  let pending;
  await page.route('**/topics/project/remote-code-roots?*', route => {
    const body = route.request().postDataJSON();
    if (body.action === 'memory_write') {
      pending = () => {
        content = body.content;
        return route.fulfill({ json: { content } });
      };
      return;
    }
    return route.fulfill({ json: { content } });
  });
  await page.goto('/');
  await page.evaluate(() => setTopicChip('project', 'deskbot', false));
  await page.click('#pin-btn');
  const preview = page.locator('#pin-panel-list .memory-item-preview');
  await expect(preview).toContainText('Original');
  await preview.click();
  await page.fill('#memory-editor', 'First save');
  await page.click('#memory-save');
  await expect.poll(() => !!pending).toBe(true);
  await page.fill('#memory-editor', 'Newer draft');
  await pending();
  pending = null;
  await expect(page.locator('#memory-save')).toHaveText('Save');
  await expect(page.locator('#memory-path')).not.toContainText('saved');
  await page.click('#memory-save');
  await expect.poll(() => !!pending).toBe(true);
  await page.click('#memory-modal-close');
  await page.click('#pin-btn');
  await expect(preview).toContainText('First save');
  await pending();
  await expect(preview).toContainText('Newer draft');
});

for (const theme of ['light', 'dark']) {
  test(`repository GitHub picker on mobile in ${theme} mode`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await mockBackend(page);
    const repositories = [];
    const writes = [];
    await page.route('**/topics/*/github', route => {
      if (route.request().method() === 'PUT') {
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: writes.at(-1) });
      }
      return route.fulfill({ json: { repositories, accounts: [{ login: 'alice', active: true }, { login: 'default', active: false }] } });
    });
    await page.goto('/');
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    const dialog = page.locator('#github-picker');
    const open = () => page.evaluate(() => githubAccount('example'));
    await open();
    await expect(dialog).toContainText('Add a Git repository');
    await expect(dialog).toContainText('@alice');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    repositories.push({ repo: '/src/project', account: 'expired' });
    await open();
    const scope = dialog.locator('#github-scope');
    await expect(scope).toContainText('Topic · #example');
    await expect(scope).toContainText('Repository for this topic');
    await expect(scope.locator('strong')).toHaveText('project');
    await expect(scope).toContainText('/src/project');
    await expect(scope).toContainText('All topics that use it share this setting');
    await expect(scope).toContainText('@expired · Pinned (unavailable)');
    await expect(dialog.getByRole('radio', { name: /expired/ })).toBeDisabled();
    await expect(dialog.getByRole('radio', { name: /CLI default/ })).toBeVisible();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await dialog.getByRole('radio', { name: '@default', exact: true }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({ repo: '/src/project', account: 'default' });
    await page.waitForFunction(() => !githubBusy);
    await page.evaluate(() => githubAccount('example', parseCommand('/gh default').account));
    expect(writes[1]).toEqual({ repo: '/src/project', account: null });
    writes.length = 0;
    repositories.push({ repo: '/src/other', account: null });
    await page.evaluate(() => githubAccount('example', 'alice'));
    expect(writes).toEqual([]);
    await expect(scope).toContainText('Repositories for this topic');
    await expect(dialog.getByRole('button', { name: /other/ })).toContainText('@alice · CLI default');
    await dialog.getByRole('button', { name: /other/ }).click();
    await expect.poll(() => writes).toEqual([{ repo: '/src/other', account: 'alice' }]);
  });
}

test('/gh autocomplete opens immediately and explains an outdated server', async ({ page }) => {
  await mockBackend(page);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/topics/*/github', async route => {
    await pending;
    await route.fulfill({ json: { account: null, accounts: [] } });
  });
  await page.goto('/');
  await page.fill('#input', '/gh');
  await page.getByText('/gh', { exact: true }).and(page.locator('.ac-cmd')).click();
  const dialog = page.locator('#github-picker');
  try {
    await expect(dialog).toContainText('Loading GitHub accounts');
  } finally {
    release();
  }
  await expect(dialog).toContainText('Restart Squid');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('Escape closes the GitHub picker before the underlying help panel', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/topics/*/github', route => route.fulfill({
    json: { repositories: [], accounts: [] },
  }));
  await page.goto('/');
  await page.evaluate(() => {
    openHelp();
    return githubAccount('example');
  });
  await expect(page.locator('#github-picker')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#github-picker')).toBeHidden();
  await expect(page.locator('#help-panel')).toHaveClass(/open/);
});
