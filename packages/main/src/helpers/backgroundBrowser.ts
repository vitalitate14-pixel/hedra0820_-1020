import { EventEmitter } from 'node:events';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { runBrowserWindowNative } from './browserWindowNative';
import { isPidAliveCrossPlatform, killWindowsProcessTree } from './win32ProcessHelper';

/** LaunchServices / Windows 后台助手启动的进程不是 Node 子进程，单独跟踪其退出供任务管理器清理。 */
export class BackgroundBrowserProcess extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(readonly pid: number) {
    super();
    const timer = setInterval(() => {
      if (isPidAliveCrossPlatform(pid)) return;
      clearInterval(timer);
      this.exitCode = 0;
      this.emit('exit', this.exitCode, this.signalCode);
    }, 500);
    timer.unref();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (process.platform === 'win32') {
      if (!isPidAliveCrossPlatform(this.pid)) return false;
      void killWindowsProcessTree(this.pid);
      return true;
    }
    try { return process.kill(this.pid, signal); } catch (error: any) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  }
}

export async function launchBackgroundBrowser(executablePath: string, args: string[]): Promise<BackgroundBrowserProcess> {
  // 失败时直接报错，不回退到会弹出窗口的普通 spawn。
  const result = await runBrowserWindowNative(['launch-background', executablePath, JSON.stringify(args)]);
  if (!Number.isInteger(result?.pid) || result.pid <= 0) {
    throw new Error(result?.error || 'Chrome 后台启动失败');
  }
  return new BackgroundBrowserProcess(result.pid);
}

/** 兼容旧命名：macOS 与 Windows 统一通过平台原生窗口助手后台启动 */
export const launchMacBackgroundBrowser = launchBackgroundBrowser;

/** 普通 context.newPage() 不指定 background，会重新激活 Chrome 窗口。 */
export async function createBackgroundPage(browser: Browser, context: BrowserContext): Promise<Page> {
  const session = await browser.newBrowserCDPSession();
  let targetId: string | undefined;
  try {
    // 已有打开的窗口/标签页时，在同一窗口内以新标签页打开（newWindow: false），避免单个账号弹出多个分散窗口；
    // 仅在 --no-startup-window 尚无任何窗口时才使用 newWindow: true + background: true 创建首个后台窗口。
    const hasExistingWindow = context.pages().some((p) => !p.isClosed());
    try {
      ({ targetId } = await session.send('Target.createTarget', {
        url: 'about:blank',
        newWindow: !hasExistingWindow,
        background: true,
        focus: false,
      } as any));
    } catch (error) {
      if (!hasExistingWindow) throw error;
      ({ targetId } = await session.send('Target.createTarget', {
        url: 'about:blank',
        newWindow: true,
        background: true,
        focus: false,
      } as any));
    }
    const deadline = Date.now() + 10_000;
    const checked = new WeakSet<Page>();
    while (Date.now() < deadline && browser.isConnected()) {
      for (const page of context.pages()) {
        if (checked.has(page) || page.isClosed()) continue;
        const pageSession = await context.newCDPSession(page);
        try {
          const { targetInfo } = await pageSession.send('Target.getTargetInfo');
          if (targetInfo.targetId === targetId) return page;
          checked.add(page);
        } finally {
          await pageSession.detach().catch(() => {});
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('后台登录页面创建超时');
  } catch (error) {
    if (targetId) await session.send('Target.closeTarget', { targetId }).catch(() => {});
    throw error;
  } finally {
    await session.detach().catch(() => {});
  }
}
