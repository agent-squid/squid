const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const source = fs.readFileSync('ui/app.js', 'utf8');
const context = vm.createContext({ stickyChip: { topic: 'other' } });
for (const name of ['TOPIC_SLUG_SRC', 'AGENT_SLUG_SRC']) {
  vm.runInContext(source.match(new RegExp('^const ' + name + ' = .*;$', 'm'))[0], context);
}
const parserStart = source.indexOf('function parseLoopRoute(');
const parserEnd = source.indexOf('function makeTopicTag(', parserStart);
vm.runInContext(source.slice(parserStart, parserEnd), context);

test('a standalone loop keeps its route and prompt despite an active chip', () => {
  const parsed = context.parseInput('#Topic@codex!5*31 fix the bug');
  assert.equal(parsed.loopRoute, '#topic@codex!5*31');
  assert.equal(parsed.loopPasses, 31);
  assert.equal(parsed.lookback, 5);
  assert.equal(parsed.message, 'fix the bug');
});

test('invalid loop selectors do not fall through to ordinary prompts', () => {
  for (const route of ['#topic*', '#topic*0', '#topic*32', '#topic@codex*3>@review',
    '#topic@codex>@review*3', '#topic@codex,@review*3']) {
    assert.ok(context.parseInput(route + ' fix the bug').loopError, route);
  }
});

test('a loop route can be completed before entering the prompt', async () => {
  const value = '#topic@codex!5*2 ';
  const input = {
    value, selectionStart: value.length, selectionEnd: value.length,
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
  };
  Object.assign(context, {
    input,
    editingExpandedSlug: true,
    originalExpandedRoute: null,
    recordHistoryRoute() {},
    hideAutocomplete() {},
    resizeComposer() {},
    setTopicChip(topic, agent, adhoc, lookback, opts) {
      context.stickyChip = { topic, agent, adhoc, lookback, loopRoute: opts.loopRoute };
    },
  });
  for (const [start, end] of [
    ['function applyRouteTarget(', 'function routeHistoryAutocompleteItems('],
    ['async function _maybeCollapseExpandedSlug(', 'function handleComposerInput('],
  ]) vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end)), context);

  assert.equal(context.parseInput(value.trim()).message, '');
  await context._maybeCollapseExpandedSlug();
  assert.equal(input.value, '');
  assert.equal(context.stickyChip.loopRoute, '#topic@codex!5*2');
  const parsed = context.parseInput('review the changes');
  assert.equal(parsed.loopPasses, 2);
  assert.equal(parsed.lookback, 5);
  assert.equal(parsed.message, 'review the changes');
  assert.ok(context.parseInput('!pwd').loopError);
});

test('autocomplete offers the typed loop route for completion', async () => {
  let suggestion;
  Object.assign(context, {
    input: { value: '#topic@codex*2' },
    editingExpandedSlug: true,
    acItems: [],
    _acRouteHtml: route => route,
    _acRender: items => { [suggestion] = items; },
  });
  const start = source.indexOf('async function updateAutocomplete(');
  const end = source.indexOf('function initPullToRefresh(', start);
  vm.runInContext(source.slice(start, end), context);

  await context.updateAutocomplete();
  assert.equal(suggestion.insert, '#topic@codex*2');
  assert.equal(suggestion.routeTarget.loopPasses, 2);
});
