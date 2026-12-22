/**
 * Stop command and click-to-kill contract tests.
 * Verifies scoped stop (topic / topic@agent / topic@agent!) and
 * per-process kill via the thinking bubble × button.
 */
const { test, expect } = require('@playwright/test');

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

const META = { event: 'meta', data: { agent: 'claude', backend: 'claude', msg_id: 42, adhoc: false } };
const DONE = { event: 'done', data: '' };

async function mockBackend(page, { topic = 'squid', agent = 'claude' } = {}) {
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
  await page.route('**/processes',     r => r.fulfill({ json: [] }));
}

// ── tests ─────────────────────────────────────────────────────────────────────

test('#topic /stop sends topic only — kills all agents', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/cmd', r => r.fulfill({ json: { ok: true, killed: 1 } }));

  let cmdBody = null;
  await page.route('**/cmd', async route => {
    cmdBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, killed: 1 } });
  });

  await page.goto('/');
  await page.fill('#input', '#squid /stop');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);

  expect(cmdBody.command).toBe('stop');
  expect(cmdBody.topic).toBe('squid');
  expect(cmdBody.agent).toBeFalsy();
  expect(cmdBody.adhoc == null || cmdBody.adhoc === false).toBeTruthy();
});

test('#topic@agent /stop sends agent — scoped to session processes', async ({ page }) => {
  await mockBackend(page);

  let cmdBody = null;
  await page.route('**/cmd', async route => {
    cmdBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, killed: 1 } });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude /stop');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);

  expect(cmdBody.command).toBe('stop');
  expect(cmdBody.topic).toBe('squid');
  expect(cmdBody.agent).toBe('claude');
  expect(cmdBody.adhoc).toBeFalsy();
});

test('#topic@agent! /stop sends agent + adhoc=true — LIFO kill of most recent adhoc', async ({ page }) => {
  await mockBackend(page);

  let cmdBody = null;
  await page.route('**/cmd', async route => {
    cmdBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, killed: 1 } });
  });

  await page.goto('/');
  await page.fill('#input', '#squid@claude! /stop');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);

  expect(cmdBody.command).toBe('stop');
  expect(cmdBody.topic).toBe('squid');
  expect(cmdBody.agent).toBe('claude');
  expect(cmdBody.adhoc).toBe(true);
});

test('consecutive #topic@agent! /stop walks LIFO — chip preserves adhoc flag', async ({ page }) => {
  await mockBackend(page);

  const cmdBodies = [];
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, killed: 1 } });
  });

  await page.goto('/');

  // First stop
  await page.fill('#input', '#squid@claude! /stop');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);

  // Second stop — chip should still have adhoc=true so this also targets adhoc
  await page.fill('#input', '/stop');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);

  expect(cmdBodies).toHaveLength(2);
  expect(cmdBodies[0].adhoc).toBe(true);
  expect(cmdBodies[1].adhoc).toBe(true);
});

test('#topic@agent! /clear preserves adhoc chip without sending adhoc to clear', async ({ page }) => {
  await mockBackend(page);

  const cmdBodies = [];
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    const body = cmdBodies[cmdBodies.length - 1];
    await route.fulfill({ json: body.command === 'clear' ? { ok: true, agent: 'claude' } : { ok: true, killed: 1 } });
  });

  await page.goto('/');

  await page.fill('#input', '#squid@claude! /clear');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);

  await page.fill('#input', '/stop');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);

  expect(cmdBodies).toHaveLength(2);
  expect(cmdBodies[0].command).toBe('clear');
  expect(cmdBodies[0].topic).toBe('squid');
  expect(cmdBodies[0].agent).toBe('claude');
  expect(cmdBodies[0].adhoc).toBeFalsy();
  expect(cmdBodies[1].command).toBe('stop');
  expect(cmdBodies[1].topic).toBe('squid');
  expect(cmdBodies[1].agent).toBe('claude');
  expect(cmdBodies[1].adhoc).toBe(true);
});

test('#topic@agent /clear shows known zero turn count on the chip', async ({ page }) => {
  await mockBackend(page, { topic: 'debug', agent: 'squid' });

  await page.route('**/cmd', async route => {
    const body = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, agent: body.agent } });
  });

  await page.goto('/');
  await page.fill('#input', '#debug@squid /clear');
  await page.keyboard.press('Enter');

  await expect(page.locator('#topic-chip')).toContainText('#debug@squid');
  await expect(page.locator('#topic-chip .chip-turn-count')).toHaveText('·0t');
});

test('/clear feedback is removed when history is filtered and unfiltered', async ({ page }) => {
  await mockBackend(page, { topic: 'squid', agent: 'codex' });
  await page.route('**/cmd', r => r.fulfill({ json: { ok: true, agent: 'codex' } }));

  await page.goto('/');

  for (let i = 0; i < 3; i++) {
    await page.fill('#input', '#squid@codex /clear');
    await page.keyboard.press('Enter');
    await expect(page.locator('.cmd-feedback').last()).toHaveText('#squid@codex — session cleared');
  }
  await expect(page.locator('.cmd-feedback')).toHaveCount(3);

  await page.fill('#input', '/f #squid@codex');
  await page.keyboard.press('Enter');
  await expect(page.locator('.cmd-feedback')).toHaveCount(0);

  await page.fill('#input', '/f reset');
  await page.keyboard.press('Enter');
  await expect(page.locator('.cmd-feedback')).toHaveCount(0);
});

test('#topic@missing-agent /clear leaves turn count unknown', async ({ page }) => {
  await mockBackend(page, { topic: 'debug', agent: 'codex' });

  await page.route('**/cmd', async route => {
    await route.fulfill({ status: 400, json: { ok: false, error: 'agent not found: squid' } });
  });
  await page.route('**/topics/debug/session?agent=squid', async route => {
    await route.fulfill({ status: 404, json: { error: 'agent not found: squid' } });
  });

  await page.goto('/');
  await page.fill('#input', '#debug@squid /clear');
  await page.keyboard.press('Enter');

  await expect(page.locator('#topic-chip')).toContainText('#debug@squid');
  await expect(page.locator('#topic-chip .chip-turn-count')).toHaveCount(0);
  await expect(page.locator('.cmd-feedback')).toContainText('clear failed: agent not found: squid');
});

test('/clear warns before stopping a running prompt and cancels cleanly', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/processes', r => r.fulfill({ json: [
    { msg_id: 854, topic: 'squid', agent: 'claude', adhoc: false, state: 'running' },
  ] }));

  const cmdBodies = [];
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, agent: 'claude' } });
  });
  await page.goto('/');
  await page.fill('#input', '#squid@claude /clear');
  await page.keyboard.press('Enter');
  await expect(page.locator('#restart-modal-copy')).toContainText('Clearing #squid@claude will stop');
  await page.locator('#restart-modal-cancel').click();

  expect(cmdBodies).toHaveLength(0);
  await expect(page.locator('.cmd-feedback')).toContainText('clear cancelled');
});

test('/clear warning can be accepted before sending clear command', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/processes', r => r.fulfill({ json: [
    { msg_id: 854, topic: 'squid', agent: 'claude', adhoc: false, state: 'running' },
  ] }));

  const cmdBodies = [];
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, agent: 'claude' } });
  });
  await page.goto('/');
  await page.fill('#input', '#squid@claude /clear');
  await page.keyboard.press('Enter');
  await expect(page.locator('#restart-modal-copy')).toContainText('Clearing #squid@claude will stop');
  await page.locator('#restart-modal-confirm').click();

  await expect.poll(() => cmdBodies.length).toBe(1);
  expect(cmdBodies[0]).toMatchObject({ command: 'clear', topic: 'squid', agent: 'claude' });
});

test('/restart warns when any prompt is running and cancels cleanly', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/processes', r => r.fulfill({ json: [
    { msg_id: 854, topic: 'other', agent: 'codex', adhoc: false, state: 'running', prompt_preview: 'working now' },
  ] }));

  const cmdBodies = [];
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/');
  await page.fill('#input', '/restart');
  await page.keyboard.press('Enter');
  await expect(page.locator('#restart-modal.open')).toBeVisible();
  await expect(page.locator('#restart-modal-processes')).toContainText('#other@codex');
  await expect(page.locator('#restart-modal-processes')).toContainText('working now');
  await page.locator('#restart-modal-cancel').click();

  expect(cmdBodies).toHaveLength(0);
  await expect(page.locator('.cmd-feedback')).toContainText('restart cancelled');
});

test('/restart warning can be accepted before sending restart command', async ({ page }) => {
  await mockBackend(page);
  await page.route('**/processes', r => r.fulfill({ json: [
    { msg_id: 854, topic: 'other', agent: 'codex', adhoc: false, state: 'running', prompt_preview: 'working now' },
  ] }));

  const cmdBodies = [];
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/');
  await page.fill('#input', '/restart');
  await page.keyboard.press('Enter');
  await expect(page.locator('#restart-modal.open')).toBeVisible();
  await page.locator('#restart-modal-confirm').click();
  await page.waitForTimeout(200);

  expect(cmdBodies).toHaveLength(1);
  expect(cmdBodies[0]).toMatchObject({ command: 'restart' });
});

test('kill button appears on thinking bubble and sends stop_msg with msg_id', async ({ page }) => {
  await mockBackend(page);

  let cmdBody = null;
  await page.route('**/cmd', async route => {
    cmdBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, killed: 1 } });
  });

  await page.goto('/');

  // Mock fetch at the JS level so we control a real ReadableStream — Playwright's
  // route.fulfill sends the full body at once, which closes the stream immediately
  // and lets freezeThinking hide the button before we can assert.
  await page.evaluate(() => {
    const orig = window.fetch;
    window.fetch = async (url, opts) => {
      if (url !== '/chat') return orig(url, opts);
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      writer.write(enc.encode(
        'event: meta\ndata: {"agent":"claude","backend":"claude","msg_id":42,"adhoc":false}\n\n'
      ));
      window._testSseWriter = writer; // kept open — freezeThinking never runs
      return new Response(readable, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      });
    };
  });

  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  // Kill button is shown after the meta event while stream stays open
  const killBtn = page.locator('.thinking-kill-btn');
  await expect(killBtn).toBeVisible({ timeout: 5000 });

  await killBtn.click();
  await page.waitForTimeout(300);

  expect(cmdBody?.command).toBe('stop_msg');
  expect(cmdBody?.msg_id).toBe(42);
  expect(cmdBody?.source).toBe('live_bubble_stop');
  await expect(page.locator('.msg-thinking .msg-error')).toHaveText('Cancelled.');

  // Close the held stream so the page can clean up
  await page.evaluate(() => window._testSseWriter?.close().catch(() => {}));
});

test('kill button cancel updates the chip turn count from the server-recorded turn', async ({ page }) => {
  // A cancelled turn that reached a session id still earns a session_turn_index
  // server-side (mark_assistant_cancelled) — the client must pick that up via
  // /chat/{id}/status after cancelling and reflect it on the chip, the same
  // way a clean completion does.
  await mockBackend(page);

  await page.route('**/cmd', r => r.fulfill({ json: { ok: true, killed: 1 } }));
  await page.route('**/chat/42/status', r => r.fulfill({ json: {
    status: 'cancelled', content: 'Cancelled', agent: 'claude',
    session_id: 'sess-1', session_turn_count: 1,
  } }));

  await page.goto('/');

  await page.evaluate(() => {
    const orig = window.fetch;
    window.fetch = async (url, opts) => {
      if (url !== '/chat') return orig(url, opts);
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      writer.write(enc.encode(
        'event: meta\ndata: {"agent":"claude","backend":"claude","msg_id":42,"adhoc":false}\n\n'
      ));
      window._testSseWriter = writer; // kept open — freezeThinking never runs
      return new Response(readable, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      });
    };
  });

  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');

  const killBtn = page.locator('.thinking-kill-btn');
  await expect(killBtn).toBeVisible({ timeout: 5000 });
  await killBtn.click();

  await expect(page.locator('.msg-thinking .msg-error')).toHaveText('Cancelled.');
  await expect(page.locator('#topic-chip .chip-turn-count')).toHaveText('·1t');

  await page.evaluate(() => window._testSseWriter?.close().catch(() => {}));
});

test('queued prompt kill leaves dequeued label', async ({ page }) => {
  await mockBackend(page);

  let cmdBody = null;
  await page.route('**/cmd', async route => {
    cmdBody = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true, drained: 1 } });
  });

  await page.goto('/');
  await page.evaluate(() => {
    const orig = window.fetch;
    window.fetch = async (url, opts) => {
      if (!url.includes('/chat')) return orig(url, opts);
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      writer.write(enc.encode(
        'event: queued\ndata: {"topic":"squid","position":1}\n\n'
      ));
      window._testSseWriter = writer;
      return new Response(readable, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      });
    };
  });

  await page.fill('#input', '#squid@claude wait behind current work');
  await page.keyboard.press('Enter');

  const killBtn = page.locator('.thinking-kill-btn');
  await expect(killBtn).toBeVisible({ timeout: 5000 });
  await killBtn.click();

  expect(cmdBody).toMatchObject({ command: 'deq', topic: 'squid', pos: 1, source: 'live_bubble_dequeue' });
  await expect(page.locator('.msg-thinking')).toContainText('Dequeued.');

  await page.evaluate(() => window._testSseWriter?.close().catch(() => {}));
});

async function startEditableTurn(page, queued = false) {
  await mockBackend(page);
  await page.goto('/');
  await page.evaluate(queued => {
    const orig = window.fetch;
    window.fetch = async (url, opts) => {
      if (url !== '/chat') return orig(url, opts);
      if (window.editStream) {
        window.resubmitted = JSON.parse(opts.body);
        return new Response('event: done\ndata: {}\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      }
      const stream = new ReadableStream({
        start(controller) {
          window.editStream = controller;
          const meta = 'event: meta\ndata: {"agent":"claude","msg_id":42,"adhoc":false}\n\n';
          const queue = 'event: queued\ndata: {"topic":"squid","position":2}\n\n';
          controller.enqueue(new TextEncoder().encode(meta + (queued ? queue : '')));
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    };
  }, queued);
  await page.fill('#input', '#squid@claude hello');
  await page.keyboard.press('Enter');
  await expect(page.locator('.thinking-edit-btn')).toBeVisible();
}

test('edit running prompt waits for cancellation and keeps the current draft', async ({ page }) => {
  await startEditableTurn(page);
  await page.route('**/cmd', route => route.fulfill({ json: { ok: true } }));
  await page.route('**/chat/42/status', route => route.fulfill({ json: { status: 'cancelled' } }));
  await page.fill('#input', 'another draft');
  await page.locator('.thinking-edit-btn').click();
  await expect(page.locator('#input')).toHaveValue('hello');
  await expect(page.locator('#input')).toBeFocused();
  await expect(page.locator('#topic-chip')).toContainText('#squid@claude');
  await expect(page.locator('.msg-thinking, .msg.user')).toHaveCount(0);
  expect(await page.evaluate(() => getStashedPrompts().some(p => p.includes('another draft')))).toBe(true);
});

test('edit queued prompt cancels it and allows resubmission on a different route', async ({ page }) => {
  await startEditableTurn(page, true);
  const commands = [];
  await page.route('**/cmd', route => {
    commands.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, drained: 1 } });
  });
  await page.route('**/chat/42/status', r => r.fulfill({ json: { status: 'cancelled' } }));
  await page.fill('#input', 'another draft');
  await page.locator('.thinking-edit-btn').click();
  await expect(page.locator('#input')).toHaveValue('hello');
  await expect(page.locator('#topic-chip')).toContainText('#squid@claude');
  await expect(page.locator('.msg-thinking, .msg.user')).toHaveCount(0);
  expect(commands).toEqual([expect.objectContaining({ command: 'stop_msg', msg_id: 42, topic: 'squid' })]);
  expect(await page.evaluate(() => liveQueuedTurnHandlers.has(42))).toBe(false);
  expect(await page.evaluate(() => getStashedPrompts().some(p => p.includes('another draft')))).toBe(true);

  await page.locator('#input').evaluate(el => el.setSelectionRange(0, 0));
  await page.keyboard.press('Backspace');
  await expect(page.locator('#input')).toHaveValue('#squid@claude hello');
  await page.fill('#input', '#other@claude revised');
  await page.locator('#send-btn').click();
  await expect.poll(() => page.evaluate(() => window.resubmitted)).toMatchObject({
    topic: 'other', agent: 'claude', message: 'revised',
  });
});

test('edit leaves the draft alone if completion wins the cancellation race', async ({ page }) => {
  await startEditableTurn(page);
  await page.route('**/cmd', route => route.fulfill({ json: { ok: true } }));
  await page.route('**/chat/42/status', route => route.fulfill({ json: { status: 'done' } }));
  await page.fill('#input', 'unsent');
  await page.locator('.thinking-edit-btn').click();
  await expect(page.locator('.cancel-error')).toContainText('Cancellation was not confirmed');
  await expect(page.locator('#input')).toHaveValue('unsent');
  await expect(page.locator('.msg.user')).toContainText('hello');
});

test('edit cancellation timeout unlocks the composer and preserves the draft', async ({ page }) => {
  await mockBackend(page);
  const item = { id: 42, status: 'pending', topic: 'squid', agent: 'claude', prompt: 'check files',
    timestamp: new Date().toISOString() };
  await page.route('**/history**', r => r.fulfill({ json: { items: [item], has_more: false } }));
  await page.route('**/chat/42/status', r => r.fulfill({ json: item }));
  await page.goto('/');
  await page.fill('#input', 'unsent');
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (url, opts) => {
      if (url !== '/cmd') return original(url, opts);
      return new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
      });
    };
  });
  await page.locator('.thinking-edit-btn').click();
  await expect(page.locator('.cancel-error')).toContainText('Edit timed out', { timeout: 15000 });
  await expect(page.locator('.thinking-edit-btn')).toBeEnabled();
  await expect(page.locator('.thinking-kill-btn')).toBeEnabled();
  await expect(page.locator('#input')).toHaveValue('unsent');
  expect(await page.evaluate(() => startingPromptEdit)).toBe(false);
});

test('edit recovered prompt restores attachments and hides only that cancellation after reload', async ({ page }) => {
  await mockBackend(page);
  const item = { id: 42, status: 'pending', topic: 'squid', agent: 'claude', prompt: 'check files',
    prompt_context: JSON.stringify({ attached_paths: ['/tmp/example.txt'] }), timestamp: new Date().toISOString() };
  await page.route('**/queue', r => r.fulfill({ json: [] }));
  await page.route('**/history**', r => r.fulfill({ json: { items: [item,
    { ...item, id: 41, status: 'cancelled', prompt: 'other prompt', content: 'Cancelled' }], has_more: false } }));
  await page.route('**/cmd', r => {
    item.status = 'cancelled';
    item.content = 'Cancelled';
    return r.fulfill({ json: { ok: true } });
  });
  await page.route('**/chat/42/status', r => r.fulfill({ json: item }));
  await page.goto('/');
  await page.locator('.thinking-edit-btn').click();
  await expect(page.locator('#input')).toHaveValue('check files');
  expect(await page.evaluate(() => getAttachedFiles('squid'))).toContainEqual(
    expect.objectContaining({ path: '/tmp/example.txt', selected: true }));
  await page.reload();
  await expect(page.locator('.assistant[data-msg-id="41"]')).toBeVisible();
  await expect(page.locator('.assistant[data-msg-id="42"]')).toHaveCount(0);
});

test('recovered continuations, loops and Flow turns keep Stop without Edit', async ({ page }) => {
  await mockBackend(page);
  const items = [{ prompt_source: 'continuation' }, { loop_passes: 3 }, { flow_run_id: 'flow' },
    { prompt_source: 'workflow' }, { flow_route: '#squid@claude' }].map((fields, i) => ({
    id: 42 + i, topic: 'squid', status: 'pending', prompt: 'check files',
    timestamp: new Date().toISOString(), ...fields,
  }));
  await page.route('**/history**', r => r.fulfill({ json: { items, has_more: false } }));
  await page.goto('/');
  await expect(page.locator('.thinking-kill-btn')).toHaveCount(items.length);
  await expect(page.locator('.thinking-edit-btn')).toHaveCount(0);
});

test('worktree promotion hides Edit only on the syncing turn and leaves Stop available', async ({ page }) => {
  await startEditableTurn(page);
  const pending = { name: 'GitDiff', worktree_status: 'pending', worktree_repo: '/tmp/worktree' };
  await page.evaluate(tool => {
    messages.append(makeWipBubble({ id: 43, topic: 'squid', prompt: 'another turn' }));
    messages.append(makeWipBubble({ id: 44, topic: 'squid', prompt: 'recovered', context: JSON.stringify([tool]) }));
    window.editStream.enqueue(new TextEncoder().encode('event: tool\ndata: ' + JSON.stringify(tool) + '\n\n'));
  }, pending);
  const turn = id => page.locator('.msg-thinking[data-msg-id="' + id + '"]');
  await expect(turn(42).locator('.thinking-edit-btn')).toBeHidden();
  await expect(turn(42).locator('.thinking-kill-btn')).toBeVisible();
  await expect(turn(43).locator('.thinking-edit-btn')).toBeVisible();
  await expect(turn(44).locator('.thinking-edit-btn')).toBeHidden();
});

test('prompt pencil aligns with context and Stop at phone and desktop widths', async ({ page }) => {
  await startEditableTurn(page);
  const header = page.locator('.msg-thinking .response-header');
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const [ctx, pencil, stop] = await Promise.all(['.user-ctx', '.thinking-edit-btn svg', '.thinking-kill-btn']
      .map(selector => header.locator(selector).boundingBox()));
    const center = box => box.y + box.height / 2;
    expect(Math.abs(center(pencil) - center(ctx))).toBeLessThan(1);
    expect(Math.abs(center(pencil) - center(stop))).toBeLessThan(1);
    expect(pencil.x - ctx.x - ctx.width).toBeGreaterThan(4);
    const edit = await header.locator('.thinking-edit-btn').boundingBox();
    const gap = stop.x - edit.x - edit.width;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(2);
    expect(stop.x + stop.width).toBeLessThanOrEqual(width);
  }
});
