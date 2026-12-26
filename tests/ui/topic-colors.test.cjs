const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync('ui/app.js', 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('topic refresh preserves newer edits and omitted roots, and clears removed colors', async () => {
  const spans = ['#project', '#project.docs.sub', '#hidden'].map(textContent => ({
    textContent,
    style: {
      setProperty(key, value) { this[key] = value; },
      removeProperty(key) { delete this[key]; },
    },
  }));
  const colors = () => spans.map(span => span.style['--topic-color']);
  let rows = [{ name: 'project', tag_color: '#aaaaaa' }];
  const ctx = vm.createContext({
    _memoryCache: {},
    document: { querySelectorAll: () => spans },
    fetch: async () => ({ ok: true, json: async () => rows }),
  });
  vm.runInContext(section('const topicColors =', 'let shoreEnabled') +
    section('let _topicsCache ', 'let peerKeyDraft') +
    section('function _memoryRootTopic(', 'function _clearMemorySelectionOverridesForTree('), ctx);
  ctx._cacheMemoryMeta('hidden', { squid: { tag_color: '#cccccc' } });
  const pending = ctx._acTopics();
  ctx._cacheMemoryMeta('project', { squid: {
    tag_color: '#bbbbbb', tag_colors: { 'project.docs': '#dddddd' },
  } });
  await pending;
  assert.deepEqual(colors(), ['#bbbbbb', '#dddddd', '#cccccc']);
  rows = [{ name: 'project' }, { name: 'peer_' + 'a'.repeat(64) }, { name: 'peer_notes' }];
  ctx.invalidateTopicsCache();
  assert.deepEqual(await ctx._acTopics(), [rows[0], rows[2]]);
  assert.deepEqual(colors(), [undefined, undefined, '#cccccc']);
});
