import { platform } from 'node:process';
import { basename as pathLabel } from 'node:path';
import { existsSync, mkdirSync, readlinkSync } from 'node:fs';
import { spawn, ChildProcess } from 'node:child_process';
import { screen } from 'electron';
import getPort from 'get-port';
import { captureBrowserWindowsBeforeLaunch, recordNewHedraBrowserWindows } from './browserWindowOwnership';
import { openChromeInternalPage, ChromeExtensionActionError } from './openChromeInternalPage';

import { getStableProfilePath } from './bookmarksTemplate';
import { createNoteWidget } from './noteWidgetManager';
import { db } from '../db/DBServer';
import { renderLog } from './LogsHelper';
import { closeBrowserGracefully } from './gracefulBrowserClose';
import { runBrowserWindowNative } from './browserWindowNative';
import { protectBrowserPid } from './focusGuard';
import { killWindowsProcessTree } from './win32ProcessHelper';

// 保持对子进程的引用，防止被 GC 回收
const keepAliveProcesses: Map<number, ChildProcess> = new Map();

export const emailToPidMap = new Map<string, number>();
export const sysDirToPidMap = new Map<string, number>();

export async function spawnFallbackOpen(
  ids: number[],
  emailOf: Record<number, string>,
  urlMap: Record<number, string> = {},
  opts?: { background?: boolean; extraArgs?: string[] },
) {
  const chrome = await guessChromeExecutablePath();
  if (!chrome) return;
  const settings = await db.Settings.getSettings().catch(() => null);
  const openMap: Record<number, number> = {};
  const beforeWindows = await captureBrowserWindowsBeforeLaunch();
  const isBg = Boolean(opts?.background);
  await Promise.all(ids.map(async id => {
    const email = emailOf[id];
    if (!email) return;
    const userDataDir = getStableProfilePath(email);
    const url = urlMap[id] || 'https://www.hedra.com/';
    const urlList = String(url)
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);
    const isMuseTarget = urlList.some((u) => /^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(u));
    const mergedExtraArgs = [
      ...(isMuseTarget
        ? [
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights',
          ]
        : []),
      ...(opts?.extraArgs || []),
    ];
    // 分配本机调试端口，供 mini 悬浮栏显示浏览器画面
    const pid = await launchChromeWithExtensions(chrome, userDataDir, url, 'Default', undefined, beforeWindows, {
      maximize: !isBg,
      previewPort: true,
      background: isBg,
      extraArgs: mergedExtraArgs.length > 0 ? mergedExtraArgs : undefined,
    });
    if (pid) {
      openMap[id] = pid;
      emailToPidMap.set(email, pid);
      if (settings?.enableNoteWidget !== false) {
        createNoteWidget(pid, { email }, isBg ? { noFocus: true } : undefined);
      }
    }
  }));
  return openMap;
}

export function guessChromeExecutablePath(): Promise<string | undefined> {
  const map: Partial<Record<NodeJS.Platform, string[]>> = {
    win32: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    ],
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/snap/bin/chromium'],
  };
  const paths = map[platform as NodeJS.Platform];
  if (paths) for (const p of paths) if (p && existsSync(p)) return Promise.resolve(p);
  return Promise.resolve(undefined);
}

/** 普通批量打开时让窗口铺满鼠标所在屏幕的可用区域（保留菜单栏和 Dock）。 */
function maximizedWindowArgs(): string[] {
  try {
    const { x, y, width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    return [`--window-position=${x},${y}`, `--window-size=${width},${height}`];
  } catch {
    return ['--start-maximized'];
  }
}

/**
 * 启动 Chrome（简单 spawn）
 */
export async function launchChromeWithExtensions(
  chromePath: string,
  userDataDir: string,
  url?: string,
  profileDirectory = 'Default',
  port?: number,
  windowSnapshot?: Set<string> | null,
  options?: { maximize?: boolean; previewPort?: boolean; background?: boolean; extraArgs?: string[] },
): Promise<number | null> {
  try {
    mkdirSync(userDataDir, { recursive: true });
    const parsedUrls = (url && typeof url === 'string'
      ? url
          .split(/\r?\n/)
          .map((u) => u.trim())
          .filter(Boolean)
      : []);
    const targetUrls = parsedUrls.length > 0 ? parsedUrls : ['about:blank'];
    const internalUrl = targetUrls.find((u) => /^chrome:\/\//i.test(u));
    const normalUrls = targetUrls.filter((u) => !/^chrome:\/\//i.test(u));
    const isInternalPage = Boolean(internalUrl);
    // previewPort：「打开选中」也开启调试端口（Chrome 默认只监听 127.0.0.1），mini 悬浮栏才能显示实时画面
    const debugPort = port || (isInternalPage || options?.previewPort ? await getPort() : undefined);
    const args = [
      `--user-data-dir=${userDataDir}`,
      `--profile-directory=${profileDirectory}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-blink-features=AutomationControlled',
      // 只对新启动的浏览器生效；已打开的配置会在原窗口里新开标签页。
      ...(options?.maximize ? maximizedWindowArgs() : []),
      // 窗口被其他窗口挡住时继续渲染，否则 mini 悬浮栏里的画面会停住
      ...(options?.previewPort ? ['--disable-backgrounding-occluded-windows'] : []),
      // 调用方额外指定的参数（例如 Flow 批量轮换池的 --lang=zh-CN），默认没有
      ...(options?.extraArgs || []),
      // 让 Chrome 复用同一配置目录的已有窗口，支持一次传入多个 URL 同时新开多个标签页。
      ...(normalUrls.length > 0 ? normalUrls : ['about:blank']),
    ];
    if (debugPort) {
      args.push(`--remote-debugging-port=${debugPort}`);
      args.push('--enable-unsafe-extension-debugging');
    }
    console.log('[ChromeOperator] launch args:', args);
    const beforeWindows = windowSnapshot === undefined ? await captureBrowserWindowsBeforeLaunch() : windowSnapshot;
    const readLockPid = (): number | undefined => {
      try {
        const lock = readlinkSync(`${userDataDir}/SingletonLock`);
        const p = Number(lock.slice(lock.lastIndexOf('-') + 1));
        if (Number.isInteger(p) && p > 0 && isPidAlive(p)) return p;
      } catch {}
      return undefined;
    };

    let chromePid: number | undefined;
    const appBundle = (platform === 'darwin' && options?.background && /\.app\/Contents\/MacOS\//.test(chromePath))
      ? chromePath.replace(/\/Contents\/MacOS\/.*$/, '')
      : '';

    if (appBundle && existsSync('/usr/bin/open')) {
      // macOS open -g (--background)：不把新启动的 Chrome 激活到最前端，不抢当前窗口焦点
      const openChild = spawn('/usr/bin/open', ['-g', '-n', '-a', appBundle, '--args', ...args], { detached: true, stdio: 'ignore' });
      openChild.unref();
      // 外接盘读写慢时 SingletonLock 可能较晚出现；后台模式绝不回退到前台 spawn（否则会再启动一次并抢焦点）
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !chromePid) {
        chromePid = readLockPid();
        if (!chromePid) await new Promise((r) => setTimeout(r, 80));
      }
      if (chromePid) {
        // 交给焦点保安：open -g 启动后 Chrome 仍会自己露出窗口，保安会立即把它藏回去
        protectBrowserPid(chromePid, 'soft');
      } else {
        console.warn('[ChromeOperator] 后台启动 15 秒内未拿到进程号，不再前台重试：', userDataDir);
        return null;
      }
    } else if (platform === 'win32' && options?.background) {
      // Windows 后台启动：通过原生助手以 SW_SHOWMINNOACTIVE（不抢焦点）拉起，再交由焦点保安软保护
      const res = await runBrowserWindowNative(['launch-background', chromePath, JSON.stringify(args)]).catch(() => null);
      if (res && Number.isInteger(res.pid) && res.pid > 0) {
        chromePid = res.pid;
        protectBrowserPid(chromePid, 'soft');
      }
    }

    if (!chromePid) {
      const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
      child.unref();
      chromePid = readLockPid() || child.pid;
      if (platform === 'win32' && options?.background && chromePid) {
        protectBrowserPid(chromePid, 'soft');
      }
    }
    if (chromePid) recordNewHedraBrowserWindows(beforeWindows, chromePid, userDataDir, profileDirectory === 'Default' ? pathLabel(userDataDir) : `系统 Chrome · ${profileDirectory}`);
    if (isInternalPage && internalUrl && debugPort) {
      // 先返回并登记打开状态，扩展按钮和目录确认在后台执行。
      void (async () => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          try {
            await openChromeInternalPage(debugPort, internalUrl, chromePid);
            return;
          } catch (error) {
            if (error instanceof ChromeExtensionActionError) throw error;
            await new Promise(resolve => setTimeout(resolve, 300));
          }
        }
        throw new Error('扩展管理页未能打开，请先关闭该账号浏览器，再重新打开');
      })().catch(error => {
        console.error('[扩展管理页]', error);
        renderLog(`扩展管理页操作失败：${error instanceof Error ? error.message : String(error)}`, 'error');
      });
    }
    return chromePid ?? null;
  } catch (e) {
    console.error(e);
    if (url && /^chrome:\/\//i.test(url.trim())) throw e;
    return null;
  }
}

export function isPidAlive(pid?: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // On Windows, signal 0 is not supported, throwing EINVAL.
    // If it throws EINVAL or EPERM, the process is alive.
    // If it throws ESRCH, the process is dead.
    return e.code === 'EPERM' || e.code === 'EINVAL';
  }
}

// 用于账号列表“打开选中”产生的、未建立 Playwright 会话的浏览器。
export async function closeChromeProcess(pid: number): Promise<void> {
  await closeBrowserGracefully({
    requestClose: async () => {
      if (platform === 'darwin' || platform === 'win32') {
        const result = await runBrowserWindowNative(['quit-app', String(pid)]);
        if (result.error) throw new Error(result.error);
      }
    },
    isAlive: () => isPidAlive(pid),
    terminate: signal => {
      if (platform === 'win32') {
        void killWindowsProcessTree(pid);
        return;
      }
      process.kill(pid, signal);
    },
  });
}
