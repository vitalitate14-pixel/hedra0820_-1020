const { _electron: electron } = require('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/node_modules/playwright-core');
const { execSync } = require('child_process');
const path = require('path');

async function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function killProcesses() {
  console.log('Cleaning up existing processes...');
  try {
    execSync("pkill -9 -f 'Hedra自动登入'", { stdio: 'ignore' });
  } catch (e) {}
  try {
    const output = execSync("ps aux | grep -i 'Google Chrome' | grep 'Profiles/' | awk '{print $2}'").toString().trim();
    if (output) {
      const pids = output.split('\n').filter(Boolean);
      for (const pid of pids) {
        try { process.kill(parseInt(pid), 'SIGKILL'); } catch (err) {}
      }
    }
  } catch (e) {}
}

async function run() {
  killProcesses();
  await delay(2000);

  const appPath = '/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist/mac-arm64/Hedra自动登入.app/Contents/MacOS/Hedra自动登入';
  console.log('Launching Electron app on your screen...');

  const electronApp = await electron.launch({
    executablePath: appPath,
    timeout: 30000,
  });

  const window = await electronApp.firstWindow();
  await delay(8000);

  let firstOpenBtn, secondOpenBtn;
  if (await window.locator('.nv-list-row').count() > 0) {
    console.log('Using DetailView selectors.');
    firstOpenBtn = window.locator('.nv-list-row').nth(0).locator('button:not(.nv-badge-add-btn)').first();
    secondOpenBtn = window.locator('.nv-list-row').nth(1).locator('button:not(.nv-badge-add-btn)').first();
  } else {
    console.log('Using TableView selectors.');
    firstOpenBtn = window.locator('.nv-row .nv-col--actions').nth(0).locator('button:not(.nv-badge-add-btn)').first();
    secondOpenBtn = window.locator('.nv-row .nv-col--actions').nth(1).locator('button:not(.nv-badge-add-btn)').first();
  }

  console.log('Opening first browser...');
  await firstOpenBtn.click({ timeout: 10000 });
  await delay(5000);

  console.log('Opening second browser...');
  await secondOpenBtn.click({ timeout: 10000 });

  console.log('Both browsers launched successfully!');
  console.log('Leaving the app and browsers open for your testing.');
  console.log('This script will remain active. Press Ctrl+C in terminal if you want to force terminate it later.');

  // Infinite wait to keep the Playwright process and browsers alive
  while (true) {
    await delay(10000);
  }
}

run().catch((err) => {
  console.error('Failed to run:', err);
});
