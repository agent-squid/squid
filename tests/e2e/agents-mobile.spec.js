const { test, expect } = require('@playwright/test');

test.use({ serviceWorkers: 'block' });

async function mockApp(page) {
  await page.route('**/health', r => r.fulfill({ json: {
    status: 'ok',
    backends: {},
    harnesses: [
      { id: 'claude', label: 'Claude Code', installed: true, protocol: 'stdio', default_provider: 'anthropic', compatible_providers: ['anthropic'], effort: { levels: { low: 'Quick', high: 'Thorough' }, models: { 'no-thinking': {} } } },
      { id: 'opencode', label: 'OpenCode', installed: true, protocol: 'stdio', default_provider: 'openai', compatible_providers: ['openai'] },
    ],
    providers: {
      anthropic: { label: 'Anthropic', auth_type: 'api_key', missing_secrets: [], models: ['claude-sonnet-4-6'], color: '#d97757' },
      openai: { label: 'OpenAI', auth_type: 'api_key', missing_secrets: ['OPENAI_API_KEY'], models: ['gpt-5'], color: '#74aa9c' },
    },
  } }));
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'dev', harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6' },
    { name: 'review', harness: 'opencode', provider: 'openai', model: 'gpt-5' },
  ] }));
  await page.route('**/history**', r => r.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/queue', r => r.fulfill({ json: [] }));
  await page.route('**/processes', r => r.fulfill({ json: [] }));
  await page.route('**/topics', r => r.fulfill({ json: [] }));
  await page.route('**/topics/**', r => r.fulfill({ json: {} }));
  await page.route('**/quota/**', r => r.fulfill({ json: {} }));
  await page.route('**/creds/**', r => r.fulfill({ json: {} }));
}

async function navigateToAgentsMobile(page) {
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Agents' }).click();
  await expect(page.locator('#view-agents')).toHaveClass(/active/);
}

async function expectAgentFormAtBottom(page) {
  const view = await page.locator('#view-agents').boundingBox();
  const form = await page.locator('#agent-form').boundingBox();
  const list = await page.locator('#agents-list').boundingBox();
  expect(view.y + view.height - form.y - form.height).toBeLessThan(32);
  expect(form.y - list.y - list.height).toBeLessThan(10);
  await expect(page.locator('#agent-form')).toBeInViewport({ ratio: 1 });
}

test.describe('agents view — mobile', () => {
  test.use({ viewport: { width: 390, height: 844 } }); // iPhone 14 size

  test('mobile headers align with Files and Community has a small inset', async ({ page }) => {
    await mockApp(page);
    await page.goto('/');
    await page.locator('#hamburger-btn').click();
    await page.locator('#hamburger-menu').getByRole('button', { name: 'Files' }).click();
    await expect(page.locator('#file-modal-box')).toBeVisible();
    const files = await page.locator('#file-modal-box').boundingBox();
    const contentTop = selector => page.locator(selector).evaluate(el =>
      el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).paddingTop));
    const filesTop = await contentTop('#view-files #file-modal-header');
    for (const [name, selector, inset = 0] of [
      ['Agents', '#agents-tabs'], ['Topics', '#topics-header'], ['Stats', '#stats-presets'],
      ['Community', '#view-community iframe', 2], ['Settings', '#config-editor-header'],
      ['Squid Flow', '#view-flow > h4:first-child'],
    ]) {
      await page.locator('#hamburger-btn').click();
      await page.locator('#hamburger-menu').getByRole('button', { name, exact: true }).click();
      const header = page.locator(selector);
      await expect(header).toBeVisible();
      expect(Math.abs((await header.boundingBox()).y - files.y - inset), name).toBeLessThan(1);
      if (name === 'Topics') expect(await contentTop('#topics-header-top')).toBeCloseTo(filesTop, 1);
      if (name === 'Squid Flow') expect(await contentTop(selector)).toBeCloseTo(filesTop, 1);
    }
  });

  test('agent form fields layout in 2 rows', async ({ page }) => {
    await mockApp(page);
    await page.goto('/');
    await navigateToAgentsMobile(page);
    await page.waitForSelector('#agents-list table');

    await expectAgentFormAtBottom(page);
    const layout = await page.evaluate(() => {
      const row = document.querySelector('.agent-form-row');
      if (!row) return null;
      const style = getComputedStyle(row);
      const controls = [
        '#af-name',
        '#af-harness',
        '#af-provider',
        '#af-model',
        '#af-cwd',
        '.agent-form-row button[type=submit]',
      ].map(selector => {
        const el = document.querySelector(selector);
        const rect = el.getBoundingClientRect();
        return { selector, top: Math.round(rect.top), width: Math.round(rect.width) };
      });
      return { gridAreas: style.gridTemplateAreas, controls };
    });

    expect(layout.gridAreas).toContain('name');
    expect(layout.gridAreas).toContain('harness');
    expect(layout.gridAreas).toContain('provider');
    expect(layout.gridAreas).toContain('save');
    expect(layout.gridAreas).toContain('model');
    expect(layout.gridAreas).toContain('picker');
    expect(layout.gridAreas).toContain('cwd');
    expect(layout.gridAreas).toContain('status');
    expect(new Set(layout.controls.map(c => c.top)).size).toBe(2);

    const bySelector = Object.fromEntries(layout.controls.map(c => [c.selector, c.top]));
    expect(bySelector['#af-name']).toBe(bySelector['#af-harness']);
    expect(bySelector['#af-harness']).toBe(bySelector['#af-provider']);
    expect(bySelector['#af-model']).toBe(bySelector['#af-cwd']);
    expect(bySelector['#af-cwd']).toBe(bySelector['.agent-form-row button[type=submit]']);
    expect(bySelector['#af-name']).toBeLessThan(bySelector['#af-model']);

    const byWidth = Object.fromEntries(layout.controls.map(c => [c.selector, c.width]));
    expect(byWidth['#af-name']).toBeGreaterThanOrEqual(88);
    expect(byWidth['#af-harness']).toBeGreaterThanOrEqual(105);
    expect(byWidth['#af-provider']).toBeLessThanOrEqual(112);

    // Verify status is on its own row (all cells in that row are "status")
    const rows = layout.gridAreas.split('"').filter(s => s.trim());
    const statusRow = rows.find(r => r.includes('status'));
    expect(statusRow).toBeTruthy();
    expect(statusRow.trim().split(/\s+/).every(w => w === 'status')).toBe(true);
  });

  test('runtime column shows the harness and provider on mobile', async ({ page }) => {
    await mockApp(page);
    await page.goto('/');
    await navigateToAgentsMobile(page);

    const agents = page.locator('#agents-list table');
    await expect(agents.getByRole('columnheader', { name: /Runtime/ })).toBeVisible();
    await expect(agents.getByRole('cell', { name: 'claude / anthropic' })).toBeVisible();
    await expect(agents.getByRole('cell', { name: 'opencode / openai' })).toBeVisible();
  });
});


test('configured effort resets on model changes and fits mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page);
  await page.goto('/');
  await navigateToAgentsMobile(page);
  await page.locator('#af-harness').selectOption('claude');
  const effort = page.locator('#af-effort');
  await expect(effort).toBeEnabled();
  await expect(effort.locator('option')).toHaveText(['Default', 'Quick', 'Thorough']);
  await effort.selectOption('high');
  await page.locator('#af-model').fill('no-thinking');
  await expect(effort).toBeDisabled();
  await expect(effort).toHaveValue('');
  await page.locator('#af-model').fill('claude-sonnet-4-6');
  await expect(effort).toBeEnabled();
  await expect(effort).toHaveValue('');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const model = await page.locator('#af-model').boundingBox();
    const box = await effort.boundingBox();
    expect(Math.abs(model.y - box.y)).toBeLessThan(2);
    expect(model.width).toBeGreaterThan(box.width * 1.5);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
  let saved;
  await page.route('**/config/agents', async r => {
    if (r.request().method() === 'POST') {
      saved = r.request().postDataJSON();
      await r.fulfill({ json: { ok: true, sessions_cleared: [] } });
    } else await r.fulfill({ json: [] });
  });
  await page.locator('#af-name').fill('new-agent');
  await effort.selectOption('high');
  await page.locator('.agent-save-btn').click();
  await expect.poll(() => saved?.effort).toBe('high');
});


test('agent list shows effort with runtime default model', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page);
  await page.route('**/config/agents', r => r.fulfill({ json: [
    { name: 'default-model', harness: 'claude', provider: 'anthropic', model: null, effort: 'high' },
  ] }));
  await page.goto('/');
  await navigateToAgentsMobile(page);
  await expect(page.locator('#agents-list .agent-model')).toHaveText('Default / Thorough');
});

for (const [harness, name, id, directory] of [
  ['codex', 'Codex', 'cope', '.codex'],
  ['claudecode', 'Claude', 'clape', '.claude'],
]) {
  test(`configured ${name} login shows its status and authenticates from chat`, async ({ page }) => {
    const home = `/home/operator/.squid/provider-homes/${id}/${directory}`;
    await mockApp(page);
    await page.route('**/health', route => route.fulfill({ json: {
      status: 'ok',
      harnesses: [
        { id: harness, label: name, installed: true, default_provider: id, compatible_providers: [id] },
      ],
      providers: {
        host: { label: `${name} Host`, auth_type: 'subscription', subscription_harness: harness },
        [id]: {
          label: `${name} Personal`, auth_type: 'subscription',
          subscription_harness: harness, dedicated_login: true, codex_home: home,
          codex_signed_in: false, subscription_needs_verification: harness === "claudecode",
        },
      },
    } }));
    const selectedAgent = harness === 'claudecode' ? 'claude' : 'codex';
    await page.route('**/config/agents', route => route.fulfill({ json: [
      { name: selectedAgent, harness, provider: id, dedicated_login: true },
    ] }));
    await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'sse' } }));
    await page.route('**/auth/session', route => route.fulfill({
      status: 400,
      json: { error: 'Fixture stopped before contacting a login service' },
    }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await navigateToAgentsMobile(page);
    await page.locator('#providers-tab').click();
    const catalog = page.locator('#providers-catalog');
    const host = catalog.locator('.bcat-row').filter({ hasText: `${name} Host` });
    await expect(host.getByText('Uses host login')).toBeVisible();
    const provider = catalog.locator('.bcat-row').filter({ hasText: `${name} Personal` });
    await expect(provider.getByText(`Separate ${name} login`)).toBeVisible();
    await expect(catalog.getByRole('checkbox')).toHaveCount(0);
    const homeLink = provider.getByRole('link', { name: `${name} auth home` });
    await expect(homeLink).toBeVisible();
    await expect(homeLink).toHaveAttribute('data-path', home);
    await expect(provider).toContainText(harness === 'claudecode' ? 'Account needs verification' : 'Signed out');
    await expect(catalog.getByRole('button', { name: /Sign in/ })).toHaveCount(0);
    await page.locator('#hamburger-btn').click();
    await page.locator('#hamburger-menu').getByRole('button', { name: 'Chat', exact: true }).click();
    const slashRequest = page.waitForRequest(req => new URL(req.url()).pathname === '/auth/session');
    await page.locator('#input').fill(`#test@${selectedAgent} /login`);
    await page.locator('#input').press('Enter');
    expect((await slashRequest).postDataJSON()).toMatchObject({ harness, provider: id, mode: 'login' });
    await expect(page.locator('#auth-panel-agy-keychain-hint')).toBeHidden();
  });
}

test('dedicated AGY profile opens setup and keeps quick OAuth available', async ({ page }) => {
  await mockApp(page);
  await page.route('**/health', route => route.fulfill({ json: {
    status: 'ok',
    harnesses: [{ id: 'antigravity', label: 'Antigravity', installed: true,
      default_provider: 'google', compatible_providers: ['google', 'google_pers'] }],
    providers: {
      google: { label: 'Google', auth_type: 'subscription', subscription_harness: 'antigravity' },
      google_pers: { label: 'Google Personal', auth_type: 'subscription',
        subscription_harness: 'antigravity', dedicated_login: true },
    },
  } }));
  await page.route('**/config/agents', route => route.fulfill({ json: [
    { name: 'agy', harness: 'antigravity', provider: 'google', dedicated_login: false },
    { name: 'agype', harness: 'antigravity', provider: 'google_pers', dedicated_login: true },
  ] }));
  await page.route('**/config/realtime', route => route.fulfill({ json: { transport: 'sse' } }));
  let releaseAuthStart;
  const authStart = new Promise(resolve => { releaseAuthStart = resolve; });
  await page.route('**/auth/session', async route => {
    await authStart;
    await route.fulfill({ json: { id: 'agy-fixture-session', command: 'agy' } });
  });
  await page.route('**/auth/session/agy-fixture-session/**', route => route.fulfill({ json: { ok: true } }));
  const signInUrl = 'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=fixture'
    + '&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&scope=' + 'x'.repeat(490)
    + '&state=fixture-state';
  const urlRows = signInUrl.match(/.{1,41}/g).map(row => ' \x1b[4m' + row + '\x1b[m');
  const frame = [
    'Your browser should open automatically. If not:', '', ...urlRows, '',
    "If you aren't automatically redirected, paste", 'the authorization code below:', '',
  ].join('\r\n');
  let releaseSignInOutput;
  const signInOutput = new Promise(resolve => { releaseSignInOutput = resolve; });
  await page.route('**/auth/session/agy-fixture-session/events', async route => {
    await signInOutput;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: `event: data\ndata: ${Buffer.from(frame).toString('base64')}\n\n`,
    });
  });
  const authRequest = () => page.waitForRequest(req => new URL(req.url()).pathname === '/auth/session');
  const target = { harness: 'antigravity', provider: 'google_pers' };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await navigateToAgentsMobile(page);

  await page.locator('#providers-tab').click();
  const catalogSetup = authRequest();
  await page.locator('#providers-catalog').getByRole('button', { name: 'Open AGY setup' }).click();
  expect((await catalogSetup).postDataJSON()).toMatchObject({ ...target, mode: 'setup' });
  await expect(page.locator('#auth-panel')).toBeVisible();
  const quickSignIn = page.locator('#auth-panel').getByRole('button', { name: 'Quick Google sign-in' });
  try {
    await expect(quickSignIn).toBeDisabled();
  } finally {
    releaseAuthStart();
  }
  await expect(quickSignIn).toBeEnabled();
  const keychainHint = page.locator('#auth-panel-agy-keychain-hint');
  await expect(keychainHint).toBeVisible();
  await expect(keychainHint).toContainText('click Cancel');
  await expect(page.locator('#codex-device-login')).toBeHidden();
  const terminal = page.locator('#auth-panel-term');
  expect((await terminal.boundingBox()).height).toBeGreaterThan(500);
  const openLink = page.locator('#auth-panel-keypad a:has(+ [data-auth-key="enter"])');
  try {
    await expect(openLink).toBeHidden();
  } finally {
    releaseSignInOutput();
  }
  await expect(openLink).toHaveAttribute('href', signInUrl);
  await page.context().route(signInUrl, route => route.fulfill({ body: 'Sign-in fixture' }));
  const [signInPage] = await Promise.all([page.waitForEvent('popup'), openLink.click()]);
  await expect(signInPage).toHaveURL(signInUrl);
  await signInPage.close();
  await page.setViewportSize({ width: 390, height: 240 });
  const keypad = page.getByRole('button', { name: 'Enter', exact: true });
  await keypad.scrollIntoViewIfNeeded();
  await expect(keypad).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#auth-panel-cancel-btn').click();

  const setup = authRequest();
  await page.locator('#input').fill('#test@agype /login');
  await page.locator('#input').press('Enter');
  expect((await setup).postDataJSON()).toMatchObject({ ...target, mode: 'setup' });
  await expect(page.locator('#auth-panel-title')).toContainText('google_pers');
  await expect(page.locator('#codex-device-login')).toBeHidden();
  await expect(keychainHint).toBeVisible();
  await page.locator('#auth-panel-term .xterm-helper-textarea').press('Escape');
  await expect(page.locator('#auth-panel')).toBeVisible();

  const oauth = authRequest();
  await page.locator('#auth-panel').getByRole('button', { name: 'Quick Google sign-in' }).click();
  expect((await oauth).postDataJSON()).toMatchObject({ ...target, mode: 'login' });
  await expect(page.locator('#codex-device-login')).toBeVisible();
  await expect(page.locator('#codex-device-link')).toHaveAttribute('href', signInUrl);
  await expect(keychainHint).toBeVisible();
  await page.locator('#auth-panel-cancel-btn').click();

  const hostSetup = authRequest();
  await page.locator('#input').fill('#test@agy /login');
  await page.locator('#input').press('Enter');
  expect((await hostSetup).postDataJSON()).toMatchObject({ harness: 'antigravity', mode: 'setup' });
  expect((await hostSetup).postDataJSON()).not.toHaveProperty('provider');
  await expect(page.locator('#auth-panel-title')).toContainText('Host login');
  const docsOnly = await page.evaluate(() => {
    const text = 'Learn more: https://docs.cloud.google.com/gemini/enterprise\n└────\n>';
    const lines = text.split('\n');
    return agySetupWebUrl({
      length: lines.length, baseY: 0, cursorY: 1,
      getLine: index => ({ isWrapped: false, translateToString: () => lines[index] }),
    });
  });
  expect(docsOnly).toBeNull();
  await expect(page.locator('#codex-device-login')).toBeHidden();
});

function savedPeer(host) {
  const groups = [...new Set(Object.values(host.providers))].map(provider => {
    const names = host.agents.filter(a => host.providers[a] === provider);
    const accounts = names.map(a => host.accounts?.[a]);
    return { provider, enabled: !host.importProviders || host.importProviders.includes(provider),
      agents: names.map(name => ({ name, label: '@' + (host.aliases?.[name]?.name || host.prefix + '_' + name),
        selected: !host.removed?.includes(name) })),
      choices: accounts[0]?.choices || [], manual: host.accounts ? names : [], changes: [], automatic: [],
      local: accounts[0]?.local || '', mixed: new Set(accounts.map(a => a?.local)).size > 1 };
  });
  return { ...host, groups, review: 'saved' };
}

test('remote settings show a generated key once and list discovered aliases', async ({ page }) => {
  await mockApp(page);
  let hosts = [];
  await page.route('**/config/peers', r => r.fulfill({ json: { keys: [{ id: "abc", name: "Office" }], hosts: hosts.map(savedPeer) } }));
  await page.route('**/config/peers/keys', r => r.fulfill({ json: { token: 'one-time-value' } }));
  await page.route('**/config/peers/hosts', r => {
    const { host, prefix, importProviders, cached, targets } = r.request().postDataJSON();
    if (cached) {
      hosts[0].accounts.codex.local = targets[0];
      return r.fulfill({ json: { ok: true } });
    }
    expect(importProviders).toEqual(['remote', 'work']);
    hosts = [{ host, prefix, agents: ['codex', 'review'], providers: { codex: 'remote', review: 'remote' },
      accounts: { codex: { gauge: 'codex', choices: ['personal'] },
        review: { gauge: 'codex', choices: ['personal'], local: 'personal' } } }];
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.evaluate(() => switchView('agents'));
  const panel = page.locator('#peer-settings');
  const remote = page.getByRole('tab', { name: 'Remotes' });
  await expect(panel).toBeHidden();
  await remote.click();
  await expect(page.locator('#config-editor-actions')).toBeHidden();
  await expect(page.locator('#config-editor-scroll')).toBeHidden();
  await expect(page.locator('#settings-update-check')).toBeHidden();
  const incoming = panel.getByRole('region', { name: 'Accept requests' });
  const outgoing = panel.getByRole('region', { name: 'Send requests' });
  await expect(incoming.getByText('API key · Office')).toBeVisible();
  await incoming.getByLabel('Key name').fill('laptop');
  await panel.getByText('Generate API key').click();
  await expect(panel.getByLabel('New API key')).toHaveValue('one-time-value');
  await remote.press('ArrowLeft');
  await page.locator('#restart-modal-cancel').click();
  await expect(panel.getByLabel('New API key')).toHaveValue('one-time-value');
  await remote.press('ArrowLeft');
  await page.locator('#restart-modal-confirm').click();
  await expect(page.locator('#providers-tab')).toHaveAttribute('aria-selected', 'true');
  await remote.click();
  await expect(panel.getByLabel('New API key')).toHaveValue('');
  await panel.getByLabel('Host name').fill('desk');
  await expect(panel.getByLabel('Alias prefix')).toHaveAttribute('placeholder', 'desk_');
  await outgoing.getByLabel('Host address').fill('kande-azure-2.kangaroo-betelgeuse.ts.net:443');
  await panel.getByLabel('Remote API key').fill('test-token');
  await panel.getByLabel('Providers (optional)').fill('remote, work');
  await panel.getByText('Add host').click();
  await expect(outgoing.locator('#peer-list')).toContainText('@desk_review');
  for (const width of [900, 375]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(panel).toBeVisible();
    await expect(panel.locator('.peer-host[open]')).toHaveCount(1);
    await expect(panel.locator('.peer-providers')).toBeVisible({ visible: width > 700 });
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await expect(panel.locator('select')).toHaveCount(1);
  await expect(panel.locator('option:checked')).toHaveText('Keep mixed settings');
  await outgoing.locator('summary').filter({ hasText: 'Alias prefix' }).click();
  await outgoing.getByLabel('New prefix').fill('r');
  const pending = outgoing.getByLabel('Unsaved changes');
  await expect(pending).toBeVisible();
  await panel.getByLabel('Quota account for desk/remote').selectOption('personal');
  await outgoing.getByText('Save prefix').click();
  await expect(panel.getByRole('status')).toContainText('Save or cancel provider changes');
  await panel.locator('.peer-review').getByText('Save', { exact: true }).click();
  await expect(panel.locator('option:checked')).toHaveText('Share with personal');
  await expect(panel.getByLabel('Remote API key')).toHaveValue('');
  await page.route('**/config/peers/aliases', r => {
    const { aliasPrefix } = r.request().postDataJSON();
    hosts[0].aliasPrefix = aliasPrefix;
    hosts[0].aliases = Object.fromEntries(hosts[0].agents.map(agent =>
      [agent, { name: aliasPrefix + agent, enabled: true }]));
    return r.fulfill({ json: { ok: true } });
  });
  await expect(outgoing.getByLabel('New prefix')).toHaveValue('r');
  await expect(pending).toBeVisible();
  await outgoing.getByText('Save prefix').click();
  await expect(pending).toBeHidden();
  await expect(outgoing.locator('#peer-list')).toContainText('@rreview');
});

test('desktop agent form keeps Save on the same row and explains fields', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 700 });
  await mockApp(page);
  await page.goto('/');
  await page.locator('.nav-tab[data-view="agents"]').click();
  await page.waitForSelector('#agents-list table');
  await expectAgentFormAtBottom(page);
  const centers = await page.evaluate(() => ['#af-name', '#af-cwd', '.agent-form-row button[type=submit]']
    .map(selector => { const r = document.querySelector(selector).getBoundingClientRect(); return Math.round(r.top + r.height / 2); }));
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2);
  for (const id of ['af-name', 'af-harness', 'af-provider', 'af-model', 'af-effort', 'af-cwd']) {
    await expect(page.locator('#' + id)).toHaveAttribute('title', /.{30,}/);
  }
});

test('remote quota refresh follows the recorded match and skips unknown accounts', async ({ page }) => {
  await mockApp(page);
  await page.route('**/config/peers/turn/*', r => r.fulfill({
    json: r.request().url().endsWith('/42') ? { provider: 'local_personal' } : {},
  }));
  await page.goto('/');
  const calls = await page.evaluate(async () => {
    const reads = [];
    _agentsCache = [{ name: 'desk_codex', destination: 'desk:443/codex', provider: 'same_name' }];
    fetchQuotaForBackend = async provider => reads.push(provider);
    const initial = await resolveQuotaProvider('squid', 'desk_codex');
    await refreshRemoteQuota(41);
    await refreshRemoteQuota(42);
    return { initial, reads };
  });
  expect(calls).toEqual({ initial: null, reads: ['local_personal'] });
});

test('leaving Agents while key generation is pending requires confirmation', async ({ page }) => {
  await mockApp(page);
  await page.route('**/config/peers', r => r.fulfill({ json: { keys: [], hosts: [] } }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/config/peers/keys', async r => {
    await gate;
    await r.fulfill({ json: { token: 'secret' } });
  });
  await page.goto('/');
  await page.evaluate(() => switchView('agents'));
  await page.getByRole('tab', { name: 'Remotes' }).click();
  await page.getByLabel('Key name').fill('desk');
  const started = page.waitForRequest('**/config/peers/keys');
  await page.getByText('Generate API key').click();
  await started;
  await page.evaluate(() => navigateView('chat'));
  await expect(page.locator('#restart-modal-title')).toContainText('one-time API key');
  await page.locator('#restart-modal-cancel').click();
  release();
  await expect(page.getByLabel('New API key')).toHaveValue('secret');
  await page.evaluate(() => navigateView('chat'));
  await page.locator('#restart-modal-confirm').click();
  await expect(page.locator('#view-chat')).toBeVisible();
  await expect(page.locator('#peer-secret input')).toHaveValue('');
});

test('remote cancellation stays pending until explicitly abandoned', async ({ page }) => {
  await mockApp(page);
  await page.route('**/config/realtime', r => r.fulfill({ json: { transport: 'sse' } }));
  await page.route('**/cmd', r => r.fulfill({ json: { ok: true, pending: true } }));
  let posts = 0;
  await page.route('**/chat/47/abandon', r => { posts++; return r.fulfill({ json: { ok: true } }); });
  await page.goto('/');
  await page.evaluate(() => messages.append(makeWipBubble({
    id: 47, topic: 'test', agent: 'desk_echo', destination: 'desk:443/echo', status: 'pending',
  })));
  const bubble = page.locator('.msg-thinking[data-msg-id="47"]');
  await bubble.locator('.thinking-kill-btn').click();
  await expect(bubble).toContainText('Waiting for remote cancellation');
  await bubble.getByText('Abandon locally').click();
  await page.locator('#restart-modal-cancel').click();
  expect(posts).toBe(0);
  await bubble.getByText('Abandon locally').click();
  await page.locator('#restart-modal-confirm').click();
  await expect.poll(() => posts).toBe(1);
});

test('Agents edits a remote alias locally and keeps disabled agents visible', async ({ page }) => {
  await mockApp(page);
  const agent = { name: 'rcodex', backend: 'squid', harness: 'squid', destination: 'desk:443/codex',
    remoteAgent: 'codex', remoteHost: 'desk', enabled: true };
  await page.route('**/config/agents', route => route.fulfill({
    json: route.request().headers()['x-squid-inventory'] || agent.enabled ? [agent] : [],
  }));
  await page.route('**/config/peers/aliases', route => {
    const data = route.request().postDataJSON();
    expect(data).toEqual({ name: 'review', enabled: false, prefix: 'desk', agent: 'codex' });
    Object.assign(agent, { name: data.name, enabled: data.enabled });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.evaluate(() => switchView('agents'));
  const edit = page.getByRole('button', { name: 'Edit alias' });
  await expect(edit).toHaveText('✎');
  await page.locator('#af-name').fill('draft');
  await edit.click();
  await expect(page.locator('#af-name')).toHaveValue('rcodex');
  for (const id of ['harness', 'provider', 'model', 'model-picker', 'effort', 'home-mode', 'cwd']) {
    await expect(page.locator('#af-' + id)).toBeDisabled();
  }
  await page.locator('#af-cancel').click();
  await expect(page.locator('#af-name')).toHaveValue('draft');
  await expect(page.locator('#af-cwd')).toBeEnabled();
  await edit.click();
  await page.getByLabel('Local alias').fill('review');
  await page.locator('#af-enabled').uncheck();
  await page.locator('#agent-form button[type=submit]').click();
  await expect(page.locator('#agents-list tr').filter({ hasText: 'review' })).toContainText('Disabled');
});

test('remote account choices follow manual refresh and retain the remote gauge', async ({ page }) => {
  await mockApp(page);
  const account = { gauge: 'squid', choices: ['claude_personal'] };
  const host = { host: 'desk:443', prefix: 'desk', agents: ['worker'],
    providers: { worker: 'enterprise' }, accounts: { worker: account } };
  const requests = [];
  let releaseSave;
  const saving = new Promise(resolve => { releaseSave = resolve; });
  await page.route('**/config/peers', r => r.fulfill({ json: { keys: [], hosts: [savedPeer(host), savedPeer({ ...host, prefix: "second", host: "second:443" })] } }));
  await page.route('**/config/peers/hosts', async r => {
    requests.push(r.request().postDataJSON());
    if (requests.at(-1).cached) {
      await saving;
      account.local = requests.at(-1).targets[0];
      return r.fulfill({ json: { ok: true } });
    }
    if (requests.at(-1).preview) return r.fulfill({ json: {
      review: 'snapshot', groups: [{ provider: 'enterprise', enabled: true, agents: [
          { name: 'worker', label: '@desk_worker', selected: true },
          { name: 'review', label: '@desk_review', selected: true }],
        changes: ['Added · @desk_review'], automatic: [], manual: ['worker', 'review'],
        choices: ['codex_personal'], local: 'codex_personal' }],
    } });
    Object.assign(account, { local: null, choices: ['codex_personal'], changed: true });
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.evaluate(() => switchView('agents'));
  await page.getByRole('tab', { name: 'Remotes' }).click();
  const panel = page.locator('#peer-settings');
  const desk = panel.locator('[data-prefix="desk"] > summary');
  const second = panel.locator('[data-prefix="second"] > summary');
  await expect(panel.locator('.peer-host[open]')).toHaveCount(0);
  await expect(desk.locator('code')).toHaveText('desk_');
  await expect(desk).toContainText('1 provider · 1 agent');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(desk.locator('.peer-agents')).toBeVisible();
  expect((await desk.boundingBox()).height).toBeGreaterThanOrEqual(48);
  expect(await panel.locator('#peer-list').evaluate(el => parseFloat(getComputedStyle(el).marginTop))).toBeGreaterThan(0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await desk.click();
  await second.click();
  const choice = panel.getByLabel('Quota account for desk/enterprise');
  await expect(choice.locator('option')).toHaveText(['Keep separate', 'Share with claude_personal']);
  await choice.selectOption('claude_personal');
  const editor = panel.locator('[data-prefix="desk"] .peer-review');
  const other = panel.locator('[data-prefix="second"] .peer-review');
  await other.getByLabel('enterprise', { exact: true }).uncheck();
  await second.click();
  await expect(second).toContainText('0 providers · 0 agents');
  await expect(second.getByLabel('Unsaved changes')).toBeVisible();
  await second.click();
  expect(requests).toHaveLength(0);
  await editor.getByText('Save', { exact: true }).click();
  try {
    await expect(panel.locator('[data-prefix="desk"] > div')).toHaveJSProperty('inert', true);
    await expect(panel.locator('[data-prefix="second"] > div')).toHaveJSProperty('inert', false);
  } finally {
    releaseSave();
  }
  await expect(editor.getByText('Save', { exact: true })).toBeDisabled();
  expect(requests[0]).toMatchObject({ cached: true, targets: ['claude_personal'] });
  const refresh = panel.locator('[data-prefix="desk"]').getByRole('button', { name: 'Refresh', exact: true });

  await refresh.click();
  await expect(editor.locator('select')).toHaveCount(1);
  await expect(editor).toContainText('Added · @desk_review');
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(choice).toHaveValue('claude_personal');
  expect(requests).toHaveLength(2);
  await refresh.click();
  await editor.getByText('2 of 2 agents selected').click();
  await expect(desk).toContainText('2 agents');
  await editor.getByLabel('@desk_review').uncheck();
  await expect(desk).toContainText('1 agent');
  await expect(editor.locator('summary')).toHaveText('1 of 2 agents selected');
  await editor.getByLabel('enterprise', { exact: true }).uncheck();
  await expect(editor.locator('select')).toBeHidden();
  await expect(editor.locator('summary')).toBeHidden();
  await editor.getByLabel('enterprise', { exact: true }).check();
  await expect(editor.getByLabel('@desk_review')).not.toBeChecked();
  await editor.locator('select').selectOption('');
  await page.setViewportSize({ width: 740, height: 320 });
  await expect(page.locator('#restart-modal')).toBeHidden();
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(choice.locator('option')).toHaveText(['Keep separate', 'Share with codex_personal']);
  await expect(choice).toHaveValue('');
  await expect(panel).toContainText('Provider or login changed');
  await expect(other.getByLabel('enterprise', { exact: true })).not.toBeChecked();
  expect(requests[1]).toEqual({ prefix: 'desk', refresh: true, preview: true });
  expect(requests[3]).toEqual({ prefix: 'desk', refresh: true, review: 'snapshot', cached: false, allProviders: false, imports: [{ enabled: true, excluded: ['review'] }], targets: [''] });
});

test('shared status loads only when opening context on either end', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page);
  let requests = 0;
  let status = 'Connected';
  await page.route('**/config/peers/conversation?*', route => {
    requests++;
    const query = new URL(route.request().url()).searchParams;
    const topic = query.get('topic');
    const agent = query.get('agent');
    const json = topic === 'squid' && agent === 'desk_dev' && query.get('destination') === 'desktop.example.ts.net:443/dev'
      ? { host: 'desktop.example.ts.net:443', topic: 'squid.1.laptop', status }
      : topic === 'squid.1.laptop' && agent === 'dev'
        ? { host: 'This host', topic: 'squid', peer: 'laptop', status } : {};
    return route.fulfill({ json });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const remote = { topic: 'squid', agent: 'desk_dev', destination: 'desktop.example.ts.net:443/dev' };
    setTopicChip(remote.topic, remote.agent);
    for (const item of [remote, { topic: 'squid.1.laptop', agent: 'dev' }, { ...remote, adhoc: true }]) {
      document.querySelector('#messages').append(makeHistoryContextControl(item, false));
    }
  });
  await expect(page.locator('#input-area #shared-conversation')).toHaveCount(0);
  expect(requests).toBe(0);
  const controls = page.locator('#messages > .user-ctx');
  const popup = page.locator('#ctx-popup');
  await controls.first().click();
  await expect(popup).toContainText('Shared · #squid.1.laptop · Connected');
  await expect(popup).toContainText('desktop.example.ts.net:443/dev');
  status = 'Offline';
  await controls.nth(1).click();
  await expect(popup).toContainText('Shared with laptop · #squid · Offline');
  await controls.last().click();
  await expect(popup.locator('.ctx-shared')).toHaveCount(0);
  expect(requests).toBe(2);
});

test('remove locally, restore and choose remote providers on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page);
  const host = { prefix: 'desk', host: 'desk:443', agents: ['a', 'b'],
    providers: { a: 'work', b: 'personal' }, removed: [], importProviders: null };
  await page.route('**/config/peers', r => r.fulfill({ json: { keys: [], hosts: [savedPeer(host)] } }));
  await page.route('**/config/agents', r => r.fulfill({ json: host.agents
    .filter(a => !host.removed.includes(a) && (!host.importProviders || host.importProviders.includes(host.providers[a])))
    .map(a => ({ name: 'desk_' + a, destination: 'desk:443/' + a, remoteAgent: a,
      remoteHost: 'desk', enabled: true, harness: 'squid', backend: 'squid' })) }));
  await page.route('**/config/peers/imports', r => {
    const data = r.request().postDataJSON();
    expect(data.prefix).toBe('desk');
    if ('providers' in data) host.importProviders = data.providers;
    else host.removed = data.remove ? [data.agent] : [];
    return r.fulfill({ json: { ok: true } });
  });
  await page.route('**/config/peers/hosts', r => {
    const { imports, allProviders } = r.request().postDataJSON();
    host.removed = imports.flatMap(group => group.excluded);
    host.importProviders = allProviders ? null : ['work', 'personal'].filter((_, i) => imports[i].enabled);
    return r.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await navigateToAgentsMobile(page);
  const list = page.locator('#agents-list');
  const remove = list.locator('tr').filter({ hasText: 'desk_a' }).getByRole('button', { name: 'Remove locally' });
  await expect(remove).toHaveText('✕');
  await remove.click();
  await page.locator('#restart-modal-cancel').click();
  expect(host.removed).toEqual([]);
  await remove.click();
  await page.locator('#restart-modal-confirm').click();
  await expect(list).not.toContainText('desk_a');
  await page.locator('#remote-hosts-tab').click();
  await page.locator('#peer-list .peer-host > summary').click();
  const imports = page.locator('.peer-imports');
  await imports.locator('summary').first().click();
  await imports.getByLabel('@desk_a').check();
  await imports.getByText('Save', { exact: true }).click();
  await expect(list).toContainText('desk_a');
  await imports.getByLabel('personal').uncheck();
  await imports.getByText('Save', { exact: true }).click();
  await expect(list).not.toContainText('desk_b');
  expect(host.importProviders).toEqual(['work']);
  await page.locator('#agents-tab').click();
  await expect(list).toContainText('desk_a');
});

test('remote composer keeps the alias compact when provider colors change', async ({ page }) => {
  await mockApp(page);
  await page.goto('/');
  await page.evaluate(() => {
    mergeAgentCache([{ name: 'rcope', destination: 'desk:443/worker', provider_color: '#123456' }]);
    setTopicChip('squid', 'rcope');
  });
  const agent = page.locator('#topic-chip .chip-agent');
  await expect(agent).toHaveText('@rcope');
  const color = () => agent.evaluate(el => el.style.getPropertyValue('--agent-color'));
  expect(await color()).toBe('#123456');
  const fallback = await page.evaluate(() => {
    mergeAgentCache([{ name: 'rcope', destination: 'desk:443/worker', provider_color: null }]);
    return AGENT_THEME_COLORS.default;
  });
  expect(await color()).toBe(fallback);
  await expect(agent).toHaveText('@rcope');
});

test('one saved remote starts collapsed and nests agents under its provider', async ({ page }) => {
  await mockApp(page);
  const host = savedPeer({ host: 'desk:443', prefix: 'desk', agents: ['worker'],
    providers: { worker: 'enterprise' } });
  await page.route('**/config/peers', r => r.fulfill({ json: { keys: [], hosts: [host] } }));
  await page.goto('/');
  await page.evaluate(() => switchView('agents'));
  await page.getByRole('tab', { name: 'Remotes' }).click();
  const row = page.locator('#peer-list .peer-host');
  await expect(row).toHaveJSProperty('open', false);
  await row.locator(':scope > summary').click();
  const provider = row.locator('.peer-provider');
  const heading = await provider.locator('label strong').boundingBox();
  const summary = await provider.locator('.peer-controls summary').boundingBox();
  expect(summary.x).toBeCloseTo(heading.x, 0);
});

test('remote routes keep endpoints in context and hide empty change reports', async ({ page }) => {
  await mockApp(page);
  await page.goto('/');
  const changes = await page.evaluate(() => {
    const item = { topic: 'squid', agent: 'rcope', destination: 'original:443/cope' };
    mergeAgentCache([{ name: item.agent, destination: 'current:443/cope' }]);
    setTopicChip(item.topic, item.agent);
    _renderChipTurnCount(0, { allowZero: true });
    const messages = document.querySelector('#messages');
    messages.append(makeTopicTag(item.topic, item.agent), makeHistoryContextControl(item, false));
    refreshAgentSlugColors();
    const diff = input => ({ name: 'Remote GitDiff', input });
    const sync = status => ({ name: 'Remote WorktreeSync', input: { status } });
    return changeTools([diff({ file_count: 0, files: [], diff: '' }), sync('synced'),
      diff({ file_count: 1, diff: '' }), sync('conflict'), sync('promotion_failed')])
      .map(tool => tool.input.status || tool.input.file_count);
  });
  expect(changes).toEqual([1, 'conflict', 'promotion_failed']);
  await expect(page.locator('#topic-chip .chip-turn-count')).toHaveCount(0);
  await expect(page.locator('#messages > .topic-tag')).toHaveText('#squid@rcope');
  await page.locator('#messages > .user-ctx').click();
  await expect(page.locator('#ctx-popup')).toContainText('original:443/cope');
});

test('remote patches show file summaries when the patch is unavailable', async ({ page }) => {
  await mockApp(page);
  await page.goto('/');
  const render = await page.evaluate(() => {
    const input = { repo: '/work/project', files: [{ path: 'notes.md' }], diff: '', diff_deferred: true };
    const block = makeTraceToolBlock({ name: 'Remote GitDiff', input });
    const ctx = makeHistoryContextControl({ topic: 'squid', agent: 'reused' }, false);
    mergeAgentCache([{ name: 'reused', destination: 'new:443/agent' }]);
    document.querySelector('#messages').append(ctx);
    showCtxPopup(ctx);
    return { title: block.querySelector('.tool-toggle').textContent,
      body: block.querySelector('pre').textContent, context: document.querySelector('#ctx-popup').textContent };
  });
  expect(render.title).toBe('Remote changes · 1 file');
  expect(render.body).toContain('Remote patch unavailable.');
  expect(render.body).toContain('notes.md');
  expect(render.context).not.toContain('new:443/agent');
});

test('remote composer gauge follows account mapping, remote color and token fallback', async ({ page }) => {
  await mockApp(page);
  let reading = { gauge: 'codex', used_percent: 23, color: '#123456', seven_day: { used_percent: 45 } };
  await page.route('**/config/peers/quota/**', r => r.fulfill({ json: reading }));
  await page.goto('/');
  await page.evaluate(async () => {
    _agentsCache = [{ name: 'desk', destination: 'desktop:443/worker' }];
    stickyChip = { topic: 'squid', agent: 'desk' };
    await updateActiveQuotaGauge(true);
  });
  await expect(page.locator('#codex-5h-pct')).toHaveText('23');
  await expect(page.locator('#codex-7d-label')).toHaveText('45');
  await expect(page.locator('#codex-pie-arc')).toHaveAttribute('stroke', '#123456');
  await expect(page.locator('#codex-quota-display')).toHaveAttribute('title', /desktop:443/);
  reading = { daily: [{ input_tokens: 10, output_tokens: 2 }] };
  await page.evaluate(() => updateActiveQuotaGauge(true));
  await expect(page.locator('#squid-usage-label')).toHaveText('12 · 7d');
  await page.evaluate(() => document.querySelector('#squid-usage-details button').click());
  expect(await page.evaluate(() => ({ ...statsFilters, period: statsPeriod }))).toMatchObject({
    host: 'desktop:443', agents: ['desk'], days: 7, period: 'daily', adhoc: 'all', status: [], provider: [],
  });
  reading = { local: 'anthropic' };
  expect(await page.evaluate(async () => {
    _providerMetadata.anthropic.gauge = { type: 'claude' };
    await updateActiveQuotaGauge(true);
    return activeQuotaBackend;
  })).toBe('anthropic');
});

test('forwarded pins open the message viewer with read-only Markdown', async ({ page }) => {
  await mockApp(page);
  await page.goto('/');
  await page.evaluate(() => {
    const forwarded = { host: 'laptop', pins: [
      { topic: 'plan', agent: 'codex', user: 'Check login', assistant: 'Use **login** <button> then verify\n\nChanged files from this response:\n<changed_files>\nFiles:\n- M login.js\n</changed_files>' },
    ] };
    document.querySelector('#messages').append(makeHistoryContextControl({
      topic: 'testing', agent: 'echo', prompt_context: JSON.stringify({ forwarded }),
    }, false));
  });
  await page.locator('#messages > .user-ctx').click();
  const popup = page.locator('#ctx-popup');
  await expect(popup).toContainText('laptop');
  const pin = popup.locator('.ctx-popup-pin');
  await expect(pin).toContainText('#plan@codex');
  await pin.click();
  await expect(popup).toBeHidden();
  const viewer = page.locator('#msg-modal');
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('#msg-modal-title')).toContainText('laptop');
  await expect(viewer.locator('.history-prompt')).toContainText('Check login');
  await expect(viewer.locator('strong')).toHaveText('login');
  await expect(viewer.locator('pre')).toContainText('- M login.js');
  await expect(viewer.locator('#msg-modal-body button, .user-ctx, .topic-tag.clickable')).toHaveCount(0);
  await viewer.locator('#msg-modal-close').click();
  await expect(viewer).toBeHidden();
});

test('late message and trace responses leave the current forwarded pin intact', async ({ page }) => {
  await mockApp(page);
  await page.goto('/');
  await page.evaluate(async () => {
    const original = window.fetch;
    const pending = [];
    window.fetch = (url, ...args) => String(url).startsWith('/chat/987/')
      ? new Promise(resolve => pending.push(resolve)) : original(url, ...args);
    try {
      const message = openMsgModal(987);
      const trace = openTraceModal(987);
      await openMsgModal(null, { topic: 'plan', agent: 'codex', user: 'Check', assistant: 'Current pin' }, 'laptop');
      pending[0](Response.json({ id: 987, prompt: 'Old', content: 'Old message' }));
      pending[1](new Response(''));
      await Promise.all([message, trace]);
    } finally {
      window.fetch = original;
    }
  });
  await expect(page.locator('#msg-modal-title')).toContainText('laptop');
  await expect(page.locator('#msg-modal-body')).toContainText('Current pin');
});
