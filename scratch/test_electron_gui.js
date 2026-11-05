const { _electron: electron } = require('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/node_modules/playwright-core');
const path = require('path');
const fs = require('fs');

async function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function run() {
  const appPath = '/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist/mac-arm64/Hedra自动登入.app/Contents/MacOS/Hedra自动登入';
  console.log('Launching Electron app at:', appPath);

  const electronApp = await electron.launch({
    executablePath: appPath,
    timeout: 30000,
  });

  console.log('App launched. Waiting 8 seconds for data loading...');
  const window = await electronApp.firstWindow();
  await delay(8000);

  // Capture a screenshot of the Electron UI
  const uiScreenshot = path.join('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist', 'ui_screenshot.png');
  console.log('Capturing UI screenshot to:', uiScreenshot);
  await window.screenshot({ path: uiScreenshot }).catch(() => {});
  console.log('UI screenshot captured.');

  // Find the first "打开浏览器" button and click it
  const openButton = window.locator('.nv-row .nv-col--actions button').first();
  
  try {
    console.log('Clicking the "打开浏览器" button...');
    await openButton.click({ timeout: 10000 });
    console.log('Clicked "打开浏览器" button successfully.');
  } catch (err) {
    console.error('Failed to click open button:', err.message);
  }

  console.log('Waiting 15 seconds to let the Chrome browser launch...');
  await delay(15000);

  // Capture UI screenshot after click
  const afterScreenshot = path.join('/Volumes/jw/代码/批量登陆账号/Hedra自动登陆/dist', 'ui_after_click_screenshot.png');
  await window.screenshot({ path: afterScreenshot }).catch(() => {});
  console.log('UI after click screenshot captured to:', afterScreenshot);

  console.log('Closing Electron app...');
  await electronApp.close();
  console.log('Test complete.');
}

run().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('Test run failed:', err);
  process.exit(1);
});
