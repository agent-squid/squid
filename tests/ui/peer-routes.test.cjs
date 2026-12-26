const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync('ui/app.js', 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const lane = 'peer_' + 'a'.repeat(64);

test('route history rejects internal peer lanes while preserving ordinary peer topics', () => {
  const ctx = vm.createContext({ parseRouteChain: () => null, parseOriginBroadcast: () => null });
  for (const name of ['TOPIC_SLUG_SRC', 'AGENT_SLUG_SRC']) {
    vm.runInContext(source.match(new RegExp('^const ' + name + ' = .*;$', 'm'))[0], ctx);
  }
  vm.runInContext(section('function isPeerLane(', 'async function _acTopics(') +
    section('function parseLoopRoute(', 'function makeTopicTag(') +
    section('function parseHistoryRouteTarget(', 'function applyRouteTarget('), ctx);
  for (const suffix of ['', '@codex', '@codex!', '@codex*2']) {
    assert.equal(ctx.parseHistoryRouteTarget('#' + lane + suffix), null);
  }
  assert.equal(ctx.parseHistoryRouteTarget('#peer_notes@codex').topic, 'peer_notes');
});

test('remote messages show the agent without a selectable topic or reply button', () => {
  const ctx = vm.createContext({
    document: { createElement: () => ({
      children: [],
      append(value) { this.children.push(value); },
      appendChild(child) { this.children.push(child.textContent); },
    }) },
    setAgentSlugColor() {},
    applyTopicColor() {},
  });
  vm.runInContext(section('function isPeerLane(', 'async function _acTopics(') +
    section('function makeTopicTag(', 'function makeBroadcastRouteTag(') +
    section('function addReplyButton(', 'function blinkRouteField('), ctx);
  const tag = ctx.makeTopicTag(lane, 'codex', { clickable: true });
  assert.equal(tag.className, 'topic-tag');
  assert.equal(tag.children.join('').replace(/\s/g, ' '), 'Remote @codex');
  const loop = ctx.makeTopicTag(lane, 'cope', {
    displayTopic: 'squid.tribe_mbp', clickable: true, loopPasses: 2,
  });
  assert.equal(loop.className, 'topic-tag');
  assert.equal(loop.children.join(''), '#squid.tribe_mbp@cope*2');
  ctx.addReplyButton({}, lane, 'codex', false);
});
