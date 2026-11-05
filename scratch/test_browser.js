const { spawn } = require('child_process');
const { chromium } = require('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/node_modules/playwright-core');
const path = require('path');
const fs = require('fs');

async function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function guessChromePath() {
  if (process.platform === 'darwin') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  } else if (process.platform === 'win32') {
    return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  }
  return '/usr/bin/google-chrome';
}

async function runTest() {
  const chromePath = guessChromePath();
  console.log('Using Chrome executable:', chromePath);
  if (!fs.existsSync(chromePath)) {
    console.error('Chrome executable not found!');
    return;
  }

  const profileDir = path.join(__dirname, 'test_profile');
  fs.mkdirSync(profileDir, { recursive: true });

  const port = 48822;

  console.log('Spawning Chrome to chatgpt.com...');
  const child = spawn(chromePath, [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    '--disable-blink-features=AutomationControlled',
    'https://chatgpt.com/'
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  console.log('Waiting 5 seconds for browser to initialize...');
  await delay(5000);

  let browser;
  try {
    console.log('Connecting via Playwright...');
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0];
    
    // Inject the note helper script logic (with the iframe fix) just like our app does
    await context.addInitScript({
      content: `
        (function() {
          const _getNote = window.getNoteFromPage;
          const _saveNote = window.saveNoteFromPage;
          const _fetchImage = window.fetchImageAsBase64;
          try {
            delete window.getNoteFromPage;
            delete window.saveNoteFromPage;
            delete window.fetchImageAsBase64;
          } catch (e) {}
        })();
      `
    });

    const pages = context.pages();
    const page = pages[0] || (await context.newPage());
    
    console.log('Current page URL:', page.url());
    console.log('Waiting 15 seconds to let Cloudflare load and verify...');
    await delay(15000);

    const title = await page.title();
    const finalUrl = page.url();
    console.log('Page Title after 15s:', title);
    console.log('Page URL after 15s:', finalUrl);

    const screenshotPath = path.join('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist', 'test_screenshot.png');
    console.log('Capturing screenshot to:', screenshotPath);
    await page.screenshot({ path: screenshotPath, fullPage: false });
    console.log('Screenshot captured successfully.');

  } catch (err) {
    console.error('Test error:', err);
  } finally {
    if (browser) {
      console.log('Closing Playwright session...');
      await browser.close().catch(() => {});
    }
    console.log('Terminating Chrome process...');
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch (e) {}
  }
}

runTest().then(() => {
  console.log('Test completed.');
  process.exit(0);
}).catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
