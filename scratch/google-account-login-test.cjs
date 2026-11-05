const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync('packages/main/src/modules/GoogleAccountSession.ts', 'utf8');
const moduleScope = { exports: {} };
const context = { URL, exports: moduleScope.exports, module: moduleScope, window: { location: {} }, document: {} };
vm.runInNewContext(ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }), context);
const session = moduleScope.exports;
function matches(url, labels, email = 'test@example.com') {
  const parsed = new URL(url);
  context.window.location = { origin: parsed.origin, pathname: parsed.pathname };
  context.document.querySelectorAll = () => labels.map(({label, visible = true}) => ({
    getAttribute: () => label, getClientRects: () => visible ? [{}] : [],
  }));
  return session.isExpectedGoogleAccountPage(email);
}
const expected = [{label: 'Google Account: Test (test@example.com)'}];
assert.equal(matches('https://myaccount.google.com/', expected), true);
assert.equal(matches('https://myaccount.google.com/', [{label:'Google 账号：测试（TEST@example.com）'}]), true);
assert.equal(matches('https://myaccount.google.com/', [{label:'Google-Konto: Test (test@example.com)'}]), true);
assert.equal(matches('https://myaccount.google.com/', [{label:'Google Account: Other (othertest@example.com)'}]), false);
assert.equal(matches('https://myaccount.google.com/intro', expected), false);
assert.equal(matches('https://myaccount.google.com/about/?hl=zh-CN', expected), false);
assert.equal(matches('https://myaccount.google.com.evil.example/', expected), false);
assert.equal(matches('https://accounts.google.com/AccountChooser', expected), false);
assert.equal(matches('https://myaccount.google.com/', [{label: expected[0].label, visible:false}]), false);
assert.equal(matches('https://myaccount.google.com/', [{label:'Recovery email: test@example.com'}]), false);
for (const url of ['https://www.google.com/account/about/?hl=zh-CN', 'https://accounts.google.com/about/?hl=zh-CN', 'https://myaccount.google.com/intro']) {
  assert.equal(session.isGoogleAccountLandingPage(url), true);
}
for (const url of ['https://myaccount.google.com/', 'https://accounts.google.com/v3/signin/identifier', 'https://www.google.com.evil.example/about/', 'invalid']) {
  assert.equal(session.isGoogleAccountLandingPage(url), false);
}

function extract(name) {
  const file = ts.createSourceFile('gmail.ts', fs.readFileSync('packages/main/src/modules/LoginWithGmail.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  let fn;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) fn = node.getText(file).replace(/^export /,'');
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(fn, name);
  return ts.transpile(fn, { target:ts.ScriptTarget.ES2020 });
}
async function loginFlow({wrongAccount = false, neverMatches = false, landingUrl, repeatLanding = false} = {}) {
  let currentUrl = '';
  let selected = false;
  const visited = [];
  const page = {
    url: () => currentUrl,
    goto: async url => {
      visited.push(url);
      assert.ok(visited.length < 10, 'Public landing page must not loop forever');
      currentUrl = landingUrl && ((!selected && url === session.GOOGLE_ACCOUNT_URL) || repeatLanding) ? landingUrl : url;
    },
    locator: () => ({first(){return this}, async waitFor(){}, async click(){selected = true; currentUrl = session.GOOGLE_ACCOUNT_URL;}}),
  };
  const deps = {
    GOOGLE_ACCOUNT_URL:session.GOOGLE_ACCOUNT_URL,
    GOOGLE_ACCOUNT_CHOOSER_URL:session.GOOGLE_ACCOUNT_CHOOSER_URL,
    isGoogleAccountLandingPage:session.isGoogleAccountLandingPage,
    waitForExpectedGoogleAccount:async () => !neverMatches && (!wrongAccount || selected),
    useSelector:()=>({}), isBrowserConnected:()=>true,
    rejectGoogleDeviceVerification:async()=>{}, dismissGoogleOptionalPrompt:async()=>false,
    sleep:async()=>{},
  };
  const fn = new Function(...Object.keys(deps), extract('performGoogleAccountLogin') + ';return performGoogleAccountLogin;')(...Object.values(deps));
  await fn(page, {}, {email:'test@example.com', password:'unused'});
  assert.ok(visited.every(url => !url.includes('mail.google.com')));
  return visited;
}
(async()=>{
  assert.deepEqual(await loginFlow(), [session.GOOGLE_ACCOUNT_URL]);
  assert.equal((await loginFlow({wrongAccount:true})).length, 2);
  await assert.rejects(loginFlow({neverMatches:true}), /无法确认当前 Google 账号/);
  for (const landingUrl of ['https://www.google.com/account/about/?hl=zh-CN', 'https://accounts.google.com/about/?hl=zh-CN', 'https://myaccount.google.com/intro']) {
    assert.deepEqual(await loginFlow({landingUrl}), [session.GOOGLE_ACCOUNT_URL, session.GOOGLE_ACCOUNT_CHOOSER_URL]);
  }
  await assert.rejects(loginFlow({landingUrl:'https://www.google.com/account/about/',repeatLanding:true}), /反复返回介绍页/);
  assert.equal(await session.waitForExpectedGoogleAccount({waitForFunction:async()=>{throw Error('context destroyed')}}, 'test@example.com'), false);
  let successful = false;
  const fn = new Function('launchBrowserSession','performGoogleAccountLogin','bringToFront', extract('loginWithGmail') + ';return loginWithGmail;')(
    async()=>({page:{bringToFront:async()=>{throw Error('window focus failed')}},browser:{},closeBrowser:async()=>{}}), async()=>{}, ()=>{});
  await fn({email:'test@example.com',password:'unused'}, {targetUrl:'https://mail.google.com/',onSuccess:()=>{successful=true},onError:()=>assert.fail('Window focus must not invalidate login')});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(successful,true);
  console.log('PASS: Google account identity, public landing redirects, bounded retries, and success callback checks');
})().catch(error=>{console.error(error);process.exitCode=1});
