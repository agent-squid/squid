const { test, expect } = require('@playwright/test');

test.use({ serviceWorkers: 'block' });

async function mockShell(page, providers = {}) {
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      harnesses: [{ id: 'claudecode', installed: true, default_provider: 'anthropic', compatible_providers: ['anthropic'] }],
      providers: {
        anthropic: { label: 'Claude', gauge: { type: 'claude' }, gauge_authed: true },
        ...providers,
      },
    },
  }));
  await page.route('**/config/agents', route => route.fulfill({ json: [] }));
  await page.route('**/topics', route => route.fulfill({ json: [] }));
  await page.route('**/history**', route => route.fulfill({
    json: { items: [], has_more: false },
  }));
  await page.route('**/queue', route => route.fulfill({ json: [] }));
  await page.route('**/processes', route => route.fulfill({ json: [] }));
  await page.route('**/topics/**', route => route.fulfill({ json: {} }));
}

test('topbar quota gauge keeps its neutral original treatment', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 42, used_percent: 42 },
  }));

  await page.goto('/');

  await expect(page.getByRole('button', { name: 'Status' })).toBeVisible();
  await expect(page.locator('#quota-display')).toBeVisible();
  await expect(page.locator('#quota-display')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(page.locator('#quota-display svg')).toHaveCount(2);
  await page.locator('#quota-display').click();
  await expect(page.locator('#quota-creds-popup')).toHaveClass(/open/);
});

test('mobile Codex errors share the compact meter and retry guide', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockShell(page);
  let error = 'Provider sign-in is in progress';
  await page.route('**/quota/provider/openai_pers', route => route.fulfill({ status: 401, json: { error } }));
  let unavailable = true;
  await page.route('**/quota/provider/openai_pers?fresh=1', route => unavailable
    ? route.fulfill({ status: 502, json: {} })
    : route.fulfill({ json: { status: 'ok', raw: 18, used_percent: 18 } }));
  await page.goto('/');
  await page.evaluate(async () => {
    await bootBannerSettled;
    _providerMetadata.openai_pers = {
      label: 'OpenAI Personal', gauge: { type: 'codex' }, dedicated_login: true,
    };
    setVisibleQuotaBackend('openai_pers');
    await fetchQuotaForBackend('openai_pers');
  });
  const meter = page.getByRole('button', { name: 'OpenAI Personal usage settings' });
  await expect(meter.locator('#codex-5h-pct')).toHaveText('!');
  await expect(meter.locator('#codex-quota-label')).toBeEmpty();
  await expect(meter.locator('.quota-7d-group')).toBeHidden();
  await meter.click();
  await expect(page.locator('#codex-creds-popup')).toBeHidden();
  await expect(page.locator('#quota-creds-popup')).toContainText('OpenAI Personal usage');
  await expect(page.locator('#claude-meter-message')).toHaveText(error);
  await expect(page.locator('#claude-meter-action')).toBeHidden();
  error = 'Provider is signed out';
  await page.evaluate(() => fetchQuotaForBackend('openai_pers'));
  await expect(page.getByRole('button', { name: 'Sign in to Codex', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry meter' }).click();
  await expect(page.locator('#claude-meter-message')).toContainText('temporarily unavailable');
  await expect(page.locator('#claude-meter-action')).toBeHidden();
  await page.evaluate(() => setVisibleQuotaBackend('anthropic'));
  await expect(page.locator('#quota-creds-popup')).toBeHidden();
  await page.evaluate(() => setVisibleQuotaBackend('openai_pers'));
  await meter.click();
  unavailable = false;
  await page.getByRole('button', { name: 'Retry meter' }).click();
  await expect(page.locator('#codex-5h-pct')).toHaveText('18');
  await expect(page.locator('#codex-quota-display .quota-7d-group')).toBeVisible();
  await expect(meter).toHaveCount(0);
});

test('host Codex meter keeps setup available and clears stale recovery actions', async ({ page }) => {
  await mockShell(page);
  await page.goto('/');
  await page.evaluate(async () => {
    await bootBannerSettled;
    _providerMetadata.host = { label: 'Host', gauge: { type: 'codex' } };
    setVisibleQuotaBackend('host');
    showQuotaError('host', 'Credentials expired', { authRequired: true });
  });
  const meter = page.locator('#codex-quota-display');
  await meter.press('Enter');
  await page.getByRole('button', { name: 'Usage settings', exact: true }).click();
  await expect(page.locator('#codex-creds-popup')).toBeVisible();
  await meter.click();
  await expect(page.locator('#codex-creds-popup')).toBeHidden();
  await page.evaluate(() => renderQuotaLoaded('host', { pct: 25 }));
  await expect(page.locator('#claude-meter-message')).toHaveText('Usage is connected.');
  await expect(page.locator('#claude-meter-action')).toBeHidden();
  await expect(page.locator('#claude-meter-retry')).toBeHidden();
});

test('dedicated Claude meter guides Keychain recovery and retries without starting login', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockShell(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'sse' } }));
  let usageError = 'Provider is signed out';
  await page.route('**/quota/provider/anthropic_pers*', route => usageError
    ? route.fulfill({ status: usageError === 'Temporary outage' ? 502 : 401, json: { error: usageError, code: usageError === 'Provider credentials unavailable' ? 'keychain_interaction_required' : undefined } })
    : route.fulfill({ json: { status: 'ok', raw: 42, used_percent: 42 } }));
  let finishAccountLookup;
  const accountLookup = new Promise(resolve => { finishAccountLookup = resolve; });
  let accountRequests = 0;
  await page.route('**/quota/provider/anthropic_pers/account', async route => {
    accountRequests++;
    await accountLookup;
    await route.fulfill({
      json: { email: 'personal@example.com', organization: 'Personal', org_id: 'personal-org' },
    });
  });
  let allowUnlock = false;
  let authRequests = 0;
  await page.route('**/config/creds/capabilities', route => route.fulfill({ json: { keychain_unlock: allowUnlock } }));
  await page.route('**/auth/session', route => {
    authRequests++;
    expect(route.request().postDataJSON()).toMatchObject({ mode: 'unlock', harness: 'keychain' });
    return route.fulfill({ json: { id: 'unlock-test', command: 'security unlock-keychain' } });
  });
  await page.route('**/auth/session/unlock-test/events', route => {
    usageError = 'Temporary outage';
    return route.fulfill({ contentType: 'text/event-stream', body: 'event: exit\ndata: 0\n\n' });
  });

  await page.goto('/');
  await page.evaluate(async () => {
    await bootBannerSettled;
    _providerMetadata.anthropic_pers = {
      label: 'Anthropic Personal', gauge: { type: 'claude' }, dedicated_login: true,
    };
    setVisibleQuotaBackend('anthropic_pers');
    await fetchQuotaForBackend('anthropic_pers');
  });

  const meter = page.getByRole('button', { name: 'Anthropic Personal usage settings' });
  const marker = page.locator('#quota-5h-pct');
  const ring = page.locator('#quota-pie > circle').first();
  await expect(meter).toBeVisible();
  await expect(marker).toHaveText('!');
  await expect(marker).toHaveCSS('fill', 'rgb(224, 80, 48)');
  await expect(ring).toHaveCSS('stroke', 'rgb(224, 80, 48)');
  await expect(meter.locator('.quota-7d-group')).toBeHidden();
  await expect(meter.locator('#quota-label')).toBeEmpty();

  await meter.click();
  await expect(page.locator('#claude-meter-guide')).toContainText('Sign in to Claude Code');
  await expect(page.locator('#proc-status-popup')).toBeHidden();
  await page.getByRole('button', { name: 'Status', exact: true }).click();
  const row = page.locator('#proc-status-popup .quota-status-row').filter({ hasText: 'Anthropic Personal' });
  await expect(row.locator('.quota-status-value')).toHaveText('—');
  await expect(row.locator('.quota-status-detail')).toBeEmpty();

  usageError = 'Claude login could not authorize usage';
  await page.evaluate(() => fetchQuotaForBackend('anthropic_pers'));
  await row.getByRole('button', { name: 'Show Claude usage help' }).click();
  await expect(page.locator('#claude-meter-guide')).toContainText('Claude usage unavailable');
  await expect(page.getByRole('button', { name: 'Sign in to Claude Code', exact: true })).toBeHidden();

  usageError = 'Provider credentials unavailable';
  await page.evaluate(() => fetchQuotaForBackend('anthropic_pers'));
  await expect(meter).toHaveAttribute('title', 'Provider credentials unavailable');
  await page.getByRole('button', { name: 'Status', exact: true }).click();
  await expect(row.locator('.quota-status-detail')).toBeEmpty();
  await row.getByRole('button', { name: 'Show Claude usage help' }).click();
  await expect(page.locator('#claude-meter-guide')).toContainText('On the Mac running Squid');
  await expect(page.getByRole('button', { name: 'Unlock Keychain', exact: true })).toBeHidden();
  await expect(page.locator('#claude-web-meter-setup')).toBeHidden();
  await expect(page.locator('#auth-panel')).toBeHidden();
  expect(authRequests).toBe(0);
  await meter.click();
  allowUnlock = true;
  await meter.click();
  await page.getByRole('button', { name: 'Unlock Keychain', exact: true }).click();
  await expect(page.locator('#claude-meter-guide')).toContainText('Claude usage is temporarily unavailable.');
  await expect(page.getByRole('button', { name: 'Unlock Keychain', exact: true })).toBeHidden();
  expect(authRequests).toBe(1);
  usageError = null;
  await page.getByRole('button', { name: 'Retry meter' }).click();
  await expect(page.locator('#claude-meter-guide')).toContainText('Usage is connected.');
  await expect(marker).toHaveText('42');
  await expect(ring).toHaveCSS('stroke', 'rgb(42, 42, 60)');
  await expect(meter).toHaveCount(0);
  await expect(page.locator('#quota-display .quota-7d-group')).toBeVisible();
  await page.getByRole('button', { name: 'Status', exact: true }).click();
  const showAccount = row.getByRole('button', { name: 'Show Claude Code account' });
  await showAccount.click();
  await expect.poll(() => accountRequests).toBe(1);
  await page.evaluate(() => renderProcPopup(cachedProcRows, cachedQueueRows));
  await expect(showAccount).toBeDisabled();
  finishAccountLookup();
  await expect(row).toContainText('personal@example.com · Personal (personal-org)');
  const hideAccount = row.getByRole('button', { name: 'Hide Claude Code account' });
  await expect(hideAccount).toHaveAttribute('aria-expanded', 'true');
  await hideAccount.click();
  await expect(page.locator('#proc-status-popup')).toBeVisible();
  await expect(row.locator('.quota-account-detail')).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Show Claude Code account' }))
    .toHaveAttribute('aria-expanded', 'false');
});

test('credential popups describe their auth source', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 42, used_percent: 42 },
  }));

  await page.goto('/');
  await page.locator('#quota-display').click();
  await expect(page.locator('#quota-creds-popup')).toContainText('Choose a browser profile on the Squid host');
  await expect(page.locator('#claude-remote-guide')).toContainText('For a remote or headless Squid host');

  await page.evaluate(() => document.getElementById('codex-creds-popup').classList.add('open'));
  await expect(page.locator('#codex-creds-popup')).toContainText('Run codex in the terminal to authenticate on the Squid host');
  await expect(page.locator('#codex-creds-popup')).toContainText('~/.codex/auth.json');
  await expect(page.locator('#codex-creds-popup')).not.toContainText('browser detect');
  await expect(page.locator('#codex-creds-auto')).toHaveCount(0);
});

test('reviewing a selected Claude profile before saving reveals the status gauge', async ({ page }) => {
  await mockShell(page);
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      harnesses: [{ id: 'claudecode', installed: true, default_provider: 'anthropic', compatible_providers: ['anthropic'] }],
      providers: { anthropic: { label: 'Claude', gauge: { type: 'claude' }, gauge_authed: false } },
    },
  }));
  await page.route('**/config/creds/profiles', route => route.fulfill({
    json: [{ id: 'Default', label: 'Chrome · Personal' }, { id: 'Profile 1', label: 'Chrome · Work' }],
  }));
  await page.route('**/config/creds/preview', route => {
    expect(route.request().postDataJSON()).toEqual({
      claude_org_id: 'manual-org', claude_session_key: 'manual-session',
    });
    return route.fulfill({ json: {
      confirmation: 'manual-review-token', claude_org_id: 'manual-org',
      email: 'manual@example.com', organization: 'Manual',
    } });
  });
  await page.route('**/config/creds/auto', route => {
    expect(route.request().postDataJSON()).toEqual({ profile: 'Profile 1' });
    return route.fulfill({ json: {
      confirmation: 'review-token', claude_org_id: 'org-12345678', email: 'personal@example.com',
      organization: 'Personal', account_changed: true, previous_email: 'work@example.com', previous_org: 'old-org',
    } });
  });
  let confirmed = false;
  await page.route('**/config/creds/confirm', route => {
    expect(route.request().postDataJSON()).toEqual({ confirmation: 'review-token' });
    confirmed = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 42, used_percent: 42 },
  }));

  await page.goto('/');
  await page.locator('#quota-display').click();
  await expect(page.locator('#creds-auto')).toBeDisabled();
  await page.locator('#creds-org').fill('manual-org');
  await page.locator('#creds-key').fill('manual-session');
  await page.locator('#creds-save').click();
  await expect(page.locator('#creds-identity')).toContainText('manual@example.com · Manual');
  expect(confirmed).toBe(false);
  await page.locator('#creds-profile').selectOption('Profile 1');
  await expect(page.locator('#creds-review')).toBeHidden();
  await page.locator('#creds-auto').click();
  await expect(page.locator('#creds-identity')).toContainText('personal@example.com · Personal');
  await expect(page.locator('#creds-account-change')).toContainText('work@example.com');
  expect(confirmed).toBe(false);
  await page.getByRole('button', { name: 'Save this account' }).click();
  await expect.poll(() => confirmed).toBe(true);
  await page.getByRole('button', { name: 'Status' }).click();

  const claudeRow = page.locator('#proc-status-popup .quota-status-row').filter({ hasText: 'Claude' });
  await expect(claudeRow).toHaveCount(1);
  await expect(claudeRow).toContainText('42%');
});

test('topbar quota gauge is chat-only while status keeps quota available', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 42, used_percent: 42 },
  }));
  await page.route('**/localfile/favorites', route => route.fulfill({ json: { favorites: [] } }));

  await page.goto('/');
  await expect(page.locator('#quota-display')).toBeVisible();
  await page.locator('#quota-display').click();
  await expect(page.locator('#quota-creds-popup')).toHaveClass(/open/);

  await page.getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('#quota-display')).toBeHidden();
  await expect(page.locator('#quota-creds-popup')).not.toHaveClass(/open/);

  await page.getByRole('button', { name: 'Status' }).click();
  const rows = page.locator('#proc-status-popup .quota-status-row');
  await expect(rows).toHaveCount(1);
  await expect(rows.filter({ hasText: 'Claude' })).toContainText('42%');

  await page.getByRole('button', { name: 'Chat' }).click();
  await expect(page.locator('#quota-display')).toBeVisible();
});

test('status quota rows come from provider catalog', async ({ page }) => {
  const providerQuotaPaths = [];
  await page.route('**/quota/backend/*', route => route.abort());
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      providers: {
        anthropic: {
          label: 'Anthropic',
          gauge: { type: 'claude' },
          gauge_authed: true,
        },
      },
    },
  }));
  await page.route('**/quota/provider/anthropic', route => {
    providerQuotaPaths.push(new URL(route.request().url()).pathname);
    return route.fulfill({
      json: { status: 'ok', raw: 37, used_percent: 37, title: 'Anthropic usage' },
    });
  });
  await page.route('**/config/agents', route => route.fulfill({ json: [] }));
  await page.route('**/topics', route => route.fulfill({ json: [] }));
  await page.route('**/history**', route => route.fulfill({
    json: { items: [], has_more: false },
  }));
  await page.route('**/queue', route => route.fulfill({ json: [] }));
  await page.route('**/processes', route => route.fulfill({ json: [] }));
  await page.route('**/topics/**', route => route.fulfill({ json: {} }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Status' }).click();

  const rows = page.locator('#proc-status-popup .quota-status-row');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Anthropic');
  await expect(rows.first()).toContainText('37%');
  expect(providerQuotaPaths).toContain('/quota/provider/anthropic');
  expect(providerQuotaPaths.every(path => path === '/quota/provider/anthropic')).toBe(true);
});

test('quota transient errors retry before showing failure', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 42, used_percent: 42 },
  }));

  await page.goto('/');
  await expect(page.locator('#quota-5h-pct')).toHaveText('42');

  const result = await page.evaluate(async () => {
    const realFetch = window.fetch.bind(window);
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    const delays = [];
    const callbacks = [];
    let quotaCalls = 0;

    window.fetch = async (url, options) => {
      if (String(url).includes('/quota/provider/anthropic')) {
        quotaCalls++;
        return new Response('', { status: 502 });
      }
      return realFetch(url, options);
    };
    window.setTimeout = (callback, delay) => {
      delays.push(delay);
      callbacks.push(callback);
      return delay;
    };
    window.clearTimeout = () => {};

    try {
      await fetchQuotaForBackend('anthropic');
      const afterFirst = {
        text: document.getElementById('quota-label').textContent,
        isError: document.getElementById('quota-display').classList.contains('error'),
      };

      await callbacks.shift()();
      await callbacks.shift()();
      await callbacks.shift()();

      return {
        delays,
        quotaCalls,
        afterFirst,
        finalText: document.getElementById('quota-label').textContent,
        finalIsError: document.getElementById('quota-display').classList.contains('error'),
      };
    } finally {
      window.fetch = realFetch;
      window.setTimeout = realSetTimeout;
      window.clearTimeout = realClearTimeout;
    }
  });

  expect(result.delays).toEqual([3000, 10000, 30000, 60000]);
  expect(result.quotaCalls).toBe(4);
  expect(result.afterFirst).toEqual({ text: '', isError: false });
  expect(result.finalText).toBe('');
  expect(result.finalIsError).toBe(true);
});

test('codex quota transient error recovers without page refresh', async ({ page }) => {
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      harnesses: [{ id: 'codex', installed: true, default_provider: 'openai', compatible_providers: ['openai'] }],
      providers: { openai: { label: 'GPT', gauge: { type: 'codex' }, gauge_authed: true } },
    },
  }));
  await page.route('**/config/agents', route => route.fulfill({ json: [
    { name: 'gpt', harness: 'codex', provider: 'openai' },
  ] }));
  await page.route('**/topics', route => route.fulfill({ json: [
    { name: 'default', agent: 'gpt', sticky_adhoc: true },
  ] }));
  await page.route('**/history**', route => route.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/queue', route => route.fulfill({ json: [] }));
  await page.route('**/processes', route => route.fulfill({ json: [] }));
  await page.route('**/topics/**', route => route.fulfill({ json: {} }));

  let quotaCalls = 0;
  await page.route('**/quota/provider/openai', route => {
    quotaCalls++;
    if (quotaCalls <= 4) return route.fulfill({ status: 502 });
    return route.fulfill({ json: { status: 'ok', raw: 21, used_percent: 21 } });
  });

  await page.addInitScript(() => {
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    window.__quotaTimerCallbacks = [];
    window.setTimeout = (callback, delay, ...args) => {
      if ([3000, 10000, 30000, 60000].includes(delay)) {
        const handle = { callback, args, delay, cleared: false };
        window.__quotaTimerCallbacks.push(handle);
        return handle;
      }
      return realSetTimeout(callback, delay, ...args);
    };
    window.clearTimeout = handle => {
      if (handle && typeof handle === 'object' && 'cleared' in handle) {
        handle.cleared = true;
        return;
      }
      return realClearTimeout(handle);
    };
  });
  await page.goto('/');
  await page.waitForFunction(() => typeof setVisibleQuotaBackend === 'function');
  await page.evaluate(async () => {
    await bootBannerSettled;
    const state = quotaStateFor('openai');
    if (state.inFlight) await state.requestDone;
    clearQuotaRetry(state);
    window.__quotaTimerCallbacks.length = 0;
  });
  quotaCalls = 0;
  const result = await page.evaluate(async () => {
    setVisibleQuotaBackend('openai');
    await fetchQuotaForBackend('openai');
    const callbacks = window.__quotaTimerCallbacks;
    for (let i = 0; i < 10 && !callbacks.some(item => item.delay === 60000); i++) {
      const next = callbacks.find(item => !item.cleared);
      if (!next) break;
      next.cleared = true;
      await next.callback(...next.args);
    }
    const bgIndex = callbacks.findIndex(item => !item.cleared && item.delay === 60000);
    if (bgIndex < 0) return {
      errored: document.getElementById('codex-quota-display').classList.contains('error'),
      recovered: false,
      text: callbacks.map(item => item.delay).join(','),
    };
    const errored = document.getElementById('codex-quota-display').classList.contains('error');
    callbacks[bgIndex].cleared = true;
    await callbacks[bgIndex].callback(...callbacks[bgIndex].args);
    return {
      errored,
      recovered: document.getElementById('codex-quota-display').classList.contains('loaded'),
      text: document.getElementById('codex-5h-pct').textContent,
    };
  });

  expect(result).toEqual({ errored: true, recovered: true, text: '21' });
  expect(quotaCalls).toBeGreaterThanOrEqual(5);
});

test('codex quota keeps background retrying after repeated visible errors', async ({ page }) => {
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      harnesses: [{ id: 'codex', installed: true, default_provider: 'openai', compatible_providers: ['openai'] }],
      providers: { openai: { label: 'GPT', gauge: { type: 'codex' }, gauge_authed: true } },
    },
  }));
  await page.route('**/config/agents', route => route.fulfill({ json: [
    { name: 'gpt', harness: 'codex', provider: 'openai' },
  ] }));
  await page.route('**/topics', route => route.fulfill({ json: [
    { name: 'default', agent: 'gpt', sticky_adhoc: true },
  ] }));
  await page.route('**/history**', route => route.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/queue', route => route.fulfill({ json: [] }));
  await page.route('**/processes', route => route.fulfill({ json: [] }));
  await page.route('**/topics/**', route => route.fulfill({ json: {} }));

  let failQuota = false;
  let quotaCalls = 0;
  await page.route('**/quota/provider/openai', route => {
    if (failQuota && ++quotaCalls <= 5) return route.fulfill({ status: 502 });
    return route.fulfill({ json: { status: 'ok', raw: 34, used_percent: 34 } });
  });

  await page.addInitScript(() => {
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if ([3000, 10000, 30000, 60000].includes(delay)) {
        return { callback, args, delay, cleared: false };
      }
      return realSetTimeout(callback, delay, ...args);
    };
    window.clearTimeout = handle => {
      if (handle && typeof handle === 'object' && 'cleared' in handle) {
        handle.cleared = true;
        return;
      }
      return realClearTimeout(handle);
    };
  });
  await page.goto('/');
  await expect(page.locator('#codex-quota-display')).toHaveClass(/loaded/);
  failQuota = true;

  const result = await page.evaluate(async () => {
    setVisibleQuotaBackend('openai');
    await fetchQuotaForBackend('openai');
    const delays = [];
    for (let i = 0; i < 5; i++) {
      const next = quotaStateFor('openai').retryTimer;
      if (!next || next.cleared) break;
      delays.push(next.delay);
      next.cleared = true;
      await next.callback(...next.args);
    }
    return {
      delays,
      isError: document.getElementById('codex-quota-display').classList.contains('error'),
      isLoaded: document.getElementById('codex-quota-display').classList.contains('loaded'),
      text: document.getElementById('codex-5h-pct').textContent,
    };
  });

  expect(result).toEqual({
    delays: [3000, 10000, 30000, 60000, 60000],
    isError: false,
    isLoaded: true,
    text: '34',
  });
  expect(quotaCalls).toBeGreaterThanOrEqual(6);
});

test('codex quota auth error keeps retrying without page refresh', async ({ page }) => {
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      harnesses: [{ id: 'codex', installed: true, default_provider: 'openai', compatible_providers: ['openai'] }],
      providers: { openai: { label: 'GPT', gauge: { type: 'codex' }, gauge_authed: true } },
    },
  }));
  await page.route('**/config/agents', route => route.fulfill({ json: [
    { name: 'gpt', harness: 'codex', provider: 'openai' },
  ] }));
  await page.route('**/topics', route => route.fulfill({ json: [
    { name: 'default', agent: 'gpt', sticky_adhoc: true },
  ] }));
  await page.route('**/history**', route => route.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/queue', route => route.fulfill({ json: [] }));
  await page.route('**/processes', route => route.fulfill({ json: [] }));
  await page.route('**/topics/**', route => route.fulfill({ json: {} }));

  let quotaCalls = 0;
  await page.route('**/quota/provider/openai', route => {
    quotaCalls++;
    if (quotaCalls === 1) return route.fulfill({ status: 401, json: { error: 'token expired' } });
    return route.fulfill({ json: { status: 'ok', raw: 18, used_percent: 18 } });
  });

  await page.addInitScript(() => {
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    window.__quotaTimerCallbacks = [];
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 60000) {
        const handle = { callback, args, delay, cleared: false };
        window.__quotaTimerCallbacks.push(handle);
        return handle;
      }
      return realSetTimeout(callback, delay, ...args);
    };
    window.clearTimeout = handle => {
      if (handle && typeof handle === 'object' && 'cleared' in handle) {
        handle.cleared = true;
        return;
      }
      return realClearTimeout(handle);
    };
  });
  await page.goto('/');
  quotaCalls = 0;

  const result = await page.evaluate(async () => {
    setVisibleQuotaBackend('openai');
    clearQuotaRetry(quotaStateFor('openai'));
    window.__quotaTimerCallbacks.length = 0;
    await fetchQuotaForBackend('openai');
    const timer = window.__quotaTimerCallbacks.find(item => !item.cleared && item.delay === 60000);
    const afterError = {
      errored: document.getElementById('codex-quota-display').classList.contains('error'),
      text: document.getElementById('codex-quota-label').textContent,
      hasRetry: !!timer,
    };
    timer.cleared = true;
    await timer.callback(...timer.args);
    return {
      afterError,
      recovered: document.getElementById('codex-quota-display').classList.contains('loaded'),
      text: document.getElementById('codex-5h-pct').textContent,
    };
  });

  expect(result).toEqual({
    afterError: { errored: true, text: '', hasRetry: true },
    recovered: true,
    text: '18',
  });
  expect(quotaCalls).toBe(2);
});

test('codex quota initialization uses configured provider id', async ({ page }) => {
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      harnesses: [{ id: 'codex', installed: true, default_provider: 'gpt', compatible_providers: ['gpt'] }],
      providers: { gpt: { label: 'GPT', gauge: { type: 'codex' }, gauge_authed: true } },
    },
  }));
  await page.route('**/config/agents', route => route.fulfill({ json: [
    { name: 'gpt', harness: 'codex', provider: 'gpt' },
  ] }));
  await page.route('**/topics', route => route.fulfill({ json: [
    { name: 'default', agent: 'gpt', sticky_adhoc: true },
  ] }));
  await page.route('**/history**', route => route.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/queue', route => route.fulfill({ json: [] }));
  await page.route('**/processes', route => route.fulfill({ json: [] }));
  await page.route('**/topics/**', route => route.fulfill({ json: {} }));

  const quotaPaths = [];
  await page.route('**/quota/provider/*', route => {
    quotaPaths.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { status: 'ok', raw: 27, used_percent: 27 } });
  });

  await page.goto('/');
  await page.evaluate(async () => {
    await setVisibleQuotaBackend('gpt');
    await fetchCodexQuota();
  });

  await expect(page.locator('#codex-5h-pct')).toHaveText('27');
  expect(quotaPaths).toContain('/quota/provider/gpt');
  expect(quotaPaths).not.toContain('/quota/provider/openai');
});

test('detached status fallback timeout finalizes active quota tracking', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 42, used_percent: 42 },
  }));
  await page.route('**/chat', route => route.fulfill({
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'X-Squid-Msg-Id': '10' },
    body: 'event: meta\ndata: {"agent":"codex","msg_id":10,"adhoc":true}\n\ndata:partial\n\n',
  }));
  await page.route('**/chat/10/status', route => route.fulfill({ json: {
    id: 10,
    role: 'assistant',
    topic: 'default',
    agent: 'codex',
    adhoc: true,
    status: 'pending',
    content: '',
  } }));

  await page.goto('/');
  await page.evaluate(() => {
    window.__squidStatusIntervals = [];
    const realSetInterval = window.setInterval.bind(window);
    const realClearInterval = window.clearInterval.bind(window);
    window.__restoreSquidIntervals = () => {
      window.setInterval = realSetInterval;
      window.clearInterval = realClearInterval;
    };
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 2000) {
        const handle = { callback, args, delay, cleared: false };
        window.__squidStatusIntervals.push(handle);
        return handle;
      }
      return realSetInterval(callback, delay, ...args);
    };
    window.clearInterval = handle => {
      if (handle && typeof handle === 'object' && 'cleared' in handle) {
        handle.cleared = true;
        return;
      }
      return realClearInterval(handle);
    };
  });

  try {
    await page.fill('#input', 'hello');
    await page.locator('#input').press('Enter');
    await expect.poll(() => page.evaluate(() => quotaState.anthropic?.activeCount || 0)).toBe(1);

    await page.waitForFunction(() => window.__squidStatusIntervals.length > 0);
    await page.evaluate(async () => {
      const handle = window.__squidStatusIntervals[0];
      for (let i = 0; i < 960 && !handle.cleared; i++) {
        await handle.callback(...handle.args);
      }
    });

    await expect.poll(() => page.evaluate(() => quotaState.anthropic?.activeCount || 0)).toBe(0);
    await expect(page.locator('.msg-thinking-done')).toContainText('Recovery timed out.');
  } finally {
    await page.evaluate(() => window.__restoreSquidIntervals?.());
  }
});

test('websocket turn records and shows its quota delta', async ({ page }) => {
  await mockShell(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  let quotaPct = 40;
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: quotaPct, used_percent: quotaPct },
  }));
  const msgQuotaCalls = [];
  const sessionQuotaCalls = [];
  await page.route('**/chat/*/quota-delta', route => {
    msgQuotaCalls.push({ url: route.request().url(), body: route.request().postDataJSON() });
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/stats/quota-delta', route => {
    sessionQuotaCalls.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/chat/10/status', route => route.fulfill({ json: {
    id: 10,
    role: 'assistant',
    topic: 'default',
    status: 'done',
    content: 'hi there',
    session_id: 'ws-session',
    completed_at: '2026-09-25T12:00:00Z',
    stats: { session_id: 'ws-session', input_tokens: 1, output_tokens: 2 },
  } }));
  await page.routeWebSocket('**/ws/v1', ws => {
    ws.send(JSON.stringify({ v: 1, type: 'hello', payload: {} }));
    ws.onMessage(message => {
      const frame = JSON.parse(message);
      if (frame.type === 'subscribe') {
        ws.send(JSON.stringify({ v: 1, type: 'subscribed', payload: {} }));
      } else if (frame.type === 'chat.start') {
        ws.send(JSON.stringify({ v: 1, type: 'command.result', request_id: frame.request_id, payload: { ok: true, msg_id: 10 } }));
        quotaPct = 42.5;
        setTimeout(() => ws.send(JSON.stringify({
          v: 1, type: 'chat.done', event_id: 1, msg_id: 10, scope: { topic: 'default' }, payload: {},
        })), 50);
      }
    });
  });

  await page.goto('/');
  await page.fill('#input', 'hello');
  await page.locator('#input').press('Enter');

  await expect.poll(() => msgQuotaCalls.length).toBe(1);
  expect(msgQuotaCalls[0].url).toContain('/chat/10/quota-delta');
  expect(msgQuotaCalls[0].body).toEqual({ before: 40, after: 42.5 });
  await expect.poll(() => sessionQuotaCalls.length).toBe(1);
  expect(sessionQuotaCalls[0]).toEqual({ session_id: 'ws-session', before: 40, after: 42.5 });
  await expect(page.locator('.msg.assistant.history-item[data-msg-id="10"] + .stats .stats-quota-delta'))
    .toHaveText(/\+2\.5 pp/);
  await expect.poll(() => page.evaluate(() => quotaState.anthropic?.activeCount || 0)).toBe(0);
});

test('websocket turn whose stored status cannot be read still finalizes quota tracking', async ({ page }) => {
  await mockShell(page);
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'websocket' } }));
  let quotaPct = 40;
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: quotaPct, used_percent: quotaPct },
  }));
  const msgQuotaCalls = [];
  await page.route('**/chat/*/quota-delta', route => {
    msgQuotaCalls.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/chat/10/status', route => route.fulfill({ status: 500, body: 'boom' }));
  await page.routeWebSocket('**/ws/v1', ws => {
    ws.send(JSON.stringify({ v: 1, type: 'hello', payload: {} }));
    ws.onMessage(message => {
      const frame = JSON.parse(message);
      if (frame.type === 'subscribe') {
        ws.send(JSON.stringify({ v: 1, type: 'subscribed', payload: {} }));
      } else if (frame.type === 'chat.start') {
        ws.send(JSON.stringify({ v: 1, type: 'command.result', request_id: frame.request_id, payload: { ok: true, msg_id: 10 } }));
        quotaPct = 41;
        setTimeout(() => ws.send(JSON.stringify({
          v: 1, type: 'chat.done', event_id: 1, msg_id: 10, scope: { topic: 'default' }, payload: {},
        })), 50);
      }
    });
  });

  await page.goto('/');
  await page.fill('#input', 'hello');
  await page.locator('#input').press('Enter');

  await expect.poll(() => msgQuotaCalls.length).toBe(1);
  expect(msgQuotaCalls[0]).toEqual({ before: 40, after: 41 });
  await expect.poll(() => page.evaluate(() => quotaState.anthropic?.activeCount || 0)).toBe(0);
});

test('terminal turn on a backend with no quota gauge records no fabricated quota delta', async ({ page }) => {
  await mockShell(page);
  // Anthropic has no `gauge` field at all here — "no quota concept for this
  // backend", distinct from a transient fetch failure.
  await page.route('**/health', route => route.fulfill({
    json: {
      status: 'ok',
      harnesses: [{ id: 'claudecode', installed: true, default_provider: 'anthropic', compatible_providers: ['anthropic'] }],
      providers: { anthropic: { label: 'Claude' } },
    },
  }));
  const quotaProviderCalls = [];
  await page.route('**/quota/provider/*', route => {
    quotaProviderCalls.push(route.request().url());
    return route.abort();
  });
  const quotaDeltaCalls = [];
  await page.route('**/chat/*/quota-delta', route => {
    quotaDeltaCalls.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/stats/quota-delta', route => {
    quotaDeltaCalls.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/chat', route => route.fulfill({
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'X-Squid-Msg-Id': '10' },
    body: 'event: meta\ndata: {"agent":"codex","msg_id":10,"adhoc":true}\n\ndata:partial\n\n',
  }));
  await page.route('**/chat/10/status', route => route.fulfill({ json: {
    id: 10,
    role: 'assistant',
    topic: 'default',
    agent: 'codex',
    adhoc: true,
    status: 'error',
    content: 'boom',
  } }));

  await page.goto('/');
  await page.evaluate(() => {
    window.__squidStatusIntervals = [];
    const realSetInterval = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 2000) {
        const handle = { callback, args, delay };
        window.__squidStatusIntervals.push(handle);
        return handle;
      }
      return realSetInterval(callback, delay, ...args);
    };
    window.__restoreSquidIntervals = () => { window.setInterval = realSetInterval; };
  });

  try {
    await page.fill('#input', 'hello');
    await page.locator('#input').press('Enter');
    await page.waitForFunction(() => window.__squidStatusIntervals.length > 0);
    // Single poll returning status:'error' drives finalizeQuotaTracking()
    // through its 1s internal delay before the (non-)POST would fire.
    await page.evaluate(async () => {
      await window.__squidStatusIntervals[0].callback();
    });
    await expect(page.locator('.msg-thinking-done')).toContainText('boom');
    await page.waitForTimeout(1500);

    expect(quotaProviderCalls).toHaveLength(0);
    expect(quotaDeltaCalls).toHaveLength(0);
  } finally {
    await page.evaluate(() => window.__restoreSquidIntervals?.());
  }
});

test('the broadcast gauge follows the first listed route', async ({ page }) => {
  await mockShell(page, {
    cursor: { label: 'Cursor', gauge: { type: 'cursor' }, gauge_authed: true },
  });
  await page.route('**/config/agents', route => route.fulfill({ json: [
    { name: 'claude', harness: 'claudecode', provider: 'anthropic' },
    { name: 'cursor', harness: 'cursor', provider: 'cursor' },
  ] }));
  await page.route('**/topics', route => route.fulfill({
    json: [{ name: 'work', agent: 'claude' }],
  }));
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', text: '42%', raw: 42, used_percent: 42 },
  }));

  await page.goto('/');
  await page.evaluate(async () => {
    await bootBannerSettled;
    await _acAgents();
    clearTopicChip();
  });

  const composer = page.locator('#input');
  const cursorGauge = page.locator('#cursor-quota-display');
  await composer.fill('#work@cursor,@claude');
  await expect(cursorGauge).toBeVisible();

  await composer.fill('#work@claude,@cursor');
  await expect(page.locator('#quota-display')).toBeVisible();
  await expect(cursorGauge).toBeHidden();

  await composer.fill('#work@cursor,@claude hello');
  await expect(page.locator('#topic-chip')).toHaveClass(/origin-broadcast/);
  await expect(cursorGauge).toBeVisible();

  await composer.fill('');
  await page.reload();
  await expect(page.locator('#topic-chip')).toHaveClass(/origin-broadcast/);
  await expect(cursorGauge).toBeVisible();
});

test('percentage quota gauges retain their reset countdown', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => {
    const isCursor = route.request().url().endsWith('/cursor');
    return route.fulfill({ json: {
      status: 'ok',
      text: '100%',
      raw: 100,
      used_percent: 100,
      reset_at: Date.now() / 1000 + (isCursor ? 4.2 * 24 * 60 * 60 : (4 * 60 + 35) * 60),
      title: 'Usage',
    } });
  });

  await page.goto('/');

  // Selecting a topic must load its backend gauge without requiring a prompt.
  await page.evaluate(async () => {
    _providerMetadata.cursor = { label: 'Cursor', gauge: { type: 'cursor' } };
    _topicsCache = [{ name: 'work', agent: 'cursor-agent' }];
    _agentsCache = [{ name: 'cursor-agent', harness: 'cursor', provider: 'cursor' }];
    activeQuotaBackend = 'anthropic';
    input.value = '#work';
    await updateActiveQuotaGauge();
  });
  await expect(page.locator('#cursor-5h-pct')).toHaveText('100');
  await expect(page.locator('#cursor-quota-label')).toHaveText('4.2D');

  // A late response for another backend must not overwrite a shared gauge.
  await page.evaluate(() => {
    _providerMetadata.anthropic = { label: 'Claude', gauge: { type: 'claude' } };
    _providerMetadata.qwen = { label: 'Qwen', gauge: { type: 'static' } };
    setVisibleQuotaBackend('qwen');
    renderQuotaLoaded('qwen', {
      raw: null, pct: null, resetAt: null, displayText: 'Local', title: 'Local quota',
    });
    renderQuotaLoaded('anthropic', {
      raw: 55, pct: 55, resetAt: Date.now() + 60 * 60 * 1000, title: 'Claude usage',
    });
  });
  await expect(page.locator('#static-quota-label')).toHaveText('Local');

  for (const [provider, gauge] of [['anthropic', 'claude'], ['openai', 'codex'], ['cursor', 'cursor']]) {
    await page.evaluate(async ({ provider, gauge }) => {
      _providerMetadata[provider] = { gauge: { type: gauge } };
      setVisibleQuotaBackend(provider);
      await fetchQuotaForBackend(provider);
    }, { provider, gauge });

    const labelId = gauge === 'claude' ? 'quota-label' : `${gauge}-quota-label`;
    const pctId = gauge === 'claude' ? 'quota-5h-pct' : `${gauge}-5h-pct`;
    const expected = gauge === 'cursor'
      ? '4.2D'
      : /^4:3[345]$/;
    await expect(page.locator(`#${pctId}`)).toHaveText('100');
    await expect(page.locator(`#${labelId}`)).toHaveText(expected);

    await page.evaluate(providerId => {
      renderQuotaLoaded(providerId, {
        raw: 97,
        pct: 97,
        resetAt: Date.now() + 4.2 * 24 * 60 * 60 * 1000,
      });
    }, provider);
    await expect(page.locator(`#${pctId}`)).toHaveText('97');
    await expect(page.locator(`#${labelId}`)).toHaveText('4.2D');

    await page.evaluate(providerId => {
      quotaStateFor(providerId).delta = 52;
      updateGaugeLabel(providerId);
    }, provider);
    await expect(page.locator(`#${labelId}`)).toHaveText('4.2D');
  }
});

test('dual quota gauges keep 5h and 7d data separate', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: {
      status: 'ok',
      raw: 42,
      used_percent: 42,
      reset_at: Date.now() / 1000 + 34 * 60,
      seven_day: {
        used_percent: 73,
        reset_at: Date.now() / 1000 + 3.5 * 24 * 60 * 60,
      },
    },
  }));

  await page.goto('/');
  await expect(page.locator('#quota-5h-pct')).toHaveText('42');
  await expect(page.locator('#quota-7d-label')).toHaveText('73');
  await expect(page.locator('#quota-7d-suffix')).toHaveText('3.5D');

  await page.evaluate(() => {
    renderQuotaLoaded('anthropic', {
      raw: 12,
      pct: 12,
      resetAt: Date.now() + 60 * 60 * 1000,
      sevenDay: null,
    });
  });
  await expect(page.locator('#quota-5h-pct')).toHaveText('12');
  await expect(page.locator('#quota-7d-label')).toHaveText('—');
  await expect(page.locator('#quota-7d-suffix')).toHaveText('7D');
});

test('kimi balance gauge shows balance, budget pct, and saves max budget', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/kimi', route => route.fulfill({
    json: {
      status: 'ok', text: '$24.93', raw: 24.93, used_percent: null, reset_at: null,
      title: 'Kimi · $5.07 spent of $30.00', max_budget: 30, max_budget_pct: 17, spent: 5.07,
    },
  }));
  const budgetCalls = [];
  await page.route('**/config/kimi/max-budget', route => {
    budgetCalls.push({ method: route.request().method(), body: route.request().postData() });
    return route.fulfill({ json: { status: 'ok' } });
  });

  await page.goto('/');

  // Selecting a kimi-backed topic activates the kimi balance gauge.
  await page.evaluate(async () => {
    _providerMetadata.kimi = { label: 'Kimi', gauge: { type: 'kimi' } };
    _topicsCache = [{ name: 'work', agent: 'kimi-agent' }];
    _agentsCache = [{ name: 'kimi-agent', harness: 'claudecode', provider: 'kimi' }];
    input.value = '#work';
    await updateActiveQuotaGauge();
  });

  const display = page.locator('#kimi-quota-display');
  await expect(display).toBeVisible();
  await expect(page.locator('#quota-display')).toBeHidden();
  await expect(page.locator('#kimi-quota-label')).toHaveText('$24.93');
  await expect(page.locator('#kimi-pct')).toHaveText('17');

  // The shared balance popup saves against the kimi-scoped endpoint.
  await display.click();
  await expect(page.locator('#balance-max-popup')).toHaveClass(/open/);
  await page.locator('#balance-max-input').fill('30');
  await page.locator('#balance-max-save').click();
  await expect(page.locator('#balance-max-status')).toHaveText('saved ✓');
  expect(budgetCalls).toEqual([{ method: 'POST', body: '{"amount":30}' }]);

  await page.locator('#balance-max-clear').click();
  await expect.poll(() => budgetCalls.length).toBe(2);
  expect(budgetCalls[1]).toEqual({ method: 'DELETE', body: null });
});


test('remote setup remains available without credentials and imports a Codex workspace', async ({ page }) => {
  await mockShell(page);
  await page.route('**/health', route => route.fulfill({ json: {
    status: 'ok', harnesses: [], providers: {
      anthropic: { label: 'Claude', gauge: { type: 'claude' }, gauge_authed: false },
      openai: { label: 'Codex', gauge: { type: 'codex' }, gauge_authed: false },
    },
  } }));
  await page.route('**/config/creds/profiles', route => route.fulfill({ status: 403, json: {} }));
  await page.route('**/quota/provider/*', route => route.fulfill({ json: { status: 'ok', used_percent: 12 } }));
  let imported;
  await page.route('**/config/creds/codex', route => {
    imported = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Status', exact: true }).click();
  const rows = page.locator('#proc-status-popup .quota-status-row');
  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: 'Claude' }).getByRole('button', { name: 'Set up usage' }).click();
  await expect(page.locator('#creds-auto')).toBeDisabled();
  await expect(page.locator('#claude-remote-guide')).toHaveAttribute('open', '');
  await expect(page.locator('#quota-creds-popup')).toContainText('lastActiveOrg');
  await page.getByRole('button', { name: 'Status', exact: true }).click();
  await rows.filter({ hasText: 'Codex' }).getByRole('button', { name: 'Set up usage' }).click();
  await page.locator('#codex-remote-guide summary').click();
  await expect(page.locator('#codex-remote-guide')).toContainText('ChatGPT-Account-ID');
  await page.locator('#codex-creds-token').fill('Bearer example-token');
  await page.locator('#codex-creds-account').fill('workspace-123');
  await page.locator('#codex-creds-save').click();
  await expect(page.locator('#codex-creds-status')).toContainText('saved');
  expect(imported).toEqual({ token: 'Bearer example-token', account_id: 'workspace-123' });
  await expect(page.locator('#codex-creds-token')).toHaveValue('');
  await page.getByRole('button', { name: 'Status', exact: true }).click();
  await expect(rows.filter({ hasText: 'Codex' })).toContainText('12%');
  await expect(rows.filter({ hasText: 'Codex' }).getByRole('button', { name: 'Usage settings' })).toBeVisible();
});


test('browser import verifies fresh usage for a custom provider after an older read finishes', async ({ page }) => {
  await mockShell(page);
  await page.route('**/health', route => route.fulfill({ json: {
    status: 'ok', harnesses: [], providers: {
      office: { label: 'Office Codex', gauge: { type: 'codex' }, gauge_authed: true },
    },
  } }));
  let holdNext = false;
  let oldRead;
  let imported = false;
  let freshReads = 0;
  await page.route('**/quota/provider/office', route => {
    if (holdNext) {
      holdNext = false;
      oldRead = route;
      return;
    }
    if (imported) {
      freshReads++;
      return route.fulfill({ status: 401, json: { error: 'expired' } });
    }
    return route.fulfill({ json: { status: 'ok', raw: 88, used_percent: 88 } });
  });
  await page.route('**/config/creds/codex', route => {
    imported = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Status', exact: true }).click();
  const row = page.locator('.quota-status-row').filter({ hasText: 'Office Codex' });
  await expect(row).toContainText('88%');
  await row.getByRole('button', { name: 'Usage settings' }).click();
  holdNext = true;
  await page.evaluate(() => { void fetchQuotaForBackend('office'); });
  await expect.poll(() => Boolean(oldRead)).toBe(true);
  await page.locator('#codex-creds-token').fill('Bearer replacement-token');
  await page.locator('#codex-creds-save').click();
  await expect(page.locator('#codex-creds-status')).toContainText('saved');
  await expect(page.locator('#codex-creds-status')).not.toContainText('usage connected');
  await oldRead.fulfill({ json: { status: 'ok', raw: 88, used_percent: 88 } });
  await expect(page.locator('#codex-creds-status')).toContainText('usage unavailable');
  expect(freshReads).toBeGreaterThan(0);
});


test('Status refreshes inactive AGY once and reuses recent readings', async ({ page }) => {
  await mockShell(page);
  let requests = 0;
  await page.route('**/quota/provider/custom-agy', route => {
    expect(route.request().method()).toBe('POST');
    const used = ++requests * 10;
    return route.fulfill({ json: { status: 'ok', raw: used, used_percent: used } });
  });
  await page.goto('/');
  await page.evaluate(async () => {
    await bootBannerSettled;
    _providerMetadata['custom-agy'] = { label: 'Custom AGY', gauge: { type: 'antigravity' } };
    toggleProcPopup('flows');
  });
  expect(requests).toBe(0);
  await page.locator('[data-proc-view="activity"]').click();
  const value = page.locator('.quota-status-row').filter({ hasText: 'Custom AGY' }).locator('.quota-status-value');
  await expect(value).toHaveText('10%');
  await page.evaluate(() => {
    function reopenStatus() {
      toggleProcPopup();
      toggleProcPopup();
    }
    reopenStatus(); // Cached
    quotaSnapshots['custom-agy'].fetchedAt -= 31000;
    reopenStatus(); // Expired
    reopenStatus(); // Refresh in flight
  });
  await expect(value).toHaveText('20%');
  await page.waitForFunction(() => !quotaStateFor('custom-agy').inFlight);
  expect(requests).toBe(2);
});

test('Antigravity refresh uses the selected provider and waits for fresh quota', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 10, used_percent: 10 },
  }));
  await page.route('**/health', route => route.fulfill({ json: { status: 'ok', providers: { anthropic: { label: 'Claude', gauge: { type: 'claude' } }, 'custom-agy': { label: 'Custom AGY', gauge: { type: 'antigravity' } } } } }));
  await page.goto('/');
  await expect(page.locator('#quota-display')).toBeVisible();
  await page.evaluate(() => {
    _providerMetadata['custom-agy'] = { label: 'Custom AGY', gauge: { type: 'antigravity' } };
    resolveActiveQuotaBackend = async () => 'custom-agy';
  });
  let requests = 0;
  await page.route('**/quota/provider/custom-agy', async route => {
    expect(route.request().method()).toBe('POST');
    const used = ++requests * 10;
    await new Promise(resolve => setTimeout(resolve, 150));
    await route.fulfill({ json: { status: 'ok', raw: used, used_percent: used, title: 'Live AGY' } });
  });
  await page.evaluate(() => updateActiveQuotaGauge());
  await expect(page.locator('#antigravity-pct')).toHaveText('10');
  await page.evaluate(async () => {
    resolveActiveQuotaBackend = async () => 'anthropic';
    await updateActiveQuotaGauge();
    resolveActiveQuotaBackend = async () => 'custom-agy';
    await updateActiveQuotaGauge();
  });
  await expect(page.locator('#antigravity-pct')).toHaveText('10');
  expect(requests).toBe(1);
  await page.locator('#antigravity-quota-display').click();
  await expect(page.locator('#antigravity-pct')).toHaveText('20');
  await expect(page.locator('#antigravity-quota-display')).toHaveAttribute('title', 'Live AGY');
  const results = await page.evaluate(async () => {
    const first = fetchQuotaForBackend('custom-agy', true);
    const second = fetchQuotaForBackend('custom-agy', true);
    return (await Promise.all([first, second])).map(snapshot => snapshot.raw);
  });
  expect(results[0]).toBeGreaterThanOrEqual(20);
  expect(results[1]).toBe(results[0] + 10);
  expect(requests).toBeGreaterThanOrEqual(3);
  await expect(page.locator('#antigravity-pct')).toHaveText(String(results[1]));
  const beforePoll = requests;
  await page.evaluate(async () => {
    await fetchQuotaForBackend('custom-agy');
    quotaTrackStart('custom-agy');
    await fetchQuotaForBackend('custom-agy');
    quotaTrackEnd('custom-agy');
  });
  expect(requests).toBe(beforePoll);
});

for (const { baseline, dedicated = false, transport = 'sse' } of [
  { baseline: null },
  { baseline: 40 },
  { baseline: 40, dedicated: true },
  { baseline: 40, dedicated: true, transport: 'websocket' },
]) {
  test(`Antigravity reads quota only after completion and uses the last check (${transport}, ${dedicated ? 'dedicated, ' : ''}${baseline})`, async ({ page }) => {
    await mockShell(page);
    await page.route('**/config/realtime', r => r.fulfill({ json: { transport } }));
    await page.route('**/quota/provider/anthropic', r => r.fulfill({ json: { status: 'ok', raw: 10, used_percent: 10 } }));
    let quotaReads = 0;
    await page.route('**/quota/provider/custom-agy', r => {
      expect(r.request().postDataJSON()).toEqual({ turn_id: 10 });
      quotaReads++;
      return r.fulfill({
        headers: dedicated ? { 'X-Squid-Quota-Profile-Generation': 'profile-1' } : {},
        json: { status: 'ok', raw: 42, used_percent: 42 },
      });
    });
    const deltas = [];
    await page.route('**/chat/*/quota-delta', r => {
      deltas.push(r.request().postDataJSON());
      return r.fulfill({ json: { ok: true } });
    });
    await page.route('**/stats/quota-delta', r => r.fulfill({ json: { ok: true } }));
    let finish;
    let started = false;
    await page.route('**/chat', async r => {
      started = true;
      await new Promise(resolve => { finish = resolve; });
      await r.fulfill({ contentType: 'text/event-stream', body:
        `event: meta\ndata: {"agent":"agy","provider":"custom-agy","harness":"antigravity","msg_id":10,"dedicated_codex":${dedicated}}\n\n` +
        'data: Done\n\nevent: stats\ndata: {"session_id":"agy-session","input_tokens":20,"output_tokens":5}\n\n' +
        'event: done\ndata: \n\n' });
    });
    if (transport === 'websocket') {
      await page.route('**/chat/10/status', r => r.fulfill({ json: {
        id: 10, role: 'assistant', topic: 'default', agent: 'agy', status: 'done', content: 'Done',
        stats: { backend: 'antigravity:custom-agy', session_id: 'agy-session', input_tokens: 20, output_tokens: 5 },
      } }));
      await page.routeWebSocket('**/ws/v1', ws => {
        ws.send(JSON.stringify({ v: 1, type: 'hello', payload: {} }));
        ws.onMessage(message => {
          const frame = JSON.parse(message);
          if (frame.type === 'subscribe') {
            ws.send(JSON.stringify({ v: 1, type: 'subscribed', payload: {} }));
          } else if (frame.type === 'chat.start') {
            finish = () => ws.send(JSON.stringify({
              v: 1, type: 'chat.done', event_id: 1, msg_id: 10, scope: { topic: 'default' }, payload: {},
            }));
            started = true;
            ws.send(JSON.stringify({
              v: 1, type: 'command.result', request_id: frame.request_id,
              payload: { ok: true, msg_id: 10, provider: 'custom-agy', dedicated_codex: dedicated },
            }));
          }
        });
      });
    }
    await page.goto('/');
    await page.evaluate(async () => { await bootBannerSettled; });
    await page.evaluate(({ value, dedicated, transport }) => {
      resolveActiveQuotaBackend = async () => 'anthropic';
      _providerMetadata['custom-agy'] = { label: 'AGY', gauge: { type: 'antigravity' }, dedicated_login: dedicated };
      resolveQuotaProvider = async () => transport === 'websocket' ? 'anthropic' : 'custom-agy';
      quotaStateFor('custom-agy').raw = value;
      quotaStateFor('custom-agy').readingKey = JSON.stringify(dedicated ? ['profile-1', null] : [null]);
    }, { value: baseline, dedicated, transport });
    await page.fill('#input', 'hello');
    await page.locator('#input').press('Enter');
    await expect.poll(() => started).toBe(true);
    expect(quotaReads).toBe(0);
    if (baseline !== null) await page.evaluate(() => { quotaStateFor('custom-agy').raw = 41; });
    finish();
    await expect.poll(() => quotaReads).toBe(1);
    await expect.poll(() => page.evaluate(() => quotaStateFor('custom-agy').activeCount)).toBe(0);
    if (baseline === null) {
      expect(deltas).toEqual([]);
    } else {
      expect(deltas).toEqual([{ before: 41, after: 42 }]);
      await expect(page.locator('.stats-quota-delta').last()).toHaveAttribute('title', /Change since last check/);
    }
  });
}

test('Antigravity baselines survive errors and rebase bucket switches and resets', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', r => r.fulfill({ json: { status: 'ok', raw: 10, used_percent: 10 } }));
  await page.goto('/');
  await page.evaluate(async () => { await bootBannerSettled; });
  await page.evaluate(() => {
    _providerMetadata['custom-agy'] = { label: 'AGY', gauge: { type: 'antigravity' } };
  });
  let payload;
  let fail = false;
  let sample;
  let generation;
  await page.route('**/quota/provider/custom-agy', async r => {
    await new Promise(resolve => setTimeout(resolve, 30));
    const headers = sample == null ? {} : { 'X-Squid-Quota-Sample': String(sample) };
    if (generation) headers['X-Squid-Quota-Profile-Generation'] = generation;
    return fail ? r.fulfill({ status: 502, headers }) : r.fulfill({ json: payload, headers });
  });
  const reading = (used, group = 'Gemini', reset = '2026-11-15T00:00:00Z') => ({
    status: 'ok', raw: used, used_percent: used, reset_at: reset,
    buckets: [{ group, window: 'weekly', used_percent: used, reset_at: reset }],
  });
  const fetchReading = () => page.evaluate(async () => {
    const result = await fetchQuotaForBackend('custom-agy', true);
    return result && { raw: result.raw, previousRaw: result.previousRaw };
  });
  payload = reading(40);
  expect(await fetchReading()).toEqual({ raw: 40, previousRaw: null });
  fail = true;
  expect(await fetchReading()).toBeNull();
  expect(await page.evaluate(() => quotaStateFor('custom-agy').retryTimer)).toBeFalsy();
  fail = false;
  for (const invalid of [{ status: 'ok' }, { status: 'error', raw: 0 },
                         { status: 'ok', raw: '42' }, { status: 'ok', raw: 101 }]) {
    payload = invalid;
    expect(await fetchReading()).toBeNull();
  }
  sample = 20;
  payload = reading(42);
  expect(await fetchReading()).toEqual({ raw: 42, previousRaw: 40 });
  sample = 19;
  payload = reading(39);
  expect(await fetchReading()).toBeNull();
  fail = true;
  expect(await fetchReading()).toBeNull();
  fail = false;
  sample = 21;
  payload = reading(43);
  expect(await fetchReading()).toEqual({ raw: 43, previousRaw: 42 });
  sample = undefined;
  payload = reading(50, 'Claude');
  expect(await fetchReading()).toEqual({ raw: 50, previousRaw: null });
  payload = reading(2, 'Claude', '2026-11-22T00:00:00Z');
  expect(await fetchReading()).toEqual({ raw: 2, previousRaw: null });
  payload = reading(1, 'Claude', '2026-11-22T00:00:00Z');
  expect(await fetchReading()).toEqual({ raw: 1, previousRaw: null });
  payload = reading(3, 'Claude', '2026-11-22T00:00:00Z');
  const results = await page.evaluate(async () => {
    return (await Promise.all([
      fetchQuotaForBackend('custom-agy', true), fetchQuotaForBackend('custom-agy', true),
    ])).map(r => ({ raw: r.raw, previousRaw: r.previousRaw }));
  });
  expect(results).toEqual([{ raw: 3, previousRaw: 1 }, { raw: 3, previousRaw: 3 }]);
  generation = 'profile-one';
  payload = reading(4, 'Claude', '2026-11-22T00:00:00Z');
  expect(await fetchReading()).toEqual({ raw: 4, previousRaw: null });
  payload = reading(5, 'Claude', '2026-11-22T00:00:00Z');
  expect(await fetchReading()).toEqual({ raw: 5, previousRaw: 4 });
  generation = 'profile-two';
  expect(await fetchReading()).toEqual({ raw: 5, previousRaw: null });
});

test('discovered Antigravity completion refreshes once and local callbacks keep ownership', async ({ page, context }) => {
  await mockShell(page);
  await page.route('**/quota/provider/*', r => r.fulfill({ json: { status: 'ok', raw: 10, used_percent: 10 } }));
  await page.route('**/chat/123/status', r => r.fulfill({ json: {
    id: 123, role: 'assistant', topic: 'default', agent: 'agy', status: 'done', content: 'Done',
    stats: { backend: 'antigravity:custom-agy' },
  } }));
  await page.goto('/');
  await page.evaluate(async () => { await bootBannerSettled; });
  let reads = 0;
  await page.route('**/quota/provider/custom-agy', r => {
    expect(r.request().postDataJSON()).toEqual({ turn_id: 123 });
    reads++;
    return r.fulfill({ json: { status: 'ok', raw: 12, used_percent: 12 } });
  });
  await page.evaluate(async () => {
    _providerMetadata['custom-agy'] = { label: 'AGY', gauge: { type: 'antigravity' } };
    window.__providerLookups = 0;
    resolveQuotaProvider = async () => { window.__providerLookups++; return 'anthropic'; };
    const item = { id: 123, topic: 'default', agent: 'agy', status: 'pending' };
    await trackQuotaForPendingTurn(item.id, item.topic, item.agent);
    const bubble = document.createElement('div');
    document.getElementById('messages').appendChild(bubble);
    await replacePendingWithStoredItem(item, bubble);
    await replacePendingWithStoredItem(item, document.createElement('div'));
  });
  expect(reads).toBe(1);
  expect(await page.evaluate(() => window.__providerLookups)).toBe(1);
  await page.evaluate(async () => {
    resolveQuotaProvider = async () => 'custom-agy';
    const item = { id: 123, topic: 'default', agent: 'agy', status: 'pending' };
    await trackQuotaForPendingTurn(item.id, item.topic, item.agent);
    await replacePendingWithStoredItem(item, document.createElement('div'), () => {}, () => {});
  });
  expect(reads).toBe(1);
  expect(await page.evaluate(() => quotaStateFor('custom-agy').activeCount)).toBe(0);

  const otherTab = await context.newPage();
  await mockShell(otherTab);
  await otherTab.route('**/chat/123/status', r => r.fulfill({ json: {
    id: 123, role: 'assistant', topic: 'default', agent: 'agy', status: 'done', content: 'Done',
    stats: { backend: 'antigravity:custom-agy' },
  } }));
  await otherTab.route('**/quota/provider/custom-agy', r => {
    expect(r.request().postDataJSON()).toEqual({ turn_id: 123 });
    return r.fulfill({ json: { status: 'ok', raw: 12, used_percent: 12 } });
  });
  await otherTab.goto('/');
  const reading = await otherTab.evaluate(async () => {
    await bootBannerSettled;
    _providerMetadata['custom-agy'] = { label: 'AGY', gauge: { type: 'antigravity' } };
    resolveQuotaProvider = async () => 'custom-agy';
    const item = { id: 123, topic: 'default', agent: 'agy', status: 'pending' };
    await trackQuotaForPendingTurn(item.id, item.topic, item.agent);
    const bubble = document.createElement('div');
    document.getElementById('messages').appendChild(bubble);
    await replacePendingWithStoredItem(item, bubble);
    return quotaStateFor('custom-agy').raw;
  });
  expect(reading).toBe(12);
});

test('inactive Codex providers cannot repaint the visible quota gauge', async ({ page }) => {
  await mockShell(page);
  await page.goto('/');
  await page.evaluate(() => {
    for (const provider of ['openai', 'openai_pers']) {
      _providerMetadata[provider] = { gauge: { type: 'codex' } };
    }
    setVisibleQuotaBackend('openai_pers');
    renderQuotaLoaded('openai_pers', { pct: 7, sevenDay: { pct: 19 } });
    renderQuotaLoaded('openai', { pct: 23, sevenDay: { pct: 42 } });
  });
  const sevenDay = page.locator('#codex-7d-label');
  await expect(sevenDay).toHaveText('19');

  await page.evaluate(() => setVisibleQuotaBackend('openai'));
  await expect(sevenDay).toHaveText('42');
  await page.evaluate(() => {
    showQuotaError('openai_pers', 'auth');
    updateSevenDayGauge('openai_pers');
  });
  await expect(sevenDay).toHaveText('42');

  await page.evaluate(() => setVisibleQuotaBackend('openai_pers'));
  await expect(sevenDay).toHaveText('—');
});

test('Squid usage gauge shows daily tokens for the selected provider', async ({ page }) => {
  await mockShell(page);
  await page.route('**/quota/provider/work?*', route => route.fulfill({
    json: {
      status: 'ok',
      daily: Array.from({ length: 7 }, (_, index) => ({
        date: `2026-12-0${index + 1}`, input_tokens: index === 0 ? 1_500 : index * 10, output_tokens: index,
      })),
    },
  }));
  let releasePresets;
  const pendingPresets = new Promise(resolve => { releasePresets = resolve; });
  await page.route('**/stats/filter-presets', async route => {
    await pendingPresets;
    await route.fulfill({
      json: [{ id: 41, name: 'Saved default', is_default: true, state: { time: { period: 'hourly', days: 1 } } }],
    });
  });
  await page.route('**/stats/filters', route => route.fulfill({ json: { agents: [], topics: [] } }));
  await page.route('**/stats?*', route => route.fulfill({ json: [] }));
  await page.goto('/');
  await page.evaluate(async () => {
    await bootBannerSettled;
    _providerMetadata.work = { label: 'Work', color: '#336699', gauge: { type: 'squid' } };
    resolveActiveQuotaBackend = async () => 'work';
    await updateActiveQuotaGauge();
  });
  await expect(page.locator('#squid-usage-label')).toHaveText('2K · 7d');
  const bars = page.locator('#squid-usage-bars span');
  await expect(bars).toHaveCount(7);
  await expect(bars.first()).toHaveCSS('background-color', 'rgb(51, 102, 153)');
  await page.route('**/quota/provider/other?*', route => route.fulfill({
    json: { daily: [{ input_tokens: 30, output_tokens: 12 }] },
  }));
  await page.route('**/quota/provider/unused?*', route => route.fulfill({
    json: { daily: [{ input_tokens: 0, output_tokens: 0 }] },
  }));
  await page.evaluate(() => {
    _providerMetadata.unused = { label: 'Unused', gauge: { type: 'squid' } };
    _providerMetadata.other = { label: 'Other', gauge: { type: 'squid' } };
    toggleProcPopup();
  });
  const rows = page.locator('#proc-status-popup .quota-status-row');
  const work = rows.filter({ hasText: 'Work' });
  await expect(work.locator('.quota-status-value')).toHaveText('2K');
  await expect(work.locator('.quota-status-detail')).toHaveText('tokens · 7d');
  await expect(rows.filter({ hasText: 'Other' }).locator('.quota-status-value')).toHaveText('42');
  await page.waitForFunction(() => quotaSnapshots.unused?.status === 'loaded');
  await expect(rows.filter({ hasText: 'Unused' })).toHaveCount(0);
  await page.evaluate(() => toggleProcPopup());
  await page.locator('#squid-usage-display').click();
  await expect(page.locator('#squid-usage-details')).toContainText('1,731 tokens');
  await expect(page.getByText('Only Squid runs using this provider setup count here. Each setup has its own total, even when setups use the same vendor.')).toBeVisible();
  await page.locator('#squid-usage-display').press('Escape');
  await expect(page.locator('#squid-usage-details')).toBeHidden();
  const presetsRequest = page.waitForRequest(req => new URL(req.url()).pathname === '/stats/filter-presets');
  await page.locator('.nav-tab[data-view="stats"]').click();
  await presetsRequest;
  await page.locator('.nav-tab[data-view="chat"]').click();
  await page.locator('#squid-usage-display').click();
  const request = page.waitForRequest(req => new URL(req.url()).pathname === '/stats');
  await page.getByRole('button', { name: 'View provider token stats' }).click();
  const query = new URL((await request).url()).searchParams;
  expect(query.get('provider')).toBe('work');
  expect(query.get('period')).toBe('turn');
  expect(query.get('days')).toBe('0');
  expect(query.get('hours')).toBe('3');
  expect(query.get('status')).toBe('done');
  expect(query.get('chart_metrics')).toBe('tokens_in,cache_hit_rate');
  releasePresets();
  await expect(page.locator('#stats-preset-select option[value="41"]')).toHaveCount(1);
  await expect(page.locator('#stats-preset-select')).toHaveValue('__deepdive');
  const providerFilter = page.locator('#sf-provider-toggle');
  await expect(providerFilter).toHaveText('Work');
  await providerFilter.click();
  await expect(page.getByRole('checkbox', { name: 'Work (work)' })).toBeChecked();
  const combinedRequest = page.waitForRequest(req => new URL(req.url()).pathname === '/stats');
  const claude = page.getByRole('checkbox', { name: 'Claude (anthropic)' });
  await claude.check();
  expect(new URL((await combinedRequest).url()).searchParams.get('provider')).toBe('anthropic,work');
  await expect(providerFilter).toHaveText('2 Providers');
  const singleRequest = page.waitForRequest(req => new URL(req.url()).pathname === '/stats');
  await claude.uncheck();
  expect(new URL((await singleRequest).url()).searchParams.get('provider')).toBe('work');
  await expect(providerFilter).toHaveText('Work');
  const clearedRequest = page.waitForRequest(req => new URL(req.url()).pathname === '/stats');
  await page.getByRole('checkbox', { name: 'Work (work)' }).uncheck();
  expect(new URL((await clearedRequest).url()).searchParams.has('provider')).toBe(false);
  await expect(providerFilter).toHaveText('All Providers');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => navigateView('chat'));
  await page.locator('#squid-usage-display').click();
  const popup = page.locator('#squid-usage-details');
  await expect(popup).toHaveCSS('position', 'fixed');
  await expect(popup).toHaveCSS('left', '12px');
  await expect(popup).toHaveCSS('right', '12px');
  await expect(popup.locator('p')).toHaveCSS('max-width', 'none');
});

test('mobile light theme keeps gauge and inactive context numbers legible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('squid.theme', 'light'));
  await mockShell(page);
  await page.route('**/quota/provider/*', route => route.fulfill({
    json: { status: 'ok', raw: 42, used_percent: 42 },
  }));
  await page.goto('/');
  const track = page.locator('#quota-pie circle').first();
  await expect(track).toHaveCSS('stroke', 'rgb(213, 207, 196)');
  await expect(page.locator('#quota-pie .quota-pie-text')).toHaveCSS('fill', 'rgb(41, 39, 35)');
  const count = page.locator('#pin-count');
  await count.evaluate(el => {
    el.textContent = '1';
    el.classList.add('visible');
  });
  await expect(count).toBeVisible();
  await expect(count).toHaveCSS('color', 'rgb(41, 39, 35)');
  await expect(count).toHaveCSS('background-color', 'rgb(213, 207, 196)');
  await page.locator('#quota-display').evaluate(el => el.classList.add('error'));
  await expect(track).toHaveCSS('stroke', 'rgb(177, 46, 37)');
});

test('light mobile gauges fit live percentages and reset times', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => localStorage.setItem('squid.theme', 'light'));
  await mockShell(page);
  await page.goto('/');
  await page.evaluate(async () => {
    await bootBannerSettled;
    _providerMetadata.openai_pers = { gauge: { type: 'codex' } };
    setVisibleQuotaBackend('openai_pers');
    renderQuotaLoaded('openai_pers', {
      pct: 100, resetAt: Date.now() + 10980000,
      sevenDay: { pct: 62, resetAt: Date.now() + 216000000 },
    });
  });
  await expect(page.locator('#codex-7d-label')).toHaveText('62');
  await expect(page.locator('#codex-5h-pct')).toHaveText('100');
  await expect(page.locator('#codex-quota-label')).toHaveCSS('color', 'rgb(41, 39, 35)');
  for (const number of await page.locator('#codex-quota-display .quota-pie-text').all()) {
    const box = await number.boundingBox();
    const gauge = await number.locator('..').boundingBox();
    expect(gauge).toMatchObject({ width: 18, height: 18 });
    expect(box.height).toBeGreaterThanOrEqual(9);
    expect(box.width).toBeLessThan(gauge.width);
  }
  expect(await page.locator('#hamburger-btn').evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(360);
});
