const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const mod = {exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('packages/main/src/modules/GoogleLoginActions.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{module:mod,exports:mod.exports});
const submit = mod.exports.submitGoogleLoginStep;
(async()=>{
  for (const mode of ['normal','click-error-after-transition','enter','enter-error-after-transition']) {
    let url = 'https://accounts.google.com/v3/signin/identifier';
    let waits = 0;
    const page = {url:()=>url, waitForURL:async(predicate,options)=>{
      assert.equal(options.waitUntil,'commit');
      assert.ok(predicate(new URL(url)));
      waits++;
    }};
    const button = {click:async options=>{
      assert.equal(options.noWaitAfter,true);
      assert.ok(options.timeout<=3000);
      if (mode==='normal' || mode==='click-error-after-transition') url='https://accounts.google.com/v3/signin/challenge/pwd';
      if(mode!=='normal') throw Error('Navigation resources are still loading');
    }};
    const input = {press:async(key,options)=>{
      assert.equal(key,'Enter');
      assert.equal(options.noWaitAfter,true);
      url='https://accounts.google.com/v3/signin/challenge/pwd';
      if(mode==='enter-error-after-transition') throw Error('Old input detached');
    }};
    await submit(page,button,input,'identifier');
    assert.equal(waits,mode==='normal'||mode==='enter'?1:0);
  }
  await assert.rejects(submit({url:()=>'/identifier'},{click:async()=>{throw Error('blocked')}},{press:async()=>{throw Error('blocked input')}},'identifier'),/blocked input/);
  await submit({url:()=>'/identifier',waitForURL:async()=>{throw Error('No navigation yet')}},{click:async()=>{}},{},'identifier');

  const source=ts.createSourceFile('gmail.ts',fs.readFileSync('packages/main/src/modules/LoginWithGmail.ts','utf8'),ts.ScriptTarget.Latest,true);
  let perform;
  function visit(node){if(ts.isFunctionDeclaration(node)&&node.name?.text==='performGoogleAccountLogin') perform=node.getText(source);ts.forEachChild(node,visit)}
  visit(source);
  let current=''; let completed=false; let fillCalls=0;
  const page={url:()=>current,goto:async url=>{current=url},locator:selector=>({first(){return this},waitFor:async()=>{},click:async()=>{current='https://accounts.google.com/v3/signin/challenge/pwd'},fill:async(value,options)=>{
    assert.equal(value,'example-secret');assert.equal(options.timeout,3000);
    if(++fillCalls===1) throw Error('Transient password input replacement');
  }})};
  const deps={
    GOOGLE_ACCOUNT_URL:'https://myaccount.google.com/',GOOGLE_ACCOUNT_CHOOSER_URL:'https://accounts.google.com/AccountChooser',
    isGoogleAccountLandingPage:()=>false, waitForExpectedGoogleAccount:async()=>completed,
    useSelector:()=>({}),isBrowserConnected:()=>true,rejectGoogleDeviceVerification:async()=>{},dismissGoogleOptionalPrompt:async()=>false,
    sleep:async seconds=>assert.ok(seconds<=0.5,'Do not add fixed pauses before/after password entry'),
    submitGoogleLoginStep:async()=>{completed=true;current='https://myaccount.google.com/'},
    bringToFront:()=>assert.fail('Transient input failure must retry automatically'),
  };
  const fn=new Function(...Object.keys(deps),ts.transpile(perform,{target:ts.ScriptTarget.ES2020})+';return performGoogleAccountLogin;')(...Object.values(deps));
  await fn(page,{}, {email:'test@example.com',password:'example-secret'});
  assert.equal(fillCalls,2);
  console.log('PASS: submission skips page-load waits, navigation errors recover, password entry retries automatically');
})().catch(error=>{console.error(error);process.exitCode=1});
