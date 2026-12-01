import { watchChromeContinuePrompt, watchGoogleOptionalPrompts } from './GoogleOptionalPrompts';
/**
 * 登录模块公共逻辑
 * 包含共享的类型定义、工具函数和浏览器会话管理
 */

import { Page, chromium, Browser } from 'playwright-core';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import getPort from 'get-port';
import { db } from '@main/db/DBServer';
import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { ensureSeedProfileForEmail, getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { autoInstallExtensions, getExtensionsToInstall } from './ExtensionInstaller';
import { injectNoteHelperToContext } from '@main/helpers/noteInjector';
import { closeBrowserGracefully } from '@main/helpers/gracefulBrowserClose';
import { isBackgroundLoginEnabled } from '@main/helpers/bringToFrontHelper';
import { protectBrowserPid } from '@main/helpers/focusGuard';
import { BackgroundBrowserProcess, createBackgroundPage, launchMacBackgroundBrowser } from '@main/helpers/backgroundBrowser';

// 浏览器断开连接错误类
export class BrowserDisconnectedError extends Error {
  constructor(message = '浏览器已断开连接') {
    super(message);
    this.name = 'BrowserDisconnectedError';
  }
}

// 账户信息接口
export interface AccountInfo {
  email: string;
  password: string;
  twoFactorCode?: string;
}

// 浏览器会话接口
export interface BrowserSession {
  browser: Browser;
  page: Page;
  port: number;
  profilePath: string;
  process: ChildProcess | BackgroundBrowserProcess;
  closeBrowser: () => Promise<void>;
}

// 回调函数接口
export interface LoginCallbacks {
  onSuccess?: (logMessage?: string) => void | Promise<void>;
  onWaitingForActions?: (reason?: string) => void | Promise<void>;
  onResumed?: (logMessage?: string) => void | Promise<void>;
  onError?: (error: Error) => void | Promise<void>;
  onFileDownloaded?: (filePath: string) => void;
  targetUrl?: string;
}

export function normalizeTargetUrl(targetUrl?: string): string {
  const raw = String(targetUrl || '').trim();
  if (!raw) return '';
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

function isTargetReached(currentUrl: string, targetUrl: string): boolean {
  try {
    const current = new URL(currentUrl);
    const target = new URL(targetUrl);
    if (current.origin !== target.origin) return false;
    const currentPath = current.pathname.replace(/\/+$/, '');
    const targetPath = target.pathname.replace(/\/+$/, '');
    if (!targetPath || targetPath === '') return true;
    return currentPath === targetPath || currentPath.startsWith(`${targetPath}/`);
  } catch {
    return currentUrl.startsWith(targetUrl);
  }
}

export async function ensurePageReachedTarget(page: Page, targetUrl?: string): Promise<void> {
  const normalizedTarget = normalizeTargetUrl(targetUrl);
  if (!normalizedTarget) return;

  const currentUrl = page.url();
  if (!isTargetReached(currentUrl, normalizedTarget)) {
    await page.goto(normalizedTarget, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await sleep(2);
  }

  const finalUrl = page.url();
  if (!isTargetReached(finalUrl, normalizedTarget)) {
    throw new Error(`未进入目标页面：${normalizedTarget}`);
  }
}

// 工具函数
export function sleep(second: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, second * 1000));
}

// 检查浏览器是否仍然连接
export function isBrowserConnected(browser: Browser): boolean {
  try {
    return browser.isConnected();
  } catch {
    return false;
  }
}

// 创建一个可中断的 sleep，当浏览器断开时立即返回
export async function sleepWithCheck(
  second: number,
  browser: Browser,
  checkInterval = 0.5,
): Promise<boolean> {
  const totalMs = second * 1000;
  const intervalMs = checkInterval * 1000;
  let elapsed = 0;

  while (elapsed < totalMs) {
    if (!isBrowserConnected(browser)) {
      return false; // 浏览器已断开
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, totalMs - elapsed)));
    elapsed += intervalMs;
  }
  return true; // 正常完成
}

export async function checkPortAvailable(port: number, timeout = 120000): Promise<boolean> {
  const http = require('http');
  const maxAttempts = Math.ceil(timeout / 1000);
  let attempts = 0;

  const checkPort = (): Promise<boolean> => {
    return new Promise((resolve) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port: port,
          path: '/json/version',
          timeout: 2000,
        },
        (res: any) => {
          if (res.statusCode === 200) {
            let data = '';
            res.on('data', (chunk: string) => {
              data += chunk;
            });
            res.on('end', () => {
              try {
                const json = JSON.parse(data);
                if (json && json.webSocketDebuggerUrl) {
                  resolve(true);
                } else {
                  resolve(false);
                }
              } catch {
                resolve(false);
              }
            });
          } else {
            resolve(false);
          }
        }
      );

      req.on('error', () => {
        resolve(false);
      });

      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
  };

  do {
    if (await checkPort()) {
      console.log(`[checkPortAvailable] 端口 ${port} 已就绪`);
      return true;
    }
    attempts++;
    if (attempts < maxAttempts) {
      await sleep(1);
    }
  } while (attempts < maxAttempts);

  console.log(`[checkPortAvailable] 端口 ${port} 超时未就绪 (尝试 ${attempts} 次)`);
  return false;
}

// 从 configs.json 加载配置
export async function loadConfigs(): Promise<{
  executablePath: string;
}> {
  const settings = await db.Settings.getSettings();
  const executablePath = settings.chromeExecutablePath;

  return {
    executablePath,
  };
}

// 生成配置文件路径
export function generateProfilePath(email: string): string {
  const folderPath = path.join(app.getPath('userData'), 'tmp-profiles');
  const profilePath = path.join(
    folderPath,
    `${email.replaceAll('@', '_').replaceAll('.', '_').trim()}`,
    `profile-${Math.random().toString(36).substring(2, 15)}`,
  );

  return profilePath;
}

// 计算窗口位置
export function calculateWindowPosition(port: number, email?: string): { x: number; y: number } {
  let hash = port;
  if (email) {
    for (let i = 0; i < email.length; i++) {
      hash = ((hash << 5) - hash + email.charCodeAt(i)) & 0xffffffff;
    }
  }

  const xOffset = Math.abs(hash) % 8;
  const yOffset = Math.abs(hash >> 8) % 6;

  const baseX = 50;
  const baseY = 50;
  const xOffsetStep = 150;
  const yOffsetStep = 120;

  const x = baseX + xOffset * xOffsetStep;
  const y = baseY + yOffset * yOffsetStep;

  const maxX = 1920 - 1080 - 50;
  const maxY = 1080 - 720 - 100;

  return {
    x: Math.min(x, maxX),
    y: Math.min(y, maxY),
  };
}

/**
 * 启动前写入 Chrome Default/Preferences，彻底关闭「要保存密码吗?」气泡（等效于永久点击「一律不」）。
 * Chrome 新版本已废弃 --disable-save-password-bubble 启动参数，需通过 Preferences 字段关闭。
 */
function disableSavePasswordBubbleInPrefs(profilePath: string): void {
  try {
    mkdirSync(profilePath, { recursive: true });
    const prefPath = path.join(profilePath, 'Preferences');
    let pref: Record<string, any> = {};
    if (existsSync(prefPath)) {
      pref = JSON.parse(readFileSync(prefPath, 'utf-8'));
    }
    let changed = false;
    if (pref.credentials_enable_service !== false) {
      pref.credentials_enable_service = false;
      changed = true;
    }
    if (!pref.profile || typeof pref.profile !== 'object') {
      pref.profile = {};
      changed = true;
    }
    if (pref.profile.password_manager_enabled !== false) {
      pref.profile.password_manager_enabled = false;
      changed = true;
    }
    if (pref.profile.password_manager_leak_detection !== false) {
      pref.profile.password_manager_leak_detection = false;
      changed = true;
    }
    if (changed) {
      writeFileSync(prefPath, JSON.stringify(pref));
    }
  } catch {
    // 忽略配置文件读写异常，不阻断浏览器启动
  }
}

// 启动浏览器进程
export async function launchBrowserProcess(
  port: number,
  profilePath: string,
  configs: any,
  email: string,
  options?: { background?: boolean },
): Promise<ChildProcess | BackgroundBrowserProcess> {
  disableSavePasswordBubbleInPrefs(profilePath);
  const windowPosition = calculateWindowPosition(port, email);

  // Chrome 139+ 已移除 --load-extension 命令行参数
  // 扩展通过 CDP Extensions.loadUnpacked 在浏览器启动后安装（见 launchBrowserSession）
  const launchArgs = [
    `--user-data-dir=${path.dirname(profilePath)}`,
    `--profile-directory=${path.basename(profilePath)}`,
    `--remote-debugging-port=${port}`,
    `--no-first-run`,
    `--disable-sync`,
    `--width=1080`,
    `--height=720`,
    `--window-position=${windowPosition.x},${windowPosition.y}`,
    `--no-default-browser-check`,
    `--disable-extensions-file-access-check`,
    `--disable-save-password-bubble`,
    `--disable-prompt-on-repost`,
    `--window-size=1080,720`,
    `--lang=en-US`,
    `--window-name=${btoa(email).replace(/=/g, '')}`,
    // 启用 CDP Extensions API，用于通过 CDP 安装扩展
    `--enable-unsafe-extension-debugging`,
    `--disable-blink-features=AutomationControlled`,
    // 后台运行时不降速：窗口被遮挡/不在前台时，Chrome 默认会限速定时器和渲染，导致自动化卡住
    `--disable-background-timer-throttling`,
    `--disable-backgrounding-occluded-windows`,
    `--disable-renderer-backgrounding`,
  ];

  if (options?.background) launchArgs.push('--no-startup-window');

  const executablePath = configs.executablePath;

  if (!configs.executablePath) {
    throw new Error('executablePath 未配置！');
  }

  // 详细日志
  console.log('='.repeat(60));
  console.log('[Browser Launch] Email:', email);
  console.log('[Browser Launch] Profile Path:', profilePath);
  console.log('[Browser Launch] Extensions: via CDP after launch');
  console.log('[Browser Launch] Executable:', executablePath);
  console.log('[Browser Launch] Args:', launchArgs.join(' '));
  console.log('='.repeat(60));

  // 使用 spawn 代替 exec，避免 stdout 缓冲溢出（exec 默认 1MB 限制）
  let browserProcess: ChildProcess | Awaited<ReturnType<typeof launchMacBackgroundBrowser>>;
  if (options?.background && (process.platform === 'darwin' || process.platform === 'win32')) {
    try {
      browserProcess = await launchMacBackgroundBrowser(executablePath, launchArgs);
    } catch (bgErr) {
      if (process.platform === 'darwin') throw bgErr;
      console.warn('[Browser Launch] Windows 后台启动助手回退普通 spawn:', bgErr);
      browserProcess = spawn(executablePath, launchArgs, { detached: true, stdio: 'ignore' });
    }
  } else {
    browserProcess = spawn(executablePath, launchArgs, { detached: true, stdio: 'ignore' });
  }
  if (browserProcess instanceof ChildProcess) browserProcess.unref();

  // 后台启动的浏览器交给焦点保安：之后若自己跳到前台 / 露出窗口，会被立即藏回去
  if (options?.background && browserProcess.pid) protectBrowserPid(browserProcess.pid);

  if (browserProcess.pid) {
    try {
      const { emailToPidMap } = require('@main/helpers/chromeOperator');
      emailToPidMap.set(email, browserProcess.pid);

      db.Settings.getSettings().then((settings) => {
        if (!options?.background && settings?.enableNoteWidget !== false) {
          const { createNoteWidget } = require('@main/helpers/noteWidgetManager');
          createNoteWidget(browserProcess.pid!, { email });
        }
      }).catch((e) => {
        console.error('[Browser Launch] Failed to load settings for NoteWidget:', e);
      });
    } catch (e) {
      console.error('[Browser Launch] Failed to initialize NoteWidget:', e);
    }
  }

  browserProcess.on('error', (error) => {
    console.error(`[Browser Launch] 启动浏览器时出错: ${error.message}`);
  });

  return browserProcess;
}

// 获取可用端口
export async function getAvailablePort(): Promise<number> {
  const port = await getPort();
  return port;
}

// 启动浏览器会话
export async function launchBrowserSession(
  email: string,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  const configs = await loadConfigs();
  const port = await getAvailablePort();

  let profilePath = getStableProfilePath(email);
  if (!profilePath) {
    profilePath = ensureSeedProfileForEmail(email, { forceBookmarks: true });
  }
  // 读取Default下的配置文件
  profilePath = path.join(profilePath, 'Default');

  const background = await isBackgroundLoginEnabled();
  const browserProcess = await launchBrowserProcess(port, profilePath, configs, email, { background });
  let connectedBrowser: Browser | undefined;
  try {
    const isPortAvailable = await checkPortAvailable(port, 30_000);
    if (!isPortAvailable) {
      throw new Error(`浏览器启动超时 端口 ${port} 未能成功打开`);
    }

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
      timeout: 10_000,
    });

    connectedBrowser = browser;
    const context = browser.contexts()[0];

    // 让页面认为自己处于前台（document.hasFocus() 为 true），避免后台时站点逻辑不触发
    if (background) {
      const enableFocusEmulation = async (p: Page) => {
        try {
          const s = await context.newCDPSession(p);
          await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        } catch { /* 页面已关闭等情况忽略 */ }
      };
      context.pages().forEach((p) => { void enableFocusEmulation(p); });
      context.on('page', (p) => { void enableFocusEmulation(p); });
    }

    const stopGooglePromptWatcher = watchGoogleOptionalPrompts(context);
    browserProcess.once('exit', stopGooglePromptWatcher);
    browser.once('disconnected', stopGooglePromptWatcher);
    const stopChromePromptWatcher = watchChromeContinuePrompt(browserProcess.pid);
    browserProcess.once('exit', stopChromePromptWatcher);
    browser.once('disconnected', stopChromePromptWatcher);

    // 注入网页端富文本备注服务
    await injectNoteHelperToContext(context, { email });

    const page = background ? await createBackgroundPage(browser, context) : await context.newPage();

    // 链接 VPN
    /*   {
      if (ifVpnExtExist()) {
        await page.goto('chrome-extension://omghfjlpggmjjaagoclmmobgdodcjboh/popup/popup.html');
        // 等待页面加载完成
        await page.waitForLoadState('networkidle');

        if (await page.$(`input[value="Accept"]`)) {
          await page.click(`input[value="Accept"]`);
        }

        await page.waitForSelector("//*[contains(text(),'Start VPN')]");
        await page.click("//*[contains(text(),'Start VPN')]");

        await page.waitForSelector('text=Your Privacy is protected');
      }
    } */

    const session = await context.newCDPSession(page);
    session.on('Browser.downloadProgress', (event) => {
      if (event.state === 'completed' && event.filePath) {
        callbacks?.onFileDownloaded?.(event.filePath);
      }
    });
    await session.send('Browser.setDownloadBehavior', {
      behavior: 'default',
      eventsEnabled: true,
    });

    // 方案 B: 在浏览器启动后通过 UI 自动安装扩展
    // 这完全绕过 Chrome 的 HMAC 签名验证，100% 可靠
    const extensionsToInstall = getExtensionsToInstall();
    if (extensionsToInstall.length > 0) {
      console.log(`[launchBrowserSession] 发现 ${extensionsToInstall.length} 个扩展待安装，开始通过 UI 安装...`);
      try {
        await autoInstallExtensions(page, browser);
        console.log('[launchBrowserSession] 扩展安装完成');
      } catch (e) {
        console.error('[launchBrowserSession] 扩展安装失败:', e);
        // 不阻止后续登录流程
      }
    }

    let closing: Promise<void> | undefined;
    const closeBrowser = () => {
      if (closing) return closing;
      stopChromePromptWatcher();
      stopGooglePromptWatcher();
      closing = (async () => {
        try {
          await closeBrowserGracefully({
            // connectOverCDP 下 browser.close() 只断开连接，需显式请求 Chrome 正常退出。
            requestClose: async () => {
              const session = await browser.newBrowserCDPSession();
              await session.send('Browser.close');
            },
            isAlive: () => !!browserProcess.pid && browserProcess.exitCode === null && browserProcess.signalCode === null,
            terminate: signal => { browserProcess.kill(signal); },
          });
        } finally {
          void browser.close().catch(() => {});
        }
      })();
      return closing;
    };

    return {
      browser,
      page,
      port,
      profilePath,
      process: browserProcess,
      closeBrowser,
    };
  } catch (error) {
    // 后台启动成功但初始化失败，也要关闭浏览器，避免遗留不可见进程。
    await closeBrowserGracefully({
      requestClose: async () => {
        if (!connectedBrowser?.isConnected()) return;
        const session = await connectedBrowser.newBrowserCDPSession();
        await session.send('Browser.close');
      },
      isAlive: () => !!browserProcess.pid && browserProcess.exitCode === null && browserProcess.signalCode === null,
      terminate: signal => { browserProcess.kill(signal); },
    }).catch(closeError => console.error('[Browser Launch] 初始化失败后的清理失败:', closeError));
    if (connectedBrowser) void connectedBrowser.close().catch(() => {});
    throw error;
  }
}

export async function addHighlightBorder(page: Page) {
  await page.addStyleTag({
    content: `
          @keyframes redBorderBlink {
            0% { border-color: #ff0000; box-shadow: 0 0 20px #ff0000, inset 0 0 20px #ff0000; }
            50% { border-color: #ffaaaa; box-shadow: 0 0 30px #ffaaaa, inset 0 0 30px #ffaaaa; }
            100% { border-color: #ff0000; box-shadow: 0 0 20px #ff0000, inset 0 0 20px #ff0000; }
          }
          
          body::before {
            content: '';
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            border: 8px solid #ff0000;
            box-shadow: inset 0 0 20px #ff0000, 0 0 20px #ff0000;
            pointer-events: none;
            z-index: 999999;
            animation: redBorderBlink 2s infinite;
          }
        `,
  });
}

export async function removeHighlightBorder(page: Page) {
  try {
    await page.evaluate(() => {
      const styleEl = document.querySelectorAll('style');
      for (const style of styleEl) {
        if (style.textContent?.includes('redBorderBlink')) {
          style.remove();
        }
      }
    });
  } catch (error) {
    // 如果页面跳转的话，这个可能会报错
  }
}

function ifVpnExtExist() {
  const vpnExtPath = path.join(app.getPath('userData'), 'ext', 'vpnExtension');
  if (existsSync(vpnExtPath)) {
    return true;
  }
  return false;
}
