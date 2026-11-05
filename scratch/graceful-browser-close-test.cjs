const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const moduleObj = {exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('packages/main/src/helpers/gracefulBrowserClose.ts','utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText, {module:moduleObj,exports:moduleObj.exports,setTimeout,Date,Promise});
const close = actions => moduleObj.exports.closeBrowserGracefully(actions, 5, 5);
(async()=>{
  for (const mode of ['normal','disconnect','term','kill','hung']) {
    let alive = true;
    const calls = [];
    await close({
      isAlive:()=>alive,
      requestClose:async()=>{
        calls.push('close');
        if (mode === 'normal' || mode === 'disconnect') alive = false;
        if (mode === 'disconnect') throw Error('Connection closed during normal exit');
        if (mode === 'hung') await new Promise(()=>{});
      },
      terminate:signal=>{calls.push(signal);if(signal === 'SIGKILL' || mode === 'term' || mode === 'hung') alive = false;},
    });
    assert.deepEqual(calls, mode === 'normal' || mode === 'disconnect' ? ['close'] : mode === 'kill' ? ['close','SIGTERM','SIGKILL'] : ['close','SIGTERM']);
  }
  await close({isAlive:()=>false,requestClose:()=>assert.fail('Already closed'),terminate:()=>assert.fail('Already closed')});
  await assert.rejects(close({isAlive:()=>true,requestClose:async()=>{},terminate:()=>{}}),/关闭超时/);

  // Exercise the exact methods used by the account list's batch-close IPC handler.
  const source = ts.createSourceFile('taskManager.ts',fs.readFileSync('packages/main/src/modules/taskManager.ts','utf8'),ts.ScriptTarget.Latest,true);
  const methods = [];
  function visit(node) {
    if(ts.isMethodDeclaration(node) && ['closeBrowserForAccount','closeBrowsersByIds'].includes(node.name.getText(source))) methods.push(node.getText(source));
    ts.forEachChild(node,visit);
  }
  visit(source);
  const calls = [];
  const alivePids = new Set([20]);
  const code = ts.transpile(`class BatchCloseTest { ${methods.join('\n')} }`,{target:ts.ScriptTarget.ES2020});
  const Manager = new Function('renderLog','killChromeBrowserByWindowname','isPidAlive','closeChromeProcess','AccountStatusEnum',code+';return BatchCloseTest;')(
    ()=>{},()=>assert.fail('Managed sessions must not be killed by window title'),pid=>alivePids.has(pid),async pid=>{calls.push(`normal:${pid}`);alivePids.delete(pid)}, {RUNNING:'running',WAITING_FOR_ACTION:'waiting_for_action',ERROR:'error'});
  const manager = new Manager();
  const managed = {account:{id:1,email:'test@example.com'},status:'success',browserSession:{closeBrowser:async()=>calls.push('managed-normal'),process:{kill:()=>assert.fail('No unconditional kill after normal close')}}};
  manager.accountMap = new Map([[1,managed]]);
  manager.simpleAccountMap = new Map([[2,{account:{id:2},pids:[20]}]]);
  manager.disposeAccount = async id => manager.closeBrowserForAccount(manager.accountMap.get(id),true);
  await manager.closeBrowsersByIds([1,2]);
  assert.deepEqual(calls,['managed-normal','normal:20']);
  assert.equal(manager.simpleAccountMap.size,0);
  let releaseSlow;
  const slowExit = new Promise(resolve => { releaseSlow = resolve; });
  const started = [];
  manager.accountMap = new Map(Array.from({length:9},(_,index)=>[index,{
    account:{id:index},status:'success',browserSession:{closeBrowser:async()=>{started.push(index);if(index === 0) await slowExit;}}
  }]));
  const batch = manager.closeBrowsersByIds([0,1,2,3,4,5,6,7,8]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(started.length,9,'A slow window must not hold up the next group');
  releaseSlow();
  await batch;
  let alive = true;
  const began = Date.now();
  await moduleObj.exports.closeBrowserGracefully({isAlive:()=>alive,requestClose:async()=>{alive=false},terminate:()=>assert.fail('Normal exit must not force close')});
  assert.ok(Date.now()-began < 1000,'Successful exit must not wait for the full grace period');
  console.log('PASS: graceful close, timeout fallback, rolling batch concurrency, and immediate completion after normal exit');
})().catch(error=>{console.error(error);process.exitCode=1});
