const { execFileSync } = require('node:child_process');
const path = require('node:path');
if (process.platform === 'darwin') {
  const root = path.resolve(__dirname, '..');
  const cache = path.join(require('node:os').tmpdir(), 'hedra-browser-swift-cache');
  const dir = path.join(root, 'buildResources/browser-switcher');
  execFileSync('xcrun', ['swiftc', '-module-cache-path', cache, path.join(dir, 'BrowserWindows.swift'), '-o', path.join(dir, 'browser-windows')], { stdio: 'inherit' });
  // 焦点保安：防止后台账号浏览器抢占焦点
  execFileSync('xcrun', ['swiftc', '-O', '-module-cache-path', cache, path.join(dir, 'FocusGuard.swift'), '-o', path.join(dir, 'focus-guard')], { stdio: 'inherit' });
}
