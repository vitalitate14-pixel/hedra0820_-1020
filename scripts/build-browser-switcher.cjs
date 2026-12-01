const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'buildResources/browser-switcher');

if (process.platform === 'darwin') {
  const cache = path.join(require('node:os').tmpdir(), 'hedra-browser-swift-cache');
  execFileSync('xcrun', ['swiftc', '-module-cache-path', cache, path.join(dir, 'BrowserWindows.swift'), '-o', path.join(dir, 'browser-windows')], { stdio: 'inherit' });
  // 焦点保安：防止后台账号浏览器抢占焦点
  execFileSync('xcrun', ['swiftc', '-O', '-module-cache-path', cache, path.join(dir, 'FocusGuard.swift'), '-o', path.join(dir, 'focus-guard')], { stdio: 'inherit' });
} else if (process.platform === 'win32') {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const csc = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find((p) => fs.existsSync(p));

  if (!csc) {
    console.warn('[build-browser-switcher] 未找到 .NET Framework 4.x csc.exe，将跳过预编译 Windows 原生窗口助手（运行时会自动回退）');
    process.exit(0);
  }

  execFileSync(
    csc,
    [
      '/nologo',
      '/optimize+',
      '/target:exe',
      '/r:System.dll',
      '/r:System.Drawing.dll',
      '/r:System.Web.Extensions.dll',
      `/out:${path.join(dir, 'browser-windows.exe')}`,
      path.join(dir, 'BrowserWindows.cs'),
    ],
    { stdio: 'inherit' },
  );

  execFileSync(
    csc,
    [
      '/nologo',
      '/optimize+',
      '/target:exe',
      '/r:System.dll',
      '/r:System.Web.Extensions.dll',
      `/out:${path.join(dir, 'focus-guard.exe')}`,
      path.join(dir, 'FocusGuard.cs'),
    ],
    { stdio: 'inherit' },
  );
}
