import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import totp from 'totp-generator';
import type { Browser, Page } from 'playwright-core';
import { db } from '@main/db/DBServer';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import { renderLog } from '@main/helpers/LogsHelper';
import {
  AccountInfo,
  BrowserDisconnectedError,
  BrowserSession,
  LoginCallbacks,
  addHighlightBorder,
  isBrowserConnected,
  launchBrowserSession,
  removeHighlightBorder,
  sleep,
} from './LoginCommon';
import { performGoogleAccountLogin } from './LoginWithGmail';
import { dismissGoogleOptionalPrompt } from './GoogleOptionalPrompts';
import { submitGoogleLoginStep } from './GoogleLoginActions';

const GOOGLE_AUTHENTICATOR_URL =
  'https://myaccount.google.com/two-step-verification/authenticator?hl=en';

export type Change2FAAccountInfo = AccountInfo & {
  id?: number;
};

export type Change2FACallbacks = Omit<LoginCallbacks, 'onSuccess' | 'onWaitingForActions'> & {
  onSuccess?: (logMessage?: string) => void | Promise<void>;
  onWaitingForActions?: (reason?: string) => void | Promise<void>;
  onResumed?: (logMessage?: string) => void | Promise<void>;
};

interface Google2FABackupRecord {
  ts: string;
  accountId?: number;
  email: string;
  oldSecret: string;
  newSecret: string;
  status: 'staged' | 'committed' | 'failed';
  note?: string;
}

export function getGoogle2FABackupPath(): string {
  return join(app.getPath('userData'), 'google-2fa-backup.jsonl');
}

export function append2FABackup(record: Google2FABackupRecord): void {
  try {
    const filePath = getGoogle2FABackupPath();
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (e) {
    console.error('[ChangeGoogle2FA] 写入 2FA 备份日志失败:', e);
  }
}

function normalizeBase32Secret(raw: string): string {
  return String(raw || '')
    .replace(/[\s\u00A0-]+/g, '')
    .toUpperCase();
}

async function generateFreshTotp(secret: string, minRemainingSec = 5): Promise<string> {
  const cleaned = normalizeBase32Secret(secret);
  if (!cleaned) {
    throw new Error('缺少有效的 2FA 密钥');
  }
  const remaining = 30 - (Math.floor(Date.now() / 1000) % 30);
  if (remaining <= minRemainingSec) {
    await sleep(remaining + 1);
  }
  const code = String(totp(cleaned)).padStart(6, '0');
  if (!/^\d{6}$/.test(code)) {
    throw new Error('生成的 6 位二步验证码格式异常');
  }
  return code;
}

function isOnTwoStepUrl(url: string): boolean {
  return /myaccount\.google\.com\/(?:u\/\d+\/)?(?:two-step-verification|signinoptions\/two-step-verification)/i.test(
    url,
  );
}

/**
 * 处理访问 Google 敏感安全设置页时触发的二次验证（密码 / 当前 2FA / 选择方式 / 人工验证）
 * 直到稳定停留在 myaccount.google.com 两步验证页面为止。
 */
async function ensureOnAuthenticatorPage(
  page: Page,
  browser: Browser,
  accountInfo: Change2FAAccountInfo,
  callbacks?: Change2FACallbacks,
  navigateFirst = true,
): Promise<void> {
  const checkConnected = () => {
    if (!isBrowserConnected(browser)) {
      throw new BrowserDisconnectedError();
    }
  };

  if (navigateFirst) {
    // 先自然进入安全设置主页再点击「两步验证」，避免直接冷跳深链触发 Google「无法确认是您本人」风控
    await page.goto('https://myaccount.google.com/security', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await sleep(1.8);
    checkConnected();
    if (/myaccount\.google\.com\/(?:u\/\d+\/)?security/i.test(page.url())) {
      const clicked2sv = await page
        .evaluate(() => {
          const links = Array.from(document.querySelectorAll('a, [role="link"], button, [role="button"]')) as HTMLElement[];
          for (const el of links) {
            const href = (el as HTMLAnchorElement).getAttribute?.('href') || '';
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (
              /two-step-verification|signinoptions\/two-step-verification/i.test(href) ||
              /^(2-Step Verification|两步验证|兩步驟驗證)/i.test(txt)
            ) {
              const r = el.getBoundingClientRect();
              if (r.width > 20 && r.height > 16) {
                el.click();
                return true;
              }
            }
          }
          return false;
        })
        .catch(() => false);
      if (clicked2sv) {
        await sleep(2);
      } else {
        await page.goto(GOOGLE_AUTHENTICATOR_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await sleep(1.5);
      }
    }
  }

  let pwdAttempts = 0;
  let totpAttempts = 0;
  let tryOtherAttempts = 0;
  let transientRetries = 0;
  let stuckCycles = 0;
  let lastUrl = '';

  const deadline = Date.now() + 180_000;

  while (Date.now() < deadline) {
    checkConnected();
    const url = page.url();

    if (isOnTwoStepUrl(url)) {
      // 等待短暂确认 Google 没有立刻发起客户端二次验证重定向
      await sleep(1.2);
      checkConnected();
      if (isOnTwoStepUrl(page.url())) {
        return;
      }
      continue;
    }

    if (await dismissGoogleOptionalPrompt(page)) {
      await sleep(0.8);
      continue;
    }

    // 处理 Google 偶发「出了点问题 / Something went wrong」临时错误页
    const isTransientErr =
      /\/(?:unknownerror|rejected|error)(?:\/|$)/i.test(url) ||
      (url.includes('accounts.google.com') &&
        (await page
          .evaluate(() => {
            const hasAuth = Boolean(
              document.querySelector(
                'input[type="password"], input[name="Passwd"], input#totpPin, input[name="totpPin"], input#identifierId',
              ),
            );
            if (hasAuth) return false;
            const txt = (document.body?.innerText || '').replace(/\s+/g, ' ');
            return /(出了点问题|出了點問題|Something went wrong|Sorry,\s*something went wrong)/i.test(
              txt,
            );
          })
          .catch(() => false)));
    if (isTransientErr && ++transientRetries <= 3) {
      await page.goto(GOOGLE_AUTHENTICATOR_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      await sleep(1.5);
      continue;
    }

    // 账号选择页
    if (/accountchooser|signin\/(?:v2\/)?chooser/i.test(url)) {
      const emailClean = String(accountInfo.email || '').trim().replace(/"/g, '');
      const item = page.locator(`[data-identifier="${emailClean}" i]`).first();
      if (await item.isVisible().catch(() => false)) {
        await item.click().catch(() => {});
        await sleep(1.5);
        continue;
      }
    }

    // 密码二次确认
    const pwdInput = page.locator('input[type="password"], input[name="Passwd"]').first();
    if (url.includes('accounts.google.com') && (await pwdInput.isVisible().catch(() => false))) {
      if (!accountInfo.password) {
        throw new Error('Google 需要二次输入密码，但当前账号未保存密码');
      }
      if (++pwdAttempts > 3) {
        throw new Error('更换 2FA 二次密码验证失败，请检查账号密码是否正确');
      }
      await pwdInput.fill(accountInfo.password, { timeout: 5_000 });
      const nextBtn = page.locator('#passwordNext, button[type="submit"]').first();
      await submitGoogleLoginStep(page, nextBtn, pwdInput, 'password');
      await sleep(2);
      continue;
    }

    // 当前（旧）TOTP 二次确认
    const totpInput = page.locator('input#totpPin, input[name="totpPin"]').first();
    if (url.includes('accounts.google.com') && (await totpInput.isVisible().catch(() => false))) {
      if (accountInfo.twoFactorCode && ++totpAttempts <= 2) {
        const oldCode = await generateFreshTotp(accountInfo.twoFactorCode, 5);
        await totpInput.fill(oldCode, { timeout: 5_000 });
        const nextBtn = page.locator('#totpNext, button[type="submit"]').first();
        await submitGoogleLoginStep(page, nextBtn, totpInput, 'totp');
        await sleep(2);
        continue;
      }
    }

    // challenge/selection：优先选身份验证器或密码
    if (url.includes('challenge/selection')) {
      const clickedSelection = await page
        .evaluate(() => {
          const items = Array.from(
            document.querySelectorAll('[data-challengetype], li[role="link"], div[role="link"], button'),
          ) as HTMLElement[];
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            return r.width > 40 && r.height > 20;
          };
          const visible = items.filter(isVis);
          // 优先 TOTP (challengetype=6) 或 Authenticator 文本，其次密码 (challengetype=1)
          const byTotp =
            visible.find((el) => el.getAttribute('data-challengetype') === '6') ||
            visible.find((el) =>
              /Google Authenticator|身份验证器|驗證器|authenticator app/i.test(el.innerText || ''),
            );
          if (byTotp) {
            byTotp.click();
            return 'totp';
          }
          const byPwd =
            visible.find((el) => el.getAttribute('data-challengetype') === '1') ||
            visible.find((el) => /Enter your password|输入密码|輸入密碼/i.test(el.innerText || ''));
          if (byPwd) {
            byPwd.click();
            return 'pwd';
          }
          return '';
        })
        .catch(() => '');
      if (clickedSelection) {
        await sleep(1.8);
        continue;
      }
    }

    // 遇到 Passkey / 设备确认等非密码/TOTP challenge：先试一次「Try another way / 试试其他方式」
    if (url.includes('accounts.google.com') && url.includes('challenge/') && tryOtherAttempts < 2) {
      const tryOtherBtn = page
        .locator('button, [role="button"], a')
        .filter({
          hasText: /Try another way|More ways to verify|试试其他|尝试其他|改用其他|嘗試其他/i,
        })
        .first();
      if (await tryOtherBtn.isVisible().catch(() => false)) {
        tryOtherAttempts++;
        await tryOtherBtn.click().catch(() => {});
        await sleep(1.8);
        continue;
      }
    }

    // 若停留在 accounts.google.com 的验证页，交给人工完成并保持等待（不会关闭窗口）
    if (url.includes('accounts.google.com')) {
      const cleanUrl = url.split('?')[0];
      if (cleanUrl === lastUrl) {
        stuckCycles++;
      } else {
        lastUrl = cleanUrl;
        stuckCycles = 0;
      }
      if (stuckCycles >= 2) {
        callbacks?.onWaitingForActions?.('更换 2FA 需要人工验证（如人机/设备确认），完成后自动继续');
        await bringToFront(page, accountInfo.email);
        await addHighlightBorder(page);
        while (page.url().split('?')[0] === cleanUrl) {
          checkConnected();
          if (await dismissGoogleOptionalPrompt(page)) break;
          await sleep(1);
        }
        await removeHighlightBorder(page);
        callbacks?.onResumed?.('已通过验证，继续更换 2FA');
        stuckCycles = 0;
        continue;
      }
      await sleep(1);
      continue;
    }

    // 其他 myaccount 页面：重新跳往 authenticator 设置页
    if (url.includes('myaccount.google.com') && !isOnTwoStepUrl(url)) {
      await page.goto(GOOGLE_AUTHENTICATOR_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      await sleep(1.5);
      continue;
    }

    await sleep(1);
  }

  throw new Error(`进入 Google 身份验证器设置页超时（当前页面：${page.url()}）`);
}

/**
 * 如果落在两步验证总览页（而非 /authenticator 子页），点击进入 Authenticator 子页。
 */
async function ensureOnAuthenticatorSubpage(page: Page, browser: Browser): Promise<void> {
  if (/\/two-step-verification\/authenticator/i.test(page.url())) return;
  if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();

  const clickedCard = await page
    .evaluate(() => {
      const candidates = Array.from(document.querySelectorAll('a, button, [role="link"], [role="button"]')) as HTMLElement[];
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.width < 30 || r.height < 20) continue;
        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (/^(Authenticator|Google Authenticator|身份验证器|驗證器|身份验证器应用)/i.test(txt)) {
          el.click();
          return true;
        }
      }
      return false;
    })
    .catch(() => false);

  if (clickedCard) {
    await sleep(1.8);
  }
}

/**
 * 点击页面上的「Change authenticator app / 更改身份验证器应用」或「Set up authenticator / 设置身份验证器」按钮
 */
async function clickSetupOrChangeAuthenticatorButton(page: Page): Promise<'change' | 'setup' | null> {
  const result = await page
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 30 && r.height >= 20;
      };
      const buttons = Array.from(
        document.querySelectorAll('button, [role="button"], a[role="button"]'),
      ).filter(isVis);

      const changeRe =
        /Change authenticator app|Change authenticator|更改身份验证器|更换身份验证器|變更驗證器|更換驗證器|更改验证器|更换验证器/i;
      const setupRe =
        /Set up authenticator|Add authenticator|设置身份验证器|添加身份验证器|設定驗證器|新增驗證器|设置验证器|添加验证器/i;

      const changeBtn = buttons.find((b) => changeRe.test((b.innerText || b.textContent || '').trim()));
      if (changeBtn) {
        changeBtn.click();
        return 'change' as const;
      }
      const setupBtn = buttons.find((b) => setupRe.test((b.innerText || b.textContent || '').trim()));
      if (setupBtn) {
        setupBtn.click();
        return 'setup' as const;
      }
      return null;
    })
    .catch(() => null);

  return result;
}

/**
 * 在弹窗内点击「Can't scan it? / 无法扫描？」
 */
async function clickCantScanInDialog(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 120 && r.height > 120;
      });
      const root: ParentNode = dialogs[dialogs.length - 1] || document;
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 24 && r.height >= 16;
      };
      const re = /Can['’]?t scan|无法扫描|無法掃描|Enter a setup key|Enter key manually|手动输入|手動輸入/i;
      const els = Array.from(root.querySelectorAll('button, [role="button"], a, span[role="button"]')).filter(isVis);
      const hit = els.find((el) => re.test((el.innerText || el.textContent || '').trim()));
      if (hit) {
        hit.click();
        return true;
      }
      return false;
    })
    .catch(() => false);
}

/**
 * 从 Google「无法扫描」设置密钥弹窗中精准提取新的 Base32 密钥（优先 4 字符分组格式，严格防误抓）
 */
async function extractNewBase32SecretFromDialog(
  page: Page,
  accountEmail: string,
): Promise<string | null> {
  const emailLower = String(accountEmail || '').trim().toLowerCase();
  const raw = await page
    .evaluate((emailStr) => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 120 && r.height > 120;
      });
      const root: HTMLElement | null = (dialogs[dialogs.length - 1] as HTMLElement) || null;
      if (!root) return null;

      // 优先检查是否有 otpauth:// URI
      const html = root.innerHTML || '';
      const otpMatch = html.match(/otpauth:\/\/totp\/[^"'<\s]*[?&]secret=([A-Z2-7]{16,64})/i);
      if (otpMatch?.[1]) return otpMatch[1];

      const groupedRe = /^[A-Z2-7]{4}(?:[\s\u00A0]+[A-Z2-7]{4}){3,15}$/i;
      const contiguousRe = /^[A-Z2-7]{16,64}$/i;

      const isGoodSecret = (compact: string) => {
        if (compact.length < 16 || compact.length > 64) return false;
        if (compact.toLowerCase() === emailStr) return false;
        // 排除全大写或全小写常见纯英文单词拼凑（标准 Google 密钥至少 16 位且通常 32 位，含数字或随机字母）
        if (/^(authenticator|verification|googleaccount|twostepverification)$/i.test(compact)) return false;
        return true;
      };

      const elements = Array.from(root.querySelectorAll('strong, b, code, [dir="ltr"], div, span, p')) as HTMLElement[];
      const groupedCandidates: Array<{ text: string; score: number }> = [];
      const contiguousCandidates: Array<{ text: string; score: number }> = [];

      for (const el of elements) {
        if (el.children.length > 0 && el.tagName !== 'STRONG' && el.tagName !== 'B' && el.tagName !== 'CODE') {
          continue;
        }
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const txt = (el.innerText || el.textContent || '').trim();
        if (!txt || txt.length > 100) continue;

        const isBold =
          el.tagName === 'STRONG' ||
          el.tagName === 'B' ||
          el.tagName === 'CODE' ||
          Number(st.fontWeight) >= 500 ||
          st.fontWeight === 'bold';

        if (groupedRe.test(txt)) {
          const compact = txt.replace(/[\s\u00A0]+/g, '');
          if (isGoodSecret(compact)) {
            let score = 100;
            if (isBold) score += 30;
            if (compact.length === 32) score += 20;
            if (/[2-7]/.test(compact)) score += 10;
            groupedCandidates.push({ text: compact, score });
          }
        } else if (isBold && contiguousRe.test(txt)) {
          if (isGoodSecret(txt)) {
            let score = 50;
            if (txt.length === 32) score += 20;
            if (/[2-7]/.test(txt)) score += 15;
            contiguousCandidates.push({ text: txt, score });
          }
        }
      }

      if (groupedCandidates.length > 0) {
        groupedCandidates.sort((a, b) => b.score - a.score);
        return groupedCandidates[0].text;
      }

      // 兜底：按行扫描弹窗纯文本，找独立的 4 字符分组 Base32 行
      const lines = (root.innerText || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        if (groupedRe.test(line)) {
          const compact = line.replace(/[\s\u00A0]+/g, '');
          if (isGoodSecret(compact)) return compact;
        }
      }

      if (contiguousCandidates.length > 0) {
        contiguousCandidates.sort((a, b) => b.score - a.score);
        return contiguousCandidates[0].text;
      }

      return null;
    }, emailLower)
    .catch(() => null);

  if (!raw) return null;
  const normalized = normalizeBase32Secret(raw);
  if (!/^[A-Z2-7]{16,64}$/.test(normalized)) return null;
  // 用 totp-generator 实地验证密钥可生成 6 位数字验证码
  try {
    const testCode = String(totp(normalized)).padStart(6, '0');
    if (!/^\d{6}$/.test(testCode)) return null;
  } catch {
    return null;
  }
  return normalized;
}

/**
 * 点击弹窗内的指定按钮（如 Next / Verify / Done）
 */
async function clickDialogButton(page: Page, pattern: RegExp): Promise<boolean> {
  return page
    .evaluate(({ source, flags }: { source: string; flags: string }) => {
      const re = new RegExp(source, flags);
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 120 && r.height > 120;
      });
      const root: ParentNode = dialogs[dialogs.length - 1] || document;
      const buttons = Array.from(root.querySelectorAll('button, [role="button"]')) as HTMLElement[];
      for (const btn of buttons) {
        const st = window.getComputedStyle(btn);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
        if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') continue;
        const r = btn.getBoundingClientRect();
        if (r.width < 20 || r.height < 16) continue;
        const txt = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
        if (re.test(txt)) {
          btn.click();
          return true;
        }
      }
      return false;
    }, { source: pattern.source, flags: pattern.flags })
    .catch(() => false);
}

async function isDialogVisible(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      return Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).some((d) => {
        const st = window.getComputedStyle(d);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = d.getBoundingClientRect();
        return r.width > 120 && r.height > 120;
      });
    })
    .catch(() => false);
}

/**
 * 批量/单账号更换 Google 二步验证（Authenticator TOTP）核心执行函数。
 * 流程：登录 → 进入 Authenticator 设置 → 二次验证 → 更换/设置 → 无法扫描 → 提取新密钥并先落盘备份 → 输入新验证码校验 → Google 确认后更新数据库。
 */
export async function performChangeGoogle2FA(
  page: Page,
  browser: Browser,
  accountInfo: Change2FAAccountInfo,
  callbacks?: Change2FACallbacks,
): Promise<{ newSecret: string; oldSecret: string }> {
  const checkConnected = () => {
    if (!isBrowserConnected(browser)) {
      throw new BrowserDisconnectedError();
    }
  };

  const oldSecretRaw = String(accountInfo.twoFactorCode || '').trim();
  const oldSecretNorm = normalizeBase32Secret(oldSecretRaw);

  renderLog(`[Change2FA] ${accountInfo.email} 开始更换 Google 二步验证密钥`, 'info');

  // 1. 先确保已登录对应 Google 账号
  await performGoogleAccountLogin(page, browser, accountInfo, callbacks);
  checkConnected();

  // 2. 进入 Authenticator 设置页并处理二次验证
  await ensureOnAuthenticatorPage(page, browser, accountInfo, callbacks, true);
  await ensureOnAuthenticatorSubpage(page, browser);
  checkConnected();

  // 3. 点击「Change authenticator app / 更改身份验证器应用」或「Set up authenticator / 设置身份验证器」
  let clickedAction: 'change' | 'setup' | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    checkConnected();
    if (await isDialogVisible(page)) {
      clickedAction = clickedAction || 'change';
      break;
    }
    clickedAction = await clickSetupOrChangeAuthenticatorButton(page);
    if (clickedAction) {
      await sleep(2);
      checkConnected();
      // 点击更换按钮有时会再次触发 Google 二次验证重定向
      if (page.url().includes('accounts.google.com')) {
        renderLog(`[Change2FA] ${accountInfo.email} 点击更换后触发 Google 二次验证，自动处理中…`, 'info');
        await ensureOnAuthenticatorPage(page, browser, accountInfo, callbacks, false);
        await ensureOnAuthenticatorSubpage(page, browser);
        await sleep(1);
        continue;
      }
      // 等待设置弹窗出现
      const waitDlgUntil = Date.now() + 8_000;
      while (Date.now() < waitDlgUntil) {
        checkConnected();
        if (await isDialogVisible(page)) break;
        if (page.url().includes('accounts.google.com')) break;
        await sleep(0.4);
      }
      if (await isDialogVisible(page)) break;
    } else {
      await sleep(1.2);
    }
  }

  if (!(await isDialogVisible(page))) {
    throw new Error(
      '未在 Google 身份验证器页面找到「更改/设置身份验证器」按钮或弹窗（可能账号未开启两步验证或页面结构不同）',
    );
  }

  // 4. 在弹窗中点击「Can't scan it? / 无法扫描？」
  let clickedCantScan = false;
  for (let i = 0; i < 6; i++) {
    checkConnected();
    if (await clickCantScanInDialog(page)) {
      clickedCantScan = true;
      break;
    }
    // 可能已经在密钥页（无需点无法扫描）
    const maybeSecret = await extractNewBase32SecretFromDialog(page, accountInfo.email);
    if (maybeSecret) {
      clickedCantScan = true;
      break;
    }
    await sleep(0.8);
  }
  if (!clickedCantScan) {
    throw new Error('未能在弹窗中找到「Can\'t scan it? / 无法扫描？」按钮');
  }

  // 5. 提取并校验新的 Base32 密钥
  let newSecret: string | null = null;
  const extractDeadline = Date.now() + 10_000;
  while (Date.now() < extractDeadline) {
    checkConnected();
    newSecret = await extractNewBase32SecretFromDialog(page, accountInfo.email);
    if (newSecret) break;
    await sleep(0.5);
  }

  if (!newSecret) {
    throw new Error('未能从 Google 弹窗中识别出新的 Base32 二步验证密钥（原密钥未受影响）');
  }
  if (oldSecretNorm && newSecret === oldSecretNorm) {
    throw new Error('识别到的密钥与旧密钥完全一致，已中止以避免误写');
  }

  // 6. 关键安全保障：在点击 Verify 前先把新旧密钥一起写入持久化备份文件！
  append2FABackup({
    ts: new Date().toISOString(),
    accountId: accountInfo.id != null ? Number(accountInfo.id) : undefined,
    email: accountInfo.email,
    oldSecret: oldSecretRaw,
    newSecret,
    status: 'staged',
    note: clickedAction === 'setup' ? 'setup_authenticator' : 'change_authenticator',
  });
  renderLog(
    `[Change2FA] ${accountInfo.email} 已提取新密钥并先落盘备份（${getGoogle2FABackupPath()}），正在提交验证…`,
    'info',
  );

  // 7. 点击弹窗内的「Next / 下一步」进入 6 位验证码输入页
  const clickedNext = await clickDialogButton(page, /^(Next|下一步|继续|繼續)$/i);
  if (!clickedNext) {
    throw new Error('未能在密钥弹窗中找到「Next / 下一步」按钮');
  }
  await sleep(1);

  // 8. 等待 6 位验证码输入框，填写新密钥生成的 6 位码并点击 Verify（遇跨 30 秒边界自动重试）
  const codeInputSelector =
    '[role="dialog"] input[type="text"], [role="dialog"] input[type="tel"], [role="dialog"] input[inputmode="numeric"], [role="dialog"] input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])';
  const codeInput = page.locator(codeInputSelector).first();
  await codeInput.waitFor({ state: 'visible', timeout: 10_000 });
  await sleep(0.5);

  let verified = false;
  let lastVerifyErr = '';

  for (let verifyAttempt = 1; verifyAttempt <= 2; verifyAttempt++) {
    checkConnected();
    const freshCode = await generateFreshTotp(newSecret, 6);
    await codeInput.click({ timeout: 3_000 }).catch(() => {});
    await codeInput.fill('', { timeout: 3_000 }).catch(() => {});
    await codeInput.fill(freshCode, { timeout: 5_000 });
    const actualVal = (await codeInput.inputValue().catch(() => '')).replace(/\s+/g, '');
    if (actualVal !== freshCode) {
      await codeInput.click({ timeout: 3_000 });
      await page.keyboard.press('ControlOrMeta+A').catch(() => {});
      await page.keyboard.type(freshCode, { delay: 30 });
    }
    await sleep(0.35);

    const submitAt = Date.now();
    const clickedVerify = await clickDialogButton(page, /^(Verify|验证|驗證|Save|保存|Done|完成)$/i);
    if (!clickedVerify) {
      await codeInput.press('Enter').catch(() => {});
    }

    // 等待 Google 确认弹窗关闭或出现「完成/Done」确认框；
    // 重试时页面上仍残留上一次的「Wrong code」提示，至少等 2.5 秒让新请求返回后再判错，避免误判！
    const wrongCodeGraceMs = verifyAttempt > 1 ? 2_500 : 1_200;
    const waitVerifyUntil = Date.now() + 14_000;
    let sawWrongCode = false;
    while (Date.now() < waitVerifyUntil) {
      checkConnected();
      const state = await page
        .evaluate(() => {
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter((d) => {
            const st = window.getComputedStyle(d);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            const r = d.getBoundingClientRect();
            return r.width > 120 && r.height > 120;
          });
          if (dialogs.length === 0) return { status: 'closed' as const, text: '' };
          const dlg = dialogs[dialogs.length - 1] as HTMLElement;
          const txt = (dlg.innerText || '').replace(/\s+/g, ' ');
          const hasInput = Boolean(dlg.querySelector('input[type="text"], input[type="tel"], input[inputmode="numeric"]'));
          if (!hasInput && /(Authenticator app changed|Authenticator added|All set|已更改身份验证器|已添加身份验证器|设置完成|設定完成|已完成)/i.test(txt)) {
            return { status: 'done_dialog' as const, text: txt.slice(0, 200) };
          }
          if (/Wrong code|Try again|Invalid code|验证码错误|驗證碼錯誤|验证码无效|不正确|不正確/i.test(txt)) {
            return { status: 'wrong_code' as const, text: txt.slice(0, 200) };
          }
          return { status: 'waiting' as const, text: '' };
        })
        .catch(() => ({ status: 'waiting' as const, text: '' }));

      if (state.status === 'closed') {
        verified = true;
        break;
      }
      if (state.status === 'done_dialog') {
        await clickDialogButton(page, /^(Done|完成|OK|确定|確定|Close|关闭|關閉)$/i).catch(() => {});
        await sleep(0.8);
        verified = true;
        break;
      }
      if (state.status === 'wrong_code' && Date.now() - submitAt >= wrongCodeGraceMs) {
        sawWrongCode = true;
        lastVerifyErr = state.text || 'Google 提示新 2FA 验证码错误';
        break;
      }
      await sleep(0.4);
    }

    if (verified) break;
    if (sawWrongCode && verifyAttempt < 2) {
      renderLog(`[Change2FA] ${accountInfo.email} 首次验证码被拒，等待下一个 30 秒周期重试…`, 'warn');
      const rem = 30 - (Math.floor(Date.now() / 1000) % 30);
      await sleep(rem + 2);
      continue;
    }
    break;
  }

  if (!verified) {
    append2FABackup({
      ts: new Date().toISOString(),
      accountId: accountInfo.id != null ? Number(accountInfo.id) : undefined,
      email: accountInfo.email,
      oldSecret: oldSecretRaw,
      newSecret,
      status: 'failed',
      note: lastVerifyErr || 'verify_timeout',
    });
    throw new Error(
      `新 2FA 验证码提交后未收到 Google 成功确认（原数据库密钥未覆盖，新旧密钥均已备份）：${lastVerifyErr || '弹窗未关闭'}`,
    );
  }

  // 9. Google 已确认生效：先记 committed 备份，再更新数据库中的 twoFactorCode！
  append2FABackup({
    ts: new Date().toISOString(),
    accountId: accountInfo.id != null ? Number(accountInfo.id) : undefined,
    email: accountInfo.email,
    oldSecret: oldSecretRaw,
    newSecret,
    status: 'committed',
  });

  if (accountInfo.id != null) {
    await db.Account.updateAccount(Number(accountInfo.id), {
      twoFactorCode: newSecret,
    });
  }
  accountInfo.twoFactorCode = newSecret;

  renderLog(`[Change2FA] ${accountInfo.email} 2FA 更换成功，数据库已更新为新密钥`, 'success');
  return { newSecret, oldSecret: oldSecretRaw };
}

export async function loginWithChangeGoogle2FA(
  accountInfo: Change2FAAccountInfo,
  callbacks?: Change2FACallbacks,
): Promise<BrowserSession> {
  let closedManually = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performChangeGoogle2FA(browserSession.page, browserSession.browser, accountInfo, callbacks)
      .then(async () => {
        if (closedManually) return;
        await callbacks?.onSuccess?.('2FA 已更换并保存新密钥（旧密钥已自动备份）');
        try {
          await bringToFront(browserSession.page, accountInfo.email, { reason: 'success' });
        } catch {
          // ignore
        }
      })
      .catch(async (error) => {
        if (closedManually) return;
        if (error instanceof BrowserDisconnectedError) {
          await callbacks?.onError?.(new Error('浏览器连接已断开，更换 2FA 未完成'));
          return;
        }
        await callbacks?.onError?.(error as Error);
      });

    return {
      ...browserSession,
      closeBrowser: async () => {
        closedManually = true;
        await browserSession.closeBrowser();
      },
    };
  } catch (error) {
    callbacks?.onError?.(error as Error);
    throw error;
  }
}
