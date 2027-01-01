const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');

const source = readFileSync('ui/app.js', 'utf8');
const context = vm.createContext({ URL, URLSearchParams, _isHtmlPreviewPath: () => false });
vm.runInContext(readFileSync('ui/vendor/marked.min.js', 'utf8'), context);
for (const name of ['_decodeFileLink', '_isSquidWorktreePath', 'localPreviewURL']) {
  const start = source.indexOf('function ' + name + '(');
  vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), context);
}
const start = source.indexOf('// Rewrite file://');
vm.runInContext(source.slice(start, source.indexOf('})();', start) + 5), context);

for (const [prefix, attr] of [['', 'href'], ['!', 'src']]) {
  function render(url) {
    const html = context.marked.parseInline(prefix + '[PI](' + url + ')');
    return html.match(new RegExp(attr + '="([^"]*)"'))[1];
  }
  test(attr + ' routes local files exactly once', () => {
    const path = '/mnt/data/pi-runs.png';
    for (const url of [path, 'sandbox:' + path, 'file://' + path,
      '/localfile?path=' + path, '/localfile?path=' + encodeURIComponent(path)]) {
      const result = new URL(render(url), 'https://squid.test');
      assert.equal(result.pathname, '/localfile');
      assert.equal(result.searchParams.get('path'), path);
    }
    assert.equal(render('sandbox:/mnt/data/PI%20runs.png#preview'),
      '/localfile?path=%2Fmnt%2Fdata%2FPI+runs.png#preview');
    assert.equal(render('sandbox:/mnt/data/report.png?download=1#preview'),
      '/localfile?path=%2Fmnt%2Fdata%2Freport.png#preview');
    assert.equal(render('sandbox:/mnt/data/build%3Flog'),
      '/localfile?path=%2Fmnt%2Fdata%2Fbuild%3Flog');
    assert.equal(render('/tmp/test.js:3-5'), '/localfile?path=%2Ftmp%2Ftest.js#L3-L5');
    assert.equal(render('https://example.org/a.png'), 'https://example.org/a.png');
  });
  test(attr + ' blocks sandbox traversal and worktree paths', () => {
    assert.equal(render('sandbox:/mnt/data/%2e%2e/private.png'), '#');
    assert.equal(render('/localfile?path=/a.png&path=/b.png'), '#');
    assert.equal(render('/localfile?path=%2F.squid%2Fworktrees%2Ffile.png'), '#');
  });
}

test('only localhost links get a preview button alongside the link', () => {
  const render = url => context.marked.parseInline('[Site](' + url + ')');
  assert.match(render('http://localhost:8080/'), /<\/a> <button [^>]*local-preview-link/);
  assert.doesNotMatch(render('https://example.org/'), /local-preview-link/);
});
