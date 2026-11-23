import path from 'node:path';
import { existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { execFile, ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import {
  AccountInfo,
  BrowserDisconnectedError,
  BrowserSession,
  LoginCallbacks,
  addHighlightBorder,
  checkPortAvailable,
  getAvailablePort,
  isBrowserConnected,
  launchBrowserProcess,
  loadConfigs,
  removeHighlightBorder,
  sleep,
} from './LoginCommon';
import totp from 'totp-generator';
import { lowDb } from '@main/lowdb';
import { performGoogleAccountLogin } from './LoginWithGmail';
import {
  ensureOutlookReadyAndSnapshot,
  isOutlookEmail,
  pollLatestMetaOtpFromOutlook,
  type OutlookOtpBaseline,
} from './OutlookMailHelper';
import { dismissGoogleOptionalPrompt, watchChromeContinuePrompt, watchGoogleOptionalPrompts } from './GoogleOptionalPrompts';
import { isGoogleDeviceVerification, isGoogleRecaptchaVisible } from './GoogleDeviceVerification';
import { normalizeGoogleEmail } from './GoogleAccountSession';
import { submitGoogleLoginStep } from './GoogleLoginActions';
import { autoInstallExtensions, getExtensionsToInstall } from './ExtensionInstaller';
import { ensureSeedProfileForEmail, getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { injectNoteHelperToContext } from '@main/helpers/noteInjector';
import { closeChromeProcess, emailToPidMap, isPidAlive } from '@main/helpers/chromeOperator';
import { BackgroundBrowserProcess, createBackgroundPage } from '@main/helpers/backgroundBrowser';
import { protectBrowserPid } from '@main/helpers/focusGuard';
import { closeBrowserGracefully } from '@main/helpers/gracefulBrowserClose';
import { captureBrowserWindowsBeforeLaunch, recordNewHedraBrowserWindows } from '@main/helpers/browserWindowOwnership';
import { autoOpenBrowserSwitcher } from '@main/helpers/browserSwitcherManager';
import { bringToFront, bringPageToFrontIfAllowed, isBackgroundLoginEnabled } from '@main/helpers/bringToFrontHelper';
import { runBrowserWindowNative } from '@main/helpers/browserWindowNative';
import { renderLog } from '@main/helpers/LogsHelper';
import { IPC } from '@main/IPC';
import {
  claimInviteCodeForAccount,
  confirmInviteCodeUsed,
  findCollectedMuseInviteByEmail,
  recordCollectedMuseInviteCode,
  releaseInviteCodeClaim,
} from './MuseInviteStore';
import { recordMuseCloudLinkStatus } from './MuseCloudLinkStore';

const execFileAsync = promisify(execFile);

const MUSE_HOME_URL = 'https://muse.ai/';
const GMAIL_INBOX_URL = 'https://mail.google.com/mail/u/0/#inbox';
const GMAIL_META_SEARCH_QUERY = 'in:anywhere (from:meta OR from:facebookmail OR from:muse) newer_than:1d';
const GMAIL_META_SEARCH_URL = `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(GMAIL_META_SEARCH_QUERY)}`;

export interface MuseLoginCallbacks extends Omit<LoginCallbacks, 'onWaitingForActions' | 'onSuccess'> {
  onWaitingForActions?: (reason?: string) => void | Promise<void>;
  onResumed?: (logMessage?: string) => void | Promise<void>;
  onSuccess?: (logMessage?: string) => void | Promise<void>;
}

export interface MuseBrowserSession extends BrowserSession {
  detachSession: () => Promise<void>;
  grantDeviceAppPermissions?: (extraOrigins?: string[]) => Promise<void>;
  reusedExistingBrowser?: boolean;
  skippedWithoutLaunch?: boolean;
}

export interface MuseRunOptions {
  autoCloseAfterSignup?: boolean;
  forceReRedeem?: boolean;
  autoCloseAfterRedeem?: boolean;
  allowedCodes?: string[];
  perCodeRoundLimit?: number;
  tempMaxUses?: number;
  batchId?: string;
  autoCloseAfterConnect?: boolean;
  autoCloseAfterDisconnect?: boolean;
  forceReCollect?: boolean;
  autoCloseAfterCollect?: boolean;
  autoCloseAfterPrivacy?: boolean;
}

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function findAliveProfilePid(userDataDir: string, email: string): number | undefined {
  try {
    const lockPath = path.join(userDataDir, 'SingletonLock');
    const lockTarget = readlinkSync(lockPath);
    const lockPid = Number(lockTarget.slice(lockTarget.lastIndexOf('-') + 1));
    if (Number.isInteger(lockPid) && lockPid > 0 && isPidAlive(lockPid)) {
      return lockPid;
    }
  } catch {
    // SingletonLock 不存在或不是符号链接
  }

  const mappedPid = emailToPidMap.get(email);
  if (mappedPid && isPidAlive(mappedPid)) {
    return mappedPid;
  }
  return undefined;
}

async function findDebugPortForExistingChrome(userDataDir: string, pid: number): Promise<number | null> {
  // 1) 优先读取 Chrome 写入的 DevToolsActivePort
  const activePortFiles = [
    path.join(userDataDir, 'DevToolsActivePort'),
    path.join(userDataDir, 'Default', 'DevToolsActivePort'),
  ];
  for (const file of activePortFiles) {
    if (!existsSync(file)) continue;
    try {
      const firstLine = readFileSync(file, 'utf-8').split(/\r?\n/)[0]?.trim();
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0 && port < 65536) {
        if (await checkPortAvailable(port, 2500)) {
          return port;
        }
      }
    } catch {
      // 忽略读取异常
    }
  }

  // 2) macOS / Linux 下通过 ps 命令行提取 --remote-debugging-port
  if (process.platform !== 'win32') {
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], {
        timeout: 4000,
      });
      const match = String(stdout || '').match(/--remote-debugging-port=(\d+)/);
      if (match) {
        const port = Number(match[1]);
        if (Number.isInteger(port) && port > 0 && (await checkPortAvailable(port, 2500))) {
          return port;
        }
      }
    } catch {
      // 忽略 ps 查询异常
    }
  }

  return null;
}

function isBlankStartupUrl(url: string): boolean {
  const u = String(url || '').trim();
  if (!u || u === 'about:blank') return true;
  return /^(chrome:\/\/(newtab|new-tab-page|welcome|whats-new)|chrome-search:\/\/)/i.test(u);
}

async function pickOrCreateMusePage(context: BrowserContext, backgroundBrowser?: Browser): Promise<Page> {
  const pages = context.pages().filter((p) => !p.isClosed());
  const museTab = pages.find((p) => /^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(p.url()));
  if (museTab) return museTab;

  const blankTab = pages.find((p) => isBlankStartupUrl(p.url()));
  if (blankTab) return blankTab;

  // 后台模式：普通 newPage 会把 Chrome 拉到前台，改用“新窗口 + 后台”方式建页
  if (backgroundBrowser) return await createBackgroundPage(backgroundBrowser, context);
  return await context.newPage();
}

const MUSE_DEVICE_APP_ORIGINS = [
  'https://muse.ai',
  'https://accounts.google.com',
  'https://docs.google.com',
  'https://sheets.google.com',
  'https://drive.google.com',
] as const;

/**
 * 在 Chrome 未运行时写入 Default/Preferences：
 * 自动开启「设备上的应用」(loopback_network) 与「本地网络」(local_network / local_network_access) 权限，
 * 并清除「已被自动禁止」(permission_autoblocking_data) 拦截记录。
 */
function ensureMuseDeviceAppPermissionsInPrefs(profilePath: string): void {
  try {
    if (!existsSync(profilePath)) return;
    const prefPath = path.join(profilePath, 'Preferences');
    let pref: Record<string, any> = {};
    if (existsSync(prefPath)) {
      pref = JSON.parse(readFileSync(prefPath, 'utf-8'));
    }

    let changed = false;
    if (!pref.profile || typeof pref.profile !== 'object') {
      pref.profile = {};
      changed = true;
    }
    if (
      !pref.profile.default_content_setting_values ||
      typeof pref.profile.default_content_setting_values !== 'object'
    ) {
      pref.profile.default_content_setting_values = {};
      changed = true;
    }

    const permKeys = ['loopback_network', 'local_network', 'local_network_access'] as const;
    for (const permKey of permKeys) {
      if (pref.profile.default_content_setting_values[permKey] !== 1) {
        pref.profile.default_content_setting_values[permKey] = 1;
        changed = true;
      }
    }

    if (!pref.profile.content_settings || typeof pref.profile.content_settings !== 'object') {
      pref.profile.content_settings = {};
      changed = true;
    }
    if (
      !pref.profile.content_settings.exceptions ||
      typeof pref.profile.content_settings.exceptions !== 'object'
    ) {
      pref.profile.content_settings.exceptions = {};
      changed = true;
    }

    const exceptionPatterns = [
      'https://muse.ai:443,*',
      'https://[*.]muse.ai:443,*',
      'https://accounts.google.com:443,*',
      'https://docs.google.com:443,*',
      'https://sheets.google.com:443,*',
      'https://drive.google.com:443,*',
      'https://[*.]google.com:443,*',
    ];
    const nowMicros = String(Date.now() * 1000);

    for (const permKey of permKeys) {
      if (
        !pref.profile.content_settings.exceptions[permKey] ||
        typeof pref.profile.content_settings.exceptions[permKey] !== 'object'
      ) {
        pref.profile.content_settings.exceptions[permKey] = {};
        changed = true;
      }
      const map = pref.profile.content_settings.exceptions[permKey];
      for (const pattern of exceptionPatterns) {
        if (!map[pattern] || map[pattern].setting !== 1) {
          map[pattern] = {
            expiration: '0',
            last_modified: nowMicros,
            model: 0,
            setting: 1,
          };
          changed = true;
        }
      }
    }

    // 清除此前触发过的「已被自动禁止」自动拦截状态
    const autoBlockMap = pref.profile.content_settings.exceptions.permission_autoblocking_data;
    if (autoBlockMap && typeof autoBlockMap === 'object') {
      for (const originKey of Object.keys(autoBlockMap)) {
        const entry = autoBlockMap[originKey];
        const perms = entry?.setting?.permissions;
        if (perms && typeof perms === 'object') {
          for (const permKey of permKeys) {
            if (permKey in perms) {
              delete perms[permKey];
              changed = true;
            }
          }
        }
      }
    }

    if (changed) {
      writeFileSync(prefPath, JSON.stringify(pref));
    }
  } catch {
    // 忽略配置文件读写异常，运行时仍有 CDP 权限放行兜底
  }
}

/**
 * 通过 CDP 实时为已打开或新启动的 Chrome 授予「设备上的应用」(loopback-network) 与「本地网络」权限，
 * 立即解除运行中窗口的「已被自动禁止」拦截状态（尤其适配关联 Google 表格/云端硬盘/文档步骤）。
 */
async function applyMuseDeviceAppPermissionsViaCDP(
  browser: Browser,
  cdpSession: CDPSession | null,
  extraOrigins?: string[],
): Promise<void> {
  if (!isBrowserConnected(browser)) return;

  const origins = Array.from(
    new Set([
      ...MUSE_DEVICE_APP_ORIGINS,
      ...(extraOrigins || []).filter((o) => /^https?:\/\//i.test(String(o || ''))),
    ]),
  );

  const cdp = cdpSession || (await browser.newBrowserCDPSession().catch(() => null));
  if (!cdp) return;

  const descriptorNames = ['loopback-network', 'local-network', 'local-network-access'] as const;
  const grantEnumNames = ['loopbackNetwork', 'localNetwork', 'localNetworkAccess'] as const;

  for (const permName of descriptorNames) {
    await cdp
      .send('Browser.setPermission', {
        permission: { name: permName },
        setting: 'granted',
      } as any)
      .catch(() => {});

    for (const origin of origins) {
      await cdp
        .send('Browser.setPermission', {
          permission: { name: permName },
          setting: 'granted',
          origin,
        } as any)
        .catch(() => {});
    }
  }

  for (const grantName of grantEnumNames) {
    await cdp
      .send('Browser.grantPermissions', {
        permissions: [grantName],
      } as any)
      .catch(() => {});

    for (const origin of origins) {
      await cdp
        .send('Browser.grantPermissions', {
          permissions: [grantName],
          origin,
        } as any)
        .catch(() => {});
    }
  }
}

/**
 * 复用已打开的账号浏览器，若未打开则以可见窗口模式启动（注册/兑码/关联完成后保留窗口显示）
 */
export async function attachOrLaunchMuseBrowserSession(
  email: string,
  opts?: { forceBackground?: boolean; skipExtensions?: boolean },
): Promise<MuseBrowserSession> {
  let userDataDir = getStableProfilePath(email);
  if (!userDataDir) {
    userDataDir = ensureSeedProfileForEmail(email, { forceBookmarks: true });
  }
  const profilePath = path.join(userDataDir, 'Default');

  // 检查是否已有正在运行的同配置 Chrome，避免二次启动冲突并支持直接复用窗口
  const existingPid = findAliveProfilePid(userDataDir, email);
  if (existingPid) {
    const existingPort = await findDebugPortForExistingChrome(userDataDir, existingPid);
    if (existingPort) {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${existingPort}`, {
        timeout: 10_000,
      });
      const context = browser.contexts()[0];
      if (!context) {
        await browser.close().catch(() => {});
        throw new Error('无法获取已打开浏览器的上下文');
      }

      emailToPidMap.set(email, existingPid);
      const useBgExisting = Boolean(opts?.forceBackground) || (await isBackgroundLoginEnabled());
      // 后台静默模式：不把已打开的浏览器拉到前台，交给焦点保安；关闭后台模式时保持原来的“恢复可见”行为
      if (useBgExisting) {
        protectBrowserPid(existingPid, 'soft');
      } else if (process.platform === 'darwin') {
        void runBrowserWindowNative(['activate-app', String(existingPid)]).catch(() => {});
      }

      const permCdpSession = await browser.newBrowserCDPSession().catch(() => null);
      const grantDeviceAppPermissions = async (extraOrigins?: string[]) => {
        await applyMuseDeviceAppPermissionsViaCDP(browser, permCdpSession, extraOrigins);
      };
      await grantDeviceAppPermissions();

      const stopGooglePromptWatcher = watchGoogleOptionalPrompts(context);
      const stopChromePromptWatcher = watchChromeContinuePrompt(existingPid);
      const procWrapper = new BackgroundBrowserProcess(existingPid);
      procWrapper.once('exit', () => {
        stopGooglePromptWatcher();
        stopChromePromptWatcher();
      });
      browser.once('disconnected', () => {
        stopGooglePromptWatcher();
        stopChromePromptWatcher();
      });

      const page = await pickOrCreateMusePage(context, useBgExisting ? browser : undefined);

      let closing: Promise<void> | undefined;
      const detachSession = async () => {
        stopGooglePromptWatcher();
        stopChromePromptWatcher();
        await browser.close().catch(() => {});
      };
      const closeBrowser = () => {
        if (closing) return closing;
        stopGooglePromptWatcher();
        stopChromePromptWatcher();
        closing = (async () => {
          try {
            if (browser.isConnected()) {
              await closeBrowserGracefully({
                requestClose: async () => {
                  const s = await browser.newBrowserCDPSession();
                  await s.send('Browser.close');
                },
                isAlive: () => isPidAlive(existingPid),
                terminate: (sig) => {
                  try { process.kill(existingPid, sig); } catch {}
                },
              });
            } else if (isPidAlive(existingPid)) {
              await closeChromeProcess(existingPid);
            }
          } finally {
            await browser.close().catch(() => {});
          }
        })();
        return closing;
      };

      return {
        browser,
        page,
        port: existingPort,
        profilePath,
        process: procWrapper,
        closeBrowser,
        detachSession,
        grantDeviceAppPermissions,
        reusedExistingBrowser: true,
      };
    }
  }

  // 未运行则先写入「设备上的应用」持久化放行配置，再以可见窗口启动（background: false）
  ensureMuseDeviceAppPermissionsInPrefs(profilePath);

  const configs = await loadConfigs();
  const port = await getAvailablePort();
  const beforeWindows = await captureBrowserWindowsBeforeLaunch().catch(() => null);
  // 跟随设置里的「后台静默登录」：开启时隐藏启动、不抢焦点（原来写死为前台启动）
  const background = Boolean(opts?.forceBackground) || (await isBackgroundLoginEnabled());
  const browserProcess = await launchBrowserProcess(port, profilePath, configs, email, {
    background,
  });

  if (browserProcess.pid) {
    // Muse 页面需要持续运行（隐藏后网页会被系统暂停），改为轻保护：不隐藏，只防抢焦点
    if (background) protectBrowserPid(browserProcess.pid, 'soft');
    recordNewHedraBrowserWindows(
      beforeWindows,
      browserProcess.pid,
      userDataDir,
      path.basename(userDataDir),
    );
    if (!background) autoOpenBrowserSwitcher();
  }

  let connectedBrowser: Browser | undefined;
  try {
    const ready = await checkPortAvailable(port, 30_000);
    if (!ready) {
      throw new Error(`浏览器启动超时，调试端口 ${port} 未就绪`);
    }

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
      timeout: 10_000,
    });
    connectedBrowser = browser;
    const context = browser.contexts()[0];

    const permCdpSession = await browser.newBrowserCDPSession().catch(() => null);
    const grantDeviceAppPermissions = async (extraOrigins?: string[]) => {
      await applyMuseDeviceAppPermissionsViaCDP(browser, permCdpSession, extraOrigins);
    };
    await grantDeviceAppPermissions();

    const stopGooglePromptWatcher = watchGoogleOptionalPrompts(context);
    const stopChromePromptWatcher = watchChromeContinuePrompt(browserProcess.pid);
    browserProcess.once('exit', () => {
      stopGooglePromptWatcher();
      stopChromePromptWatcher();
    });
    browser.once('disconnected', () => {
      stopGooglePromptWatcher();
      stopChromePromptWatcher();
    });

    if (!opts?.skipExtensions) {
      await injectNoteHelperToContext(context, { email }).catch(() => {});
    }

    if (background) {
      // 让页面认为自己处于前台（document.hasFocus() 为 true），避免后台时站点逻辑不触发
      const enableFocusEmulation = async (p: Page) => {
        try {
          const s = await context.newCDPSession(p);
          await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        } catch { /* 页面已关闭等情况忽略 */ }
      };
      context.pages().forEach((p) => { void enableFocusEmulation(p); });
      context.on('page', (p) => { void enableFocusEmulation(p); });
    }

    // 后台模式以 --no-startup-window 启动，没有现成窗口：必须用“新窗口 + 后台”方式建页，普通 newPage 会把 Chrome 拉到前台
    const page = await pickOrCreateMusePage(context, background ? browser : undefined);

    if (!opts?.skipExtensions) {
      const extensionsToInstall = getExtensionsToInstall();
      if (extensionsToInstall.length > 0) {
        try {
          await autoInstallExtensions(page, browser);
        } catch (e) {
          console.error('[Muse] 扩展安装失败:', e);
        }
      }
    }

    const pid = browserProcess.pid;
    let closing: Promise<void> | undefined;
    const detachSession = async () => {
      stopGooglePromptWatcher();
      stopChromePromptWatcher();
      await browser.close().catch(() => {});
    };
    const closeBrowser = () => {
      if (closing) return closing;
      stopGooglePromptWatcher();
      stopChromePromptWatcher();
      closing = (async () => {
        try {
          if (browser.isConnected()) {
            await closeBrowserGracefully({
              requestClose: async () => {
                const s = await browser.newBrowserCDPSession();
                await s.send('Browser.close');
              },
              isAlive: () =>
                !!pid && isPidAlive(pid) &&
                (browserProcess instanceof ChildProcess
                  ? browserProcess.exitCode === null && browserProcess.signalCode === null
                  : true),
              terminate: (sig) => {
                browserProcess.kill(sig);
              },
            });
          } else if (pid && isPidAlive(pid)) {
            await closeChromeProcess(pid);
          }
        } finally {
          await browser.close().catch(() => {});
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
      detachSession,
      grantDeviceAppPermissions,
      reusedExistingBrowser: false,
    };
  } catch (error) {
    // 启动阶段连不上 CDP 时清理残余进程
    if (connectedBrowser) {
      await connectedBrowser.close().catch(() => {});
    }
    throw error;
  }
}

/**
 * 检测某个页面是否已经进入 Muse 聊天主界面
 */
async function isMuseChatReadyOnPage(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  const url = page.url();
  if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(url)) return false;
  if (/\/access\/disclosure/i.test(url)) return false;

  return await page
    .locator(
      [
        '[data-hatch-composer-chrome="true"]',
        'textarea[data-hatch-composer-prehydration-input="true"]',
        'button[data-testid="hatch-dock-more"]',
        'button[data-pel-click="settings_menu_open_click"]',
      ].join(', '),
    )
    .first()
    .isVisible()
    .catch(() => false);
}

async function findReadyMuseChatPage(browser: Browser, preferredPage: Page): Promise<Page | null> {
  if (await isMuseChatReadyOnPage(preferredPage)) {
    return preferredPage;
  }
  const ctx = browser.contexts()[0];
  if (!ctx) return null;
  for (const p of ctx.pages()) {
    if (p === preferredPage || p.isClosed()) continue;
    if (await isMuseChatReadyOnPage(p)) {
      return p;
    }
  }
  return null;
}

type MuseSignupStage = 'chat' | 'disclosure' | 'birthday' | 'otp' | 'email' | 'unknown';

async function detectMuseSignupStage(page: Page): Promise<MuseSignupStage> {
  if (page.isClosed()) return 'unknown';
  if (await isMuseChatReadyOnPage(page)) return 'chat';

  const url = page.url();
  if (/\/access\/disclosure|\/access\//i.test(url)) return 'disclosure';

  const hasDisclosureBtn = await page
    .locator('button[data-pel-click="access_disclosure_continue_click"], a[href*="legal/ai-terms"]')
    .first()
    .isVisible()
    .catch(() => false);
  if (hasDisclosureBtn) {
    const hasFormInput = await page
      .locator('form input, form button[role="combobox"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (!hasFormInput) return 'disclosure';
  }

  const hasBirthday = await page
    .locator(
      'fieldset[data-pel-impression="login_birthday_impression"], button[data-pel-click="login_birthday_continue_click"]',
    )
    .first()
    .isVisible()
    .catch(() => false);
  if (hasBirthday) return 'birthday';

  const comboboxCount = await page
    .locator('form button[role="combobox"]')
    .count()
    .catch(() => 0);
  if (comboboxCount >= 3) return 'birthday';

  const hasOtpConfirm = await page
    .locator('button[data-pel-click="login_otp_confirm_click"], button[data-pel-click="login_resend_code_click"]')
    .first()
    .isVisible()
    .catch(() => false);
  if (hasOtpConfirm) return 'otp';

  const hasOtpInput = await page
    .locator('form input[autocomplete="one-time-code"]')
    .count()
    .catch(() => 0);
  if (hasOtpInput > 0) return 'otp';

  const hasEmailInput = await page
    .locator(
      'form input[inputmode="email"], input[data-slot="input"][autocomplete*="username"], button[data-pel-click="login_contact_continue_click"]',
    )
    .first()
    .isVisible()
    .catch(() => false);
  if (hasEmailInput) return 'email';

  return 'unknown';
}

interface HoldControl {
  isClosedManually: () => boolean;
  isDetached: () => boolean;
  pid?: number;
}

/**
 * 卡住/需要验证码/异常时不关闭浏览器，高亮并通知用户人工处理；
 * 若用户人工完成后自动感知并流转成功，若用户手动关闭窗口则正常退出。
 */
async function holdForManualCompletion(
  focusPage: Page,
  browser: Browser,
  email: string,
  reason: string,
  control: HoldControl,
  callbacks: MuseLoginCallbacks | undefined,
  checkDone: () => Promise<{ completed: boolean; logMessage?: string }>,
): Promise<{ completed: boolean; logMessage?: string }> {
  renderLog(`[Muse] ${email} 等待人工处理: ${reason}`, 'warn');
  await callbacks?.onWaitingForActions?.(reason);
  try {
    IPC.send('showMessage', 'warning', `${email}：${reason}`);
  } catch {}

  if (!focusPage.isClosed()) {
    try {
      await bringToFront(focusPage, email, { reason: 'manual' });
    } catch {}
    try {
      await addHighlightBorder(focusPage);
    } catch {}
  }

  while (true) {
    if (control.isDetached()) {
      if (!focusPage.isClosed()) {
        await removeHighlightBorder(focusPage).catch(() => {});
      }
      return { completed: false };
    }

    if (
      control.isClosedManually() ||
      !isBrowserConnected(browser) ||
      (control.pid ? !isPidAlive(control.pid) : false)
    ) {
      throw new BrowserDisconnectedError('浏览器已手动关闭');
    }

    try {
      const res = await checkDone();
      if (res.completed) {
        if (!focusPage.isClosed()) {
          await removeHighlightBorder(focusPage).catch(() => {});
        }
        await callbacks?.onResumed?.('已检测到人工处理一步，正在自动继续后续步骤...');
        return res;
      }
    } catch (err) {
      if (err instanceof BrowserDisconnectedError) throw err;
      if (!isBrowserConnected(browser)) {
        throw new BrowserDisconnectedError('浏览器已手动关闭');
      }
    }

    await sleep(1.5);
  }
}

interface GmailBaseline {
  messageIds: Set<string>;
  codes: Set<string>;
}

async function ensureGmailReadyAndSnapshot(
  gmailPage: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
  opts?: { directSearchUrl?: boolean; shouldAbort?: () => boolean; failIfNotLoggedIn?: boolean },
): Promise<GmailBaseline> {
  const checkAbort = () => {
    if (opts?.shouldAbort?.()) {
      throw new Error('__SYNC_ABORTED__');
    }
  };
  checkAbort();

  const initialTargetUrl = opts?.directSearchUrl ? GMAIL_META_SEARCH_URL : GMAIL_INBOX_URL;
  await gmailPage.goto(initialTargetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await sleep(1.8);
  checkAbort();

  // 判断是否重定向到了 Google 登录页
  const curUrl = gmailPage.url();
  const inGmail = /^https?:\/\/mail\.google\.com\/mail\//i.test(curUrl);
  if (!inGmail) {
    if (opts?.failIfNotLoggedIn) {
      throw new Error('__GMAIL_NOT_LOGGED_IN__原 Chrome 邮箱未登录或需谷歌验证，请先点「原Chrome」登录后重试');
    }
    if (!String(accountInfo.password || '').trim()) {
      throw new Error('当前浏览器尚未登录 Gmail 且账号未填写密码，请手动登录 Gmail');
    }

    // 使用包装后的 callbacks，避免 performGoogleAccountLogin 直接写入 ERROR
    let waitedManualGoogle = false;
    await performGoogleAccountLogin(gmailPage, browser, accountInfo, {
      onWaitingForActions: () => {
        waitedManualGoogle = true;
        void callbacks?.onWaitingForActions?.('Google 登录需要人工验证，请在浏览器中完成');
      },
    });
    if (waitedManualGoogle) {
      await callbacks?.onResumed?.('Google 人工验证已通过，正在继续执行...');
    }
    checkAbort();

    await gmailPage.goto(initialTargetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await sleep(2.2);
    checkAbort();
  }

  // 等待 Gmail 主界面加载就绪（不依赖界面语言，name="q" 在所有语言下通用）
  const searchReadyDeadline = Date.now() + 30_000;
  let gmailLoaded = false;
  while (Date.now() < searchReadyDeadline) {
    checkAbort();
    if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
    const hasSearch = await gmailPage
      .locator('input[name="q"], div[role="main"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (hasSearch && /^https?:\/\/mail\.google\.com\/mail\//i.test(gmailPage.url())) {
      gmailLoaded = true;
      break;
    }
    await sleep(0.8);
  }

  if (!gmailLoaded) {
    throw new Error('Gmail 收件箱未能正常加载，请检查网络或手动完成 Google 登录');
  }

  // 切换到语言无关的 Meta 验证码邮件搜索页，并记录已有消息快照，防止误填旧验证码
  if (!opts?.directSearchUrl || !gmailPage.url().includes('#search/')) {
    await gmailPage.goto(GMAIL_META_SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await sleep(2.0);
  } else {
    await sleep(1.0);
  }
  checkAbort();

  const baseline: GmailBaseline = {
    messageIds: new Set<string>(),
    codes: new Set<string>(),
  };

  try {
    const hasExistingRow = await gmailPage.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('div[role="main"] tr.zA')).filter(
        (el) => (el as HTMLElement).offsetParent !== null,
      ) as HTMLElement[];
      if (rows.length > 0) {
        rows[0].click();
        return true;
      }
      return false;
    });

    if (hasExistingRow) {
      await sleep(1.5);
      checkAbort();
      const snap = await gmailPage.evaluate(() => {
        const msgIds: string[] = [];
        const codes: string[] = [];
        document.querySelectorAll('[data-message-id], [data-legacy-message-id]').forEach((el) => {
          const id = el.getAttribute('data-message-id') || el.getAttribute('data-legacy-message-id');
          if (id) msgIds.push(id);
        });
        document.querySelectorAll('div.a3s').forEach((el) => {
          const txt = (el as HTMLElement).innerText || '';
          const matches = txt.match(/\b\d{6}\b/g);
          if (matches) codes.push(...matches);
        });
        return { msgIds, codes };
      });
      snap.msgIds.forEach((id) => baseline.messageIds.add(id));
      snap.codes.forEach((c) => baseline.codes.add(c));

      await gmailPage.goto(GMAIL_META_SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      await sleep(1.0);
    }
  } catch (err: any) {
    if (String(err?.message || '').includes('__SYNC_ABORTED__')) throw err;
    // 快照失败不影响后续读取
  }

  return baseline;
}

/**
 * 轮询 Gmail 获取最新一封 Meta 发来的 6 位数字验证码
 */
async function pollLatestMetaOtpFromGmail(
  gmailPage: Page,
  musePage: Page | null,
  browser: Browser,
  baseline: GmailBaseline,
  timeoutSec = 95,
  onResendOtp?: () => Promise<void>,
  shouldAbort?: () => boolean,
  onWaitingForOtp?: () => Promise<void>,
): Promise<string> {
  const deadline = Date.now() + timeoutSec * 1000;
  const startedAt = Date.now();
  let resentOnce = false;
  let pollRound = 0;

  const checkAbort = () => {
    if (shouldAbort?.()) {
      throw new Error('__SYNC_ABORTED__');
    }
  };
  const sleepAbortable = async (sec: number) => {
    const end = Date.now() + sec * 1000;
    while (Date.now() < end) {
      checkAbort();
      await sleep(Math.min(0.25, (end - Date.now()) / 1000));
    }
  };

  const altQueryA = GMAIL_META_SEARCH_QUERY;
  const altQueryB = `${GMAIL_META_SEARCH_QUERY} in:anywhere`;

  while (Date.now() < deadline) {
    checkAbort();
    await onWaitingForOtp?.();
    if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
    pollRound += 1;

    // 交替使用两个等价但字符串不同的搜索表达式，强制触发 Gmail Hash 路由实时拉取最新邮件
    const activeQuery = pollRound % 2 === 1 ? altQueryA : altQueryB;
    const activeUrl = `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(activeQuery)}`;

    try {
      const searchInput = gmailPage.locator('input[name="q"]').first();
      if (await searchInput.isVisible().catch(() => false)) {
        await searchInput.fill(activeQuery);
        await searchInput.focus();
        await gmailPage.keyboard.press('Enter');
      } else {
        await gmailPage.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      }
    } catch {
      checkAbort();
      await gmailPage.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
    }

    await sleepAbortable(2.2);

    // 点击最新一封可见的邮件行
    const clickedRow = await gmailPage
      .evaluate(() => {
        const rows = Array.from(document.querySelectorAll('div[role="main"] tr.zA')).filter(
          (el) => (el as HTMLElement).offsetParent !== null,
        ) as HTMLElement[];
        if (rows.length === 0) return false;
        rows[0].click();
        return true;
      })
      .catch(() => false);

    if (clickedRow) {
      await sleepAbortable(1.4);

      // 若同一邮件会话中折叠了新消息，先点击展开并等待渲染
      const expandedCollapsed = await gmailPage
        .evaluate(() => {
          const collapsedHeaders = Array.from(
            document.querySelectorAll('div[role="listitem"][aria-expanded="false"], div.kv'),
          ).filter((el) => (el as HTMLElement).offsetParent !== null) as HTMLElement[];
          if (collapsedHeaders.length > 0) {
            collapsedHeaders[collapsedHeaders.length - 1].click();
            return true;
          }
          return false;
        })
        .catch(() => false);

      if (expandedCollapsed) {
        await sleepAbortable(0.8);
      }

      // 从后往前检查会话中的消息正文，读取最新一封未见过的 Meta 6 位数字验证码
      const extracted = await gmailPage
        .evaluate((seenMsgIds: string[]) => {
          const seenSet = new Set(seenMsgIds);
          const bodies = Array.from(document.querySelectorAll('div.a3s')).filter(
            (el) =>
              (el as HTMLElement).offsetParent !== null &&
              ((el as HTMLElement).innerText || '').trim().length > 0,
          ) as HTMLElement[];
          if (bodies.length === 0) return null;

          for (let i = bodies.length - 1; i >= 0; i--) {
            const bodyEl = bodies[i];
            const msgContainer = bodyEl.closest('[data-message-id], [data-legacy-message-id]');
            const msgId =
              msgContainer?.getAttribute('data-message-id') ||
              msgContainer?.getAttribute('data-legacy-message-id') ||
              '';

            if (msgId && seenSet.has(msgId)) {
              continue;
            }

            const text = bodyEl.innerText || '';
            const standaloneMatch = text.match(/^\s*(\d{6})\s*$/m);
            if (standaloneMatch) {
              return { isOldMessage: false, msgId, code: standaloneMatch[1] };
            }

            const allSix = text.match(/\b(\d{6})\b/g) || [];
            if (allSix.length > 0) {
              return { isOldMessage: false, msgId, code: allSix[0] };
            }
          }
          return { isOldMessage: true, code: '' };
        }, Array.from(baseline.messageIds))
        .catch(() => null);

      if (extracted && !extracted.isOldMessage && extracted.code) {
        if (!baseline.codes.has(extracted.code)) {
          baseline.codes.add(extracted.code);
          if (extracted.msgId) baseline.messageIds.add(extracted.msgId);
          return extracted.code;
        }
      }

      // 返回搜索列表以便下一轮刷新
      checkAbort();
      await gmailPage.goto(activeUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
    }

    // 超过 45 秒仍未收到邮件时，在 Muse 页面自动点一次“重发验证码”
    if (!resentOnce && Date.now() - startedAt > 45_000) {
      checkAbort();
      resentOnce = true;
      if (onResendOtp) {
        await onResendOtp();
      } else if (musePage && !musePage.isClosed()) {
        try {
          const resendBtn = musePage.locator('button[data-pel-click="login_resend_code_click"]').first();
          if ((await resendBtn.isVisible().catch(() => false)) && !(await resendBtn.isDisabled().catch(() => true))) {
            await resendBtn.click();
            renderLog('[Muse] 超过 45 秒未收到验证码，已自动点击重发验证码', 'info');
          }
        } catch {}
      }
    }

    if (pollRound % 2 === 0) {
      await sleepAbortable(1.5);
    }
  }

  throw new Error('等待 Gmail 中的 Meta 6 位验证码超时，请手动查看邮箱并填写验证码');
}

/**
 * 供 Firefox 多容器同步登录 Muse 调用：
 * 后台静默唤醒该账号原 Chrome（直接复用已有的 Gmail 登录态，零风控/零扫码），
 * 快照旧验证码 -> 触发 Firefox 发送新验证码 -> 读取最新 6 位 Meta 验证码后立即关闭临时 Chrome 释放内存。
 */
export async function fetchMetaOtpViaChromeGmail(
  accountInfo: AccountInfo,
  hooks: {
    onReadyToTriggerOtp: () => Promise<'otp_needed' | 'already_logged_in' | 'post_otp'>;
    onResendOtp?: () => Promise<void>;
    timeoutSec?: number;
    shouldAbort?: () => boolean;
    registerAbortCleanup?: (fn: () => void) => void;
    onOtpReceived?: (otp: string) => Promise<boolean>;
    onWaitingForOtp?: () => Promise<void>;
    failIfGmailNotLoggedIn?: boolean;
  },
): Promise<{ otp?: string; alreadyLoggedIn?: boolean; skipOtp?: boolean; aborted?: boolean }> {
  const { taskManager } = await import('./taskManager');
  taskManager.setTempBusyEmail(accountInfo.email, true);

  let baseSession: MuseBrowserSession | null = null;
  let tempGmailPage: Page | null = null;
  let cleanedUp = false;

  const cleanupSessionNow = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (baseSession) {
      const s = baseSession;
      baseSession = null;
      if (s.reusedExistingBrowser) {
        if (tempGmailPage && !tempGmailPage.isClosed()) {
          await tempGmailPage.close().catch(() => {});
        }
        await s.detachSession().catch(() => {});
      } else {
        await s.closeBrowser().catch(() => {});
      }
    }
  };

  hooks.registerAbortCleanup?.(() => {
    void cleanupSessionNow();
  });

  try {
    if (hooks.shouldAbort?.()) {
      return { aborted: true };
    }
    baseSession = await attachOrLaunchMuseBrowserSession(accountInfo.email, {
      forceBackground: true,
      skipExtensions: true,
    });
    if (hooks.shouldAbort?.()) {
      return { aborted: true };
    }
    const ctx = baseSession.browser.contexts()[0];
    if (!ctx) {
      throw new Error('无法获取该账号 Chrome 浏览器上下文');
    }

    let gmailPage: Page;
    if (baseSession.reusedExistingBrowser) {
      tempGmailPage = await createBackgroundPage(baseSession.browser, ctx).catch(() => ctx.newPage());
      gmailPage = tempGmailPage;
    } else {
      gmailPage = baseSession.page;
    }

    let baseline = await ensureGmailReadyAndSnapshot(gmailPage, baseSession.browser, accountInfo, undefined, {
      directSearchUrl: true,
      shouldAbort: hooks.shouldAbort,
      failIfNotLoggedIn: hooks.failIfGmailNotLoggedIn,
    });
    if (hooks.shouldAbort?.()) {
      return { aborted: true };
    }
    const triggerState = await hooks.onReadyToTriggerOtp();
    if (hooks.shouldAbort?.()) {
      return { aborted: true };
    }
    if (triggerState === 'already_logged_in') {
      return { alreadyLoggedIn: true };
    }
    if (triggerState === 'post_otp') {
      return { skipOtp: true };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const otp = await pollLatestMetaOtpFromGmail(
      gmailPage,
      null,
      baseSession.browser,
      baseline,
      hooks.timeoutSec ?? 600,
      hooks.onResendOtp,
      hooks.shouldAbort,
      hooks.onWaitingForOtp,
    );
      if (!hooks.onOtpReceived) return { otp };
      if (await hooks.onOtpReceived(otp)) return { skipOtp: true };
      if (attempt === 2 || !hooks.onResendOtp) throw new Error('验证码连续验证失败，请打开对应 Chrome 检查最新邮件后重试');
      renderLog(`[FirefoxSync] ${accountInfo.email} 验证码被拒绝，正在重新取码（第 ${attempt + 2} 次）`, 'warn');
      const rejectedCodes = baseline.codes;
      baseline = await ensureGmailReadyAndSnapshot(gmailPage, baseSession.browser, accountInfo, undefined, { directSearchUrl: true, shouldAbort: hooks.shouldAbort });
      rejectedCodes.forEach((code) => baseline.codes.add(code));
      await hooks.onResendOtp();
    }
    throw new Error('未完成验证码验证');
  } catch (err: any) {
    if (hooks.shouldAbort?.() || String(err?.message || '').includes('__SYNC_ABORTED__')) {
      return { aborted: true };
    }
    throw err;
  } finally {
    try {
      await cleanupSessionNow();
    } finally {
      taskManager.setTempBusyEmail(accountInfo.email, false);
    }
  }
}

/**
 * 在 Muse 邮箱页填写邮箱并点击继续（兼容任意语言，自动处理一次会话过期重试）
 */
async function submitMuseEmailStep(page: Page, email: string): Promise<void> {
  const cleanEmail = email.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();

  for (let attempt = 0; attempt < 2; attempt++) {
    const emailInput = page
      .locator('form input[inputmode="email"], input[data-slot="input"][autocomplete*="username"], form input[type="email"]')
      .first();
    await emailInput.waitFor({ state: 'visible', timeout: 20_000 });
    await emailInput.click();
    await emailInput.fill('');
    await emailInput.fill(cleanEmail);

    const continueBtn = page
      .locator('button[data-pel-click="login_contact_continue_click"], form button[type="submit"]')
      .first();
    await continueBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await continueBtn.click();

    // 等待跳转到验证码界面、生日界面或主界面
    const stepDeadline = Date.now() + 20_000;
    let csrfExpired = false;
    while (Date.now() < stepDeadline) {
      const stage = await detectMuseSignupStage(page);
      if (stage === 'otp' || stage === 'birthday' || stage === 'disclosure' || stage === 'chat') {
        return;
      }

      // 检测是否出现会话过期 / CSRF 刷新提示
      const hasAlert = await page
        .locator('[role="alert"], form input[aria-invalid="true"]')
        .first()
        .isVisible()
        .catch(() => false);
      if (hasAlert && attempt === 0) {
        csrfExpired = true;
        break;
      }
      await sleep(0.5);
    }

    if (csrfExpired && attempt === 0) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(2);
      continue;
    }
  }

  throw new Error('提交邮箱后未进入验证码页面，请检查页面提示并手动继续');
}

/**
 * 向 6 位 PIN 框输入验证码或邀请码（兼容 sr-only 隐藏 input 与 React input-otp 受控组件）
 */
async function fillSixCharPinInput(
  page: Page,
  inputSelector: string,
  pinDigitSelector: string,
  code: string,
): Promise<void> {
  const cleanCode = code.trim();
  const pinInput = page.locator(inputSelector).first();
  await pinInput.waitFor({ state: 'attached', timeout: 15_000 });

  const firstDigitBox = page.locator(pinDigitSelector).first();
  await firstDigitBox.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
  if (await firstDigitBox.isVisible().catch(() => false)) {
    await firstDigitBox.click().catch(async () => {
      await firstDigitBox.click({ force: true }).catch(() => {});
    });
  }
  await pinInput.focus().catch(() => {});
  await sleep(0.15);

  // 清空可能残留的字符
  const selectAllCombo = process.platform === 'darwin' ? 'Meta+KeyA' : 'Control+KeyA';
  await page.keyboard.press(selectAllCombo).catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Backspace').catch(() => {});
  }
  await sleep(0.15);

  await page.keyboard.type(cleanCode, { delay: 75 });
  await sleep(0.35);

  const val = await pinInput.inputValue().catch(() => '');
  if (val.trim().toUpperCase() !== cleanCode.toUpperCase()) {
    await page
      .evaluate(
        ({ sel, targetVal }) => {
          const inp = document.querySelector(sel) as HTMLInputElement | null;
          if (!inp) return;
          inp.focus();
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            'value',
          )?.set;
          if (setter) {
            setter.call(inp, targetVal);
          } else {
            inp.value = targetVal;
          }
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        },
        { sel: inputSelector, targetVal: cleanCode },
      )
      .catch(() => {});
    await sleep(0.25);
  }
}

/**
 * 选择出生日期（严格 > 22 岁 且 < 50 岁，兼容所有语言及年月日任意排列顺序）
 */
async function completeMuseBirthdayStep(page: Page): Promise<void> {
  const currentYear = new Date().getFullYear();
  const targetYear = currentYear - randomInt(24, 48); // 24~48 周岁，严格满足 >22 且 <50
  const targetMonthIndex = randomInt(0, 11); // 0..11 对应 1..12 月
  const targetDay = randomInt(1, 28); // 1..28 对所有月份（含平年 2 月）均合法

  const triggers = page.locator(
    'fieldset[data-pel-impression="login_birthday_impression"] button[role="combobox"], form button[role="combobox"]',
  );
  await triggers.first().waitFor({ state: 'visible', timeout: 15_000 });

  const triggerCount = await triggers.count();
  if (triggerCount < 3) {
    throw new Error(`生日下拉框数量异常 (${triggerCount})，请手动选择出生日期`);
  }

  for (let i = 0; i < 3; i++) {
    // 确保上一个下拉弹层已关闭
    const lingeringListbox = page.locator('[role="listbox"]').first();
    if (await lingeringListbox.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(0.2);
    }

    const trigger = triggers.nth(i);
    await trigger.click();

    const listbox = page.locator('[role="listbox"]').first();
    await listbox.waitFor({ state: 'visible', timeout: 8_000 });
    const options = listbox.locator('[role="option"]');
    const optCount = await options.count();

    if (optCount > 50) {
      // 年份下拉框（约 150 个年份，倒序排列）
      let clickedYear = false;
      const exactYearOpt = listbox.getByRole('option', { name: String(targetYear), exact: true });
      if ((await exactYearOpt.count().catch(() => 0)) > 0) {
        await exactYearOpt.first().scrollIntoViewIfNeeded().catch(() => {});
        await sleep(0.15);
        await exactYearOpt.first().click();
        clickedYear = true;
      } else {
        const fuzzyYearOpt = options.filter({ hasText: String(targetYear) }).first();
        if ((await fuzzyYearOpt.count().catch(() => 0)) > 0) {
          await fuzzyYearOpt.scrollIntoViewIfNeeded().catch(() => {});
          await sleep(0.15);
          await fuzzyYearOpt.click();
          clickedYear = true;
        }
      }

      if (!clickedYear) {
        const safeIdx = Math.min(optCount - 1, 26);
        await options.nth(safeIdx).scrollIntoViewIfNeeded().catch(() => {});
        await sleep(0.15);
        await options.nth(safeIdx).click();
      }

      await sleep(0.25);
      // 校验年份是否真正写入（防止滚动动画偶发点偏到默认年份）
      const selectedYearText = (await trigger.innerText().catch(() => '')).trim();
      const matchedNum = selectedYearText.match(/\b(19\d{2}|20\d{2})\b/);
      if (matchedNum) {
        const age = currentYear - Number(matchedNum[1]);
        if (age <= 22 || age >= 50) {
          await trigger.click();
          await listbox.waitFor({ state: 'visible', timeout: 5_000 });
          const retryOpt = listbox.locator('[role="option"]').filter({ hasText: String(targetYear) }).first();
          await retryOpt.scrollIntoViewIfNeeded().catch(() => {});
          await sleep(0.25);
          await retryOpt.click();
          await sleep(0.25);
        }
      }
    } else if (optCount === 12) {
      // 月份下拉框（12 个月顺序固定，按索引点击完全不依赖语言）
      const monthOpt = options.nth(targetMonthIndex);
      await monthOpt.scrollIntoViewIfNeeded().catch(() => {});
      await sleep(0.12);
      await monthOpt.click();
      await sleep(0.25);
    } else if (optCount >= 28 && optCount <= 31) {
      // 日期下拉框（1..28/30/31，优先精确文本匹配，兜底按索引 targetDay - 1）
      const exactDayOpt = listbox.getByRole('option', { name: String(targetDay), exact: true });
      if ((await exactDayOpt.count().catch(() => 0)) > 0) {
        await exactDayOpt.first().scrollIntoViewIfNeeded().catch(() => {});
        await sleep(0.12);
        await exactDayOpt.first().click();
      } else {
        const fallbackDayOpt = options.nth(targetDay - 1);
        await fallbackDayOpt.scrollIntoViewIfNeeded().catch(() => {});
        await sleep(0.12);
        await fallbackDayOpt.click();
      }
      await sleep(0.25);
    } else {
      await page.keyboard.press('Escape').catch(() => {});
      throw new Error(`未知的生日下拉选项数量 (${optCount})，请手动选择生日`);
    }
  }

  const confirmBtn = page
    .locator('button[data-pel-click="login_birthday_continue_click"], form button[type="submit"]')
    .first();
  await confirmBtn.waitFor({ state: 'visible', timeout: 8_000 });
  await confirmBtn.click();
}

/**
 * 在须知事项页（/access/disclosure）定位并点击底部的「开始 / Get started / Continue」主按钮
 * 兼容任意界面语言及窗口较小按钮在首屏折叠下方的情况
 */
async function clickMuseDisclosureStartButton(page: Page): Promise<boolean> {
  // 先滚到底部，防止 720p 窗口下底部蓝色「开始」按钮被折叠在视口外
  await page
    .evaluate(() => {
      window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' as ScrollBehavior });
    })
    .catch(() => {});
  await sleep(0.2);

  const marked = await page
    .evaluate(() => {
      document.querySelectorAll('[data-hedra-disclosure-start]').forEach((el) => {
        el.removeAttribute('data-hedra-disclosure-start');
      });

      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"]'),
      ) as HTMLElement[];

      const visibleButtons = candidates.filter((el) => {
        if ((el as HTMLButtonElement).disabled) return false;
        if (el.getAttribute('aria-disabled') === 'true') return false;
        const rect = el.getBoundingClientRect();
        if (rect.width < 100 || rect.height < 28) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          return false;
        }
        const aria = (el.getAttribute('aria-label') || '').trim();
        if (/^(设置|設定|settings|关闭|關閉|close|返回|back)$/i.test(aria)) return false;
        return true;
      });

      if (visibleButtons.length === 0) return false;

      // 1) 优先匹配 Muse 主行动按钮样式类或 data-pel-click
      const byClassOrAttr = visibleButtons.find((el) => {
        const cls = el.className || '';
        const pel = el.getAttribute('data-pel-click') || '';
        return (
          pel.includes('disclosure') ||
          cls.includes('bg-hatch-primary-action-background') ||
          cls.includes('bg-fill-blue') ||
          cls.includes('bg-hatch-accent')
        );
      });

      // 2) 多语言「开始 / 继续」文案匹配
      const ctaRegex =
        /^(开始|開始|开始使用|開始使用|继续|繼續|同意并继续|get started|start|continue|next|agree|agree and continue|got it|はじめる|開始する|続行|시작|시작하기|계속|empezar|comenzar|continuar|commencer|continuer|starten|weiter|iniziare|continua|начать|продолжить)$/i;
      const byText = visibleButtons.find((el) => ctaRegex.test((el.innerText || '').trim()));

      // 3) 语言无关结构兜底：须知页除顶部齿轮图标外仅有一个宽按钮（底部通栏蓝色按钮）
      const wideWithText = visibleButtons
        .filter((el) => ((el.innerText || '').trim().length > 0 && el.getBoundingClientRect().width >= 150))
        .sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return rb.width - ra.width || rb.top - ra.top;
        })[0];

      const target = byClassOrAttr || byText || wideWithText;
      if (!target) return false;

      target.setAttribute('data-hedra-disclosure-start', 'true');
      target.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
      return true;
    })
    .catch(() => false);

  if (!marked) return false;

  const targetBtn = page.locator('[data-hedra-disclosure-start="true"]').first();
  try {
    await targetBtn.scrollIntoViewIfNeeded().catch(() => {});
    await targetBtn.click({ timeout: 5_000 });
    return true;
  } catch {
    return await targetBtn
      .evaluate((el) => {
        (el as HTMLElement).click();
        return true;
      })
      .catch(() => false);
  }
}

/**
 * 完整执行生日页 -> 须知页(/access/disclosure) -> 聊天主界面的收尾状态机
 */
async function finishMusePostOtpSteps(page: Page, browser: Browser): Promise<void> {
  const deadline = Date.now() + 60_000;
  let birthdaySubmitted = false;
  let disclosureClickedCount = 0;

  while (Date.now() < deadline) {
    if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();

    const stage = await detectMuseSignupStage(page);
    if (stage === 'chat') {
      return;
    }

    if (stage === 'birthday' && !birthdaySubmitted) {
      await completeMuseBirthdayStep(page);
      birthdaySubmitted = true;
      await sleep(1.8);
      continue;
    }

    if (stage === 'disclosure' && disclosureClickedCount < 5) {
      if (await clickMuseDisclosureStartButton(page)) {
        disclosureClickedCount += 1;
        await sleep(2.2);
        continue;
      }
    }

    await sleep(1);
  }

  throw new Error('点击开始/继续后未能在预期时间内进入 Muse 聊天主界面，请手动确认');
}

/**
 * 流程一：Muse 批量注册（支持设置完成后保留窗口或自动关闭浏览器，卡住时提醒人工接管）
 */
export async function loginWithMuse(
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
  options?: MuseRunOptions,
): Promise<MuseBrowserSession> {
  const shouldAutoClose = options?.autoCloseAfterSignup === true;
  let closedManually = false;
  let detached = false;

  const baseSession = await attachOrLaunchMuseBrowserSession(accountInfo.email);
  const pid = baseSession.process?.pid;

  const control: HoldControl = {
    isClosedManually: () => closedManually,
    isDetached: () => detached,
    pid,
  };

  void (async () => {
    let gmailPage: Page | null = null;
    const musePage = baseSession.page;

    try {
      await baseSession.grantDeviceAppPermissions?.();
      await removeHighlightBorder(musePage).catch(() => {});
      await bringPageToFrontIfAllowed(musePage);
      if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(musePage.url())) {
        await musePage.goto(MUSE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      }
      await sleep(2.5);

      // 等待首屏元素出现
      const initDeadline = Date.now() + 20_000;
      let stage: MuseSignupStage = 'unknown';
      while (Date.now() < initDeadline) {
        if (closedManually || detached) return;
        if (!isBrowserConnected(baseSession.browser)) throw new BrowserDisconnectedError();
        stage = await detectMuseSignupStage(musePage);
        if (stage !== 'unknown') break;
        await sleep(0.8);
      }

      if (stage === 'chat') {
        if (!closedManually && !detached) {
          detached = true;
          if (!shouldAutoClose) {
            await callbacks?.onSuccess?.('Muse 已处于登录状态');
            await baseSession.detachSession();
          } else {
            await callbacks?.onSuccess?.('Muse 已处于登录状态');
          }
        }
        return;
      }

      if (stage === 'email' || stage === 'otp') {
        const useOutlook = isOutlookEmail(accountInfo.email);
        const context = baseSession.browser.contexts()[0];
        gmailPage = (await isBackgroundLoginEnabled())
          ? await createBackgroundPage(baseSession.browser, context)
          : await context.newPage();

        // 先登录并就绪邮箱（Gmail 或 Outlook）、记录已有验证码基线，避免在填写生日阶段因耗时过长触发 Muse CSRF 会话过期
        let gmailBaseline: any = null;
        let outlookBaseline: OutlookOtpBaseline | null = null;
        if (useOutlook) {
          outlookBaseline = await ensureOutlookReadyAndSnapshot(
            gmailPage,
            baseSession.browser,
            accountInfo,
          );
        } else {
          gmailBaseline = await ensureGmailReadyAndSnapshot(
            gmailPage,
            baseSession.browser,
            accountInfo,
            callbacks,
          );
        }

        await bringPageToFrontIfAllowed(musePage);
        const refreshedStage = await detectMuseSignupStage(musePage);
        if (refreshedStage === 'email') {
          // 刷新一次确保拿到全新的 CSRF Token，再立即提交邮箱
          await musePage.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          await sleep(1.5);
          await submitMuseEmailStep(musePage, accountInfo.email);
        }

        const afterEmailStage = await detectMuseSignupStage(musePage);
        if (afterEmailStage === 'otp') {
          const otpCode = useOutlook
            ? await pollLatestMetaOtpFromOutlook(
                gmailPage,
                musePage,
                baseSession.browser,
                outlookBaseline || { baselineCodes: new Set<string>() },
                95,
              )
            : await pollLatestMetaOtpFromGmail(
                gmailPage,
                musePage,
                baseSession.browser,
                gmailBaseline,
                95,
              );

          // 拿到验证码后立即关闭临时 Gmail 标签页，切回 Muse 填写验证码
          await gmailPage.close().catch(() => {});
          gmailPage = null;

          await bringPageToFrontIfAllowed(musePage);
          await fillSixCharPinInput(
            musePage,
            'form input[autocomplete="one-time-code"]',
            'form [data-slot="pin-digit"]',
            otpCode,
          );

          // 第 6 位输入后通常自动提交；若 1.8 秒后仍在验证码页且确认按钮可点，则主动点击确认
          await sleep(1.8);
          if ((await detectMuseSignupStage(musePage)) === 'otp') {
            const otpConfirmBtn = musePage
              .locator('button[data-pel-click="login_otp_confirm_click"], form button[type="submit"]')
              .first();
            if (
              (await otpConfirmBtn.isVisible().catch(() => false)) &&
              !(await otpConfirmBtn.isDisabled().catch(() => true))
            ) {
              await otpConfirmBtn.click().catch(() => {});
              await sleep(1.5);
            }
          }

          // 检查验证码是否报错无效
          const invalidOtp = await musePage
            .locator('form input[autocomplete="one-time-code"][aria-invalid="true"]')
            .first()
            .isVisible()
            .catch(() => false);
          if (invalidOtp) {
            throw new Error('验证码校验未通过，请手动核对最新邮件中的验证码');
          }
        } else if (gmailPage && !gmailPage.isClosed()) {
          await gmailPage.close().catch(() => {});
          gmailPage = null;
        }
      }

      if (stage === 'unknown') {
        throw new Error('无法识别当前 Muse 页面状态，请手动检查页面并完成注册');
      }

      // 执行生日选择 + 须知页继续 + 等待进入主界面
      await finishMusePostOtpSteps(musePage, baseSession.browser);

      if (!closedManually && !detached) {
        detached = true;
        if (!shouldAutoClose) {
          await callbacks?.onSuccess?.('Muse 注册完成');
          await baseSession.detachSession();
        } else {
          await callbacks?.onSuccess?.('Muse 注册完成');
        }
      }
    } catch (error) {
      if (closedManually || detached) return;

      if (error instanceof BrowserDisconnectedError || !isBrowserConnected(baseSession.browser)) {
        await callbacks?.onError?.(new Error('浏览器已手动关闭，注册已停止'));
        return;
      }

      // 任何中途卡顿/验证码/异常均不关闭浏览器，转为等待人工完成并持续监测是否注册成功
      const reason = error instanceof Error ? error.message : String(error);
      const focusTarget =
        gmailPage && !gmailPage.isClosed() && /Gmail|Google|Outlook|Microsoft|微软/i.test(reason) ? gmailPage : musePage;

      try {
        const manualRes = await holdForManualCompletion(
          focusTarget,
          baseSession.browser,
          accountInfo.email,
          reason,
          control,
          callbacks,
          async () => {
            const readyChatPage = await findReadyMuseChatPage(baseSession.browser, musePage);
            if (readyChatPage) {
              return { completed: true, logMessage: 'Muse 注册完成（人工协助）' };
            }
            const curStage = await detectMuseSignupStage(musePage);
            if (curStage === 'birthday' || curStage === 'disclosure') {
              return { completed: true, logMessage: 'auto_resume_post_otp' };
            }
            return { completed: false };
          },
        );

        if (manualRes.completed && !closedManually && !detached) {
          if (gmailPage && !gmailPage.isClosed()) {
            await gmailPage.close().catch(() => {});
          }
          if (manualRes.logMessage === 'auto_resume_post_otp') {
            await finishMusePostOtpSteps(musePage, baseSession.browser);
          }
          await removeHighlightBorder(musePage).catch(() => {});
          detached = true;
          if (!shouldAutoClose) {
            await callbacks?.onSuccess?.('Muse 注册完成（人工协助后自动完成）');
            await baseSession.detachSession();
          } else {
            await callbacks?.onSuccess?.('Muse 注册完成（人工协助后自动完成）');
          }
        }
      } catch (holdErr) {
        if (!closedManually && !detached) {
          await callbacks?.onError?.(
            holdErr instanceof BrowserDisconnectedError
              ? new Error('浏览器已手动关闭')
              : (holdErr as Error),
          );
        }
      }
    }
  })();

  return {
    ...baseSession,
    detachSession: async () => {
      detached = true;
      await baseSession.detachSession();
    },
    closeBrowser: async () => {
      closedManually = true;
      await baseSession.closeBrowser();
    },
  };
}


/**
 * 在页面中安装邀请码弹窗动作追踪器，便于人工在弹窗中手动补输邀请码时也能自动感知完成
 */
async function installInviteDialogTracker(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const w = window as any;
      if (w.__hedraInviteTrackerInstalled) return;
      w.__hedraInviteTrackerInstalled = true;
      w.__hedraInviteLastSubmitTs = 0;
      w.__hedraInviteLastDismissTs = 0;
      w.__hedraInviteLastCode = '';

      document.addEventListener(
        'input',
        (ev) => {
          const t = ev.target as HTMLInputElement | null;
          if (t && t.tagName === 'INPUT' && t.getAttribute('autocomplete') === 'one-time-code') {
            if (t.value && t.value.trim()) {
              w.__hedraInviteLastCode = t.value.trim();
            }
          }
        },
        true,
      );

      document.addEventListener(
        'click',
        (ev) => {
          const el = (ev.target as HTMLElement | null)?.closest?.('button');
          if (!el) return;
          const pel = el.getAttribute('data-pel-click') || '';
          if (pel === 'invite_redeem_submit_click') {
            const inp = document.querySelector(
              '[role="dialog"] input[autocomplete="one-time-code"]',
            ) as HTMLInputElement | null;
            if (inp?.value?.trim()) {
              w.__hedraInviteLastCode = inp.value.trim();
            }
            w.__hedraInviteLastSubmitTs = Date.now();
          } else if (pel === 'invite_redeem_dismiss_click') {
            w.__hedraInviteLastDismissTs = Date.now();
          }
        },
        true,
      );

      document.addEventListener(
        'keydown',
        (ev) => {
          if (ev.key === 'Escape') {
            w.__hedraInviteLastDismissTs = Date.now();
          } else if (ev.key === 'Enter') {
            const inp = document.querySelector(
              '[role="dialog"] input[autocomplete="one-time-code"]',
            ) as HTMLInputElement | null;
            if (inp && inp.value.trim().length >= 4) {
              w.__hedraInviteLastCode = inp.value.trim();
              w.__hedraInviteLastSubmitTs = Date.now();
            }
          }
        },
        true,
      );
    })
    .catch(() => {});
}

/**
 * 打开左下角两条杠菜单 -> 设置 -> 兑现邀请码 弹窗
 * （注意：Radix Dialog 为 position: fixed，offsetParent 恒为 null，必须用 getBoundingClientRect 判断可见；
 *   且设置内的「使用情况 -> 兑现邀请码」是异步接口加载后才渲染出来的，需要轮询等待出现）
 */
async function openMuseInviteRedeemDialog(page: Page): Promise<void> {
  const submitBtn = page.locator('button[data-pel-click="invite_redeem_submit_click"]').first();
  if (await submitBtn.isVisible().catch(() => false)) {
    return;
  }

  // 检查是否已经打开了「设置」主弹窗（左侧含多个 h-8 w-full 导航项）
  const isSettingsModalOpen = await page
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
      const topDialog = dialogs[dialogs.length - 1];
      if (!topDialog) return false;
      const navBtns = Array.from(topDialog.querySelectorAll('button')).filter(
        (b) => isVis(b) && b.className.includes('w-full') && b.className.includes('h-8'),
      );
      return navBtns.length >= 5;
    })
    .catch(() => false);

  if (!isSettingsModalOpen) {
    // 若已有其他无关弹窗打开，先按一次 Escape 收起
    const anyDialog = page.locator('[role="dialog"]').first();
    if (await anyDialog.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(0.5);
    }

    // 若左下角有桌面客户端推广浮层遮挡，顺手关掉
    const promoClose = page
      .locator(
        'button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]',
      )
      .first();
    if (await promoClose.isVisible().catch(() => false)) {
      await promoClose.click().catch(() => {});
      await sleep(0.3);
    }

    // 1) 点击左下角两条杠菜单图标
    const dockMoreBtn = page
      .locator(
        'button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]',
      )
      .first();
    await dockMoreBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await dockMoreBtn.click();

    // 2) 点击菜单里的“设置”（使用 data-pel-click="settings_nav_click"，完全兼容任意语言）
    const settingsMenuItem = page
      .locator('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]')
      .first();
    const menuOpened = await settingsMenuItem
      .waitFor({ state: 'visible', timeout: 2_500 })
      .then(() => true)
      .catch(() => false);
    if (!menuOpened) {
      await dockMoreBtn.click({ force: true });
      await settingsMenuItem.waitFor({ state: 'visible', timeout: 6_000 });
    }
    await settingsMenuItem.click();

    const settingsDialog = page.locator('[role="dialog"]').first();
    await settingsDialog.waitFor({ state: 'visible', timeout: 12_000 });
    await sleep(0.4);
  }

  // 确保切在左侧第 1 个标签页「通用」(General)
  await page
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
      const dialog = dialogs[dialogs.length - 1];
      if (!dialog) return;
      const hasLangCell = Boolean(
        dialog.querySelector('[data-slot="list-cell"][data-pel-click="settings_nav_click"]'),
      );
      if (!hasLangCell) {
        const navBtns = Array.from(dialog.querySelectorAll('button')).filter(
          (b) => isVis(b) && b.className.includes('w-full') && b.className.includes('h-8'),
        );
        if (navBtns.length > 0) {
          navBtns[0].click();
        }
      }
    })
    .catch(() => {});

  // 3) 轮询最多 18 秒等待「使用情况」异步加载完成并渲染出「兑现邀请码」按钮，然后执行真实鼠标点击
  const pollDeadline = Date.now() + 18_000;
  let clickedAtLeastOnce = false;

  while (Date.now() < pollDeadline) {
    if (await submitBtn.isVisible().catch(() => false)) {
      return;
    }

    const targetPoint = await page
      .evaluate(() => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8;
        };

        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
        const dialog = dialogs[dialogs.length - 1];
        if (!dialog) return null;

        const cells = Array.from(dialog.querySelectorAll('[data-slot="list-cell"]')).filter(
          (el) => isVis(el) && el.getAttribute('aria-disabled') !== 'true',
        ) as HTMLElement[];
        if (!cells.length) return null;

        // 优先精确匹配多语言“兑现邀请码”文案
        const keywordRegex =
          /兑现|兑换|邀请码|邀請碼|邀请|邀請|redeem|invite|код\s*приглаш|código|invitation|招待|초대|einladungs/i;
        let hit = cells.find((el) => keywordRegex.test((el.innerText || '').trim()));

        // 语言无关结构匹配：通用页固定只有 1.Meta账户(含Meta) 2.兑现邀请码 3.语言(data-pel-click="settings_nav_click")
        if (!hit) {
          hit = cells.find((el) => {
            const pel = el.getAttribute('data-pel-click') || '';
            const txt = (el.innerText || '').trim();
            if (!txt) return false;
            if (pel === 'settings_nav_click') return false;
            if (/meta/i.test(txt)) return false;
            return true;
          });
        }

        if (!hit) return null;
        hit.scrollIntoView({ block: 'nearest' });
        const rect = hit.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      })
      .catch(() => null);

    if (targetPoint) {
      clickedAtLeastOnce = true;
      await page.mouse.click(targetPoint.x, targetPoint.y);

      // 点击后等待兑现邀请码二级弹窗渲染出来（最多等 3.5 秒，未弹出则下一轮重试点击）
      const opened = await submitBtn
        .waitFor({ state: 'visible', timeout: 3_500 })
        .then(() => true)
        .catch(() => false);
      if (opened) {
        return;
      }
    } else {
      await sleep(0.4);
    }
  }

  throw new Error(
    clickedAtLeastOnce
      ? '已点击“兑现邀请码”但二级输入框未弹出，请手动点击确认'
      : '等待 18 秒后设置弹窗中仍未显示“兑现邀请码”按钮（该账号可能已兑现过邀请码或页面加载过慢），请手动确认',
  );
}

/**
 * 流程二：Muse 批量兑现邀请码（单码总上限默认 30 次、支持勾选本轮使用邀请码与设置单码本次限用次数，完成后默认保留浏览器窗口）
 */
export async function loginWithMuseInvite(
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
  options?: MuseRunOptions,
): Promise<MuseBrowserSession> {
  const shouldAutoClose = options?.autoCloseAfterRedeem === true;
  const claim = claimInviteCodeForAccount(accountInfo.email, {
    forceReRedeem: options?.forceReRedeem,
    allowedCodeKeys: options?.allowedCodes,
    perCodeRoundLimit: options?.perCodeRoundLimit,
    tempMaxUses: options?.tempMaxUses,
    batchId: options?.batchId,
  });

  if (claim.status === 'no_code_available') {
    throw new Error('本轮所勾选的邀请码额度已分完或池内无可用邀请码，请调整勾选/本次可用次数后再试');
  }

  // 若该账号此前已经兑现过邀请码且未勾选强制重兑，直接秒跳过（不启动也不影响现有浏览器）
  if (claim.status === 'already_redeemed') {
    const skippedSession: MuseBrowserSession = {
      browser: undefined as unknown as Browser,
      page: undefined as unknown as Page,
      port: 0,
      profilePath: getStableProfilePath(accountInfo.email),
      process: undefined as unknown as ChildProcess,
      closeBrowser: async () => {},
      detachSession: async () => {},
      skippedWithoutLaunch: true,
    };
    void (async () => {
      await callbacks?.onSuccess?.(`该账号已兑现过邀请码 (${claim.code})，已自动跳过`);
    })();
    return skippedSession;
  }

  let closedManually = false;
  let detached = false;
  let claimHandled = false;
  const assignedCode = claim.code;

  const safeReleaseIfUnhandled = () => {
    if (!claimHandled) {
      claimHandled = true;
      releaseInviteCodeClaim(accountInfo.email);
    }
  };

  let baseSession: MuseBrowserSession;
  try {
    baseSession = await attachOrLaunchMuseBrowserSession(accountInfo.email);
  } catch (err) {
    safeReleaseIfUnhandled();
    throw err;
  }

  const pid = baseSession.process?.pid;
  const control: HoldControl = {
    isClosedManually: () => closedManually,
    isDetached: () => detached,
    pid,
  };

  void (async () => {
    let musePage = baseSession.page;

    try {
      await baseSession.grantDeviceAppPermissions?.();
      await removeHighlightBorder(musePage).catch(() => {});
      await bringPageToFrontIfAllowed(musePage);
      if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(musePage.url())) {
        await musePage.goto(MUSE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      }
      await sleep(2);

      // 确认已经登录到 Muse 主界面；若尚未注册/登录，提醒用户先手动完成再继续兑码
      let readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
      if (!readyPage) {
        const waitDeadline = Date.now() + 10_000;
        while (Date.now() < waitDeadline && !readyPage) {
          await sleep(1);
          readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
        }
      }

      if (!readyPage) {
        const loginWait = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          `当前账号尚未进入 Muse 聊天主界面，请先手动完成注册/登录（已预留邀请码 ${assignedCode}）`,
          control,
          callbacks,
          async () => {
            const p = await findReadyMuseChatPage(baseSession.browser, musePage);
            return { completed: Boolean(p) };
          },
        );
        if (!loginWait.completed || closedManually || detached) {
          safeReleaseIfUnhandled();
          return;
        }
        readyPage = (await findReadyMuseChatPage(baseSession.browser, musePage)) || musePage;
      }

      musePage = readyPage;
      await installInviteDialogTracker(musePage);

      // 打开左下角菜单 -> 设置 -> 兑现邀请码
      await openMuseInviteRedeemDialog(musePage);
      await installInviteDialogTracker(musePage);

      // 填入 6 位邀请码（若首次输入后确认按钮仍禁用，自动补填一次）
      const submitBtn = musePage.locator('button[data-pel-click="invite_redeem_submit_click"]').first();
      for (let fillAttempt = 0; fillAttempt < 2; fillAttempt++) {
        await fillSixCharPinInput(
          musePage,
          '[role="dialog"] input[autocomplete="one-time-code"]',
          '[role="dialog"] [data-slot="pin-digit"]',
          assignedCode,
        );

        const enableDeadline = Date.now() + 3_500;
        while (Date.now() < enableDeadline) {
          if (!(await submitBtn.isDisabled().catch(() => true))) break;
          await sleep(0.2);
        }
        if (!(await submitBtn.isDisabled().catch(() => true))) break;
      }

      if (await submitBtn.isDisabled().catch(() => true)) {
        throw new Error(`邀请码 (${assignedCode}) 填入后确认按钮未激活，请检查邀请码格式是否为 6 位字母数字`);
      }

      await submitBtn.click();

      // 观察提交结果：若邀请码输入框与确认按钮消失则代表兑现成功；若仍留在弹窗且出现报错则判定失败
      const verifyDeadline = Date.now() + 18_000;
      let redeemedOk = false;
      let dialogErrorMsg = '';

      while (Date.now() < verifyDeadline) {
        if (!isBrowserConnected(baseSession.browser)) throw new BrowserDisconnectedError();
        await sleep(0.5);

        const state = await musePage
          .evaluate(() => {
            const isVis = (el: Element | null): el is HTMLElement => {
              if (!el || !(el instanceof HTMLElement)) return false;
              const st = window.getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
                return false;
              }
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            const inp = document.querySelector(
              '[role="dialog"] input[autocomplete="one-time-code"]',
            ) as HTMLInputElement | null;
            const btn = document.querySelector(
              'button[data-pel-click="invite_redeem_submit_click"]',
            ) as HTMLButtonElement | null;
            const invalid = inp?.getAttribute('aria-invalid') === 'true';
            const redeemDialog = (btn?.closest('[role="dialog"]') ||
              inp?.closest('[role="dialog"]')) as HTMLElement | null;
            const alertEl = redeemDialog?.querySelector('[role="alert"]') as HTMLElement | null;
            const alertText = (alertEl?.innerText || '').trim();
            return {
              hasInviteInput: Boolean(inp),
              hasSubmitBtn: Boolean(btn && isVis(btn)),
              btnDisabled: Boolean(btn?.disabled),
              invalid,
              alertText,
            };
          })
          .catch(() => null);

        if (!state) continue;

        if (!state.hasInviteInput && !state.hasSubmitBtn) {
          redeemedOk = true;
          break;
        }

        if (state.invalid || state.alertText) {
          dialogErrorMsg = state.alertText || '邀请码无效、已达上限或该账号不可再次兑现';
          break;
        }
      }

      if (!redeemedOk) {
        throw new Error(
          dialogErrorMsg
            ? `兑现邀请码 (${assignedCode}) 未通过：${dialogErrorMsg}`
            : `点击确认后邀请码弹窗未关闭（邀请码: ${assignedCode}），请手动检查原因`,
        );
      }

      // 若兑现完成后底部设置弹窗仍打开，按一次 Escape 收起设置弹窗回到干净的聊天页
      await sleep(0.6);
      const lingeringDialog = await musePage
        .locator('[role="dialog"]')
        .first()
        .isVisible()
        .catch(() => false);
      if (lingeringDialog) {
        await musePage.keyboard.press('Escape').catch(() => {});
      }

      claimHandled = true;
      confirmInviteCodeUsed(accountInfo.email, assignedCode, options?.batchId);

      if (!closedManually && !detached) {
        detached = true;
        if (!shouldAutoClose) {
          await callbacks?.onSuccess?.(`已兑现邀请码: ${assignedCode}`);
          await baseSession.detachSession();
        } else {
          await callbacks?.onSuccess?.(`已兑现邀请码: ${assignedCode}`);
        }
      }
    } catch (error) {
      if (closedManually || detached) {
        safeReleaseIfUnhandled();
        return;
      }

      if (error instanceof BrowserDisconnectedError || !isBrowserConnected(baseSession.browser)) {
        safeReleaseIfUnhandled();
        await callbacks?.onError?.(new Error('浏览器已手动关闭，兑现邀请码未完成'));
        return;
      }

      // 先释放自动锁定的次数，避免无效重试占满 10 次额度；若人工在弹窗中成功提交则按实际提交码记账
      safeReleaseIfUnhandled();
      const reason = error instanceof Error ? error.message : String(error);

      try {
        await installInviteDialogTracker(musePage);
        const manualRes = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          reason,
          control,
          callbacks,
          async () => {
            await installInviteDialogTracker(musePage);
            const check = await musePage
              .evaluate(() => {
                const w = window as any;
                const inp = document.querySelector('[role="dialog"] input[autocomplete="one-time-code"]');
                const submitTs = Number(w.__hedraInviteLastSubmitTs || 0);
                const dismissTs = Number(w.__hedraInviteLastDismissTs || 0);
                const lastCode = String(w.__hedraInviteLastCode || '').trim();
                const invalid = inp?.getAttribute('aria-invalid') === 'true';
                if (!inp && !invalid && submitTs > 0 && submitTs > dismissTs && Date.now() - submitTs < 30_000) {
                  return { done: true, code: lastCode };
                }
                return { done: false, code: '' };
              })
              .catch(() => ({ done: false, code: '' }));

            if (check.done) {
              const usedCode = check.code || assignedCode;
              confirmInviteCodeUsed(accountInfo.email, usedCode, options?.batchId);
              return {
                completed: true,
                logMessage: `已兑现邀请码: ${usedCode}（人工完成）`,
              };
            }
            return { completed: false };
          },
        );

        if (manualRes.completed && !closedManually && !detached) {
          await removeHighlightBorder(musePage).catch(() => {});
          detached = true;
          if (!shouldAutoClose) {
            await callbacks?.onSuccess?.(manualRes.logMessage || `已兑现邀请码: ${assignedCode}`);
            await baseSession.detachSession();
          } else {
            await callbacks?.onSuccess?.(manualRes.logMessage || `已兑现邀请码: ${assignedCode}`);
          }
        }
      } catch (holdErr) {
        if (!closedManually && !detached) {
          await callbacks?.onError?.(
            holdErr instanceof BrowserDisconnectedError
              ? new Error('浏览器已手动关闭')
              : (holdErr as Error),
          );
        }
      }
    }
  })();

  return {
    ...baseSession,
    detachSession: async () => {
      detached = true;
      safeReleaseIfUnhandled();
      await baseSession.detachSession();
    },
    closeBrowser: async () => {
      closedManually = true;
      safeReleaseIfUnhandled();
      await baseSession.closeBrowser();
    },
  };
}

interface MuseGoogleConnectorSpec {
  id: 'drive' | 'sheets' | 'docs';
  label: string;
  /** Muse 静态资源固定文件名关键字，兼容任意界面语言 */
  iconKey: string;
  /** 多语言名称兜底正则 */
  nameRegex: RegExp;
}

const MUSE_GOOGLE_CONNECTORS: readonly MuseGoogleConnectorSpec[] = [
  {
    id: 'drive',
    label: 'Google 云端硬盘',
    iconKey: 'connectorGoogleDrive',
    nameRegex: /Google\s*(Drive|云端硬盘|雲端硬碟|Диск|ドライブ|드라이브)/i,
  },
  {
    id: 'sheets',
    label: 'Google 表格',
    iconKey: 'connectorGoogleSheets',
    nameRegex:
      /Google\s*(Sheets|表格|試算表|Таблицы|スプレッドシート|스프레드시트|Feuilles|Hojas|Tabellen|Fogli)/i,
  },
  {
    id: 'docs',
    label: 'Google 文档',
    iconKey: 'connectorGoogleDocs',
    nameRegex:
      /Google\s*(Docs|文档|文件|Документы|ドキュメント|문서|Documentos|Dokumente|Documenti)/i,
  },
];

/**
 * 若当前处于单个连接器的权限详情页，点击左上角返回箭头回到连接器列表
 */
async function clickMuseConnectorDetailBackIfPresent(page: Page): Promise<boolean> {
  const backBtn = page
    .locator(
      '[role="dialog"] button.rotate-180[data-slot="button"], [role="dialog"] button[aria-label="返回"], [role="dialog"] button[aria-label="Back"]',
    )
    .first();
  if (await backBtn.isVisible().catch(() => false)) {
    await backBtn.click().catch(() => {});
    await sleep(0.5);
    return true;
  }
  return false;
}

/**
 * 判断当前是否已经处于「设置 -> 连接器」列表视图：
 * 注意：「设置 -> 通用」底部外观模式切换也有 3 个纯图标 button[aria-pressed]（☀️/🌙/🖥️），
 * 必须严格校验「带文字的 2 个切换按钮（可用 / 已连接）」或连接器搜索框，绝不能误判通用页！
 */
async function isMuseConnectorsPanelVisible(page: Page): Promise<boolean> {
  return await page
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
      const dialog = dialogs[dialogs.length - 1];
      if (!dialog) return false;

      // 连接器列表页顶部有「可用 / 已连接」两个带文字的切换按钮（同一父容器内恰好 2 个且有非空文案）
      const pressedBtns = Array.from(dialog.querySelectorAll('button[aria-pressed]')).filter(
        (el): el is HTMLButtonElement => {
          if (!isVis(el)) return false;
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          return txt.length > 0;
        },
      );

      if (pressedBtns.length < 2) return false;

      // 校验同组恰有 2 个文字切换按钮（排除任何 3 按钮外观切换器）或弹窗内同时存在搜索框
      const hasTwoButtonGroup = pressedBtns.some((btn) => {
        const parent = btn.parentElement;
        if (!parent) return false;
        const siblingsWithText = Array.from(
          parent.querySelectorAll(':scope > button[aria-pressed]'),
        ).filter((s) => {
          if (!isVis(s)) return false;
          return ((s as HTMLElement).innerText || s.textContent || '').trim().length > 0;
        });
        return siblingsWithText.length === 2;
      });
      const hasSearchBox = isVis(
        dialog.querySelector('input[type="search"], [role="searchbox"]'),
      );

      return hasTwoButtonGroup || hasSearchBox;
    })
    .catch(() => false);
}

/**
 * 打开左下角两条杠 -> 设置 -> 连接器 (Connectors) 面板（兼容任意语言，带多窗口并发防漏点重试）
 */
async function openMuseSettingsConnectorsPanel(page: Page): Promise<void> {
  if (await isMuseConnectorsPanelVisible(page)) {
    return;
  }

  const deadline = Date.now() + 22_000;
  let navClickAttempts = 0;

  while (Date.now() < deadline) {
    // 若当前正好在某个连接器的权限详情子页面，先点返回箭头回到连接器列表
    if (await clickMuseConnectorDetailBackIfPresent(page)) {
      if (await isMuseConnectorsPanelVisible(page)) return;
    }

    // 若已经有二级确认弹窗或兑码二级弹窗叠在设置弹窗上方，先按一次 Escape 关掉最顶层二级弹窗
    const hasSubOverlay = await page
      .evaluate(() => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const visibleDialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(
          isVis,
        );
        if (visibleDialogs.length >= 2) return true;
        return Boolean(
          isVis(document.querySelector('[data-testid="connector-consent-scroll"]')) ||
            isVis(document.querySelector('button[data-pel-click="connector_consent_connect_click"]')) ||
            isVis(document.querySelector('button[data-pel-click="invite_redeem_submit_click"]')),
        );
      })
      .catch(() => false);

    if (hasSubOverlay) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(0.45);
      if (await isMuseConnectorsPanelVisible(page)) return;
    }

    if (await isMuseConnectorsPanelVisible(page)) {
      return;
    }

    const settingsDialog = page.locator('[role="dialog"]').first();
    let dialogOpen = await settingsDialog.isVisible().catch(() => false);

    if (!dialogOpen) {
      // 清理左下角推广提示条遮挡
      const promoClose = page
        .locator(
          'button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]',
        )
        .first();
      if (await promoClose.isVisible().catch(() => false)) {
        await promoClose.click().catch(() => {});
        await sleep(0.25);
      }

      // 1) 点击左下角两条杠图标
      const dockMoreBtn = page
        .locator(
          'button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]',
        )
        .first();
      await dockMoreBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await dockMoreBtn.click().catch(() => {});

      // 2) 点击菜单里的“设置”
      const settingsMenuItem = page
        .locator('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]')
        .first();
      const menuOpened = await settingsMenuItem
        .waitFor({ state: 'visible', timeout: 2_500 })
        .then(() => true)
        .catch(() => false);
      if (!menuOpened) {
        await dockMoreBtn.click({ force: true }).catch(() => {});
        await settingsMenuItem.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
      }
      if (await settingsMenuItem.isVisible().catch(() => false)) {
        await settingsMenuItem.click().catch(() => {});
      }
      dialogOpen = await settingsDialog
        .waitFor({ state: 'visible', timeout: 6_000 })
        .then(() => true)
        .catch(() => false);
      if (!dialogOpen) {
        await sleep(0.4);
        continue;
      }
      // 等待下拉菜单遮罩卸载与弹窗入场动画稳定
      await sleep(0.5);
    }

    if (await isMuseConnectorsPanelVisible(page)) {
      return;
    }

    // 3) 在设置弹窗左侧导航栏定位并点击“连接器” (Connectors)，直到连接器面板真实切换出来为止
    const triggerDomClickToo = navClickAttempts >= 1;
    const navPoint = await page
      .evaluate(({ alsoDomClick, attempt }) => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
        const dialog = dialogs[dialogs.length - 1];
        if (!dialog) return null;

        const buttons = Array.from(dialog.querySelectorAll('button')).filter(
          isVis,
        ) as HTMLButtonElement[];

        const connectorsRegex =
          /^(连接器|連結器|Connectors|Integrations|Connecteurs|Conectores|Connettori|Konnektoren|Verbindungen|Koppelingen|Łączniki|Bağlayıcılar|Konektor|ตัวเชื่อมต่อ|コネクタ|커넥터|Коннекторы|Trình kết nối|الموصلات|कनेक्टर)$/i;
        let hit = buttons.find((b) =>
          connectorsRegex.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim()),
        );

        // 语言无关结构兜底：设置左侧导航栏按钮固定具有 h-8 w-full；新版顺序为 0=通用, 1=浏览器, 2=连接器（旧版 1=连接器），交替尝试
        if (!hit) {
          const navButtons = buttons.filter((b) => {
            const cls = String(b.className || '');
            return cls.includes('w-full') && cls.includes('h-8');
          });
          if (navButtons.length >= 3) {
            hit = navButtons[attempt % 2 === 0 ? 2 : 1];
          } else if (navButtons.length >= 2) {
            hit = navButtons[1];
          }
        }

        if (!hit) return null;
        hit.scrollIntoView({ block: 'nearest' });
        const r = hit.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        if (alsoDomClick) {
          hit.click();
        }
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, { alsoDomClick: triggerDomClickToo, attempt: navClickAttempts })
      .catch(() => null);

    if (navPoint) {
      navClickAttempts++;
      await page.mouse.click(navPoint.x, navPoint.y).catch(() => {});

      // 轮询最多 2.2s 确认「连接器」右侧面板已渲染出“可用 / 已连接”切换按钮，未切过去则下一轮自动补点
      const switchWaitDeadline = Date.now() + 2_200;
      while (Date.now() < switchWaitDeadline) {
        if (await isMuseConnectorsPanelVisible(page)) {
          await sleep(0.35);
          return;
        }
        await sleep(0.25);
      }
    } else {
      await sleep(0.35);
    }
  }

  throw new Error(
    navClickAttempts > 0
      ? '在 Muse 设置中多次点击“连接器”后面板仍未切换成功，请手动点击左侧“连接器”'
      : '在 Muse 设置弹窗中未找到“连接器”导航项',
  );
}

/**
 * 在「连接器」面板顶部切换“可用” (index 0) 或“已连接” (index 1) 视图
 */
async function switchMuseConnectorsTab(
  page: Page,
  tab: 'available' | 'connected',
): Promise<void> {
  await openMuseSettingsConnectorsPanel(page);

  // 若搜索框有残留文字，先清空，确保完整列表可见
  const searchInput = page
    .locator('[role="dialog"] input[type="search"], [role="dialog"] [role="searchbox"]')
    .first();
  if (await searchInput.isVisible().catch(() => false)) {
    const val = await searchInput.inputValue().catch(() => '');
    if (val) {
      await searchInput.fill('').catch(() => {});
      await sleep(0.35);
    }
  }

  const targetIndex = tab === 'available' ? 0 : 1;

  for (let attempt = 0; attempt < 4; attempt++) {
    const state = await page
      .evaluate(
        ({ idx, doDomClick }) => {
          const isVis = (el: Element | null): el is HTMLElement => {
            if (!el || !(el instanceof HTMLElement)) return false;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
              return false;
            }
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
          const dialog = dialogs[dialogs.length - 1];
          if (!dialog) return null;

          // 只取带非空文字的切换按钮（可用 / 已连接），绝不匹配纯图标按钮
          const textToggles = Array.from(dialog.querySelectorAll('button[aria-pressed]')).filter(
            (el): el is HTMLButtonElement => {
              if (!isVis(el)) return false;
              return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().length > 0;
            },
          );
          if (textToggles.length < 2) return null;

          const btn = textToggles[idx];
          if (!btn) return null;
          const pressed = btn.getAttribute('aria-pressed') === 'true';
          if (pressed) {
            return { alreadyPressed: true, x: 0, y: 0 };
          }
          btn.scrollIntoView({ block: 'nearest' });
          const r = btn.getBoundingClientRect();
          if (doDomClick) {
            btn.click();
          }
          return {
            alreadyPressed: false,
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
          };
        },
        { idx: targetIndex, doDomClick: attempt >= 1 },
      )
      .catch(() => null);

    if (!state) {
      await sleep(0.35);
      continue;
    }
    if (state.alreadyPressed) {
      break;
    }
    if (state.x > 0 && state.y > 0) {
      await page.mouse.click(state.x, state.y).catch(() => {});
    }
    await sleep(0.5);
  }
}

/**
 * 判断某个 Google 连接器是否已处于“已连接”状态
 */
async function isMuseConnectorConnected(
  page: Page,
  spec: MuseGoogleConnectorSpec,
): Promise<boolean> {
  await switchMuseConnectorsTab(page, 'connected');
  await sleep(0.35);
  const iconRow = page
    .locator(`[role="dialog"] [data-slot="list-cell"]:has(img[src*="${spec.iconKey}"])`)
    .first();
  if ((await iconRow.count().catch(() => 0)) > 0) {
    return true;
  }

  return await page
    .evaluate(
      ({ regexSource, regexFlags }) => {
        const re = new RegExp(regexSource, regexFlags);
        const cells = Array.from(
          document.querySelectorAll('[role="dialog"] [data-slot="list-cell"]'),
        ) as HTMLElement[];
        return cells.some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && re.test(el.innerText || '');
        });
      },
      { regexSource: spec.nameRegex.source, regexFlags: spec.nameRegex.flags },
    )
    .catch(() => false);
}

/**
 * 在当前连接器列表（可用 或 已连接）定位目标连接器行并点击（支持网络异步渲染轮询等待）
 */
async function clickMuseConnectorRow(
  page: Page,
  spec: MuseGoogleConnectorSpec,
  tab: 'available' | 'connected',
): Promise<boolean> {
  await switchMuseConnectorsTab(page, tab);

  const tryLocateAndClick = async (): Promise<boolean> => {
    const byIcon = page
      .locator(`[role="dialog"] [data-slot="list-cell"]:has(img[src*="${spec.iconKey}"])`)
      .first();
    if ((await byIcon.count().catch(() => 0)) > 0) {
      await byIcon.scrollIntoViewIfNeeded().catch(() => {});
      await sleep(0.15);
      await byIcon.click();
      return true;
    }

    const cells = page.locator('[role="dialog"] [data-slot="list-cell"]');
    const total = await cells.count().catch(() => 0);
    for (let i = 0; i < total; i++) {
      const cell = cells.nth(i);
      const text = await cell.innerText().catch(() => '');
      if (spec.nameRegex.test(text)) {
        await cell.scrollIntoViewIfNeeded().catch(() => {});
        await sleep(0.15);
        await cell.click();
        return true;
      }
    }
    return false;
  };

  // 连接器列表在首次切入时通过网络异步拉取，轮询最多 8s 等待列表渲染完成
  const loadWaitMs = tab === 'available' ? 8_000 : 4_000;
  const loadDeadline = Date.now() + loadWaitMs;
  while (Date.now() < loadDeadline) {
    if (await tryLocateAndClick()) {
      return true;
    }
    await sleep(0.45);
  }

  // 若在“可用”页因小视口虚拟列表或排序尚未渲染，尝试搜索框过滤 "Google"（所有语言下品牌词均为 Google）
  if (tab === 'available') {
    const searchInput = page
      .locator('[role="dialog"] input[type="search"], [role="dialog"] [role="searchbox"]')
      .first();
    if (await searchInput.isVisible().catch(() => false)) {
      await searchInput.fill('Google').catch(() => {});
      await sleep(0.8);
      if (await tryLocateAndClick()) {
        return true;
      }
    }
  }

  return false;
}

/**
 * 在 Google OAuth 授权确认页勾选所有尚未勾选的权限复选框（包含“全选”及各细分权限项）
 */
async function checkAllGoogleOAuthScopeCheckboxes(popupPage: Page): Promise<number> {
  let checkedCount = 0;

  // 1) 原生 input[type="checkbox"]（每次点击前重新读取 checked 状态與可見性，防止点击“全选”后误取消子项或卡在隐藏元素）
  const nativeCheckboxes = popupPage.locator('input[type="checkbox"]');
  const nativeTotal = await nativeCheckboxes.count().catch(() => 0);
  for (let i = 0; i < nativeTotal; i++) {
    const cb = nativeCheckboxes.nth(i);
    const state = await cb
      .evaluate((el) => {
        const inp = el as HTMLInputElement;
        const isBoxVisible = (node: Element | null): boolean => {
          if (!node || !(node instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(node);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const label =
          inp.closest('label') || (inp.id ? document.querySelector(`label[for="${inp.id}"]`) : null);
        const container = inp.closest('[role="listitem"], li, div');
        return {
          checked: Boolean(inp.checked),
          disabled: Boolean(inp.disabled),
          visible: isBoxVisible(inp) || isBoxVisible(label) || isBoxVisible(container),
        };
      })
      .catch(() => null);
    if (!state || state.checked || state.disabled || !state.visible) continue;

    await cb.scrollIntoViewIfNeeded().catch(() => {});
    const clicked = await cb
      .click({ force: true, timeout: 2_000 })
      .then(() => true)
      .catch(async () => {
        return await cb
          .evaluate((el) => {
            const inp = el as HTMLInputElement;
            const label =
              inp.closest('label') ||
              (inp.id ? document.querySelector(`label[for="${inp.id}"]`) : null);
            if (label instanceof HTMLElement) {
              label.click();
              return true;
            }
            inp.click();
            return true;
          })
          .catch(() => false);
      });
    if (clicked) {
      checkedCount++;
      await sleep(0.25);
    }
  }

  // 2) ARIA 自定义复选框 [role="checkbox"]
  const ariaCheckboxes = popupPage.locator('[role="checkbox"]');
  const ariaTotal = await ariaCheckboxes.count().catch(() => 0);
  for (let i = 0; i < ariaTotal; i++) {
    const cb = ariaCheckboxes.nth(i);
    const ariaChecked = await cb.getAttribute('aria-checked').catch(() => null);
    const ariaDisabled = await cb.getAttribute('aria-disabled').catch(() => null);
    if (ariaChecked !== 'false' || ariaDisabled === 'true') continue;
    if (!(await cb.isVisible().catch(() => false))) continue;

    await cb.scrollIntoViewIfNeeded().catch(() => {});
    await cb.click({ force: true, timeout: 2_000 }).catch(() => {});
    checkedCount++;
    await sleep(0.25);
  }

  return checkedCount;
}

/**
 * 点击 Google OAuth 授权/确认页的“允许 / 继续 / 确定”主按钮
 * （兼容旧版 #submit_approve_access 与新版 Material 3 / Wiz OAuth 弹窗，使用真实受信任鼠标点击）
 */
async function clickGoogleOAuthApproveButton(popupPage: Page): Promise<boolean> {
  await bringPageToFrontIfAllowed(popupPage);

  // 滚动到底部，确保长权限说明页底部的允许/继续按钮激活可见
  await popupPage
    .evaluate(() => {
      const scrollers = [
        document.scrollingElement,
        document.documentElement,
        document.body,
        ...Array.from(document.querySelectorAll('c-wiz, main, div')).filter(
          (el) => (el as HTMLElement).scrollHeight > (el as HTMLElement).clientHeight + 20,
        ),
      ].filter(Boolean) as HTMLElement[];
      for (const s of scrollers) {
        try {
          s.scrollTop = s.scrollHeight;
        } catch {}
      }
    })
    .catch(() => {});

  await sleep(0.25);
  await checkAllGoogleOAuthScopeCheckboxes(popupPage);

  // 1) 经典可见的 #submit_approve_access（必须确认真实可见，防止被隐藏占位节点短路）
  const legacyApprove = popupPage.locator('#submit_approve_access').first();
  if (await legacyApprove.isVisible().catch(() => false)) {
    const enableDeadline = Date.now() + 4_500;
    while (Date.now() < enableDeadline) {
      const disabled = await legacyApprove.isDisabled().catch(() => false);
      const ariaDisabled = await legacyApprove.getAttribute('aria-disabled').catch(() => null);
      if (!disabled && ariaDisabled !== 'true') break;
      await bringPageToFrontIfAllowed(popupPage);
      await sleep(0.25);
    }
    await legacyApprove.scrollIntoViewIfNeeded().catch(() => {});
    const box = await legacyApprove.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0) {
      await popupPage.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
      return true;
    }
    const ok = await legacyApprove
      .click({ timeout: 3_000, noWaitAfter: true })
      .then(() => true)
      .catch(() => false);
    if (ok) return true;
  }

  // 2) 新版 Google Material 3 / Wiz OAuth 主按钮定位（右侧“继续 / 允许”按钮，严格排除左侧“取消 / 拒绝”与正文链接，附带零语言依赖双按钮布局兜底）
  const beforeUrl = popupPage.url();
  const targetBtn = await popupPage
    .evaluate(() => {
      const positiveRegex =
        /^(允许|允許|继续|繼續|确定|確定|同意|确认|確認|授权|授權|下一步|登录|登入|Allow|Continue|Confirm|Agree|Approve|Accept|Proceed|Next|Sign in|Autoriser|Continuer|Suivant|Permitir|Continuar|Siguiente|Aceptar|Zulassen|Weiter|Consenti|Continua|Avanti|Doorgaan|Toestaan|Dalej|Zezwól|Devam|Devam et|İzin ver|Lanjutkan|Izinkan|ดำเนินการต่อ|อนุญาต|許可|続行|次へ|허용|계속|다음|동의|Разрешить|Продолжить|Далее|Cho phép|Tiếp tục|Đồng ý)$/i;
      const negativeRegex =
        /(取消|拒绝|拒絕|返回|后退|後退|使用其他|其他账|其他帳|详情|詳情|了解|查看|隐私|隱私|条款|條款|帮助|幫助|语言|語言|Cancel|Deny|Back|Block|Decline|Refuser|Annuler|Cancelar|Rechazar|Ablehnen|Abbrechen|Annulla|Annuleren|Anuluj|İptal|Batal|ยกเลิก|キャンセル|拒否|취소|거부|Отмена|Hủy|Từ chối|Use another|Learn more|See details|Privacy|Terms|Help)/i;

      const cleanLabel = (el: HTMLElement): string => {
        const raw =
          el instanceof HTMLInputElement ? el.value : el.innerText || el.textContent || '';
        return raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
      };

      const isVisibleBtn = (el: HTMLElement): boolean => {
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width >= 24 && r.height >= 20;
      };

      const allNodes = Array.from(
        document.querySelectorAll(
          '#confirm_yes, [data-primary-action-label] button, [jsname="uRHG6"] button, button, input[type="submit"], input[type="button"], [role="button"]',
        ),
      ) as HTMLElement[];

      const matched: Array<{ el: HTMLElement; score: number }> = [];
      for (const el of allNodes) {
        if (!isVisibleBtn(el)) continue;
        // 若外层容器内部嵌套了真正的 button，优先让内层 button 参与匹配，防止点到宽容器空白处
        if (
          el.tagName.toLowerCase() !== 'button' &&
          el.querySelector('button') !== null
        ) {
          continue;
        }
        const txt = cleanLabel(el);
        if (!txt || negativeRegex.test(txt)) continue;

        const isPrimarySlot = Boolean(
          el.id === 'confirm_yes' ||
            el.closest('[data-primary-action-label]') ||
            el.closest('[jsname="uRHG6"]'),
        );
        if (positiveRegex.test(txt) || isPrimarySlot) {
          const r = el.getBoundingClientRect();
          const tagBonus = el.tagName.toLowerCase() === 'button' ? 1000 : 0;
          const slotBonus = isPrimarySlot ? 500 : 0;
          matched.push({ el, score: tagBonus + slotBonus + r.right + r.bottom * 0.1 });
        }
      }

      // 语言无关结构兜底：在 signin/oauth 确认/授权页底部并排的 [取消] [继续] 双按钮中，取第 2 个主操作按钮
      if (
        matched.length === 0 &&
        /signin\/oauth|consentsummary|confirmidentifier/i.test(window.location.pathname)
      ) {
        const pureBtns = Array.from(
          document.querySelectorAll('c-wiz button, main button, button'),
        ).filter((b): b is HTMLButtonElement => isVisibleBtn(b as HTMLElement) && b.getBoundingClientRect().width >= 60);
        for (let i = 0; i < pureBtns.length - 1; i++) {
          const r0 = pureBtns[i].getBoundingClientRect();
          const r1 = pureBtns[i + 1].getBoundingClientRect();
          if (Math.abs(r0.top - r1.top) < 16 && Math.abs(r0.height - r1.height) < 12) {
            const candidate = pureBtns[i + 1];
            const txt = cleanLabel(candidate);
            if (!negativeRegex.test(txt)) {
              matched.push({ el: candidate, score: 500 + r1.bottom });
            }
          }
        }
      }

      if (matched.length === 0) return null;
      matched.sort((a, b) => b.score - a.score);
      const best = matched[0].el;
      best.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
      const rect = best.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
    })
    .catch(() => null);

  if (!targetBtn) {
    return false;
  }

  // 使用受信任原生鼠标事件点击“继续 / 允许”（确保触发 Google Wiz / Closure jsaction）
  await popupPage.mouse.move(targetBtn.x, targetBtn.y).catch(() => {});
  await sleep(0.08);
  await popupPage.mouse.click(targetBtn.x, targetBtn.y).catch(() => {});

  await sleep(0.55);
  // 若小窗未关闭且 URL 暂未变化，补发一次 DOM 原生 click 兜底（防止后台多窗口失焦/滚动偏移）
  if (!popupPage.isClosed() && popupPage.url() === beforeUrl) {
    await popupPage
      .evaluate(() => {
        const positiveRegex =
          /^(允许|允許|继续|繼續|确定|確定|同意|确认|確認|授权|授權|下一步|登录|登入|Allow|Continue|Confirm|Agree|Approve|Accept|Proceed|Next|Sign in|Autoriser|Continuer|Suivant|Permitir|Continuar|Siguiente|Aceptar|Zulassen|Weiter|Consenti|Continua|Avanti|Doorgaan|Toestaan|Dalej|Zezwól|Devam|Devam et|İzin ver|Lanjutkan|Izinkan|ดำเนินการต่อ|อนุญาต|許可|続行|次へ|허용|계속|다음|동의|Разрешить|Продолжить|Далее|Cho phép|Tiếp tục|Đồng ý)$/i;
        const negativeRegex =
          /(取消|拒绝|拒絕|返回|后退|後退|使用其他|其他账|其他帳|详情|詳情|了解|查看|隐私|隱私|条款|條款|帮助|幫助|语言|語言|Cancel|Deny|Back|Block|Decline|Refuser|Annuler|Cancelar|Rechazar|Ablehnen|Abbrechen|Annulla|Annuleren|Anuluj|İptal|Batal|ยกเลิก|キャンセル|拒否|취소|거부|Отмена|Hủy|Từ chối|Use another|Learn more|See details|Privacy|Terms|Help)/i;
        const btns = Array.from(
          document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]'),
        ) as HTMLElement[];
        for (const el of btns) {
          const r = el.getBoundingClientRect();
          if (r.width < 24 || r.height < 20) continue;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
            continue;
          }
          const txt = (el instanceof HTMLInputElement ? el.value : el.innerText || el.textContent || '')
            .replace(/[\u200B-\u200D\uFEFF]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!txt || negativeRegex.test(txt)) continue;
          if (positiveRegex.test(txt)) {
            el.click();
            return;
          }
        }
        if (/signin\/oauth|consentsummary|confirmidentifier/i.test(window.location.pathname)) {
          const pureBtns = Array.from(
            document.querySelectorAll('c-wiz button, main button, button'),
          ).filter((b): b is HTMLButtonElement => {
            const r = b.getBoundingClientRect();
            const st = window.getComputedStyle(b);
            return (
              r.width >= 60 &&
              r.height >= 20 &&
              st.display !== 'none' &&
              st.visibility !== 'hidden' &&
              !(b as HTMLButtonElement).disabled &&
              b.getAttribute('aria-disabled') !== 'true'
            );
          });
          for (let i = 0; i < pureBtns.length - 1; i++) {
            const r0 = pureBtns[i].getBoundingClientRect();
            const r1 = pureBtns[i + 1].getBoundingClientRect();
            if (Math.abs(r0.top - r1.top) < 16) {
              pureBtns[i + 1].click();
              return;
            }
          }
        }
      })
      .catch(() => {});
  }

  return true;
}

/**
 * 完整接管 Google OAuth 独立授权小窗：选邮箱 -> (按需密码 / 二步验证 TOTP) -> 勾选全部权限并点击允许/继续 -> 等待小窗关闭
 * 支持「人工帮处理一步后自动接力完成剩余全部步骤」
 */
async function completeMuseGoogleOAuthPopup(
  popupPage: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  connectorLabel: string,
  control: HoldControl,
  callbacks?: MuseLoginCallbacks,
  grantDeviceAppPermissions?: (extraOrigins?: string[]) => Promise<void>,
): Promise<void> {
  const loginEmail = String(accountInfo.email || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
  const loginPassword = String(accountInfo.password || '');
  const loginTwoStepCode = String(accountInfo.twoFactorCode || '').trim();

  const aliasKey = normalizeGoogleEmail(loginEmail);
  const knownAliases = (
    (lowDb.get(['googleAccountAliases', aliasKey]).value() as string[] | undefined) || []
  ).filter((a) => typeof a === 'string' && a.includes('@'));
  const expectedNormalized = new Set(
    [loginEmail, ...knownAliases].map((addr) => normalizeGoogleEmail(addr)),
  );

  await popupPage.waitForLoadState('domcontentloaded', { timeout: 25_000 }).catch(() => {});
  await bringPageToFrontIfAllowed(popupPage);

  let lastStepSignature = '';
  let sameStepTicks = 0;
  let lastChooserUrl = '';
  let chooserClicksOnUrl = 0;
  const grantedPopupOrigins = new Set<string>();

  // 单步人工协助：只要用户在小窗完成了当前卡住的这一步（页面跳转或小窗关闭），立即恢复自动化接管后续步骤
  const waitManualInPopup = async (reason: string, stepUrlFragment?: string) => {
    const pausedFullUrl = popupPage.isClosed() ? '' : popupPage.url();
    const res = await holdForManualCompletion(
      popupPage,
      browser,
      loginEmail,
      reason,
      control,
      callbacks,
      async () => {
        if (popupPage.isClosed()) {
          return { completed: true };
        }
        const cur = popupPage.url();
        if (!cur || /^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(cur)) {
          return { completed: true };
        }
        const fragmentCleared = stepUrlFragment ? !cur.includes(stepUrlFragment) : false;
        const urlAdvanced = Boolean(pausedFullUrl && cur !== pausedFullUrl);
        if (fragmentCleared || urlAdvanced) {
          // 若是密码或二步验证报错页，确保确实离开了该步骤再恢复自动接管
          if (
            (stepUrlFragment === 'challenge/pwd' || stepUrlFragment === 'challenge/totp') &&
            cur.includes(stepUrlFragment)
          ) {
            return { completed: false };
          }
          const stillCaptcha = await isGoogleRecaptchaVisible(popupPage).catch(() => false);
          if (!stillCaptcha) {
            return { completed: true };
          }
        }
        return { completed: false };
      },
    );
    sameStepTicks = 0;
    return res.completed;
  };

  while (!popupPage.isClosed()) {
    if (control.isDetached()) return;
    if (
      control.isClosedManually() ||
      !isBrowserConnected(browser) ||
      (control.pid ? !isPidAlive(control.pid) : false)
    ) {
      throw new BrowserDisconnectedError('浏览器已手动关闭');
    }

    try {
      let fullUrl = '';
      try {
        fullUrl = popupPage.url();
      } catch {
        if (popupPage.isClosed()) break;
        await sleep(0.4);
        continue;
      }

      if (!fullUrl || fullUrl === 'about:blank') {
        await sleep(0.4);
        continue;
      }

      // 实时为授权弹窗涉及的域名开启「设备上的应用」权限
      try {
        const origin = new URL(fullUrl).origin;
        if (/^https?:\/\//i.test(origin) && !grantedPopupOrigins.has(origin)) {
          grantedPopupOrigins.add(origin);
          await grantDeviceAppPermissions?.([origin]);
        }
      } catch {}

      // 已经回调回 muse.ai，等待页面自动执行回调并关闭弹窗
      if (/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(fullUrl)) {
        const closeWait = Date.now() + 8_000;
        while (Date.now() < closeWait && !popupPage.isClosed()) {
          await sleep(0.3);
        }
        break;
      }

      const cleanUrl = fullUrl.split('?')[0];

      // 0) Google 登录后的跨域 Cookie 同步中间跳转页（CheckCookie / SetSID 等），静默等待自动跳完进入授权页
      if (/CheckCookie|SetSID|RotateCookies|PassiveLoginProber/i.test(cleanUrl)) {
        sameStepTicks = 0;
        await sleep(0.5);
        continue;
      }

      // 1) 人机验证或手机设备确认：绝不自动关闭或绕过，置顶弹窗提醒用户手动处理一步，完成后自动接力后续步骤
      if (await isGoogleRecaptchaVisible(popupPage).catch(() => false)) {
        await waitManualInPopup(
          `${connectorLabel} 授权触发了 Google 人机验证，请在小窗手动完成此步，后续将自动继续`,
          'recaptcha',
        );
        continue;
      }

      if (
        isGoogleDeviceVerification(fullUrl) ||
        /\/challenge\/ipp\/(?:consent|verify)|\/challenge\/iap|\/challenge\/kpe|\/challenge\/ipe/i.test(
          cleanUrl,
        )
      ) {
        const marker = cleanUrl.split('/accounts.google.')[1] || cleanUrl;
        await waitManualInPopup(
          `${connectorLabel} 授权需要 Google 手机/短信验证，请在小窗完成此步，后续将自动继续`,
          marker,
        );
        continue;
      }

      // 2) 自动跳过可选恢复邮箱/通行密钥推销提示
      if (await dismissGoogleOptionalPrompt(popupPage).catch(() => false)) {
        sameStepTicks = 0;
        await sleep(0.6);
        continue;
      }

      // 预检测当前页面是否已处于「取消 + 继续/允许」OAuth 确认/授权页（兼容 /signin/oauth/v3/consent 等路径）
      const isOAuthConsentOrConfirmUrl =
        /signin\/oauth\/(?:v\d+\/)?(?:id|consent|warning|legacy)|consentsummary|confirmidentifier|speedbump|approval/i.test(
          cleanUrl,
        );
      const hasConsentActionPair = await popupPage
        .evaluate(() => {
          const posRe =
            /^(允许|允許|继续|繼續|确定|確定|同意|确认|確認|授权|授權|Allow|Continue|Confirm|Agree|Approve|Accept|Proceed|Autoriser|Continuer|Permitir|Continuar|Aceptar|Zulassen|Weiter|Consenti|Continua|Doorgaan|Toestaan|Dalej|Zezwól|Devam|Devam et|İzin ver|Lanjutkan|Izinkan|ดำเนินการต่อ|อนุญาต|許可|続行|허용|계속|동의|Разрешить|Продолжить|Cho phép|Tiếp tục|Đồng ý)$/i;
          const negRe =
            /^(取消|拒绝|拒絕|Cancel|Deny|Decline|Refuser|Annuler|Cancelar|Rechazar|Ablehnen|Abbrechen|Annulla|Annuleren|Anuluj|İptal|Batal|ยกเลิก|キャンセル|拒否|취소|거부|Отмена|Hủy|Từ chối)$/i;
          const btns = Array.from(
            document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]'),
          ) as HTMLElement[];
          let hasPos = false;
          let hasNeg = false;
          for (const el of btns) {
            const r = el.getBoundingClientRect();
            if (r.width < 24 || r.height < 20) continue;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            const txt = (el instanceof HTMLInputElement ? el.value : el.innerText || el.textContent || '')
              .replace(/[\u200B-\u200D\uFEFF]/g, '')
              .replace(/\s+/g, ' ')
              .trim();
            if (posRe.test(txt)) hasPos = true;
            if (negRe.test(txt)) hasNeg = true;
          }
          return hasPos && hasNeg;
        })
        .catch(() => false);

      // 3) 账号选择页（選擇帳戶 / Choose an account / oauthchooseaccount / accountchooser）
      if (cleanUrl !== lastChooserUrl) {
        lastChooserUrl = cleanUrl;
        chooserClicksOnUrl = 0;
      }

      const isChooserUrl = /accountchooser|oauthchooseaccount|signin\/(?:v2\/|v3\/)?chooser/i.test(
        cleanUrl,
      );
      const hasChooserListDom =
        !isOAuthConsentOrConfirmUrl &&
        !hasConsentActionPair &&
        (await popupPage
          .locator(
            'li [data-identifier], li [data-email], [role="link"][data-identifier], [role="button"][data-identifier]',
          )
          .first()
          .isVisible()
          .catch(() => false));

      const isChooserPage =
        !isOAuthConsentOrConfirmUrl &&
        !hasConsentActionPair &&
        chooserClicksOnUrl < 3 &&
        (isChooserUrl || hasChooserListDom);

      if (isChooserPage) {
        const alsoDomClick = chooserClicksOnUrl >= 1;
        const chooserTarget = await popupPage
          .evaluate(
            ({ expectedList, doDomClick }) => {
              const isVis = (el: Element | null): el is HTMLElement => {
                if (!el || !(el instanceof HTMLElement)) return false;
                const st = window.getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
                  return false;
                }
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              };
              const normalize = (value: string) => {
                const [local = '', domain = ''] = value.trim().toLowerCase().split('@');
                if (domain === 'gmail.com' || domain === 'googlemail.com') {
                  return `${local.split('+')[0].replace(/\./g, '')}@gmail.com`;
                }
                return `${local}@${domain}`;
              };
              const expected = new Set(expectedList);

              // 去重获取每个独立的账号条目
              const rawItems = Array.from(
                document.querySelectorAll(
                  'li [data-identifier], li [data-email], [role="link"][data-identifier], [role="button"][data-identifier], [data-identifier], [data-email]',
                ),
              ).filter(isVis);
              const seenAddrs = new Set<string>();
              const items: HTMLElement[] = [];
              for (const node of rawItems) {
                const addr = (
                  node.getAttribute('data-identifier') ||
                  node.getAttribute('data-email') ||
                  ''
                )
                  .trim()
                  .toLowerCase();
                if (!addr || seenAddrs.has(addr)) continue;
                seenAddrs.add(addr);
                items.push(node);
              }

              const pickPoint = (el: HTMLElement, action: string) => {
                const clickable =
                  (el.closest('li [role="link"], [role="link"], [role="button"], li') as HTMLElement | null) ||
                  el;
                clickable.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
                const r = clickable.getBoundingClientRect();
                if (doDomClick) {
                  clickable.click();
                }
                return {
                  action,
                  x: r.left + r.width / 2,
                  y: r.top + r.height / 2,
                };
              };

              for (const item of items) {
                const addr =
                  item.getAttribute('data-identifier') || item.getAttribute('data-email') || '';
                if (addr && expected.has(normalize(addr))) {
                  return pickPoint(item, 'clicked_matching_account');
                }
              }

              // 关键：独立浏览器配置内若只有唯一已登录 Google 账号（如主副别名），优先直接选该已登录账号，避免误点“使用其他账号”重走二步验证！
              if (items.length === 1) {
                return pickPoint(items[0], 'clicked_sole_account');
              }

              // 多账号且均不匹配、或无已登录账号时，点击“使用其他账号”
              const otherBtn = document.querySelector(
                '[jsname="rwl3qc"], li [role="link"]:not([data-identifier])',
              );
              if (isVis(otherBtn)) {
                return pickPoint(otherBtn, 'clicked_use_another');
              }
              return null;
            },
            { expectedList: Array.from(expectedNormalized), doDomClick: alsoDomClick },
          )
          .catch(() => null);

        if (chooserTarget) {
          chooserClicksOnUrl++;
          await bringPageToFrontIfAllowed(popupPage);
          if (chooserTarget.x > 0 && chooserTarget.y > 0) {
            await popupPage.mouse.click(chooserTarget.x, chooserTarget.y).catch(() => {});
          }
          sameStepTicks = 0;
          await sleep(1.2);
          continue;
        }
      }

      // 4) 邮箱输入页 (signin/identifier)
      const emailInput = popupPage.locator('#identifierId, input[name="identifier"]').first();
      if (await emailInput.isVisible().catch(() => false)) {
        await emailInput.fill(loginEmail, { timeout: 3_000 }).catch(() => {});
        const nextBtn = popupPage.locator('#identifierNext').first();
        await submitGoogleLoginStep(popupPage, nextBtn, emailInput, 'identifier').catch(() => {});
        sameStepTicks = 0;
        await sleep(1);
        continue;
      }

      // 5) 密码输入页 (challenge/pwd)
      const pwdInput = popupPage.locator('input[type="password"], input[name="Passwd"]').first();
      if (cleanUrl.includes('challenge/pwd') || (await pwdInput.isVisible().catch(() => false))) {
        const invalidPwd = await popupPage
          .locator('input[type="password"][aria-invalid="true"], input[name="Passwd"][aria-invalid="true"]')
          .first()
          .isVisible()
          .catch(() => false);
        if (invalidPwd || !loginPassword) {
          await waitManualInPopup(
            !loginPassword
              ? `${connectorLabel} 授权需要输入 Google 密码，但该账号未填写密码，请在小窗输入后自动继续`
              : `${connectorLabel} 授权时 Google 提示密码不正确，请在小窗输入正确密码后自动继续`,
            'challenge/pwd',
          );
          continue;
        }

        if (await pwdInput.isVisible().catch(() => false)) {
          await pwdInput.fill(loginPassword, { timeout: 3_000 }).catch(() => {});
          const pwdNext = popupPage.locator('#passwordNext').first();
          await submitGoogleLoginStep(popupPage, pwdNext, pwdInput, 'challenge/pwd').catch(() => {});
          sameStepTicks = 0;
          await sleep(1.2);
          continue;
        }
      }

      // 6) Passkey 通行密钥拦截页 -> 切换其他验证方式
      if (cleanUrl.includes('challenge/pk')) {
        const switched = await popupPage
          .evaluate(() => {
            const re =
              /Try another way|其他登录方式|其他登入方式|其他驗證方式|試試其他方法|다른 방법 시도|別の方法を試す/i;
            const els = Array.from(
              document.querySelectorAll('button, [role="button"], span[jsname]'),
            ) as HTMLElement[];
            const hit = els.find((e) => {
              const r = e.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && re.test(e.innerText || '');
            });
            if (hit) {
              const clickable = (hit.closest('button, [role="button"]') as HTMLElement | null) || hit;
              clickable.click();
              return true;
            }
            return false;
          })
          .catch(() => false);
        if (switched) {
          sameStepTicks = 0;
          await sleep(1);
          continue;
        }
      }

      // 7) 二步验证方式选择页 (challenge/selection)
      if (cleanUrl.includes('challenge/selection')) {
        const authOption = popupPage
          .locator(
            '[data-challengetype="6"], [role="link"]:has-text("Authenticator"), [role="link"]:has-text("验证器"), [role="link"]:has-text("驗證器")',
          )
          .first();
        if (await authOption.isVisible().catch(() => false)) {
          await authOption.click({ timeout: 3_000 }).catch(() => {});
          sameStepTicks = 0;
          await sleep(1);
          continue;
        }
        await waitManualInPopup(
          `${connectorLabel} 授权需要选择二步验证方式，请在小窗选择一步，后续将自动继续`,
          'challenge/selection',
        );
        continue;
      }

      // 8) TOTP 二步验证码输入页（全部带短超时与异常捕获，轮询等待跨域重定向完成，绝不阻塞 30s 抛错！）
      if (cleanUrl.includes('challenge/totp')) {
        if (!loginTwoStepCode) {
          await waitManualInPopup(
            `${connectorLabel} 授权要求输入二步验证码，但账号未配置 2FA 密钥，请在小窗手动输入后自动继续`,
            'challenge/totp',
          );
          continue;
        }

        const totpInput = popupPage
          .locator('input#totpPin, input[name="totpPin"], input[type="tel"]')
          .first();
        if (await totpInput.isVisible().catch(() => false)) {
          let passedTotp = false;
          for (let attempt = 0; attempt < 2 && !passedTotp && !popupPage.isClosed(); attempt++) {
            if (!popupPage.url().includes('challenge/totp')) {
              passedTotp = true;
              break;
            }
            const code = totp(loginTwoStepCode.replace(/\s+/g, ''));
            const filled = await totpInput
              .fill(code, { timeout: 3_000 })
              .then(() => true)
              .catch(() => false);
            if (!filled) {
              if (popupPage.isClosed() || !popupPage.url().includes('challenge/totp')) {
                passedTotp = true;
              }
              break;
            }

            const totpNext = popupPage.locator('#totpNext').first();
            if (await totpNext.isVisible().catch(() => false)) {
              await totpNext.click({ timeout: 2_500, noWaitAfter: true }).catch(() => {});
            } else {
              await totpInput.press('Enter', { timeout: 2_500, noWaitAfter: true }).catch(() => {});
            }

            // Google 提交 2FA 后会经历 SetSID / CheckCookie 跳转，代理下约需 2~10s，耐心轮询等待跳转离开
            const navDeadline = Date.now() + 11_000;
            while (Date.now() < navDeadline) {
              await sleep(0.45);
              if (popupPage.isClosed() || !popupPage.url().includes('challenge/totp')) {
                passedTotp = true;
                break;
              }
              const invalidTotp = await popupPage
                .locator('input[aria-invalid="true"]')
                .first()
                .isVisible()
                .catch(() => false);
              if (invalidTotp) {
                // 若刚好卡在 30s 换码边界报错，稍等 1.5s 用新码重试一次
                await sleep(1.5);
                break;
              }
            }
          }

          if (!passedTotp && !popupPage.isClosed() && popupPage.url().includes('challenge/totp')) {
            await waitManualInPopup(
              `${connectorLabel} 的二步验证码未能自动通过，请在小窗手动完成此步，后续将自动继续`,
              'challenge/totp',
            );
          }
          sameStepTicks = 0;
          continue;
        }
      }

      // 9) Google OAuth 确认与权限授权页（包含 Material 3 “取消 / 继续”确认授权页、v3/consent、经典 #submit_approve_access）
      const isOAuthApprovalStep =
        hasConsentActionPair ||
        isOAuthConsentOrConfirmUrl ||
        /signin\/oauth|\/o\/oauth2|consentsummary|confirmidentifier|speedbump|approval/i.test(
          cleanUrl,
        ) ||
        (await popupPage
          .locator('#submit_approve_access, #confirm_yes')
          .first()
          .isVisible()
          .catch(() => false));

      if (isOAuthApprovalStep) {
        const clickedApprove = await clickGoogleOAuthApproveButton(popupPage);
        if (clickedApprove) {
          sameStepTicks = 0;
          await sleep(1.3);
          continue;
        }
      }

      // 10) 兜底防卡死检测：同一未知步骤停留超过 ~15s 时提醒人工在小窗点一步，完成后自动继续后续授权与关联
      if (cleanUrl === lastStepSignature) {
        sameStepTicks++;
        if (sameStepTicks >= 15) {
          await waitManualInPopup(
            `${connectorLabel} 的 Google 授权小窗需要人工处理一步，完成后将自动继续剩余操作`,
          );
          continue;
        }
      } else {
        lastStepSignature = cleanUrl;
        sameStepTicks = 0;
      }
    } catch (stepErr) {
      if (stepErr instanceof BrowserDisconnectedError) throw stepErr;
      if (!isBrowserConnected(browser)) {
        throw new BrowserDisconnectedError('浏览器已手动关闭');
      }
    }

    await sleep(0.9);
  }
}

/**
 * 在单个连接器的 Muse 权限详情页内，等待“正在更新权限…”完成并将所有权限项统一设为第 0 项（“允许 / Allow”）
 */
async function enableAllMuseConnectorPermissions(
  page: Page,
  connectorLabel: string,
): Promise<void> {
  const triggerSelector = '[role="dialog"] button[data-slot="dropdown-menu-trigger"]';
  await page.locator(triggerSelector).first().waitFor({ state: 'visible', timeout: 12_000 });

  const waitTriggersEnabled = async (timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const busy = await page
        .evaluate((sel) => {
          const menuOpen = document.querySelector('[role="menu"]') !== null;
          const triggers = Array.from(document.querySelectorAll(sel)) as HTMLButtonElement[];
          const anyDisabled = triggers.some(
            (b) => b.disabled || b.getAttribute('aria-disabled') === 'true',
          );
          return menuOpen || anyDisabled || triggers.length === 0;
        }, triggerSelector)
        .catch(() => false);
      if (!busy) return;
      await sleep(0.25);
    }
  };

  const normalizeLabel = (s: string) => s.replace(/\s+/g, ' ').trim();
  let allowLabel = '';

  await waitTriggersEnabled();

  // 先打开第 0 个权限下拉菜单，动态读取当前界面语言下的第 0 项文本（固定为“允许 / Allow”），零硬编码兼容任意语言
  const firstTrigger = page.locator(triggerSelector).first();
  await firstTrigger.scrollIntoViewIfNeeded().catch(() => {});
  await firstTrigger.click();

  const firstMenuItem = page
    .locator('[role="menu"] [role="menuitem"][data-slot="dropdown-menu-item"], [role="menu"] [role="menuitem"]')
    .first();
  await firstMenuItem.waitFor({ state: 'visible', timeout: 5_000 });
  allowLabel = normalizeLabel(await firstMenuItem.innerText().catch(() => ''));
  await firstMenuItem.click();
  await sleep(0.3);
  await waitTriggersEnabled();

  // 遍历并开启所有非“允许”的权限项（例如默认处于“请求 / Ask”的共享文件读写权限），执行两轮核验确保无遗漏
  for (let pass = 0; pass < 2; pass++) {
    const count = await page.locator(triggerSelector).count().catch(() => 0);
    let changedInPass = 0;

    for (let i = 0; i < count; i++) {
      await waitTriggersEnabled();
      const trigger = page.locator(triggerSelector).nth(i);
      const curText = normalizeLabel(await trigger.innerText().catch(() => ''));
      if (allowLabel && curText === allowLabel) {
        continue;
      }

      await trigger
        .evaluate((el) => {
          el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        })
        .catch(() => {});
      await sleep(0.2);
      await trigger.click();

      const allowOption = page
        .locator(
          '[role="menu"] [role="menuitem"][data-slot="dropdown-menu-item"], [role="menu"] [role="menuitem"]',
        )
        .first();
      const menuVisible = await allowOption
        .waitFor({ state: 'visible', timeout: 5_000 })
        .then(() => true)
        .catch(() => false);

      if (!menuVisible) {
        throw new Error(`${connectorLabel} 第 ${i + 1} 项权限下拉菜单未能展开`);
      }

      if (!allowLabel) {
        allowLabel = normalizeLabel(await allowOption.innerText().catch(() => ''));
      }
      await allowOption.click();
      changedInPass++;
      await sleep(0.35);
      await waitTriggersEnabled();
    }

    if (changedInPass === 0) break;
  }

  // 返回连接器列表
  await clickMuseConnectorDetailBackIfPresent(page);
}

/**
 * 关联单个 Google 连接器（云端硬盘 / 谷歌表格 / 谷歌文档）并开启其全部权限
 */
async function connectAndAuthorizeSingleMuseConnector(
  musePage: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  spec: MuseGoogleConnectorSpec,
  control: HoldControl,
  callbacks?: MuseLoginCallbacks,
  grantDeviceAppPermissions?: (extraOrigins?: string[]) => Promise<void>,
): Promise<void> {
  // 在关联云端硬盘 / 谷歌表格 / 谷歌文档前主动开启「设备上的应用」权限，解除自动禁止
  await grantDeviceAppPermissions?.();

  const alreadyConnected = await isMuseConnectorConnected(musePage, spec);

  if (alreadyConnected) {
    // 已连接时仍进入详情页核验并开启全部“允许”权限
    const openedDetail = await clickMuseConnectorRow(musePage, spec, 'connected');
    if (!openedDetail) {
      throw new Error(`未能在“已连接”列表中打开 ${spec.label} 权限详情`);
    }
    await enableAllMuseConnectorPermissions(musePage, spec.label);
    return;
  }

  // 未连接：切回“可用”列表点击目标连接器行
  const clickedAvailableRow = await clickMuseConnectorRow(musePage, spec, 'available');
  if (!clickedAvailableRow) {
    throw new Error(`在 Muse 连接器“可用”列表中未找到 ${spec.label}`);
  }

  // 等待二级同意弹窗中的“连接”按钮渲染并解除初始短暂 disabled 状态
  const connectBtn = musePage
    .locator('button[data-pel-click="connector_consent_connect_click"]')
    .first();
  await connectBtn.waitFor({ state: 'visible', timeout: 10_000 });

  const enableDeadline = Date.now() + 10_000;
  while (Date.now() < enableDeadline) {
    const isDisabled = await connectBtn.isDisabled().catch(() => true);
    if (!isDisabled) break;
    await sleep(0.25);
  }
  if (await connectBtn.isDisabled().catch(() => true)) {
    throw new Error(`${spec.label} 弹窗中的“连接”按钮一直处于禁用状态，请检查网络`);
  }

  const context: BrowserContext | undefined = browser.contexts()[0];
  if (!context) {
    throw new Error('未获取到浏览器上下文');
  }

  const existingPages = new Set(context.pages());
  let popupPage: Page | null = null;

  for (let clickAttempt = 0; clickAttempt < 2 && !popupPage; clickAttempt++) {
    const waitTimeout = clickAttempt === 0 ? 5_500 : 10_000;
    const popupPromise = context.waitForEvent('page', { timeout: waitTimeout }).catch(() => null);

    await bringPageToFrontIfAllowed(musePage);
    if (clickAttempt === 0) {
      await connectBtn.click().catch(() => {});
    } else if (await connectBtn.isVisible().catch(() => false)) {
      await connectBtn.click({ force: true }).catch(() => {});
    }

    popupPage = await popupPromise;
    if (!popupPage) {
      for (const p of context.pages()) {
        if (!existingPages.has(p) && !p.isClosed()) {
          popupPage = p;
          break;
        }
      }
    }
    if (!popupPage) {
      for (const p of context.pages()) {
        if (p !== musePage && !p.isClosed() && /accounts\.google\.com/i.test(p.url())) {
          popupPage = p;
          break;
        }
      }
    }
  }

  if (!popupPage) {
    throw new Error(`点击 ${spec.label}“连接”后未检测到 Google 授权小窗弹出，请检查是否被拦截`);
  }

  // 完成 Google OAuth 小窗登录/二步验证/允许授权
  await completeMuseGoogleOAuthPopup(
    popupPage,
    browser,
    accountInfo,
    spec.label,
    control,
    callbacks,
    grantDeviceAppPermissions,
  );

  // 小窗关闭后等待 Muse 刷新连接状态（有时直接进入权限详情页，有时回到列表）
  await bringPageToFrontIfAllowed(musePage);
  const postAuthDeadline = Date.now() + 15_000;
  let directlyInDetail = false;
  let verifiedConnected = false;

  while (Date.now() < postAuthDeadline) {
    if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
    const hasTriggers = await musePage
      .locator('[role="dialog"] button[data-slot="dropdown-menu-trigger"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (hasTriggers) {
      directlyInDetail = true;
      verifiedConnected = true;
      break;
    }

    const consentStillOpen = await musePage
      .locator('button[data-pel-click="connector_consent_connect_click"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (!consentStillOpen) {
      if (await isMuseConnectorConnected(musePage, spec).catch(() => false)) {
        verifiedConnected = true;
        break;
      }
    }
    await sleep(0.8);
  }

  if (!verifiedConnected) {
    // 若二级弹窗仍未自动收起，再核验一次“已连接”列表
    verifiedConnected = await isMuseConnectorConnected(musePage, spec).catch(() => false);
  }

  if (!verifiedConnected) {
    throw new Error(`${spec.label} 的 Google 授权窗口已结束，但 Muse 仍显示未关联成功，请手动确认`);
  }

  if (!directlyInDetail) {
    const openedDetail = await clickMuseConnectorRow(musePage, spec, 'connected');
    if (!openedDetail) {
      throw new Error(`${spec.label} 已关联，但未能打开权限详情页开启全部权限`);
    }
  }

  // 开启 Muse 内部该连接器的全部细分权限（全部切为“允许”）
  await enableAllMuseConnectorPermissions(musePage, spec.label);
}

/**
 * 流程三：Muse 批量绑定关联 Google 云端硬盘、Google 表格、Google 文档，并开启所有权限（支持设置完成后保留或自动关窗）
 */
export async function loginWithMuseConnect(
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
  options?: MuseRunOptions,
): Promise<MuseBrowserSession> {
  const shouldAutoClose = options?.autoCloseAfterConnect === true;
  let closedManually = false;
  let detached = false;

  const baseSession = await attachOrLaunchMuseBrowserSession(accountInfo.email);
  const pid = baseSession.process?.pid;
  const control: HoldControl = {
    isClosedManually: () => closedManually,
    isDetached: () => detached,
    pid,
  };

  void (async () => {
    let musePage = baseSession.page;

    try {
      await baseSession.grantDeviceAppPermissions?.();
      await removeHighlightBorder(musePage).catch(() => {});
      await bringPageToFrontIfAllowed(musePage);
      if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(musePage.url())) {
        await musePage.goto(MUSE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      }
      await sleep(2);

      // 确认已经进入 Muse 聊天主界面；若未登录先提醒人工完成登录，绝不自动关窗
      let readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
      if (!readyPage) {
        const waitDeadline = Date.now() + 10_000;
        while (Date.now() < waitDeadline && !readyPage) {
          await sleep(1);
          readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
        }
      }

      if (!readyPage) {
        const loginWait = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          '当前账号尚未进入 Muse 聊天主界面，请先手动完成注册/登录后自动继续关联连接器',
          control,
          callbacks,
          async () => {
            const p = await findReadyMuseChatPage(baseSession.browser, musePage);
            return { completed: Boolean(p) };
          },
        );
        if (!loginWait.completed || closedManually || detached) {
          return;
        }
        readyPage = (await findReadyMuseChatPage(baseSession.browser, musePage)) || musePage;
      }

      musePage = readyPage;

      // 依次关联并全开权限：1. Google 云端硬盘 -> 2. Google 表格 -> 3. Google 文档
      // 支持「单步人工协助自动接力」：某一步需人工处理时，用户只需帮点一步，程序立即自动接管后续所有步骤与剩余连接器！
      for (const spec of MUSE_GOOGLE_CONNECTORS) {
        while (true) {
          if (closedManually || detached) return;
          try {
            await connectAndAuthorizeSingleMuseConnector(
              musePage,
              baseSession.browser,
              accountInfo,
              spec,
              control,
              callbacks,
              baseSession.grantDeviceAppPermissions,
            );
            break;
          } catch (specErr) {
            if (closedManually || detached) return;
            if (
              specErr instanceof BrowserDisconnectedError ||
              !isBrowserConnected(baseSession.browser)
            ) {
              throw specErr;
            }

            const ctx = baseSession.browser.contexts()[0];
            const snapshotPopupUrls = new Map<Page, string>();
            let activeOAuthPopup: Page | null = null;
            if (ctx) {
              for (const p of ctx.pages()) {
                if (p === musePage || p.isClosed()) continue;
                const u = p.url();
                snapshotPopupUrls.set(p, u);
                if (!activeOAuthPopup && /accounts\.google\.|youtube\.com/i.test(u)) {
                  activeOAuthPopup = p;
                }
              }
            }

            const wasConnectorsVisible = await isMuseConnectorsPanelVisible(musePage);
            const wasConsentBtnVisible = await musePage
              .locator('button[data-pel-click="connector_consent_connect_click"]')
              .first()
              .isVisible()
              .catch(() => false);
            const wasDetailTriggersVisible = await musePage
              .locator('[role="dialog"] button[data-slot="dropdown-menu-trigger"]')
              .first()
              .isVisible()
              .catch(() => false);

            const focusTarget =
              activeOAuthPopup && !activeOAuthPopup.isClosed() ? activeOAuthPopup : musePage;
            const errMsg = specErr instanceof Error ? specErr.message : String(specErr);
            const waitReason = `${spec.label} 需要人工协助一步（${errMsg}），处理一步后程序将自动继续后续关联`;

            const stepManualRes = await holdForManualCompletion(
              focusTarget,
              baseSession.browser,
              accountInfo.email,
              waitReason,
              control,
              callbacks,
              async () => {
                const curCtx = baseSession.browser.contexts()[0];
                if (curCtx) {
                  // 1) 用户帮忙弹出了新的 Google 授权小窗，或在已有小窗推进了一步 / 完成了小窗
                  for (const p of curCtx.pages()) {
                    if (p === musePage) continue;
                    if (!snapshotPopupUrls.has(p) && !p.isClosed()) {
                      const u = p.url();
                      if (u && u !== 'about:blank') {
                        return { completed: true };
                      }
                    }
                  }
                  for (const [oldPopup, oldUrl] of snapshotPopupUrls.entries()) {
                    if (oldPopup.isClosed()) {
                      return { completed: true };
                    }
                    const curUrl = oldPopup.url();
                    if (curUrl && curUrl !== oldUrl) {
                      return { completed: true };
                    }
                  }
                }

                // 2) 用户在 Muse 主窗口推进了一步（进入了权限详情页 / 点开了二级“连接”弹窗 / 切入了“连接器”面板 / 已关联上当前连接器）
                if (!wasDetailTriggersVisible) {
                  const nowDetail = await musePage
                    .locator('[role="dialog"] button[data-slot="dropdown-menu-trigger"]')
                    .first()
                    .isVisible()
                    .catch(() => false);
                  if (nowDetail) return { completed: true };
                }

                const nowConsent = await musePage
                  .locator('button[data-pel-click="connector_consent_connect_click"]')
                  .first()
                  .isVisible()
                  .catch(() => false);
                if (!wasConsentBtnVisible && nowConsent) {
                  return { completed: true };
                }
                if (wasConsentBtnVisible && !nowConsent) {
                  return { completed: true };
                }

                if (!wasConnectorsVisible) {
                  if (await isMuseConnectorsPanelVisible(musePage)) {
                    return { completed: true };
                  }
                }

                const connectedNow = await musePage
                  .evaluate((iconKey) => {
                    const toggles = Array.from(
                      document.querySelectorAll('[role="dialog"] button[aria-pressed]'),
                    ).filter(
                      (el) =>
                        ((el as HTMLElement).innerText || el.textContent || '').trim().length > 0,
                    );
                    if (toggles.length >= 2 && toggles[1]?.getAttribute('aria-pressed') === 'true') {
                      return Boolean(
                        document.querySelector(
                          `[role="dialog"] [data-slot="list-cell"] img[src*="${iconKey}"]`,
                        ),
                      );
                    }
                    return false;
                  }, spec.iconKey)
                  .catch(() => false);
                if (connectedNow) {
                  return { completed: true };
                }

                return { completed: false };
              },
            );

            if (!stepManualRes.completed || closedManually || detached) {
              return;
            }

            // 用户帮忙走了一步后，立即无缝接管当前停留位置并自动走完后续所有动作！
            const liveCtx = baseSession.browser.contexts()[0];
            const openGooglePopup =
              liveCtx
                ?.pages()
                .find(
                  (p) =>
                    p !== musePage &&
                    !p.isClosed() &&
                    /accounts\.google\.|youtube\.com/i.test(p.url()),
                ) || null;

            if (openGooglePopup) {
              await completeMuseGoogleOAuthPopup(
                openGooglePopup,
                baseSession.browser,
                accountInfo,
                spec.label,
                control,
                callbacks,
                baseSession.grantDeviceAppPermissions,
              );
              await sleep(1.2);
            }

            const inDetailNow = await musePage
              .locator('[role="dialog"] button[data-slot="dropdown-menu-trigger"]')
              .first()
              .isVisible()
              .catch(() => false);
            if (inDetailNow) {
              await enableAllMuseConnectorPermissions(musePage, spec.label);
              break;
            }
            // 否则下一轮 while(true) 重新执行 connectAndAuthorizeSingleMuseConnector(spec)，自动接续！
          }
        }
      }

      // 全部关联并开启所有权限后，收起设置弹窗回到干净的 Muse 聊天页，保留浏览器窗口显示
      await sleep(0.5);
      for (let i = 0; i < 2; i++) {
        const dialogVisible = await musePage
          .locator('[role="dialog"]')
          .first()
          .isVisible()
          .catch(() => false);
        if (!dialogVisible) break;
        await musePage.keyboard.press('Escape').catch(() => {});
        await sleep(0.4);
      }

      if (!closedManually && !detached) {
        recordMuseCloudLinkStatus(accountInfo.email, {
          museState: 'connected',
          museDetail: '已关联云盘/表格/文档',
          googleState: 'linked',
          googleDetail: '已授权 Muse 连接器',
        });
        detached = true;
        if (!shouldAutoClose) {
          await callbacks?.onSuccess?.('已关联云端硬盘/谷歌表格/谷歌文档并开启全部权限');
          await baseSession.detachSession();
        } else {
          await callbacks?.onSuccess?.('已关联云端硬盘/谷歌表格/谷歌文档并开启全部权限');
        }
      }
    } catch (error) {
      if (closedManually || detached) {
        return;
      }

      if (error instanceof BrowserDisconnectedError || !isBrowserConnected(baseSession.browser)) {
        await callbacks?.onError?.(new Error('浏览器已手动关闭，连接器绑定未完成'));
        return;
      }

      const reason = error instanceof Error ? error.message : String(error);

      try {
        const manualRes = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          reason,
          control,
          callbacks,
          async () => {
            // 若用户在连接器面板中手动把三个 Google 连接器全部关联完成，自动感知并完成收尾
            const connectedCells = await musePage
              .evaluate((iconKeys) => {
                const toggles = Array.from(
                  document.querySelectorAll('[role="dialog"] button[aria-pressed]'),
                ).filter(
                  (el) =>
                    ((el as HTMLElement).innerText || el.textContent || '').trim().length > 0,
                );
                if (toggles.length < 2 || toggles[1]?.getAttribute('aria-pressed') !== 'true') {
                  return 0;
                }
                let matched = 0;
                for (const key of iconKeys) {
                  if (
                    document.querySelector(
                      `[role="dialog"] [data-slot="list-cell"] img[src*="${key}"]`,
                    )
                  ) {
                    matched++;
                  }
                }
                return matched;
              }, MUSE_GOOGLE_CONNECTORS.map((c) => c.iconKey))
              .catch(() => 0);

            if (connectedCells === MUSE_GOOGLE_CONNECTORS.length) {
              return {
                completed: true,
                logMessage: '已关联云端硬盘/谷歌表格/谷歌文档（人工协助完成）',
              };
            }
            return { completed: false };
          },
        );

        if (manualRes.completed && !closedManually && !detached) {
          // 人工把三个连接器关联好后，顺手帮用户把三个连接器的内部权限也全部切为“允许”
          for (const spec of MUSE_GOOGLE_CONNECTORS) {
            try {
              const opened = await clickMuseConnectorRow(musePage, spec, 'connected');
              if (opened) {
                await enableAllMuseConnectorPermissions(musePage, spec.label);
              }
            } catch {}
          }
          await removeHighlightBorder(musePage).catch(() => {});
          detached = true;
          if (!shouldAutoClose) {
            await callbacks?.onSuccess?.(
              manualRes.logMessage || '已关联云端硬盘/谷歌表格/谷歌文档并开启全部权限',
            );
            await baseSession.detachSession();
          } else {
            await callbacks?.onSuccess?.(
              manualRes.logMessage || '已关联云端硬盘/谷歌表格/谷歌文档并开启全部权限',
            );
          }
        }
      } catch (holdErr) {
        if (!closedManually && !detached) {
          await callbacks?.onError?.(
            holdErr instanceof BrowserDisconnectedError
              ? new Error('浏览器已手动关闭')
              : (holdErr as Error),
          );
        }
      }
    }
  })();

  return {
    ...baseSession,
    detachSession: async () => {
      detached = true;
      await baseSession.detachSession();
    },
    closeBrowser: async () => {
      closedManually = true;
      await baseSession.closeBrowser();
    },
  };
}


/**
 * 模拟真人鼠标在 Muse 邀请弹窗的刮刮乐 <canvas> 上往返擦除，直到涂层消退、复制按钮激活
 */
async function scratchMuseInviteCanvas(page: Page): Promise<void> {
  const canvasLocator = page
    .locator('[data-pel-impression="invite_friends_impression"] canvas, [role="dialog"] canvas')
    .first();

  if (!(await canvasLocator.isVisible().catch(() => false))) {
    return;
  }

  await bringPageToFrontIfAllowed(page);
  await canvasLocator.scrollIntoViewIfNeeded().catch(() => {});
  await sleep(0.2);

  for (let pass = 0; pass < 2; pass++) {
    const stillVisible = await canvasLocator.isVisible().catch(() => false);
    if (!stillVisible) break;

    const box = await canvasLocator.boundingBox().catch(() => null);
    if (!box || box.width < 10 || box.height < 10) break;

    const padX = Math.min(8, Math.floor(box.width * 0.05));
    const padY = Math.min(6, Math.floor(box.height * 0.14));
    const startX = box.x + padX;
    const endX = box.x + box.width - padX;
    const startY = box.y + padY;
    const endY = box.y + box.height - padY;
    const rowStep = pass === 0 ? 6 : 4;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    try {
      // 横向“Z”字往返高密度擦除
      let goRight = true;
      for (let y = startY; y <= endY; y += rowStep) {
        if (goRight) {
          await page.mouse.move(endX, y, { steps: 7 });
        } else {
          await page.mouse.move(startX, y, { steps: 7 });
        }
        goRight = !goRight;
      }
      // 纵向交叉补刮，确保突破刮开面积阈值
      let goDown = true;
      const colStep = Math.max(18, Math.floor((endX - startX) / 10));
      for (let x = startX; x <= endX; x += colStep) {
        if (goDown) {
          await page.mouse.move(x, endY, { steps: 4 });
        } else {
          await page.mouse.move(x, startY, { steps: 4 });
        }
        goDown = !goDown;
      }
    } finally {
      await page.mouse.up().catch(() => {});
    }

    // 等待前端刮卡消退过渡动画（duration-500）及按钮解锁
    const checkDeadline = Date.now() + 2_200;
    while (Date.now() < checkDeadline) {
      const revealed = await page
        .evaluate(() => {
          const revealedSpan = document.querySelector(
            '[data-pel-impression="invite_code_revealed_impression"]',
          );
          const copyBtn = document.querySelector(
            'button[data-pel-click="invite_copy_link_click"]',
          ) as HTMLButtonElement | null;
          const canvas = document.querySelector(
            '[data-pel-impression="invite_friends_impression"] canvas',
          ) as HTMLElement | null;
          return (
            Boolean(revealedSpan) ||
            Boolean(copyBtn && !copyBtn.disabled) ||
            !canvas ||
            canvas.offsetParent === null
          );
        })
        .catch(() => false);
      if (revealed) return;
      await sleep(0.25);
    }
  }
}

interface ExtractedMuseInviteInfo {
  code: string;
  maxUses?: number;
  useCount?: number;
}

/**
 * 打开右上角“邀请”面板 -> 刮开刮刮乐 -> 提取当前账号专属邀约码
 */
async function openAndCollectMuseInviteCode(page: Page): Promise<ExtractedMuseInviteInfo> {
  // 若当前有设置等弹窗遮挡顶部导航栏，先按 Escape 收起
  for (let i = 0; i < 2; i++) {
    const anyDialog = await page
      .locator('[role="dialog"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (!anyDialog) break;
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(0.4);
  }

  let capturedCode = '';
  let capturedMaxUses: number | undefined;
  let capturedUseCount: number | undefined;
  let capturedInviteState = '';

  const onInviteResponse = async (res: any) => {
    try {
      const url = String(res.url?.() || '');
      if (!/\/api\/hatch\/invite(\?|$)/i.test(url)) return;
      if (res.status?.() !== 200) return;
      const data = await res.json();
      if (!data || typeof data !== 'object') return;
      if (typeof data.invite_state === 'string') {
        capturedInviteState = data.invite_state;
      }
      if (typeof data.code === 'string' && data.code.trim()) {
        capturedCode = data.code.trim();
      }
      if (Number.isFinite(data.max_uses) && Number(data.max_uses) > 0) {
        capturedMaxUses = Number(data.max_uses);
      }
      if (Number.isFinite(data.use_count) && Number(data.use_count) >= 0) {
        capturedUseCount = Number(data.use_count);
      } else if (Number.isFinite(data.max_uses) && Number.isFinite(data.uses_remaining)) {
        capturedUseCount = Math.max(0, Number(data.max_uses) - Number(data.uses_remaining));
      }
    } catch {
      // ignore non-json
    }
  };

  page.on('response', onInviteResponse);

  try {
    // 1) 点击聊天页右上角“邀请”按钮（语言无关）
    const invitePanelAlreadyReady = await page
      .locator('[data-pel-impression="invite_friends_ready_impression"]')
      .first()
      .isVisible()
      .catch(() => false);

    if (!invitePanelAlreadyReady) {
      const inviteBtn = page
        .locator(
          'button[data-testid="hatch-invite-friends-button"], button[data-pel-click="invite_friends_open_click"]',
        )
        .first();
      await inviteBtn.waitFor({ state: 'visible', timeout: 12_000 });
      await inviteBtn.click();
    }

    // 2) 等待邀请面板加载完骨架屏
    const readyDeadline = Date.now() + 15_000;
    let panelReady = false;
    while (Date.now() < readyDeadline) {
      const state = await page
        .evaluate(() => {
          const readyEl = document.querySelector(
            '[data-pel-impression="invite_friends_ready_impression"]',
          );
          const copyBtn = document.querySelector(
            'button[data-pel-click="invite_copy_link_click"]',
          );
          const canvas = document.querySelector(
            '[data-pel-impression="invite_friends_impression"] canvas',
          );
          return Boolean(readyEl || copyBtn || canvas);
        })
        .catch(() => false);
      if (state) {
        panelReady = true;
        break;
      }
      await sleep(0.35);
    }

    if (!panelReady && capturedInviteState && capturedInviteState !== 'ELIGIBLE') {
      throw new Error(`该账号当前暂无邀请码资格 (invite_state=${capturedInviteState})`);
    }

    // 3) 若存在未刮开的刮刮乐涂层 <canvas>，模拟鼠标往返刮开
    await scratchMuseInviteCanvas(page);

    // 4) 从揭晓后的 DOM 读取邀约码（兼容已刮开与刚刮开两种状态）
    const domCode = await page
      .evaluate(() => {
        const revealed = document.querySelector(
          '[data-pel-impression="invite_code_revealed_impression"]',
        ) as HTMLElement | null;
        if (revealed) {
          const txt = (revealed.getAttribute('title') || revealed.innerText || '').trim();
          if (txt) return txt;
        }

        const container =
          document.querySelector('[data-pel-impression="invite_friends_impression"]') ||
          document.querySelector('[role="dialog"]');
        if (!container) return '';

        const spans = Array.from(container.querySelectorAll('span[title], span')) as HTMLElement[];
        for (const sp of spans) {
          const candidate = (sp.getAttribute('title') || sp.innerText || '').trim();
          if (/^[A-Z0-9]{5,10}$/.test(candidate)) {
            return candidate;
          }
        }
        return '';
      })
      .catch(() => '');

    let finalCode = domCode || capturedCode;

    // 5) 若面板缓存未触发监听或尚未补充已用/总次数额度信息，通过同源 /api/hatch/invite 禁用缓存核验补齐
    if (!finalCode || capturedMaxUses === undefined || capturedUseCount === undefined) {
      const apiFallback = await page
        .evaluate(async (needGenerate) => {
          const resolveUseCount = (obj: any): number | undefined => {
            if (!obj || typeof obj !== 'object') return undefined;
            if (Number.isFinite(obj.use_count) && Number(obj.use_count) >= 0) {
              return Number(obj.use_count);
            }
            if (Number.isFinite(obj.max_uses) && Number.isFinite(obj.uses_remaining)) {
              return Math.max(0, Number(obj.max_uses) - Number(obj.uses_remaining));
            }
            return undefined;
          };
          try {
            const getRes = await fetch('/api/hatch/invite', {
              method: 'GET',
              credentials: 'include',
              cache: 'no-store',
            });
            const getJson = getRes.ok ? await getRes.json() : null;
            if (getJson && typeof getJson.code === 'string' && getJson.code.trim()) {
              return {
                code: getJson.code.trim(),
                maxUses: getJson.max_uses,
                useCount: resolveUseCount(getJson),
                inviteState: getJson.invite_state,
              };
            }
            if (
              needGenerate &&
              (!getJson || !getJson.invite_state || getJson.invite_state === 'ELIGIBLE')
            ) {
              const postRes = await fetch('/api/hatch/invite', {
                method: 'POST',
                credentials: 'include',
                cache: 'no-store',
              });
              const postJson = postRes.ok ? await postRes.json() : null;
              if (postJson && typeof postJson.code === 'string' && postJson.code.trim()) {
                return {
                  code: postJson.code.trim(),
                  maxUses: postJson.max_uses,
                  useCount: resolveUseCount(postJson),
                  inviteState: getJson?.invite_state || 'ELIGIBLE',
                };
              }
            }
            return {
              code: '',
              maxUses: getJson?.max_uses,
              useCount: resolveUseCount(getJson),
              inviteState: getJson?.invite_state || '',
            };
          } catch {
            return null;
          }
        }, !finalCode)
        .catch(() => null);

      if (apiFallback) {
        if (!finalCode && apiFallback.code) {
          finalCode = apiFallback.code;
        }
        if (capturedMaxUses === undefined && Number.isFinite(apiFallback.maxUses) && Number(apiFallback.maxUses) > 0) {
          capturedMaxUses = Number(apiFallback.maxUses);
        }
        if (capturedUseCount === undefined && Number.isFinite(apiFallback.useCount) && Number(apiFallback.useCount) >= 0) {
          capturedUseCount = Number(apiFallback.useCount);
        }
        if (!finalCode && apiFallback.inviteState && apiFallback.inviteState !== 'ELIGIBLE') {
          throw new Error(`该账号当前无可用邀约码 (${apiFallback.inviteState})`);
        }
      }
    }

    if (!finalCode) {
      throw new Error('未能从邀请刮刮乐卡片中提取到邀约码，请手动检查右上角“邀请”弹窗');
    }

    // 收起右上角邀请浮层，保持聊天主界面干净
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(0.3);

    return {
      code: finalCode,
      maxUses: capturedMaxUses,
      useCount: capturedUseCount,
    };
  } finally {
    page.off('response', onInviteResponse);
  }
}

/**
 * 流程四：Muse 批量刮刮乐收集邀约码（已收集自动跳过不开浏览器；刮码成功后默认自动关闭浏览器，异常卡住则保留提醒）
 */
export async function loginWithMuseCollect(
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
  options?: MuseRunOptions,
): Promise<MuseBrowserSession> {
  const shouldAutoClose = options?.autoCloseAfterCollect !== false;

  // 若本地邀约码库已经收集过该账号且未勾选强制重跑，直接秒跳过（不启动也不影响现有浏览器）
  if (!options?.forceReCollect) {
    const existing = findCollectedMuseInviteByEmail(accountInfo.email);
    if (existing) {
      const skippedSession: MuseBrowserSession = {
        browser: undefined as unknown as Browser,
        page: undefined as unknown as Page,
        port: 0,
        profilePath: getStableProfilePath(accountInfo.email),
        process: undefined as unknown as ChildProcess,
        closeBrowser: async () => {},
        detachSession: async () => {},
        skippedWithoutLaunch: true,
      };
      void (async () => {
        await callbacks?.onSuccess?.(
          `该账号已收集过邀约码 (${existing.code})，已自动跳过`,
        );
      })();
      return skippedSession;
    }
  }

  let closedManually = false;
  let detached = false;

  const baseSession = await attachOrLaunchMuseBrowserSession(accountInfo.email);
  const pid = baseSession.process?.pid;
  const control: HoldControl = {
    isClosedManually: () => closedManually,
    isDetached: () => detached,
    pid,
  };

  void (async () => {
    let musePage = baseSession.page;

    try {
      await baseSession.grantDeviceAppPermissions?.();
      await removeHighlightBorder(musePage).catch(() => {});
      await bringPageToFrontIfAllowed(musePage);
      if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(musePage.url())) {
        await musePage.goto(MUSE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      }
      await sleep(2);

      let readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
      if (!readyPage) {
        const waitDeadline = Date.now() + 10_000;
        while (Date.now() < waitDeadline && !readyPage) {
          await sleep(1);
          readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
        }
      }

      if (!readyPage) {
        const loginWait = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          '当前账号尚未进入 Muse 聊天主界面，请先手动完成注册/登录后自动收集邀约码',
          control,
          callbacks,
          async () => {
            const p = await findReadyMuseChatPage(baseSession.browser, musePage);
            return { completed: Boolean(p) };
          },
        );
        if (!loginWait.completed || closedManually || detached) {
          return;
        }
        readyPage = (await findReadyMuseChatPage(baseSession.browser, musePage)) || musePage;
      }

      musePage = readyPage;

      const extracted = await openAndCollectMuseInviteCode(musePage);
      recordCollectedMuseInviteCode({
        email: accountInfo.email,
        code: extracted.code,
        maxUses: extracted.maxUses,
        useCount: extracted.useCount,
      });

      if (!closedManually && !detached) {
        detached = true;
        if (!shouldAutoClose) {
          await callbacks?.onSuccess?.(`已收集邀约码: ${extracted.code}`);
          await baseSession.detachSession();
        } else {
          // 保持 CDP 连接供 onSuccess 优雅关闭当前 Chrome 窗口
          await callbacks?.onSuccess?.(`已收集邀约码: ${extracted.code}`);
        }
      }
    } catch (error) {
      if (closedManually || detached) {
        return;
      }

      if (error instanceof BrowserDisconnectedError || !isBrowserConnected(baseSession.browser)) {
        await callbacks?.onError?.(new Error('浏览器已手动关闭，邀约码收集未完成'));
        return;
      }

      const reason = error instanceof Error ? error.message : String(error);

      try {
        const manualRes = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          reason,
          control,
          callbacks,
          async () => {
            // 若用户手动点开右上角“邀请”刮出了邀约码，自动捕获入库并结束等待
            const manualCode = await musePage
              .evaluate(() => {
                const el = document.querySelector(
                  '[data-pel-impression="invite_code_revealed_impression"]',
                ) as HTMLElement | null;
                if (!el) return '';
                return (el.getAttribute('title') || el.innerText || '').trim();
              })
              .catch(() => '');

            if (manualCode) {
              recordCollectedMuseInviteCode({
                email: accountInfo.email,
                code: manualCode,
              });
              return {
                completed: true,
                logMessage: `已收集邀约码: ${manualCode}（人工刮出）`,
              };
            }
            return { completed: false };
          },
        );

        if (manualRes.completed && !closedManually && !detached) {
          await removeHighlightBorder(musePage).catch(() => {});
          detached = true;
          if (!shouldAutoClose) {
            await callbacks?.onSuccess?.(manualRes.logMessage || '已收集邀约码');
            await baseSession.detachSession();
          } else {
            await callbacks?.onSuccess?.(manualRes.logMessage || '已收集邀约码');
          }
        }
      } catch (holdErr) {
        if (!closedManually && !detached) {
          await callbacks?.onError?.(
            holdErr instanceof BrowserDisconnectedError
              ? new Error('浏览器已手动关闭')
              : (holdErr as Error),
          );
        }
      }
    }
  })();

  return {
    ...baseSession,
    detachSession: async () => {
      detached = true;
      await baseSession.detachSession();
    },
    closeBrowser: async () => {
      closedManually = true;
      await baseSession.closeBrowser();
    },
  };
}

const GOOGLE_CONNECTIONS_URL = 'https://myaccount.google.com/connections?hl=en';

/**
 * 在 Muse 单个连接器权限详情页中，滚动到底部点击红色「断开 / Disconnect」按钮（严格避开「重置 / Reset」），
 * 并自动确认可能弹出的二次确认弹窗。兼容所有语言 + 零语言结构兜底。
 */
async function clickMuseConnectorDisconnectInDetail(musePage: Page): Promise<boolean> {
  // 先把详情页右侧可滚动容器滚到底部，确保「断开」卡片进入视口
  await musePage
    .evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const dialog = dialogs[dialogs.length - 1];
      if (!dialog) return;
      const scrollers = [
        dialog,
        ...Array.from(dialog.querySelectorAll('div, section, main')),
      ].filter((el) => {
        const h = el as HTMLElement;
        return h.scrollHeight > h.clientHeight + 20 && h.clientWidth > 200;
      }) as HTMLElement[];
      for (const s of scrollers) {
        try {
          s.scrollTop = s.scrollHeight;
        } catch {}
      }
    })
    .catch(() => {});

  await sleep(0.35);

  const pt = await musePage
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 16 && r.height > 14;
      };

      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
      const dialog = dialogs[dialogs.length - 1];
      if (!dialog) return null;

      const dRect = dialog.getBoundingClientRect();
      // 仅检查右侧详情区域（排除左侧设置导航栏，例如最底部的「退出 / Log out」）
      const minRightPaneLeft = dRect.left + Math.min(200, dRect.width * 0.25);

      const disconnectRe =
        /^(断开|斷開|断开连接|斷開連接|取消关联|取消關聯|取消连接|Disconnect|Unlink|Remove connection|Déconnecter|Desconectar|Trennen|Disconnetti|Verbinding verbreken|Rozłącz|Bağlantıyı kes|Putuskan|ยกเลิกการเชื่อมต่อ|切断|接続解除|接続を解除|연결 해제|Отключить|Ngắt kết nối|قطع الاتصال|डिस्कनेक्ट)$/i;
      const resetRe =
        /^(重置|重設|恢复默认|Reset|Réinitialiser|Restablecer|Zurücksetzen|Ripristina|Opnieuw instellen|Resetuj|Sıfırla|Atur ulang|รีเซ็ต|リセット|재설정|Сбросить|Đặt lại)$/i;

      const cleanText = (el: HTMLElement) =>
        (el.innerText || el.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();

      const isRedColor = (el: HTMLElement): boolean => {
        const cls = String(el.className || '');
        if (/destructive|text-red|danger/i.test(cls)) return true;
        const parseRgb = (c: string) => {
          const m = c.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (!m) return false;
          const r = Number(m[1]);
          const g = Number(m[2]);
          const b = Number(m[3]);
          return r >= 150 && g <= 105 && b <= 105;
        };
        if (parseRgb(window.getComputedStyle(el).color || '')) return true;
        const child = el.querySelector('span, p, div');
        if (child instanceof HTMLElement && parseRgb(window.getComputedStyle(child).color || '')) {
          return true;
        }
        return false;
      };

      const candidates = Array.from(
        dialog.querySelectorAll('button, [role="button"], [data-slot="list-cell"]'),
      ).filter((el): el is HTMLElement => {
        if (!isVis(el)) return false;
        const r = el.getBoundingClientRect();
        return r.left >= minRightPaneLeft - 10;
      });

      // 1) 多语言精准文本匹配（排除重置）
      const exactHits = candidates.filter((el) => {
        const txt = cleanText(el);
        return txt.length > 0 && disconnectRe.test(txt) && !resetRe.test(txt);
      });
      if (exactHits.length > 0) {
        exactHits.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
        const target = exactHits[0];
        target.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        const r = target.getBoundingClientRect();
        return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2, method: 'text' };
      }

      // 2) 零语言结构兜底：在右侧详情页所有红色/破坏性按钮中，排除「重置」后取最底部的（即「断开」卡片）
      const redHits = candidates.filter((el) => {
        const txt = cleanText(el);
        if (!txt || resetRe.test(txt)) return false;
        return isRedColor(el);
      });
      if (redHits.length > 0) {
        redHits.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
        const target = redHits[0];
        target.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        const r = target.getBoundingClientRect();
        return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2, method: 'red_bottom' };
      }

      return null;
    })
    .catch(() => null);

  if (!pt) return false;

  await musePage.mouse.click(pt.x, pt.y).catch(() => {});
  await sleep(0.7);

  // 若弹出二次确认框（alertdialog 或第 2 个 dialog），点击确认/断开按钮
  const confirmPt = await musePage
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 16 && r.height > 14;
      };
      const alertDlgs = Array.from(document.querySelectorAll('[role="alertdialog"]')).filter(isVis);
      const allDlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
      const topModal = alertDlgs[alertDlgs.length - 1] || (allDlgs.length >= 2 ? allDlgs[allDlgs.length - 1] : null);
      if (!topModal) return null;

      const cancelRe =
        /^(取消|关闭|關閉|返回|Cancel|Close|Back|Annuler|Cancelar|Abbrechen|Annulla|キャンセル|취소|Отмена|Hủy)$/i;
      const confirmRe =
        /^(断开|斷開|断开连接|斷開連接|确认|確認|确定|確定|删除|刪除|移除|Disconnect|Confirm|Remove|Delete|Unlink|Yes|OK|Déconnecter|Desconectar|Trennen|Disconnetti|切断|연결 해제|Отключить)$/i;

      const btns = Array.from(topModal.querySelectorAll('button, [role="button"]')).filter(isVis);
      const nonCancel = btns.filter((b) => {
        const txt = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
        return txt.length > 0 && !cancelRe.test(txt);
      });
      if (nonCancel.length === 0) return null;
      const hit =
        nonCancel.find((b) => confirmRe.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim())) ||
        nonCancel.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)[0];
      const r = hit.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })
    .catch(() => null);

  if (confirmPt) {
    await musePage.mouse.click(confirmPt.x, confirmPt.y).catch(() => {});
    await sleep(0.8);
  }

  return true;
}

/**
 * 断开 Muse 设置 → 连接器 → 「已连接」下的全部 Google 相关连接器（云端硬盘 / 表格 / 文档 / Gmail / 日历等）
 */
async function disconnectAllMuseGoogleConnectors(
  musePage: Page,
  keepDialogOpen = true,
): Promise<{
  disconnected: string[];
  alreadyEmpty: boolean;
}> {
  await openMuseSettingsConnectorsPanel(musePage);
  await switchMuseConnectorsTab(musePage, 'connected');
  await sleep(0.5);

  const disconnected: string[] = [];
  const skippedKeys = new Set<string>();

  for (let round = 0; round < 10; round++) {
    if (!(await isMuseConnectorsPanelVisible(musePage))) {
      await openMuseSettingsConnectorsPanel(musePage);
    }
    await switchMuseConnectorsTab(musePage, 'connected');
    await sleep(0.45);

    const nextTarget = await musePage
      .evaluate((skippedArr: string[]) => {
        const skipped = new Set(skippedArr);
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 20;
        };
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
        const dialog = dialogs[dialogs.length - 1];
        if (!dialog) return null;

        const cells = Array.from(dialog.querySelectorAll('[data-slot="list-cell"]')).filter(isVis);
        for (const cell of cells) {
          const imgSrc = Array.from(cell.querySelectorAll('img'))
            .map((i) => i.getAttribute('src') || '')
            .join(' ');
          const text = (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim();
          const isGoogle =
            /google|gmail|drive|sheets|docs|calendar/i.test(imgSrc) ||
            /Google|Gmail|云端硬盘|雲端硬碟|谷歌/i.test(text);
          if (!isGoogle) continue;
          const idKey = `${imgSrc.slice(0, 80)}|${text.slice(0, 60)}`;
          if (skipped.has(idKey)) continue;
          cell.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
          const r = cell.getBoundingClientRect();
          return {
            idKey,
            label: text.split('\n')[0].trim().slice(0, 40) || 'Google 连接器',
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
          };
        }
        return null;
      }, Array.from(skippedKeys))
      .catch(() => null);

    if (!nextTarget) {
      break;
    }

    await musePage.mouse.click(nextTarget.x, nextTarget.y).catch(() => {});
    // 等待进入该连接器详情页（不再是连接器列表）
    const detailDeadline = Date.now() + 6_000;
    while (Date.now() < detailDeadline) {
      if (!(await isMuseConnectorsPanelVisible(musePage))) break;
      await sleep(0.25);
    }
    await sleep(0.45);

    const clickedDisconnect = await clickMuseConnectorDisconnectInDetail(musePage);
    if (!clickedDisconnect) {
      skippedKeys.add(nextTarget.idKey);
      await clickMuseConnectorDetailBackIfPresent(musePage);
      continue;
    }

    // 等待自动跳回连接器列表或手动返回
    const backDeadline = Date.now() + 6_500;
    while (Date.now() < backDeadline) {
      if (await isMuseConnectorsPanelVisible(musePage)) break;
      await sleep(0.35);
    }
    if (!(await isMuseConnectorsPanelVisible(musePage))) {
      await clickMuseConnectorDetailBackIfPresent(musePage);
    }

    disconnected.push(nextTarget.label);
    await sleep(0.5);
  }

  if (!keepDialogOpen) {
    // 关闭 Muse 设置弹窗
    for (let i = 0; i < 3; i++) {
      const dialogVisible = await musePage
        .locator('[role="dialog"]')
        .first()
        .isVisible()
        .catch(() => false);
      if (!dialogVisible) break;
      await musePage.keyboard.press('Escape').catch(() => {});
      await sleep(0.35);
    }
  } else {
    // 保持停留在「设置 → 连接器 → 已连接」界面，方便人工一眼核查已全部断开
    if (!(await isMuseConnectorsPanelVisible(musePage))) {
      await openMuseSettingsConnectorsPanel(musePage).catch(() => {});
    }
    await switchMuseConnectorsTab(musePage, 'connected').catch(() => {});
  }

  return { disconnected, alreadyEmpty: disconnected.length === 0 };
}

/**
 * 若 Muse 尚未登录，自动通过邮箱（Gmail / Outlook）接码登录并进入主界面
 */
async function ensureMuseLoggedInForDisconnect(
  musePage: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
): Promise<Page> {
  let readyPage = await findReadyMuseChatPage(browser, musePage);
  if (readyPage) return readyPage;

  const initDeadline = Date.now() + 12_000;
  let stage: MuseSignupStage = 'unknown';
  while (Date.now() < initDeadline) {
    if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
    readyPage = await findReadyMuseChatPage(browser, musePage);
    if (readyPage) return readyPage;
    stage = await detectMuseSignupStage(musePage);
    if (stage !== 'unknown') break;
    await sleep(0.7);
  }

  if (stage === 'chat') return musePage;

  if (stage === 'email' || stage === 'otp') {
    const useOutlook = isOutlookEmail(accountInfo.email);
    const context = browser.contexts()[0];
    const mailPage = (await isBackgroundLoginEnabled())
      ? await createBackgroundPage(browser, context)
      : await context.newPage();

    try {
      let gmailBaseline: any = null;
      let outlookBaseline: OutlookOtpBaseline | null = null;
      if (useOutlook) {
        outlookBaseline = await ensureOutlookReadyAndSnapshot(mailPage, browser, accountInfo);
      } else {
        gmailBaseline = await ensureGmailReadyAndSnapshot(mailPage, browser, accountInfo, callbacks);
      }

      await bringPageToFrontIfAllowed(musePage);
      const refreshedStage = await detectMuseSignupStage(musePage);
      if (refreshedStage === 'email') {
        await musePage.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await sleep(1.5);
        await submitMuseEmailStep(musePage, accountInfo.email);
      }

      const afterEmailStage = await detectMuseSignupStage(musePage);
      if (afterEmailStage === 'otp') {
        const otpCode = useOutlook
          ? await pollLatestMetaOtpFromOutlook(
              mailPage,
              musePage,
              browser,
              outlookBaseline || { baselineCodes: new Set<string>() },
              95,
            )
          : await pollLatestMetaOtpFromGmail(mailPage, musePage, browser, gmailBaseline, 95);

        await bringPageToFrontIfAllowed(musePage);
        await fillSixCharPinInput(
          musePage,
          'form input[autocomplete="one-time-code"]',
          'form [data-slot="pin-digit"]',
          otpCode,
        );
        await sleep(1.8);
        if ((await detectMuseSignupStage(musePage)) === 'otp') {
          const otpConfirmBtn = musePage
            .locator('button[data-pel-click="login_otp_confirm_click"], form button[type="submit"]')
            .first();
          if (
            (await otpConfirmBtn.isVisible().catch(() => false)) &&
            !(await otpConfirmBtn.isDisabled().catch(() => true))
          ) {
            await otpConfirmBtn.click().catch(() => {});
            await sleep(1.5);
          }
        }
      }
    } finally {
      if (!mailPage.isClosed()) {
        await mailPage.close().catch(() => {});
      }
    }
  }

  await finishMusePostOtpSteps(musePage, browser);
  return (await findReadyMuseChatPage(browser, musePage)) || musePage;
}

/**
 * 在 Google 账号「关联的应用 (myaccount.google.com/connections)」中查找「Muse」并点击「全部删除 → 确认」。
 * 通过 ?hl=en 优先强制英文渲染，同时全面支持中/英/日/韩/欧/俄/阿等多语言匹配 + 零语言结构兜底。
 */
async function revokeMuseFromGoogleAccount(
  googlePage: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
): Promise<{ removed: boolean; alreadyClean: boolean }> {
  await bringPageToFrontIfAllowed(googlePage);
  await googlePage.goto(GOOGLE_CONNECTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await sleep(1.8);

  // 若未登录 Google，自动调用已有 Google 登录流程（含 2FA），登完再回到关联的应用页
  if (/accounts\.google\.com/i.test(googlePage.url())) {
    let waitedManualGoogle = false;
    await performGoogleAccountLogin(googlePage, browser, accountInfo, {
      onWaitingForActions: () => {
        waitedManualGoogle = true;
        void callbacks?.onWaitingForActions?.('Google 登录需要人工验证，请在浏览器中完成');
      },
    });
    if (waitedManualGoogle) {
      await callbacks?.onResumed?.('Google 人工验证已通过，正在继续删除 Muse 关联...');
    }
    if (!isBrowserConnected(browser) || googlePage.isClosed()) {
      throw new BrowserDisconnectedError();
    }
    await googlePage.goto(GOOGLE_CONNECTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await sleep(2.0);
  }

  if (/accounts\.google\.com/i.test(googlePage.url())) {
    throw new Error('Google 账号需要登录验证，请手动登录后继续删除 Muse 关联');
  }

  // 等待关联的应用列表渲染完成
  const findMuseLink = async (): Promise<{ x: number; y: number } | null> =>
    googlePage
      .evaluate(() => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 40 && r.height > 20;
        };
        const clean = (el: HTMLElement) =>
          (el.innerText || el.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();

        // 1) 优先匹配链接到 /connections/overview/ 的条目
        const overviewLinks = Array.from(
          document.querySelectorAll('a[href*="/connections/overview/"], a[href*="connections/overview"]'),
        ).filter(isVis);
        let hit = overviewLinks.find((a) => /\bMuse\b/i.test(clean(a)));

        // 2) 兼容非 <a> 的列表项 / 按钮卡片
        if (!hit) {
          const items = Array.from(
            document.querySelectorAll('[role="listitem"], [role="button"], li, a'),
          ).filter(isVis);
          hit = items.find((el) => {
            const t = clean(el);
            return /^Muse(\s|$)/i.test(t) && t.length < 80;
          });
        }

        if (!hit) return null;
        hit.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        const r = hit.getBoundingClientRect();
        return { x: r.left + Math.min(r.width / 2, 120), y: r.top + r.height / 2 };
      })
      .catch(() => null);

  let musePoint: { x: number; y: number } | null = null;
  const listWaitDeadline = Date.now() + 10_000;
  while (Date.now() < listWaitDeadline) {
    musePoint = await findMuseLink();
    if (musePoint) break;
    // 检查页面是否已经渲染出搜索框或空列表提示
    const pageReady = await googlePage
      .evaluate(() => Boolean(document.querySelector('input[type="text"], input[type="search"], main, c-wiz')))
      .catch(() => false);
    if (pageReady && Date.now() > listWaitDeadline - 6_000) break;
    await sleep(0.6);
  }

  // 若首页未直接看到 Muse（可能应用较多分页/折叠），用顶部搜索框搜索 "Muse"
  if (!musePoint) {
    const searchBox = googlePage
      .locator('main input[type="text"], main input[type="search"], c-wiz input[type="text"], c-wiz input[type="search"]')
      .first();
    if (await searchBox.isVisible().catch(() => false)) {
      await searchBox.click().catch(() => {});
      await searchBox.fill('Muse').catch(() => {});
      await sleep(1.8);
      musePoint = await findMuseLink();
    }
  }

  if (!musePoint) {
    return { removed: false, alreadyClean: true };
  }

  // 点击进入 Muse 详情页（/connections/overview/...）
  await googlePage.mouse.click(musePoint.x, musePoint.y).catch(() => {});
  const detailDeadline = Date.now() + 12_000;
  while (Date.now() < detailDeadline) {
    if (/\/connections\/overview\//i.test(googlePage.url())) break;
    await sleep(0.4);
  }
  await sleep(1.4);

  // 滚动到底部，定位并点击「全部删除 / Delete all connections you have with Muse」
  await googlePage
    .evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
    })
    .catch(() => {});
  await sleep(0.4);

  const deleteAllPt = await googlePage
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 60 && r.height > 24;
      };
      const clean = (el: HTMLElement) =>
        (el.innerText || el.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();

      const deleteAllRe =
        /(全部删除|全部刪除|删除所有关联|刪除所有關聯|解除所有关联|解除所有關聯|不再与.?Muse.?分享|Delete all connections|Remove all connections|Supprimer toutes les connexions|Eliminar todas las conexiones|Alle Verbindungen löschen|Elimina tutte le connessioni|Alle verbindingen verwijderen|Usuń wszystkie połączenia|Tüm bağlantıları sil|Hapus semua koneksi|ลบการเชื่อมต่อทั้งหมด|すべての接続を削除|모든 연결 삭제|Удалить все связи|Xóa tất cả kết nối|Excluir todas as conexões|حذف كل الروابط)/i;
      const seeDetailsRe = /^(查看详情|查看詳情|See details|View details|Voir les détails|Ver detalles|Details ansehen|詳細を見る|세부정보 보기)$/i;

      const clickables = Array.from(
        document.querySelectorAll('main button, main [role="button"], main a, c-wiz button, c-wiz [role="button"]'),
      ).filter(isVis);

      // 1) 多语言精准匹配
      const textHits = clickables.filter((el) => {
        const t = clean(el);
        return t.length > 0 && deleteAllRe.test(t) && !seeDetailsRe.test(t);
      });
      if (textHits.length > 0) {
        // 优先取最内层（面积最小）的匹配按钮/卡片
        textHits.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        const target = textHits[0];
        target.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        const r = target.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }

      // 2) 零语言结构兜底：在详情页底部宽卡片按钮里排除「查看详情」与顶部返回箭头，取最底部的宽操作项（含垃圾桶图标优先）
      const wideCandidates = clickables.filter((el) => {
        const r = el.getBoundingClientRect();
        const t = clean(el);
        if (r.top < 140 || r.width < 180 || !t || seeDetailsRe.test(t)) return false;
        return true;
      });
      if (wideCandidates.length > 0) {
        wideCandidates.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
        const target = wideCandidates[0];
        target.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        const r = target.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }

      return null;
    })
    .catch(() => null);

  if (!deleteAllPt) {
    throw new Error('已进入 Google「Muse」关联详情页，但未找到「全部删除」按钮，请手动点击');
  }

  await googlePage.mouse.click(deleteAllPt.x, deleteAllPt.y).catch(() => {});

  // 等待 Google 确认弹窗出现并点击「确认 / Confirm」
  let confirmed = false;
  const dlgDeadline = Date.now() + 7_000;
  while (Date.now() < dlgDeadline) {
    await sleep(0.4);
    const confirmPt = await googlePage
      .evaluate(() => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 16;
        };
        const dlgs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(isVis);
        const dlg = dlgs[dlgs.length - 1];
        if (!dlg) return null;

        const cancelRe =
          /^(取消|关闭|關閉|Cancel|Close|Annuler|Cancelar|Abbrechen|Annulla|Annuleren|Anuluj|İptal|Batal|ยกเลิก|キャンセル|취소|Отмена|Hủy|إلغاء)$/i;
        const confirmRe =
          /^(确认|確認|确定|確定|删除|刪除|全部删除|Confirm|Delete|Remove|OK|Confirmer|Confirmar|Bestätigen|Conferma|Bevestigen|Potwierdź|Onayla|Konfirmasi|ยืนยัน|確認|확인|Подтвердить|Xác nhận|تأكيد)$/i;

        const btns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter((el): el is HTMLElement => {
          if (!isVis(el)) return false;
          const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          return t.length > 0 && !cancelRe.test(t);
        });
        if (btns.length === 0) return null;

        const hit =
          btns.find((b) => confirmRe.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim())) ||
          btns.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)[0];
        const r = hit.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })
      .catch(() => null);

    if (confirmPt) {
      await googlePage.mouse.click(confirmPt.x, confirmPt.y).catch(() => {});
      confirmed = true;
      break;
    }
  }

  if (!confirmed) {
    throw new Error('已点击「全部删除」，但未检测到 Google 确认弹窗按钮，请手动点确认');
  }

  // 等待删除完成（跳回 /connections 列表或确认弹窗消失）
  const finishDeadline = Date.now() + 10_000;
  while (Date.now() < finishDeadline) {
    await sleep(0.5);
    if (!/\/connections\/overview\//i.test(googlePage.url())) {
      return { removed: true, alreadyClean: false };
    }
    const dlgStillOpen = await googlePage
      .locator('[role="dialog"], [role="alertdialog"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (!dlgStillOpen) {
      await sleep(0.8);
      return { removed: true, alreadyClean: false };
    }
  }

  return { removed: true, alreadyClean: false };
}

/**
 * 流程五：批量删除 Muse 关联（同时断开 Muse 连接器 + 删除 Google 账号「关联的应用 → Muse → 全部删除」，
 * 未登录 Google 或 Muse 时自动登录；Muse 与 Google 两个标签页均保留不关方便人工核查）
 */
export async function loginWithMuseDisconnect(
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
  options?: MuseRunOptions,
): Promise<MuseBrowserSession> {
  const shouldAutoClose = options?.autoCloseAfterDisconnect === true;
  let closedManually = false;
  let detached = false;

  const baseSession = await attachOrLaunchMuseBrowserSession(accountInfo.email);
  const pid = baseSession.process?.pid;
  const control: HoldControl = {
    isClosedManually: () => closedManually,
    isDetached: () => detached,
    pid,
  };

  void (async () => {
    let musePage = baseSession.page;
    let googlePage: Page | null = null;

    try {
      await baseSession.grantDeviceAppPermissions?.();
      await removeHighlightBorder(musePage).catch(() => {});
      await bringPageToFrontIfAllowed(musePage);
      if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(musePage.url())) {
        await musePage.goto(MUSE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      }

      // 1) 在 Muse 标签页旁边打开 Google「关联的应用」标签页；若 Google 未登录先自动登录（含 2FA）
      const context = baseSession.browser.contexts()[0];
      googlePage = await context.newPage();
      await googlePage.goto(GOOGLE_CONNECTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(1.5);
      if (/accounts\.google\.com/i.test(googlePage.url())) {
        let waitedManualGoogle = false;
        await performGoogleAccountLogin(googlePage, baseSession.browser, accountInfo, {
          onWaitingForActions: () => {
            waitedManualGoogle = true;
            void callbacks?.onWaitingForActions?.('Google 登录需要人工验证，请在浏览器中完成');
          },
        });
        if (waitedManualGoogle) {
          await callbacks?.onResumed?.('Google 人工验证已通过，正在继续执行...');
        }
        if (!isBrowserConnected(baseSession.browser) || googlePage.isClosed()) {
          throw new BrowserDisconnectedError();
        }
        await googlePage.goto(GOOGLE_CONNECTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      }

      if (closedManually || detached) return;

      // 2) 切回 Muse 标签页：未登录则自动登录 Muse，然后断开全部已连接的 Google 连接器（并停留在「已连接」页供核查）
      await bringPageToFrontIfAllowed(musePage);
      musePage = await ensureMuseLoggedInForDisconnect(musePage, baseSession.browser, accountInfo, callbacks);
      if (closedManually || detached) return;

      const museRes = await disconnectAllMuseGoogleConnectors(musePage, true);
      const museSummary = museRes.alreadyEmpty
        ? 'Muse 无已连 Google 连接器'
        : `Muse 已断开(${museRes.disconnected.length}个)`;
      recordMuseCloudLinkStatus(accountInfo.email, {
        museState: museRes.alreadyEmpty ? 'none' : 'disconnected',
        museDetail: museSummary,
      });

      if (closedManually || detached) return;

      // 3) 切到旁边的 Google 标签页，删除「关联的应用 → Muse → 全部删除」，完成后保留该标签页不关
      const googleRes = await revokeMuseFromGoogleAccount(googlePage, baseSession.browser, accountInfo, callbacks);
      const googleSummary = googleRes.alreadyClean
        ? 'Google 已无 Muse 关联'
        : 'Google 已删除全部 Muse 关联';
      recordMuseCloudLinkStatus(accountInfo.email, {
        googleState: googleRes.alreadyClean ? 'none' : 'deleted',
        googleDetail: googleSummary,
      });

      // 确保 Google 标签页停留在 /connections 列表供人工一眼核查（不关标签页）
      if (googlePage && !googlePage.isClosed() && /\/connections\/overview\//i.test(googlePage.url())) {
        await googlePage.goto(GOOGLE_CONNECTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      }

      const finalMsg = `${museSummary} ｜ ${googleSummary}`;
      if (!closedManually && !detached) {
        detached = true;
        if (!shouldAutoClose) {
          await callbacks?.onSuccess?.(finalMsg);
          await baseSession.detachSession();
        } else {
          await callbacks?.onSuccess?.(finalMsg);
        }
      }
    } catch (error) {
      if (closedManually || detached) return;

      if (error instanceof BrowserDisconnectedError || !isBrowserConnected(baseSession.browser)) {
        await callbacks?.onError?.(new Error('浏览器已手动关闭，删除关联未完成'));
        return;
      }

      const reason = error instanceof Error ? error.message : String(error);
      const focusTarget =
        googlePage && !googlePage.isClosed() && /Google|全部删除|关联/i.test(reason) ? googlePage : musePage;

      try {
        const manualRes = await holdForManualCompletion(
          focusTarget,
          baseSession.browser,
          accountInfo.email,
          `删除 Muse 关联需人工协助：${reason}`,
          control,
          callbacks,
          async () => {
            if (googlePage && !googlePage.isClosed()) {
              const u = googlePage.url();
              if (/myaccount\.google\.com\/connections/i.test(u) && !/\/overview\//i.test(u)) {
                const stillHasMuse = await googlePage
                  .evaluate(() =>
                    Array.from(document.querySelectorAll('a[href*="/connections/overview/"]')).some((a) =>
                      /\bMuse\b/i.test(a.textContent || ''),
                    ),
                  )
                  .catch(() => true);
                if (!stillHasMuse) {
                  return { completed: true, logMessage: '已删除 Muse 关联（人工协助完成）' };
                }
              }
            }
            return { completed: false };
          },
        );

        if (manualRes.completed && !closedManually && !detached) {
          recordMuseCloudLinkStatus(accountInfo.email, {
            googleState: 'deleted',
            googleDetail: '已删除 Muse 关联（人工协助完成）',
          });
          await removeHighlightBorder(musePage).catch(() => {});
          detached = true;
          if (!shouldAutoClose) {
            await callbacks?.onSuccess?.(manualRes.logMessage || '已删除 Muse 关联');
            await baseSession.detachSession();
          } else {
            await callbacks?.onSuccess?.(manualRes.logMessage || '已删除 Muse 关联');
          }
        }
      } catch (holdErr) {
        if (!closedManually && !detached) {
          await callbacks?.onError?.(
            holdErr instanceof BrowserDisconnectedError
              ? new Error('浏览器已手动关闭')
              : (holdErr as Error),
          );
        }
      }
    }
  })();

  return {
    ...baseSession,
    detachSession: async () => {
      detached = true;
      await baseSession.detachSession();
    },
    closeBrowser: async () => {
      closedManually = true;
      await baseSession.closeBrowser();
    },
  };
}

/**
 * 流程六：Muse 设置 → 数据控制 → 批量关闭「帮助改进我们的 AI 模型」开关
 * 兼容简体中文 / 繁体中文 / 英文及常见多语言界面，含结构兜底与关闭后二次状态校验。
 */
export async function loginWithMuseDisableAiImprove(
  accountInfo: AccountInfo,
  callbacks?: MuseLoginCallbacks,
  options?: MuseRunOptions,
): Promise<MuseBrowserSession> {
  const shouldAutoClose = options?.autoCloseAfterPrivacy !== false;
  let closedManually = false;
  let detached = false;

  const baseSession = await attachOrLaunchMuseBrowserSession(accountInfo.email);
  const pid = baseSession.process?.pid;
  const control: HoldControl = {
    isClosedManually: () => closedManually,
    isDetached: () => detached,
    pid,
  };

  const inspectDataControlsSwitch = async (page: Page): Promise<{
    inDataControls: boolean;
    foundSwitch: boolean;
    isOn: boolean | null;
    x: number;
    y: number;
  }> => {
    return page
      .evaluate(() => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
        const dlg = dialogs[dialogs.length - 1];
        if (!dlg) return { inDataControls: false, foundSwitch: false, isOn: null, x: 0, y: 0 };

        const dlgRect = dlg.getBoundingClientRect();
        const rightText = Array.from(dlg.querySelectorAll('h1,h2,h3,p,span,div,button'))
          .filter((el) => {
            if (!isVis(el)) return false;
            const r = el.getBoundingClientRect();
            return r.left >= dlgRect.left + Math.min(200, dlgRect.width * 0.25);
          })
          .map((el) => (el.textContent || '').trim())
          .join(' ');

        const hasPanelSignal =
          /数据控制|資料控制|數據控制|Data controls?|帮助改进|協助改進|improve.*AI|AI\s*at\s*Meta|重置\s*Muse|Reset\s*Muse/i.test(
            rightText,
          );

        const switchCandidates = Array.from(
          dlg.querySelectorAll('[role="switch"], button[aria-checked], input[type="checkbox"], [data-slot="switch"]'),
        ).filter((el) => {
          const h = el as HTMLElement;
          const r = h.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          return r.left >= dlgRect.left + Math.min(200, dlgRect.width * 0.25);
        }) as HTMLElement[];

        const labelRegex = /帮助改进|協助改進|improve.*AI|AI\s*at\s*Meta|AI\s*模型|model|训练|訓練/i;
        let hit: HTMLElement | undefined = switchCandidates.find((el) => {
          let cur: HTMLElement | null = el.parentElement;
          for (let d = 0; d < 5 && cur && cur !== dlg; d++) {
            if (labelRegex.test(cur.innerText || cur.textContent || '')) return true;
            cur = cur.parentElement;
          }
          return false;
        });
        if (!hit && hasPanelSignal && switchCandidates.length === 1) {
          hit = switchCandidates[0];
        }

        if (!hit) {
          return { inDataControls: hasPanelSignal, foundSwitch: false, isOn: null, x: 0, y: 0 };
        }

        const readOn = (el: HTMLElement): boolean | null => {
          const aria = el.getAttribute('aria-checked');
          if (aria === 'true') return true;
          if (aria === 'false') return false;
          const ds = el.getAttribute('data-state');
          if (ds === 'checked') return true;
          if (ds === 'unchecked') return false;
          if (el instanceof HTMLInputElement && el.type === 'checkbox') return Boolean(el.checked);
          const nested = el.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
          if (nested) return Boolean(nested.checked);
          return null;
        };

        const r = hit.getBoundingClientRect();
        return {
          inDataControls: true,
          foundSwitch: true,
          isOn: readOn(hit),
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
        };
      })
      .catch(() => ({ inDataControls: false, foundSwitch: false, isOn: null, x: 0, y: 0 }));
  };

  const openDataControlsPanel = async (page: Page): Promise<void> => {
    const settingsDialog = page.locator('[role="dialog"]').first();

    for (let attempt = 0; attempt < 4; attempt++) {
      if (closedManually || detached) return;

      const cur = await inspectDataControlsSwitch(page);
      if (cur.inDataControls && cur.foundSwitch) return;

      let dlgVisible = await settingsDialog.isVisible().catch(() => false);
      if (!dlgVisible) {
        const promoClose = page
          .locator('button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]')
          .first();
        if (await promoClose.isVisible().catch(() => false)) {
          await promoClose.click().catch(() => {});
          await sleep(0.25);
        }

        const dockMoreBtn = page
          .locator('button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]')
          .first();
        await dockMoreBtn.waitFor({ state: 'visible', timeout: 12_000 });
        await dockMoreBtn.click().catch(() => {});

        const settingsMenuItem = page
          .locator('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]')
          .first();
        const menuOpened = await settingsMenuItem
          .waitFor({ state: 'visible', timeout: 2_500 })
          .then(() => true)
          .catch(() => false);
        if (!menuOpened) {
          await dockMoreBtn.click({ force: true }).catch(() => {});
          await settingsMenuItem.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
        }
        if (await settingsMenuItem.isVisible().catch(() => false)) {
          await settingsMenuItem.click().catch(() => {});
        }
        dlgVisible = await settingsDialog
          .waitFor({ state: 'visible', timeout: 6_000 })
          .then(() => true)
          .catch(() => false);
        if (!dlgVisible) {
          await sleep(0.4);
          continue;
        }
        await sleep(0.45);
      }

      const navPt = await page
        .evaluate((tryIdx: number) => {
          const isVis = (el: Element | null): el is HTMLElement => {
            if (!el || !(el instanceof HTMLElement)) return false;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
          const dlg = dialogs[dialogs.length - 1];
          if (!dlg) return null;
          const dlgRect = dlg.getBoundingClientRect();

          const leftBtns = Array.from(dlg.querySelectorAll('button')).filter((b) => {
            if (!isVis(b)) return false;
            const r = b.getBoundingClientRect();
            return r.left < dlgRect.left + Math.min(260, dlgRect.width * 0.38) && r.width > 50 && r.height >= 20 && r.height <= 48;
          }) as HTMLButtonElement[];

          const dataCtrlRegex =
            /^(数据控制|資料控制|數據控制|Data controls?|Contrôles? des données|Controles? de datos|Controlli (?:dei )?dati|Datenkontrollen?|Datensteuerung|Gegevensbeheer|データ(?:管理|コントロール)|데이터 제어|Управление данными|Kiểm soát dữ liệu|การควบคุมข้อมูล|Veri kontrolleri|Kontrola danych|Kontrol data|Controles de dados)$/i;

          let hit = leftBtns.find((b) =>
            dataCtrlRegex.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim()),
          );

          // 语言无关兜底：排除底部「退出」后，数据控制位于倒数第 4 项（通用..设备、数据控制、声音和虚拟形象、帮助与支持、法律信息）
          if (!hit) {
            const logoutRegex = /^(退出|登出|Log out|Sign out|Déconnexion|Cerrar sesión|Abmelden|Esci|ログアウト|로그아웃|Выйти)$/i;
            const navs = leftBtns.filter(
              (b) => !logoutRegex.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim()),
            );
            const offsets = [4, 3, 5, 2];
            const idx = navs.length - offsets[tryIdx % offsets.length];
            if (idx >= 0 && idx < navs.length) hit = navs[idx];
          }

          if (!hit) return null;
          hit.scrollIntoView({ block: 'nearest' });
          const r = hit.getBoundingClientRect();
          if (tryIdx >= 1) {
            try {
              hit.click();
            } catch {}
          }
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, attempt)
        .catch(() => null);

      if (navPt) {
        await page.mouse.click(navPt.x, navPt.y).catch(() => {});
      }
      await sleep(0.7);

      const after = await inspectDataControlsSwitch(page);
      if (after.inDataControls && after.foundSwitch) return;
    }

    throw new Error('未能打开 Muse「设置 → 数据控制」页面或未找到 AI 模型改进开关');
  };

  const closeSettingsDialog = async (page: Page): Promise<void> => {
    await page
      .evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const dlg = dialogs[dialogs.length - 1];
        if (!dlg) return;
        const dlgRect = dlg.getBoundingClientRect();
        const cb =
          (dlg.querySelector('button[aria-label="关闭"],button[aria-label="關閉"],button[aria-label="Close"]') as HTMLElement | null) ||
          (Array.from(dlg.querySelectorAll('button')).find((b) => {
            const r = b.getBoundingClientRect();
            return (
              Boolean(b.querySelector('svg')) &&
              !((b as HTMLElement).innerText || '').trim() &&
              r.top < dlgRect.top + 80 &&
              r.left > dlgRect.left + dlgRect.width * 0.7
            );
          }) as HTMLElement | undefined);
        if (cb) {
          try {
            cb.click();
          } catch {}
        }
      })
      .catch(() => {});
  };

  void (async () => {
    let musePage = baseSession.page;
    try {
      await baseSession.grantDeviceAppPermissions?.();
      await removeHighlightBorder(musePage).catch(() => {});
      await bringPageToFrontIfAllowed(musePage);
      if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(musePage.url())) {
        await musePage.goto(MUSE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      }
      await sleep(1.5);

      let readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
      if (!readyPage) {
        const waitDeadline = Date.now() + 10_000;
        while (Date.now() < waitDeadline && !readyPage) {
          await sleep(1);
          readyPage = await findReadyMuseChatPage(baseSession.browser, musePage);
        }
      }

      if (!readyPage) {
        const loginWait = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          '当前账号尚未进入 Muse 主界面，请先手动登录后自动继续关闭「帮助改进我们的 AI 模型」',
          control,
          callbacks,
          async () => {
            const p = await findReadyMuseChatPage(baseSession.browser, musePage);
            return { completed: Boolean(p) };
          },
        );
        if (!loginWait.completed || closedManually || detached) return;
        readyPage = (await findReadyMuseChatPage(baseSession.browser, musePage)) || musePage;
      }

      musePage = readyPage;
      await openDataControlsPanel(musePage);
      if (closedManually || detached) return;

      const before = await inspectDataControlsSwitch(musePage);
      if (!before.foundSwitch || before.isOn === null) {
        throw new Error('未识别到「帮助改进我们的 AI 模型」开关状态');
      }

      let finalLog = '「帮助改进我们的 AI 模型」原本已关闭';
      if (before.isOn === true) {
        let verifiedOff = false;
        for (let clickTry = 0; clickTry < 2 && !verifiedOff; clickTry++) {
          if (closedManually || detached) return;
          const snap = await inspectDataControlsSwitch(musePage);
          if (snap.foundSwitch && snap.isOn === false) {
            verifiedOff = true;
            break;
          }
          await musePage.mouse.click(snap.x || before.x, snap.y || before.y).catch(() => {});
          await sleep(0.6);

          // 若弹出二次确认弹窗，自动点击确认关闭按钮
          await musePage
            .evaluate(() => {
              const modals = Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (modals.length >= 2) {
                const top = modals[modals.length - 1];
                const confirmBtn = Array.from(top.querySelectorAll('button')).find((b) =>
                  /^(关闭|關閉|确认|確認|确定|確定|Turn off|Disable|Confirm|OK)$/i.test((b.innerText || '').trim()),
                ) as HTMLElement | undefined;
                if (confirmBtn) confirmBtn.click();
              }
            })
            .catch(() => {});

          for (let poll = 0; poll < 6; poll++) {
            await sleep(0.4);
            const after = await inspectDataControlsSwitch(musePage);
            if (after.foundSwitch && after.isOn === false) {
              verifiedOff = true;
              break;
            }
          }
        }

        if (!verifiedOff) {
          throw new Error('点击关闭「帮助改进我们的 AI 模型」后未检测到开关变为关闭状态');
        }
        await sleep(0.8);
        finalLog = '已关闭「帮助改进我们的 AI 模型」';
      }

      await closeSettingsDialog(musePage);
      renderLog(`[MusePrivacy] ${accountInfo.email} ${finalLog}`, 'success');
      if (!closedManually && !detached) {
        detached = true;
        if (!shouldAutoClose) {
          await callbacks?.onSuccess?.(finalLog);
          await baseSession.detachSession();
        } else {
          await callbacks?.onSuccess?.(finalLog);
        }
      }
    } catch (err) {
      if (closedManually || detached) return;
      if (err instanceof BrowserDisconnectedError || !isBrowserConnected(baseSession.browser)) {
        await callbacks?.onError?.(new Error('浏览器已手动关闭'));
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      renderLog(`[MusePrivacy] ${accountInfo.email} 需要人工协助：${errMsg}`, 'warn');
      try {
        const manualRes = await holdForManualCompletion(
          musePage,
          baseSession.browser,
          accountInfo.email,
          `关闭「帮助改进我们的 AI 模型」未自动完成（${errMsg}），请手动关闭后自动继续`,
          control,
          callbacks,
          async () => {
            const snap = await inspectDataControlsSwitch(musePage);
            if (snap.foundSwitch && snap.isOn === false) {
              return { completed: true, logMessage: '已关闭「帮助改进我们的 AI 模型」（人工协助完成）' };
            }
            return { completed: false };
          },
        );
        if (manualRes.completed && !closedManually && !detached) {
          await closeSettingsDialog(musePage);
          await removeHighlightBorder(musePage).catch(() => {});
          detached = true;
          if (!shouldAutoClose) {
            await callbacks?.onSuccess?.(manualRes.logMessage || '已关闭「帮助改进我们的 AI 模型」');
            await baseSession.detachSession();
          } else {
            await callbacks?.onSuccess?.(manualRes.logMessage || '已关闭「帮助改进我们的 AI 模型」');
          }
        }
      } catch (holdErr) {
        if (!closedManually && !detached) {
          await callbacks?.onError?.(
            holdErr instanceof BrowserDisconnectedError ? new Error('浏览器已手动关闭') : (holdErr as Error),
          );
        }
      }
    }
  })();

  return {
    ...baseSession,
    detachSession: async () => {
      detached = true;
      await baseSession.detachSession();
    },
    closeBrowser: async () => {
      closedManually = true;
      await baseSession.closeBrowser();
    },
  };
}
