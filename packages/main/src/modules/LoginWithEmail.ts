import { bringToFront } from '@main/helpers/bringToFrontHelper';
import type { AccountInfo, LoginCallbacks } from './LoginCommon';
import { addHighlightBorder, launchBrowserSession } from './LoginCommon';
import type { Page } from 'playwright-core';
import { useSelector } from './CommonSelector';
import { sleep } from './LoginCommon';
import { generateFirstName, generateLastName } from '@main/utils/utils';


export async function loginWithEmail(accountInfo: AccountInfo, callbacks?: LoginCallbacks) {
  let closeMenuall = false;
  try {
    // 启动浏览器会话
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performLoginWithEmail(browserSession.page, accountInfo, callbacks)
      .then(() => {
        if (closeMenuall) {
          return;
        }
        bringToFront(browserSession.page, accountInfo.email);
        callbacks?.onWaitingForActions?.();

        browserSession.page.on('close', () => {
          callbacks?.onSuccess?.();
        });
        browserSession.browser.on('disconnected', () => {
          callbacks?.onSuccess?.();
        });
      })
      .catch((error) => {
        if (closeMenuall) {
          return;
        }
        callbacks?.onError?.(error as Error);
        browserSession.closeBrowser();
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

async function performLoginWithEmail(
  page: Page,
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
) {
  if (!accountInfo) {
    throw new Error('账户信息是必需的！请提供 email、password 和 twoStepCode');
  }

  const {
    email: loginEmail,
    password: loginPassword,
    twoFactorCode: loginTwoStepCode,
  } = accountInfo;

  const { clickBySelector, isElementExist, deleteCookieConfirm } = useSelector(page);

  const passwordValidate = validatePassword(loginPassword);
  if (!passwordValidate.isValid) {
    // todo 弹出密码不符合要求
    const error = new Error(passwordValidate.errors.join('\n'));
    callbacks?.onError?.(error);
    throw error;
  }

  // 导航到 sign-up 页面
  await page.goto('https://www.hedra.com/sign-up');

  await sleep(2);

  await deleteCookieConfirm();

  // 先输入账号密码
//  const emailInput = await page.$('input[placeholder="E-mail"]');
 const firstNameInput = await page.$('input[name="first_name"]');
  await firstNameInput?.fill(generateFirstName());
  const lastNameInput = await page.$('input[name="last_name"]');
  await lastNameInput?.fill(generateLastName());

 // const emailInput = await page.$('input[placeholder="Your email address"]');

  const emailInput = await page.$(
    'input[placeholder="Your email address"],input[placeholder="您的邮箱地址"]',
  );

  await emailInput?.fill(loginEmail);


  //const passwordInput = await page.$('input[placeholder="Password"]');
  //await passwordInput?.fill(loginPassword);
 // const confirmPasswordInput = await page.$('input[placeholder="Confirm password"]');
//  await confirmPasswordInput?.fill(loginPassword);

  await sleep(1);
  // 点击 使用 email登入
  await clickBySelector('_create-account-button');


// 输入密码
await page.waitForSelector('input[name="password"]', {
    timeout: 30_000,
  });
  const passwordInput = await page.$('input[name="password"]');
  await passwordInput?.fill(loginPassword);

  // 将点击与加载状态并发等待，避免因导航导致的上下文销毁
  await Promise.all([
    page.waitForLoadState('domcontentloaded'),
    clickBySelector('_create-account-button'),
  ]);
  
  // 包装一个只在成功时 resolve、超时时不 reject 的 Promise，便于 Promise.race
  const okOrNever = <T>(p: Promise<T>): Promise<T> => p.catch(() => new Promise<T>(() => {}));

  // 在主文档或任意 iframe 中等待验证码输入框出现（避免 iframe / 可见性状态导致的找不到）
  const waitForVerificationCode = async (timeoutMs = 40_000) => {
    const half = Math.max(1_000, Math.floor(timeoutMs / 2));
    // 先尝试主文档
    try {
      await page
        .locator('input[name="code"]')
        .first()
        .waitFor({ state: 'attached', timeout: half });
      return;
    } catch {}
    // 再尝试所有 iframe（任意域名的 iframe 通过 frameLocator 进入）
    const iframeLocator = page.frameLocator('iframe').locator('input[name="code"]');
    await iframeLocator.first().waitFor({ state: 'attached', timeout: timeoutMs - half });
  };










  const res = await Promise.race([
    // page
    //   .waitForSelector('input[placeholder="Enter verification code"]', {
    //     timeout: 30_000,
    //   })
    //   .then(() => ({ type: 'verification-code', element: null })),
    // page
    //   .waitForSelector("//*[contains(text(),'This account already exists')]", {
    //     timeout: 30_000,
    //   })
    //   .then(() => ({ type: 'account-exists', element: null })),

 okOrNever(waitForVerificationCode().then(() => ({ type: 'verification-code', element: null }))),
    okOrNever(
      page
      //  .locator("//*[contains(text(),'This account already exists')]")

     .locator(
          "//*[contains(text(),'This account already exists') or contains(text(),'该账户已存在')]",
        )

        .first()
        .waitFor({ state: 'visible', timeout: 30_000 })
        .then(() => ({ type: 'account-exists', element: null })),
    ),
    okOrNever(
      page
     //   .locator("//*[contains(text(),'This email is not available')]")
       .locator(
          "//*[contains(text(),'This email is not available') or contains(text(),'该邮箱不可用') or contains(text(),'该邮箱已存在')]",
        )


        .first()
        .waitFor({ state: 'visible', timeout: 30_000 })
        .then(() => ({ type: 'email-not-available', element: null })),
    ),
    // hedra 要求重置密码
    okOrNever(
      page
      //  .locator("//*[contains(text(),'Invalid email or password')]")

      .locator(
          "//*[contains(text(),'Invalid email or password') or contains(text(),'邮箱或密码不正确')]",
       )

        .first()
        .waitFor({ state: 'visible', timeout: 30_000 })
        .then(() => ({ type: 'password-reset', element: null })),
    ),


  ]);

  // 根据返回的结果判断是哪个 promise 先返回
  if (res.type === 'account-exists') {
    console.log('该账户已存在');
    throw new Error('该账户已存在');
 } else if (res.type === 'password-reset') {
    console.log('该账户需要重置密码(hedra 要求）');
    throw new Error('该账户需要重置密码(hedra 要求）');
  } else if (res.type === 'email-not-available') {
    console.log('该邮箱已存在');
    throw new Error('该邮箱已存在');


  } else if (res.type === 'verification-code') {
    // 显示验证码输入框，继续后续流程
    console.log('验证码输入框已显示');
  }

  // await page.waitForSelector('input[placeholder="Enter verification code"]', {
  //   timeout: 30_000,
  // });

  // 在页面顶部注入一个提示div
  await page.evaluate(
    (loginEmail) => {
      const div = document.createElement('div');
      div.style.cssText = `
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      background-color: white;
      color: red;
      text-align: center;
      padding: 10px;
      z-index: 9999;
      font-size: 16px;
      border-bottom: 1px solid #ccc;
    `;
      div.textContent = '邮箱：' + loginEmail;
      document.body.insertBefore(div, document.body.firstChild);
    },
    [loginEmail],
  );

  await addHighlightBorder(page);

  // 等待跳转回登入页面
  // 收到验证码通过后会返回 https://www.hedra.com/login?auth_state=confirmed
  setTimeout(async () => {
    let isLoginPage = false;
    while (!isLoginPage) {
      try {
        // const res = await page.waitForURL('https://www.hedra.com/login?auth_state=confirmed', {
         
         const res = await page.waitForURL('https://www.hedra.com/app/home', {

        timeout: 1_000,
        });
        isLoginPage = true;

        await sleep(1);
        await deleteCookieConfirm();

        // // 输入密码登入
        // const passwordInput = await page.$('input[placeholder="Password"]');
        // await passwordInput?.fill(loginPassword);
        // await sleep(1);
        // await clickBySelector('_sign-in-with-email');

        // await page.waitForURL('https://www.hedra.com/app/home');

        // await sleep(2);
 await page.waitForSelector('.lucide-circle', {
         timeout: 30_000,
       });
        // 同意所有条款
        const checkboxes = await page.$$('.lucide-circle');
        await deleteCookieConfirm();

        for (const checkbox of checkboxes) {
          await checkbox.click();
        }
      } catch (e) {
        isLoginPage = false;
      }
    }
  }, 1);
}

// 密码验证函数 - 检查密码是否符合要求
function validatePassword(password: string): { isValid: boolean; errors: string[] } {
  const errors: string[] = [];

  // 检查长度（至少8个字符）
  if (password.length < 8) {
    errors.push('密码长度至少需要8个字符');
  }

  // 检查是否包含至少1个小写字母
  if (!/[a-z]/.test(password)) {
    errors.push('密码必须包含至少1个小写字母');
  }

  // 检查是否包含至少1个大写字母
  if (!/[A-Z]/.test(password)) {
    errors.push('密码必须包含至少1个大写字母');
  }

  // 检查是否包含至少1个数字
  if (!/\d/.test(password)) {
    errors.push('密码必须包含至少1个数字');
  }

  // 检查是否包含至少1个特殊字符
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password)) {
    errors.push('密码必须包含至少1个特殊字符');
  }

  return {
    isValid: errors.length === 0,
    errors,
  };
}
