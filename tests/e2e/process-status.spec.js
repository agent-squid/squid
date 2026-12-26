const { test, expect } = require('@playwright/test');

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  'X-Accel-Buffering': 'no',
};

async function mockBackend(page) {
  await page.route('**/health', r => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/history**', r => r.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/quota**', r => r.fulfill({ json: {} }));
  await page.route('**/queue', r => r.fulfill({ json: [] }));
  await page.route('**/topics', r => r.fulfill({ json: [] }));
  await page.route('**/topics/*/memory', r => r.fulfill({ json: {
    topic: 'default', exists: false, content: '', path: '',
    squid: { code_roots: [], code_roots_skipped: true, code_roots_missing: false },
  }}));
  await page.route('**/topics/**', r => r.fulfill({ json: [] }));
  await page.route('**/config/agents', r => r.fulfill({ json: [] }));
  await page.route('**/chat/*/status', r => r.fulfill({ json: { status: 'pending', content: '' } }));
  await page.route('**/processes', r => r.fulfill({ json: [] }));
}

function runningProcess() {
  return [{ msg_id: 42, topic: 'squid', agent: 'claude', prompt_preview: 'working', duration_s: 1 }];
}

test('realtime process and queue state replaces HTTP polling state', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('squid-realtime-v1-cursor', '50');
    const nativeSetInterval = window.setInterval.bind(window);
    const nativeClearInterval = window.clearInterval.bind(window);
    window.__threeSecondIntervals = new Set();
    window.setInterval = (callback, delay, ...args) => {
      const id = nativeSetInterval(callback, delay, ...args);
      if (delay === 3000) window.__threeSecondIntervals.add(id);
      return id;
    };
    window.clearInterval = id => {
      window.__threeSecondIntervals.delete(id);
      return nativeClearInterval(id);
    };
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      constructor() {
        window.__processSockets ||= [];
        window.__processSockets.push(this);
        window.__processSocket = this;
        this.didSnapshot = false;
        this.readyState = MockWebSocket.CONNECTING;
        if (window.__blockProcessSockets) {
          setTimeout(() => {
            this.readyState = 3;
            this.onclose?.();
          });
          return;
        }
        setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
          this.receive({ v: 1, type: 'hello', payload: { cursor: 0 } });
        });
      }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          setTimeout(() => {
            this.receive({ v: 1, type: 'subscribed', payload: {} });
            if (!this.didSnapshot) {
              this.didSnapshot = true;
              this.receive({ v: 1, type: 'snapshot', event_id: 1, payload: {
                cursor_reset: true, processes: runningProcessForBrowser(), queue: [], conversations: [],
              } });
            }
          });
        }
      }
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
      close() { this.readyState = 3; }
    }
    function runningProcessForBrowser() {
      return [{ msg_id: 42, topic: 'squid', agent: 'claude', prompt_preview: 'working', duration_s: 1 }];
    }
    window.WebSocket = MockWebSocket;
  });
  await mockBackend(page);
  await page.route('**/config/realtime', r => r.fulfill({ json: { transport: 'auto' } }));
  await page.goto('/');

  const tracker = page.locator('#proc-status');
  await expect(tracker).toHaveClass(/has-procs/);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('squid-realtime-v1-cursor'))).toBe('1');
  await tracker.click();
  await expect(page.locator('#proc-status-popup')).toContainText('#squid@claude');
  const runningTime = page.locator('#proc-status-popup tbody tr').first().locator('td').nth(2);
  const initialRunningTime = await runningTime.textContent();
  await expect.poll(() => runningTime.textContent(), { timeout: 5_000 }).not.toBe(initialRunningTime);
  await page.evaluate(() => {
    for (const socket of window.__processSockets) {
      socket.receive({ v: 1, type: 'process.changed', event_id: 2, payload: { processes: [] } });
      socket.receive({ v: 1, type: 'queue.changed', event_id: 3, payload: { queue: [
        { msg_id: 51, topic: 'other', agent: 'codex', prompt_preview: 'waiting', position: 1 },
      ] } });
    }
  });
  await expect.poll(() => page.evaluate(() => localStorage.getItem('squid-realtime-v1-cursor'))).toBe('3');
  await expect(page.locator('#proc-status-popup')).toContainText('#other@codex');

  await page.evaluate(() => {
    for (const socket of window.__processSockets) {
      socket.receive({ v: 1, type: 'queue.changed', event_id: 4, payload: { queue: [] } });
    }
  });
  await expect(tracker).not.toHaveClass(/has-procs/);
  await page.locator('#proc-popup-close').click();
  await expect.poll(() => page.evaluate(() => window.__threeSecondIntervals.size)).toBe(0);

  await page.route('**/processes', r => r.fulfill({ json: [
    { msg_id: 61, topic: 'fallback', agent: 'codex', prompt_preview: 'recovering', duration_s: 2 },
  ] }));
  await page.evaluate(() => {
    window.__blockProcessSockets = true;
    window.__processSocket.readyState = 3;
    window.__processSocket.onclose?.();
  });
  await tracker.click();
  await expect(page.locator('#proc-status-popup')).toContainText('#fallback@codex');
});

test('tracker discovers a process after refresh and clears when it finishes', async ({ page }) => {
  await mockBackend(page);
  let running = true;
  await page.route('**/processes', r => r.fulfill({ json: running ? runningProcess() : [] }));

  await page.goto('/');
  const tracker = page.locator('#proc-status');
  await expect(tracker).toHaveClass(/has-procs/);

  running = false;
  await expect(tracker).not.toHaveClass(/has-procs/, { timeout: 5_000 });
});

test('opening the tracker restarts polling until an external process finishes', async ({ page }) => {
  await mockBackend(page);
  let running = false;
  await page.route('**/processes', r => r.fulfill({ json: running ? runningProcess() : [] }));

  await page.goto('/');
  const tracker = page.locator('#proc-status');
  await expect(tracker).not.toHaveClass(/has-procs/);

  running = true;
  await tracker.click();
  await expect(tracker).toHaveClass(/has-procs/);

  running = false;
  await expect(tracker).not.toHaveClass(/has-procs/, { timeout: 5_000 });
});

test('status popup distinguishes quota readings from providers needing setup', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/health', r => r.fulfill({ json: {
    status: 'ok',
    providers: {
      anthropic: { label: 'Claude', gauge: { type: 'claude' }, gauge_authed: true },
      openai: { label: 'Codex', gauge: { type: 'codex' }, gauge_authed: true },
      deepseek: { label: 'DeepSeek', gauge: { type: 'deepseek' }, gauge_authed: false },
      qwen: { label: 'Qwen', gauge: { type: 'static' }, gauge_authed: false },
      local: { label: 'Local', gauge: { type: 'static' }, gauge_authed: true },
      bare: { label: 'Bare', gauge: { type: 'none' }, gauge_authed: null },
    },
  }}));
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'qwen-agent', harness: 'codex', provider: 'qwen' },
  ] }));
  await page.route('**/quota/provider/*', r => {
    const provider = r.request().url().split('/').pop();
    if (provider === 'local' || provider === 'qwen') {
      return r.fulfill({ json: { status: 'ok', text: 'Local', raw: null, used_percent: null } });
    }
    return r.fulfill({ json: { status: 'ok', raw: 42, used_percent: 42 } });
  });
  await page.route('**/processes', r => r.fulfill({ json: [] }));

  await page.goto('/');
  await page.locator('#proc-status').click();

  const rows = page.locator('#proc-status-popup .quota-status-row');
  await expect(rows).toHaveCount(5);
  await expect(rows).toContainText(['Claude', 'Codex', 'DeepSeek', 'Local', 'Qwen']);
  await expect(rows.filter({ hasText: 'Claude' })).toContainText('42%');
  await expect(rows.filter({ hasText: 'Codex' })).toContainText('42%');
  await expect(rows.filter({ hasText: 'DeepSeek' })).toContainText('setup');
  await expect(rows.filter({ hasText: 'Qwen' })).toContainText('setup');
  const localRow = rows.filter({
    has: page.locator('.quota-status-name').filter({ hasText: /^Local$/ }),
  });
  await expect(localRow).toContainText('Local');
  await expect(rows.filter({ hasText: 'Bare' })).toHaveCount(0);
});

test('status popup renders runtime quota snapshots under provider label only', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/health', r => r.fulfill({ json: {
    status: 'ok',
    providers: {
      anthropic: { label: 'Anthropic', gauge: { type: 'claude' }, gauge_authed: true },
    },
  }}));
  await page.route('**/quota/provider/*', r => {
    return r.fulfill({ json: { status: 'ok', raw: 17, used_percent: 17 } });
  });
  await page.route('**/processes', r => r.fulfill({ json: [] }));

  await page.goto('/');
  await page.evaluate(() => fetchQuotaForBackend('claudecode:anthropic'));
  await page.locator('#proc-status').click();

  const rows = page.locator('#proc-status-popup .quota-status-row');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(['Anthropic']);
  await expect(rows).toContainText(['17%']);
  await expect(page.locator('#proc-status-popup')).not.toContainText('Claude Code x Anthropic');
});

test('status popup omits DeepSeek budget title detail', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/health', r => r.fulfill({ json: {
    status: 'ok',
    providers: {
      deepseek: { label: 'DeepSeek', gauge: { type: 'deepseek' }, gauge_authed: true },
    },
  }}));
  await page.route('**/quota/provider/deepseek', r => {
    return r.fulfill({ json: {
      status: 'ok',
      text: '$8.00',
      raw: 8,
      used_percent: null,
      reset_at: null,
      title: 'DeepSeek · $2.00 spent of $10.00',
      max_budget: 10,
      max_budget_pct: 20,
      spent: 2,
    } });
  });
  await page.route('**/processes', r => r.fulfill({ json: [] }));

  await page.goto('/');
  await page.locator('#proc-status').click();

  const row = page.locator('#proc-status-popup .quota-status-row');
  await expect(row).toContainText('DeepSeek');
  await expect(row).toContainText('$8.00');
  await expect(row).toContainText('no reset');
  await expect(row).not.toContainText('spent');
  await expect(row).not.toContainText('$10.00');
});

test('fresh install status popup offers setup for unauthed default gauges', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/health', r => r.fulfill({ json: {
    status: 'ok',
    providers: {
      claude: { label: 'Claude', gauge: { type: 'claude' }, gauge_authed: false },
      codex: { label: 'Codex', gauge: { type: 'codex' }, gauge_authed: false },
      cursor: { label: 'Cursor', gauge: { type: 'cursor' }, gauge_authed: false },
      opencode: { label: 'OpenCode', gauge: { type: 'static', text: 'Free tier' }, gauge_authed: true },
      local: { label: 'Local', gauge: { type: 'none' }, gauge_authed: null },
    },
  }}));
  await page.route('**/processes', r => r.fulfill({ json: [] }));

  await page.goto('/');
  await page.locator('#proc-status').click();

  const rows = page.locator('#proc-status-popup .quota-status-row');
  await expect(rows).toHaveCount(4);
  await expect(rows).toContainText(['Claude', 'Codex', 'Cursor', 'OpenCode']);
  for (const provider of ['Claude', 'Codex', 'Cursor']) {
    await expect(rows.filter({ hasText: provider }).getByRole('button', { name: 'Set up usage' })).toBeVisible();
  }
  await expect(page.locator('#proc-status-popup')).toContainText('No active processes or queued prompts.');
});

test('status popup closes on Escape', async ({ page }) => {
  await mockBackend(page);
  await page.goto('/');

  const popup = page.locator('#proc-status-popup');
  await page.locator('#proc-status').click();
  await expect(popup).toHaveClass(/open/);

  await page.keyboard.press('Escape');
  await expect(popup).not.toHaveClass(/open/);
});

test('/status command opens the popup and survives a same-tick outside click (mobile ghost-click)', async ({ page }) => {
  await mockBackend(page);
  await page.goto('/');

  // Mobile browsers can fire a synthetic/ghost click on an unrelated element
  // in the same tick right after a virtual-keyboard-dismissing submit opens
  // the popup. Drive both actions inside one evaluate() so there's no
  // Playwright IPC delay between them, matching that real-world race.
  const result = await page.evaluate(() => {
    toggleProcPopup();
    const openedByCommand = procStatusPopup.classList.contains('open');
    document.querySelector('#topbar .text-logo').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return { openedByCommand, openAfterGhostClick: procStatusPopup.classList.contains('open') };
  });
  expect(result.openedByCommand).toBe(true);
  expect(result.openAfterGhostClick).toBe(true);

  // A real outside click well after opening still closes it normally.
  await page.waitForTimeout(350);
  await page.locator('#topbar .text-logo').click();
  await expect(page.locator('#proc-status-popup')).not.toHaveClass(/open/);
});

test('status popup formats idle live-session durations above a minute', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/processes', r => r.fulfill({ json: [
    { topic: 'squid', agent: 'claude', state: 'idle', prompt_preview: 'seconds', state_duration_s: 42 },
    { topic: 'squid', agent: 'codex', state: 'idle', prompt_preview: 'minutes', state_duration_s: 186 },
    { topic: 'squid', agent: 'qwen', state: 'idle', prompt_preview: 'hours', state_duration_s: 11160 },
    { topic: 'squid', agent: 'deepseek', state: 'idle', prompt_preview: 'days', state_duration_s: 267840 },
  ] }));

  await page.goto('/');
  await page.locator('#proc-status').click();

  const popup = page.locator('#proc-status-popup');
  await expect(popup).toContainText('42s');
  await expect(popup).toContainText('3.1m');
  await expect(popup).toContainText('3.1h');
  await expect(popup).toContainText('3.1d');
});

test('an empty pre-chat poll does not stop tracking the newly started process', async ({ page }) => {
  await mockBackend(page);
  let chatStarted = false;
  let processPollsAfterChat = 0;
  await page.route('**/processes', r => {
    if (chatStarted) processPollsAfterChat++;
    const visible = chatStarted && processPollsAfterChat > 0;
    return r.fulfill({ json: visible ? runningProcess() : [] });
  });

  let finishChat;
  await page.route('**/chat', async r => {
    chatStarted = true;
    await new Promise(resolve => { finishChat = resolve; });
    await r.fulfill({
      status: 200,
      headers: SSE_HEADERS,
      body: 'event: meta\ndata: {"agent":"claude","harness":"claudecode","provider":"anthropic","msg_id":42}\n\ndata: done\n\nevent: done\ndata:\n\n',
    });
  });

  await page.goto('/');
  await page.fill('#input', 'start work');
  await page.keyboard.press('Enter');
  await expect(page.locator('#proc-status')).toHaveClass(/has-procs/, { timeout: 5_000 });
  finishChat();
});

test('an older running poll cannot overwrite a newer completed state', async ({ page }) => {
  await mockBackend(page);
  let pollCount = 0;
  let releaseFirst;
  let markFirstRequested;
  const firstRequested = new Promise(resolve => { markFirstRequested = resolve; });
  let markSecondResolved;
  const secondResolved = new Promise(resolve => { markSecondResolved = resolve; });
  await page.route('**/processes', async r => {
    pollCount++;
    if (pollCount === 1) {
      markFirstRequested();
      await new Promise(resolve => { releaseFirst = resolve; });
      return r.fulfill({ json: runningProcess() });
    }
    markSecondResolved();
    return r.fulfill({ json: [] });
  });

  await page.goto('/');
  await firstRequested;
  await page.locator('#proc-status').click();
  await secondResolved;

  releaseFirst();
  await page.waitForTimeout(500);
  await expect(page.locator('#proc-status')).not.toHaveClass(/has-procs/);
});

// ── thinking bubble status behavior ──────────────────────────────────────────

function sse(...events) {
  return events.map(({ event, data }) => {
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    return event ? `event: ${event}\ndata: ${str}\n\n` : `data: ${str}\n\n`;
  }).join('');
}

const META  = { event: 'meta',  data: { agent: 'claude', harness: 'claudecode', provider: 'anthropic', msg_id: 1, adhoc: false } };
const STATS = { event: 'stats', data: { session_id: 'test-sid', input_tokens: 10, output_tokens: 5, adhoc: false, lookback: 0 } };
const DONE  = { event: 'done',  data: '' };

const THINKING = '.msg.assistant.msg-thinking';

test('thinking bubble shows status text while the response is pending', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META, { event: 'status', data: 'Working...' }),
  }));
  await page.goto('/');
  await page.fill('#input', 'test status');
  await page.keyboard.press('Enter');
  await expect(page.locator(THINKING)).toContainText('Working...');
});

test('completed streaming response exposes status through its trace', async ({ page }) => {
  await mockBackend(page);
  await page.goto('/');

  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(
      META,
      { event: 'status', data: 'Working...' },
      { event: 'status', data: 'Analyzing files' },
      { event: 'tool',   data: { name: 'Read', input_json: '{"file_path":"a.txt"}' } },
      { event: 'status', data: 'Complete' },
      { data: 'Response text' },
      STATS,
      DONE,
    ),
  }));

  await page.fill('#input', 'test status');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toContainText('Response text');
  await expect(page.locator(THINKING)).toHaveCount(0);
  await page.locator('.msg.assistant .user-ctx').click();
  await expect(page.locator('#ctx-popup .ctx-popup-trace-row')).toBeVisible();
});

test('thinking bubble is removed on done when no status text was streamed', async ({ page }) => {
  await mockBackend(page);
  await page.goto('/');

  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(
      META,
      { data: 'Plain response without status' },
      STATS,
      DONE,
    ),
  }));

  await page.fill('#input', 'plain');
  await page.keyboard.press('Enter');

  // Response bubble appears, thinking bubble should be gone
  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toBeVisible();
  await expect(page.locator(THINKING)).not.toBeAttached();
});

test('history item shows trace row when status_raw is present', async ({ page }) => {
  await mockBackend(page);
  // Return a completed item with status_raw in the history
  await page.route('**/history**', r => r.fulfill({
    json: {
      items: [{
        id: 50,
        role: 'assistant',
        topic: 'squid',
        agent: 'claude',
        content: 'The response content.',
        status: 'done',
        status_raw: 'Working...\nReading files\nDone',
        session_id: 'sess-1',
        timestamp: new Date().toISOString(),
        prompt: 'test prompt',
        adhoc: false,
      }],
      has_more: false,
    },
  }));

  await page.goto('/');

  await page.locator('.history-item .user-ctx').click();
  const traceRow = page.locator('#ctx-popup .ctx-popup-trace-row');
  await expect(traceRow).toBeVisible();
  await expect(traceRow).toContainText('trace');
});

test('history item hides trace row when status_raw only duplicates final response', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/history**', r => r.fulfill({
    json: {
      items: [{
        id: 51,
        role: 'assistant',
        topic: 'squid',
        agent: 'claude',
        content: 'The response content.',
        status: 'done',
        status_raw: 'The response content.The response content.',
        session_id: 'sess-1',
        timestamp: new Date().toISOString(),
        prompt: 'test prompt',
        adhoc: false,
      }],
      has_more: false,
    },
  }));

  await page.goto('/');

  await page.locator('.history-item .user-ctx').click();
  await expect(page.locator('#ctx-popup .ctx-popup-trace-row')).not.toBeAttached();
});

test('status recovery uses persisted status_raw in polling fallback', async ({ page }) => {
  await mockBackend(page);
  // SSE drops immediately after meta — no status events delivered via SSE.
  // The client must recover status exclusively from the DB poll response.
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META),
  }));

  // /chat/{id}/status returns pending with status_raw persisted by the server
  await page.route('**/chat/*/status', r => r.fulfill({
    json: {
      id: 1,
      role: 'assistant',
      topic: 'squid',
      agent: 'claude',
      content: 'Partial response',
      status: 'pending',
      status_raw: 'Working...\nReading files\nIn progress',
      session_id: 'sess-1',
    },
  }));

  await page.goto('/');
  await page.fill('#input', 'recovery test');
  await page.keyboard.press('Enter');

  // DB status_raw is recovered and shown; 'In progress' was never in the SSE stream
  const thinking = page.locator(THINKING);
  await expect(thinking).toContainText('In progress', { timeout: 5_000 });
  await expect(thinking).toContainText('Connection interrupted', { timeout: 5_000 });
});

test('done polling fallback exposes persisted status_raw through the trace', async ({ page }) => {
  await mockBackend(page);
  // SSE drops before any status events. The first poll already sees completion.
  await page.route('**/chat', r => r.fulfill({
    status: 200, headers: SSE_HEADERS,
    body: sse(META),
  }));

  await page.route('**/chat/*/status', r => r.fulfill({
    json: {
      id: 1,
      role: 'assistant',
      topic: 'squid',
      agent: 'claude',
      content: 'Recovered final response',
      status: 'done',
      status_raw: 'Working...\nReading files\nDone',
      session_id: 'sess-1',
    },
  }));

  await page.goto('/');
  await page.fill('#input', 'done recovery test');
  await page.keyboard.press('Enter');

  await expect(page.locator('.msg.assistant:not(.msg-thinking)')).toContainText('Recovered final response');
  await expect(page.locator(THINKING)).toHaveCount(0);
  await page.route('**/chat/*/events?*', r => r.fulfill({ body: '', headers: SSE_HEADERS }));
  await page.locator('.msg.assistant .user-ctx').click();
  await page.locator('#ctx-popup .ctx-popup-trace-row').click();
  await expect(page.locator('#msg-modal-body')).toContainText('Reading files');
});

for (const view of ['Status', 'Flows']) {
  test(`clicking a running row in ${view} jumps to its thinking bubble`, async ({ page }) => {
    await mockBackend(page);
    // Chat stream stays open (status event only, no 'done') so the thinking
    // bubble for msg_id 1 remains live in the DOM while we poll /processes.
    await page.route('**/chat', r => r.fulfill({
      status: 200, headers: SSE_HEADERS,
      body: sse(META, { event: 'status', data: 'Working...' }),
    }));
    await page.route('**/processes', r => r.fulfill({ json: [
      { msg_id: 1, topic: 'squid', agent: 'claude', prompt_preview: 'working', duration_s: 1 },
    ] }));

    await page.route('**/flow-status', r => r.fulfill({ json: {
      flows: [{ route: '#squid@claude>@review', parent_id: 88, jump_msg_id: 1,
        state: 'running', completed_steps: 1, total_steps: 2 }],
      routes: [], schedules: [], continuations: [],
    } }));
    await page.goto('/');
    await page.fill('#input', 'jump test');
    await page.keyboard.press('Enter');

    const thinking = page.locator(THINKING);
    await expect(thinking).toBeVisible();

    // Push the bubble far below the fold so a jump is actually needed.
    await page.evaluate(() => {
      const pad = document.createElement('div');
      pad.style.height = '4000px';
      document.getElementById('messages').prepend(pad);
      document.getElementById('messages').scrollTop = 0;
    });

    await page.locator('#proc-status').click();
    if (view === 'Flows') {
      await page.locator('#proc-status-popup [data-proc-view="flows"]').click();
      await expect(page.locator('#proc-status-popup .proc-flow-link')).toHaveAttribute('data-msgid', '1');
    }
    const row = page.locator('#proc-status-popup tr[data-jump-msgid="1"]');
    await expect(row).toBeVisible();
    await row.click();

    await expect(page.locator('#proc-status-popup')).not.toHaveClass(/open/);
    await expect(thinking).toHaveClass(/msg-jump-highlight/);
    await expect(thinking).toBeInViewport();
  });
}

test('Flows shows active sequences while Status keeps their live turns', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/processes', r => r.fulfill({ json: runningProcess() }));
  const schedule = {
    parent_id: 42, topic: 'squid', agent: 'claude', run_at: Date.now() / 1000 - 60,
    state: 'running', current_step: 1, total_steps: 2, prompt_preview: 'First check',
  };
  await page.route('**/flow-status', r => r.fulfill({ json: {
    flows: [{ route: '#squid@claude>@review', state: 'running', completed_steps: 1, total_steps: 2 }],
    routes: [{ route: '#squid@review>@test', state: 'waiting', completed_steps: 0, total_steps: 2 }],
    schedules: [schedule],
    continuations: [{
      parent_id: 43, topic: 'squid', agent: 'test', state: 'eligible', current_step: 1, total_steps: 1,
    }],
  } }));
  await page.route('**/history/around?**', r => r.fulfill({ json: { found: false } }));
  await page.goto('/');
  const tracker = page.locator('#proc-status');
  const popup = page.locator('#proc-status-popup');
  await tracker.click();
  await expect(popup.getByRole('button', { name: 'Status', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(popup).toContainText('working');
  const columnWidths = () => popup.locator('table').first().locator('th').evaluateAll(
    cells => cells.slice(0, 2).map(cell => cell.getBoundingClientRect().width)
  );
  const statusColumns = await columnWidths();
  expect(statusColumns[1]).toBeGreaterThan(statusColumns[0]);
  const statusWidth = (await popup.boundingBox()).width;
  await popup.getByRole('button', { name: 'Flows', exact: true }).click();
  await expect(popup).toContainText('Squid Flows');
  await expect(popup).toContainText('Agent routes');
  expect((await popup.boundingBox()).width).toBe(statusWidth);
  expect(await columnWidths()).toEqual(statusColumns);
  await expect(popup.getByRole('img', { name: 'Waiting for parent' })).toBeVisible();
  await expect(popup).toContainText('Continuations');
  await expect(tracker).toHaveClass(/has-procs/);
  const scheduled = popup.getByRole('row').filter({ hasText: 'First check' });
  await expect(scheduled).toContainText('1/2');
  await expect(scheduled.getByRole('img', { name: 'Running' }).locator('.proc-dot')).toBeVisible();
  await expect(scheduled).toContainText(await page.evaluate(at => new Date(at * 1000).toLocaleString(), schedule.run_at));
  await scheduled.locator('.proc-flow-link').focus();
  Object.assign(schedule, { state: 'eligible', current_step: 2, jump_msg_id: 57, prompt_preview: 'Second check' });
  const successor = popup.getByRole('row').filter({ hasText: 'Second check' });
  await expect(successor).toContainText('2/2');
  await expect(successor.locator('.proc-flow-link')).toBeFocused();
  await expect(successor.getByRole('img', { name: 'Waiting to start' })).toBeVisible();
  await expect(successor.getByRole('button')).toHaveAttribute('data-msgid', '57');
  await expect(popup.getByText('Scheduled tasks', { exact: true })).toHaveCount(1);
  await expect(scheduled).toHaveCount(0);
  await popup.getByRole('button', { name: 'Status', exact: true }).click();
  await expect(popup).toContainText('working');
  await popup.getByRole('button', { name: 'Flows', exact: true }).click();
  const jump = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === '/history/around' && url.searchParams.get('msg_id') === '57';
  });
  await successor.getByRole('button').click();
  await jump;
  await expect(popup).toBeHidden();
});

test('/flows opens and toggles the Flows tab', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/flow-status', r => r.fulfill({ json: {
    flows: [], routes: [], schedules: [], continuations: [],
  } }));
  await page.goto('/');
  const popup = page.locator('#proc-status-popup');
  const submit = async command => {
    await page.fill('#input', command);
    await page.keyboard.press('Enter');
  };

  await submit('/flows');
  await expect(popup.getByRole('button', { name: 'Flows' })).toHaveAttribute('aria-pressed', 'true');
  await expect(popup).toContainText('No active flows.');
  await submit('/flows');
  await expect(popup).toBeHidden();

  await submit('/status');
  await expect(popup.getByRole('button', { name: 'Status' })).toHaveAttribute('aria-pressed', 'true');
  await submit('/flows');
  await expect(popup.getByRole('button', { name: 'Flows' })).toHaveAttribute('aria-pressed', 'true');
  await submit('/status');
  await expect(popup.getByRole('button', { name: 'Status' })).toHaveAttribute('aria-pressed', 'true');
});

test('Flows excludes stopped history even when the last 30 outcomes are failures', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/flow-status', r => r.fulfill({ json: {
    flows: [], routes: [], schedules: [], continuations: [],
    attention: Array.from({ length: 30 }, (_, i) => ({
      id: String(i), parent_id: i + 1, state: ['blocked', 'failed', 'ambiguous'][i % 3],
      topic: 'squid', agent: 'codex', current_step: 2, total_steps: 3,
    })),
  } }));
  await page.goto('/');
  await page.locator('#proc-status').click();
  const popup = page.locator('#proc-status-popup');
  await popup.locator('[data-proc-view="flows"]').click();
  await expect(popup).toContainText('No active flows.');
  await expect(popup.locator('tr')).toHaveCount(0);
  await expect(popup).not.toContainText('Needs attention');
});

test('pending continuation cancellation uses the themed confirmation', async ({ page }) => {
  await mockBackend(page);
  let cancelled = false;
  await page.route('**/flow-status', r => r.fulfill({ json: {
    flows: [], routes: [], schedules: [],
    continuations: cancelled ? [] : [{ id: 'pending', parent_id: 42, topic: 'squid',
      agent: 'codex', state: 'eligible', current_step: 2, total_steps: 3 }],
  } }));
  await page.route('**/flow-status/pending/cancel', r => {
    cancelled = r.request().method() === 'POST' && r.request().headers()['x-squid-action'] === 'cancel';
    return r.fulfill({ json: { ok: cancelled } });
  });
  await page.goto('/');
  await page.fill('#input', '/flows');
  await page.press('#input', 'Enter');
  const popup = page.locator('#proc-status-popup');
  await popup.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('#restart-modal-confirm')).toHaveText('Cancel steps');
  expect(cancelled).toBe(false);
  await page.locator('#restart-modal-confirm').click();
  await expect.poll(() => cancelled).toBe(true);
});

test('a failed refresh keeps active flows until a successful update', async ({ page }) => {
  await mockBackend(page);
  let offline = false;
  const status = {
    flows: [], routes: [], schedules: [], continuations: [{ id: 'abc', parent_id: 42, topic: 'squid', agent: 'codex',
      state: 'running', current_step: 2, total_steps: 3 }],
  };
  await page.route('**/flow-status', r => r.fulfill(offline ? { status: 503 } : { json: status }));
  await page.goto('/');
  await page.locator('#proc-status').click();
  const popup = page.locator('#proc-status-popup');
  await popup.locator('[data-proc-view="flows"]').click();
  const badge = popup.locator('.proc-flow-link');
  await expect(badge).toBeVisible();
  offline = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(popup).toContainText('Showing last known status');
  await expect(badge).toBeVisible();
  await badge.focus();
  offline = false;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(popup).not.toContainText('Showing last known status');
  await expect(badge).toBeFocused();
  status.continuations = [];
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(badge).toBeHidden();
});

test('Flows shows the live status dot, prompt, progress and confirmed Stop on mobile', async ({ page }) => {
  await mockBackend(page);
  await page.setViewportSize({ width: 390, height: 820 });
  let stopped = false;
  await page.route('**/flow-status', r => r.fulfill({ json: {
    routes: [], schedules: [], continuations: [], flows: stopped ? [] : [{
      flow_run_id: 'run1', can_stop: true, parent_id: 42, route: '#squid@cope',
      prompt_preview: 'Review before publish', state: 'running', completed_steps: 1, total_steps: 3,
    }],
  } }));
  await page.route('**/chat/flow/run1/stop', r => {
    stopped = r.request().method() === 'POST';
    return r.fulfill({ json: { status: 'cancelled' } });
  });
  await page.goto('/');
  await page.locator('#proc-status').click();
  const popup = page.locator('#proc-status-popup');
  await popup.locator('[data-proc-view="flows"]').click();
  await expect(popup.locator('.proc-dot')).toBeVisible();
  await expect(popup.locator('.proc-queue-preview')).toContainText('Review before publish');
  await expect(popup).toContainText('2/3');
  await popup.getByRole('button', { name: 'Stop' }).click();
  expect(stopped).toBe(false);
  await page.locator('#restart-modal-confirm').click();
  await expect.poll(() => stopped).toBe(true);
});

test('long Status and Flow routes scroll independently on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 720 });
  await mockBackend(page);
  const topic = 'project'.repeat(20);
  const row = { ...runningProcess()[0], topic };
  await page.route('**/processes', r => r.fulfill({ json: [row] }));
  await page.route('**/flow-status', r => r.fulfill({ json: {
    flows: [{ ...row, parent_id: 42, state: 'running', current_step: 1, total_steps: 2, can_stop: true }],
    routes: [], schedules: [], continuations: [],
  } }));
  await page.goto('/');
  await page.locator('#proc-status').click();
  const popup = page.locator('#proc-status-popup');
  for (const view of ['Status', 'Flows']) {
    if (view === 'Flows') await popup.getByRole('button', { name: view }).click();
    const route = popup.locator('.proc-route-text').first();
    await expect(route).toHaveText(`#${topic}@claude`);
    expect(await route.evaluate(el => {
      el.scrollLeft = 60;
      return el.scrollLeft;
    })).toBe(60);
    expect(await popup.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    const stop = popup.locator('.proc-stop-btn').first();
    await expect(stop).toBeInViewport();
    expect(await stop.evaluate(btn =>
      btn.closest('table').getBoundingClientRect().right - btn.getBoundingClientRect().right
    )).toBeCloseTo(0, 0);
    const table = popup.locator('.proc-turn-table').first();
    await expect(table.locator('th:nth-child(3)')).toHaveCSS('text-align', 'right');
    await expect(table.locator('td:nth-child(3)').first()).toHaveCSS('text-align', 'right');
  }
});

test('queue snapshots update restored loop, continuation, Flow and Watch progress', async ({ page }) => {
  await mockBackend(page);
  const step = { topic: 'squid', agent: 'codex', state: 'running', current_step: 1, total_steps: 3 };
  await page.route('**/flow-status', r => r.fulfill({ json: {
    continuations: [
      { ...step, parent_id: 41, jump_msg_id: 41 },
      { ...step, parent_id: 42, jump_msg_id: 43 },
    ],
    flows: [{ ...step, flow_run_id: 9, jump_msg_id: 43, pending_msg_ids: [40, 43] }],
    routes: [], schedules: [],
  }}));
  await page.goto('/');
  await page.evaluate(async () => {
    await refreshFlowStatus();
    applyRealtimeProcessState([], [{ msg_id: 41, position: 2 }, { msg_id: 43, position: 1 }]);
    for (const id of [41, 42]) messages.append(makeWipBubble({ id, topic: 'squid', prompt: 'work' }));
    cachedWatchRows = [{ id: 'watch', topic: 'squid', target: 'target', latest_msg_id: 43, latest_run_state: 'running' }];
  });
  const labels = await page.evaluate(() => {
    const panel = document.createElement('div');
    panel.innerHTML = renderProcFlows() + renderProcActivity([], []);
    return [panel.querySelector('.proc-flow-table small').textContent, panel.querySelector('.proc-watch-job').textContent];
  });
  expect(labels).toEqual(['Running · Queued · #1', 'Queued · #1']);
  const loop = page.locator('.msg-thinking[data-msg-id="41"]');
  await expect(loop.locator('.thinking-queue')).toHaveText('Queued · #2');
  await expect(loop.locator('.thinking-live')).toBeHidden();
  await expect(loop.locator('.continuation-note')).toHaveText('1/3 · Queued · #2');
  await expect(page.locator('[data-msg-id="42"] .continuation-note')).toHaveText('1/3 · Queued · #1');
  await page.evaluate(() => applyRealtimeProcessState(null, [{ msg_id: 41, position: 1 }]));
  await expect(loop.locator('.continuation-note')).toHaveText('1/3 · Queued · #1');
  // Processing can arrive on the turn stream before the queue snapshot catches up.
  await loop.evaluate(async bubble => {
    const Original = window.EventSource;
    let stream;
    window.EventSource = class extends EventTarget {
      constructor() { super(); stream = this; }
      close() {}
    };
    try {
      await reconnectPendingItem({ id: 41, topic: 'squid' }, bubble, { forceSse: true });
      stream.dispatchEvent(new MessageEvent('processing', { data: '{"topic":"squid"}' }));
    } finally {
      window.EventSource = Original;
    }
  });
  await expect(loop.locator('.thinking-live')).toBeVisible();
  await expect(loop.locator('.thinking-live')).toContainText('processing');
  await expect(loop.locator('.thinking-queue')).toHaveCount(0);
  await expect(loop.locator('.continuation-note')).toHaveText('1/3 · Running');
});

test('remote schedule cancellation stays pending until the host responds', async ({ page }) => {
  await mockBackend(page);
  const item = { id: 'remote-42', parent_id: 42, topic: 'squid', agent: 'desk',
    state: 'eligible', current_step: 1, total_steps: 2, run_at: Date.now()/1000 + 3600 };
  await page.route('**/flow-status', r => r.fulfill({ json: {
    flows: [], routes: [], schedules: [item], continuations: [],
  } }));
  await page.route('**/flow-status/remote-42/cancel', r => {
    item.cancel_requested = 1;
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.fill('#input', '/flows');
  await page.press('#input', 'Enter');
  const popup = page.locator('#proc-status-popup');
  await popup.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('#restart-modal')).toContainText('before the first step starts');
  await page.locator('#restart-modal-confirm').click();
  await expect.poll(() => item.cancel_requested).toBe(1);
  await page.fill('#input', '/flows');
  await page.press('#input', 'Enter');
  await expect(popup).toContainText('Cancellation requested');
  await expect(popup.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
});
