import { clickGoogleSkipButton, dismissGoogleOptionalPrompt } from './GoogleOptionalPrompts';
import { GOOGLE_RECAPTCHA_ERROR, isGoogleRecaptchaVisible, rejectGoogleDeviceVerification } from './GoogleDeviceVerification';
import { GOOGLE_ACCOUNT_URL, GOOGLE_ACCOUNT_ENTRY_URL, GOOGLE_ACCOUNT_CHOOSER_URL, GOOGLE_ADD_ACCOUNT_URL, isGoogleAccountLandingPage, normalizeGoogleEmail, waitForExpectedGoogleAccount } from './GoogleAccountSession';
import { lowDb } from '@main/lowdb';
import { submitGoogleLoginStep } from './GoogleLoginActions';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import totp from 'totp-generator';
import type { Page, Browser } from 'playwright-core';
import {
  AccountInfo,
  BrowserSession,
  LoginCallbacks,
  launchBrowserSession,
  sleep,
  addHighlightBorder,
  removeHighlightBorder,
  isBrowserConnected,
  BrowserDisconnectedError,
} from './LoginCommon';
import { selectors, useSelector } from './CommonSelector';
import { db } from '@main/db/DBServer';

/** 新版是 /v3/signin/accountchooser（全小写），旧版是 /AccountChooser，必须忽略大小写。 */
function isAccountChooserUrl(url: string): boolean {
  return /accountchooser|signin\/(?:v2\/)?chooser/i.test(url);
}

export async function performGoogleAccountLogin(
  page: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<void> {
  if (!accountInfo) {
    throw new Error('账户信息是必需的！请提供 email、password 和 twoStepCode');
  }

  const loginEmail = String(accountInfo.email || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
  const loginPassword = accountInfo.password;
  const loginTwoStepCode = accountInfo.twoFactorCode;

  // 登录邮箱可能只是账号的辅助/旧地址，Google 页面只显示主地址。
  // 记住确认过的主地址，否则已登录的账号会因“邮箱不一致”不断重新登录。
  const aliasKey = normalizeGoogleEmail(String(accountInfo.email || '').replace(/[\u200B-\u200D\uFEFF]/g, ''));
  const knownAliases = ((lowDb.get(['googleAccountAliases', aliasKey]).value() as string[] | undefined) || [])
    .filter((alias) => typeof alias === 'string' && alias.includes('@'));
  let authenticatedThisRun = false;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginEmail)) {
    throw new Error('账号邮箱格式无效：请检查是否含有隐藏字符或缺少 @');
  }

  const { clickBySelector, isElementExist } = useSelector(page);

  const checkBrowserConnected = () => {
    if (!isBrowserConnected(browser)) {
      throw new BrowserDisconnectedError();
    }
  };

  // 未开启“人工处理人机验证”时，一旦出现验证码立即失败关闭，不再等待。
  const settings = await db.Settings.getSettings();
  const allowManualRecaptcha = !!settings?.allowManualGoogleRecaptcha;
  const rejectBlockingChallenge = () => rejectGoogleDeviceVerification(page, { allowManualRecaptcha });

  async function waitForManualRecaptcha(): Promise<void> {
    callbacks?.onWaitingForActions?.();
    await bringToFront(page, loginEmail);
    await addHighlightBorder(page);
    while (await isGoogleRecaptchaVisible(page)) {
      checkBrowserConnected();
      await sleep(1);
    }
    await removeHighlightBorder(page);
  }

  /** 页面刚渲染时按钮可能尚未出现，短暂轮询即可，不逐个选择器长时间等待。 */
  async function waitAndClickSkip(timeoutMs = 4_000): Promise<boolean> {
    const startUrl = page.url();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      checkBrowserConnected();
      if (await clickGoogleSkipButton(page)) {
        await sleep(1);
        return true;
      }
      if (page.url() !== startUrl) return true;
      await sleep(0.5);
    }
    return false;
  }

  async function clickFirstVisible(
    selectors: string[],
    timeout = 2000,
    options?: { focus?: boolean; delayAfter?: number },
  ): Promise<boolean> {
    for (const sel of selectors) {
      try {
        const locator = page.locator(sel).first();
        await locator.waitFor({ state: 'visible', timeout });
        if (options?.focus) {
          await locator.focus();
          await sleep(0.2);
        }
        await locator.click();
        if (options?.delayAfter) {
          await sleep(options.delayAfter);
        } else {
          await sleep(1);
        }
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async function fillEmailIfVisible(timeout = 1_000): Promise<boolean> {
    if (!page.url().includes('identifier')) return false;
    const emailInput = page
      .locator('#identifierId, input[name="identifier"]')
      .first();
    try {
      await emailInput.waitFor({ state: 'visible', timeout });
      // Google v3 页面有时在元素刚可见时仍会替换内部输入节点。
      // 先聚焦并用真实键盘事件写入，随后读取值确认，避免静默失败。
      if (!page.url().includes('identifier')) return false;
      await emailInput.fill(loginEmail, { timeout: 3_000 });

      const filledValue = await emailInput.inputValue({ timeout: 1_000 });
      if (filledValue.trim().toLowerCase() !== loginEmail.trim().toLowerCase()) {
        await emailInput.fill(loginEmail, { timeout: 3_000 });
      }

      const verifiedValue = await emailInput.inputValue({ timeout: 1_000 });
      if (verifiedValue.trim().toLowerCase() !== loginEmail.trim().toLowerCase()) {
        throw new Error('Google 邮箱输入框未能写入账号');
      }
      const nextButton = page.locator('#identifierNext').first();
      await submitGoogleLoginStep(page, nextButton, emailInput, 'identifier');
      return true;
    } catch (error) {
      // 等待按钮或 Enter 时也可能已完成跳转，让主循环继续识别新的登录步骤。
      checkBrowserConnected();
      if (!page.url().includes('identifier')) return true;
      if (timeout >= 30_000) {
        const reason = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
        throw new Error(`Google 账号填写失败；页面=${new URL(page.url()).pathname}；${reason}`);
      }
      return false;
    }
  }

  async function handleAccountChooser(): Promise<boolean> {
    // 复用浏览器配置时 Google 可能先显示旧账号列表，而不是邮箱输入框。
    // 优先选择当前任务的同名账号；没有才切换到“使用其他账号”进入输入页。
    const identifierSelector = [loginEmail, ...knownAliases]
      .map((address) => `[data-identifier="${address.replace(/"/g, '')}" i]`)
      .join(', ');
    const matchingAccount = page.locator(identifierSelector).first();
    try {
      await matchingAccount.waitFor({ state: 'visible', timeout: 1_500 });
      await matchingAccount.click();
      return true;
    } catch {
      // 账号语言不同时“使用其他账号”文字无法匹配，直接打开添加账号的登录地址。
      try {
        await page.goto(GOOGLE_ADD_ACCOUNT_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        return true;
      } catch {
        checkBrowserConnected();
        return !isAccountChooserUrl(page.url());
      }
    }
  }

  async function waitForManualVerification(urlPattern: string) {
    await rejectBlockingChallenge();
    // Google 出现设备确认、短信或人机验证时，不能继续伪装成自动执行中。
    // 这也让界面准确显示当前账号正在等待处理验证码。
    callbacks?.onWaitingForActions?.();
    await bringToFront(page, loginEmail);
    await addHighlightBorder(page);

    let isPassed = false;
    while (!isPassed) {
      await rejectBlockingChallenge();
      if (await dismissGoogleOptionalPrompt(page)) continue;
      checkBrowserConnected();
      try {
        await sleep(1);
        const url = await page.url();
        if (!url.includes(urlPattern)) {
          isPassed = true;
          break;
        }
      } catch (error) {
        if (error instanceof BrowserDisconnectedError) throw error;
        if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
        await sleep(1);
      }
    }
    await removeHighlightBorder(page);
  }

  // 只验证 Google 登录，不再依赖 Gmail 收件箱或其完整加载。
  // 带 hl 参数固定登录界面语言，避免账号语言不同导致各步骤识别失败。
  await page.goto(GOOGLE_ACCOUNT_ENTRY_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  let isGoogleLogined = false;
  let lastUrl = '';
  let retryCount = 0;
  let accountSelectionAttempts = 0;
  let passwordInteractionFailures = 0;
  let identifierSubmits = 0;
  let chooserAttempts = 0;
  let unknownErrorRetries = 0;
  const noNeedCountUrlMatch = [
    'challenge/kpe',
    'challenge/ipe/verify',
    'challenge/iap',
    'challenge/recaptcha',
    'challenge/ipp/consent',
    'accounts/SetSID',
    'challenge/ipp/verify',
  ];

  while (!isGoogleLogined) {
    checkBrowserConnected();
    let url: string;
    try {
      url = (await page.url()).split('?')[0];
    } catch (error) {
      if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
      throw error;
    }
    // 邮箱输入页提交后 URL 往往会短暂保持不变。此时仍需继续确认/提交，
    // 不能把它当作死循环直接累计到“重试次数过多”。
    const isIdentifierPage = url.includes('identifier');
    // 未登录时账号中心可能重定向到公开介绍页，其“前往 Google 账号”不会自动触发。
    // 直接进入账号选择/登录页，不依赖介绍页按钮的语言和布局。
    if (isGoogleAccountLandingPage(url)) {
      if (++accountSelectionAttempts > 2) {
        throw new Error('Google 登录入口反复返回介绍页，请检查网络后重试');
      }
      await page.goto(GOOGLE_ACCOUNT_CHOOSER_URL, { waitUntil: 'domcontentloaded' });
      continue;
    }
    await rejectBlockingChallenge();
    if (allowManualRecaptcha && await isGoogleRecaptchaVisible(page)) {
      await waitForManualRecaptcha();
      continue;
    }
    if (await dismissGoogleOptionalPrompt(page)) continue;

    // Google 偶发「出了点问题 / Something went wrong — 请重试 [下一步]」临时报错页：自动点「下一步/重试」（兼容多语言 + 单按钮兜底，最多自动重试 3 次）
    const isGoogleTransientError =
      /\/(?:unknownerror|rejected|error)(?:\/|$)/i.test(url) ||
      (url.includes('accounts.google.com') &&
        (await page
          .evaluate(() => {
            const hasAuthInput = Boolean(
              document.querySelector(
                'input[type="email"], input#identifierId, input[type="password"], input[name="Passwd"], input#totpPin, input[name="totpPin"]',
              ),
            );
            if (hasAuthInput) return false;
            const txt = (document.body?.innerText || '').replace(/\s+/g, ' ');
            return /(出了点问题|出了點問題|发生错误|發生錯誤|Something went wrong|Sorry,\s*something went wrong|Une erreur s.?est produite|Se ha producido un error|Ein Fehler ist aufgetreten|Si è verificato un errore|Er is iets misgegaan|Coś poszło nie tak|Bir sorun oluştu|Terjadi kesalahan|เกิดข้อผิดพลาด|問題が発生しました|문제가 발생했습니다|Произошла ошибка|Đã xảy ra lỗi)/i.test(
              txt,
            );
          })
          .catch(() => false)));

    if (isGoogleTransientError) {
      if (++unknownErrorRetries <= 3) {
        const clickedNext = await page
          .evaluate(() => {
            const isVis = (el: Element | null): el is HTMLElement => {
              if (!el || !(el instanceof HTMLElement)) return false;
              const st = window.getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width >= 36 && r.height >= 24;
            };
            const nextRe =
              /^(下一步|继续|繼續|重试|重試|再试一次|再試一次|Next|Try again|Retry|Continue|Suivant|Réessayer|Siguiente|Reintentar|Weiter|Erneut versuchen|Avanti|Riprova|Volgende|Dalej|İleri|Berikutnya|ถัดไป|次へ|再試行|다음|다시 시도|Далее|Повторить|Tiếp theo|Thử lại|التالي)$/i;
            const btns = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"]')).filter(
              (el): el is HTMLElement => {
                if (!isVis(el)) return false;
                if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return false;
                const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
                return t.length > 0 && t.length < 40;
              },
            );
            const hit =
              btns.find((b) => nextRe.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim())) ||
              btns.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)[0];
            if (!hit) return false;
            hit.click();
            return true;
          })
          .catch(() => false);
        await sleep(2);
        if (!clickedNext || /\/(?:unknownerror|rejected|error)(?:\/|$)/i.test(page.url())) {
          await page.goto(GOOGLE_ACCOUNT_CHOOSER_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          await sleep(1.5);
        }
        retryCount = 0;
        continue;
      }
    }

    if (url === lastUrl && retryCount !== -1 && !isIdentifierPage) {
      if (retryCount > 15) {
        if (url.includes('challenge/pwd')) {
          const error = new Error('账号或者密码错误！');
          callbacks?.onError?.(error);
          throw error;
        } else if (url.includes('challenge/totp')) {
          const error = new Error('二步验证码错误！');
          callbacks?.onError?.(error);
          throw error;
        }
        const error = new Error(`重试次数过多，无法继续！页面=${url}`);
        callbacks?.onError?.(error);
        throw error;
      }

      if (retryCount > 5 && url.includes('signin/identifier')) {
        retryCount = -1;
        await page.reload();
        continue;
      }

      if (!noNeedCountUrlMatch.some((_url) => url.includes(_url))) {
        retryCount++;
      }

      // 同一地址并不等于页面没有可执行操作：Workspace 落地页需要点击/跳转，
      // Google 密码页也可能刚刚才渲染出输入框。旧逻辑在这里 continue，导致
      // 后续分支完全不再运行，最后只会错误地报“重试次数过多”。
      await sleep(0.5);
    }
    retryCount = 0;
    lastUrl = url;

    if (url.startsWith(GOOGLE_ACCOUNT_URL)) {
      // 账号中心地址本身不能证明已登录；必须核对当前登录的账号。
      const actualEmail = await waitForExpectedGoogleAccount(page, loginEmail, {
        aliases: knownAliases,
        authenticatedThisRun,
      });
      if (actualEmail) {
        const actualKey = normalizeGoogleEmail(actualEmail);
        if (actualKey !== aliasKey && !knownAliases.some((alias) => normalizeGoogleEmail(alias) === actualKey)) {
          lowDb.set(['googleAccountAliases', aliasKey], [...knownAliases, actualEmail]).write();
          console.log(`[Gmail登录] ${loginEmail} 的账号主地址为 ${actualEmail}，已记录`);
        }
        isGoogleLogined = true;
        break;
      }
      checkBrowserConnected();
      // 检测期间已经跳到登录页时直接处理新页面，避免再次打断登录。
      if (!page.url().startsWith(GOOGLE_ACCOUNT_URL)) continue;
      if (++accountSelectionAttempts > 2) {
        throw new Error('无法确认当前 Google 账号与任务邮箱一致，请检查账号中心');
      }
      await page.goto(GOOGLE_ACCOUNT_CHOOSER_URL, { waitUntil: 'domcontentloaded' });
      continue;
    }

    if (isAccountChooserUrl(url)) {
      if (++chooserAttempts > 4) {
        throw new Error('Google 账号选择页反复出现，无法进入邮箱输入页');
      }
      if (await handleAccountChooser()) {
        continue;
      }
      await waitForManualVerification(url);
      continue;
    }

    // Google 同时使用 /signin/identifier、/signin/v2/identifier 等路径；
    // 只匹配前者会让实际邮箱框一直空着。
    if (isIdentifierPage) {
      // 检查是否有"找不到账号"错误提示
      const accountNotFound = await page.$("//*[contains(text(),'找不到您的 Google 账号') or contains(text(),'Couldn') or contains(text(),'無法找到您的 Google 帳戶')]");
      if (accountNotFound) {
        await sleep(3);
        const error = new Error('Google 账号不存在！');
        callbacks?.onError?.(error);
        throw error;
      }
      // 检查是否有"邮箱格式无效"错误提示
      const invalidEmail = await page.$("//*[contains(text(),'请输入有效的电子邮件地址') or contains(text(),'Enter a valid email') or contains(text(),'請輸入有效的電子郵件地址')]");
      if (invalidEmail) {
        await sleep(3);
        const error = new Error('邮箱格式无效！');
        callbacks?.onError?.(error);
        throw error;
      }
      // 邮箱框被标记为无效：任何语言下都表示账号找不到（格式已在开头校验）。
      const invalidIdentifier = await page
        .locator('#identifierId[aria-invalid="true"], input[name="identifier"][aria-invalid="true"]')
        .first()
        .isVisible()
        .catch(() => false);
      if (invalidIdentifier) {
        await rejectBlockingChallenge();
        const error = new Error('Google 账号不存在！');
        callbacks?.onError?.(error);
        throw error;
      }
      // 邮箱反复提交仍停在原页，通常是隐藏的验证码或风控，不能无限重填。
      if (identifierSubmits >= 5) {
        await rejectBlockingChallenge();
        const error = new Error('邮箱提交后页面未跳转（可能触发了人机验证或风控）');
        callbacks?.onError?.(error);
        throw error;
      }
      // 登录页在部分账号/网络下加载较慢，不能只等 1 秒就把任务转成人工操作。
      if (await fillEmailIfVisible(30_000)) {
        if (page.url().includes('identifier')) identifierSubmits++;
        continue;
      }
      await waitForManualVerification(url);
      continue;
    }

    if (url.includes('challenge/pwd')) {
      try {
        const passwordInput = page
          .locator('input[type="password"], input[name="Passwd"]')
          .first();
        await passwordInput.fill(loginPassword, { timeout: 3_000 });
        await submitGoogleLoginStep(page, page.locator('#passwordNext').first(), passwordInput, 'challenge/pwd');
        // 密码被接受（离开密码页且未报错）说明接下来登录的就是任务账号。
        if (!page.url().includes('challenge/pwd')) authenticatedThisRun = true;
        passwordInteractionFailures = 0;
      } catch (error) {
        checkBrowserConnected();
        if (!page.url().includes('challenge/pwd')) continue;
        // 页面替换输入框是短暂状态，先自动重试，不能一次超时就无限等待人工输入。
        if (++passwordInteractionFailures < 3) continue;
        const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
        throw new Error(`Google 密码填写或提交失败；${reason}`);
      }
      continue;
    }

    if (url.includes('challenge/totp')) {
      try {
        if (!loginTwoStepCode) {
          const error = new Error('二步验证码未配置！但却要输入二步验证码！');
          callbacks?.onError?.(error);
          throw error;
        }

        const telInput = page.locator('input#totpPin, input[name="totpPin"]');
        await telInput.waitFor({ state: 'visible', timeout: 10000 });

        let ok = false;
        const cleanSecret = loginTwoStepCode.replace(/[\s-]+/g, '').toUpperCase();
        for (let i = 0; i < 3; i++) {
          const remaining = 30 - (Math.floor(Date.now() / 1000) % 30);
          if (remaining <= 2) {
            await sleep(remaining + 0.5);
          }
          const code = String(totp(cleanSecret) || '').replace(/\D/g, '').padStart(6, '0');
          await telInput.fill('');
          await telInput.type(code, { delay: 50 });
          await sleep(0.5);
          // 用按钮 ID / 回车提交，不依赖“下一步/Next”文字。
          await submitGoogleLoginStep(page, page.locator('#totpNext').first(), telInput, 'challenge/totp');
          await sleep(1);
          const cur = (await page.url()).split('?')[0];
          if (!cur.includes('challenge/totp')) {
            ok = true;
            break;
          }
          await sleep(1);
        }
        if (!ok) {
          await waitForManualVerification('challenge/totp');
        }
        continue;
      } catch {
        await waitForManualVerification('challenge/totp');
        continue;
      }
    }

    if (url.includes('signin/oauth/id')) {
      try {
        await page.waitForSelector(selectors['continue-button'].join(','), { timeout: 10000 });
        await page.evaluate((selector) => {
          const button = document.querySelector(selector) as HTMLElement;
          if (button) {
            button.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, selectors['continue-button'].join(','));

        await page.waitForFunction((selector) => {
          const button = document.querySelector(selector) as HTMLElement;
          return button && button.offsetParent !== null;
        }, selectors['continue-button'].join(','), { timeout: 5000 });

        await clickBySelector('continue-button');
        await sleep(3);
      } catch (error) {
        await waitForManualVerification('signin/oauth/id');
      }
      continue;
    }

    if (url.includes('signin/challenge/pk/presend')) {
      // “试试其他方式”按钮的多语言文案。
      const tryAnotherWay = page.getByRole('button', {
        name: /试试其他|尝试其他|其他登录方式|其他登入方式|改用其他|嘗試其他|Try another way|別の方法|다른 방법|otra manera|otra forma|outra forma|outra maneira|autre méthode|autre façon|andere Option|anderen Weg|altro metodo|cach khac|cách khác|другой способ|cara lain|başka bir yöntem|andere manier|inny sposób|วิธีอื่น/i,
      }).first();
      try {
        await tryAnotherWay.click({ timeout: 5_000 });
      } catch {
        await clickBySelector('try-other-login-methods').catch(() => {});
      }
      await sleep(1);
      continue;
    }

    if (url.includes('challenge/selection')) {
      // data-challengetype=6 是 Google 身份验证器（TOTP），与界面语言无关。
      const authenticatorOption = page.locator('[data-challengetype="6"]').first();
      try {
        await authenticatorOption.waitFor({ state: 'visible', timeout: 5_000 });
        await authenticatorOption.click();
      } catch {
        if (await isElementExist('get-a-verification-code-from-google-authenticator')) {
          await clickBySelector('get-a-verification-code-from-google-authenticator');
        } else {
          await waitForManualVerification('challenge/selection');
        }
      }
      continue;
    }

    if (url.includes('challenge/kpe')) {
      await waitForManualVerification('challenge/kpe');
      continue;
    }

    if (url.includes('challenge/ipe/verify')) {
      await waitForManualVerification('challenge/ipe/verify');
      continue;
    }

    if (url.includes('challenge/iap')) {
      await sleep(3);
      const error = new Error('需要绑定手机号进行验证，无法自动登录！');
      callbacks?.onError?.(error);
      throw error;
    }

    if (url.includes('challenge/recaptcha')) {
      if (allowManualRecaptcha) {
        await waitForManualRecaptcha();
        continue;
      }
      const error = new Error(GOOGLE_RECAPTCHA_ERROR);
      callbacks?.onError?.(error);
      throw error;
    }

    if (url.includes('challenge/ipp/consent')) {
      await waitForManualVerification('challenge/ipp/consent');
      continue;
    }

    if (url.includes('accounts/SetSID') || url.includes('challenge/ipp/verify')) {
      continue;
    }

    if (url.includes('signin/speedbump')) {
      if (await waitAndClickSkip()) continue;
      await waitForManualVerification('signin/speedbump');
      continue;
    }

    // 优先识别真实邮箱框，避免在新版 identifier URL 上先耗时寻找“跳过”等无关按钮。
    if (await fillEmailIfVisible()) {
      continue;
    }

    // 辅助邮箱、住址等补充资料页：快速识别跳过按钮，没有再交给人工。
    if (await dismissGoogleOptionalPrompt(page) || await waitAndClickSkip()) {
      continue;
    }

    // 尝试点击“试试其他方式”绕开二维码/Passkey；若确实没有其他方式且页面显示手机扫码二维码验证，则直接失败并记录，不阻塞批量队列
    if (url.includes('challenge/')) {
      const qrCheck = await page.evaluate(() => {
        const txt = (document.body?.innerText || '').slice(0, 1500);
        const isQr =
          /扫描.*二维码|扫.*二维码|使用.*手机.*扫描|Scan.*QR\s*code/i.test(txt) ||
          location.href.includes('challenge/qr');
        const hasInput = Array.from(
          document.querySelectorAll('input[type="password"], input[type="email"], input#totpPin, input[name="totpPin"]'),
        ).some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        return { isQr: isQr && !hasInput };
      }).catch(() => ({ isQr: false }));
      if (qrCheck.isQr) {
        const tryOtherRe =
          /试试其他|尝试其他|其他登录方式|其他登入方式|改用其他|嘗試其他|使用其他方式|Try another way|More ways to verify/i;
        const tryOtherBtn = page.getByRole('button', { name: tryOtherRe }).first();
        const tryOtherLink = page
          .locator('button, [role="button"], [role="link"], a')
          .filter({ hasText: tryOtherRe })
          .first();
        if (await tryOtherBtn.isVisible().catch(() => false)) {
          await tryOtherBtn.click().catch(() => {});
          await sleep(1.2);
          lastUrl = '';
          continue;
        }
        if (await tryOtherLink.isVisible().catch(() => false)) {
          await tryOtherLink.click().catch(() => {});
          await sleep(1.2);
          lastUrl = '';
          continue;
        }
        if (await isElementExist('try-other-login-methods')) {
          await clickBySelector('try-other-login-methods').catch(() => {});
          await sleep(1.2);
          lastUrl = '';
          continue;
        }
        const error = new Error('需要二维码验证：Google 登录需要手机扫描二维码');
        callbacks?.onError?.(error);
        throw error;
      }
    }

    await waitForManualVerification(url);
    continue;
  }

}

export async function loginWithGmail(
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closeMenuall = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performGoogleAccountLogin(browserSession.page, browserSession.browser, accountInfo, callbacks)
      .then(async () => {
        if (closeMenuall) {
          return;
        }
        callbacks?.onSuccess?.();
        // 登录成功后的窗口操作不能再把账号改回失败状态。
        try { await bringToFront(browserSession.page, accountInfo.email, { reason: 'success' }); } catch { /* 登录状态已确认 */ }
      })
      .catch(async (error) => {
        if (closeMenuall) {
          return;
        }
        if (error instanceof BrowserDisconnectedError) {
          await callbacks?.onError?.(new Error('浏览器连接已断开，登录未完成'));
          return;
        }
        await callbacks?.onError?.(error as Error);
        await browserSession.closeBrowser();
      });

    return {
      ...browserSession,
      closeBrowser: async () => {
        closeMenuall = true;
        await browserSession.closeBrowser();
      },
    };
  } catch (error) {
    callbacks?.onError?.(error as Error);
    throw error;
  }
}
