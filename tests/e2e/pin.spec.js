/**
 * Pin basket contract tests.
 * Verifies the core feature invariants — not implementation details.
 */
const { test, expect } = require('@playwright/test');

test.use({ serviceWorkers: 'block' });

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  'X-Accel-Buffering': 'no',
};

function sse(...events) {
  return events.map(({ event, data }) => {
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    return event ? `event: ${event}\ndata: ${str}\n\n` : `data: ${str}\n\n`;
  }).join('');
}

const META  = { event: 'meta',  data: { agent: 'claude', backend: 'claude', msg_id: 1, adhoc: false } };
const STATS = { event: 'stats', data: { session_id: 'test-sess-abc', input_tokens: 10, output_tokens: 5 } };
const DONE  = { event: 'done',  data: '' };
const MEMORY_WITH_SKIP = '---\nsquid:\n  code_roots_skipped: true\n---\nPrefer transparent context.';

async function mockBackend(page, { agent = 'claude', topic = 'squid' } = {}) {
  await page.route('**/health',        r => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/history**',     r => r.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/quota**',       r => r.fulfill({ json: {} }));
  await page.route('**/topics',        r => r.fulfill({ json: [
    { name: topic, agent, last_model: null, last_backend: 'claude', queue_depth: 0, active: false, last_prompt: 'hi' }
  ]}));
  await page.route('**/topics/*/memory', r => r.fulfill({ json: {
    topic, exists: true, content: '---\nsquid:\n  code_roots_skipped: true\n---\n', path: `~/.squid/context/topics/${topic}/memory.md`,
    squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
  }}));
  await page.route('**/topics/**',     r => r.fulfill({ json: [] }));
  await page.route('**/config/agents', r => r.fulfill({ json: [] }));
  await page.route('**/chat/*/status', r => r.fulfill({ json: { status: 'pending', content: '' } }));
  await page.route('**/localfile/check-paths', async r => {
    const body = r.request().postDataJSON();
    await r.fulfill({ json: {
      paths: (body.paths || []).map(path => ({ path, resolved_path: path, exists: true, is_file: true })),
    } });
  });
}

async function seedPin(page, item) {
  await page.evaluate(item => {
    const existing = JSON.parse(localStorage.getItem('pinnedItems') || '[]');
    existing.push({ selectedTrees: ['squid'], ...item });
    localStorage.setItem('pinnedItems', JSON.stringify(existing));
  }, item);
}

async function seedAttachedFile(page, path) {
  await page.evaluate(path => {
    setAttachedFiles([{ path, name: path.split('/').pop() }], 'squid');
    updatePinCount();
  }, path);
}

// ── tests ─────────────────────────────────────────────────────────────────────

test('pin button on bubble adds item to pin panel', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META, { data: 'Hello from agent' }, DONE),
  }));

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  // Wait for response bubble
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();

  // Click the pin button on the bubble
  const bubble = page.locator('.msg.assistant:not(.msg-thinking)');
  await expect(bubble.locator('.msg-pin-btn svg')).toHaveCSS('width', '16px');
  await expect(bubble.locator('.msg-pin-btn svg')).toHaveCSS('height', '16px');
  await bubble.hover();
  await bubble.locator('.msg-pin-btn').click();
  await expect(bubble).toHaveClass(/pinned-sel/);

  // Open pin panel — should show the pinned item
  await page.click('#pin-btn');
  await expect(page.locator('#pin-panel.open')).toBeVisible();
  await expect(page.locator('.pin-item')).toHaveCount(1);
  await expect(page.locator('.pin-item-preview')).toContainText('Hello from agent');

  const checkbox = page.locator('[data-pin-select]');
  await checkbox.uncheck();
  await expect(bubble).not.toHaveClass(/pinned-sel/);
  await expect(bubble.locator('.msg-pin-btn')).toHaveClass(/pinned/);
  await expect(bubble.locator('.msg-pin-btn')).toHaveCSS('color', 'rgb(85, 85, 85)');
  await checkbox.check();
  await expect(bubble).toHaveClass(/pinned-sel/);

  await page.locator('.pin-item-remove').click();
  await expect(page.locator('.pin-item')).toHaveCount(0);
  await expect(bubble).not.toHaveClass(/pinned-sel/);
});

test('escape closes pin panel and returns focus to composer', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.goto('/');
  await seedPin(page, { id: 12, topic: 'squid', agent: 'claude', session_id: 'other-session', content: 'Pinned context' });

  await page.click('#pin-btn');
  await expect(page.locator('#pin-panel.open')).toBeVisible();

  await page.keyboard.press('Escape');

  await expect(page.locator('#pin-panel.open')).not.toBeVisible();
  await expect(page.locator('#input')).toBeFocused();
});

test('clear pins unselects pinned responses from pin panel', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });

  let capturedBody = null;
  await page.route('**/chat', async route => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'session response' }, DONE),
    });
  });

  await page.goto('/');
  await seedPin(page, { id: 42, topic: 'other', agent: 'claude', content: 'first selected response' });
  await seedPin(page, { id: 43, topic: 'notes', agent: 'codex', content: 'second selected response' });

  await page.click('#pin-btn');
  await expect(page.locator('#pin-panel-clear')).toBeEnabled();
  await expect(page.locator('.pin-item')).toHaveCount(2);

  await page.click('#pin-panel-clear');
  await expect(page.locator('.pin-item')).toHaveCount(0);
  await expect(page.locator('#pin-panel-clear')).toBeDisabled();
  await expect(page.locator('.memory-item')).toBeVisible();
  const storedPins = await page.evaluate(() => JSON.parse(localStorage.getItem('pinnedItems') || '[]'));
  expect(storedPins).toEqual([]);

  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(capturedBody?.pinned_ids).toBeUndefined();
});

test('pinned item from current session shows in-session skip', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META, { data: 'Hello from agent' }, STATS, DONE),
  }));

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  // Pin the response — session_id from STATS gets stored in the pin
  const bubble = page.locator('.msg.assistant:not(.msg-thinking)');
  await expect(bubble).toBeVisible();
  await bubble.hover();
  await bubble.locator('.msg-pin-btn').click();

  await page.click('#pin-btn');
  await expect(page.locator('#pin-panel.open')).toBeVisible();
  await expect(page.locator('.pin-item-status')).toHaveText('In session');
  await expect(page.locator('.pin-item-status')).not.toContainText('claude');
  await expect(bubble).not.toHaveClass(/pinned-sel/);
  const pin = bubble.locator('.msg-pin-btn');
  await expect(pin).toHaveClass(/pinned/);
  await expect(pin).toHaveClass(/in-session/);
  await expect(pin).not.toHaveCSS('color', 'rgb(85, 85, 85)');
  await expect(page.locator('#pin-count')).toHaveText('');
});

test('/clear invalidates cached session id so same-session pin can inject', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META, { data: 'Hello from agent' }, STATS, DONE),
  }));
  await page.route('**/cmd', r => r.fulfill({ json: { ok: true, agent: 'claude' } }));

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  const bubble = page.locator('.msg.assistant:not(.msg-thinking)');
  await expect(bubble).toBeVisible();
  await bubble.hover();
  await bubble.locator('.msg-pin-btn').click();

  await page.click('#pin-btn');
  await expect(page.locator('.pin-item-status')).toHaveText('In session');

  await page.fill('#input', '#squid@claude /clear');
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-pin-select]')).toBeChecked();
});

test('pinned item from same topic@agent shows will-inject for adhoc turn', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });

  await page.goto('/');
  await seedPin(page, { id: 42, topic: 'squid', agent: 'claude', content: 'cached response' });

  // Adhoc input — same topic@agent but ! flag
  await page.fill('#input', '#squid@claude! hello');

  await page.click('#pin-btn');
  await expect(page.locator('#pin-panel.open')).toBeVisible();
  await expect(page.locator('[data-pin-select]')).toBeChecked();
});

test('session send includes pinned_ids for cross-topic pins', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });

  let capturedBody = null;
  await page.route('**/chat', async route => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'session response' }, DONE),
    });
  });

  await page.goto('/');
  // Pin from a different topic — should be injected into session turn
  await seedPin(page, { id: 77, topic: 'other', agent: 'codex', content: 'cross-topic context' });

  await page.fill('#input', '#squid@claude hello');
  await page.locator('#send-btn').click();

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(capturedBody?.pinned_ids).toContain(77);
  expect(capturedBody?.adhoc).toBeFalsy();
});

test('session send clears the will-inject pin badge once context is delivered', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META, { data: 'session response' }, STATS, DONE),
  }));

  await page.goto('/');
  // Pin from a different topic — should be injected into session turn
  await seedPin(page, { id: 77, topic: 'other', agent: 'codex', content: 'cross-topic context' });

  await page.fill('#input', '#squid@claude hello');
  await page.click('#pin-btn');
  await expect(page.locator('[data-pin-select]')).toBeChecked();
  await page.click('#pin-btn'); // close panel

  await page.focus('#input');
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();

  // Already sent in this session turn — badge should clear, not keep showing "will inject".
  await expect(page.locator('#pin-count')).toHaveText('');
  await page.click('#pin-btn');
  await expect(page.locator('.pin-item-status')).toHaveText('In session');
});

test('attached files lock in the receiving session and stay selectable elsewhere', async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 850 });
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: false, content: '', path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  const directory = '/tmp/project';
  const name = 'long-file-name-'.repeat(12) + 'report.txt';
  const path = directory + '/' + name;
  await page.route(url => url.pathname === '/localfile' && url.searchParams.get('path') === directory,
    r => r.fulfill({ json: {
      type: 'directory', path: directory,
      entries: [{ name, path, is_dir: false, size: 12, mtime: 1 }],
    } }));
  let persistedPaths = [];
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: 'test-sess-abc', cwd: null, attached_paths: persistedPaths },
  }));

  const sentBodies = [];
  await page.route('**/chat', async route => {
    sentBodies.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'session response' }, STATS, DONE),
    });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.evaluate(path => { void openFileViewer(path); }, directory);
  const filename = page.locator('.fv-dir-entry-link .fv-dir-name').filter({ hasText: name });
  await expect(filename).toBeVisible();
  expect(await filename.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return getComputedStyle(el).overflowX === 'auto' && el.scrollLeft > 0;
  })).toBe(true);
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('button', { name: 'Add to context' }).click();
  await page.locator('#file-modal-close').click();
  await page.click('#pin-btn');
  await expect(page.locator('#pin-count')).toHaveText('1');
  await expect(page.locator('#pin-btn')).toHaveClass(/(^|\s)has-context(\s|$)/);
  await expect(page.locator('.pin-item input[type=checkbox]')).toBeChecked();
  await page.click('#pin-btn');

  await page.focus('#input');
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(sentBodies[0].message).toBe('hello');
  expect(sentBodies[0].attached_paths).toEqual([path]);

  await expect(page.locator('#pin-count')).toHaveText('');
  await page.click('#pin-btn');
  const status = page.locator('.pin-item-status');
  const checkbox = page.locator('[data-file-select]');
  await expect(status).toHaveText('In session');
  await expect(checkbox).toBeChecked();
  await expect(checkbox).toBeDisabled();
  await page.click('#pin-btn');

  await page.evaluate(() => setTopicChip('unrelated', 'claude'));
  await page.click('#pin-btn');
  await expect(status).toHaveText('Used');
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
  await page.click('#pin-btn');

  await page.evaluate(() => setTopicChip('squid', 'codex'));
  await page.click('#pin-btn');
  await expect(status).toHaveText('Used');
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  await checkbox.uncheck();
  await expect(status).toHaveText('Used');
  await checkbox.check();
  await page.click('#pin-btn');

  await page.evaluate(() => setTopicChip('squid', 'claude'));
  await page.fill('#input', '#squid@claude again');
  await page.keyboard.press('Enter');
  await expect.poll(() => sentBodies[1]?.message).toBe('#squid@claude again');
  expect(sentBodies[1].attached_paths).toBeUndefined();

  persistedPaths = [path];
  await page.evaluate(() => localStorage.removeItem('attachedFilesInSession'));
  await page.reload();
  await page.fill('#input', '#squid@claude after reload');
  await page.click('#pin-btn');
  await expect(status).toHaveText('In session');
  await expect(checkbox).toBeDisabled();
});

test('native shell sends literal command with selected context paths', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({ json: {
    topic: 'squid', exists: true, content: MEMORY_WITH_SKIP,
    path: '~/.squid/context/topics/squid/memory.md',
    squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
  }}));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));
  let sentBody = null;
  await page.route('**/chat', async route => {
    sentBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        { event: 'meta', data: { agent: 'claude', msg_id: 1, adhoc: false, kind: 'shell_result', shell_timeout: 120 } },
        { data: 'ok\n[exit 0 · 0.01s · cwd: /tmp]\n' },
        DONE,
      ),
    });
  });

  await page.goto('/');
  await seedPin(page, { id: 77, topic: 'other', agent: 'codex', content: 'Pinned context' });
  await seedAttachedFile(page, '/private/tmp/Screenshot.png');
  await page.fill('#input', '#squid@claude ! printf ok');
  await page.click('#pin-btn');
  if (!(await page.locator('[data-memory-select]').isChecked())) {
    await page.locator('[data-memory-select]').click();
  }
  await page.click('#pin-btn');
  await page.focus('#input');
  await page.keyboard.press('Enter');
  await expect.poll(() => sentBody).not.toBeNull();

  expect(sentBody.message).toBe('! printf ok');
  expect(sentBody.pinned_ids).toEqual([77]);
  expect(sentBody.attached_paths).toEqual(['/private/tmp/Screenshot.png']);
  expect(sentBody.include_topic_memory).toBe(true);
  const attachedFiles = await page.evaluate(() => getAttachedFiles('squid'));
  expect(attachedFiles).toHaveLength(1);
  await page.evaluate(() => {
    const anchor = document.createElement('div');
    anchor.className = 'test-shell-footer-anchor';
    document.body.appendChild(anchor);
    const metadata = document.createElement('span');
    metadata.dataset.shellExit = '0';
    metadata.dataset.shellElapsed = '0.01';
    metadata.dataset.shellCwd = '/tmp';
    addShellFooter(anchor, new Date().toISOString(), metadata);
  });
  const shellFooter = page.locator('.test-shell-footer-anchor + .shell-footer');
  await expect(shellFooter.locator(':scope > .shell-footer-separator')).toHaveText('·');
  await expect(shellFooter.locator('.shell-footer-cwd')).toHaveText('/tmp');
  await expect(shellFooter.locator('.shell-footer-cwd .shell-footer-separator')).toHaveCount(0);
  expect(await shellFooter.evaluate(el => getComputedStyle(el).color)).toBe('rgb(136, 136, 136)');
});

test('in-flight native shell locks its attachment and leaves pin and memory available', async ({ page }) => {
  await page.addInitScript(() => {
    window.__chatStartPayloads = [];
    class PendingShellWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        this.readyState = PendingShellWebSocket.CONNECTING;
        setTimeout(() => {
          this.readyState = PendingShellWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => this.receive({ v: 1, type: 'subscribed', payload: {} }));
        } else if (frame.type === 'chat.start') {
          window.__chatStartPayloads.push(frame.payload);
          setTimeout(() => this.receive({
            v: 1,
            type: 'command.result',
            request_id: frame.request_id,
            payload: { ok: true, msg_id: 100 + window.__chatStartPayloads.length, flow_run_id: null },
          }));
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    window.WebSocket = PendingShellWebSocket;
  });
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  await page.route('**/topics/squid/memory', route => route.fulfill({ json: {
    topic: 'squid', exists: true, content: MEMORY_WITH_SKIP,
    path: '~/.squid/context/topics/squid/memory.md',
    squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
  }}));
  await page.route('**/topics/squid/session?agent=claude', route => route.fulfill({
    json: { session_id: null, cwd: null },
  }));

  await page.goto('/');
  await seedPin(page, { id: 77, topic: 'other', agent: 'codex', content: 'Pinned context' });
  await seedAttachedFile(page, '/private/tmp/Screenshot.png');
  await page.fill('#input', '#squid@claude ! printf ok');
  await page.click('#pin-btn');
  await page.locator('[data-memory-select]').check();
  await page.click('#pin-btn');
  await page.focus('#input');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__chatStartPayloads.length === 1);

  await page.click('#pin-btn');
  await expect(page.locator('[data-pin-select]')).toBeEnabled();
  await expect(page.locator('[data-memory-select]')).toBeEnabled();
  await expect(page.locator('.pin-item-status').filter({ hasText: 'Sending' })).toHaveCount(1);
  await page.click('#pin-btn');

  await page.fill('#input', '#squid@claude normal prompt');
  await page.focus('#input');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__chatStartPayloads.length === 2);

  const payloads = await page.evaluate(() => window.__chatStartPayloads);
  expect(payloads[0]).toMatchObject({
    message: '! printf ok', pinned_ids: [77], include_topic_memory: true,
    attached_paths: ['/private/tmp/Screenshot.png'],
  });
  expect(payloads[1]).toMatchObject({
    message: '#squid@claude normal prompt', pinned_ids: [77], include_topic_memory: true,
  });
  expect(payloads[1].attached_paths).toBeUndefined();
});

test('native shell running timer starts after queued command begins processing', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });

  await page.addInitScript(() => {
    const orig = window.fetch;
    window.fetch = async (url, opts) => {
      const requestUrl = typeof url === 'string' ? url : url?.url || '';
      if (!requestUrl.includes('/chat')) return orig(url, opts);
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      writer.write(enc.encode(
        'event: queued\ndata: {"topic":"squid","position":1}\n\n'
      ));
      window._testSseWriter = writer;
      window._testSseEncoder = enc;
      return new Response(readable, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      });
    };
  });
  await page.goto('/');

  await page.fill('#input', '#squid@claude ! sleep 10');
  await page.keyboard.press('Enter');

  const status = page.locator('.shell-running-status');
  await expect(status).toHaveText('Queued · timeout starts when command runs');
  await page.waitForTimeout(1200);
  await expect(status).toHaveText('Queued · timeout starts when command runs');

  await page.evaluate(async () => {
    await window._testSseWriter.write(window._testSseEncoder.encode(
      'event: processing\ndata: {"topic":"squid"}\n\n'
    ));
  });
  await expect(status).toContainText('Running · timeout in 2:00');

  await page.evaluate(() => window._testSseWriter?.close().catch(() => {}));
});

test('session send skips missing attached files and keeps them in the cart', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: false, content: '', path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));
  await page.route('**/localfile/check-paths', async r => {
    const body = r.request().postDataJSON();
    await r.fulfill({ json: {
      paths: (body.paths || []).map(path => ({ path, resolved_path: path, exists: false, is_file: false })),
    } });
  });

  const sentMessages = [];
  await page.route('**/chat', async route => {
    sentMessages.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'session response' }, STATS, DONE),
    });
  });

  await page.goto('/');
  await seedAttachedFile(page, '/tmp/deleted.txt');

  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();

  expect(sentMessages[0].attached_paths).toBeUndefined();
  await expect(page.locator('#pin-count')).toHaveText('');
  await page.click('#pin-btn');
  await expect(page.locator('.pin-item-status')).toHaveText('No file');
  await expect(page.locator('.pin-item input[type=checkbox]')).toBeDisabled();
});

test('session send marks memory and pinned context as sending while request is pending', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: MEMORY_WITH_SKIP, revision: 'rev-1', path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META, STATS),
  }));

  await page.route('**/history**', r => r.fulfill({ json: {
    items: [{ id: 77, topic: 'other', agent: 'codex', status: 'done', content: 'cross-topic context' }],
    has_more: false,
  } }));
  await page.goto('/');
  const pinnedReply = page.locator('.msg.assistant[data-msg-id="77"]');
  await expect(pinnedReply).toBeVisible();
  await page.fill('#input', '#squid@claude hello');
  await pinnedReply.locator('.msg-pin-btn').click();
  await page.click('#pin-btn');
  await expect(page.locator('#pin-count')).toHaveText('2');
  await expect(page.locator('#pin-btn')).toHaveClass(/(^|\s)has-context(\s|$)/);
  await page.click('#pin-btn');

  await page.focus('#input');
  await page.keyboard.press('Enter');

  await expect(page.locator('#pin-count')).toHaveText('2');
  await expect(page.locator('#pin-btn')).toHaveClass(/has-context-pending/);
  await expect(page.locator('#pin-count')).toHaveCSS('animation-name', 'pin-badge-pending-pulse');
  await page.click('#pin-btn');
  await expect(page.locator('.memory-item-status')).toHaveText('Sending');
  await expect(page.locator('.pin-item-status')).toHaveText('Sending');
  await expect(pinnedReply).toHaveClass(/pinned-sel/);
});

test('status polling completion clears sending context badge', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: MEMORY_WITH_SKIP, revision: 'rev-1', path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));
  await page.route('**/chat/42/status', r => r.fulfill({
    json: {
      status: 'done',
      content: 'recovered response',
      agent: 'claude',
      session_id: 'test-sess-abc',
      session_turn_count: 1,
      stats: { session_id: 'test-sess-abc', input_tokens: 10, output_tokens: 5 },
    },
  }));
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse({ event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 42, adhoc: false } }),
  }));

  await page.goto('/');
  await seedPin(page, { id: 77, topic: 'other', agent: 'codex', content: 'cross-topic context' });

  await page.fill('#input', '#squid@claude hello');
  await page.focus('#input');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toContainText('recovered response');
  await expect(page.locator('#pin-count')).toHaveText('');
  await expect(page.locator('#pin-btn')).not.toHaveClass(/has-context-pending/);
  await page.click('#pin-btn');
  await expect(page.locator('.memory-item-status')).toHaveText('In session');
  await expect(page.locator('.pin-item-status')).toHaveText('In session');
});

test('cancelled session send restores pending memory and pins to will-inject', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: MEMORY_WITH_SKIP, revision: 'rev-1', path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));
  await page.route('**/cmd', r => r.fulfill({ json: { ok: true, killed: 1 } }));

  await page.goto('/');
  await seedPin(page, { id: 77, topic: 'other', agent: 'codex', content: 'cross-topic context' });
  await page.evaluate(() => {
    const orig = window.fetch;
    window.fetch = async (url, opts = {}) => {
      const path = typeof url === 'string' ? url : url?.url || '';
      if (!path.endsWith('/chat')) return orig(url, opts);
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      writer.write(enc.encode(
        'event: meta\ndata: {"agent":"claude","backend":"claude","msg_id":42,"adhoc":false}\n\n'
      ));
      opts.signal?.addEventListener('abort', () => writer.close().catch(() => {}), { once: true });
      return new Response(readable, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      });
    };
  });

  await page.fill('#input', '#squid@claude hello');
  await page.click('#pin-btn');
  await expect(page.locator('#pin-count')).toHaveText('2');
  await expect(page.locator('#pin-btn')).toHaveClass(/(^|\s)has-context(\s|$)/);
  await page.click('#pin-btn');
  await page.focus('#input');
  await page.keyboard.press('Enter');

  await expect(page.locator('.thinking-kill-btn')).toBeVisible();
  await expect(page.locator('#pin-btn')).toHaveClass(/has-context-pending/);
  await page.locator('.thinking-kill-btn').click();
  await expect(page.locator('#pin-count')).toHaveText('2');
  await expect(page.locator('#pin-btn')).not.toHaveClass(/has-context-pending/);
  await expect(page.locator('#pin-btn')).toHaveClass(/(^|\s)has-context(\s|$)/);

  await page.click('#pin-btn');
  await expect(page.locator('[data-memory-select]')).toBeChecked();
  await expect(page.locator('[data-pin-select]')).toBeChecked();
});

test('adhoc turn keeps the will-inject pin badge after send', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(
      { event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 30, adhoc: true } },
      { data: 'response' },
      STATS,
      DONE,
    ),
  }));

  await page.goto('/');
  // Pin from the same topic@agent — adhoc turns always re-inject regardless of prior sends.
  await seedPin(page, { id: 88, topic: 'squid', agent: 'claude', content: 'cached response' });

  await page.fill('#input', '#squid@claude! hello');
  await page.click('#pin-btn');
  await expect(page.locator('[data-pin-select]')).toBeChecked();
  await page.click('#pin-btn'); // close panel

  await page.focus('#input');
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();

  // Adhoc turns re-inject every time — badge should still show it'll inject again, not clear.
  await expect(page.locator('#pin-count')).toHaveText('1');
  await expect(page.locator('#pin-btn')).toHaveClass(/(^|\s)has-context(\s|$)/);
  await page.click('#pin-btn');
  await expect(page.locator('[data-pin-select]')).toBeChecked();
});

test('adhoc send includes pinned_ids in POST /chat body', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });

  let capturedBody = null;
  await page.route('**/chat', async route => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        { event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 2, adhoc: true } },
        { data: 'response' },
        DONE,
      ),
    });
  });

  await page.goto('/');
  // Seed a pin from a different topic so it passes the "will inject" filter
  await seedPin(page, { id: 99, topic: 'other', agent: 'claude', content: 'other context' });

  await page.fill('#input', '#squid@claude! tell me something');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(capturedBody?.pinned_ids).toContain(99);
});

test('adhoc lookback selects recent visible responses as toggleable context pins', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: null });
  await page.route('**/history**', r => r.fulfill({ json: {
    has_more: false,
    items: [
      { id: 10, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', prompt: 'p1', content: 'first response', adhoc: false },
      { id: 11, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', prompt: 'p2', content: 'second response', adhoc: false },
      { id: 12, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', prompt: 'p3', content: 'third response', adhoc: false },
    ],
  }}));

  await page.addInitScript(({ meta, done }) => {
    const fetchOriginal = window.fetch;
    window.fetch = async (url, options) => {
      if (url !== '/chat') return fetchOriginal(url, options);
      const payload = JSON.parse(options.body);
      if (!payload.lookback) return fetchOriginal(url, options);
      window.lookbackPayload = payload;
      const stream = new ReadableStream({
        start(controller) {
          window.resolveLookbackAgent = () => controller.enqueue(new TextEncoder().encode(meta));
          window.finishLookbackStream = () => {
            controller.enqueue(new TextEncoder().encode(done));
            controller.close();
          };
        },
      });
      return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream', 'X-Squid-Msg-Id': '21' },
      });
    };
  }, {
    meta: sse({ event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 21, adhoc: true } }),
    done: sse({ data: 'comparison response' }, DONE),
  });
  await page.route('**/chat', async route => {
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(
        { event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 20, adhoc: true } },
        { data: 'response' },
        DONE,
      ),
    });
  });

  await page.goto('/');
  await page.evaluate(() => reloadHistory({ topic: 'squid' }));
  await expect(page.locator('.history-item.msg.assistant')).toHaveCount(3);
  await page.fill('#input', '#squid@claude! ');
  await expect(page.locator('#topic-chip')).toContainText('!');
  await page.fill('#input', 'fresh prompt');
  await page.locator('#send-btn').click();
  await expect(page.locator('.history-item.msg.assistant[data-msg-id="20"]')).toBeVisible();
  await page.evaluate(() => clearTopicChip());

  await page.fill('#input', '#squid!2 ');
  await expect(page.locator('#topic-chip')).toContainText('!2');
  await expect(page.locator('.msg-pin-btn.lookback-sel')).toHaveCount(2);
  await expect(page.locator('.msg-pin-btn[data-msg-id="12"]')).toHaveClass(/lookback-sel/);
  await expect(page.locator('.msg-pin-btn[data-msg-id="20"]')).toHaveClass(/lookback-sel/);

  await seedPin(page, { id: 12, topic: 'squid', agent: 'claude' });
  await page.click('#pin-btn');
  await expect(page.locator('.pin-item-lookback')).toHaveCount(2);
  await expect(page.locator('.pin-item-lookback')).toContainText(['third response', 'response']);

  await page.locator('[data-pin-select="12"]').click();
  await expect(page.locator('.msg-pin-btn[data-msg-id="12"]')).not.toHaveClass(/lookback-sel/);
  await expect(page.locator('.msg.assistant[data-msg-id="12"]')).toHaveCSS('box-shadow', 'none');
  await expect(page.locator('.msg-pin-btn[data-msg-id="12"]')).toHaveClass(/pinned/);
  await expect(page.locator('.msg-pin-btn[data-msg-id="20"]')).toHaveClass(/lookback-sel/);
  await expect(page.locator('[data-pin-select="20"]')).toBeEnabled();
  await expect(page.locator('[data-pin-select="12"]')).not.toBeChecked();
  await page.click('#pin-btn');

  await page.focus('#input');
  await page.fill('#input', 'compare');
  await page.locator('#send-btn').click();
  const pin = page.locator('.msg-pin-btn[data-msg-id="12"]');
  await expect(page.locator('.msg-thinking[data-msg-id="21"]')).toBeVisible();
  await expect(pin).toHaveClass(/lookback-sel/);
  await pin.click();
  await expect(pin).not.toHaveClass(/lookback-sel/);
  await page.click('#pin-btn');
  await expect(page.locator('[data-pin-select="12"]')).not.toBeChecked();

  expect(await page.evaluate(() => window.lookbackPayload)).toMatchObject({
    adhoc: true, lookback: 2, lookback_via_pins: true, pinned_ids: [20],
  });
  await page.evaluate(() => window.resolveLookbackAgent());
  await expect(page.locator('#topic-chip')).toContainText('@claude');
  const sendingStatus = page.locator('.pin-item-lookback[data-open-id="20"] .pin-item-status');
  await expect(sendingStatus).toHaveText('Sending');
  await expect(sendingStatus).toBeVisible();
  await expect(page.locator('.pin-item-lookback[data-open-id="12"] .pin-item-status')).toBeHidden();
  await expect(page.locator('[data-pin-select="20"]')).toBeEnabled();
  expect(await page.evaluate(() => searchScopeText(historyFilter))).toBe('#squid');
  await expect(page.locator('.msg-pin-btn[data-msg-id="20"]')).toHaveClass(/lookback-sel/);
  await expect(pin).not.toHaveClass(/lookback-sel/);
  await expect(page.locator('[data-pin-select="12"]')).not.toBeChecked();
  await page.evaluate(() => reloadHistory({ topic: 'squid' }));
  await expect(page.locator('.pin-item-lookback')).toContainText(['second response', 'third response']);
  const pendingRow = page.locator('.pin-item[data-open-id="20"]');
  await expect(pendingRow).toContainText('response');
  await expect(pendingRow.locator('.pin-item-status')).toHaveText('Sending');
  await expect(pendingRow.locator('input')).toBeDisabled();
  await expect(page.locator('.pin-item-lookback .pin-item-status:visible')).toHaveCount(0);

  await page.evaluate(() => window.finishLookbackStream());
  await expect(pendingRow.locator('.pin-item-status')).toBeHidden();
});

for (const [outcome, reloadResponse, reselect] of [
  ['includes the loaded replies', history => ({ json: history })],
  ['uses an empty selection for empty history', () => ({ json: { items: [], has_more: false } })],
  ['falls back to server lookback if history fails', () => ({ status: 503 })],
  ['preserves a reselected reply if history fails', () => ({ status: 503 }), true],
]) {
  test(`adhoc lookback submitted during a transcript reload ${outcome}`, async ({ page }) => {
    await mockBackend(page, { topic: 'squid', agent: null });
    const history = {
      items: [11, 12].map(id => ({
        id, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', content: `Reply ${id}`,
      })),
      has_more: false,
    };
    const response = reloadResponse(history);
    await page.route('**/history**', route => route.fulfill({ json: history }));
    await page.route('**/chat', route => route.fulfill({
      headers: SSE_HEADERS, body: sse(META, { data: 'Done' }, DONE),
    }));
    await page.goto('/');
    await expect(page.locator('.history-item.msg.assistant')).toHaveCount(2);
    await page.fill('#input', '#squid!2 ');
    await expect(page.locator('#topic-chip')).toContainText('!2');

    if (reselect) {
      await page.evaluate(() => clearPinnedItems());
      await page.locator('.msg-pin-btn[data-msg-id="11"]').click();
      await expect(page.locator('.msg-pin-btn.lookback-sel')).toHaveCount(1);
    }

    let releaseHistory;
    let markReloadRequested;
    const historyGate = new Promise(resolve => { releaseHistory = resolve; });
    const reloadRequested = new Promise(resolve => { markReloadRequested = resolve; });
    await page.route('**/history?**topic=squid**', async route => {
      markReloadRequested();
      await historyGate;
      await route.fulfill(response);
    });
    await page.evaluate(() => reloadHistory({ topic: 'squid' }));
    await reloadRequested;
    await expect(page.locator('.history-item.msg.assistant')).toHaveCount(0);
    const chat = page.waitForRequest(request => new URL(request.url()).pathname === '/chat');
    await page.fill('#input', 'compare');
    await page.locator('#send-btn').click();
    await expect(page.locator('#input')).toHaveValue('');
    releaseHistory();
    const payload = (await chat).postDataJSON();
    expect(payload).toMatchObject({ adhoc: true, lookback: 2 });
    if (reselect) {
      expect(payload).toMatchObject({ lookback_via_pins: true, pinned_ids: [11] });
    } else if (response.status === 503) {
      expect(payload).not.toHaveProperty('lookback_via_pins');
    } else {
      expect(payload.lookback_via_pins).toBe(true);
      expect(payload.pinned_ids).toEqual(response.json.items.length ? [11, 12] : undefined);
    }
  });
}

test('adhoc lookback highlights a freshly discovered completed reply', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/history**', route => route.fulfill({ json: {
    items: [{ id: 20, topic: 'squid', agent: 'claude', status: 'done', content: 'Previous reply' }],
    has_more: false,
  }}));
  await page.route('**/chat/21/status', route => route.fulfill({ json: {
    id: 21, topic: 'squid', agent: 'claude', status: 'done', content: 'Fresh reply', adhoc: true,
  }}));

  await page.goto('/');
  await page.fill('#input', '#squid@claude!1 ');
  await page.click('#pin-btn');
  await expect(page.locator('.pin-item-lookback')).toHaveText(/Previous reply/);

  await page.evaluate(() => discoverRealtimeTurn({ id: 21 }));

  await expect(page.locator('.msg-pin-btn[data-msg-id="21"]')).toHaveClass(/lookback-sel/);
  await expect(page.locator('.msg-pin-btn[data-msg-id="20"]')).not.toHaveClass(/lookback-sel/);
  await expect(page.locator('.pin-item-lookback')).toHaveText(/Fresh reply/);
});

test('adhoc lookback refreshes the open cart when jumping to another history window', async ({ page }) => {
  await mockBackend(page);
  const reply = id => ({ id, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', content: `Response ${id}` });
  await page.route('**/history**', route => route.fulfill({ json: {
    items: [reply(30), reply(29)], has_more: false,
  }}));
  await page.route('**/history/around?**', route => route.fulfill({ json: {
    found: true, items: [reply(12), reply(11), reply(10)], target_id: 10,
  }}));

  await page.goto('/');
  await page.fill('#input', '#squid@claude!2 ');
  await page.click('#pin-btn');
  await expect(page.locator('.pin-item-lookback')).toContainText(['Response 29', 'Response 30']);

  await page.evaluate(() => jumpToMessage(10));
  await expect(page.locator('.msg-pin-btn.lookback-sel')).toHaveCount(2);
  await expect(page.locator('.pin-item-lookback')).toContainText(['Response 11', 'Response 12']);
});

test('adhoc lookback selects async search replies and sends them after closing search', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/search**', r => {
    if (new URL(r.request().url()).searchParams.has('bookmarked')) return r.fulfill({ status: 503 });
    return r.fulfill({ json: { items: [
      { id: 21, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', prompt: 'p1', content: 'first search response', adhoc: false },
      { id: 22, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', prompt: 'p2', content: 'second search response', adhoc: false },
      { id: 23, topic: 'squid', agent: 'claude', role: 'assistant', status: 'done', prompt: 'p3', content: 'third search response', adhoc: false },
    ] } });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude!2 ');
  await expect(page.locator('#topic-chip')).toContainText('!2');

  await page.fill('#input', '/s #squid response');
  await page.keyboard.press('Enter');

  await expect(page.locator('.search-result-item.msg.assistant')).toHaveCount(3);
  await expect(page.locator('.search-result-item.msg.assistant.lookback-sel')).toHaveCount(2);
  await expect(page.locator('.msg-pin-btn[data-msg-id="22"]')).toHaveClass(/lookback-sel/);
  await expect(page.locator('.msg-pin-btn[data-msg-id="23"]')).toHaveClass(/lookback-sel/);

  await page.locator('#pin-btn').click();
  await expect(page.locator('.pin-item-lookback')).toHaveCount(2);
  const failedSearch = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/search' && response.status() === 503);
  await page.evaluate(() => toggleBookmarkOnlyHistory());
  await failedSearch;
  await expect(page.locator('.pin-item-lookback')).toHaveCount(0);
  await page.evaluate(() => toggleBookmarkOnlyHistory());
  await expect(page.locator('.pin-item-lookback')).toHaveCount(2);
  await page.locator('#pin-btn').click();

  await page.route('**/chat', route => route.fulfill({
    headers: SSE_HEADERS, body: sse(META, { data: 'Done' }, DONE),
  }));
  const chat = page.waitForRequest(request => new URL(request.url()).pathname === '/chat');
  await page.fill('#input', 'compare');
  await page.locator('#send-btn').click();
  expect((await chat).postDataJSON()).toMatchObject({
    adhoc: true, lookback: 2, lookback_via_pins: true, pinned_ids: [22, 23],
  });
  await expect(page.locator('.search-result-item')).toHaveCount(0);
});

test('fresh session send includes topic memory when memory exists', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: MEMORY_WITH_SKIP, path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));

  let capturedBody = null;
  await page.route('**/chat', async route => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'session response' }, DONE),
    });
  });

  await page.goto('/');
  await page.fill('#input', '#Squid@claude hello');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(capturedBody?.topic).toBe('squid');
  expect(capturedBody?.include_topic_memory).toBe(true);
});

test('dotted subtopic route sends as the selected topic', async ({ page }) => {
  await mockBackend(page, { topic: 'squid.experiment', agent: 'claude' });
  await page.route('**/topics/squid.experiment/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));

  let capturedBody = null;
  await page.route('**/chat', async route => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'subtopic response' }, DONE),
    });
  });

  await page.goto('/');
  await page.fill('#input', '#Squid.Experiment@claude hello');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(capturedBody?.topic).toBe('squid.experiment');
  expect(capturedBody?.agent).toBe('claude');
});

test('topic memory reinjects when revision changes after prior injection', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });

  let memoryContent = MEMORY_WITH_SKIP;
  let memoryRevision = 'rev-1';
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: memoryContent, revision: memoryRevision,
      path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));

  const capturedBodies = [];
  await page.route('**/chat', async route => {
    capturedBodies.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: `response ${capturedBodies.length}` }, DONE),
    });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude first');
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toHaveCount(1);

  await page.fill('#input', '#squid@claude second');
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toHaveCount(2);

  memoryContent = `${MEMORY_WITH_SKIP}\nFresh update.`;
  memoryRevision = 'rev-2';

  await page.fill('#input', '#squid@claude third');
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toHaveCount(3);

  expect(capturedBodies.map(body => body.include_topic_memory)).toEqual([true, undefined, true]);
});

test('context cart highlights stale topic memory from session revision', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: `${MEMORY_WITH_SKIP}\nFresh update.`, revision: 'rev-2',
      path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: 'active-session', cwd: '/tmp/squid', injected_ids: [], memory_revision: 'rev-1' },
  }));

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.click('#pin-btn');

  await expect(page.locator('[data-memory-select]')).toBeChecked();
});

test('context cart highlights legacy injected topic memory without revision', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: `${MEMORY_WITH_SKIP}\nFresh update.`, revision: 'rev-2',
      path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: 'active-session', cwd: '/tmp/squid', injected_ids: [], memory_injected: true, memory_revision: null },
  }));

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.click('#pin-btn');

  await expect(page.locator('[data-memory-select]')).toBeChecked();
});

test('/clear memory injects once and is unselected immediately after send', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: MEMORY_WITH_SKIP, path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));
  await page.route('**/cmd', r => r.fulfill({ json: { ok: true, agent: 'claude' } }));

  let capturedBody = null;
  await page.route('**/chat', async route => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'session response' }, DONE),
    });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude /clear');
  await page.keyboard.press('Enter');

  await page.click('#pin-btn');
  await expect(page.locator('[data-memory-select]')).toBeChecked();
  await page.click('#pin-btn');

  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(capturedBody?.include_topic_memory).toBe(true);

  await page.click('#pin-btn');
  await expect(page.locator('.memory-item-status')).toHaveText('In session');
  await expect(page.locator('[data-memory-select]')).toBeDisabled();

  await page.click('#pin-btn');
  await page.fill('#input', '#squid@claude next');
  await page.click('#pin-btn');
  await expect(page.locator('.memory-item-status')).toHaveText('In session');
  await expect(page.locator('[data-memory-select]')).toBeDisabled();
});

test('topic memory editor saves and refreshes preview', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));

  await page.route('**/topics/squid/memory/squid/seed', r => r.fulfill({
    json: { topic: 'squid', exists: true, content: '', path: '~/.squid/context/topics/squid/memory.md' },
  }));
  let savedContent = '';
  await page.route('**/topics/squid/memory', async route => {
    if (route.request().method() === 'PUT') {
      savedContent = route.request().postDataJSON().content;
      await route.fulfill({
        json: { topic: 'squid', exists: true, content: savedContent, path: '~/.squid/context/topics/squid/memory.md' },
      });
      return;
    }
    await route.fulfill({
      json: { topic: 'squid', exists: !!savedContent, content: savedContent, path: '~/.squid/context/topics/squid/memory.md' },
    });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.click('#pin-btn');
  await page.locator('[data-memory-add]').click();

  await expect(page.locator('#memory-modal.open')).toBeVisible();
  await expect(page.locator('#memory-path')).toHaveText('~/.squid/context/topics/squid/memory.md');
  await page.fill('#memory-editor', 'Prefer transparent context.');
  await page.click('#memory-save');

  await expect(page.locator('#memory-save')).toHaveText('Saved');
  await expect(page.locator('#memory-path')).toContainText('saved');
  expect(savedContent).toBe('Prefer transparent context.');

  await page.click('#memory-modal-close');
  await page.click('#pin-btn');
  await expect(page.locator('.memory-item-preview')).toContainText('Prefer transparent context.');
});

test('dotted subtopic memory save refreshes memory state across its topic tree', async ({ page }) => {
  await mockBackend(page, { topic: 'squid.experiment', agent: 'claude' });
  await page.route('**/topics/squid.experiment/memory', async route => {
    if (route.request().method() === 'PUT') {
      await route.fulfill({
        json: {
          topic: 'squid',
          exists: true,
          content: route.request().postDataJSON().content,
          revision: 'rev-new',
          path: '~/.squid/context/topics/squid/memory.md',
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        topic: 'squid',
        exists: true,
        content: 'Old root memory.',
        revision: 'rev-old',
        path: '~/.squid/context/topics/squid/memory.md',
      },
    });
  });

  await page.goto('/');
  const state = await page.evaluate(async () => {
    _memoryCache.squid = {
      topic: 'squid',
      exists: true,
      content: 'Old root memory.',
      revision: 'rev-old',
      loading: false,
    };
    for (const topic of ['squid', 'squid.sibling', 'squid_other']) {
      _memorySelectionOverrides[`${topic}@claude:session`] = false;
      _sessionLookupCache[`${topic}@claude`] = { session_id: 'sid-old', memory_revision: 'rev-old', loading: false };
    }
    memoryEdit = { topic: 'squid.experiment' };
    document.getElementById('memory-editor').value = 'Updated from sub-topic.';

    await saveMemoryEditor();

    return {
      rootContent: _memoryCache.squid?.content,
      subtopicContent: _knownMemoryMeta('squid.experiment')?.content,
      remainingOverrides: Object.keys(_memorySelectionOverrides),
      remainingSessionLookups: Object.keys(_sessionLookupCache),
    };
  });

  expect(state).toEqual({
    rootContent: 'Updated from sub-topic.',
    subtopicContent: 'Updated from sub-topic.',
    remainingOverrides: ['squid_other@claude:session'],
    remainingSessionLookups: ['squid@claude', 'squid.sibling@claude', 'squid_other@claude'],
  });
});

test('a slow first memory fetch does not clobber a newer save (out-of-order response)', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: null, cwd: null },
  }));

  let savedContent = '';
  let getCallCount = 0;
  let releaseFirstGet;
  const firstGetHeld = new Promise(resolve => { releaseFirstGet = resolve; });

  await page.route('**/topics/squid/memory', async route => {
    if (route.request().method() === 'PUT') {
      savedContent = route.request().postDataJSON().content;
      await route.fulfill({
        json: { topic: 'squid', exists: true, content: savedContent, path: '~/.squid/context/topics/squid/memory.md' },
      });
      return;
    }
    getCallCount++;
    if (getCallCount === 1) {
      // Simulates the GET fired the moment the chip is created (before memory exists),
      // which stays in flight and only resolves — with stale, pre-save data — after a
      // save that happened in the meantime.
      await firstGetHeld;
      await route.fulfill({
        json: { topic: 'squid', exists: false, content: '', path: '~/.squid/context/topics/squid/memory.md' },
      });
      return;
    }
    await route.fulfill({
      json: { topic: 'squid', exists: !!savedContent, content: savedContent, path: '~/.squid/context/topics/squid/memory.md' },
    });
  });

  await page.goto('/');
  const firstGetIssued = page.waitForRequest(req =>
    req.url().includes('/topics/squid/memory') && req.method() === 'GET');
  // Typing "#squid@claude " promotes the chip, which fires the (held) memory GET above.
  await page.fill('#input', '#squid@claude ');
  await firstGetIssued;

  // Add memory content and save while the first GET is still pending.
  await page.click('#pin-btn');
  await page.locator('[data-memory-add]').click();
  await expect(page.locator('#memory-modal.open')).toBeVisible();
  await page.fill('#memory-editor', 'Fresh memory content.');
  await page.click('#memory-save');
  await expect(page.locator('#memory-save')).toHaveText('Saved');
  await page.click('#memory-modal-close');

  // Now let the stale first GET resolve with its old (pre-save) snapshot.
  releaseFirstGet();
  await page.waitForTimeout(200);

  await page.click('#pin-btn');
  await expect(page.locator('.memory-item-preview')).toContainText('Fresh memory content.');
  await expect(page.locator('[data-memory-select]')).toBeChecked();
});

test('active session skips topic memory by default', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'claude' });
  await page.route('**/topics/squid/memory', r => r.fulfill({
    json: {
      topic: 'squid', exists: true, content: MEMORY_WITH_SKIP, path: '~/.squid/context/topics/squid/memory.md',
      squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
    },
  }));
  await page.route('**/topics/squid/session?agent=claude', r => r.fulfill({
    json: { session_id: 'active-session', cwd: '/tmp/squid' },
  }));

  let capturedBody = null;
  await page.route('**/chat', async route => {
    capturedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { data: 'session response' }, DONE),
    });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  expect(capturedBody?.include_topic_memory).toBeUndefined();
  await expect(page.locator('#pin-count')).toHaveText('1');
  await page.click('#pin-btn');
  await expect(page.locator('[data-memory-select]')).not.toBeChecked();
});
