const { _electron: electron, chromium } = require('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/node_modules/playwright-core');
const { execSync, exec } = require('child_process');
const path = require('path');
const fs = require('fs');

async function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 杀掉所有相关的 Electron 和 Chrome 进程，以保证干净的测试环境
function killProcesses() {
  console.log('Cleaning up existing processes...');
  
  // 杀掉已运行的 Hedra 自动登入 app
  try {
    execSync("pkill -9 -f 'Hedra自动登入'", { stdio: 'ignore' });
    console.log('Killed existing Hedra自动登入 instances.');
  } catch (e) {}

  // 杀掉使用该项目 Profiles 启动的 Chrome 进程 (避免杀错用户的普通 Chrome)
  try {
    const output = execSync("ps aux | grep -i 'Google Chrome' | grep 'Profiles/' | awk '{print $2}'").toString().trim();
    if (output) {
      const pids = output.split('\n').filter(Boolean);
      console.log(`Killing profile Chrome PIDs: ${pids.join(', ')}`);
      for (const pid of pids) {
        try {
          process.kill(parseInt(pid), 'SIGKILL');
        } catch (err) {}
      }
    }
  } catch (e) {}
}

// 解析当前正在运行且属于项目的 Chrome 调试端口
function getChromeDebugPorts() {
  try {
    const output = execSync("ps aux | grep -i 'Google Chrome' | grep 'remote-debugging-port'").toString();
    const matches = [...output.matchAll(/--remote-debugging-port=(\d+)/g)];
    const ports = matches.map(m => parseInt(m[1]));
    // 去重
    return [...new Set(ports)];
  } catch (e) {
    return [];
  }
}

async function run() {
  killProcesses();
  await delay(2000);

  const appPath = '/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist/mac-arm64/Hedra自动登入.app/Contents/MacOS/Hedra自动登入';
  console.log('Launching Electron app at:', appPath);

  const electronApp = await electron.launch({
    executablePath: appPath,
    timeout: 30000,
  });

  console.log('App launched. Waiting 8 seconds for data loading and UI stability...');
  const window = await electronApp.firstWindow();
  await delay(8000);

  // 截图初始 UI
  const initialUiScreenshot = path.join('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist', 'ui_test_initial.png');
  await window.screenshot({ path: initialUiScreenshot }).catch(() => {});
  console.log('Initial UI screenshot captured to:', initialUiScreenshot);

  // 探测并使用正确的布局选择器
  let firstOpenBtn, secondOpenBtn;
  if (await window.locator('.nv-list-row').count() > 0) {
    console.log('Detected DetailView (three-column) layout.');
    firstOpenBtn = window.locator('.nv-list-row').nth(0).locator('button:not(.nv-badge-add-btn)').first();
    secondOpenBtn = window.locator('.nv-list-row').nth(1).locator('button:not(.nv-badge-add-btn)').first();
  } else if (await window.locator('.nv-row .nv-col--actions').count() > 0) {
    console.log('Detected TableView layout.');
    firstOpenBtn = window.locator('.nv-row .nv-col--actions').nth(0).locator('button:not(.nv-badge-add-btn)').first();
    secondOpenBtn = window.locator('.nv-row .nv-col--actions').nth(1).locator('button:not(.nv-badge-add-btn)').first();
  } else {
    throw new Error('Unable to find any account row locator in the UI!');
  }

  // 第一步：点击第一个账号的“打开浏览器”按钮
  console.log('Opening browser for the first account (row 0)...');
  await firstOpenBtn.click({ timeout: 10000 });
  console.log('Clicked first "打开浏览器" button.');

  await delay(5000);

  // 第二步：点击第二个账号的“打开浏览器”按钮
  console.log('Opening browser for the second account (row 1)...');
  await secondOpenBtn.click({ timeout: 10000 });
  console.log('Clicked second "打开浏览器" button.');

  // 等待两个浏览器完全开启和页面加载
  console.log('Waiting 20 seconds for both browsers to load Hedra login pages and clear Cloudflare Turnstile...');
  await delay(20000);

  // 截图点击后的 UI
  const afterUiScreenshot = path.join('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist', 'ui_test_after.png');
  await window.screenshot({ path: afterUiScreenshot }).catch(() => {});
  console.log('After click UI screenshot captured to:', afterUiScreenshot);

  // 扫描运行的 Chrome 调试端口，连接并截图
  const debugPorts = getChromeDebugPorts();
  console.log('Detected active Chrome remote debugging ports:', debugPorts);

  let browserIndex = 1;
  for (const port of debugPorts) {
    console.log(`Connecting to browser on port ${port}...`);
    let browser;
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10000 });
      const context = browser.contexts()[0];
      if (context) {
        const pages = context.pages();
        console.log(`Browser on port ${port} has ${pages.length} pages.`);
        for (let i = 0; i < pages.length; i++) {
          const page = pages[i];
          let url = page.url();
          let title = await page.title().catch(() => 'No Title');
          console.log(`Page ${i} initial: URL="${url}", Title="${title}"`);

          let retries = 25; // 最多额外等 25 秒
          while ((title === '请稍候…' || url.includes('__cf_')) && retries > 0) {
            console.log(`[Port ${port}] Page is verifying (Title="${title}", URL="${url}"). Waiting 1s... (${retries} left)`);
            
            // 尝试自动点击 Cloudflare Turnstile 验证码的多选框
            try {
              const cfFrame = page.frames().find(f => f.url().includes('challenges.cloudflare.com'));
              if (cfFrame) {
                // Turnstile 多选框的选择器可能是 input[type="checkbox"], .ctp-checkbox-label, 或者 #challenge-stage
                const selectors = ['#challenge-stage', 'input[type="checkbox"]', '.ctp-checkbox-label', '.cb-i'];
                for (const selector of selectors) {
                  const el = cfFrame.locator(selector).first();
                  if (await el.isVisible().catch(() => false)) {
                    console.log(`[Port ${port}] Found Turnstile element "${selector}". Clicking...`);
                    await el.click().catch(() => {});
                    break;
                  }
                }
              }
            } catch (e) {
              console.log(`[Port ${port}] Turnstile click attempt failed:`, e.message);
            }

            await delay(1000);
            url = page.url();
            title = await page.title().catch(() => 'No Title');
            retries--;
          }

          console.log(`Page ${i} final: URL="${url}", Title="${title}"`);
          const browserScreenshot = path.join('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist', `browser_${browserIndex}_page_${i}.png`);
          console.log(`Capturing browser screenshot to:`, browserScreenshot);
          await page.screenshot({ path: browserScreenshot }).catch((err) => {
            console.error('Failed to capture browser page screenshot:', err.message);
          });
        }
      }
    } catch (err) {
      console.error(`Failed to interact with browser on port ${port}:`, err.message);
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
    browserIndex++;
  }

  console.log('Closing Electron app...');
  await electronApp.close();
  console.log('Test completed successfully.');
}

run().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('Test run failed:', err);
  process.exit(1);
});
