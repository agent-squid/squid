const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync('ui/app.js', 'utf8');
const controls = source.slice(source.indexOf('function sourceShellDraft('), source.indexOf('function makeWipBubble('));

function setup() {
  const requests = [];
  const element = () => ({
    children: [], value: '', hidden: false,
    setAttribute() {}, focus() {}, querySelector() { return null; },
    append(...items) { this.children.push(...items); },
    replaceChildren() { this.children.length = 0; },
    contains(item) { return this.children.includes(item); },
    addEventListener(type, fn) { this['on' + type] = fn; },
  });
  const bubble = element(), header = element();
  bubble.querySelector = selector => selector === '.response-header' ? header : null;
  let timer;
  const context = vm.createContext({
    TextEncoder,
    setTimeout(fn) { timer = fn; },
    clearTimeout() { timer = null; },
    isAtBottom() { return false; },
    document: { createElement: element },
    async fetch(url, options) { requests.push({ url, ...options }); return { ok: true }; },
  });
  vm.runInContext(controls, context);
  return { context, requests, bubble, header, settle() { timer?.(); timer = null; } };
}

test('Source keeps routing, flags and project root and rejects ambiguous edits', () => {
  const { context: { sourceShellDraft: edit } } = setup();
  assert.equal(edit('! cd ~/work/kande && ./scripts/secrets/setup.sh'),
               '! cd ~/work/kande && . ./scripts/secrets/setup.sh');
  assert.equal(edit('#test@demo ! --no-input ~/init.sh'), '#test@demo ! --no-input . ~/init.sh');
  for (const text of ['! . ./a.sh', '! source ./a.sh', '! ./a.sh | cat', '! ./a.sh; echo ok',
                      '! ./a.sh && ./b.sh', '! ./a.sh\necho hi', 'hello ! ./a.sh', '! env-reset'])
    assert.equal(edit(text), null);
});

test('prompt suggestions use only the current line and keep private input manual', () => {
  const { context: { shellPromptHint: hint } } = setup();
  assert.equal(hint('Continue? [y/N]\nfinished\n'), null);
  for (const prompt of ['Password: ', 'Enter PIN (1-4)', 'Enter OTP [1-6]', 'Secret token [Y/n]']) {
    assert.equal(hint(prompt).label, 'Waiting for private input');
    assert.equal(hint(prompt).replies.length, 0);
  }
  assert.equal(hint('Choose (1-99):').replies.length, 0);
  assert.equal(hint('Select an option (1-3):').replies.map(r => r[1]).join(), '1,2,3');
  assert.equal(hint('Press Enter to continue...').replies[0][1], '');
});

test('quick replies send only on click and never replace a draft or resubmit a stale choice', async () => {
  const { context, requests, bubble, settle } = setup();
  context.addShellInput(bubble, 42, '! --no-input ./test');
  assert.equal(bubble.children.length, 0);
  context.addShellInput(bubble, 42, '! ./test');
  const [bar, input] = bubble.children[0].children;
  const replies = bar.children[1];
  bubble._shellPrompt('Continue? [y/N] ');
  settle();
  assert.equal(bar.hidden, false);
  assert.equal(input.type, 'password');
  const yes = replies.children[0];
  input.value = 'private';
  input.oninput();
  yes.onclick();
  assert.equal(input.value, 'private');
  assert.equal(requests.length, 0);
  input.value = '';
  input.oninput();
  await replies.children[1].onclick();
  assert.equal(bar.hidden, true);
  assert.equal(bubble.children[0].hidden, true);
  bubble._shellPrompt('Continue? [y/N] \nPress Enter to continue');
  settle();
  yes.onclick();
  replies.children[0].onclick();
  assert.deepEqual(requests.map(r => r.body), ['n', '']);
  assert.ok(requests.every(r => r.url === '/chat/42/shell-input' && r.headers['X-Squid-Shell-Action'] === 'line'));
});

test('ordinary output stays collapsed, quiet prompts open and manual replies work', async () => {
  const { context, bubble, header, settle, requests } = setup();
  context.addShellInput(bubble, 7, '! ./setup.sh');
  const [panel] = bubble.children;
  const [keyboard] = header.children;
  assert.equal(panel.hidden, true);
  bubble._shellPrompt('Files:');
  bubble._shellPrompt('Files: 4\n');
  settle();
  assert.equal(panel.hidden, true);
  keyboard.onclick();
  assert.equal(panel.hidden, false);
  bubble._shellPrompt('Files: 4\nReady\n');
  assert.equal(panel.hidden, false);
  keyboard.onclick();
  assert.equal(panel.hidden, true);
  bubble._shellPrompt('Files: 4\nReady\nPassword: ');
  assert.equal(panel.hidden, true);
  settle();
  assert.equal(panel.hidden, false);
  assert.equal(requests.length, 0);
  assert.equal(panel.children[1].type, 'password');
});

test('interactive flag keeps input open, no-input has no keyboard', async () => {
  const { context, bubble, header } = setup();
  context.addShellInput(bubble, 8, '! --no-input ls');
  assert.equal(header.children.length, 0);
  context.addShellInput(bubble, 9, '! --interactive cmd');
  const [panel] = bubble.children;
  assert.equal(panel.hidden, false);
  bubble._shellPrompt('Continue? [y/N]');
  await panel.children[0].children[1].children[0].onclick();
  assert.equal(panel.hidden, false);
  assert.equal(header.children.length, 0);
});

test('a private prompt masks a previously revealed draft', () => {
  const { context, bubble } = setup();
  context.addShellInput(bubble, 9, '! --interactive cmd');
  const [, input, visibility] = bubble.children[0].children;
  input.value = 'draft';
  visibility.onclick();
  assert.equal(input.type, 'text');
  bubble._shellPrompt('Password: ');
  assert.equal(input.type, 'password');
  assert.equal(input.value, 'draft');
});

test('invalid replies stay editable and masked without a request', async () => {
  const { context, bubble, requests } = setup();
  context.addShellInput(bubble, 9, '! --interactive cmd');
  const [, input, visibility, send] = bubble.children[0].children;
  for (const draft of ['é'.repeat(513), 'a\tb']) {
    input.value = draft;
    visibility.onclick();
    await send.onclick();
    assert.equal(input.value, draft);
    assert.equal(input.type, 'password');
    assert.equal(requests.length, 0);
  }
  input.value = 'é'.repeat(512);
  await send.onclick();
  assert.equal(requests.length, 1);
});

test('uncertain delivery retires old choices until fresh output', async () => {
  const { context, bubble } = setup();
  let attempts = 0;
  context.fetch = async () => { attempts++; throw new Error('offline'); };
  context.addShellInput(bubble, 9, '! --interactive cmd');
  bubble._shellPrompt('Continue? [y/N]');
  const [bar] = bubble.children[0].children;
  const yes = bar.children[1].children[0];
  await yes.onclick();
  assert.equal(bar.hidden, true);
  await yes.onclick();
  assert.equal(attempts, 1);
  bubble._shellPrompt('Continue? [y/N]\nAgain? [y/N]');
  assert.equal(bar.hidden, false);
  assert.equal(bar.children[1].children.length, 2);
});
