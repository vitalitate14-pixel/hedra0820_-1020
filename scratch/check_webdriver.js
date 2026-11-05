const { chromium } = require('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/node_modules/playwright-core');

async function test() {
  const port = 51775; // Using a dummy port or let's launch Chrome
  const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const { spawn } = require('child_process');
  const path = require('path');
  const fs = require('fs');

  const profileDir = path.join(__dirname, 'temp_test_profile');
  fs.mkdirSync(profileDir, { recursive: true });

  console.log('Launching test Chrome...');
  const child = spawn(chromePath, [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=59999`,
    '--disable-blink-features=AutomationControlled',
    'about:blank'
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  await new Promise(resolve => setTimeout(resolve, 3000));

  try {
    const browser = await chromium.connectOverCDP('http://127.0.0.1:59999');
    const context = browser.contexts()[0];
    
    // Mimic the exact injection in noteInjector.ts
    await context.exposeFunction('getNoteFromPage', () => 'test');
    await context.exposeFunction('saveNoteFromPage', () => 'test');
    await context.exposeFunction('fetchImageAsBase64', () => 'test');
    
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

    const page = await context.newPage();
    await page.goto('https://chatgpt.com/');
    await new Promise(resolve => setTimeout(resolve, 5000));

    const webdriverValue = await page.evaluate(() => navigator.webdriver);
    const hasGetNote = await page.evaluate(() => 'getNoteFromPage' in window);
    const getNoteValue = await page.evaluate(() => window.getNoteFromPage);

    console.log('='.repeat(40));
    console.log('navigator.webdriver:', webdriverValue);
    console.log('Does window have getNoteFromPage:', hasGetNote);
    console.log('window.getNoteFromPage value:', getNoteValue);
    console.log('='.repeat(40));

    await browser.close();
  } catch (err) {
    console.error('Error:', err);
  } finally {
    try { process.kill(child.pid, 'SIGKILL'); } catch (e) {}
  }
}

test();
