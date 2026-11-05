const { execFileSync } = require('node:child_process');
const path = require('node:path');
if (process.platform === 'darwin') {
  const root = path.resolve(__dirname, '..');
  execFileSync('xcrun', ['swiftc', '-module-cache-path', path.join(require('node:os').tmpdir(), 'hedra-browser-swift-cache'), path.join(root, 'buildResources/browser-switcher/BrowserWindows.swift'), '-o', path.join(root, 'buildResources/browser-switcher/browser-windows')], { stdio: 'inherit' });
}
