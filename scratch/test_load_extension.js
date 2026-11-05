const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const extDir = path.join(__dirname, 'test_ext');
const profileDir = path.join(__dirname, 'test_ext_profile');

// Ensure directories exist
fs.mkdirSync(extDir, { recursive: true });
fs.mkdirSync(profileDir, { recursive: true });

// Create manifest.json (Manifest V3)
const manifest = {
  "manifest_version": 3,
  "name": "Test Note Extension",
  "version": "1.0",
  "content_scripts": [
    {
      "matches": ["<all_urls>"],
      "js": ["content.js"],
      "run_at": "document_start",
      "world": "MAIN"
    }
  ]
};
fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

// Create content.js
const contentJs = `
console.log('--- TEST EXTENSION LOADED IN MAIN WORLD ---');
window.myExtensionLoaded = true;
`;
fs.writeFileSync(path.join(extDir, 'content.js'), contentJs);

console.log('Launching Chrome with --load-extension...');
const child = spawn(chromePath, [
  `--user-data-dir=${profileDir}`,
  `--load-extension=${extDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  'https://example.com'
], { detached: true, stdio: 'ignore' });
child.unref();

setTimeout(() => {
  console.log('Chrome launched. Please check if the console displays the test message.');
  process.exit(0);
}, 3000);
