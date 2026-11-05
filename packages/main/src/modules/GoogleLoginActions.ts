import type { Locator, Page } from 'playwright-core';

/** 提交后只等登录步骤变化，不等整页图片、脚本等资源加载完毕。 */
export async function submitGoogleLoginStep(
  page: Page,
  button: Locator,
  input: Locator,
  currentStep: string,
): Promise<void> {
  try {
    await button.click({ timeout: 3_000, noWaitAfter: true });
  } catch (error) {
    if (!page.url().includes(currentStep)) return;
    // 按钮点击被拦截时尝试 Enter，节点已因跳转销毁则交回主循环。
    try {
      await input.press('Enter', { timeout: 3_000, noWaitAfter: true });
    } catch (fallbackError) {
      if (!page.url().includes(currentStep)) return;
      throw fallbackError;
    }
  }
  await page.waitForURL(url => !url.pathname.includes(currentStep), {
    waitUntil: 'commit',
    timeout: 3_000,
  }).catch(() => {});
}
