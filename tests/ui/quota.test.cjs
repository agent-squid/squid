const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('turn samples wait for a passive quota poll and reject a stale snapshot', async () => {
  const source = fs.readFileSync('ui/app.js', 'utf8');
  const start = source.indexOf('async function fetchQuotaForBackend(');
  const end = source.indexOf('\n}\n', start) + 2;
  const state = { raw: 10 };
  const urls = [];
  let finishPoll;
  const pollResponse = new Promise(resolve => { finishPoll = resolve; });
  const context = vm.createContext({
    quotaStatusProviderKey: backend => backend,
    quotaConfigFor: () => ({}),
    quotaStateFor: () => state,
    gaugeTypeFor: () => 'codex',
    backendDisplayName: backend => backend,
    isBalanceGauge: () => false,
    renderQuotaLoaded: (_, snapshot) => Object.assign(state, snapshot),
    fetch(url) {
      urls.push(url);
      if (urls.length === 1) return pollResponse;
      return { ok: true, json: async () => ({ status: 'ok', raw: 11, stale: true }) };
    },
  });
  vm.runInContext(source.slice(start, end), context);

  const poll = context.fetchQuotaForBackend('codex');
  const sample = context.fetchQuotaForBackend('codex', true);
  assert.deepEqual(urls, ['/quota/provider/codex']);
  finishPoll({ ok: true, json: async () => ({ status: 'ok', raw: 11 }) });

  assert.equal((await poll).raw, 11);
  assert.equal(await sample, null);
  assert.deepEqual(urls, ['/quota/provider/codex', '/quota/provider/codex?fresh=1']);
});
