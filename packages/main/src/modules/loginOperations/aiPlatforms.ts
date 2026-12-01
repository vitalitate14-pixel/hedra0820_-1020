import { random } from 'lodash';
import { generateFirstName, generateLastName } from '@main/utils/utils';
import { sleep } from '../LoginCommon';
import {
  LoginOperation,
  type LoginOperationProps,
  delayInput,
  inputIfNoMatch,
  waitAfterAction,
  waitForManual,
  waitForNetworkIdle,
} from './BaseLoginOperation';

// ───────────────────── Grok (x.ai) ─────────────────────

export class GrokLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://accounts.x.ai/sign-up?redirect=grok-com&return_to=%2Fimagine';
  }

  async ensureLoaded(): Promise<boolean> {
    if (this.page.url().startsWith('https://grok.com')) return true;
    const btns = this.page.locator('div[class*=grid] button');
    const count = await btns.count();
    if (!count) return false;
    for (let i = 0; i < count; i++) {
      const btn = btns.nth(i);
      if (!(await btn.isVisible()) || !(await btn.isEnabled())) return false;
    }
    return true;
  }

  async checkLogin(): Promise<boolean> {
    return this.page.url().startsWith('https://grok.com');
  }

  private async continueSubmit(): Promise<void> {
    const continueBtn = this.page.locator('button[type=submit]');
    await waitAfterAction(async () => {
      await this.click(continueBtn, '继续');
    });
  }

  private async inputEmail(): Promise<void> {
    await this.click('div[class*=grid] button:first-child', '邮箱登录');
    await delayInput(this.page.locator('input[name=email]'), this.account.email);
    await this.continueSubmit();
  }

  private async loginExisting(): Promise<void> {
    try {
      await this.page.goto('https://accounts.x.ai/sign-in?redirect=grok-com&return_to=%2Fimagine', {
        waitUntil: 'domcontentloaded',
        timeout: 5_000,
      });
    } catch {}
    await this.waitForLoaded();
    await this.inputEmail();
    await delayInput(this.page.locator('input[name=password]'), this.account.password);
    await this.continueSubmit();
    const warnLabel = this.page.locator('form>div>p');
    if (await warnLabel.isVisible()) {
      const text = await warnLabel.textContent();
      if (text) throw new Error(text);
    }
    await sleep(5);
    if (!(await this.checkLogin())) {
      await this.continueSubmit();
      await sleep(5);
      if (!(await this.checkLogin())) {
        throw new Error('未登录成功，请检查机器人验证是否通过');
      }
    }
  }

  private async signUpNew(): Promise<void> {
    const otpContainer = this.page.locator('[data-input-otp-container]');
    try {
      await otpContainer.waitFor({ state: 'visible', timeout: 30_000 });
    } catch {
      throw new Error('没出现验证码界面，请检查！');
    }
    await waitForManual(
      this.page,
      this.account.email,
      async () => {
        const input = this.page.locator(`form input[value='${this.account.email}']`);
        try {
          await input.waitFor({ state: 'attached', timeout: 5_000 });
          return true;
        } catch {
          return false;
        }
      },
      1,
      this.callbacks,
      'Grok：请输入邮箱验证码',
    );
    await sleep(3);
    await delayInput(this.page.locator('form input[name=givenName]'), generateFirstName());
    await sleep(2);
    await delayInput(this.page.locator('form input[name=familyName]'), generateLastName());
    await sleep(2);
    await delayInput(this.page.locator('form input[name=password]'), this.account.password);
    await sleep(2);
    const warns = this.page.locator('form p');
    const count = await warns.count();
    for (let i = 0; i < count; i++) {
      const text = await warns.nth(i).textContent();
      if (text) throw new Error('填写信息出错：' + text);
    }
    await this.continueSubmit();
    await sleep(5);
    if (!(await this.checkLogin())) {
      await this.continueSubmit();
      await sleep(5);
      if (!(await this.checkLogin())) {
        throw new Error('未登录成功，请检查机器人验证是否通过');
      }
    }
  }

  async loginWithEmail(): Promise<void> {
    await this.inputEmail();
    await sleep(3);
    const warnLabel = this.page.locator('form p');
    if (await warnLabel.isVisible()) {
      const text = await warnLabel.textContent();
      if (text?.includes('already in use')) {
        await this.loginExisting();
      } else if (text) {
        throw new Error(text);
      }
    } else {
      await this.signUpNew();
    }
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.click('div[class*=grid] button:has-text("Google")', '谷歌登录');
  }
}

// ───────────────────── MiniMax Audio ─────────────────────

const MINIMAX_SIGN_IN = '.nav-right header#video-user-component div';

export class MiniMaxAudioLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://www.minimax.io/audio';
  }

  async ensureLoaded(): Promise<boolean> {
    return await this.page.locator(MINIMAX_SIGN_IN).isVisible();
  }

  async checkLogin(): Promise<boolean> {
    return await this.page.locator(`${MINIMAX_SIGN_IN} img`).isVisible();
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.click(this.page.locator(MINIMAX_SIGN_IN), '登录');
    await this.click('button:has-text("Google"):visible', '谷歌登录');
  }

  async otherAction(): Promise<void> {
    const startBtn = this.page.locator('section footer button');
    const agreeBtn = this.page.locator('.ant-modal-body button');
    await sleep(5);
    if (await startBtn.isVisible()) {
      await this.click(startBtn, '', true, 5_000);
      await sleep(5);
    }
    if (await agreeBtn.isVisible()) {
      await this.click(agreeBtn, '', true, 5_000);
    }
  }
}

// ───────────────────── ElevenLabs ─────────────────────

const ELEVEN_ONBOARDING = 'https://elevenlabs.io/app/onboarding';
const ELEVEN_GOOGLE = 'button:has-text("Google"):visible';
const ELEVEN_USER_MENU = 'button[data-testid=user-menu-button]:visible';

export class ElevenLabsLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://elevenlabs.io/app/home';
  }

  async ensureLoaded(): Promise<boolean> {
    return (await this.checkLogin()) || (await this.page.locator(ELEVEN_GOOGLE).isVisible());
  }

  async checkLogin(): Promise<boolean> {
    return await this.page.locator(ELEVEN_USER_MENU).first().isVisible();
  }

  private async inputInfo(mode: 'signUp' | 'login'): Promise<void> {
    const { email, password } = this.account;
    await inputIfNoMatch(this.page, 'form input[type=email]', email);
    await inputIfNoMatch(this.page, 'form input[type=password]', password);
    await this.click('.cb-banner-content .cb-footer button.cb-btn-decline', '', true, 5_000);
    if (mode === 'signUp') {
      await this.click('form button[role=checkbox]', '同意选框');
      await this.click('form div[data-testid=signup-signup-button-div] button', '注册按钮');
    } else {
      await this.click('form button[data-testid=sign-in-submit-button]', '登录按钮');
    }
  }

  async loginWithEmail(): Promise<void> {
    const { email } = this.account;
    await this.page.goto('https://elevenlabs.io/app/sign-up');
    await this.waitForLoaded();
    await sleep(3);
    await this.inputInfo('signUp');
    try {
      await this.page.waitForLoadState('networkidle', { timeout: 15_000 });
    } catch {}
    const forgotPassword = this.page.locator("form p a[href*='/app/sign-in/forgot-password']");
    if (await forgotPassword.isVisible()) {
      await this.page.goto('https://elevenlabs.io/app/sign-in');
    } else {
      const emailDisabled = this.page.locator(`form input[type=email][disabled][value='${email}']`);
      try {
        await emailDisabled.waitFor({ state: 'visible', timeout: 20_000 });
      } catch {}
      await waitForManual(
        this.page,
        email,
        async () => {
          for (const p of this.page.context().pages()) {
            if (p.url().startsWith('https://elevenlabs.io/app/sign-in')) {
              this.page = p;
              return true;
            }
          }
          return false;
        },
        1,
        this.callbacks,
        'ElevenLabs：请点击验证邮件中的确认链接',
      );
      await this.click('div[role=dialog] button[data-agent-id]', '', true, 5_000);
    }
    await sleep(3);
    await this.inputInfo('login');
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    await this.click(ELEVEN_GOOGLE, '谷歌登录');
  }

  async otherAction(): Promise<void> {
    try {
      await this.page.waitForLoadState('networkidle', { timeout: 20_000 });
    } catch {}
    if (this.page.url().includes(ELEVEN_ONBOARDING)) {
      try {
        await this.click(this.page.locator('#app-root button[data-agent-id]').first(), '', true, 5_000);
        const agreeCheckbox = this.page
          .locator('#app-root button[data-agent-id][role=checkbox]')
          .first();
        const state = await agreeCheckbox.getAttribute('data-state');
        if (state !== 'checked') {
          await this.click(agreeCheckbox, '', true, 5_000);
        }
        await this.click('#app-root button[data-agent-id][type=submit]', '', true, 5_000);
        const items = this.page.locator('.grid > *');
        const count = await items.count();
        if (count > 0) {
          await this.click(items.nth(random(0, count - 1)), '', true, 5_000);
        }
        await this.click(
          this.page.locator('#app-root button[data-agent-id]:not([type=button]):visible').first(),
          '',
          true,
          5_000,
        );
        await this.click(
          this.page
            .locator('#app-root .hstack > button[data-agent-id]:not([role=switch]):visible')
            .first(),
          '',
          true,
          5_000,
        );
      } catch {}
    }
  }
}

// ───────────────────── ChatGPT ─────────────────────

const CG_LOGIN_BTN = '[data-header-auth-actions] [data-login-button]';
const CG_LOGIN_ANOTHER = 'dialog [data-octane-log-back-switch=login]';
const CG_GOOGLE_BTN = 'dialog [data-auth-provider=google]:visible';
const CG_PROFILE_BTN = '[data-testid=accounts-profile-button]';

export class ChatGPTLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://chatgpt.com/';
  }

  async ensureLoaded(): Promise<boolean> {
    return (
      (await this.page.locator(CG_LOGIN_BTN).first().isVisible()) ||
      (await this.checkLogin())
    );
  }

  async checkLogin(): Promise<boolean> {
    const nameInput = this.page.locator('form input[name=name]');
    return (
      Boolean(await this.page.locator(CG_PROFILE_BTN).count()) ||
      (await nameInput.isVisible())
    );
  }

  private async checkIfLogin(nextEl: ReturnType<typeof this.page.locator>): Promise<boolean> {
    const res = await Promise.race([
      this.page
        .waitForSelector(CG_PROFILE_BTN, { state: 'visible', timeout: 10_000 })
        .then(
          () => true,
          () => false,
        ),
      nextEl.waitFor({ state: 'visible', timeout: 10_000 }).then(
        () => false,
        () => false,
      ),
    ]);
    return Boolean(res);
  }

  async loginWithEmail(): Promise<void> {
    const { email, password } = this.account;
    const emailInput = this.page.locator('form[data-auth-provider=email] input[type=email]');
    const loginAnother = this.page.locator(CG_LOGIN_ANOTHER);
    await sleep(5);
    if (!(await emailInput.isVisible()) && !(await loginAnother.isVisible())) {
      await this.click(CG_LOGIN_BTN, '登录按钮', true);
    }
    const needClickAnother = await Promise.race([
      loginAnother.waitFor({ state: 'visible', timeout: 5_000 }).then(
        () => true,
        () => false,
      ),
      emailInput.waitFor({ state: 'visible', timeout: 5_000 }).then(
        () => false,
        () => false,
      ),
    ]);
    if (needClickAnother) {
      await this.click(CG_LOGIN_ANOTHER, '', true, 5_000);
    }
    await inputIfNoMatch(this.page, emailInput, email);
    await this.click('form[data-auth-provider=email] button[type=submit]', '继续');
    await waitForNetworkIdle(this.page, 10_000);

    const continueWithPassword = this.page.locator(
      "a[href='/create-account/password'],a[href='/log-in/password']",
    );
    if (await this.checkIfLogin(continueWithPassword)) return;

    await this.click(continueWithPassword, '使用密码继续');
    const passwordInput = this.page.locator('form input[type=password]').first();
    await delayInput(passwordInput, password);

    const requirements = this.page.locator('[class*=_requirements_]').first();
    const li = requirements.locator('li:not([class*=requirementComplete])');
    if (await li.count()) {
      const errorList = await li.evaluateAll((elements) =>
        elements.reduce<string[]>((acc, el) => {
          const error = [...el.childNodes]
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent || '')
            .join('')
            .trim();
          if (error) acc.push(error);
          return acc;
        }, []),
      );
      if (errorList.length) {
        const text = await requirements.evaluate((el) =>
          [...el.childNodes]
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent || '')
            .join('')
            .trim(),
        );
        if (text) errorList.unshift(text);
        throw new Error(errorList.join('\n'));
      }
    }

    await this.click('form button[type=submit]', '继续');
    await waitForNetworkIdle(this.page, 10_000);
    const codeInput = this.page.locator('form input[name=code]');
    if (await this.checkIfLogin(codeInput)) return;

    await codeInput.waitFor({ state: 'visible' });
    await waitForManual(
      this.page,
      email,
      async () => !(await codeInput.isVisible()),
      1,
      this.callbacks,
      'ChatGPT：请输入邮箱验证码',
    );
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    const googleBtn = this.page.locator(CG_GOOGLE_BTN);
    const loginAnother = this.page.locator(CG_LOGIN_ANOTHER);
    if (!(await googleBtn.isVisible()) && !(await loginAnother.isVisible())) {
      await this.click(CG_LOGIN_BTN, '登录按钮', true);
    }
    const needClickAnother = await Promise.race([
      loginAnother.waitFor({ state: 'visible', timeout: 10_000 }).then(
        () => true,
        () => false,
      ),
      googleBtn.waitFor({ state: 'visible', timeout: 10_000 }).then(
        () => false,
        () => false,
      ),
    ]);
    if (needClickAnother) {
      await this.click(loginAnother, '', true, 5_000);
    }
    await waitForNetworkIdle(this.page, 10_000);
    await this.click(googleBtn, '谷歌登录');
  }

  async otherAction(): Promise<void> {
    try {
      const nameInput = this.page.locator('form input[name=name]');
      await nameInput.waitFor({ state: 'visible', timeout: 10_000 }).then(
        async () => {
          const name = `${generateFirstName()} ${generateLastName()}`;
          await inputIfNoMatch(this.page, nameInput, name);
          const ageInput = this.page.locator('form input[name=age]');
          await delayInput(ageInput, String(random(20, 50)));
          await this.click('form button[type=submit]', '继续');
        },
        () => {},
      );
    } catch (e) {
      console.error('[ChatGPT otherAction]', e);
    }
  }
}

// ───────────────────── Leonardo ─────────────────────

const LEONARDO_LOGIN = '[data-tracking-id="login_sign_up_continue_with_email"]';

export class LeonardoLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://app.leonardo.ai/upscaler';
  }

  async ensureLoaded(): Promise<boolean> {
    return (
      (await this.page.locator(LEONARDO_LOGIN).first().isVisible()) ||
      (await this.checkLogin())
    );
  }

  async checkLogin(): Promise<boolean> {
    return !this.page.url().includes('login');
  }

  private async safeClick(
    selector: Parameters<LoginOperation['click']>[0],
    name?: string,
    allowSkip?: boolean,
    timeout?: number,
  ): Promise<void> {
    await sleep(2);
    const btn = this.page.locator('[data-cookiefirst-action=accept]');
    if (await btn.isVisible()) {
      await this.click(btn, '', true);
    }
    await this.click(selector, name, allowSkip, timeout);
  }

  async loginWithEmail(): Promise<void> {
    const { email, password } = this.account;
    await this.safeClick(LEONARDO_LOGIN, '登录按钮', true);
    await delayInput(this.page.locator('input[type=email]'), email);
    await this.safeClick('button[type=submit]', '继续');
    await waitForNetworkIdle(this.page, 10_000);
    const passwordInput = this.page.locator('input[name=password]:visible').first();
    await delayInput(passwordInput, password);
    const confirmInput = this.page.locator('input[name=confirm-password]');
    if (await confirmInput.isVisible().catch(() => false)) {
      await delayInput(confirmInput, password);
    }
    const condition = this.page.locator('ul li:has(svg.text-negative-foreground)');
    if (await condition.count()) {
      const errorList = await condition.evaluateAll((elements) =>
        elements.reduce<string[]>((acc, el) => {
          const error = el.textContent;
          if (error) acc.push(error);
          return acc;
        }, []),
      );
      if (errorList.length) {
        errorList.unshift('密码不符合要求：');
        throw new Error(errorList.join('\n'));
      }
    }
    await waitForManual(
      this.page,
      email,
      async () => this.checkLogin(),
      1,
      this.callbacks,
      'Leonardo：请完成邮箱验证/登录',
    );
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    const googleBtn = this.page.getByRole('button', { name: 'Google' });
    await this.safeClick(googleBtn, '谷歌登录');
  }

  async otherAction(): Promise<void> {
    try {
      const dialog = this.page.locator('div[role=dialog]');
      const checkBtn = dialog.locator('#new-user-onboarding-marketing-emails');
      if (
        await checkBtn.evaluate((el) => (el as HTMLElement).dataset['state'] === 'checked', {
          timeout: 10_000,
        })
      ) {
        await this.click(checkBtn, '', true);
      }
      await this.click(dialog.locator('div[data-slot=dialog-footer] button'), '继续', true);
      await this.click(dialog.getByRole('button', { name: 'Skip' }), '跳过', true);
    } catch (e) {
      console.error('[Leonardo otherAction]', e);
    }
  }
}

// ───────────────────── RunningHub (邮箱注册/登录模式，来自 1.1.6) ─────────────────────

const RH_LOGIN_BTN = '.nav-container .login-btn:visible';
const RH_USER_INFO = '.nav-container .userInfoBox';

export class RunningHubEmailLoginOperation extends LoginOperation {
  constructor(props: LoginOperationProps) {
    super(props);
    this.url = 'https://www.runninghub.ai/zh-cn';
  }

  async ensureLoaded(): Promise<boolean> {
    return (
      (await this.page.locator(RH_LOGIN_BTN).first().isVisible()) ||
      (await this.checkLogin())
    );
  }

  async checkLogin(): Promise<boolean> {
    const nameInput = this.page.locator('form input[name=name]');
    return (
      Boolean(await this.page.locator(RH_USER_INFO).count()) ||
      (await nameInput.isVisible())
    );
  }

  async loginWithEmail(): Promise<void> {
    const { email, password } = this.account;
    const modal = this.page.locator('.loginAndRegisterModal');
    await this.click(RH_LOGIN_BTN, '登录按钮', true);
    await this.click(modal.locator('button.register-entry'), '注册');
    const emailInput = modal.locator('input[type=text]');
    await inputIfNoMatch(this.page, emailInput, email);
    const passwordInput = modal.locator('input[type=password]');
    await delayInput(passwordInput.first(), password);
    await delayInput(passwordInput.last(), password);

    const responsePromise = this.page.waitForResponse(
      (res) => res.url().includes('/email/register/sendCode'),
      { timeout: 120_000 },
    );
    const submitBtn = modal.locator('button.submitBtn');
    await this.click(submitBtn, '下一步');
    await sleep(5);

    const alertDiv = modal.locator('[role=alert]');
    const count = await alertDiv.count();
    if (count) {
      const errList: string[] = [];
      for (let i = 0; i < count; i++) {
        const text = await alertDiv.nth(i).textContent();
        if (text) errList.push(text);
      }
      if (errList.length) {
        throw new Error(errList.join('，'));
      }
    }

    await waitForManual(
      this.page,
      email,
      () => sleep(5).then(() => true),
      1,
      this.callbacks,
      'RunningHub：如出现滑块/图形验证请手动完成',
    );
    const response = await responsePromise;
    const json = await response.json();
    const msg = json?.msg?.toUpperCase?.();
    if (typeof msg !== 'string' || !msg) throw new Error('请求验证码失败');
    if (msg.includes('失败')) throw new Error(msg);

    if (msg.includes('REGISTERED')) {
      const passwordLogin = modal.locator('.action-buttons').getByText(/密码|password/i);
      await this.click(passwordLogin, '密码登录');
    } else if (msg.includes('SUCCESS')) {
      await waitForManual(
        this.page,
        email,
        async () => !(await this.page.isVisible('.code-input-wrap')),
        1,
        this.callbacks,
        'RunningHub：请输入邮箱验证码',
      );
    } else {
      throw new Error(msg);
    }

    await inputIfNoMatch(this.page, emailInput, email);
    await delayInput(passwordInput.first(), password);
    await this.click(submitBtn, '立即登录');
  }
}
