const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, '../../ui/app.js'), 'utf8');
const queue = app.slice(app.indexOf('const _revertChecks ='), app.indexOf('function historyPromptTruncateLimit'));

test('200 diff blocks coalesce reconnect refreshes within four requests', async ({ page }) => {
  await page.setContent('<main id="messages"></main>');
  await page.addScriptTag({ content: queue });
  await page.evaluate(() => {
    window.started = []; window.pending = []; window.active = 0; window.peak = 0;
    window.fetch = async url => {
      started.push(url); active++; peak = Math.max(peak, active);
      await new Promise(resolve => pending.push(resolve));
      active--;
      return { ok: true, json: async () => ({}) };
    };
    for (let i = 0; i < 200; i++) {
      const block = document.createElement('div');
      block.className = 'tool-block'; block.dataset.msgId = i; block.dataset.repo = '/tmp/repo';
      document.querySelector('#messages').appendChild(block);
    }
    // A duplicate rendering of the same diff shares its request.
    document.querySelector('#messages').appendChild(document.querySelector('.tool-block').cloneNode(true));
    refreshAllRevertButtons();
    for (let i = 0; i < 10; i++) refreshAllRevertButtons({ force: true });
  });
  expect(await page.evaluate(() => started.length)).toBe(4);
  // Four active reads each need one replacement; queued reads stay deduplicated.
  for (let i = 0; i < 52; i++) {
    await page.evaluate(async () => {
      pending.splice(0).forEach(resolve => resolve());
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
  expect(await page.evaluate(() => started.length)).toBe(204);
  expect(await page.evaluate(() => peak)).toBe(4);
  expect(await page.evaluate(() => active)).toBe(0);
});

test('view changes drop queued checks and failures release request slots', async ({ page }) => {
  await page.setContent('<main id="messages"></main>');
  await page.addScriptTag({ content: queue });
  await page.evaluate(() => {
    window.started = 0; window.pending = [];
    window.fetch = async () => {
      started++;
      await new Promise(resolve => pending.push(resolve));
      throw new Error('offline');
    };
    for (let i = 0; i < 200; i++) {
      const block = document.createElement('div');
      block.className = 'tool-block'; block.dataset.msgId = i; block.dataset.repo = '/tmp/repo';
      document.querySelector('#messages').appendChild(block);
    }
    refreshAllRevertButtons();
    document.querySelector('#messages').replaceChildren();
    pending.splice(0).forEach(resolve => resolve());
  });
  await expect.poll(() => page.evaluate(() => _revertChecksActive)).toBe(0);
  expect(await page.evaluate(() => started)).toBe(4);
  expect(await page.evaluate(() => _revertChecks.size)).toBe(0);
});

test('Revert recovers from transient failures without a reload', async ({ page }) => {
  await page.setContent(`<div class="tool-block" data-msg-id="1" data-repo="/tmp/repo">
    <div class="gitdiff-file-row" data-file="app.js"></div></div>`);
  await page.addScriptTag({ content: queue });
  await page.evaluate(() => {
    window.calls = 0;
    window.fetch = async () => {
      if (++calls === 1) throw new Error('offline');
      if (calls === 2) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ 'app.js': 'revertable' }) };
    };
    refreshAllRevertButtons();
  });
  await expect(page.locator('.gitdiff-revert-btn')).toBeVisible();
  await expect(page.locator('.tool-block')).toHaveAttribute('data-revert-checked', '1');
  expect(await page.evaluate(() => { refreshAllRevertButtons(); return calls; })).toBe(3);
});

test('a late eligibility read cannot restore discarded actions', async ({ page }) => {
  await page.setContent(`<div class="tool-block" data-msg-id="1" data-repo="/tmp/repo">
    <div class="gitdiff-file-row" data-file="app.js"></div></div>`);
  await page.addScriptTag({ content: queue });
  await page.evaluate(() => {
    window.fetch = async () => ({ ok: true, json: async () => ({ 'app.js': 'revertable' }) });
    refreshAllRevertButtons();
    document.querySelector('.tool-block').dataset.worktreeStatus = 'discarded';
    refreshAllRevertButtons({ force: true });
  });
  await expect.poll(() => page.evaluate(() => _revertChecksActive)).toBe(0);
  await expect(page.locator('.gitdiff-revert-btn')).toHaveCount(0);
});

test('confirmed partial revert survives a failed status refresh', async ({ page }) => {
  await page.setContent(`<div class="tool-block" data-msg-id="1" data-repo="/tmp/repo">
    <div class="gitdiff-revert-bar"></div>
    <div class="gitdiff-file-row" data-file="a"></div>
    <div class="gitdiff-file-row" data-file="b"></div></div>`);
  await page.addScriptTag({ content: queue });
  await page.evaluate(() => {
    window.fetch = async () => ({ ok: false, status: 403 });
    window.confirmDiffRevert = async () => true;
    window._doRevert = async () => ({ ok: true, reverted: ['a'], failed: [{ file: 'b' }] });
    _renderRevertEligibility(document.querySelector('.tool-block'), { a: 'revertable', b: 'revertable' });
  });
  await page.locator('.gitdiff-revert-all-btn').click();
  await expect(page.locator('.gitdiff-revert-all-btn')).toHaveCount(0);
  await expect(page.locator('[data-file="a"]')).toHaveClass(/--reverted/);
  await expect(page.locator('[data-file="b"] button')).toBeEnabled();
});

test('a pending revert follows a rebuilt row even if the next status read fails', async ({ page }) => {
  await page.setContent(`<main id="messages"><div class="tool-block" data-msg-id="1" data-repo="/tmp/repo">
    <div class="gitdiff-revert-bar"></div>
    <div class="gitdiff-file-row" data-file="a"></div>
    <div class="gitdiff-file-row" data-file="b"></div></div></main>`);
  await page.addScriptTag({ content: queue });
  await page.evaluate(() => {
    window.fetch = async () => ({ ok: false, status: 403 });
    window.confirmDiffRevert = async () => true;
    window._doRevert = () => new Promise(resolve => { window.finishRevert = resolve; });
    const block = document.querySelector('.tool-block');
    window.replacement = block.cloneNode(true);
    _renderRevertEligibility(block, { a: 'revertable', b: 'revertable' });
  });
  await page.locator('[data-file="a"] button').click();
  await page.evaluate(() => {
    const previous = captureTranscriptReverts();
    document.querySelector('.tool-block').replaceWith(replacement);
    restoreRevertControls(replacement, previous);
  });
  await expect(page.locator('[data-file="a"] button')).toBeDisabled();
  await expect(page.locator('.gitdiff-revert-all-btn')).toBeDisabled();
  await expect(page.locator('[data-file="a"] button')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('[data-file="b"] button')).toHaveText('revert');
  await expect(page.locator('.gitdiff-revert-all-btn')).toHaveText('Revert all 2 files');
  await page.evaluate(() => finishRevert({ ok: true, reverted: ['a'] }));
  await expect(page.locator('[data-file="a"]')).toHaveClass(/--reverted/);
  await expect(page.locator('[data-file="b"] button')).toBeEnabled();
  await expect(page.locator('.gitdiff-revert-all-btn')).toHaveCount(0);
});
