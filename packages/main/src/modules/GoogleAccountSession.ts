import type { Page } from 'playwright-core';

export const GOOGLE_ACCOUNT_URL = 'https://myaccount.google.com/';
// 账号自身语言可能是任意语种；通过 hl 固定登录流程界面语言，减少依赖文案的判断出错。
export const GOOGLE_UI_LANGUAGE = 'zh-CN';
export const GOOGLE_ACCOUNT_ENTRY_URL = `${GOOGLE_ACCOUNT_URL}?hl=${GOOGLE_UI_LANGUAGE}`;
export const GOOGLE_ACCOUNT_CHOOSER_URL =
  `https://accounts.google.com/AccountChooser?hl=${GOOGLE_UI_LANGUAGE}&continue=${encodeURIComponent(GOOGLE_ACCOUNT_ENTRY_URL)}`;
/** 直接进入“使用其他账号”的邮箱输入页，不需要识别任何语言的按钮文字。 */
export const GOOGLE_ADD_ACCOUNT_URL =
  `https://accounts.google.com/signin/v2/identifier?hl=${GOOGLE_UI_LANGUAGE}&flowName=GlifWebSignIn&flowEntry=AddSession&continue=${encodeURIComponent(GOOGLE_ACCOUNT_ENTRY_URL)}`;

export function isGoogleAccountLandingPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' &&
      ['google.com', 'www.google.com', 'accounts.google.com', 'myaccount.google.com'].includes(parsed.hostname) &&
      /^\/(?:account\/about|about|intro)(?:\/|$)/.test(parsed.pathname);
  } catch {
    return false;
  }
}

// 该函数也会在浏览器内执行，不能引用模块作用域里的变量。返回页面上匹配到的邮箱。
export function findExpectedGoogleAccountOnPage(expectedEmails: string[]): string | null {
  if (window.location.origin !== 'https://myaccount.google.com' ||
      /^\/(?:intro|about|account\/about)(?:\/|$)/.test(window.location.pathname)) return null;

  // Gmail 地址忽略大小写、点号和 +别名，避免用户填写格式与页面显示不同导致误判。
  const normalize = (value: string) => {
    const [local = '', domain = ''] = value.trim().toLowerCase().split('@');
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
      return `${local.split('+')[0].replace(/\./g, '')}@gmail.com`;
    }
    return `${local}@${domain}`;
  };
  const expected = new Set(expectedEmails.map(normalize));
  for (const element of Array.from(document.querySelectorAll('[aria-label]'))) {
    if (!element.getClientRects().length) continue;
    const label = element.getAttribute('aria-label') || '';
    const emails = label.match(/[^\s<>()[\]（）,:：;]+@[^\s<>()[\]（）,:：;]+/g) || [];
    const hit = emails.find((email) => expected.has(normalize(email)));
    if (hit) return hit;
  }
  return null;
}

export function normalizeGoogleEmail(value: string): string {
  const [local = '', domain = ''] = value.trim().toLowerCase().split('@');
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return `${local.split('+')[0].replace(/\./g, '')}@gmail.com`;
  }
  return `${local}@${domain}`;
}

export interface ListedGoogleAccount {
  email: string;
  signedIn: boolean;
}

/** 解析 Chrome 同款 ListAccounts 接口：[3]=邮箱，[9]=0 表示会话失效，[14]=1 表示已退出。 */
export function parseListAccounts(body: string): ListedGoogleAccount[] | null {
  const start = body.indexOf('[');
  if (start < 0) return null;
  let data: unknown;
  try { data = JSON.parse(body.slice(start)); } catch { return null; }
  if (!Array.isArray(data) || !Array.isArray(data[1])) return null;
  return data[1]
    .filter((account: unknown): account is unknown[] => Array.isArray(account) && typeof account[3] === 'string')
    .map((account) => ({
      email: String(account[3]),
      signedIn: account[9] !== 0 && account[14] !== 1,
    }));
}

/** 读取浏览器里 Google 已知的账号列表。该接口只接受 POST，GET 会返回 400。 */
export async function listGoogleAccounts(page: Page): Promise<ListedGoogleAccount[] | null> {
  try {
    const response = await page.context().request.post(
      'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard',
      { timeout: 5_000, failOnStatusCode: false },
    );
    if (!response.ok()) return null;
    return parseListAccounts(await response.text());
  } catch {
    return null;
  }
}

export interface ExpectedAccountOptions {
  /** 已知的同一账号的其他地址（登录邮箱可能只是账号的辅助/旧地址）。 */
  aliases?: string[];
  /** 本次已经用该账号密码完成验证，可以接受当前唯一登录中的账号。 */
  authenticatedThisRun?: boolean;
  timeoutMs?: number;
}

/**
 * 确认账号中心当前登录的是任务账号，返回 Google 实际显示的邮箱；无法确认返回 null。
 * 登录邮箱可能是账号的辅助地址或已更改的旧 Gmail 地址，Google 只显示主地址，
 * 因此每个账号独立配置文件里“唯一登录中的账号”也视为任务账号。
 */
export async function waitForExpectedGoogleAccount(
  page: Page,
  email: string,
  options: ExpectedAccountOptions = {},
): Promise<string | null> {
  const accepted = [email, ...(options.aliases || [])];
  const acceptedSet = new Set(accepted.map(normalizeGoogleEmail));
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  let lastApiCheck = 0;
  while (Date.now() < deadline) {
    if (page.isClosed()) return null;
    let parsed: URL;
    try { parsed = new URL(page.url()); } catch { return null; }
    // 已跳到登录/验证/介绍页时立即交回主循环，不再白等。
    if (parsed.hostname !== 'myaccount.google.com' || isGoogleAccountLandingPage(parsed.href)) return null;

    const onPage = await page.evaluate(findExpectedGoogleAccountOnPage, accepted).catch(() => null);
    if (onPage) return onPage;
    if (Date.now() - lastApiCheck >= 1_500) {
      lastApiCheck = Date.now();
      const accounts = await listGoogleAccounts(page);
      if (accounts) {
        const signedIn = accounts.filter((account) => account.signedIn);
        const match = signedIn.find((account) => acceptedSet.has(normalizeGoogleEmail(account.email)));
        if (match) return match.email;
        // 配置文件按任务邮箱独立：只有这一个账号且处于登录状态，就是任务账号（邮箱为其主地址）。
        if (signedIn.length === 1 && (accounts.length === 1 || options.authenticatedThisRun)) {
          return signedIn[0].email;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}
