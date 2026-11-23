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
import { appendPasswordBackupBatch } from './PasswordBackupStore';

const GOOGLE_CHANGE_PASSWORD_URL =
  'https://myaccount.google.com/signinoptions/password?hl=en';

export type ChangePasswordAccountInfo = AccountInfo & {
  id?: number;
};

export type ChangePasswordCallbacks = Omit<LoginCallbacks, 'onSuccess' | 'onWaitingForActions'> & {
  onSuccess?: (logMessage?: string) => void | Promise<void>;
  onWaitingForActions?: (reason?: string) => void | Promise<void>;
  onResumed?: (logMessage?: string) => void | Promise<void>;
};

export interface ChangePasswordRunOptions {
  newPassword?: string;
  newPasswordMap?: Record<string, string>;
}

interface GooglePasswordAutoBackupRecord {
  ts: string;
  accountId?: number;
  email: string;
  oldPassword: string;
  newPassword: string;
  status: 'staged' | 'committed' | 'failed';
  note?: string;
}

export function getGooglePasswordAutoBackupPath(): string {
  return join(app.getPath('userData'), 'google-password-auto-backup.jsonl');
}

function appendAutoPwdBackup(record: GooglePasswordAutoBackupRecord): void {
  try {
    const filePath = getGooglePasswordAutoBackupPath();
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (e) {
    console.error('[ChangeGooglePassword] 写入自动改密备份日志失败:', e);
  }
}

async function generateFreshTotp(secret: string, minRemainingSec = 5): Promise<string> {
  const cleaned = String(secret || '')
    .replace(/[\s\u00A0-]+/g, '')
    .toUpperCase();
  if (!cleaned) throw new Error('缺少有效的 2FA 密钥');
  const remaining = 30 - (Math.floor(Date.now() / 1000) % 30);
  if (remaining <= minRemainingSec) {
    await sleep(remaining + 1);
  }
  const code = String(totp(cleaned)).padStart(6, '0');
  if (!/^\d{6}$/.test(code)) throw new Error('生成的 6 位二步验证码格式异常');
  return code;
}

function isOnPasswordPageUrl(url: string): boolean {
  return /myaccount\.google\.com\/(?:u\/\d+\/)?signinoptions\/password/i.test(url);
}

/**
 * 访问 Google 修改密码页并处理可能触发的二次验证（老密码 / 2FA / 选择验证方式 / 人工验证）
 */
async function ensureOnPasswordChangePage(
  page: Page,
  browser: Browser,
  accountInfo: ChangePasswordAccountInfo,
  callbacks?: ChangePasswordCallbacks,
  navigateFirst = true,
): Promise<void> {
  const checkConnected = () => {
    if (!isBrowserConnected(browser)) {
      throw new BrowserDisconnectedError();
    }
  };

  if (navigateFirst) {
    // 先自然进入安全设置主页再点击「密码」，避免直接冷跳深链触发 Google「无法确认是您本人」风控
    await page.goto('https://myaccount.google.com/security', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await sleep(1.8);
    checkConnected();
    if (/myaccount\.google\.com\/(?:u\/\d+\/)?security/i.test(page.url())) {
      const clickedPwd = await page
        .evaluate(() => {
          const links = Array.from(document.querySelectorAll('a, [role="link"], button, [role="button"]')) as HTMLElement[];
          for (const el of links) {
            const href = (el as HTMLAnchorElement).getAttribute?.('href') || '';
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (
              /signinoptions\/password/i.test(href) ||
              /^(Password|密码|密碼)\b/i.test(txt)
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
      if (clickedPwd) {
        await sleep(2);
      } else {
        await page.goto(GOOGLE_CHANGE_PASSWORD_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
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

    if (isOnPasswordPageUrl(url)) {
      // 等待短暂确认没有立刻跳去 accounts.google.com 做二次验证
      await sleep(1.2);
      checkConnected();
      if (isOnPasswordPageUrl(page.url())) {
        return;
      }
      continue;
    }

    if (await dismissGoogleOptionalPrompt(page)) {
      await sleep(0.8);
      continue;
    }

    // 处理 Google 偶发「出了点问题 / Something went wrong」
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
            return /(出了点问题|出了點問題|Something went wrong|Sorry,\s*something went wrong)/i.test(txt);
          })
          .catch(() => false)));
    if (isTransientErr && ++transientRetries <= 3) {
      await page.goto(GOOGLE_CHANGE_PASSWORD_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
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

    // 老密码二次验证
    const pwdInput = page.locator('input[type="password"], input[name="Passwd"]').first();
    if (url.includes('accounts.google.com') && (await pwdInput.isVisible().catch(() => false))) {
      if (!accountInfo.password) {
        throw new Error('Google 需要输入当前老密码做二次验证，但当前账号未保存老密码');
      }
      if (++pwdAttempts > 3) {
        throw new Error('改密码二次验证失败：当前保存的老密码可能不正确');
      }
      await pwdInput.fill(accountInfo.password, { timeout: 5_000 });
      const nextBtn = page.locator('#passwordNext, button[type="submit"]').first();
      await submitGoogleLoginStep(page, nextBtn, pwdInput, 'password');
      await sleep(2);
      continue;
    }

    // 当前 TOTP 二次验证
    const totpInput = page.locator('input#totpPin, input[name="totpPin"]').first();
    if (url.includes('accounts.google.com') && (await totpInput.isVisible().catch(() => false))) {
      if (accountInfo.twoFactorCode && ++totpAttempts <= 2) {
        const code = await generateFreshTotp(accountInfo.twoFactorCode, 5);
        await totpInput.fill(code, { timeout: 5_000 });
        const nextBtn = page.locator('#totpNext, button[type="submit"]').first();
        await submitGoogleLoginStep(page, nextBtn, totpInput, 'totp');
        await sleep(2);
        continue;
      }
    }

    // challenge/selection：优先身份验证器或密码
    if (url.includes('challenge/selection')) {
      const clickedSelection = await page
        .evaluate(() => {
          const items = Array.from(
            document.querySelectorAll('[data-challengetype], li[role="link"], div[role="link"], button'),
          ) as HTMLElement[];
          const visible = items.filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 40 && r.height > 20;
          });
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

    // Passkey / 设备验证等：先试「Try another way / 试试其他方式」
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

    // 停留在 accounts.google.com 其他验证页：高亮等待人工处理
    if (url.includes('accounts.google.com')) {
      const cleanUrl = url.split('?')[0];
      if (cleanUrl === lastUrl) {
        stuckCycles++;
      } else {
        lastUrl = cleanUrl;
        stuckCycles = 0;
      }
      if (stuckCycles >= 2) {
        callbacks?.onWaitingForActions?.('自动改密码需要人工验证（如人机/设备确认），完成后自动继续');
        await bringToFront(page, accountInfo.email);
        await addHighlightBorder(page);
        while (page.url().split('?')[0] === cleanUrl) {
          checkConnected();
          if (await dismissGoogleOptionalPrompt(page)) break;
          await sleep(1);
        }
        await removeHighlightBorder(page);
        callbacks?.onResumed?.('已通过验证，继续自动改密码');
        stuckCycles = 0;
        continue;
      }
      await sleep(1);
      continue;
    }

    // 若落在其他 myaccount 页面，重新跳往修改密码页
    if (url.includes('myaccount.google.com') && !isOnPasswordPageUrl(url)) {
      await page.goto(GOOGLE_CHANGE_PASSWORD_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      await sleep(1.5);
      continue;
    }

    await sleep(1);
  }

  throw new Error(`进入 Google 修改密码页超时（当前页面：${page.url()}）`);
}

async function getVisiblePasswordInputsCount(page: Page): Promise<number> {
  return page
    .evaluate(() => {
      return Array.from(document.querySelectorAll('input[type="password"]')).filter((el) => {
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 16;
      }).length;
    })
    .catch(() => 0);
}

/**
 * 批量/单账号自动登录 Google 并修改为指定新密码。
 * 安全保障：提交前先落盘备份老密码；只有 Google 明确确认生效后才更新数据库与老密码备份列表。
 */
export async function performChangeGooglePassword(
  page: Page,
  browser: Browser,
  accountInfo: ChangePasswordAccountInfo,
  callbacks?: ChangePasswordCallbacks,
  runOptions?: ChangePasswordRunOptions,
): Promise<{ oldPassword: string; newPassword: string }> {
  const checkConnected = () => {
    if (!isBrowserConnected(browser)) {
      throw new BrowserDisconnectedError();
    }
  };

  const targetNewPassword = String(
    runOptions?.newPasswordMap?.[String(accountInfo.id ?? '')] ??
      runOptions?.newPassword ??
      '',
  ).trim();
  const oldPassword = String(accountInfo.password || '');

  if (!targetNewPassword) {
    throw new Error('未指定该账号的新密码');
  }
  if (targetNewPassword.length < 8) {
    throw new Error('Google 要求新密码至少 8 个字符');
  }
  if (oldPassword && targetNewPassword === oldPassword) {
    throw new Error('指定的新密码与当前老密码完全相同，已跳过');
  }

  renderLog(`[ChangePwd] ${accountInfo.email} 开始自动更换 Google 密码`, 'info');

  // 1. 确保已登录对应 Google 账号
  await performGoogleAccountLogin(page, browser, accountInfo, callbacks);
  checkConnected();

  // 2. 进入修改密码页并完成二次验证
  await ensureOnPasswordChangePage(page, browser, accountInfo, callbacks, true);
  checkConnected();

  // 3. 等待两个新密码输入框（New password + Confirm new password）出现
  const formDeadline = Date.now() + 12_000;
  let pwdInputCount = 0;
  while (Date.now() < formDeadline) {
    checkConnected();
    if (page.url().includes('accounts.google.com')) {
      await ensureOnPasswordChangePage(page, browser, accountInfo, callbacks, false);
    }
    pwdInputCount = await getVisiblePasswordInputsCount(page);
    if (pwdInputCount >= 2) break;
    await sleep(0.5);
  }

  if (pwdInputCount < 2) {
    const pageText = await page
      .evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400))
      .catch(() => '');
    if (/(can.?t change|couldn.?t verify|new device|try again later|无法更改|無法變更|新设备|新裝置|稍后再试)/i.test(pageText)) {
      throw new Error(`Google 安全风控暂不允许修改密码：${pageText.slice(0, 140)}`);
    }
    throw new Error(`未在修改密码页面找到「新密码 + 确认新密码」输入框（当前页面：${page.url()}）`);
  }

  // 4. 精准定位并填写「新密码」与「确认新密码」
  const primaryNewInput = page.locator('input[name="password"]').first();
  const primaryConfirmInput = page.locator('input[name="confirmation_password"]').first();
  const useNamedInputs =
    (await primaryNewInput.isVisible().catch(() => false)) &&
    (await primaryConfirmInput.isVisible().catch(() => false));

  const newPwdInput = useNamedInputs
    ? primaryNewInput
    : page.locator('input[type="password"]:visible').nth(0);
  const confirmPwdInput = useNamedInputs
    ? primaryConfirmInput
    : page.locator('input[type="password"]:visible').nth(1);

  await newPwdInput.fill('', { timeout: 3_000 }).catch(() => {});
  await newPwdInput.fill(targetNewPassword, { timeout: 5_000 });
  await confirmPwdInput.fill('', { timeout: 3_000 }).catch(() => {});
  await confirmPwdInput.fill(targetNewPassword, { timeout: 5_000 });

  const val1 = await newPwdInput.inputValue().catch(() => '');
  const val2 = await confirmPwdInput.inputValue().catch(() => '');
  if (val1 !== targetNewPassword || val2 !== targetNewPassword) {
    throw new Error('新密码或确认新密码输入框写入校验不一致，已中止提交');
  }

  // 5. 关键安全保障：在点击「更改密码」前先把新旧密码落盘 staged 备份！
  appendAutoPwdBackup({
    ts: new Date().toISOString(),
    accountId: accountInfo.id != null ? Number(accountInfo.id) : undefined,
    email: accountInfo.email,
    oldPassword,
    newPassword: targetNewPassword,
    status: 'staged',
  });
  renderLog(
    `[ChangePwd] ${accountInfo.email} 已填好指定新密码并先落盘备份，正在提交修改…`,
    'info',
  );

  // 6. 点击「Change password / 更改密码」提交按钮
  const clickedSubmit = await page
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 30 && r.height >= 20;
      };
      const re = /^(Change password|更改密码|變更密碼|修改密码|修改密碼|Save password|保存密码|保存)$/i;
      const btns = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).filter(
        (el): el is HTMLElement =>
          isVis(el) && !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true',
      );
      const hit =
        btns.find((b) => re.test((b.innerText || b.textContent || (b as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim())) ||
        btns.find((b) => (b as HTMLButtonElement).type === 'submit');
      if (!hit) return false;
      hit.click();
      return true;
    })
    .catch(() => false);

  if (!clickedSubmit) {
    await confirmPwdInput.press('Enter').catch(() => {});
  }

  // 7. 等待 Google 确认生效（自动处理可能弹出的二次确认弹窗，并捕获弱密码/近期使用过等错误提示）
  let confirmed = false;
  let failureReason = '';
  const confirmDeadline = Date.now() + 20_000;

  while (Date.now() < confirmDeadline) {
    checkConnected();
    const url = page.url();

    // 情况 A：页面已跳离 /signinoptions/password 且停留在 myaccount.google.com（如 /security）
    if (url.includes('myaccount.google.com') && !isOnPasswordPageUrl(url)) {
      confirmed = true;
      break;
    }

    const inspect = await page
      .evaluate(() => {
        const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
        const visiblePwdInputs = Array.from(document.querySelectorAll('input[type="password"]')).filter((el) => {
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 40 && r.height > 16;
        }).length;

        // 检查是否有「更改密码」二次确认弹窗（例如提示“将退出其他设备”）
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter((d) => {
          const st = window.getComputedStyle(d);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
          const r = d.getBoundingClientRect();
          return r.width > 120 && r.height > 100;
        });
        let clickedConfirmDialog = false;
        if (dialogs.length > 0) {
          const dlg = dialogs[dialogs.length - 1];
          const dlgText = (dlg.textContent || '').replace(/\s+/g, ' ');
          if (/sign you out|stay signed in|Change password|更改密码|變更密碼|退出其他设备/i.test(dlgText)) {
            const dlgBtns = Array.from(dlg.querySelectorAll('button, [role="button"]')) as HTMLElement[];
            const confirmBtn = dlgBtns.find((b) =>
              /^(Change password|更改密码|變更密碼|Confirm|确认|確認|Continue|继续|繼續)$/i.test(
                (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim(),
              ),
            );
            if (confirmBtn && !(confirmBtn as HTMLButtonElement).disabled) {
              confirmBtn.click();
              clickedConfirmDialog = true;
            }
          }
        }

        // 检查是否明确出现成功提示
        const successHit =
          /(Password changed|Your password was changed|We keep your account protected|密码已更改|密碼已變更|已更改密码|已修改密码)/i.test(
            bodyText,
          );

        // 检查是否出现明确错误提示（弱密码、近期使用过、长度不足、不匹配等）
        const alertEls = Array.from(
          document.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"], .o6cuMc, .LXRPh'),
        ) as HTMLElement[];
        const alertTexts = alertEls
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        const joinedAlerts = alertTexts.join(' | ');
        const errorHit =
          /(stronger password|used this password|different password|8 characters|didn.?t match|try a different|something went wrong|can.?t change|密码强度|最近使用过|曾经使用过|换一个|至少.*8|不一致|无法更改|出了点问题)/i.test(
            joinedAlerts || bodyText,
          )
            ? joinedAlerts ||
              bodyText.match(
                /.{0,40}(stronger password|used this password|different password|8 characters|didn.?t match|密码强度|最近使用过|至少.*8|不一致|无法更改).{0,60}/i,
              )?.[0] ||
              ''
            : '';

        return { visiblePwdInputs, clickedConfirmDialog, successHit, errorHit };
      })
      .catch(() => ({ visiblePwdInputs: 2, clickedConfirmDialog: false, successHit: false, errorHit: '' }));

    if (inspect.clickedConfirmDialog) {
      await sleep(1.2);
      continue;
    }
    if (inspect.successHit && inspect.visiblePwdInputs < 2) {
      confirmed = true;
      break;
    }
    if (inspect.errorHit && inspect.visiblePwdInputs >= 2) {
      failureReason = inspect.errorHit;
      break;
    }

    await sleep(0.5);
  }

  if (!confirmed) {
    appendAutoPwdBackup({
      ts: new Date().toISOString(),
      accountId: accountInfo.id != null ? Number(accountInfo.id) : undefined,
      email: accountInfo.email,
      oldPassword,
      newPassword: targetNewPassword,
      status: 'failed',
      note: failureReason || 'confirm_timeout',
    });
    throw new Error(
      `Google 未确认密码修改成功（原数据库密码未覆盖，新旧密码已记录备份）：${failureReason || '提交后页面未跳转或未见成功提示'}`,
    );
  }

  // 8. Google 已确认生效：先写入 committed 备份 + 同步写入老密码备份库，再更新数据库！
  appendAutoPwdBackup({
    ts: new Date().toISOString(),
    accountId: accountInfo.id != null ? Number(accountInfo.id) : undefined,
    email: accountInfo.email,
    oldPassword,
    newPassword: targetNewPassword,
    status: 'committed',
  });

  if (accountInfo.id != null) {
    appendPasswordBackupBatch(
      [
        {
          accountId: Number(accountInfo.id),
          email: accountInfo.email,
          oldPassword,
          newPassword: targetNewPassword,
        },
      ],
      '自动上 Google 改密码',
    );
    await db.Account.updateAccount(Number(accountInfo.id), {
      password: targetNewPassword,
    });
  }
  accountInfo.password = targetNewPassword;

  renderLog(`[ChangePwd] ${accountInfo.email} Google 密码自动更换成功，已同步更新数据库并备份老密码`, 'success');
  return { oldPassword, newPassword: targetNewPassword };
}

export async function loginWithChangeGooglePassword(
  accountInfo: ChangePasswordAccountInfo,
  callbacks?: ChangePasswordCallbacks,
  runOptions?: ChangePasswordRunOptions,
): Promise<BrowserSession> {
  let closedManually = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performChangeGooglePassword(
      browserSession.page,
      browserSession.browser,
      accountInfo,
      callbacks,
      runOptions,
    )
      .then(async () => {
        if (closedManually) return;
        await callbacks?.onSuccess?.('Google 密码已自动更换并更新（老密码已自动备份）');
        try {
          await bringToFront(browserSession.page, accountInfo.email, { reason: 'success' });
        } catch {
          // ignore
        }
      })
      .catch(async (error) => {
        if (closedManually) return;
        if (error instanceof BrowserDisconnectedError) {
          await callbacks?.onError?.(new Error('浏览器连接已断开，自动改密码未完成'));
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
