import { app } from 'electron';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { unprotectBrowserPid } from './focusGuard';
import { findWindowsCscExe } from './win32ProcessHelper';

const run = promisify(execFile);

const WIN_HELPER_CONFIG = {
  'browser-windows': {
    source: 'BrowserWindows.cs',
    exe: 'browser-windows.exe',
    refs: ['/r:System.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll'],
  },
  'focus-guard': {
    source: 'FocusGuard.cs',
    exe: 'focus-guard.exe',
    refs: ['/r:System.dll', '/r:System.Web.Extensions.dll'],
  },
} as const;

const compiledWinCache = new Map<string, string>();

/**
 * 解析原生窗口 / 焦点助手可执行文件路径。
 * - macOS: buildResources/browser-switcher/<name>
 * - Windows: 优先使用预编译的 <name>.exe；若尚未预编译，运行时自动调用系统自带 .NET csc.exe 编译到 userData/win-helpers/
 */
export function resolveNativeHelperBinary(name: 'browser-windows' | 'focus-guard'): string | null {
  const dir = join(app.getAppPath(), 'buildResources', 'browser-switcher');
  if (process.platform === 'darwin') {
    const bin = join(dir, name);
    return existsSync(bin) ? bin : null;
  }
  if (process.platform !== 'win32') return null;

  const cfg = WIN_HELPER_CONFIG[name];
  const prebuilt = join(dir, cfg.exe);
  if (existsSync(prebuilt)) return prebuilt;

  const cached = compiledWinCache.get(name);
  if (cached && existsSync(cached)) return cached;

  const srcPath = join(dir, cfg.source);
  if (!existsSync(srcPath)) return null;

  const outDir = join(app.getPath('userData'), 'win-helpers');
  const outExe = join(outDir, cfg.exe);
  try {
    mkdirSync(outDir, { recursive: true });
    let needCompile = !existsSync(outExe);
    if (!needCompile) {
      try {
        needCompile = statSync(srcPath).mtimeMs > statSync(outExe).mtimeMs;
      } catch {
        needCompile = true;
      }
    }
    if (needCompile) {
      const csc = findWindowsCscExe();
      if (!csc) return null;
      execFileSync(
        csc,
        ['/nologo', '/optimize+', '/target:exe', ...cfg.refs, `/out:${outExe}`, srcPath],
        { timeout: 30_000, windowsHide: true, stdio: 'ignore' },
      );
    }
    if (existsSync(outExe)) {
      compiledWinCache.set(name, outExe);
      return outExe;
    }
  } catch (err) {
    console.error(`[BrowserWindowNative] 编译 Windows 原生助手 ${name} 失败:`, err);
  }
  return null;
}

export async function runBrowserWindowNative(args = ['list']): Promise<any> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return { error: '浏览器窗口切换目前支持 macOS 与 Windows。', windows: [] };
  }
  // 软件主动把某个浏览器切到前台（切窗 / 人工处理 / 浏览器切换器）= 用户要看它，先解除焦点保安对它的保护
  if (args[0] === 'activate-app' || args[0] === 'activate') {
    const pid = Number(String(args[1] || '').split(':')[0]);
    if (Number.isInteger(pid) && pid > 0) await unprotectBrowserPid(pid);
  }
  const bin = resolveNativeHelperBinary('browser-windows');
  if (!bin) {
    return {
      error: process.platform === 'win32'
        ? '窗口识别失败：未找到 Windows 窗口助手（需要 .NET Framework 4.x 或预编译 browser-windows.exe）。'
        : '窗口识别失败：请先构建 macOS 窗口助手。',
      windows: [],
    };
  }
  try {
    const { stdout } = await run(bin, args, {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return JSON.parse(stdout);
  } catch (error: any) {
    return {
      error: `窗口识别失败：${error.code === 'ENOENT' ? '未找到原生窗口助手。' : error.message}`,
      windows: [],
    };
  }
}
