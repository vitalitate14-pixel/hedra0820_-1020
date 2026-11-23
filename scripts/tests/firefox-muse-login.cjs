const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { JSDOM } = require('jsdom');
const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'packages/main/src/firefoxPool/taskRunner.ts'), 'utf8');
const ast = ts.createSourceFile('taskRunner.ts', source, ts.ScriptTarget.Latest, true);
function loadFunctions(names, mocks) {
  const selected = ast.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text));
  const code = ts.transpileModule(selected.map(n => n.getText(ast)).join('\n'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const context = { exports: {}, ...mocks };
  vm.runInNewContext(code, context);
  return context.exports;
}
function page(text = '') {
  const dom = new JSDOM('<form><input type="email"><button type="button" data-pel-click="login_contact_continue_click">下一步</button></form>', { runScripts: 'outside-only' });
  const win = dom.window;
  win.document.body.innerText = text;
  for (const el of win.document.querySelectorAll('*')) {
    el.getBoundingClientRect = () => ({ width: 100, height: 30, left: 0, top: 0 });
    el.style.opacity = '1';
  }
  let clicks = 0;
  let submits = 0;
  win.document.querySelector('button').addEventListener('click', () => { clicks++; });
  win.document.querySelector('form').requestSubmit = () => { submits++; };
  const functions = loadFunctions(['submitMuseEmailInTab', 'detectMuseStageInTab'], {
    MUSE_LOGIN_EMAIL_SELECTOR: 'input[type="email"]',
    execInTab: async (_instance, _tab, code) => win.eval(`(() => { ${code} })()`),
  });
  return { dom, win, functions, counts: () => ({ clicks, submits }) };
}
(async () => {
  for (const text of ['你的登录会话已过期。请刷新页面并重试。', 'Your login session has expired.']) {
    const p = page(text);
    assert.equal(await p.functions.detectMuseStageInTab('ff-1', 1), 'session_expired');
    await assert.rejects(p.functions.submitMuseEmailInTab('ff-1', 1, 'test@example.com'), /__MUSE_SESSION_EXPIRED__/);
    assert.deepEqual(p.counts(), { clicks: 0, submits: 0 });
    p.dom.window.close();
  }
  const otpPage = page('输入安全码并登录。你的登录会话已过期。请刷新页面并重试。');
  otpPage.win.document.querySelector('input').setAttribute('autocomplete', 'one-time-code');
  assert.equal(await otpPage.functions.detectMuseStageInTab('ff-1', 1), 'session_expired', 'expiry takes priority over the OTP form');
  otpPage.dom.window.close();
  const p = page();
  assert.equal(await p.functions.submitMuseEmailInTab('ff-1', 1, 'test@example.com'), true);
  await new Promise(resolve => setTimeout(resolve, 500));
  await p.functions.submitMuseEmailInTab('ff-1', 1, 'test@example.com');
  assert.deepEqual(p.counts(), { clicks: 1, submits: 0 }, 'slow response must not trigger a second submit');
  p.win.document.body.innerText = '你的登录会话已过期。请刷新页面并重试。';
  await assert.rejects(p.functions.submitMuseEmailInTab('ff-1', 1, 'test@example.com'), /__MUSE_SESSION_EXPIRED__/);
  p.dom.window.close();

  let reads = 0;
  const { reloadMuseLoginTab } = loadFunctions(['reloadMuseLoginTab'], {
    sleep: async () => {},
    execInTab: async (_instance, _tab, code) => {
      if (code.includes('location.reload()')) return 100;
      assert.match(code, /performance.timeOrigin !== 100/);
      return ++reads >= 3;
    },
  });
  await reloadMuseLoginTab('ff-1', 1, () => false);
  assert.equal(reads, 3, 'must wait until the old document has been replaced');
  await assert.rejects(reloadMuseLoginTab('ff-1', 1, () => true), /__SYNC_ABORTED__/);

  const gmailSource = fs.readFileSync(path.join(root, 'packages/main/src/modules/LoginWithMuse.ts'), 'utf8');
  const gmailAst = ts.createSourceFile('LoginWithMuse.ts', gmailSource, ts.ScriptTarget.Latest, true);
  const poll = gmailAst.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'pollLatestMetaOtpFromGmail');
  const pollCode = ts.transpileModule(poll.getText(gmailAst), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const gmailContext = { GMAIL_META_SEARCH_QUERY: 'Meta' };
  vm.runInNewContext(pollCode, gmailContext);
  await assert.rejects(gmailContext.pollLatestMetaOtpFromGmail({}, null, {}, { codes: new Set(), messageIds: new Set() }, 600, undefined, () => false,
    async () => { throw new Error('__MUSE_SESSION_EXPIRED__'); }), /__MUSE_SESSION_EXPIRED__/, 'expiry interrupts waiting before further mailbox actions');
  console.log('PASS: expired email and OTP pages; single submission on slow networks; fresh-document refresh; cancellation; expiry during mailbox polling');
})().catch(error => { console.error(error); process.exitCode = 1; });
