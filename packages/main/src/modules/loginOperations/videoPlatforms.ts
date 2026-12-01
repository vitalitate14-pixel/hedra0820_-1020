import { random } from 'lodash';
import type { Page } from 'playwright-core';
import { generateFirstName, generateLastName } from '@main/utils/utils';
import { renderLog } from '@main/helpers/LogsHelper';
import { sleep } from '../LoginCommon';
import { ensureOutlookReadyAndSnapshot } from '../OutlookMailHelper';
import {
  LoginOperation,
  type LoginOperationProps,
  clickHelper,
  delayInput,
  findPageByUrl,
  inputIfNoMatch,
  replaceByRoute,
  waitForManual,
  waitForNetworkIdle,
} from './BaseLoginOperation';

// ───────────────────── Kling (可灵国际版) ─────────────────────

const KLING_SIGN_IN = '.need-login';

export class KlingLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://app.klingai.com/global/';
  }

  async ensureLoaded(): Promise<boolean> {
    const avatar = this.page.locator('.user-profile img');
    const login = this.page.locator(KLING_SIGN_IN);
    return Promise.any([
      avatar.getAttribute('src', { timeout: 1000 }).then((src) => {
        if (!src) return Promise.reject();
      }),
      login.waitFor({ state: 'visible', timeout: 1000 }),
    ]).then(() => true);
  }

  async checkLogin(): Promise<boolean> {
    const el = this.page.locator('.user-profile img');
    try {
      return await el.isVisible();
    } catch {
      return false;
    }
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.click(KLING_SIGN_IN, '登录');
    await this.click('.sign-in-button:has-text("Google")', '谷歌登录');
  }

  async otherAction(): Promise<void> {
    const dialog = this.page.locator('div[role=dialog]');
    try {
      await dialog.locator('.card').first().waitFor({ state: 'visible', timeout: 20_000 });
      const dialogCount = await dialog.count();
      for (let i = 0; i < dialogCount; i++) {
        const currentDialog = dialog.nth(i);
        try {
          if (!(await currentDialog.locator('header button').isVisible())) continue;
        } catch {
          continue;
        }
        await sleep(2);
        let finish = false;
        const notice = this.page.locator('.notification-box .el-notification__closeBtn');
        await Promise.all([
          (async () => {
            for (let k = 0; k < 20; k++) {
              if (finish) return;
              if (await notice.isVisible()) {
                await this.click(notice, '关闭消息弹窗', true);
                return;
              }
              await sleep(1);
            }
          })(),
          (async () => {
            const cards = currentDialog.locator('.card');
            const count = await cards.count();
            const index = random(0, count);
            if (index === count) {
              await this.click(currentDialog.locator('header button'), '关闭按钮', true);
            } else {
              await this.click(cards.nth(index), '职业选项', true);
              const continueBtn = currentDialog.locator('.footer button');
              await this.click(continueBtn, '继续按钮');
              const count2 = await cards.count();
              if (count2 > 0) {
                await this.click(cards.nth(random(0, count2 - 1)), '用途选项', true);
                await this.click(continueBtn.last(), '继续按钮');
              }
            }
            finish = true;
          })(),
        ]);
        return;
      }
    } catch (e) {
      console.error('[Kling otherAction]', e);
    }
  }
}

// ───────────────────── Vidu ─────────────────────

const VIDU_LOGIN = 'header button.bg-ShengshuButton';
const VIDU_GOOGLE = [
  'div[role=dialog] button:has-text("Google"):visible',
  'div[role=dialog] button:has-text("谷歌"):visible',
].join(',');
const VIDU_USER_MENU = 'div[type=button]:has(img)';

export class ViduLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://www.vidu.com/home/recommend';
  }

  async ensureLoaded(): Promise<boolean> {
    const loginBtn = this.page.locator(VIDU_LOGIN);
    const userMenuBtn = this.page.locator(VIDU_USER_MENU);
    return (await loginBtn.isVisible()) || (await userMenuBtn.isVisible());
  }

  async checkLogin(): Promise<boolean> {
    return await this.page.locator(VIDU_USER_MENU).first().isVisible();
  }

  async loginWithEmail(): Promise<void> {
    const { email } = this.account;
    const signUp = [
      'div[role=dialog] button:has-text("Email"):visible',
      'div[role=dialog] button:has-text("邮箱"):visible',
    ].join(',');
    await this.click(this.page.locator(VIDU_LOGIN), '登录按钮');
    await this.click(signUp, '邮箱注册');
    const emailInput = this.page.locator('div[role=dialog] input');
    await delayInput(emailInput, email);
    const nextBtn = this.page.locator(
      'div[role=dialog] button:not([type=button]):not([role=checkbox])',
    );
    await this.click(nextBtn, '下一步');
    const otpContainer = this.page.locator('div[role=dialog] div[data-input-otp-container]');
    await otpContainer.waitFor({ state: 'visible' });
    await waitForManual(
      this.page,
      email,
      async () => this.checkLogin(),
      1,
      this.callbacks,
      'Vidu：请输入邮箱验证码',
    );
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.click(this.page.locator(VIDU_LOGIN), '登录按钮');
    await this.click(VIDU_GOOGLE, '谷歌登录');
  }

  async otherAction(): Promise<void> {
    const closeBtn = this.page.locator('div[role=dialog] button:has(svg)');
    let guard = 0;
    while ((await closeBtn.isVisible()) && guard < 5) {
      guard++;
      await this.click(closeBtn, '关闭弹窗', true, 5_000);
      await sleep(3);
    }
  }
}

// ───────────────────── PixVerse ─────────────────────

const PIXVERSE_GOOGLE = 'iframe[src*="https://accounts.google.com/"]';
const PIXVERSE_USER = 'header div[role=button] button img';
const PIXVERSE_CHECKBOX = 'span[role=checkbox][data-checked]';

export class PixVerseLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://app.pixverse.ai/login';
  }

  async ensureLoaded(): Promise<boolean> {
    const userMenuBtn = this.page.locator(PIXVERSE_USER).first();
    return (
      (await this.page.locator('form input[type=password]').first().isVisible()) ||
      (await userMenuBtn.isVisible())
    );
  }

  async checkLogin(): Promise<boolean> {
    return await this.page.locator(PIXVERSE_USER).first().isVisible();
  }

  private async deselectCheckbox(): Promise<void> {
    const checkbox = this.page.locator(PIXVERSE_CHECKBOX);
    if (await checkbox.isVisible()) {
      await this.click(checkbox, '', true);
    }
  }

  async loginWithEmail(): Promise<void> {
    const { email, password } = this.account;
    const input = this.page.locator('form input[type=text]');
    const userNameInput = input.first();
    const passwordInput = this.page.locator('form input[type=password]');
    await this.deselectCheckbox();
    await delayInput(userNameInput, email);
    await delayInput(passwordInput.first(), password);
    const loginButton = this.page.locator('form button.bg-create');
    const [res] = await Promise.all([
      this.page.waitForResponse('https://app-api.pixverse.ai/creative_platform/login'),
      this.click(loginButton, '登录'),
    ]);
    const { ErrCode, ErrMsg } = (await res.json()) ?? {};
    if (ErrCode === 0) return;
    if (ErrCode !== 500200) throw new Error(ErrMsg || 'PixVerse 登录失败');

    await this.page.goto('https://app.pixverse.ai/register');
    await this.deselectCheckbox();
    const userName = email.split('@')[0];
    await delayInput(userNameInput, userName);
    const emailInput = input.nth(1);
    await delayInput(emailInput, email);
    await delayInput(passwordInput.first(), password);
    await delayInput(passwordInput.nth(1), password);
    const captcha = this.page.locator('div#cfcaptcha');
    await this.click(captcha, '机器人验证', true);
    await waitForManual(
      this.page,
      email,
      async () => this.checkLogin(),
      1,
      this.callbacks,
      'PixVerse：请完成人机/邮箱验证',
    );
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.deselectCheckbox();
    await this.click(PIXVERSE_GOOGLE, '谷歌登录');
  }
}

// ───────────────────── BytePlus ─────────────────────

const BYTEPLUS_LOGIN = 'aside [data-testid=sidebar-bottom] [class*=signInButton]';
const BYTEPLUS_USER = 'aside [data-testid=sidebar-bottom] div[data-testid^=sidebar-user-]';
const BYTEPLUS_REJECT_COOKIE = 'section#cookie-banner-container button#cookie-rejectAll-button';
const BYTEPLUS_GOOGLE = '.arco-modal-content button[class*=googleBtn]';

export class BytePlusLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://ai.byteplus.com/en/playground/media?mode=vision&modelId=seedance-1-5-pro';
  }

  async ensureLoaded(): Promise<boolean> {
    return (
      (await this.page.locator(BYTEPLUS_LOGIN).isVisible()) ||
      (await this.page.locator(BYTEPLUS_USER).isVisible())
    );
  }

  async checkLogin(): Promise<boolean> {
    await sleep(5);
    return await this.page.locator(BYTEPLUS_USER).isVisible();
  }

  private async dismissCookies(): Promise<void> {
    const saveButtonSelector = '.cookie-setting-modal #cookieSettings-modalFooter .save-button';
    await Promise.all([
      this.click(BYTEPLUS_REJECT_COOKIE, '', true, 5_000).catch(() => {}),
      this.click('#cookie-settings-button', '', true, 5_000)
        .then(() => this.click(saveButtonSelector, '', true, 5_000).catch(() => {}))
        .catch(() => {}),
    ]);
  }

  async loginWithEmail(): Promise<void> {
    const { email, password } = this.account;
    await this.dismissCookies();
    try {
      await this.click(this.page.locator(BYTEPLUS_LOGIN), '登录按钮', true, 10_000);
    } catch {}
    const form = this.page.locator('.arco-modal-content form');
    await delayInput(form.locator('input#Identity_input'), email);
    await this.dismissCookies();
    const submitButton = form.locator('button[type=submit]');
    await this.click(submitButton, '继续');
    const passwordInput = form.locator('input[type=password]');
    await delayInput(passwordInput, password);
    await passwordInput.press('Tab', { delay: 100 });
    await this.click(submitButton, '继续');
    const alert = form.locator('div[role=alert]').first();
    const user = this.page.locator(BYTEPLUS_USER);
    const verify = this.page.locator('[class^=verifyEmail_]');
    await Promise.race([
      alert.waitFor({ state: 'visible' }).catch(() => {}),
      user.waitFor({ state: 'visible' }).catch(() => {}),
      verify.waitFor({ state: 'visible' }).catch(() => {}),
    ]);
    if (await alert.isVisible()) {
      const text = await alert.textContent();
      if (text) throw new Error(text);
    }
    await waitForManual(
      this.page,
      email,
      async () => this.checkLogin(),
      1,
      this.callbacks,
      'BytePlus：请完成邮箱验证',
    );
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.dismissCookies();
    try {
      await this.click(this.page.locator(BYTEPLUS_LOGIN), '登录按钮', true, 10_000);
    } catch {}
    await this.dismissCookies();
    await this.click(BYTEPLUS_GOOGLE, '谷歌登录');
  }

  async otherAction(): Promise<void> {
    await waitForNetworkIdle(this.page, 8_000);
    try {
      if (this.page.url().startsWith('https://console.byteplus.com/auth/login/oauth/google')) {
        const content = this.page.locator('div[class^=rightContent]');
        const checkboxWrapper = content.locator('label[class*=checkbox-]').first();
        if (!(await checkboxWrapper.locator('.arco-checkbox-checked').isVisible())) {
          await this.click(checkboxWrapper.locator('span'), '', true);
        }
        await this.click(content.locator('button[type=submit]'), '', true);
      }
    } catch {}
  }
}

// ───────────────────── Runway ─────────────────────

const RUNWAY_USER = 'div[data-testid=mira-app-sidebar] button[data-testid=account-switcher]';
const RUNWAY_GOOGLE = '.btn-google';
const RUNWAY_SIGNUP_URL = 'https://app.runwayml.com/signup';

export class RunwayLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://app.runwayml.com/login';
  }

  async ensureLoaded(): Promise<boolean> {
    return (
      (await this.page.locator(RUNWAY_GOOGLE).isVisible()) ||
      (await this.page.locator(RUNWAY_USER).isVisible())
    );
  }

  async checkLogin(): Promise<boolean> {
    return await this.page.locator(RUNWAY_USER).isVisible();
  }

  async loginWithEmail(): Promise<void> {
    const { email, password } = this.account;
    const emailInput = this.page.locator('input#email');
    await delayInput(emailInput, email);
    const passwordInput = this.page.locator('input#password');
    await delayInput(passwordInput, password);
    const submitButton = this.page.locator('button[type=submit]');
    await this.click(submitButton, '继续');
    const errorMsg = this.page.locator('div.error[role=alert]');
    await waitForNetworkIdle(this.page, 5_000);
    const verificationCodeInput = this.page.locator('input#verificationCode');
    await Promise.race([
      errorMsg.waitFor({ state: 'visible' }).catch(() => {}),
      this.page.locator(RUNWAY_USER).waitFor({ state: 'visible' }).catch(() => {}),
      verificationCodeInput.waitFor({ state: 'visible' }).catch(() => {}),
    ]);
    if (await this.checkLogin()) return;

    if (!(await verificationCodeInput.isVisible())) {
      await this.page.goto(RUNWAY_SIGNUP_URL);
      await delayInput(this.page.locator('input#email'), email);
      await this.click(submitButton, '继续');
      const username = email.split('@')[0].replace(/[^\w]/g, '');
      await delayInput(this.page.locator('input#username'), username);
      await delayInput(passwordInput, password);
      await delayInput(this.page.locator('input#confirmPassword'), password);
      await this.click(submitButton, '继续');
      await delayInput(this.page.locator('input#firstName'), generateFirstName());
      await delayInput(this.page.locator('input#lastName'), generateLastName());
      await this.click(this.page.locator('input[type=checkbox]'), '取消勾选接收邮件', true, 5_000);
      await this.click(submitButton, '创建账户');
    }

    await waitForManual(
      this.page,
      email,
      async () => !(await verificationCodeInput.isVisible()),
      1,
      this.callbacks,
      'Runway：请输入邮箱验证码',
    );
    await this.click(this.page.locator('button.btn-secondary'), '', true, 5_000);
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.click(RUNWAY_GOOGLE, '谷歌登录');
  }

  async afterLoginGoogle(): Promise<void> {
    await this.click('input[type=checkbox]', '', true, 10_000);
    await this.click('button[type=submit]', '', true, 5_000);
    await this.click('button.btn-secondary', '', true, 5_000);
  }

  async otherAction(): Promise<void> {
    try {
      const leftContainer = this.page.locator('section[role=dialog] div[class^=left]');
      const continueButton = leftContainer.locator('button');
      await continueButton.waitFor({ state: 'visible', timeout: 10_000 });
      await this.click(continueButton, '', true);
      const choices = leftContainer.locator('div[class^=choices-] > [class^=choice]');
      const randomSelect = async () => {
        const count = await choices.count();
        if (count > 0) {
          await this.click(choices.nth(random(0, count - 1)), '', true);
          await this.click(continueButton, '', true);
        }
      };
      await randomSelect();
      await this.click(choices.first(), '', true);
      await this.click(continueButton, '', true);
      await randomSelect();
      const closeButton = this.page.locator('div[data-testid=upgrade-modal] button[class*=closeButton]');
      await this.click(closeButton, '', true);
    } catch (e) {
      console.error('[Runway otherAction]', e);
    }
  }
}

// ───────────────────── Colossyan ─────────────────────

const COLOSSYAN_GOOGLE = 'button#social-google';
const COLOSSYAN_USER = 'nav button img';
const COLOSSYAN_FIRST_STEP = 'https://app.colossyan.com/first-steps';
const COLOSSYAN_SURVEY = `${COLOSSYAN_FIRST_STEP}/survey`;
const COLOSSYAN_WORKSPACE = `${COLOSSYAN_FIRST_STEP}/discover-workspace`;

export class ColossyanLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://app.colossyan.com/auth/signin';
  }

  async ensureLoaded(): Promise<boolean> {
    return (
      (await this.page.locator(COLOSSYAN_GOOGLE).first().isVisible()) ||
      (await this.checkLogin())
    );
  }

  async checkLogin(): Promise<boolean> {
    return (
      (await this.page.locator(COLOSSYAN_USER).first().isVisible()) ||
      this.page.url().startsWith(COLOSSYAN_FIRST_STEP)
    );
  }

  private async safeClick(
    selector: Parameters<LoginOperation['click']>[0],
    name?: string,
    allowSkip?: boolean,
    timeout?: number,
  ): Promise<void> {
    const closeButton = this.page.locator(
      '#CybotCookiebotDialog #CybotCookiebotDialogHeader button.CybotCookiebotBannerCloseButton',
    );
    await sleep(2);
    if (await closeButton.isVisible()) {
      await this.click(closeButton, '', true);
    }
    await this.click(selector, name, allowSkip, timeout);
  }

  private async inputName(): Promise<void> {
    const firstNameInput = this.page.locator('form input#firstName');
    const lastNameInput = this.page.locator('form input#lastName');
    if (await firstNameInput.isVisible()) {
      await firstNameInput.fill('');
      await delayInput(firstNameInput, generateFirstName());
      await lastNameInput.fill('');
      await delayInput(lastNameInput, generateLastName());
      await this.safeClick('form input[type=submit]', '', true);
    }
  }

  async loginWithEmail(): Promise<void> {
    const { email, password } = this.account;
    const emailInput = this.page.locator('form input[type=email]');
    const passwordInput = this.page.locator('form input[type=password]');
    const continueButton = this.page.locator('form input[type=submit]');
    await inputIfNoMatch(this.page, emailInput, email);
    await this.safeClick(continueButton, '继续');
    await delayInput(passwordInput.first(), password);
    await this.safeClick(continueButton, '继续');
    await waitForNetworkIdle(this.page, 10_000);
    const error = this.page.locator('form ul#input-error');
    const signUp = this.page.locator('.kcSignUpClass');
    if (await error.isVisible()) {
      const createLink = this.page.locator('#kc-registration a');
      if (await createLink.isVisible()) {
        await this.safeClick(createLink, '注册');
        await delayInput(passwordInput.first(), password);
        await delayInput(passwordInput.nth(1), password);
        await this.inputName();
        await this.safeClick(continueButton, '继续', true);
      }
    } else if (!(await signUp.isVisible())) {
      return;
    }
    await waitForManual(
      this.page,
      email,
      async () => this.checkLogin(),
      1,
      this.callbacks,
      'Colossyan：请完成邮箱验证',
    );
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await sleep(2);
    await this.safeClick(COLOSSYAN_GOOGLE, '谷歌登录');
  }

  async otherAction(): Promise<void> {
    try {
      await waitForNetworkIdle(this.page, 10_000);
      await this.inputName();
      await waitForNetworkIdle(this.page, 10_000);
      const createButton = this.page.locator('button[type=button]');
      const buttons = this.page.locator('.MuiBox-root button');
      const nextButton = this.page.locator('button.bg-action-primary-default');
      await Promise.race([
        createButton.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {}),
        buttons.first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {}),
      ]);
      if (this.page.url().startsWith(COLOSSYAN_WORKSPACE)) {
        await this.safeClick(createButton, '', true);
        await sleep(2);
        const switchButton = this.page.locator('button[role=switch][data-state=checked]');
        if (await switchButton.isVisible()) {
          const box = await switchButton.boundingBox();
          if (box) {
            await this.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          }
        }
        await this.safeClick(nextButton, '', true);
      } else if (this.page.url().startsWith(COLOSSYAN_SURVEY)) {
        await this.safeClick(buttons.nth(1), '', true);
        await sleep(2);
        const count = await buttons.count();
        if (count >= 2) {
          await this.safeClick(buttons.nth(random(0, count - 2)), '', true);
        }
        await this.safeClick(nextButton, '', true);
        await sleep(2);
        await this.safeClick(nextButton, '', true);
      }
    } catch (e) {
      console.error('[Colossyan otherAction]', e);
    }
  }
}

// ───────────────────── HeyGen (邮箱登录模式，含 Outlook 自动先登收码) ─────────────────────

const HEYGEN_ONBOARDING_URL = 'https://app.heygen.com/onboarding';

async function heygenSelectOnboarding(activePage: Page): Promise<void> {
  const click = await clickHelper(activePage);
  try {
    await activePage.waitForLoadState('networkidle', { timeout: 10_000 });
  } catch {
    if (!activePage.url().startsWith(HEYGEN_ONBOARDING_URL)) return;
  }
  while (activePage.url().startsWith(HEYGEN_ONBOARDING_URL)) {
    const grid = activePage.locator('.tw-grid');
    const items = grid.locator('> *');
    const button = activePage.locator('button.tw-bg-brand');
    try {
      await grid.waitFor({ state: 'visible', timeout: 10_000 });
      const count = await items.count();
      if (count > 0) {
        await click(items.nth(random(0, count - 1)), '');
        await click(button, '');
      }
    } catch {}
    await sleep(3);
  }
  try {
    await activePage.locator('text=/Choose Free/i').first().click({ timeout: 5_000 });
  } catch {}
}

export class HeygenEmailLoginOperation extends LoginOperation {
  private isLogin = false;

  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://app.heygen.com/home';
  }

  async init(): Promise<void> {
    await super.init();
    const context = this.page.context();
    const lowerEmail = this.account.email.toLowerCase();
    if (
      lowerEmail.endsWith('@outlook.com') ||
      lowerEmail.endsWith('@hotmail.com') ||
      lowerEmail.endsWith('@live.com')
    ) {
      try {
        await ensureOutlookReadyAndSnapshot(
          this.page,
          this.browser,
          this.account,
          (msg) => renderLog(`[HeyGen邮箱·Outlook前置] ${this.account.email}: ${msg}`, 'info'),
          { waitForManualOnCaptcha: true, callbacks: this.callbacks },
        );
      } catch (e) {
        console.warn('[HeyGen邮箱] Outlook 前置登录忽略错误，继续打开 HeyGen:', e);
      }
      this.page = await context.newPage();
      this.click = await clickHelper(this.page);
    }

    await replaceByRoute(
      this.page,
      /https:\/\/app\.heygen\.com\/main\.app-[^/]+\.js/,
      (text) =>
        text.replace(
          /(\w+)\.get\("\/v1\/user\.get",\{\}\)\}/,
          (match, name) => `${match}window.axiosTool=${name};`,
        ),
    );
  }

  private getLoginButton() {
    const nav = this.page.locator('nav').first();
    return nav.locator('~ *:has(button)').locator('button').first();
  }

  async ensureLoaded(): Promise<boolean> {
    if (this.page.url().startsWith(HEYGEN_ONBOARDING_URL)) {
      this.isLogin = true;
      return true;
    }
    return await this.getLoginButton().isVisible();
  }

  async checkLogin(): Promise<boolean> {
    if (this.isLogin) return true;
    try {
      const data = await this.page.evaluate(() =>
        (window as any).axiosTool?.get('/v1/user.get', {}),
      );
      this.isLogin = Boolean(data?.email);
    } catch {}
    return this.isLogin;
  }

  async loginWithEmail(): Promise<void> {
    try {
      await this.click(this.getLoginButton(), '登录按钮');
    } catch {}
    const mainBtn = this.page
      .locator('div[role=dialog] .tw-opacity-100')
      .locator(
        ['button[class*=dark]', 'button:not([data-pacific-component=AppleLoginButton])'].join(','),
      )
      .first();
    await this.click(mainBtn, '邮箱登录');
    const emailInput = this.page.locator('.tw-opacity-100 input[type=email]');
    await emailInput.waitFor({ state: 'visible', timeout: 5_000 });
    await delayInput(emailInput, this.account.email);
    await sleep(5);
    await waitForManual(
      this.page,
      this.account.email,
      async () => this.checkLogin(),
      5,
      this.callbacks,
      'HeyGen：请完成邮箱登录链接/验证码验证',
    );
    const newPage = findPageByUrl(this.page.context(), new RegExp('^' + this.url));
    if (newPage) {
      this.page = newPage;
      this.click = await clickHelper(this.page);
    }
  }

  async otherAction(): Promise<void> {
    try {
      await heygenSelectOnboarding(this.page);
    } catch (e) {
      if (!this.page.url().includes(this.url)) {
        throw e;
      }
    }
  }
}
