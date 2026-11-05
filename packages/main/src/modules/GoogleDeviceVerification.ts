import type { Page } from 'playwright-core';

export class GoogleDeviceVerificationError extends Error {
  constructor() {
    super('需要手机验证：Google 要求在手机上确认身份，已跳过');
    this.name = 'GoogleDeviceVerificationError';
  }
}

export function getGoogleLoginFailure(url: string, text = ''): string | undefined {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  if (parsed.hostname !== 'accounts.google.com') return undefined;
  const normalized = text.replace(/\s+/g, ' ');
  if (parsed.pathname.includes('/challenge/pwd') &&
    /(?:密码|密碼)(?:错误|錯誤|不正确|不正確)|(?:您的|你的|您輸入的|您输入的)?(?:密码|密碼)\s*(?:在\s*.{0,30}?(?:前|之前)\s*)?(?:发生了更改|已被更改|已更改|已變更|已變更過|不正确|不正確)|wrong password|incorrect password|(?:your )?password (?:was|has been) changed/i.test(normalized)) {
    return '密码错误：密码不正确或已被更改';
  }
  if (parsed.pathname.includes('/challenge/recaptcha') ||
    (parsed.pathname.includes('/challenge/') && /人机验证|人機驗證|不是机器人|不是機器人|not a robot|prove you.re not a robot/i.test(normalized))) {
    return '人机验证：Google 要求人机验证，已跳过';
  }
  if (isGoogleDeviceVerification(url, text) || /\/challenge\/ipp\/(?:consent|verify)/.test(parsed.pathname)) {
    return '需要手机验证：Google 要求手机确认或短信验证，已跳过';
  }
  return undefined;
}

export function isGoogleDeviceVerification(url: string, text = ''): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.hostname !== 'accounts.google.com' || !parsed.pathname.includes('/challenge/')) return false;
  // Google Prompt 的设备确认页面，包括数字匹配（dp）和“请查看手机”（az），按路径判断不受语言影响。
  if (/\/challenge\/(?:dp|az)(?:\/|$)/.test(parsed.pathname)) return true;
  const normalized = text.replace(/\s+/g, ' ');
  return /(?:发送|發送|傳送|已向).{0,100}(?:通知|提示)/.test(normalized)
    && /(?:手机|手機|iPhone|iPad|Android)/i.test(normalized)
    && /(?:点按|点击|輕觸|輕按|點選|點按|打开|開啟)/.test(normalized)
    || /(?:check your phone|tap yes on your phone|sent a notification to|open the Gmail app)/i.test(normalized);
}

export const GOOGLE_RECAPTCHA_ERROR = '人机验证：Google 要求人机验证，已跳过';
export const GOOGLE_ACCOUNT_DELETED_ERROR = '账号已注销：Google 提示该账号已被删除，已停止';

/** Google「账号已被删除」页面标题（多语言） */
const ACCOUNT_DELETED_PATTERN = /(?:账号|帐号|帳號|帳戶|账户)(?:已被|已遭|已)(?:删除|刪除|注销|註銷)|account (?:was |has been )?(?:recently )?deleted|this account (?:was|has been) (?:recently )?deleted|アカウント(?:は|が)?削除されました|계정이 삭제됨|계정이 삭제되었습니다|cuenta (?:se ha )?eliminad[ao]|compte supprimé|konto gelöscht|аккаунт удален/i;

/** 只看页面标题，避免正文里的帮助链接等文字误判 */
export async function isGoogleAccountDeleted(page: Page): Promise<boolean> {
  let parsed: URL;
  try { parsed = new URL(page.url()); } catch { return false; }
  if (parsed.hostname !== 'accounts.google.com') return false;
  const headings = await page.locator('h1, [role="heading"]').allInnerTexts().catch(() => [] as string[]);
  return headings.some(text => ACCOUNT_DELETED_PATTERN.test(text.replace(/\s+/g, ' ').trim()));
}

/**
 * 人机验证不一定跳到 /challenge/recaptcha，也可能直接嵌在邮箱/密码页里
 * （URL 不变，只多出验证码图片或 reCAPTCHA 复选框），只看 URL 会一直重复提交。
 */
export async function isGoogleRecaptchaVisible(page: Page): Promise<boolean> {
  let parsed: URL;
  try { parsed = new URL(page.url()); } catch { return false; }
  if (parsed.hostname !== 'accounts.google.com') return false;
  if (parsed.pathname.includes('/challenge/recaptcha')) return true;
  // 隐形 reCAPTCHA（size=invisible）是正常页面的一部分，不能当作验证码。
  const captcha = page.locator([
    '#captchaimg',
    'img[src*="/Captcha?"]',
    'input[name="ca"]',
    'iframe[src*="recaptcha"][src*="anchor"]:not([src*="size=invisible"])',
    'iframe[src*="recaptcha"][src*="bframe"]',
  ].join(', '));
  const count = await captcha.count().catch(() => 0);
  for (let index = 0; index < count; index++) {
    const box = await captcha.nth(index).boundingBox().catch(() => null);
    if (box && box.width > 30 && box.height > 30) return true;
  }
  return false;
}

export async function rejectGoogleDeviceVerification(
  page: Page,
  options?: { allowManualRecaptcha?: boolean },
): Promise<void> {
  const url = page.url();
  if (isGoogleDeviceVerification(url)) throw new GoogleDeviceVerificationError();
  // 账号已被删除：不在 /challenge/ 路径下，需在提前返回前检测
  if (await isGoogleAccountDeleted(page)) throw new Error(GOOGLE_ACCOUNT_DELETED_ERROR);
  const allowManualRecaptcha = !!options?.allowManualRecaptcha;
  if (!allowManualRecaptcha && await isGoogleRecaptchaVisible(page)) {
    throw new Error(GOOGLE_RECAPTCHA_ERROR);
  }
  if (!url.startsWith('https://accounts.google.com/') || !url.includes('/challenge/')) return;
  // 密码框被 Google 标记为无效即代表密码错误，与界面语言无关。
  if (url.includes('/challenge/pwd')) {
    const invalidPassword = page.locator('input[type="password"][aria-invalid="true"], input[name="Passwd"][aria-invalid="true"]').first();
    if (await invalidPassword.isVisible().catch(() => false)) {
      throw new Error('密码错误：密码不正确或已被更改');
    }
  }
  // 导航期间可能暂时无法读取正文；下一次循环继续检测。
  const text = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
  if (isGoogleDeviceVerification(url, text)) throw new GoogleDeviceVerificationError();
  const failure = getGoogleLoginFailure(url, text);
  if (failure?.startsWith('密码错误')) {
    // 只有密码框明确处于校验失败状态才终止登录，不能按整页普通文案判断。
    const invalidPassword = page.locator('input[type="password"][aria-invalid="true"], input[name="Passwd"][aria-invalid="true"]').first();
    const invalidVisible = await invalidPassword.isVisible().catch(() => false);
    if (!invalidVisible) {
      const alerts = await page.locator('[role="alert"]').allInnerTexts().catch(() => []);
      if (!alerts.some(alert => getGoogleLoginFailure(url, alert)?.startsWith('密码错误'))) return;
    }
  }
  if (failure?.startsWith('人机验证') && allowManualRecaptcha) return;
  if (failure) throw new Error(failure);
}
