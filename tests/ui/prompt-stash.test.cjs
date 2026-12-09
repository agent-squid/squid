const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const source = fs.readFileSync('ui/app.js', 'utf8');

test('typing selects Recent or Favorites and hides an open stash when neither matches', () => {
  const list = { scrollHeight: 80 };
  const renderCalls = [];
  let hidden = false;
  const context = vm.createContext({
    readHistoryStorage: () => ['#project Review changes', null, '#other Draft notes'],
    acOpen: true,
    acEl: { querySelector: () => list },
    splitPromptHistoryEntry: entry => ({ prompt: entry.slice(entry.indexOf(' ') + 1) }),
    matchingPromptHistory: query => ['Restart service', 'Check status']
      .filter(entry => entry.toLowerCase().startsWith(query.toLowerCase())),
    hideAutocomplete: () => { hidden = true; },
    promptHistoryAutocompleteItems: entries => entries.map(entry => ({ insert: entry, deletePromptEntry: entry })),
    _acRender: (...args) => renderCalls.push(args),
  });
  const start = source.indexOf('const FAVORITE_PROMPTS_KEY');
  const end = source.indexOf('function promptHistoryAutocompleteItems', start);
  vm.runInContext(source.slice(start, end), context);

  context.renderPromptStash();
  assert.equal(renderCalls.at(-1)[3], 'recent');

  for (const [query, tab, entry] of [
    ['reV', 'favorites', '#project Review changes'],
    ['check', 'recent', 'Check status'],
    ['re', 'recent', 'Restart service'],
  ]) {
    context.renderPromptStash(null, { query });
    assert.deepEqual(Array.from(renderCalls.at(-1)[0], item => item.insert), [entry]);
    assert.equal(renderCalls.at(-1)[3], tab);
  }

  context.renderPromptStash('favorites', { query: 're', scrollTop: 20 });
  assert.equal(renderCalls.at(-1)[3], 'favorites');
  assert.equal(list.scrollTop, 20);

  const rendersBeforeNoMatch = renderCalls.length;
  context.renderPromptStash(null, { query: 'missing' });
  assert.equal(hidden, true);
  assert.equal(renderCalls.length, rendersBeforeNoMatch);
});

test('manual stash preserves a saved loop route in both tabs', () => {
  const loopEntry = '#project@agent*3 Review changes';
  const ordinaryEntry = '#project@agent Draft notes';
  const entries = [loopEntry, ordinaryEntry];
  const list = { scrollHeight: 80 };
  const rendered = [];
  const context = vm.createContext({
    readHistoryStorage: () => entries,
    acEl: { querySelector: () => list },
    splitPromptHistoryEntry: entry => {
      const space = entry.indexOf(' ');
      return { route: entry.slice(0, space), prompt: entry.slice(space + 1) };
    },
    matchingPromptHistory: () => entries,
    promptHistoryDedupKey: entry => entry,
    normalizePromptHistoryRoute: route => route,
    promptHistoryDisplayRoute: route => route,
    _acRouteHtml: route => route,
    escapeHtml: value => value,
    truncate: value => value,
    parseLoopRoute: route => route.endsWith('*3'),
    _acRender: items => rendered.push(Array.from(items, item => [item.insert, item.routeSwitchEntry])),
  });
  const start = source.indexOf('const FAVORITE_PROMPTS_KEY');
  const end = source.indexOf('function parseHistoryRouteTarget', start);
  vm.runInContext(source.slice(start, end), context);

  context.renderPromptStash();
  context.renderPromptStash('favorites');

  const expected = [['Review changes', loopEntry], ['Draft notes', ordinaryEntry]];
  assert.deepEqual(rendered, [expected, expected]);
});
