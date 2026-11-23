import { db } from '@main/db/DBServer';
import { lowDb } from '@main/lowdb';
import { getAccountMeta, setAccountMeta } from '@main/helpers/metaStore';
import { findRunningPidForAccountEmail } from '@main/helpers/runningAccountBrowsers';
import { IPC } from '@main/IPC';
import type { MuseWorkerQuota } from '@main/musePool/types';
import { launchBrowserSession, sleep } from './LoginCommon';

export interface FbBanCheckOptions {
  fbBan: boolean;
  gmailLogin: boolean;
  museQuota: boolean;
}

export type FbBanCheckItemStatus =
  | 'pending'
  | 'checking'
  | 'banned'
  | 'clean'
  | 'not_logged_in'
  | 'done'
  | 'skipped_running'
  | 'error';

export type FbBanSubResult = 'banned' | 'clean' | 'not_logged_in' | 'error' | 'skipped';
export type GmailLoginSubResult = 'logged_in' | 'not_logged_in' | 'error' | 'skipped';

export interface FbBanCheckItem {
  id: number;
  email: string;
  status: FbBanCheckItemStatus;
  message?: string;
  checks?: FbBanCheckOptions;
  fbBanResult?: FbBanSubResult;
  gmailLoginResult?: GmailLoginSubResult;
  fbTagged?: boolean;
  verificationTagged?: boolean;
  quotaText?: string;
  quotaError?: string;
  quotaChecked?: boolean;
}

export interface FbBanCheckRecord extends FbBanCheckItem {
  checkedAt: string;
}

const HISTORY_KEY = 'fbBanCheckHistory';

export function getFbBanCheckHistory(): FbBanCheckRecord[] {
  const records = lowDb.get(HISTORY_KEY).value();
  return Array.isArray(records) ? records.slice().reverse() : [];
}

function saveCheckRecord(item: FbBanCheckItem): void {
  const existing = lowDb.get(HISTORY_KEY).value();
  const records = Array.isArray(existing) ? existing : [];
  lowDb.set(HISTORY_KEY, [...records, { ...item, checkedAt: new Date().toISOString() }]).write();
}

export interface FbBanCheckProgress {
  running: boolean;
  aborted: boolean;
  tagName: string;
  verificationTagName?: string;
  checks: FbBanCheckOptions;
  concurrency: number;
  total: number;
  completed: number;
  bannedCount: number;
  verificationCount: number;
  quotaSuccessCount: number;
  quotaRateLimited?: boolean;
  items: FbBanCheckItem[];
}

const DEFAULT_TAG_NAME = 'FB封号';
const VERIFICATION_TAG_NAME = '需验证';
const GMAIL_INBOX_URL = 'https://mail.google.com/mail/u/0/#inbox';
const GMAIL_FB_SEARCH_QUERY =
  'in:anywhere from:facebookmail.com ("審查未通過" OR "永久停用" OR "無法要求再次審查" OR "审查未通过" OR "无法要求再次审查" OR "permanently disabled" OR "request another review")';
const GMAIL_FB_SEARCH_URL = `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(GMAIL_FB_SEARCH_QUERY)}`;
const MUSE_HOME_URL = 'https://muse.ai/';

let activeState: FbBanCheckProgress | null = null;
let abortRequested = false;
let musePoolQuotaQueue: Promise<void> = Promise.resolve();

function normalizeGroupNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = String(item || '').trim();
    if (!clean || clean === '全部' || clean === '未分组') continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function ensureGroupExists(tagName: string): void {
  const existing = normalizeGroupNames(lowDb.get('groups').value());
  if (existing.includes(tagName)) return;
  const next = [...existing, tagName];
  lowDb.set('groups', next).write();
  void IPC.send('groupsChange', next);
}

function applyTagToAccount(accountId: number, tagName: string): void {
  ensureGroupExists(tagName);
  const metaMap = getAccountMeta([accountId]);
  const prevTags = metaMap[accountId]?.tags || [];
  if (!prevTags.includes(tagName)) {
    setAccountMeta(accountId, { tags: [...prevTags, tagName] });
  }
  void IPC.send('accountMetaChange', accountId);
}

function emitProgress(): void {
  if (!activeState) return;
  void IPC.send('fbBanCheckProgress', {
    ...activeState,
    checks: { ...activeState.checks },
    items: activeState.items.map((item) => ({
      ...item,
      checks: item.checks ? { ...item.checks } : undefined,
    })),
  });
}

function parseMuseQuotaText(txt: string): MuseWorkerQuota {
  const freeBlock = txt.match(/(?:免费版|免費方案|免費版|Free(?:\s+plan)?)[\s\S]{0,160}/i)?.[0] || '';
  const freePctM = freeBlock.match(/(?:已使用\s*(\d+(?:\.\d+)?)%|(\d+(?:\.\d+)?)%\s*used|(\d+(?:\.\d+)?)%)/i);
  const freeResetM = freeBlock.match(/(每周限额将在[^\n]+|每週上限會於[^\n]+|每週限額將在[^\n]+|Weekly limit resets[^\n]+)/i);
  const extraBlock = txt.match(/(?:额外的使用额度|額外符元|額外的使用額度|Additional tokens|Additional usage|Extra usage|Extra tokens)[\s\S]{0,180}/i)?.[0] || '';
  const extraPctM = extraBlock.match(/(?:已使用\s*(\d+(?:\.\d+)?)%|(\d+(?:\.\d+)?)%\s*used|(\d+(?:\.\d+)?)%)/i);
  const extraRemM = extraBlock.match(/(剩余\s*[^）)\n]+|剩餘\s*[^）)\n]+|[^\n(（]*(?:remaining|left)[^\n)）]*)/i);
  let freePctVal = freePctM ? Number(freePctM[1] ?? freePctM[2] ?? freePctM[3]) : undefined;
  let extraPctVal = extraPctM ? Number(extraPctM[1] ?? extraPctM[2] ?? extraPctM[3]) : undefined;
  let extraRemText = extraRemM ? extraRemM[1].trim() : undefined;

  if (freePctVal === undefined && extraPctVal === undefined) {
    const pctMatches = Array.from(txt.matchAll(/(\d+(?:\.\d+)?)%[^\n(（]{0,20}(?:[（(]([^）)\n]+)[）)])?/g));
    if (pctMatches[0]) freePctVal = Number(pctMatches[0][1]);
    if (pctMatches[1]) {
      extraPctVal = Number(pctMatches[1][1]);
      if (!extraRemText && pctMatches[1][2]) extraRemText = pctMatches[1][2].trim();
    }
  }

  return {
    freeUsedPct: Number.isFinite(freePctVal) ? freePctVal : undefined,
    freeResetText: freeResetM ? freeResetM[1].trim() : undefined,
    extraUsedPct: Number.isFinite(extraPctVal) ? extraPctVal : undefined,
    extraRemainingText: extraRemText,
    rawText: txt.replace(/\s+/g, ' ').slice(0, 240),
    checkedAt: Date.now(),
  };
}

function formatMuseQuotaShort(q?: MuseWorkerQuota): string {
  if (!q) return '';
  const extraShort = q.extraRemainingText
    ? q.extraRemainingText
        .replace(/^(?:剩余|剩餘)\s*/, '')
        .replace(/(?:个口令|個權杖|个权杖|\s*tokens?\s*(?:remaining|left)?|\s*(?:remaining|left))/gi, '')
        .replace(/[\s\u00a0]+/g, '')
    : '';
  const hasFree = q.freeUsedPct != null;
  const hasExtraPct = q.extraUsedPct != null;
  if (extraShort) return `额外${extraShort}`;
  if (hasExtraPct) return `额外已用${q.extraUsedPct}%`;
  if (hasFree) return `无额外(免${q.freeUsedPct}%)`;
  return '已查额度';
}

async function checkGmailInPage(
  page: any,
  opts: { checkFbBan: boolean; checkGmailLogin: boolean },
): Promise<{
  fbBanResult?: FbBanSubResult;
  gmailLoginResult?: GmailLoginSubResult;
  message: string;
  aborted?: boolean;
}> {
  const targetUrl = opts.checkFbBan ? GMAIL_FB_SEARCH_URL : GMAIL_INBOX_URL;
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });

  const deadline = Date.now() + 25_000;
  let mainAppearedAt = 0;

  while (Date.now() < deadline) {
    if (abortRequested) {
      return {
        fbBanResult: opts.checkFbBan ? 'error' : undefined,
        gmailLoginResult: opts.checkGmailLogin ? 'error' : undefined,
        message: '已手动停止',
        aborted: true,
      };
    }

    const currentUrl = page.url();
    if (/accounts\.google\.com/i.test(currentUrl) || /ServiceLogin/i.test(currentUrl)) {
      return {
        fbBanResult: opts.checkFbBan ? 'not_logged_in' : undefined,
        gmailLoginResult: 'not_logged_in',
        message: 'Google 未登录或需要验证',
      };
    }

    const snapshot = await page
      .evaluate(() => {
        const main = document.querySelector('div[role="main"]');
        if (!main) {
          return { hasMain: false, rowCount: 0, hasEmptyCell: false, loading: true };
        }
        const rowCount = main.querySelectorAll('tr.zA').length;
        const hasEmptyCell = Boolean(main.querySelector('td.TC'));
        const alertText = Array.from(document.querySelectorAll('div[role="alert"]'))
          .map((el) => (el.textContent || '').trim())
          .join(' ');
        const loading = /loading|載入中|正在加载|正在載入/i.test(alertText);
        return { hasMain: true, rowCount, hasEmptyCell, loading };
      })
      .catch(() => ({ hasMain: false, rowCount: 0, hasEmptyCell: false, loading: true }));

    if (snapshot.hasMain) {
      if (!opts.checkFbBan) {
        return {
          gmailLoginResult: 'logged_in',
          message: 'Gmail 已登录',
        };
      }
      if (!mainAppearedAt) mainAppearedAt = Date.now();
      if (snapshot.rowCount > 0) {
        return {
          fbBanResult: 'banned',
          gmailLoginResult: 'logged_in',
          message: '检测到 FB 永久封号邮件',
        };
      }
      if (snapshot.hasEmptyCell && !snapshot.loading) {
        return {
          fbBanResult: 'clean',
          gmailLoginResult: 'logged_in',
          message: '未发现 FB 封号邮件',
        };
      }
      if (!snapshot.loading && Date.now() - mainAppearedAt >= 3_000) {
        return {
          fbBanResult: 'clean',
          gmailLoginResult: 'logged_in',
          message: '未发现 FB 封号邮件',
        };
      }
    }

    await sleep(0.5);
  }

  return {
    fbBanResult: opts.checkFbBan ? 'error' : undefined,
    gmailLoginResult: opts.checkGmailLogin ? 'error' : undefined,
    message: 'Gmail 页面加载超时',
  };
}

async function checkMuseQuotaInPage(
  page: any,
): Promise<{ ok: boolean; quota?: MuseWorkerQuota; rateLimited?: boolean; notLoggedIn?: boolean; error?: string; aborted?: boolean }> {
  await page.goto(MUSE_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });

  const clickMore = async (mode: 'pointer' | 'click' | 'keyboard'): Promise<string> => {
    return page
      .evaluate((clickMode: 'pointer' | 'click' | 'keyboard') => {
        const dlg = document.querySelector('[role="dialog"]') as HTMLElement | null;
        if (
          dlg &&
          (/免费版|免費方案|免費版|额外的使用额度|額外符元|額外的使用額度|Free|Extra usage|Extra tokens|Additional tokens|Additional usage/i.test(
            dlg.innerText || '',
          ) ||
            /\d+(?:\.\d+)?%/.test(dlg.innerText || ''))
        ) {
          return 'already_open';
        }
        if (document.querySelector('[role="menu"] [role="menuitem"], [role="menuitem"][data-pel-click="settings_nav_click"]')) {
          return 'menu_open';
        }
        const promoClose = document.querySelector(
          'button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]',
        ) as HTMLElement | null;
        if (promoClose) {
          try {
            promoClose.click();
          } catch {}
        }
        const btn = document.querySelector(
          'button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"], [data-testid="hatch-dock-more"]',
        ) as HTMLElement | null;
        if (btn) {
          const rect = btn.getBoundingClientRect ? btn.getBoundingClientRect() : { left: 10, top: 10, width: 20, height: 20 };
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          if (clickMode === 'pointer') {
            const pOpts: PointerEventInit = {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: cx,
              clientY: cy,
              button: 0,
              buttons: 1,
              pointerId: 1,
              pointerType: 'mouse',
              isPrimary: true,
            };
            const mOpts: MouseEventInit = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
            btn.dispatchEvent(new PointerEvent('pointerdown', pOpts));
            btn.dispatchEvent(new MouseEvent('mousedown', mOpts));
            btn.dispatchEvent(new PointerEvent('pointerup', { ...pOpts, buttons: 0 }));
            btn.dispatchEvent(new MouseEvent('mouseup', { ...mOpts, buttons: 0 }));
          } else if (clickMode === 'click') {
            try {
              btn.focus();
            } catch {}
            btn.click();
          } else {
            try {
              btn.focus();
            } catch {}
            btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            btn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          }
          return 'clicked_more';
        }
        const href = String(location.href || '');
        const bodyTxt = (document.body?.innerText || '').slice(0, 600);
        if (
          /\/login|\/signin|\/auth/i.test(href) ||
          (/登录|登入|Sign in|Log in|Continue with/i.test(bodyTxt) &&
            !document.querySelector('[data-message-id], textarea, [contenteditable="true"]'))
        ) {
          return 'not_logged_in';
        }
        return 'no_more_btn';
      }, mode)
      .catch(() => 'no_more_btn');
  };

  const clickSettings = async (): Promise<string> => {
    return page
      .evaluate(() => {
        const dlg = document.querySelector('[role="dialog"]') as HTMLElement | null;
        if (
          dlg &&
          (/免费版|免費方案|免費版|额外的使用额度|額外符元|額外的使用額度|Free|Extra usage|Extra tokens|Additional tokens|Additional usage/i.test(
            dlg.innerText || '',
          ) ||
            /\d+(?:\.\d+)?%/.test(dlg.innerText || ''))
        ) {
          return 'already_open';
        }
        const item =
          (document.querySelector(
            '[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"], [role="menuitem"][data-pel-click="settings_nav_click"]',
          ) as HTMLElement | null) ||
          (Array.from(document.querySelectorAll('[role="menuitem"]')).find((e) =>
            /^(设置|設定|Settings|Paramètres|Ajustes|Einstellungen)/i.test(((e as HTMLElement).innerText || '').trim()),
          ) as HTMLElement | undefined);
        if (!item) return 'no_settings_item';
        const rect = item.getBoundingClientRect ? item.getBoundingClientRect() : { left: 10, top: 10, width: 20, height: 20 };
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const pOpts: PointerEventInit = {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: cx,
          clientY: cy,
          button: 0,
          buttons: 1,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        };
        const mOpts: MouseEventInit = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
        item.dispatchEvent(new PointerEvent('pointerdown', pOpts));
        item.dispatchEvent(new MouseEvent('mousedown', mOpts));
        item.dispatchEvent(new PointerEvent('pointerup', { ...pOpts, buttons: 0 }));
        item.dispatchEvent(new MouseEvent('mouseup', { ...mOpts, buttons: 0 }));
        item.click();
        return 'clicked_settings';
      })
      .catch(() => 'no_settings_item');
  };

  const readAndClose = async (): Promise<{ ready: boolean; rateLimited?: boolean; txt?: string }> => {
    return page
      .evaluate(() => {
        const dlg = document.querySelector('[role="dialog"]') as HTMLElement | null;
        if (!dlg) return { ready: false };
        const txt = dlg.innerText || '';
        if (/请求次数过多|嘗試次數過多|尝试次数过多|Too many requests|rate limit/i.test(txt)) {
          return { ready: true, rateLimited: true, txt };
        }
        if (/正在加载你的使用情况|正在載入你的使用情況|正在載入.*使用量|Loading/i.test(txt)) {
          return { ready: false };
        }
        const hasQuotaSignal =
          /免费版|免費方案|免費版|额外的使用额度|額外符元|額外的使用額度|Free|Extra usage|Extra tokens|Additional tokens|Additional usage|无法加载使用情况|無法載入使用量|Unable to load usage/i.test(
            txt,
          ) || /\d+(?:\.\d+)?%/.test(txt);
        if (!hasQuotaSignal) {
          const dlgRect = dlg.getBoundingClientRect();
          const navBtns = Array.from(dlg.querySelectorAll('button')).filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 40 && r.height > 20 && r.left < dlgRect.left + 260;
          });
          if (navBtns.length > 0 && !dlg.dataset.__quotaSwitchedGeneral) {
            dlg.dataset.__quotaSwitchedGeneral = '1';
            try {
              (navBtns[0] as HTMLElement).click();
            } catch {}
          }
          return { ready: false };
        }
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
        return { ready: true, txt: txt.slice(0, 1500) };
      })
      .catch(() => ({ ready: false }));
  };

  let s1 = 'no_more_btn';
  let notLoggedInHits = 0;
  const btnDeadline = Date.now() + 18_000;
  while (Date.now() < btnDeadline) {
    if (abortRequested) return { ok: false, error: '已手动停止', aborted: true };
    s1 = await clickMore('pointer');
    if (s1 === 'already_open' || s1 === 'menu_open' || s1 === 'clicked_more') break;
    if (s1 === 'not_logged_in') {
      notLoggedInHits += 1;
      if (notLoggedInHits >= 3) break;
    } else {
      notLoggedInHits = 0;
    }
    await sleep(0.7);
  }

  if (s1 === 'not_logged_in') {
    return { ok: false, notLoggedIn: true, error: '未登录 Muse' };
  }
  if (s1 === 'no_more_btn') {
    return { ok: false, error: '未找到 Muse 设置入口' };
  }

  if (s1 !== 'already_open') {
    let settingsClicked = false;
    const retryModes: Array<'pointer' | 'click' | 'keyboard'> = ['pointer', 'click', 'keyboard'];
    for (let attempt = 0; attempt < retryModes.length; attempt++) {
      if (abortRequested) return { ok: false, error: '已手动停止', aborted: true };
      if (attempt > 0) {
        const retryOpen = await clickMore(retryModes[attempt]);
        if (retryOpen === 'already_open') {
          settingsClicked = true;
          break;
        }
      }
      for (let mIdx = 0; mIdx < 6; mIdx++) {
        await sleep(0.25);
        const s2 = await clickSettings();
        if (s2 === 'clicked_settings' || s2 === 'already_open') {
          settingsClicked = true;
          break;
        }
      }
      if (settingsClicked) break;
    }
    if (!settingsClicked) {
      return { ok: false, error: '未找到 Muse 设置菜单' };
    }
  }

  let read: { ready: boolean; rateLimited?: boolean; txt?: string } = { ready: false };
  for (let pIdx = 0; pIdx < 16; pIdx++) {
    if (abortRequested) return { ok: false, error: '已手动停止', aborted: true };
    await sleep(0.35);
    read = await readAndClose();
    if (read?.ready) break;
  }

  if (read?.rateLimited) {
    return { ok: false, rateLimited: true, error: 'Muse 限流，已暂停查额度' };
  }
  if (!read?.ready || !read?.txt) {
    return { ok: false, error: 'Muse 使用情况加载超时' };
  }

  const quota = parseMuseQuotaText(String(read.txt));
  return { ok: true, quota };
}

async function checkMuseQuotaViaPool(
  accountId: number,
  opts: { autoOpen: boolean; autoCloseOpened: boolean },
): Promise<{ ok: boolean; quota?: MuseWorkerQuota; rateLimited?: boolean; error?: string }> {
  let result: { ok: boolean; quota?: MuseWorkerQuota; rateLimited?: boolean; error?: string } = {
    ok: false,
    error: '查 Muse 额度失败',
  };
  const run = async () => {
    const { musePoolManager } = await import('@main/musePool/manager');
    const key = `acc:${accountId}`;
    const res = await musePoolManager.checkWorkersQuota({
      keys: [key],
      autoOpen: opts.autoOpen,
      autoCloseOpened: opts.autoCloseOpened,
      concurrency: 1,
    });
    const entry = (res.results || []).find((r) => r.key === key) || res.results?.[0];
    if (entry?.ok && entry.quota) {
      result = { ok: true, quota: entry.quota, rateLimited: res.rateLimited };
    } else {
      result = {
        ok: false,
        rateLimited: res.rateLimited,
        error: entry?.error || (res.rateLimited ? 'Muse 限流，已暂停查额度' : '未能读取 Muse 额度'),
      };
    }
  };
  const next = musePoolQuotaQueue.then(run, run);
  musePoolQuotaQueue = next.catch(() => {});
  await next;
  return result;
}

async function saveQuotaToPool(accountId: number, quota: MuseWorkerQuota): Promise<void> {
  const { musePoolManager } = await import('@main/musePool/manager');
  musePoolManager.saveWorkerQuotas([{ key: `acc:${accountId}`, quota }]);
}

export async function startFbBanCheck(payload: {
  accountIds: number[];
  concurrency?: number;
  tagName?: string;
  verificationTagName?: string;
  checkFbBan?: boolean;
  checkGmailLogin?: boolean;
  checkMuseQuota?: boolean;
}): Promise<{ started: boolean; reason?: string }> {
  if (activeState?.running) {
    return { started: false, reason: '已有检测任务正在运行中' };
  }

  const checks: FbBanCheckOptions = {
    fbBan: payload.checkFbBan !== undefined ? Boolean(payload.checkFbBan) : true,
    gmailLogin: payload.checkGmailLogin !== undefined ? Boolean(payload.checkGmailLogin) : true,
    museQuota: Boolean(payload.checkMuseQuota),
  };

  if (!checks.fbBan && !checks.gmailLogin && !checks.museQuota) {
    return { started: false, reason: '请至少选择一项要检测的项目' };
  }

  const uniqueIds = Array.from(new Set((payload.accountIds || []).map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  if (uniqueIds.length === 0) {
    return { started: false, reason: '请先勾选要检测的账号' };
  }

  const allAccounts = await db.Account.getAllAccounts();
  const accountById = new Map(allAccounts.map((a) => [a.id, a]));
  const items: FbBanCheckItem[] = [];
  for (const id of uniqueIds) {
    const acc = accountById.get(id);
    if (acc?.email) {
      items.push({ id: acc.id, email: acc.email, status: 'pending', checks: { ...checks } });
    }
  }

  if (items.length === 0) {
    return { started: false, reason: '未找到有效的勾选账号' };
  }

  const concurrency = Math.max(1, Math.min(10, Math.floor(Number(payload.concurrency) || 2)));
  const tagName = String(payload.tagName || DEFAULT_TAG_NAME).trim() || DEFAULT_TAG_NAME;
  const verificationTagName = String(payload.verificationTagName || VERIFICATION_TAG_NAME).trim() || VERIFICATION_TAG_NAME;

  abortRequested = false;
  activeState = {
    running: true,
    aborted: false,
    tagName,
    verificationTagName,
    checks,
    concurrency,
    total: items.length,
    completed: 0,
    bannedCount: 0,
    verificationCount: 0,
    quotaSuccessCount: 0,
    quotaRateLimited: false,
    items,
  };
  emitProgress();

  void (async () => {
    let cursor = 0;
    const { firefoxPoolManager } = await import('@main/firefoxPool/manager');

    const runWorker = async () => {
      while (!abortRequested) {
        const idx = cursor++;
        if (idx >= items.length) break;
        const item = items[idx];

        const needGmail = checks.fbBan || checks.gmailLogin;
        const needMuse = checks.museQuota && !activeState?.quotaRateLimited;
        const runningPid = findRunningPidForAccountEmail(item.email);
        const isFirefoxAcc = firefoxPoolManager.isFirefoxAccount(item.id);

        item.status = 'checking';
        item.checks = { ...checks };
        item.message = needGmail ? '正在打开 Gmail 检测...' : '正在检测 Muse 额度...';
        emitProgress();

        try {
          // 情况 1：仅查 Muse 额度，且账号为火狐同步账号或谷歌浏览器已打开 → 直接走 musePoolManager（支持火狐容器 & 已开窗口）
          if (!needGmail && checks.museQuota && (isFirefoxAcc || Boolean(runningPid))) {
            if (activeState?.quotaRateLimited) {
              item.quotaError = '已遇 Muse 限流跳过';
              item.status = 'error';
              item.message = item.quotaError;
            } else {
              const poolRes = await checkMuseQuotaViaPool(item.id, {
                autoOpen: !runningPid,
                autoCloseOpened: !runningPid,
              });
              if (poolRes.rateLimited && activeState) {
                activeState.quotaRateLimited = true;
              }
              if (poolRes.ok && poolRes.quota) {
                item.quotaChecked = true;
                item.quotaText = formatMuseQuotaShort(poolRes.quota);
                activeState!.quotaSuccessCount += 1;
                item.status = 'done';
                item.message = `Muse 额度：${item.quotaText}`;
              } else {
                item.quotaError = poolRes.error || '未能读取 Muse 额度';
                item.status = 'error';
                item.message = item.quotaError;
              }
            }
            continue;
          }

          // 情况 2：需要启动独立 Chrome 窗口，但该账号 Chrome 已打开
          if (runningPid) {
            if (needGmail) {
              if (checks.fbBan) item.fbBanResult = 'skipped';
              if (checks.gmailLogin) item.gmailLoginResult = 'skipped';
            }
            if (needMuse) {
              item.message = '浏览器已打开，尝试读取 Muse 额度...';
              emitProgress();
              const poolRes = await checkMuseQuotaViaPool(item.id, { autoOpen: false, autoCloseOpened: false });
              if (poolRes.rateLimited && activeState) {
                activeState.quotaRateLimited = true;
              }
              if (poolRes.ok && poolRes.quota) {
                item.quotaChecked = true;
                item.quotaText = formatMuseQuotaShort(poolRes.quota);
                activeState!.quotaSuccessCount += 1;
              } else {
                item.quotaError = poolRes.error || '未读取到额度';
              }
            }
            item.status = 'skipped_running';
            item.message = item.quotaText
              ? `浏览器已打开(跳过Gmail) · 额度：${item.quotaText}`
              : '浏览器已打开，请先关闭';
            continue;
          }

          // 情况 3：启动一次 Chrome 窗口，在同一个会话里依次完成 Gmail 检测 + Muse 额度检测
          let tryFirefoxQuotaFallback = false;
          const session = await launchBrowserSession(item.email);
          const msgParts: string[] = [];
          try {
            const { page } = session;

            if (needGmail) {
              item.message = checks.fbBan ? '正在检测 Gmail / FB 封号...' : '正在检测 Gmail 登录状态...';
              emitProgress();
              const gmailRes = await checkGmailInPage(page, {
                checkFbBan: checks.fbBan,
                checkGmailLogin: checks.gmailLogin,
              });
              if (gmailRes.aborted) {
                item.status = 'error';
                item.message = '已手动停止';
                continue;
              }
              if (gmailRes.fbBanResult) item.fbBanResult = gmailRes.fbBanResult;
              if (gmailRes.gmailLoginResult) item.gmailLoginResult = gmailRes.gmailLoginResult;
              msgParts.push(gmailRes.message);

              if (checks.fbBan && gmailRes.fbBanResult === 'banned') {
                applyTagToAccount(item.id, tagName);
                item.fbTagged = true;
                activeState!.bannedCount += 1;
              }
              if (checks.gmailLogin && gmailRes.gmailLoginResult === 'not_logged_in') {
                applyTagToAccount(item.id, verificationTagName);
                item.verificationTagged = true;
                activeState!.verificationCount += 1;
              }
            }

            if (checks.museQuota && !abortRequested) {
              if (activeState?.quotaRateLimited) {
                item.quotaError = '已遇 Muse 限流跳过';
                msgParts.push(item.quotaError);
              } else {
                item.message = '正在检测 Muse 额度...';
                emitProgress();
                const quotaRes = await checkMuseQuotaInPage(page);
                if (quotaRes.aborted) {
                  item.status = 'error';
                  item.message = '已手动停止';
                  continue;
                }
                if (quotaRes.rateLimited && activeState) {
                  activeState.quotaRateLimited = true;
                }
                if (quotaRes.ok && quotaRes.quota) {
                  await saveQuotaToPool(item.id, quotaRes.quota);
                  item.quotaChecked = true;
                  item.quotaText = formatMuseQuotaShort(quotaRes.quota);
                  activeState!.quotaSuccessCount += 1;
                  msgParts.push(`额度：${item.quotaText}`);
                } else if (quotaRes.notLoggedIn && isFirefoxAcc) {
                  tryFirefoxQuotaFallback = true;
                } else {
                  item.quotaError = quotaRes.error || '未能读取 Muse 额度';
                  msgParts.push(`额度：${item.quotaError}`);
                }
              }
            }
          } finally {
            await session.closeBrowser().catch(() => {});
          }

          // 若 Chrome 未登录 Muse 但账号在火狐同步了 Muse，关完 Chrome 后补查火狐 Muse 额度
          if (tryFirefoxQuotaFallback && !abortRequested && !activeState?.quotaRateLimited) {
            item.message = 'Chrome 未登录 Muse，尝试通过火狐读取额度...';
            emitProgress();
            const ffRes = await checkMuseQuotaViaPool(item.id, { autoOpen: true, autoCloseOpened: true });
            if (ffRes.rateLimited && activeState) {
              activeState.quotaRateLimited = true;
            }
            if (ffRes.ok && ffRes.quota) {
              item.quotaChecked = true;
              item.quotaText = formatMuseQuotaShort(ffRes.quota);
              activeState!.quotaSuccessCount += 1;
              msgParts.push(`额度：${item.quotaText}`);
            } else {
              item.quotaError = ffRes.error || '未登录 Muse';
              msgParts.push(`额度：${item.quotaError}`);
            }
          }

          // 汇总主状态（保持兼容旧展示逻辑）
          if (item.message === '已手动停止') {
            item.status = 'error';
          } else if (checks.fbBan && item.fbBanResult === 'banned') {
            item.status = 'banned';
          } else if (item.gmailLoginResult === 'not_logged_in') {
            item.status = 'not_logged_in';
          } else if (checks.fbBan && item.fbBanResult === 'clean') {
            item.status = 'clean';
          } else if (
            (checks.gmailLogin && item.gmailLoginResult === 'logged_in') ||
            (checks.museQuota && item.quotaChecked)
          ) {
            item.status = 'done';
          } else {
            item.status = 'error';
          }
          item.message = msgParts.filter(Boolean).join(' · ') || '检测完成';
        } catch (err: any) {
          item.status = 'error';
          item.message = err?.message ? String(err.message) : '检测失败';
        } finally {
          if (item.message !== '已手动停止') {
            try {
              saveCheckRecord(item);
            } catch (err) {
              console.error('[FbBanCheck] 保存检测记录失败:', err);
              item.message = `${item.message || '检测完成'}（历史记录保存失败）`;
            }
          }
          activeState!.completed += 1;
          emitProgress();
        }
      }
    };

    const workerCount = Math.min(concurrency, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    if (activeState) {
      activeState.running = false;
      activeState.aborted = abortRequested;
      emitProgress();
    }
  })();

  return { started: true };
}

export async function stopFbBanCheck(): Promise<boolean> {
  if (!activeState?.running) return false;
  abortRequested = true;
  activeState.aborted = true;
  emitProgress();
  return true;
}

export function getFbBanCheckProgress(): FbBanCheckProgress | null {
  if (!activeState) return null;
  return {
    ...activeState,
    checks: { ...activeState.checks },
    items: activeState.items.map((item) => ({
      ...item,
      checks: item.checks ? { ...item.checks } : undefined,
    })),
  };
}
