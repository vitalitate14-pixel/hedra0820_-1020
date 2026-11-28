import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import sqlite3 from 'sqlite3';
import { IPC } from '@main/IPC';
import { db } from '@main/db/DBServer';
import { renderLog } from '@main/helpers/LogsHelper';
import { getMuseInvitePoolState, normalizeInviteEmail } from '@main/modules/MuseInviteStore';
import { firefoxPoolManager } from './manager';
import { OUTLOOK_OWA_LOGIN_URL } from '@main/modules/OutlookMailHelper';
import {
  isOutlookTabInMailbox,
  loginOutlookInFirefoxTab,
  pollOutlookOtpInFirefoxTab,
  snapshotOutlookBaselineInFirefoxTab,
  type OutlookAccountInput,
} from './outlookFlow';
import {
  MUSE_ACTIVATION_SETUP_URL,
  MUSE_PLATFORM_SIGNUP_URL,
  MUSE_STAGE_LABELS,
  collectTabDiagnostics,
  detectMuseStageInTab,
  finishPostOtpStepsInTab,
  redeemMuseInviteInTab,
  submitMuseEmailInTab,
  submitOtpAndConfirmLeaveTab,
  withFirefoxUiLock,
} from './taskRunner';

export type TempMailProvider = 'dual' | 'random' | '10minutemail' | 'itempmails' | 'tempmail' | 'all3';
type ConcreteMailSite = '10minutemail' | 'itempmails' | 'tempmail';

export interface FirefoxBatchSignupConfig {
  /** 注册模式：tempmail=临时邮箱自动取号（默认）；outlook=提供 Outlook 账密+2FA 先登邮箱再注 Muse */
  mode?: 'tempmail' | 'outlook';
  /** outlook 模式下的账号列表 */
  outlookAccounts?: OutlookAccountInput[];
  /** outlook 模式下是否自动跳过已在火狐绑定且 Muse 已同步的邮箱（默认 true） */
  skipBoundOutlook?: boolean;
  totalCount: number;
  instanceCount: number;
  perInstanceConcurrency: number;
  mailTabsPerInstance?: number;
  staggerMinSec: number;
  staggerMaxSec: number;
  tempMailProvider: TempMailProvider;
  autoRedeemInvite?: boolean;
  allowedInviteCodes?: string[];
  holdOnFailure?: boolean;
  closeTempMailOnDone?: boolean;
  closeMuseTabOnDone?: boolean;
  otpTimeoutSec?: number;
  otpResendDelaySec?: number;
  otpRefreshIntervalSec?: number;
  waitSuccessBeforeNext?: boolean;
  /** 注册时每个容器单独弹出一个窗口显示（成功后自动关闭），默认开启 */
  separateSignupWindow?: boolean;
}

export interface FirefoxBatchSignupItem {
  index: number;
  ffInstanceId: string;
  containerName: string;
  cookieStoreId?: string;
  museTabId?: number;
  mailTabId?: number;
  provider: string;
  email?: string;
  stage: string;
  status: 'pending' | 'running' | 'waiting_manual' | 'success' | 'failed';
  error?: string;
}

export interface FirefoxBatchSignupState {
  running: boolean;
  stopping: boolean;
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  waitingManual: number;
  activeSlots: number;
  startedAt?: number;
  finishedAt?: number;
  config?: FirefoxBatchSignupConfig;
  items: FirefoxBatchSignupItem[];
}

interface MailTabHandle {
  site: ConcreteMailSite;
  ffInstanceId: string;
  containerName: string;
  cookieStoreId?: string;
  tabId: number;
  lastEmail?: string;
  preRotatedFrom?: string;
}

interface MailGroupWorkspace {
  ffInstanceId: string;
  groupIndex: number;
  tabs: Partial<Record<ConcreteMailSite, MailTabHandle>>;
  preferredNext: ConcreteMailSite;
  busy: boolean;
}

interface InstanceMailPool {
  ffInstanceId: string;
  groups: MailGroupWorkspace[];
  waiters: Array<(g: MailGroupWorkspace) => void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomInt = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min;

const TEMP_MAIL_URLS: Record<ConcreteMailSite, string> = {
  '10minutemail': 'https://10minutemail.net/',
  itempmails: 'https://itempmails.com/',
  tempmail: 'https://temp-mail.org/zh/',
};

async function readCurrentEmailInTab(
  ffInstanceId: string,
  tabId: number,
  site: ConcreteMailSite,
): Promise<{ email: string; diag: string; isErrorPage: boolean }> {
  return firefoxPoolManager
    .execInSpecificTab(
      ffInstanceId,
      tabId,
      `(() => {
        const title = document.title || '';
        const bodyTxt = (document.body?.innerText || '').slice(0, 600);
        const isErr = /500 Internal Server Error|502 Bad Gateway|503 Service|504 Gateway|Cloudflare|Error 52|无法连接|连接超时/i.test(title + ' ' + bodyTxt);
        const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/;
        if ('${site}' === '10minutemail') {
          const fe = document.querySelector('#fe_text');
          if (fe && fe.value && emailRe.test(fe.value.trim())) {
            return { email: fe.value.trim(), diag: '', isErrorPage: false };
          }
        }
        if ('${site}' === 'itempmails') {
          const el = document.querySelector('#email-address');
          const txt = (el?.textContent || '').trim();
          if (txt && emailRe.test(txt)) {
            return { email: txt.match(emailRe)[0], diag: '', isErrorPage: false };
          }
        }
        if ('${site}' === 'tempmail') {
          const inp = document.querySelector('input#mail');
          const v = (inp?.value || '').trim();
          if (v && !/正在加载|loading/i.test(v) && emailRe.test(v)) {
            return { email: v.match(emailRe)[0], diag: '', isErrorPage: false };
          }
          return { email: '', diag: title + ' | ' + location.href, isErrorPage: isErr };
        }
        const inputs = Array.from(document.querySelectorAll('input'));
        for (const inp of inputs) {
          const v = (inp.value || '').trim();
          if (emailRe.test(v) && !/example\\.com|support@|admin@|no-reply@/i.test(v)) {
            return { email: v.match(emailRe)[0], diag: '', isErrorPage: false };
          }
        }
        const candidates = Array.from(
          document.querySelectorAll('#email-address, #fe_text, [id*="mail"], [class*="mail"], [id*="email"], [class*="email"], code, span')
        );
        for (const el of candidates) {
          if (el.children.length > 2) continue;
          const t = (el.innerText || el.textContent || '').trim();
          if (t.length > 70) continue;
          const m = t.match(emailRe);
          if (m && !/example\\.com|support@|admin@|no-reply@|10minutemail\\.net/i.test(m[0])) {
            return { email: m[0], diag: '', isErrorPage: false };
          }
        }
        return { email: '', diag: title + ' | ' + location.href, isErrorPage: isErr };
      })()`,
      60_000,
    )
    .catch((e: any) => ({ email: '', diag: String(e?.message || e || ''), isErrorPage: false }));
}

async function rotateMailHandleInPage(handle: MailTabHandle): Promise<void> {
  if (handle.site === 'tempmail') {
    await firefoxPoolManager
      .execInSpecificTab(
        handle.ffInstanceId,
        handle.tabId,
        `(() => {
          const delBtn = document.querySelector('button#click-to-delete, .click-to-delete');
          if (delBtn) { delBtn.click(); return true; }
          return false;
        })()`,
        20_000,
      )
      .catch(() => false);
  } else if (handle.site === 'itempmails') {
    await firefoxPoolManager
      .execInSpecificTab(
        handle.ffInstanceId,
        handle.tabId,
        `(() => {
          if (typeof window.refreshEmail === 'function') {
            window.refreshEmail();
            return true;
          }
          const btn = document.querySelector('#btn-random-wrap')
            || Array.from(document.querySelectorAll('button, a')).find((el) => /随机|更换|换一|random|change/i.test((el.innerText || '').trim()));
          if (btn) { btn.click(); return true; }
          return false;
        })()`,
        20_000,
      )
      .catch(() => false);
  } else {
    const clickedNew = await firefoxPoolManager
      .execInSpecificTab(
        handle.ffInstanceId,
        handle.tabId,
        `(() => {
          const link = document.querySelector('a[href*="new.html"]');
          if (link) { link.click(); return true; }
          location.href = 'https://10minutemail.net/new.html';
          return true;
        })()`,
        25_000,
      )
      .catch(() => false);
    if (!clickedNew) {
      await firefoxPoolManager
        .navigateTabInInstance(handle.ffInstanceId, handle.tabId, 'https://10minutemail.net/new.html', true)
        .catch(() => {});
    }
  }
}

async function waitFreshEmailOnHandle(
  handle: MailTabHandle,
  usedEmails: Set<string>,
  isAborted: () => boolean,
  timeoutMs = 180_000,
): Promise<string> {
  // 先在火狐窗口内静默切一下该标签为可见（不抢系统焦点），消除后台未渲染一直转圈的问题
  await withFirefoxUiLock(handle.ffInstanceId, async () => {
    await firefoxPoolManager.pulseTabInInstance(handle.ffInstanceId, handle.tabId, handle.containerName).catch(() => {});
  });

  const initial = await readCurrentEmailInTab(handle.ffInstanceId, handle.tabId, handle.site);
  if (initial.email && !usedEmails.has(initial.email.toLowerCase())) {
    handle.lastEmail = initial.email;
    handle.preRotatedFrom = undefined;
    return initial.email;
  }

  // 若遇到 500 错误页，立即重新导航恢复
  if (initial.isErrorPage) {
    await firefoxPoolManager
      .navigateTabInInstance(handle.ffInstanceId, handle.tabId, TEMP_MAIL_URLS[handle.site], true)
      .catch(() => {});
    await sleep(1200);
  } else {
    const curUsed = initial.email || handle.lastEmail || '';
    if (curUsed && usedEmails.has(curUsed.toLowerCase()) && handle.preRotatedFrom !== curUsed.toLowerCase()) {
      handle.preRotatedFrom = curUsed.toLowerCase();
      await rotateMailHandleInPage(handle);
      await sleep(handle.site === 'itempmails' ? 350 : 700);
    }
  }

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastDiag = initial.diag || '';
  let retriedInPageOnce = false;
  let rotatedCookieOnce = false;

  while (!isAborted() && Date.now() < deadline) {
    const { email, diag, isErrorPage } = await readCurrentEmailInTab(handle.ffInstanceId, handle.tabId, handle.site);
    if (diag) lastDiag = diag;

    if (email && !usedEmails.has(email.toLowerCase())) {
      handle.lastEmail = email;
      handle.preRotatedFrom = undefined;
      return email;
    }

    if (isErrorPage) {
      await sleep(2500);
      await firefoxPoolManager
        .navigateTabInInstance(handle.ffInstanceId, handle.tabId, TEMP_MAIL_URLS[handle.site], true)
        .catch(() => {});
      await sleep(1500);
      continue;
    }

    const elapsed = Date.now() - startedAt;

    if (email && usedEmails.has(email.toLowerCase()) && !retriedInPageOnce && elapsed > 10_000) {
      retriedInPageOnce = true;
      await rotateMailHandleInPage(handle);
    }

    if ((email && usedEmails.has(email.toLowerCase()) || !email) && !rotatedCookieOnce && elapsed > 42_000) {
      rotatedCookieOnce = true;
      const freshContainer = `${handle.containerName.replace(/-r[a-z0-9]+$/, '')}-r${Date.now().toString(36).slice(-3)}`;
      const reopened = await firefoxPoolManager.openContainerTabInInstance(
        handle.ffInstanceId,
        freshContainer,
        TEMP_MAIL_URLS[handle.site],
        { active: true, focusWindow: false, reuseExisting: false },
      );
      if (reopened.ok && reopened.tabId) {
        await firefoxPoolManager.closeTabInInstance(handle.ffInstanceId, handle.tabId).catch(() => {});
        handle.tabId = reopened.tabId;
        handle.containerName = freshContainer;
        handle.cookieStoreId = reopened.cookieStoreId;
        handle.preRotatedFrom = undefined;
      }
    }

    await sleep(500);
  }

  throw new Error(`未能在 ${handle.site} 获取新邮箱${lastDiag ? ` (${lastDiag.slice(0, 70)})` : ''}`);
}

async function pollOtpFromHandle(
  handle: MailTabHandle,
  museTabId: number,
  baselineCodes: Set<string>,
  isAborted: () => boolean,
  options: { timeoutMs?: number; resendDelayMs?: number; refreshIntervalMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  const resendDelayMs = options.resendDelayMs ?? 70_000;
  const refreshIntervalMs = options.refreshIntervalMs ?? 60_000;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastReloadAt = startedAt;
  let resentOtpOnce = false;

  const seenJson = JSON.stringify(Array.from(baselineCodes));

  while (!isAborted() && Date.now() < deadline) {
    if (resendDelayMs > 0 && !resentOtpOnce && Date.now() - startedAt >= resendDelayMs) {
      resentOtpOnce = true;
      await firefoxPoolManager
        .execInSpecificTab(
          handle.ffInstanceId,
          museTabId,
          `(() => {
            const btn = document.querySelector('button[data-pel-click="login_resend_code_click"]')
              || Array.from(document.querySelectorAll('button')).find((b) => /重发|重新发送|resend/i.test((b.innerText || '').trim()));
            if (btn && !btn.disabled) btn.click();
          })()`,
          20_000,
        )
        .catch(() => {});
    }

    if (handle.site === '10minutemail') {
      if (refreshIntervalMs > 0 && Date.now() - lastReloadAt >= refreshIntervalMs) {
        lastReloadAt = Date.now();
        await firefoxPoolManager
          .execInSpecificTab(
            handle.ffInstanceId,
            handle.tabId,
            `(() => {
              if (location.pathname.includes('readmail.html')) {
                const backLink = document.querySelector('a[href="index.html"], a[href="/"], a[href*="10minutemail.net/"]');
                if (backLink) backLink.click(); else history.back();
                return;
              }
              const refEl = document.querySelector('#refresh, .refresh, a[onclick*="refresh"], button[onclick*="refresh"]')
                || Array.from(document.querySelectorAll('a, button')).find((el) => /refresh|刷新|check mail|更新/i.test((el.innerText || el.getAttribute('title') || el.getAttribute('aria-label') || '').trim()));
              if (refEl) refEl.click();
            })()`,
            25_000,
          )
          .catch(() => {});
        await sleep(800);
      }

      const mailCheck = await firefoxPoolManager
        .execInSpecificTab(
          handle.ffInstanceId,
          handle.tabId,
          `(() => {
            return (async () => {
              const seen = new Set(${seenJson});
              const pickNew = (arr) => (arr || []).find((c) => /^\\d{6}$/.test(c) && !seen.has(c)) || '';
              const links = Array.from(document.querySelectorAll('#maillist a[href*="readmail.html"], table a[href*="readmail.html"]'));
              const matching = links.filter((a) => {
                const hrefVal = a.getAttribute('href') || '';
                if (hrefVal.includes('mid=welcome')) return false;
                const txt = ((a.textContent || '') + ' ' + (a.closest('tr')?.textContent || '')).trim();
                return /muse|meta|code|verify|验证|confirm/i.test(txt);
              });
              if (matching.length === 0) return { code: '', fallbackHref: '' };

              for (const hit of matching) {
                const rowTxt = ((hit.textContent || '') + ' ' + (hit.closest('tr')?.textContent || '')).trim();
                const rowCodes = rowTxt.match(/\\b(\\d{6})\\b/g) || [];
                const c = pickNew(rowCodes);
                if (c) return { code: c, fallbackHref: '' };
              }

              let fallbackHref = '';
              for (const hit of matching.slice(0, 5)) {
                const rawHref = hit.getAttribute('href') || '';
                if (!rawHref) continue;
                const fullUrl = rawHref.startsWith('http') ? rawHref : ('https://10minutemail.net/' + rawHref.replace(/^\\//, ''));
                try {
                  const resp = await fetch(fullUrl, { credentials: 'include', cache: 'no-store' });
                  if (resp.ok) {
                    const html = await resp.text();
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    const bodyTxt = doc.body?.innerText || doc.body?.textContent || html;
                    const bodyCodes = bodyTxt.match(/\\b(\\d{6})\\b/g) || [];
                    const c = pickNew(bodyCodes);
                    if (c) return { code: c, fallbackHref: '' };
                  } else if (!fallbackHref) {
                    fallbackHref = rawHref;
                  }
                } catch (_) {
                  if (!fallbackHref) fallbackHref = rawHref;
                }
              }
              return { code: '', fallbackHref };
            })();
          })()`,
          30_000,
        )
        .catch(() => ({ code: '', fallbackHref: '' }));

      if (mailCheck?.code && /^\d{6}$/.test(mailCheck.code) && !baselineCodes.has(mailCheck.code)) {
        return mailCheck.code;
      }

      if (mailCheck?.fallbackHref) {
        const fullUrl = mailCheck.fallbackHref.startsWith('http')
          ? mailCheck.fallbackHref
          : `https://10minutemail.net/${mailCheck.fallbackHref.replace(/^\//, '')}`;
        await firefoxPoolManager.navigateTabInInstance(handle.ffInstanceId, handle.tabId, fullUrl, true);
        await sleep(1500);
        const code = await firefoxPoolManager
          .execInSpecificTab(
            handle.ffInstanceId,
            handle.tabId,
            `(() => {
              const t = document.body?.innerText || '';
              return t.match(/\\b(\\d{6})\\b/g) || [];
            })()`,
            30_000,
          )
          .catch(() => [] as string[]);
        const valid = (Array.isArray(code) ? code : []).find((c) => /^\d{6}$/.test(c) && !baselineCodes.has(c));
        await firefoxPoolManager
          .navigateTabInInstance(handle.ffInstanceId, handle.tabId, 'https://10minutemail.net/', false)
          .catch(() => {});
        if (valid) return valid;
      }
    } else if (handle.site === 'itempmails') {
      const codes = await firefoxPoolManager
        .execInSpecificTab(
          handle.ffInstanceId,
          handle.tabId,
          `(() => {
            return (async () => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              const seen = new Set(${seenJson});
              const pickNew = (arr) => (arr || []).filter((c) => /^\\d{6}$/.test(c) && !seen.has(c));
              const list = document.querySelector('#mail-list');
              if (!list) return [];
              const items = Array.from(list.children).filter((el) => el.id !== 'empty-msg');
              if (items.length === 0) return [];
              const matching = items.filter((el) => /muse|meta|验证码|verification|code|confirm/i.test(el.innerText || ''));
              const targets = matching.length > 0 ? matching : items;
              for (const hit of targets.slice(0, 4)) {
                const subjCodes = pickNew((hit.innerText || '').match(/\\b(\\d{6})\\b/g) || []);
                if (subjCodes.length > 0) return subjCodes;
              }
              for (const hit of targets.slice(0, 4)) {
                hit.click();
                await wait(450);
                const detailCol = document.querySelector('#detail-placeholder')?.parentElement;
                const parts = [];
                if (detailCol) parts.push(detailCol.innerText || '');
                parts.push(list.innerText || '');
                for (const f of Array.from(document.querySelectorAll('iframe'))) {
                  try {
                    if (f.contentDocument?.body?.innerText) parts.push(f.contentDocument.body.innerText);
                  } catch {}
                }
                const found = pickNew(parts.join('\\n').match(/\\b(\\d{6})\\b/g) || []);
                if (found.length > 0) return found;
              }
              return [];
            })();
          })()`,
          20_000,
        )
        .catch(() => [] as string[]);

      const valid = (Array.isArray(codes) ? codes : []).find((c) => /^\d{6}$/.test(c) && !baselineCodes.has(c));
      if (valid) return valid;
    } else if (handle.site === 'tempmail') {
      if (refreshIntervalMs > 0 && Date.now() - lastReloadAt >= refreshIntervalMs) {
        lastReloadAt = Date.now();
        await firefoxPoolManager
          .execInSpecificTab(
            handle.ffInstanceId,
            handle.tabId,
            `(() => {
              const refBtn = document.querySelector('a#click-to-refresh, .click-to-refresh');
              if (refBtn) refBtn.click();
            })()`,
            20_000,
          )
          .catch(() => {});
        await sleep(600);
      }

      const codes = await firefoxPoolManager
        .execInSpecificTab(
          handle.ffInstanceId,
          handle.tabId,
          `(() => {
            return (async () => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              const seen = new Set(${seenJson});
              const pickNew = (arr) => (arr || []).filter((c) => /^\\d{6}$/.test(c) && !seen.has(c));
              const container = document.querySelector('div.inbox-area.maillist .inbox-dataList, .inbox-dataList');
              if (!container) return [];
              const candidates = Array.from(container.querySelectorAll('li, a[href*="/view/"], .inbox-dataList > div')).filter((el) => {
                if (el.classList.contains('title-subject') || el.classList.contains('inbox-empty')) return false;
                const t = (el.innerText || '').trim();
                return t.length > 0 && !/^(发件人|主题|查看|sender|subject|view)$/i.test(t);
              });
              if (candidates.length === 0) return [];
              const matching = candidates.filter((el) => /muse|meta|验证码|verification|code|confirm/i.test(el.innerText || ''));
              const targets = matching.length > 0 ? matching : candidates;
              for (const hit of targets.slice(0, 4)) {
                const previewCodes = pickNew((hit.innerText || '').match(/\\b(\\d{6})\\b/g) || []);
                if (previewCodes.length > 0) return previewCodes;
              }
              for (const hit of targets.slice(0, 4)) {
                const viewLink = hit.matches('a[href*="/view/"]') ? hit : hit.querySelector('a[href*="/view/"]');
                const href = viewLink?.getAttribute('href') || '';
                if (href) {
                  try {
                    const fullUrl = href.startsWith('http') ? href : (location.origin + href);
                    const resp = await fetch(fullUrl, { credentials: 'include', cache: 'no-store' });
                    if (resp.ok) {
                      const html = await resp.text();
                      const doc = new DOMParser().parseFromString(html, 'text/html');
                      const txt = doc.querySelector('.inbox-data-content-intro')?.innerText || doc.body?.innerText || html;
                      const fetchedCodes = pickNew(txt.match(/\\b(\\d{6})\\b/g) || []);
                      if (fetchedCodes.length > 0) return fetchedCodes;
                    }
                  } catch (_) {}
                }

                (viewLink || hit).click();
                await wait(750);
                const parts = [
                  document.querySelector('.inbox-data-content-intro')?.innerText || '',
                  document.querySelector('div.inbox-area.maillist')?.innerText || '',
                ];
                for (const f of Array.from(document.querySelectorAll('iframe'))) {
                  try {
                    if (f.contentDocument?.body?.innerText) parts.push(f.contentDocument.body.innerText);
                  } catch {}
                }
                const found = pickNew(parts.join('\\n').match(/\\b(\\d{6})\\b/g) || []);
                if (found.length > 0) return found;
                const backBtn = document.querySelector('a.backToList, a[href="/zh/"], a[href="/"]');
                if (backBtn) {
                  backBtn.click();
                  await wait(400);
                }
              }
              return [];
            })();
          })()`,
          25_000,
        )
        .catch(() => [] as string[]);

      const valid = (Array.isArray(codes) ? codes : []).find((c) => /^\d{6}$/.test(c) && !baselineCodes.has(c));
      if (valid) return valid;
    }

    await sleep(1100);
  }
  throw new Error(`等待 ${handle.site} 验证码超时`);
}

async function persistAccountAndBindContainer(opts: {
  email: string;
  password?: string;
  twoFactorCode?: string;
  ffInstanceId: string;
  containerName: string;
  cookieStoreId?: string;
}): Promise<number | undefined> {
  const savedAcc = await db.Account.upsertAccountCredentials({
    email: opts.email,
    password: opts.password,
    twoFactorCode: opts.twoFactorCode,
  });
  if (savedAcc?.id) {
    firefoxPoolManager.bindContainerToAccount({
      accountId: savedAcc.id,
      email: opts.email,
      ffInstanceId: opts.ffInstanceId,
      containerName: opts.containerName,
      cookieStoreId: opts.cookieStoreId,
    });
    try {
      IPC.send('accountDataChange');
    } catch {}
    return savedAcc.id;
  }
  return undefined;
}

/** 从指定火狐 Profile 的 cookies.sqlite (含 WAL) 中找出拥有 muse.ai 正式登录凭证 hatch_sess 的容器 userContextId */
async function findHatchSessUidsInProfile(profileDir: string): Promise<Set<number>> {
  const validUids = new Set<number>();
  const ckSrc = join(profileDir, 'cookies.sqlite');
  if (!existsSync(ckSrc)) return validUids;

  const tmpDir = mkdtempSync(join(tmpdir(), 'ff-recover-ck-'));
  try {
    for (const ext of ['', '-wal', '-shm']) {
      if (existsSync(ckSrc + ext)) {
        copyFileSync(ckSrc + ext, join(tmpDir, 'cookies.sqlite' + ext));
      }
    }
    const dbFile = join(tmpDir, 'cookies.sqlite');
    const rows = await new Promise<Array<{ originAttributes: string }>>((resolve) => {
      const conn = new sqlite3.Database(dbFile, sqlite3.OPEN_READONLY, (err) => {
        if (err) return resolve([]);
        conn.all(
          "SELECT DISTINCT originAttributes FROM moz_cookies WHERE host LIKE '%muse.ai%' AND name = 'hatch_sess'",
          (qErr, resRows: any[]) => {
            conn.close(() => resolve(qErr || !Array.isArray(resRows) ? [] : resRows));
          },
        );
      });
    });
    for (const r of rows) {
      const oa = String(r?.originAttributes || '');
      const m = oa.match(/userContextId=(\d+)/);
      if (m) validUids.add(Number(m[1]));
    }
  } catch {
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
  return validUids;
}

class FirefoxBatchSignupRunner {
  private state: FirefoxBatchSignupState = {
    running: false,
    stopping: false,
    total: 0,
    completed: 0,
    succeeded: 0,
    failed: 0,
    waitingManual: 0,
    activeSlots: 0,
    items: [],
  };

  private aborted = false;
  private launchGateByInst = new Map<string, Promise<void>>();
  private lastLaunchAtByInst = new Map<string, number>();
  private mailPoolsByInst = new Map<string, InstanceMailPool>();
  private manualAbandonSet = new Set<number>();
  private currentBatchId = '';
  private usedEmails = new Set<string>();
  private usedOtpCodes = new Set<string>();
  private outlookCredsByIndex = new Map<number, OutlookAccountInput>();
  /** 本批次排查目录：run.log + 卡住快照(json/jpg) */
  private debugDir = '';

  private diagLog(line: string) {
    if (!this.debugDir) return;
    try {
      appendFileSync(join(this.debugDir, 'run.log'), `${new Date().toLocaleTimeString()} ${line}\n`);
    } catch {}
  }

  /** 保存卡住现场：页面阶段/文字/按钮/输入框 + 截图，便于定位真实卡点 */
  private async saveStuckSnapshot(item: FirefoxBatchSignupItem, tabId: number | undefined, reason: string) {
    this.diagLog(`#${item.index} ${item.ffInstanceId}/${item.containerName} ${item.email || ''} 卡住快照: ${reason}`);
    if (!this.debugDir || !tabId) return;
    try {
      const safe = reason.replace(/[^\w\u4e00-\u9fa5#-]+/g, '_').slice(0, 40);
      const base = join(this.debugDir, `${String(item.index).padStart(3, '0')}-${Date.now()}-${safe}`);
      const diag = await collectTabDiagnostics(item.ffInstanceId, tabId).catch((e: any) => ({ error: String(e?.message || e) }));
      writeFileSync(
        `${base}.json`,
        JSON.stringify(
          { index: item.index, ffInstanceId: item.ffInstanceId, container: item.containerName, email: item.email, provider: item.provider, reason, uiStage: item.stage, diag },
          null,
          2,
        ),
      );
      const jpg = await firefoxPoolManager.captureTabJpeg(item.ffInstanceId, tabId).catch(() => null);
      if (jpg) writeFileSync(`${base}.jpg`, Buffer.from(jpg, 'base64'));
    } catch (e: any) {
      this.diagLog(`#${item.index} 保存快照失败: ${e?.message || e}`);
    }
  }

  getState(): FirefoxBatchSignupState {
    return {
      ...this.state,
      items: this.state.items.map((it) => ({ ...it })),
    };
  }

  stop(): FirefoxBatchSignupState {
    if (this.state.running) {
      this.aborted = true;
      this.state.stopping = true;
      for (const pool of this.mailPoolsByInst.values()) {
        while (pool.waiters.length > 0) {
          const w = pool.waiters.shift();
          if (w && pool.groups[0]) w(pool.groups[0]);
        }
      }
      renderLog('[FirefoxBatchSignup] 收到停止请求，正在中止队列…', 'warn');
    }
    return this.getState();
  }

  private recomputeWaitingManual() {
    this.state.waitingManual = this.state.items.filter((it) => it.status === 'waiting_manual').length;
  }

  /** 支持对单行任务执行：一键定位 Muse 页、一键定位邮箱页、手动点重发验证码、放弃关页 */
  async performItemAction(payload: {
    index: number;
    action: 'focus_muse' | 'focus_mail' | 'resend_otp' | 'abandon';
  }): Promise<{ ok: boolean; message?: string; error?: string; state: FirefoxBatchSignupState }> {
    const item = this.state.items.find((it) => it.index === Number(payload.index));
    if (!item) {
      return { ok: false, error: '未找到该注册项', state: this.getState() };
    }

    if (payload.action === 'focus_muse') {
      if (!item.museTabId && !item.containerName) {
        return { ok: false, error: '该项尚未打开 Muse 标签页', state: this.getState() };
      }
      const res = await firefoxPoolManager.focusSpecificTab(item.ffInstanceId, item.museTabId, item.containerName);
      return { ok: res.ok, message: '已置前并切换到该账号 Muse 页面', error: res.error, state: this.getState() };
    }

    if (payload.action === 'focus_mail') {
      if (!item.mailTabId) {
        return { ok: false, error: '当前没有关联的临时邮箱标签页', state: this.getState() };
      }
      const res = await firefoxPoolManager.focusSpecificTab(item.ffInstanceId, item.mailTabId);
      return { ok: res.ok, message: '已置前并切换到对应临时邮箱页面', error: res.error, state: this.getState() };
    }

    if (payload.action === 'resend_otp') {
      if (!item.museTabId) {
        return { ok: false, error: '该项没有打开的 Muse 标签页', state: this.getState() };
      }
      const clicked = await firefoxPoolManager
        .execInSpecificTab(
          item.ffInstanceId,
          item.museTabId,
          `(() => {
            const btn = document.querySelector('button[data-pel-click="login_resend_code_click"]')
              || Array.from(document.querySelectorAll('button')).find((b) => /重发|重新发送|resend/i.test((b.innerText || '').trim()));
            if (btn && !btn.disabled) { btn.click(); return true; }
            return false;
          })()`,
          12_000,
        )
        .catch(() => false);
      return {
        ok: Boolean(clicked),
        message: clicked ? '已在 Muse 页面点击重新发送验证码' : undefined,
        error: clicked ? undefined : '当前页面未找到可点击的「重发验证码」按钮（可能冷却倒计时中，可点定位查看）',
        state: this.getState(),
      };
    }

    if (payload.action === 'abandon') {
      this.manualAbandonSet.add(item.index);
      if (item.museTabId) {
        await firefoxPoolManager.closeTabInInstance(item.ffInstanceId, item.museTabId).catch(() => {});
        item.museTabId = undefined;
      }
      if (item.status === 'waiting_manual') {
        item.status = 'failed';
        item.error = '已手动放弃并关闭标签页';
        item.stage = '已放弃';
        this.state.failed += 1;
        this.state.completed += 1;
        this.recomputeWaitingManual();
      }
      return { ok: true, message: '已放弃该项并关闭残留标签页', state: this.getState() };
    }

    return { ok: false, error: '未知操作', state: this.getState() };
  }

  private async borrowMailGroup(instId: string): Promise<MailGroupWorkspace> {
    const pool = this.mailPoolsByInst.get(instId);
    if (!pool || pool.groups.length === 0) {
      throw new Error(`实例 ${instId} 尚未初始化邮箱池`);
    }
    const free = pool.groups.find((g) => !g.busy);
    if (free) {
      free.busy = true;
      return free;
    }
    return new Promise<MailGroupWorkspace>((resolve, reject) => {
      pool.waiters.push((g) => {
        if (this.aborted) {
          reject(new Error('任务已停止'));
          return;
        }
        g.busy = true;
        resolve(g);
      });
    });
  }

  private releaseMailGroup(group: MailGroupWorkspace): void {
    const pool = this.mailPoolsByInst.get(group.ffInstanceId);
    if (pool && pool.waiters.length > 0 && !this.aborted) {
      const next = pool.waiters.shift()!;
      next(group);
      return;
    }
    group.busy = false;
  }

  private withLaunchGate<T>(
    instId: string,
    minSec: number,
    maxSec: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    const run = async () => {
      if (this.aborted) throw new Error('任务已停止');
      const lastAt = this.lastLaunchAtByInst.get(instId) || 0;
      if (lastAt > 0) {
        const delayMs = randomInt(
          Math.max(0, Math.round(minSec * 1000)),
          Math.max(Math.round(minSec * 1000), Math.round(maxSec * 1000)),
        );
        const elapsed = Date.now() - lastAt;
        if (elapsed < delayMs) {
          await sleep(delayMs - elapsed);
        }
      }
      if (this.aborted) throw new Error('任务已停止');
      try {
        return await fn();
      } finally {
        this.lastLaunchAtByInst.set(instId, Date.now());
      }
    };
    const prevGate = this.launchGateByInst.get(instId) || Promise.resolve();
    const next = prevGate.then(run, run);
    this.launchGateByInst.set(
      instId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  private async ensureMailHandle(
    ws: MailGroupWorkspace,
    site: ConcreteMailSite,
    runTag: string,
  ): Promise<MailTabHandle> {
    const existing = ws.tabs[site];
    if (existing) return existing;

    const siteTag = site === '10minutemail' ? '10m' : site === 'itempmails' ? 'it' : 'tm';
    const containerName = `mail-${runTag}-${ws.ffInstanceId}-g${ws.groupIndex}-${siteTag}`;
    // 使用 active: true + focusWindow: false，让火狐窗口内部渲染完页面避免后台一直转圈，同时绝不抢电脑鼠标焦点！
    const res = await firefoxPoolManager.openContainerTabInInstance(
      ws.ffInstanceId,
      containerName,
      TEMP_MAIL_URLS[site],
      { active: true, focusWindow: false, reuseExisting: true },
    );
    if (!res.ok || !res.tabId) {
      throw new Error(res.error || `打开 ${site} 标签页失败`);
    }
    const handle: MailTabHandle = {
      site,
      ffInstanceId: ws.ffInstanceId,
      containerName,
      cookieStoreId: res.cookieStoreId,
      tabId: res.tabId,
    };
    ws.tabs[site] = handle;
    return handle;
  }

  private async acquireEmailFromGroup(
    ws: MailGroupWorkspace,
    mode: TempMailProvider,
    runTag: string,
    excludeSite?: ConcreteMailSite,
  ): Promise<{ handle: MailTabHandle; email: string }> {
    const sitesToUse: ConcreteMailSite[] =
      mode === '10minutemail'
        ? ['10minutemail']
        : mode === 'itempmails'
          ? ['itempmails']
          : mode === 'tempmail'
            ? ['tempmail']
            : mode === 'all3'
              ? (['10minutemail', 'itempmails', 'tempmail'].filter((s) => s !== excludeSite) as ConcreteMailSite[])
              : (['10minutemail', 'itempmails'].filter((s) => s !== excludeSite) as ConcreteMailSite[]);

    if (sitesToUse.length === 1) {
      const h = await this.ensureMailHandle(ws, sitesToUse[0], runTag);
      const email = await waitFreshEmailOnHandle(h, this.usedEmails, () => this.aborted, 180_000);
      this.usedEmails.add(email.toLowerCase());
      return { handle: h, email };
    }

    const handles = await Promise.all(
      sitesToUse.map((s) => this.ensureMailHandle(ws, s, runTag).catch(() => null)),
    );
    const liveHandles = handles.filter((h): h is MailTabHandle => Boolean(h));
    if (liveHandles.length === 0) {
      throw new Error('双站临时邮箱页面均无法打开');
    }

    liveHandles.sort((a, b) => (a.site === ws.preferredNext ? -1 : b.site === ws.preferredNext ? 1 : 0));

    for (const h of liveHandles) {
      const quick = await readCurrentEmailInTab(h.ffInstanceId, h.tabId, h.site);
      if (quick.email && !this.usedEmails.has(quick.email.toLowerCase())) {
        h.lastEmail = quick.email;
        h.preRotatedFrom = undefined;
        this.usedEmails.add(quick.email.toLowerCase());
        const curIdx = sitesToUse.indexOf(h.site);
        ws.preferredNext = sitesToUse[(curIdx + 1) % sitesToUse.length];
        return { handle: h, email: quick.email };
      }
    }

    let settled = false;
    try {
      const winner = await Promise.any(
        liveHandles.map(async (h) => {
          const email = await waitFreshEmailOnHandle(
            h,
            this.usedEmails,
            () => this.aborted || settled,
            180_000,
          );
          return { handle: h, email };
        }),
      );
      settled = true;
      this.usedEmails.add(winner.email.toLowerCase());
      const curIdx = sitesToUse.indexOf(winner.handle.site);
      ws.preferredNext = sitesToUse[(curIdx + 1) % sitesToUse.length];
      return winner;
    } catch (aggErr: any) {
      settled = true;
      const subErrs = Array.isArray(aggErr?.errors)
        ? aggErr.errors.map((e: any) => String(e?.message || e)).join('；')
        : String(aggErr?.message || aggErr);
      throw new Error(`双站取邮箱均受限超时：${subErrs.slice(0, 110)}`);
    }
  }

  /** 打开并预热 platform.muse.ai 输入框（窗口内静默露面一次防白屏转圈，超时前自动刷新兜底） */
  private async prepareMuseSignupTab(
    item: FirefoxBatchSignupItem,
    existingMuseTabId?: number,
    newWindow = false,
  ): Promise<{ museTabId: number; cookieStoreId?: string }> {
    let museTabId = existingMuseTabId;
    let cookieStoreId = item.cookieStoreId;

    if (!museTabId) {
      const museRes = await firefoxPoolManager.openContainerTabInInstance(
        item.ffInstanceId,
        item.containerName,
        MUSE_PLATFORM_SIGNUP_URL,
        { active: true, focusWindow: false, reuseExisting: false, newWindow },
      );
      if (!museRes.ok || !museRes.tabId) {
        throw new Error(museRes.error || '打开 platform.muse.ai 失败');
      }
      museTabId = museRes.tabId;
      cookieStoreId = museRes.cookieStoreId;
      item.museTabId = museTabId;
      if (cookieStoreId) item.cookieStoreId = cookieStoreId;
    } else {
      await firefoxPoolManager.navigateTabInInstance(
        item.ffInstanceId,
        museTabId,
        MUSE_PLATFORM_SIGNUP_URL,
        true,
      );
    }

    item.museTabId = museTabId;
    if (cookieStoreId) item.cookieStoreId = cookieStoreId;

    const startedAt = Date.now();
    const readyDeadline = startedAt + 60_000;
    let reloadedOnce = false;

    while (!this.aborted && Date.now() < readyDeadline) {
      const st = await detectMuseStageInTab(item.ffInstanceId, museTabId);
      if (st === 'email' || st === 'otp' || st === 'birthday' || st === 'chat') {
        break;
      }
      if (!reloadedOnce && Date.now() - startedAt > 16_000) {
        reloadedOnce = true;
        await firefoxPoolManager
          .navigateTabInInstance(item.ffInstanceId, museTabId, MUSE_PLATFORM_SIGNUP_URL, true)
          .catch(() => {});
      }
      await sleep(450);
    }

    return { museTabId, cookieStoreId };
  }

  async start(rawConfig: Partial<FirefoxBatchSignupConfig>): Promise<{ ok: boolean; error?: string; state: FirefoxBatchSignupState }> {
    if (this.state.running) {
      return { ok: false, error: '已有火狐批量注册任务正在运行', state: this.getState() };
    }

    const mode: 'tempmail' | 'outlook' = rawConfig.mode === 'outlook' ? 'outlook' : 'tempmail';
    const skipBoundOutlook = rawConfig.skipBoundOutlook !== false;
    const rawOutlookList = Array.isArray(rawConfig.outlookAccounts) ? rawConfig.outlookAccounts : [];
    const seenOutlook = new Set<string>();
    let outlookAccounts: OutlookAccountInput[] = [];
    if (mode === 'outlook') {
      for (const acc of rawOutlookList) {
        const email = String(acc?.email || '').trim();
        if (!email || !email.includes('@')) continue;
        const low = email.toLowerCase();
        if (seenOutlook.has(low)) continue;
        seenOutlook.add(low);
        outlookAccounts.push({
          email,
          password: String(acc?.password || '').trim(),
          twoFactorCode: String(acc?.twoFactorCode || '').trim() || undefined,
        });
      }
      if (outlookAccounts.length === 0) {
        return { ok: false, error: '请先输入至少 1 个有效的 Outlook 邮箱账号', state: this.getState() };
      }
    }

    let ffState = await firefoxPoolManager.getState();
    const bindingByEmail = new Map<string, any>();
    for (const b of Object.values(ffState.bindings || {})) {
      if (b?.email) bindingByEmail.set(String(b.email).trim().toLowerCase(), b);
    }
    if (mode === 'outlook' && skipBoundOutlook) {
      const before = outlookAccounts.length;
      outlookAccounts = outlookAccounts.filter((acc) => {
        const b = bindingByEmail.get(acc.email.toLowerCase());
        return !(b && b.museSyncedAt);
      });
      if (outlookAccounts.length === 0) {
        return {
          ok: false,
          error: `输入的 ${before} 个 Outlook 账号均已在火狐中完成 Muse 同步绑定（如需重跑请关闭「跳过已绑定」）`,
          state: this.getState(),
        };
      }
    }

    const totalCount =
      mode === 'outlook'
        ? outlookAccounts.length
        : Math.max(1, Math.min(500, Math.floor(Number(rawConfig.totalCount) || 10)));
    const instanceCount = Math.max(1, Math.min(16, Math.floor(Number(rawConfig.instanceCount) || 2)));
    const perInstanceConcurrency = Math.max(1, Math.min(30, Math.floor(Number(rawConfig.perInstanceConcurrency) || (mode === 'outlook' ? 3 : 5))));
    const mailTabsPerInstance = Math.max(1, Math.min(10, Math.floor(Number(rawConfig.mailTabsPerInstance) || 1)));
    const staggerMinSec = Math.max(0, Number(rawConfig.staggerMinSec ?? 1));
    const staggerMaxSec = Math.max(staggerMinSec, Number(rawConfig.staggerMaxSec ?? 2));
    const tempMailProvider: TempMailProvider =
      rawConfig.tempMailProvider === '10minutemail' ||
      rawConfig.tempMailProvider === 'itempmails' ||
      rawConfig.tempMailProvider === 'tempmail' ||
      rawConfig.tempMailProvider === 'all3' ||
      rawConfig.tempMailProvider === 'random'
        ? rawConfig.tempMailProvider
        : 'dual';
    const allowedInviteCodes = Array.isArray(rawConfig.allowedInviteCodes)
      ? rawConfig.allowedInviteCodes.map((c) => String(c || '').trim()).filter(Boolean)
      : [];

    const otpTimeoutSec = Math.max(15, Math.min(1800, Number(rawConfig.otpTimeoutSec ?? 600)));
    const otpResendDelaySec = Math.max(0, Math.min(600, Number(rawConfig.otpResendDelaySec ?? 70)));
    const otpRefreshIntervalSec = Math.max(0, Math.min(300, Number(rawConfig.otpRefreshIntervalSec ?? 60)));
    const waitSuccessBeforeNext = rawConfig.waitSuccessBeforeNext !== false;

    const config: FirefoxBatchSignupConfig = {
      mode,
      skipBoundOutlook,
      totalCount,
      instanceCount,
      perInstanceConcurrency,
      mailTabsPerInstance,
      staggerMinSec,
      staggerMaxSec,
      tempMailProvider,
      autoRedeemInvite: rawConfig.autoRedeemInvite !== false,
      allowedInviteCodes,
      holdOnFailure: rawConfig.holdOnFailure !== false,
      closeTempMailOnDone: rawConfig.closeTempMailOnDone !== false,
      closeMuseTabOnDone: Boolean(rawConfig.closeMuseTabOnDone),
      otpTimeoutSec,
      otpResendDelaySec,
      otpRefreshIntervalSec,
      waitSuccessBeforeNext,
      separateSignupWindow: rawConfig.separateSignupWindow !== false,
    };

    while (ffState.instances.length < instanceCount) {
      ffState = await firefoxPoolManager.createInstance();
    }
    const targetInstances = ffState.instances.slice(0, instanceCount).map((i) => i.id);

    const runTag = Date.now().toString(36).slice(-4);
    this.outlookCredsByIndex.clear();
    const items: FirefoxBatchSignupItem[] =
      mode === 'outlook'
        ? outlookAccounts.map((acc, i) => {
            const existingBinding = bindingByEmail.get(acc.email.toLowerCase());
            const instId =
              existingBinding?.ffInstanceId && targetInstances.includes(existingBinding.ffInstanceId)
                ? existingBinding.ffInstanceId
                : targetInstances[i % targetInstances.length];
            const containerName = existingBinding?.containerName || `outlook-reg-${runTag}-${i + 1}`;
            this.outlookCredsByIndex.set(i + 1, acc);
            return {
              index: i + 1,
              ffInstanceId: instId,
              containerName,
              cookieStoreId: existingBinding?.cookieStoreId,
              email: acc.email,
              provider: acc.twoFactorCode ? 'Outlook+2FA' : 'Outlook',
              stage: '排队中',
              status: 'pending',
            };
          })
        : Array.from({ length: totalCount }, (_, i) => {
            const instId = targetInstances[i % targetInstances.length];
            return {
              index: i + 1,
              ffInstanceId: instId,
              containerName: `muse-reg-${runTag}-${i + 1}`,
              provider: tempMailProvider === 'dual' || tempMailProvider === 'random' ? '双站热备' : tempMailProvider,
              stage: '排队中',
              status: 'pending',
            };
          });

    this.aborted = false;
    this.launchGateByInst.clear();
    this.lastLaunchAtByInst.clear();
    this.mailPoolsByInst.clear();
    this.manualAbandonSet.clear();
    this.usedEmails.clear();
    this.usedOtpCodes.clear();
    this.currentBatchId = `ff-signup-${runTag}`;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      this.debugDir = join(app.getPath('userData'), 'firefox-signup-debug', `${stamp}-${runTag}`);
      mkdirSync(this.debugDir, { recursive: true });
    } catch {
      this.debugDir = '';
    }

    if (mode !== 'outlook') {
      for (const instId of targetInstances) {
        const groups: MailGroupWorkspace[] = Array.from({ length: mailTabsPerInstance }, (_, gIdx) => ({
          ffInstanceId: instId,
          groupIndex: gIdx + 1,
          tabs: {},
          preferredNext: gIdx % 2 === 0 ? '10minutemail' : 'itempmails',
          busy: false,
        }));
        this.mailPoolsByInst.set(instId, {
          ffInstanceId: instId,
          groups,
          waiters: [],
        });
      }
    }

    this.state = {
      running: true,
      stopping: false,
      total: totalCount,
      completed: 0,
      succeeded: 0,
      failed: 0,
      waitingManual: 0,
      activeSlots: 0,
      startedAt: Date.now(),
      config,
      items,
    };

    renderLog(
      mode === 'outlook'
        ? `[FirefoxBatchSignup] 启动 Outlook 账密批量注册：总数 ${totalCount} | 火狐 ${targetInstances.join(', ')} | 每窗并发 ${perInstanceConcurrency}`
        : `[FirefoxBatchSignup] 启动并发注册：总数 ${totalCount} | 火狐 ${targetInstances.join(', ')} | 每窗并发 ${perInstanceConcurrency} | 每窗常驻邮箱 ${mailTabsPerInstance} 组 | 邮箱模式 ${tempMailProvider}`,
      'info',
    );

    void this.runQueue(targetInstances, config, runTag);
    return { ok: true, state: this.getState() };
  }

  private async runQueue(targetInstances: string[], config: FirefoxBatchSignupConfig, runTag: string): Promise<void> {
    try {
      await Promise.all(
        targetInstances.map(async (instId) => {
          try {
            await firefoxPoolManager.ensureInstanceReady(instId, { background: false });
            const cleaned = await firefoxPoolManager.cleanupStaleSignupTabs(instId);
            if (cleaned > 0) {
              renderLog(`[FirefoxBatchSignup] 实例 ${instId} 启动前已自动清理 ${cleaned} 个残留无用标签页`, 'info');
            }
          } catch (e: any) {
            renderLog(`[FirefoxBatchSignup] 实例 ${instId} 启动失败: ${e?.message || e}`, 'error');
          }
        }),
      );

      let cursor = 0;
      const takeNextForInstance = (instId: string): FirefoxBatchSignupItem | null => {
        if (this.aborted) return null;
        const owned = this.state.items.find((it) => it.status === 'pending' && it.ffInstanceId === instId);
        if (owned) return owned;
        while (cursor < this.state.items.length) {
          const item = this.state.items[cursor++];
          if (item.status === 'pending') {
            item.ffInstanceId = instId;
            return item;
          }
        }
        return null;
      };

      const workerLoop = async (instId: string, slotIndex: number) => {
        if (slotIndex > 1) {
          await sleep((slotIndex - 1) * 200);
        }
        while (!this.aborted) {
          const item = takeNextForInstance(instId);
          if (!item) break;
          await this.runSingleItem(item, config, runTag);
        }
      };

      const workers: Promise<void>[] = [];
      // 每个并发槽位各自串行：当前账号完成（成功 / 放弃）后才补下一个；卡住时该槽位原地等待，不影响其它槽位
      const effectivePerInstanceConcurrency = config.perInstanceConcurrency;
      for (let slot = 0; slot < effectivePerInstanceConcurrency; slot++) {
        for (const instId of targetInstances) {
          workers.push(workerLoop(instId, slot + 1));
        }
      }
      await Promise.all(workers);
    } finally {
      if (config.closeTempMailOnDone) {
        for (const pool of this.mailPoolsByInst.values()) {
          for (const g of pool.groups) {
            for (const h of Object.values(g.tabs)) {
              if (h?.tabId) {
                await firefoxPoolManager.closeTabInInstance(h.ffInstanceId, h.tabId).catch(() => {});
              }
            }
          }
        }
      }
      this.state.running = false;
      this.state.stopping = false;
      this.state.finishedAt = Date.now();
      renderLog(
        `[FirefoxBatchSignup] 队列主流程结束：成功 ${this.state.succeeded} | 待人工接力 ${this.state.waitingManual} | 失败 ${this.state.failed} / 总计 ${this.state.total}`,
        this.state.failed === 0 ? 'success' : 'warn',
      );
    }
  }

  private async submitEmailAndGetOtp(
    item: FirefoxBatchSignupItem,
    config: FirefoxBatchSignupConfig,
    runTag: string,
    existingMuseTabId?: number,
    excludeSite?: ConcreteMailSite,
  ): Promise<{
    email: string;
    otp: string;
    site: ConcreteMailSite;
    museTabId: number;
    cookieStoreId?: string;
    handle: MailTabHandle;
    finalizeMail: (rotate: boolean) => void;
  }> {
    // 1) 先无锁预热好该账号的 platform.muse.ai 输入框，同时从该火狐的固定邮箱池借用一组空闲邮箱页
    item.stage = '预加载 Muse 并等待空闲邮箱池…';
    const [{ museTabId, cookieStoreId }, mailGroup] = await Promise.all([
      this.prepareMuseSignupTab(item, existingMuseTabId, config.separateSignupWindow !== false),
      this.borrowMailGroup(item.ffInstanceId),
    ]);

    let acquiredHandle: MailTabHandle | undefined;
    let acquiredEmail: string | undefined;
    let submittedToMuse = false;
    let mailReleased = false;
    const finalizeMail = (rotate: boolean) => {
      if (mailReleased) return;
      mailReleased = true;
      if (rotate && acquiredHandle && acquiredEmail) {
        acquiredHandle.preRotatedFrom = acquiredEmail.toLowerCase();
        void rotateMailHandleInPage(acquiredHandle);
      }
      this.releaseMailGroup(mailGroup);
    };

    try {
      item.stage = excludeSite ? '切换备用邮箱页取号' : `从邮箱池 #${mailGroup.groupIndex} 取号/换号`;
      const { handle, email } = await this.acquireEmailFromGroup(
        mailGroup,
        config.tempMailProvider,
        runTag,
        excludeSite,
      );
      acquiredHandle = handle;
      acquiredEmail = email;
      item.provider = handle.site;
      item.email = email;
      item.mailTabId = handle.tabId;

      // 2) 极短错峰锁：点击「继续」提交邮箱
      let reachedOtp = false;
      const submitOverallDeadline = Date.now() + 90_000;
      let clickAttempts = 0;

      while (!this.aborted && Date.now() < submitOverallDeadline && clickAttempts < 4) {
        const stBefore = await detectMuseStageInTab(item.ffInstanceId, museTabId);
        if (stBefore === 'otp' || stBefore === 'birthday' || stBefore === 'chat') {
          reachedOtp = true;
          break;
        }

        item.stage = '错峰提交邮箱';
        const clicked = await this.withLaunchGate(
          item.ffInstanceId,
          config.staggerMinSec,
          config.staggerMaxSec,
          async () => {
            await withFirefoxUiLock(item.ffInstanceId, async () => {
              await firefoxPoolManager.pulseTabInInstance(item.ffInstanceId, museTabId, item.containerName).catch(() => {});
            });
            const waitInputEnd = Math.min(submitOverallDeadline, Date.now() + 35_000);
            let reloadedInput = false;
            const t0 = Date.now();
            while (!this.aborted && Date.now() < waitInputEnd) {
              const st = await detectMuseStageInTab(item.ffInstanceId, museTabId);
              if (st === 'otp' || st === 'birthday' || st === 'chat') return true;
              const ok = await submitMuseEmailInTab(item.ffInstanceId, museTabId, email).catch(() => false);
              if (ok) return true;
              if (!reloadedInput && Date.now() - t0 > 14_000) {
                reloadedInput = true;
                await firefoxPoolManager
                  .navigateTabInInstance(item.ffInstanceId, museTabId, MUSE_PLATFORM_SIGNUP_URL, true)
                  .catch(() => {});
              }
              await sleep(500);
            }
            return false;
          },
        );

        if (!clicked) {
          throw Object.assign(new Error('未能在 platform.muse.ai 找到邮箱输入框或继续按钮不可点击'), {
            museTabId,
            cookieStoreId,
          });
        }
        submittedToMuse = true;
        clickAttempts += 1;

        item.stage = '等待进入验证码页';
        const checkEnterOtpEnd = Date.now() + 12_000;
        while (!this.aborted && Date.now() < checkEnterOtpEnd) {
          await sleep(260);
          const st = await detectMuseStageInTab(item.ffInstanceId, museTabId);
          if (st === 'otp' || st === 'birthday' || st === 'chat') {
            reachedOtp = true;
            break;
          }
        }
        if (reachedOtp) break;
      }

      if (!reachedOtp) {
        throw Object.assign(new Error('点击继续后未进入验证码页'), { museTabId, cookieStoreId });
      }

      // 3) 等待 6 位验证码；一旦拿到立刻触发后台预换号并归还邮箱池！
      item.stage = `等验证码 (${handle.site}#${mailGroup.groupIndex})`;
      const otp = await pollOtpFromHandle(
        handle,
        museTabId,
        this.usedOtpCodes,
        () => this.aborted,
        {
          timeoutMs: (config.otpTimeoutSec ?? 600) * 1000,
          resendDelayMs: (config.otpResendDelaySec ?? 70) * 1000,
          refreshIntervalMs: (config.otpRefreshIntervalSec ?? 60) * 1000,
        },
      ).catch((err) => {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { museTabId, cookieStoreId });
      });

      this.usedOtpCodes.add(otp);
      item.stage = `提交验证码 (${otp})`;
      await submitOtpAndConfirmLeaveTab(item.ffInstanceId, museTabId, otp, () => this.aborted, item.containerName).catch(
        (err) => {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { museTabId, cookieStoreId });
        },
      );

      // 注意：此处暂不换号、暂不释放邮箱组！等待进入 muse.ai 确认无须二次验证码后再由 finalizeMail 换号并归还邮箱池。
      return {
        email,
        otp,
        site: handle.site,
        museTabId,
        cookieStoreId,
        handle,
        finalizeMail,
      };
    } catch (err: any) {
      // 如果邮箱根本没成功提交到 Muse（例如 Muse 没加载出输入框），归还该未用邮箱，避免无谓刷新邮箱页触发限流
      if (acquiredEmail && !submittedToMuse) {
        this.usedEmails.delete(acquiredEmail.toLowerCase());
      }
      if (err && typeof err === 'object') {
        if (!err.museTabId && museTabId) err.museTabId = museTabId;
        if (!err.cookieStoreId && cookieStoreId) err.cookieStoreId = cookieStoreId;
      }
      finalizeMail(submittedToMuse);
      throw err;
    }
  }

  private async finalizePostChatAndRedeem(
    item: FirefoxBatchSignupItem,
    museTabId: number,
    cookieStoreId: string | undefined,
    config: FirefoxBatchSignupConfig,
    postStatus: 'chat' | 'deferred_disclosure' = 'chat',
  ): Promise<void> {
    const emailToSave = item.email || `${item.containerName}@muse-firefox.local`;
    item.email = emailToSave;
    const creds = this.outlookCredsByIndex.get(item.index);

    try {
      await persistAccountAndBindContainer({
        email: emailToSave,
        password: creds?.password,
        twoFactorCode: creds?.twoFactorCode,
        ffInstanceId: item.ffInstanceId,
        containerName: item.containerName,
        cookieStoreId,
      });
    } catch (saveErr: any) {
      renderLog(`[FirefoxBatchSignup] #${item.index} 账号入库失败: ${saveErr?.message || saveErr}`, 'warn');
    }
    if (config.mode === 'outlook' && config.closeTempMailOnDone !== false && item.mailTabId) {
      await firefoxPoolManager.closeTabInInstance(item.ffInstanceId, item.mailTabId).catch(() => {});
      item.mailTabId = undefined;
    }

    if (postStatus === 'deferred_disclosure') {
      item.error = undefined;
      item.status = 'success';
      item.stage = '已入库 (卡点开始已跳过，稍后可补过/手动点)';
      this.state.succeeded += 1;
      this.state.completed += 1;
      this.recomputeWaitingManual();
      renderLog(
        `[FirefoxBatchSignup] #${item.index} (${emailToSave}) 须知页点开始暂未通过，已先入库绑定并跳过（稍后可一键补过或点打开Muse手动点）`,
        'warn',
      );
      return;
    }

    let inviteWarn = '';
    if (config.autoRedeemInvite && emailToSave) {
      item.stage = '从邀请码库兑现邀请码';
      try {
        const inviteRes = await redeemMuseInviteInTab(
          item.ffInstanceId,
          museTabId,
          emailToSave,
          {
            allowedCodes:
              config.allowedInviteCodes && config.allowedInviteCodes.length > 0
                ? config.allowedInviteCodes
                : undefined,
            batchId: this.currentBatchId,
            perCodeRoundLimit: 0,
          },
          () => false,
        );
        renderLog(`[FirefoxBatchSignup] #${item.index} (${emailToSave}) 已兑现邀请码: ${inviteRes.code}`, 'success');
      } catch (redeemErr: any) {
        inviteWarn = String(redeemErr?.message || redeemErr || '兑码失败');
        renderLog(
          `[FirefoxBatchSignup] #${item.index} (${emailToSave}) 账号已注册入库，但兑码未完成: ${inviteWarn}`,
          'warn',
        );
      }
    }

    if ((config.closeMuseTabOnDone || config.separateSignupWindow !== false) && museTabId) {
      await firefoxPoolManager.closeTabInInstance(item.ffInstanceId, museTabId).catch(() => {});
      item.museTabId = undefined;
    }

    item.error = undefined;
    item.status = 'success';
    item.stage = inviteWarn ? `已注册入库 (待补兑码: ${inviteWarn.slice(0, 26)})` : '注册成功';
    this.state.succeeded += 1;
    this.state.completed += 1;
    this.recomputeWaitingManual();
    this.diagLog(`#${item.index} ${item.ffInstanceId}/${item.containerName} ${emailToSave} 注册成功${inviteWarn ? `（兑码未完成: ${inviteWarn}）` : ''}`);
    renderLog(
      `[FirefoxBatchSignup] #${item.index} (${emailToSave}) 注册成功 (${item.ffInstanceId}/${item.containerName})`,
      'success',
    );
  }

  /**
   * 后台静默监测挂起待人工处理的 Muse 标签页：
   * 用户点「定位 Muse 页」手动点重发填上验证码或点过卡住页面后，自动接力完成剩余注册、入库与兑码！
   */
  private async watchManualItem(
    item: FirefoxBatchSignupItem,
    museTabId: number,
    cookieStoreId: string | undefined,
    config: FirefoxBatchSignupConfig,
    maxWaitMs?: number,
  ): Promise<void> {
    const watchDeadline = Date.now() + (maxWaitMs ?? 45 * 60 * 1000);
    let autoRetriedBirthdayOnce = false;
    while (!this.aborted && !this.manualAbandonSet.has(item.index) && Date.now() < watchDeadline) {
      await sleep(2000);
      if (this.aborted || this.manualAbandonSet.has(item.index)) return;

      const stage = await detectMuseStageInTab(item.ffInstanceId, museTabId);
      const canAutoResume =
        stage === 'platform_home' ||
        stage === 'saved_login' ||
        stage === 'muse_landing' ||
        stage === 'disclosure' ||
        stage === 'chat' ||
        (stage === 'birthday' && !autoRetriedBirthdayOnce);
      if (canAutoResume) {
        if (stage === 'birthday') autoRetriedBirthdayOnce = true;
        item.status = 'running';
        item.error = undefined;
        item.stage = '检测到人工推进，自动接力收尾中…';
        this.recomputeWaitingManual();

        try {
          let postStatus: 'chat' | 'deferred_disclosure' = 'chat';
          if (stage !== 'chat') {
            const pRes = await finishPostOtpStepsInTab(
              item.ffInstanceId,
              museTabId,
              () => this.manualAbandonSet.has(item.index),
              { skipStuckDisclosure: true, email: item.email, containerName: item.containerName },
            );
            postStatus = pRes.status;
          }
          await this.finalizePostChatAndRedeem(item, museTabId, cookieStoreId, config, postStatus);
          return;
        } catch (resumeErr: any) {
          if (this.manualAbandonSet.has(item.index)) return;
          item.status = 'waiting_manual';
          item.error = `待人工协助：${String(resumeErr?.message || resumeErr).slice(0, 50)}`;
          item.stage = item.error;
          this.recomputeWaitingManual();
        }
      }
    }
  }

  private async runSingleOutlookItem(
    item: FirefoxBatchSignupItem,
    config: FirefoxBatchSignupConfig,
  ): Promise<void> {
    const creds = this.outlookCredsByIndex.get(item.index);
    if (!creds) {
      item.status = 'failed';
      item.error = '缺少 Outlook 账号凭据';
      item.stage = '失败';
      this.state.failed += 1;
      this.state.completed += 1;
      return;
    }

    item.status = 'running';
    item.email = creds.email;
    item.stage = '打开容器并登录 Outlook…';
    this.state.activeSlots += 1;

    let mailTabId: number | undefined;
    let museTabId: number | undefined;
    let cookieStoreId: string | undefined = item.cookieStoreId;
    let reachedBirthdayStage = false;

    try {
      // 第 1 步：在专属容器里先打开并登录 Outlook
      const openMail = await firefoxPoolManager.openContainerTabInInstance(
        item.ffInstanceId,
        item.containerName,
        OUTLOOK_OWA_LOGIN_URL,
        {
          active: true,
          focusWindow: false,
          reuseExisting: false,
          cookieStoreId,
          newWindow: config.separateSignupWindow !== false,
        },
      );
      if (!openMail.ok || !openMail.tabId) {
        throw new Error(openMail.error || '无法在火狐容器中打开 Outlook 标签页');
      }
      mailTabId = openMail.tabId;
      cookieStoreId = openMail.cookieStoreId || cookieStoreId;
      item.mailTabId = mailTabId;
      if (cookieStoreId) item.cookieStoreId = cookieStoreId;

      const loginRes = await loginOutlookInFirefoxTab({
        ffInstanceId: item.ffInstanceId,
        tabId: mailTabId,
        account: creds,
        isAborted: () => this.aborted || this.manualAbandonSet.has(item.index),
        onStage: (st) => {
          item.stage = st;
        },
      });

      if (!loginRes.ok) {
        if (loginRes.needsManual && config.holdOnFailure !== false && !this.aborted) {
          item.status = 'waiting_manual';
          item.error = `Outlook 需人工接力：${loginRes.reason}`;
          item.stage = `请点「📬邮箱页」完成 Outlook 登录，3 分钟内自动接力`;
          this.recomputeWaitingManual();
          renderLog(
            `[FirefoxBatchSignup] #${item.index} (${creds.email}) ${loginRes.reason}，等待人工登录 Outlook 后自动继续…`,
            'warn',
          );
          const waitUntil = Date.now() + 3 * 60 * 1000;
          let loggedIn = false;
          while (Date.now() < waitUntil && !this.aborted && !this.manualAbandonSet.has(item.index)) {
            await sleep(2000);
            if (await isOutlookTabInMailbox(item.ffInstanceId, mailTabId)) {
              loggedIn = true;
              break;
            }
          }
          if (!loggedIn) {
            throw new Error(loginRes.reason);
          }
          item.status = 'running';
          item.error = undefined;
          item.stage = '检测到 Outlook 已登录，自动继续注册 Muse…';
          this.recomputeWaitingManual();
          await sleep(1500);
        } else {
          throw new Error(loginRes.reason);
        }
      }

      // 第 2 步：记录邮箱已有数字基线，在同容器打开 Muse 并提交邮箱
      item.stage = 'Outlook 已就绪，记录收件箱基线…';
      const baselineCodes = await snapshotOutlookBaselineInFirefoxTab(item.ffInstanceId, mailTabId);

      item.stage = '同容器打开 Muse 注册页…';
      const openMuse = await firefoxPoolManager.openContainerTabInInstance(
        item.ffInstanceId,
        item.containerName,
        MUSE_PLATFORM_SIGNUP_URL,
        {
          active: true,
          focusWindow: false,
          reuseExisting: false,
          cookieStoreId,
        },
      );
      if (!openMuse.ok || !openMuse.tabId) {
        throw new Error(openMuse.error || '无法在同容器中打开 Muse 注册页');
      }
      museTabId = openMuse.tabId;
      cookieStoreId = openMuse.cookieStoreId || cookieStoreId;
      item.museTabId = museTabId;
      if (cookieStoreId) item.cookieStoreId = cookieStoreId;

      // 等首屏状态
      const museInitDeadline = Date.now() + 30_000;
      let curStage = 'unknown';
      while (Date.now() < museInitDeadline && !this.aborted) {
        curStage = await detectMuseStageInTab(item.ffInstanceId, museTabId);
        if (curStage === 'email' || curStage === 'otp' || curStage === 'birthday' || curStage === 'disclosure' || curStage === 'chat') {
          break;
        }
        await sleep(600);
      }

      if (curStage === 'email') {
        item.stage = '错峰提交 Outlook 邮箱到 Muse…';
        await this.withLaunchGate(
          item.ffInstanceId,
          config.staggerMinSec,
          config.staggerMaxSec,
          async () => {
            await submitMuseEmailInTab(item.ffInstanceId, museTabId!, creds.email);
          },
        );
        const otpWaitDeadline = Date.now() + 25_000;
        while (Date.now() < otpWaitDeadline && !this.aborted) {
          curStage = await detectMuseStageInTab(item.ffInstanceId, museTabId);
          if (curStage === 'otp' || curStage === 'birthday' || curStage === 'disclosure' || curStage === 'chat') {
            break;
          }
          await sleep(600);
        }
      }

      // 第 3 步：从同容器 Outlook 拿 6 位验证码并提交
      if (curStage === 'otp') {
        item.stage = '等待 Outlook 收到 Muse 验证码…';
        const otp = await pollOutlookOtpInFirefoxTab({
          ffInstanceId: item.ffInstanceId,
          mailTabId,
          museTabId,
          baselineCodes,
          usedOtpCodes: this.usedOtpCodes,
          targetEmail: creds.email,
          isAborted: () => this.aborted || this.manualAbandonSet.has(item.index),
          onStage: (st) => {
            item.stage = st;
          },
          timeoutMs: (config.otpTimeoutSec ?? 600) * 1000,
          resendDelayMs: (config.otpResendDelaySec ?? 70) * 1000,
        });
        this.usedOtpCodes.add(otp);
        item.stage = `填入验证码 (${otp}) 并验证…`;
        await submitOtpAndConfirmLeaveTab(item.ffInstanceId, museTabId, otp, () => this.aborted);
      }

      // 第 4 步：完成生日/激活/入库账密+2FA/兑码/关 Outlook 页
      reachedBirthdayStage = true;
      item.stage = '验证码已通过，进入激活流程';
      const postRes = await finishPostOtpStepsInTab(item.ffInstanceId, museTabId, () => this.aborted, {
        skipStuckDisclosure: true,
        email: creds.email,
        containerName: item.containerName,
        onStage: (stage) => {
          item.stage = `激活中 · ${MUSE_STAGE_LABELS[stage] || stage}`;
        },
        onStuck: (reason) => this.saveStuckSnapshot(item, museTabId, reason),
        pollSecondOtp: async () => {
          item.stage = '二次登录从 Outlook 收验证码…';
          const otp2 = await pollOutlookOtpInFirefoxTab({
            ffInstanceId: item.ffInstanceId,
            mailTabId: mailTabId!,
            museTabId: museTabId!,
            baselineCodes,
            usedOtpCodes: this.usedOtpCodes,
            targetEmail: creds.email,
            isAborted: () => this.aborted || this.manualAbandonSet.has(item.index),
            onStage: (st) => {
              item.stage = st;
            },
            timeoutMs: (config.otpTimeoutSec ?? 600) * 1000,
            resendDelayMs: (config.otpResendDelaySec ?? 70) * 1000,
          });
          this.usedOtpCodes.add(otp2);
          item.stage = `提交二次验证码 (${otp2})`;
          return otp2;
        },
      });

      await this.finalizePostChatAndRedeem(item, museTabId, cookieStoreId, config, postRes.status);
    } catch (e: any) {
      const errMsg = String(e?.message || e || '未知错误');
      const activeTab = museTabId ?? item.museTabId;
      const mustWaitSuccess = config.waitSuccessBeforeNext !== false;

      if (!this.aborted && activeTab && reachedBirthdayStage && config.holdOnFailure !== false) {
        item.museTabId = activeTab;
        if (cookieStoreId) item.cookieStoreId = cookieStoreId;
        item.status = 'waiting_manual';
        item.error = `待人工接力：${errMsg.slice(0, 48)}`;
        item.stage = mustWaitSuccess ? `卡住，3分钟内可手动处理：${errMsg.slice(0, 30)}` : item.error;
        this.recomputeWaitingManual();
        if (mustWaitSuccess) {
          await this.watchManualItem(item, activeTab, cookieStoreId, config, 3 * 60 * 1000);
          if (item.status === 'waiting_manual' && !this.aborted && !this.manualAbandonSet.has(item.index)) {
            await this.autoResolveStuckItem(item, activeTab, errMsg);
          }
        } else {
          void this.watchManualItem(item, activeTab, cookieStoreId, config);
        }
      } else {
        item.status = 'failed';
        item.error = errMsg;
        item.stage = '失败';
        this.state.failed += 1;
        this.state.completed += 1;
        this.recomputeWaitingManual();
        renderLog(`[FirefoxBatchSignup] #${item.index} (${creds.email}) Outlook 注册失败: ${errMsg}`, 'error');
        if (activeTab) {
          await firefoxPoolManager.closeTabInInstance(item.ffInstanceId, activeTab).catch(() => {});
        }
        if (mailTabId && config.closeTempMailOnDone !== false) {
          await firefoxPoolManager.closeTabInInstance(item.ffInstanceId, mailTabId).catch(() => {});
        }
      }
    } finally {
      this.state.activeSlots = Math.max(0, this.state.activeSlots - 1);
      this.recomputeWaitingManual();
    }
  }

  private async runSingleItem(
    item: FirefoxBatchSignupItem,
    config: FirefoxBatchSignupConfig,
    runTag: string,
  ): Promise<void> {
    if (config.mode === 'outlook') {
      await this.runSingleOutlookItem(item, config);
      return;
    }
    item.status = 'running';
    item.stage = '准备中';
    this.state.activeSlots += 1;

    let museTabId: number | undefined;
    let cookieStoreId: string | undefined;
    let reachedBirthdayStage = false;

    try {
      const MAX_PRE_BIRTHDAY_ATTEMPTS = 2;
      let otpResult!: {
        email: string;
        otp: string;
        site: ConcreteMailSite;
        museTabId: number;
        cookieStoreId?: string;
        handle: MailTabHandle;
        finalizeMail: (rotate: boolean) => void;
      };
      let excludeSite: ConcreteMailSite | undefined;
      let lastPreErr: any;

      for (let attempt = 1; attempt <= MAX_PRE_BIRTHDAY_ATTEMPTS; attempt += 1) {
        if (this.aborted) {
          throw lastPreErr || new Error('任务已停止');
        }
        try {
          if (attempt > 1) {
            item.stage = `自动重试 (${attempt}/${MAX_PRE_BIRTHDAY_ATTEMPTS})`;
          }
          otpResult = await this.submitEmailAndGetOtp(item, config, runTag, museTabId, excludeSite);
          museTabId = otpResult.museTabId;
          cookieStoreId = otpResult.cookieStoreId;
          lastPreErr = undefined;
          break;
        } catch (preErr: any) {
          lastPreErr = preErr;
          if (preErr?.museTabId) museTabId = preErr.museTabId;
          if (preErr?.cookieStoreId) cookieStoreId = preErr.cookieStoreId;
          if (this.aborted || attempt >= MAX_PRE_BIRTHDAY_ATTEMPTS) {
            throw preErr;
          }
          const errStr = String(preErr?.message || preErr);
          const canFailover =
            (config.tempMailProvider === 'dual' ||
              config.tempMailProvider === 'random' ||
              config.tempMailProvider === 'all3') &&
            (item.provider === '10minutemail' || item.provider === 'itempmails' || item.provider === 'tempmail');
          // 单邮箱模式下遇到 10minutemail 限流或人机盾时不盲目再刷一次，直接报错
          if (!canFailover && /error-limit|Just a moment/i.test(errStr)) {
            throw preErr;
          }
          excludeSite = canFailover ? (item.provider as ConcreteMailSite) : undefined;
          renderLog(
            `[FirefoxBatchSignup] #${item.index} 输入生日前出错（${errStr}），自动重试 (${attempt + 1}/${MAX_PRE_BIRTHDAY_ATTEMPTS})…`,
            'warn',
          );
          await sleep(500);
        }
      }

      const activeMuseTabId = otpResult.museTabId;
      item.email = otpResult.email;
      item.museTabId = activeMuseTabId;
      if (cookieStoreId) item.cookieStoreId = cookieStoreId;

      reachedBirthdayStage = true;
      item.stage = '验证码已通过，进入激活流程';
      this.diagLog(`#${item.index} ${item.ffInstanceId}/${item.containerName} ${otpResult.email} 验证码已通过，开始激活`);
      let postRes: { status: 'chat' | 'deferred_disclosure' };
      let pollingSecondOtp = false;
      const mailReleaseSafetyTimer = setTimeout(() => {
        if (!pollingSecondOtp) {
          otpResult.finalizeMail(true);
        }
      }, 25_000);
      try {
        postRes = await finishPostOtpStepsInTab(item.ffInstanceId, activeMuseTabId, () => this.aborted, {
          skipStuckDisclosure: true,
          email: otpResult.email,
          containerName: item.containerName,
          onStage: (stage) => {
            item.stage = `激活中 · ${MUSE_STAGE_LABELS[stage] || stage}`;
            this.diagLog(`#${item.index} 阶段 -> ${stage}`);
          },
          onStuck: (reason) => this.saveStuckSnapshot(item, activeMuseTabId, reason),
          onAuthConfirmed: () => {
            otpResult.finalizeMail(true);
          },
          pollSecondOtp: async () => {
            pollingSecondOtp = true;
            try {
              item.stage = `二次登录收验证码 (${otpResult.site})`;
              const otp2 = await pollOtpFromHandle(
                otpResult.handle,
                activeMuseTabId,
                this.usedOtpCodes,
                () => this.aborted,
                {
                  timeoutMs: (config.otpTimeoutSec ?? 600) * 1000,
                  resendDelayMs: (config.otpResendDelaySec ?? 70) * 1000,
                  refreshIntervalMs: (config.otpRefreshIntervalSec ?? 60) * 1000,
                },
              );
              this.usedOtpCodes.add(otp2);
              otpResult.finalizeMail(true);
              item.stage = `提交二次验证码 (${otp2})`;
              return otp2;
            } finally {
              pollingSecondOtp = false;
            }
          },
        });
      } finally {
        clearTimeout(mailReleaseSafetyTimer);
        otpResult.finalizeMail(true);
      }

      await this.finalizePostChatAndRedeem(item, activeMuseTabId, cookieStoreId, config, postRes.status);
    } catch (e: any) {
      if (e?.museTabId) museTabId = e.museTabId;
      if (e?.cookieStoreId) cookieStoreId = e.cookieStoreId;
      const errMsg = String(e?.message || e || '未知错误');

      const activeTab = museTabId ?? item.museTabId;
      const mustWaitSuccess = config.waitSuccessBeforeNext !== false;
      this.diagLog(`#${item.index} ${item.ffInstanceId}/${item.containerName} ${item.email || ''} 出错: ${errMsg} (UI阶段: ${item.stage})`);
      if (!this.aborted && activeTab) {
        await this.saveStuckSnapshot(item, activeTab, `出错-${errMsg.slice(0, 30)}`);
      }

      // 只有验证码已通过（可能已建号）的才值得保留等待；验证码前失败没建号，直接判失败补下一个
      if (!this.aborted && activeTab && reachedBirthdayStage && config.holdOnFailure !== false) {
        item.museTabId = activeTab;
        if (cookieStoreId) item.cookieStoreId = cookieStoreId;
        item.status = 'waiting_manual';
        item.error = `待人工接力：${errMsg.slice(0, 48)}`;
        item.stage = mustWaitSuccess ? `卡住，3分钟内可手动处理：${errMsg.slice(0, 30)}` : item.error;
        this.recomputeWaitingManual();
        if (mustWaitSuccess) {
          renderLog(
            `[FirefoxBatchSignup] #${item.index} (${item.email || item.containerName}) 卡住，先等 3 分钟（可点「🎯Muse页」手动推进，会自动接力）；超时自动收尾后补下一个：${errMsg}`,
            'warn',
          );
          await this.watchManualItem(item, activeTab, cookieStoreId, config, 3 * 60 * 1000);
          if (item.status === 'waiting_manual' && !this.aborted && !this.manualAbandonSet.has(item.index)) {
            await this.autoResolveStuckItem(item, activeTab, errMsg);
          }
        } else {
          renderLog(
            `[FirefoxBatchSignup] #${item.index} (${item.email || item.containerName}) 已保留页面转为待人工接力（点「🎯Muse页」手动处理后会自动完成入库兑码）：${errMsg}`,
            'warn',
          );
          void this.watchManualItem(item, activeTab, cookieStoreId, config);
        }
      } else {
        item.status = 'failed';
        item.error = errMsg;
        item.stage = '失败';
        this.state.failed += 1;
        this.state.completed += 1;
        renderLog(`[FirefoxBatchSignup] #${item.index} 失败: ${errMsg}`, 'error');
        if (activeTab) {
          await firefoxPoolManager.closeTabInInstance(item.ffInstanceId, activeTab).catch(() => {});
          item.museTabId = undefined;
        }
      }
    } finally {
      this.state.activeSlots = Math.max(0, this.state.activeSlots - 1);
    }
  }

  /**
   * 卡住超过等待时间后自动收尾，绝不让槽位永久卡死：
   * - 容器里已有 hatch_sess（账号已建好）→ 直接入库绑定，不浪费；
   * - 没有（未建号）→ 判失败并关闭页面，补下一个。
   */
  private async autoResolveStuckItem(item: FirefoxBatchSignupItem, tabId: number, errMsg: string) {
    let hasSession = false;
    try {
      const st = await firefoxPoolManager.getState();
      const inst = st.instances.find((i) => i.id === item.ffInstanceId);
      const c = inst?.containers.find((x) => (item.cookieStoreId && x.cookieStoreId === item.cookieStoreId) || x.name === item.containerName);
      if (c?.hasMuseSession) hasSession = true;
      if (!hasSession && inst?.profileDir) {
        const uid = Number(String(item.cookieStoreId || c?.cookieStoreId || '').replace('firefox-container-', ''));
        const uids = await findHatchSessUidsInProfile(inst.profileDir);
        if (uid && uids.has(uid)) hasSession = true;
      }
    } catch {}

    if (hasSession) {
      const emailToSave = item.email || `${item.containerName}@muse-firefox.local`;
      try {
        await persistAccountAndBindContainer({
          email: emailToSave,
          ffInstanceId: item.ffInstanceId,
          containerName: item.containerName,
          cookieStoreId: item.cookieStoreId,
        });
      } catch {}
      item.email = emailToSave;
      item.status = 'success';
      item.error = undefined;
      item.stage = '已建号入库（激活步骤卡住，打开该账号时再点「开始」即可）';
      this.state.succeeded += 1;
    } else {
      item.status = 'failed';
      item.error = `自动放弃：${errMsg}`;
      item.stage = '失败（未建号，已自动跳过）';
      this.state.failed += 1;
    }
    this.state.completed += 1;
    this.recomputeWaitingManual();
    this.diagLog(`#${item.index} 卡住自动收尾: ${hasSession ? '已建号→入库' : '未建号→失败'}`);
    renderLog(
      `[FirefoxBatchSignup] #${item.index} (${item.email || item.containerName}) 卡住超时自动收尾：${hasSession ? '账号已建好，已入库' : '未建号，判失败'}，补下一个`,
      hasSession ? 'warn' : 'error',
    );
    await firefoxPoolManager.closeTabInInstance(item.ffInstanceId, tabId).catch(() => {});
    item.museTabId = undefined;
  }

  /**
   * 按 cookies.sqlite 中的正式登录凭证 hatch_sess 跨所有火狐实例并发找回未入库容器：
   * 自动补跳 https://muse.ai/?activation_view=setup 完成条款激活 -> 写入本地账号库绑定容器 -> 自动补兑邀请码
   */
  async recoverOrphanContainers(opts?: {
    autoRedeemInvite?: boolean;
    allowedInviteCodes?: string[];
  }): Promise<{ ok: boolean; recovered: number; redeemed: number; details: string[]; error?: string }> {
    if (this.state.running) {
      return { ok: false, recovered: 0, redeemed: 0, details: [], error: '请等待当前批量注册停止后再执行找回' };
    }

    const ffState = await firefoxPoolManager.getState();
    const bindings = Object.values(ffState.bindings || {});
    const boundKeys = new Set<string>();
    for (const b of bindings) {
      if (b.containerName) boundKeys.add(`${b.ffInstanceId}::name::${b.containerName}`);
      if (b.cookieStoreId) boundKeys.add(`${b.ffInstanceId}::store::${b.cookieStoreId}`);
    }

    const candidates: Array<{
      ffInstanceId: string;
      containerName: string;
      cookieStoreId: string;
      hasHatchSess: boolean;
      liveTabId?: number;
    }> = [];

    for (const inst of ffState.instances) {
      const containersPath = join(inst.profileDir, 'containers.json');
      if (!existsSync(containersPath)) continue;
      const validSessUids = await findHatchSessUidsInProfile(inst.profileDir);

      const liveTabByKey = new Map<string, number>();
      for (const t of inst.tabs || []) {
        if (!t?.tabId) continue;
        if (t.containerName && t.containerName.startsWith('muse-reg-')) {
          liveTabByKey.set(`name::${t.containerName}`, t.tabId);
        }
        if (t.cookieStoreId) {
          liveTabByKey.set(`store::${t.cookieStoreId}`, t.tabId);
        }
      }

      try {
        const cj = JSON.parse(readFileSync(containersPath, 'utf8'));
        const identities: any[] = Array.isArray(cj?.identities) ? cj.identities : [];
        for (const ident of identities) {
          const uid = Number(ident?.userContextId);
          const name = String(ident?.name || '');
          if (!uid || !name.startsWith('muse-reg-')) continue;
          const cookieStoreId = `firefox-container-${uid}`;
          if (
            boundKeys.has(`${inst.id}::name::${name}`) ||
            boundKeys.has(`${inst.id}::store::${cookieStoreId}`)
          ) {
            continue;
          }
          const hasHatchSess = validSessUids.has(uid);
          const liveTabId = liveTabByKey.get(`name::${name}`) || liveTabByKey.get(`store::${cookieStoreId}`);
          if (!hasHatchSess && !liveTabId) continue;
          candidates.push({
            ffInstanceId: inst.id,
            containerName: name,
            cookieStoreId,
            hasHatchSess,
            liveTabId,
          });
        }
      } catch {}
    }

    if (candidates.length === 0) {
      return { ok: true, recovered: 0, redeemed: 0, details: [] };
    }

    this.state = {
      running: true,
      stopping: false,
      total: candidates.length,
      completed: 0,
      succeeded: 0,
      failed: 0,
      waitingManual: 0,
      activeSlots: 0,
      startedAt: Date.now(),
      items: candidates.map((c, idx) => ({
        index: idx + 1,
        ffInstanceId: c.ffInstanceId,
        containerName: c.containerName,
        cookieStoreId: c.cookieStoreId,
        provider: '找回容器',
        stage: '排队等待激活找回…',
        status: 'pending',
      })),
    };

    const batchId = `ff-recover-${Date.now().toString(36).slice(-4)}`;
    let recovered = 0;
    let redeemed = 0;
    const details: string[] = [];

    // 按火狐实例分组并行推进找回（5 个火狐同时找回，速度提升 5 倍！）
    const byInst = new Map<string, Array<{ cand: (typeof candidates)[0]; rowItem: FirefoxBatchSignupItem }>>();
    candidates.forEach((cand, idx) => {
      const list = byInst.get(cand.ffInstanceId) || [];
      list.push({ cand, rowItem: this.state.items[idx] });
      byInst.set(cand.ffInstanceId, list);
    });

    try {
      await Promise.all(
        Array.from(byInst.entries()).map(async ([, list]) => {
          for (const { cand, rowItem } of list) {
            this.state.activeSlots += 1;
            rowItem.status = 'running';
            rowItem.stage = '跳转 activation_view=setup 激活主界面…';

            try {
              let tabId: number;
              let resolvedCookieStoreId = cand.cookieStoreId;
              if (!cand.hasHatchSess && cand.liveTabId) {
                const curSt = await detectMuseStageInTab(cand.ffInstanceId, cand.liveTabId);
                if (
                  curSt !== 'birthday' &&
                  curSt !== 'platform_home' &&
                  curSt !== 'disclosure' &&
                  curSt !== 'chat' &&
                  curSt !== 'saved_login' &&
                  curSt !== 'muse_landing'
                ) {
                  rowItem.status = 'failed';
                  rowItem.error = '尚未完成邮箱验证码步骤，无法自动找回';
                  rowItem.stage = '跳过 (未过验证码)';
                  this.state.failed += 1;
                  this.state.completed += 1;
                  continue;
                }
                tabId = cand.liveTabId;
                rowItem.museTabId = tabId;
                rowItem.stage = curSt === 'birthday' ? '自动补填生日并激活 Muse…' : '自动激活 Muse 主界面…';
              } else {
                const openRes = await firefoxPoolManager.openContainerTabInInstance(
                  cand.ffInstanceId,
                  cand.containerName,
                  MUSE_ACTIVATION_SETUP_URL,
                  { active: true, focusWindow: false, reuseExisting: true, cookieStoreId: cand.cookieStoreId },
                );
                if (!openRes.ok || !openRes.tabId) {
                  rowItem.status = 'failed';
                  rowItem.error = openRes.error || '无法打开容器标签';
                  rowItem.stage = '失败';
                  this.state.failed += 1;
                  this.state.completed += 1;
                  continue;
                }
                tabId = openRes.tabId;
                resolvedCookieStoreId = openRes.cookieStoreId || cand.cookieStoreId;
                rowItem.museTabId = tabId;
              }

              // 自动点过生日页与 /access/disclosure「开始」；若卡住报错则快速跳过先入库，绝不卡队列！
              const postRes = await finishPostOtpStepsInTab(cand.ffInstanceId, tabId, () => false, {
                skipStuckDisclosure: true,
                containerName: cand.containerName,
              });

              const detectedEmail = await firefoxPoolManager
                .execInSpecificTab(
                  cand.ffInstanceId,
                  tabId,
                  `(() => {
                    const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/g;
                    const badHost = /@(muse\\.ai|meta\\.com|facebook\\.com|instagram\\.com|sentry\\.io|w3\\.org|example\\.com)$/i;
                    const sources = [document.body?.innerText || ''];
                    for (const s of Array.from(document.querySelectorAll('script'))) {
                      if (s.textContent && s.textContent.includes('@')) sources.push(s.textContent);
                    }
                    for (const txt of sources) {
                      const matches = txt.match(emailRe) || [];
                      const hit = matches.find((m) => !badHost.test(m));
                      if (hit) return hit.toLowerCase();
                    }
                    return '';
                  })()`,
                  12_000,
                )
                .catch(() => '');

              const finalEmail =
                (typeof detectedEmail === 'string' && detectedEmail.includes('@') ? detectedEmail.trim() : '') ||
                `${cand.containerName}@muse-firefox.local`;

              rowItem.email = finalEmail;
              rowItem.stage = '正在写入账号库并绑定容器…';

              await persistAccountAndBindContainer({
                email: finalEmail,
                ffInstanceId: cand.ffInstanceId,
                containerName: cand.containerName,
                cookieStoreId: resolvedCookieStoreId,
              });
              recovered += 1;

              if (postRes.status === 'deferred_disclosure') {
                rowItem.stage = '已入库 (卡点开始已跳过，稍后可点补过/手动点)';
                details.push(`${cand.ffInstanceId}/${cand.containerName} -> ${finalEmail} (卡点开始已先入库)`);
                rowItem.status = 'success';
                this.state.succeeded += 1;
                this.state.completed += 1;
                continue;
              }

              if (opts?.autoRedeemInvite !== false) {
                rowItem.stage = '正在补兑邀请码…';
                try {
                  const r = await redeemMuseInviteInTab(
                    cand.ffInstanceId,
                    tabId,
                    finalEmail,
                    {
                      allowedCodes:
                        opts?.allowedInviteCodes && opts.allowedInviteCodes.length > 0
                          ? opts.allowedInviteCodes
                          : undefined,
                      batchId,
                      perCodeRoundLimit: 0,
                    },
                    () => false,
                  );
                  redeemed += 1;
                  rowItem.stage = `找回成功 (已兑码 ${r.code})`;
                  details.push(`${cand.ffInstanceId}/${cand.containerName} -> ${finalEmail} (已兑码 ${r.code})`);
                } catch (e: any) {
                  rowItem.stage = `已找回入库 (兑码跳过: ${String(e?.message || e).slice(0, 24)})`;
                  details.push(`${cand.ffInstanceId}/${cand.containerName} -> ${finalEmail} (已入库，兑码跳过: ${e?.message || e})`);
                }
              } else {
                rowItem.stage = '找回入库成功';
                details.push(`${cand.ffInstanceId}/${cand.containerName} -> ${finalEmail}`);
              }

              rowItem.status = 'success';
              this.state.succeeded += 1;
              this.state.completed += 1;
            } catch (itemErr: any) {
              rowItem.status = 'failed';
              rowItem.error = String(itemErr?.message || itemErr).slice(0, 60);
              rowItem.stage = '失败';
              this.state.failed += 1;
              this.state.completed += 1;
            } finally {
              this.state.activeSlots = Math.max(0, this.state.activeSlots - 1);
            }
          }
        }),
      );
    } finally {
      this.state.running = false;
      this.state.activeSlots = 0;
      this.state.finishedAt = Date.now();
    }

    renderLog(`[FirefoxBatchSignup] 找回未入库已登录容器完成：找回 ${recovered} 个，补兑邀请码 ${redeemed} 个`, 'success');
    return { ok: true, recovered, redeemed, details };
  }

  /**
   * 针对已入库绑定但尚未兑现邀请码（或之前卡在点开始跳过）的火狐容器：
   * 按火狐实例并发打开，自动补点「开始」并补兑邀请码；仍卡住的保留标签页支持一键定位手动点！
   */
  async redeemUnredeemedBoundAccounts(opts?: {
    allowedInviteCodes?: string[];
    accountIds?: number[];
  }): Promise<{ ok: boolean; total: number; redeemed: number; stillPending: number; error?: string }> {
    if (this.state.running) {
      return { ok: false, total: 0, redeemed: 0, stillPending: 0, error: '请等待当前批量任务停止后再执行补兑' };
    }

    const ffState = await firefoxPoolManager.getState();
    const invState = getMuseInvitePoolState();
    const redeemedSet = new Set(Object.keys(invState.redeemedAccounts || {}).map((k) => normalizeInviteEmail(k)));
    // 显式传入空列表表示不处理任何账号，不能回退为全量补兑。
    const filterIds = Array.isArray(opts?.accountIds) ? new Set(opts.accountIds) : null;

    // 读取各实例有 hatch_sess 的容器，避免去扫根本没登过 Muse 的旧谷歌容器
    const validSessByInst = new Map<string, Set<number>>();
    const uidByNameByInst = new Map<string, Map<string, number>>();
    for (const inst of ffState.instances) {
      validSessByInst.set(inst.id, await findHatchSessUidsInProfile(inst.profileDir));
      const m = new Map<string, number>();
      const cp = join(inst.profileDir, 'containers.json');
      if (existsSync(cp)) {
        try {
          for (const ident of Array.isArray(JSON.parse(readFileSync(cp, 'utf8'))?.identities)
            ? JSON.parse(readFileSync(cp, 'utf8')).identities
            : []) {
            if (ident?.name && Number(ident?.userContextId) > 0) {
              m.set(String(ident.name), Number(ident.userContextId));
            }
          }
        } catch {}
      }
      uidByNameByInst.set(inst.id, m);
    }

    const targets = Object.values(ffState.bindings || {}).filter((b) => {
      if (filterIds && !filterIds.has(b.accountId)) return false;
      if (redeemedSet.has(normalizeInviteEmail(b.email))) return false;
      const validUids = validSessByInst.get(b.ffInstanceId);
      if (!validUids) return false;
      let uid = 0;
      if (b.cookieStoreId?.startsWith('firefox-container-')) {
        uid = Number(b.cookieStoreId.replace('firefox-container-', '')) || 0;
      }
      if (!uid && b.containerName) {
        uid = uidByNameByInst.get(b.ffInstanceId)?.get(b.containerName) || 0;
      }
      return uid > 0 && validUids.has(uid);
    });

    if (targets.length === 0) {
      return { ok: true, total: 0, redeemed: 0, stillPending: 0 };
    }

    this.manualAbandonSet.clear();
    this.state = {
      running: true,
      stopping: false,
      total: targets.length,
      completed: 0,
      succeeded: 0,
      failed: 0,
      waitingManual: 0,
      activeSlots: 0,
      startedAt: Date.now(),
      items: targets.map((b, idx) => ({
        index: idx + 1,
        ffInstanceId: b.ffInstanceId,
        containerName: b.containerName,
        cookieStoreId: b.cookieStoreId,
        email: b.email,
        provider: '补点开始&兑码',
        stage: '排队中',
        status: 'pending',
      })),
    };

    const batchId = `ff-re-redeem-${Date.now().toString(36).slice(-4)}`;
    let redeemed = 0;
    let stillPending = 0;

    const byInst = new Map<string, Array<{ b: (typeof targets)[0]; rowItem: FirefoxBatchSignupItem }>>();
    targets.forEach((b, idx) => {
      const list = byInst.get(b.ffInstanceId) || [];
      list.push({ b, rowItem: this.state.items[idx] });
      byInst.set(b.ffInstanceId, list);
    });

    try {
      await Promise.all(
        Array.from(byInst.entries()).map(async ([, list]) => {
          for (const { b, rowItem } of list) {
            this.state.activeSlots += 1;
            rowItem.status = 'running';
            rowItem.stage = '打开 Muse 检查主界面 / 补点开始…';

            try {
              const openRes = await firefoxPoolManager.openContainerTabInInstance(
                b.ffInstanceId,
                b.containerName,
                MUSE_ACTIVATION_SETUP_URL,
                { active: true, focusWindow: false, reuseExisting: true, cookieStoreId: b.cookieStoreId },
              );
              if (!openRes.ok || !openRes.tabId) {
                rowItem.status = 'failed';
                rowItem.error = openRes.error || '打开容器失败';
                rowItem.stage = '失败';
                this.state.failed += 1;
                this.state.completed += 1;
                continue;
              }
              const tabId = openRes.tabId;
              rowItem.museTabId = tabId;

              const postRes = await finishPostOtpStepsInTab(b.ffInstanceId, tabId, () => false, {
                skipStuckDisclosure: true,
              });

              if (postRes.status === 'deferred_disclosure') {
                stillPending += 1;
                rowItem.status = 'waiting_manual';
                rowItem.error = '仍卡在点「开始」页，可点右侧 🎯Muse页 手动点开始（点过后自动补兑码）';
                rowItem.stage = rowItem.error;
                this.recomputeWaitingManual();
                void this.watchManualItem(
                  rowItem,
                  tabId,
                  b.cookieStoreId,
                  {
                    totalCount: targets.length,
                    instanceCount: 1,
                    perInstanceConcurrency: 1,
                    staggerMinSec: 0,
                    staggerMaxSec: 0,
                    tempMailProvider: 'dual',
                    autoRedeemInvite: true,
                    allowedInviteCodes: opts?.allowedInviteCodes,
                    closeMuseTabOnDone: false,
                  },
                );
                continue;
              }

              rowItem.stage = '正在补兑邀请码…';
              const r = await redeemMuseInviteInTab(
                b.ffInstanceId,
                tabId,
                b.email,
                {
                  allowedCodes:
                    opts?.allowedInviteCodes && opts.allowedInviteCodes.length > 0
                      ? opts.allowedInviteCodes
                      : undefined,
                  batchId,
                  perCodeRoundLimit: 0,
                },
                () => false,
              );
              redeemed += 1;
              rowItem.status = 'success';
              rowItem.stage = `补兑完成 (${r.code})`;
              this.state.succeeded += 1;
              this.state.completed += 1;
            } catch (err: any) {
              stillPending += 1;
              rowItem.status = 'waiting_manual';
              rowItem.error = `待处理：${String(err?.message || err).slice(0, 44)}`;
              rowItem.stage = rowItem.error;
              this.recomputeWaitingManual();
            } finally {
              this.state.activeSlots = Math.max(0, this.state.activeSlots - 1);
            }
          }
        }),
      );
    } finally {
      this.state.running = false;
      this.state.activeSlots = 0;
      this.state.finishedAt = Date.now();
    }

    return { ok: true, total: targets.length, redeemed, stillPending };
  }
}

export const firefoxBatchSignupRunner = new FirefoxBatchSignupRunner();
