// macOS 本机回归：仅用临时配置和本地页面，不读取或登录真实账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { chromium } = require('playwright-core');
const getPort = require('get-port');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const helper = path.join(root, 'buildResources/browser-switcher/browser-windows');
const run = promisify(execFile);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const api = {};
const source = ts.transpileModule(fs.readFileSync(path.join(root, 'packages/main/src/helpers/backgroundBrowser.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
vm.runInNewContext(source, {
  exports: api, process, console, setInterval, clearInterval, setTimeout,
  require: name => name === 'electron' ? { app: { getAppPath: () => root } } : require(name),
});

async function frontPid() {
  const { stdout } = await run(helper, ['capture-startup-focus']);
  return JSON.parse(stdout).pid;
}

async function main() {
  assert.equal(process.platform, 'darwin');
  const baseline = await frontPid();
  assert.ok(baseline > 0, '需要在可访问桌面的会话中运行，无法读取前台应用时不启动测试浏览器');
  const profiles = [];
  const sessions = [];
  const samples = [];
  let stage = 'before-launch';
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const observedStage = stage;
      samples.push({ stage: observedStage, pid: await frontPid() });
      await pause(50);
    }
  })();
  try {
    for (let i = 0; i < 2; i++) {
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hedra-background-check-'));
      profiles.push(profile);
      const port = await getPort();
      stage = `launch-${i}`;
      const proc = await api.launchMacBackgroundBrowser('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
        `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
        '--no-first-run', '--no-default-browser-check', '--no-startup-window',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      ]);
      const session = { proc, browser: null };
      sessions.push(session);
      await pause(500);
      const deadline = Date.now() + 15_000;
      while (!session.browser && Date.now() < deadline) {
        try { session.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 500 }); }
        catch { await pause(100); }
      }
      assert.ok(session.browser, '后台浏览器 CDP 必须可连接');
      const context = session.browser.contexts()[0];
      assert.ok(context, '无启动窗口时仍必须能获取持久化上下文');
      stage = `create-page-${i}`;
      const page = await api.createBackgroundPage(session.browser, context);
      await pause(500);
      stage = `fill-click-${i}`;
      await page.setContent('<input id="value"><button onclick="document.body.dataset.done=document.querySelector(\'input\').value">submit</button>');
      await page.locator('#value').fill('background works');
      await page.locator('button').click();
      assert.equal(await page.locator('body').getAttribute('data-done'), 'background works');
      await pause(500);
      // 第二个后台标签页和窗口弹出也不能将应用激活。
      stage = `second-page-${i}`;
      await api.createBackgroundPage(session.browser, context);
      await pause(500);
      stage = `popup-${i}`;
      const popupPromise = context.waitForEvent('page');
      await page.evaluate(() => window.open('about:blank', '_blank', 'width=400,height=300'));
      await popupPromise;
      await pause(500);
    }
    await pause(1000);
    const browserPids = new Set(sessions.map(s => s.proc.pid));
    assert.ok(samples.length > 5);
    const stolen = samples.filter(sample => browserPids.has(sample.pid));
    assert.equal(stolen.length, 0, `Chrome 曾抢到前台：${JSON.stringify([...new Set(stolen.map(sample => `${sample.stage}:browser-${sessions.findIndex(s => s.proc.pid === sample.pid)}`))])}`);
    console.log(`PASS: 两个浏览器启动、后台页面输入点击、新标签页及弹窗均未抢到前台（${samples.length} 次采样）`);
  } finally {
    sampling = false;
    await sampler;
    for (const { proc, browser } of sessions) {
      if (browser) {
        try { const session = await browser.newBrowserCDPSession(); await session.send('Browser.close'); } catch {}
        await browser.close().catch(() => {});
      }
      for (let i = 0; i < 30 && proc.exitCode === null; i++) await pause(100);
      if (proc.exitCode === null) proc.kill('SIGTERM');
    }
    // 只删除本脚本生成的临时测试配置。
    for (const profile of profiles) fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
