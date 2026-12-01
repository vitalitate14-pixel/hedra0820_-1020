import { bringToFront } from '@main/helpers/bringToFrontHelper';
import {
  AccountInfo,
  BrowserSession,
  LoginCallbacks,
  ensurePageReachedTarget,
  launchBrowserSession,
} from '../LoginCommon';
import { LoginOperation, type LoginOperationProps } from './BaseLoginOperation';
import {
  BytePlusLoginOperation,
  ColossyanLoginOperation,
  HeygenEmailLoginOperation,
  KlingLoginOperation,
  PixVerseLoginOperation,
  RunwayLoginOperation,
  ViduLoginOperation,
} from './videoPlatforms';
import {
  ChatGPTLoginOperation,
  ElevenLabsLoginOperation,
  GrokLoginOperation,
  LeonardoLoginOperation,
  MiniMaxAudioLoginOperation,
  RunningHubEmailLoginOperation,
} from './aiPlatforms';

export type LoginOperationRunType =
  | 'heygen_email'
  | 'runninghub'
  | 'grok'
  | 'grok_G'
  | 'kling_G'
  | 'minimax_audio_G'
  | 'elevenlabs'
  | 'elevenlabs_G'
  | 'vidu'
  | 'vidu_G'
  | 'pixverse'
  | 'pixverse_G'
  | 'byteplus'
  | 'byteplus_G'
  | 'runway'
  | 'runway_G'
  | 'colossyan'
  | 'colossyan_G'
  | 'chatgpt'
  | 'chatgpt_G'
  | 'leonardo'
  | 'leonardo_G';

type LoginOperationCtor = new (props: LoginOperationProps) => LoginOperation;

const OPERATION_MAP: Record<string, LoginOperationCtor> = {
  heygen_email: HeygenEmailLoginOperation,
  runninghub: RunningHubEmailLoginOperation,
  grok: GrokLoginOperation,
  kling: KlingLoginOperation,
  minimax_audio: MiniMaxAudioLoginOperation,
  elevenlabs: ElevenLabsLoginOperation,
  vidu: ViduLoginOperation,
  pixverse: PixVerseLoginOperation,
  byteplus: BytePlusLoginOperation,
  runway: RunwayLoginOperation,
  colossyan: ColossyanLoginOperation,
  chatgpt: ChatGPTLoginOperation,
  leonardo: LeonardoLoginOperation,
};

const LOGIN_OPERATION_TYPES = new Set<string>([
  'heygen_email',
  'runninghub',
  'grok',
  'grok_G',
  'kling_G',
  'minimax_audio_G',
  'elevenlabs',
  'elevenlabs_G',
  'vidu',
  'vidu_G',
  'pixverse',
  'pixverse_G',
  'byteplus',
  'byteplus_G',
  'runway',
  'runway_G',
  'colossyan',
  'colossyan_G',
  'chatgpt',
  'chatgpt_G',
  'leonardo',
  'leonardo_G',
]);

export function isLoginOperationType(type: string): type is LoginOperationRunType {
  return LOGIN_OPERATION_TYPES.has(type);
}

async function performLoginOperation(
  type: LoginOperationRunType,
  session: BrowserSession,
  account: AccountInfo,
  callbacks?: LoginCallbacks,
) {
  const isGoogle = type.endsWith('_G');
  const platformKey = isGoogle ? type.replace(/_G$/, '') : type;
  const OperationClass = OPERATION_MAP[platformKey];
  if (!OperationClass) {
    throw new Error(`不支持的登录方式：${type}`);
  }

  const strategy = new OperationClass({
    page: session.page,
    browser: session.browser,
    account,
    callbacks,
  });

  await strategy.init();
  try {
    await strategy.page.goto(strategy.url, {
      waitUntil: 'domcontentloaded',
      timeout: 10_000,
    });
  } catch {}

  await strategy.waitForLoaded();
  if (!(await strategy.checkLogin())) {
    if (isGoogle) {
      await strategy.loginWithGoogle();
    } else {
      await strategy.loginWithEmail();
    }
  }
  await strategy.otherAction();
  return strategy.page;
}

/**
 * 统一多平台登录执行入口（自动兼容工作区 FocusGuard / autoCloseBrowserOnSuccess / targetUrl）
 */
export async function loginWithOperation(
  type: LoginOperationRunType,
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closedManually = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performLoginOperation(type, browserSession, accountInfo, callbacks)
      .then(async (activePage) => {
        if (closedManually) return;
        void bringToFront(activePage, accountInfo.email, { reason: 'success' }).catch(() => {});
        await ensurePageReachedTarget(activePage, callbacks?.targetUrl);
        await callbacks?.onSuccess?.();
      })
      .catch(async (error) => {
        if (closedManually) return;
        await callbacks?.onError?.(error instanceof Error ? error : new Error(String(error)));
        await browserSession.closeBrowser();
      });

    return {
      ...browserSession,
      closeBrowser: async () => {
        closedManually = true;
        await browserSession.closeBrowser();
      },
    };
  } catch (error) {
    await callbacks?.onError?.(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}
