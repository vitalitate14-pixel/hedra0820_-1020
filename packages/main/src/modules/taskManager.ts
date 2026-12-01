import { renderLog } from '@main/helpers/LogsHelper';
import { db } from '@main/db/DBServer';
import { AccountStatusEnum } from '@main/db/types';
import { Account } from '@main/db/entity';
import { sample, uniqBy } from 'lodash';
import { loginWithGoogle } from './LoginWIthGoogle';
import { loginWithChangeGoogle2FA } from './ChangeGoogle2FA';
import {
  loginWithChangeGooglePassword,
  type ChangePasswordRunOptions,
} from './ChangeGooglePassword';
import { loginWithGmail } from './LoginWithGmail';
import { loginWithOutlook } from './LoginWithOutlook';
import { loginWithFlow } from './LoginWithFlow';
import { loginWithHeygen } from './LoginWithHeygen';
import { loginWithDreamina } from './LoginWithDreamina';
import { loginWithHailuo } from './LoginWithHailuo';
import { loginWithDola } from './LoginWithDola';
import { loginWithRunningHub } from './LoginWithRunningHub';
import {
  isLoginOperationType,
  loginWithOperation,
  type LoginOperationRunType,
} from './loginOperations';
import {
  loginWithMuse,
  loginWithMuseCollect,
  loginWithMuseConnect,
  loginWithMuseDisableAiImprove,
  loginWithMuseDisconnect,
  loginWithMuseInvite,
  loginWithMuseReset,
  type MuseBrowserSession,
  type MuseRunOptions,
} from './LoginWithMuse';
import { killChromeBrowserByWindowname } from '@main/helpers/browserKillHelper';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import { IPC } from '@main/IPC';
import { BrowserSession } from '@main/modules/LoginCommon';
import { loginWithEmail } from './LoginWithEmail';
import { spawnFallbackOpen, isPidAlive, closeChromeProcess } from '@main/helpers/chromeOperator';
import { getAccountMeta, setAccountMeta } from '@main/helpers/metaStore';
import { launchFirefoxContainerTask, type FirefoxVirtualBrowserSession } from '@main/firefoxPool/taskRunner';
import { musePoolManager } from '@main/musePool/manager';

const DELETED_ACCOUNT_NOTE = '账号已注销';
const QR_VERIFY_MARKER = '需要二维码验证';
const QR_VERIFY_REGEX = /需要二维码验证|二维码验证|扫描二维码|扫码验证|scan.*qr/i;

/** 登录检测到账号已被 Google 删除时，在备注里追加标记（保留原备注，不重复追加） */
function markAccountDeletedInNote(accountId: number, message: string) {
  if (!message.startsWith(DELETED_ACCOUNT_NOTE)) return;
  try {
    const note = getAccountMeta([accountId])[accountId]?.note || '';
    if (note.includes(DELETED_ACCOUNT_NOTE)) return;
    setAccountMeta(accountId, { note: note.trim() ? `${note}<p>${DELETED_ACCOUNT_NOTE}</p>` : DELETED_ACCOUNT_NOTE });
    IPC.send('accountMetaChange', accountId);
  } catch (e) {
    renderLog(`写入“账号已注销”备注失败: ${e}`, 'error');
  }
}

/** 检测到“需要手机扫描二维码验证”时，自动加上标签与备注；后续扫码登录成功后再自动清除该标记 */
function syncAccountQrVerifyMeta(accountId: number, mode: 'mark' | 'clear') {
  try {
    const meta = getAccountMeta([accountId])[accountId] || { tags: [], note: '' };
    const prevTags = Array.isArray(meta.tags) ? meta.tags : [];
    const prevNote = typeof meta.note === 'string' ? meta.note : '';

    if (mode === 'mark') {
      const stamp = new Date().toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      const line = `${QR_VERIFY_MARKER} (${stamp})`;
      const nextTags = prevTags.includes(QR_VERIFY_MARKER) ? prevTags : [...prevTags, QR_VERIFY_MARKER];
      const nextNote = prevNote.includes(QR_VERIFY_MARKER)
        ? prevNote
        : prevNote.trim()
          ? `${prevNote}<p>${line}</p>`
          : line;
      setAccountMeta(accountId, { tags: nextTags, note: nextNote });
      IPC.send('accountMetaChange', accountId);
      return;
    }

    const hasQrTag = prevTags.includes(QR_VERIFY_MARKER);
    const hasQrNote = prevNote.includes(QR_VERIFY_MARKER);
    if (!hasQrTag && !hasQrNote) return;
    const nextTags = prevTags.filter((t) => t !== QR_VERIFY_MARKER);
    const cleanedNote = prevNote
      .replace(new RegExp(`(?:<p>)?\\s*${QR_VERIFY_MARKER}(?:\\s*\\([^)]*\\))?\\s*(?:</p>)?`, 'g'), '')
      .trim();
    setAccountMeta(accountId, { tags: nextTags, note: cleanedNote });
    IPC.send('accountMetaChange', accountId);
  } catch (e) {
    renderLog(`同步“需要二维码验证”标记失败: ${e}`, 'error');
  }
}

export type TaskRunType =
  | 'google'
  | 'google_2fa'
  | 'google_pwd'
  | 'email'
  | 'gmail'
  | 'firefox_gmail'
  | 'outlook'
  | 'flow'
  | 'heygen'
  | 'dreamina'
  | 'dreamina_G'
  | 'hailuo_G'
  | 'dola_G'
  | 'runninghub_G'
  | LoginOperationRunType
  | 'muse'
  | 'muse_invite'
  | 'muse_connect'
  | 'muse_disconnect'
  | 'muse_collect'
  | 'muse_privacy'
  | 'muse_reset';

function isMuseTaskType(type?: TaskRunType): boolean {
  return (
    type === 'muse' ||
    type === 'muse_invite' ||
    type === 'muse_connect' ||
    type === 'muse_disconnect' ||
    type === 'muse_collect' ||
    type === 'muse_privacy' ||
    type === 'muse_reset'
  );
}

export class TaskManager {
  private accountMap: Map<
    Account['id'],
    {
      account: Account;
      status: AccountStatusEnum;
      browserSession?: BrowserSession;
      // 执行顺序
      order: number;
      type: TaskRunType;
      targetUrl?: string;
      runOptions?: MuseRunOptions & ChangePasswordRunOptions;
    }
  > = new Map();

  private lastSyncedStatuses: Map<Account['id'], AccountStatusEnum> = new Map();
  private tempBusyEmails: Set<string> = new Set();

  private disposingIds: Set<Account['id']> = new Set();

  private simpleAccountMap: Map<
    Account['id'],
    {
      account: Account;
      pids: number[];
    }
  > = new Map();

  private checkInterval: NodeJS.Timeout | null = null;
  private statusUpdateInterval: NodeJS.Timeout | null = null;
  private isEnabled: boolean = false;

  /**
   * 启动任务执行，把账号添加到数组
   * @param ids 账号ID数组
   */
  public async run(
    ids: number[],
    type: TaskRunType,
    targetUrl?: string,
    runOptions?: MuseRunOptions & ChangePasswordRunOptions,
  ) {
    try {
      const accounts = await db.Account.getAccountsByIds(ids);

      // 清理下状态为 success 的账号
      this.cleanUpSuccessAccounts();

      // 批量更新账号状态为等待中
      await db.Account.updateAccountsInBulk(
        accounts.map((account) => ({
          id: account.id,
          status: AccountStatusEnum.WAITING,
        })),
      );
      accounts.forEach((account) =>
        this.lastSyncedStatuses.set(account.id, AccountStatusEnum.WAITING),
      );

      const isMuseTask = isMuseTaskType(type);

      // 如果 accounts 存在就清理旧会话（Muse 任务仅断开自动化连接，不关闭已打开的浏览器窗口）
      for (const account of accounts) {
        const accountInfo = this.accountMap.get(account.id);
        if (accountInfo) {
          await this.disposeAccount(
            account.id,
            isMuseTask ? { killWindow: false, detachOnly: true } : undefined,
          );
        }

        const getMaxOrder = Array.from(this.accountMap.values()).reduce((max, accountInfo) => {
          return Math.max(max, accountInfo.order);
        }, 0);

        this.accountMap.set(account.id, {
          account,
          status: AccountStatusEnum.WAITING,
          order: getMaxOrder + 1,
          type,
          targetUrl,
          runOptions,
        });
      }

      renderLog(`添加 ${accounts.length} 个账号到任务队列`, 'info');
      this.enable();
    } catch (error) {
      renderLog(`启动任务失败: ${error}`, 'error');
    }
  }

  private removeAccountFromMap(id: number) {
    this.accountMap.delete(id);
    this.lastSyncedStatuses.delete(id);
  }

  /**
   * 根据数组中的ID停止任务
   * @param ids 账号ID数组
   */
  public async stopTaskByAccountIds(ids: number[]) {
    await Promise.all(
      ids.map((id) => {
        const info = this.accountMap.get(id);
        const isMuse = isMuseTaskType(info?.type);
        return this.disposeAccount(
          id,
          isMuse ? { killWindow: false, detachOnly: true } : undefined,
        );
      }),
    );
  }

  /**
   * 启用任务管理器
   */
  public enable() {
    if (this.isEnabled) {
      return;
    }

    this.isEnabled = true;
    this.startCheckInterval();
    this.startStatusUpdateInterval();
    renderLog('任务管理器已启用', 'info');
  }

  /**
   * 禁用任务管理器
   * isCompalateCleanUp ： 是否完全清理，如果为 true 则清理所有账号，包括正在运行和等待中的账号
   */
  public disable(isCompalateCleanUp: boolean = false) {
    this.isEnabled = false;
    this.stopIntervals();
    this.cleanUp(isCompalateCleanUp);
    renderLog('任务管理器已禁用', 'info');
  }

  private async cleanUpSuccessAccounts() {
    const successAccountIds = Array.from(this.accountMap.values())
      .filter((account) => account.status === AccountStatusEnum.SUCCESS)
      .map((account) => account.account.id);

    for (const id of successAccountIds) {
      this.removeAccountFromMap(id);
    }
  }

  /**
   * 清理所有正在运行和等待的任务
   * isCompalateCleanUp ： 是否完全清理，如果为 true 则清理所有账号，包括正在运行和等待中的账号
   */
  public async cleanUp(isCompalateCleanUp: boolean = false) {
    try {
      const accountsInfo = Array.from(this.accountMap.values());

      for (const accountInfo of accountsInfo) {
        if (accountInfo.status === AccountStatusEnum.RUNNING) {
          await this.disposeAccount(accountInfo.account.id, {
            markStatus: {
              status: AccountStatusEnum.ERROR,
              logs: '运行中账号被清理',
            },
          });
          continue;
        }

        if (isCompalateCleanUp) {
          await this.disposeAccount(accountInfo.account.id);
        } else {
          this.removeAccountFromMap(accountInfo.account.id);
        }
      }
    } catch (error) {
      renderLog(`清理任务时出错: ${error}`, 'error');
    }
  }

  /**
   * 启动检查间隔
   */
  private startCheckInterval() {
    if (!this.checkInterval) {
      this.checkInterval = setInterval(() => {
        this.checkAndRunNextTask();
      }, 1500);
    }
  }

  /**
   * 启动状态更新间隔
   */
  private startStatusUpdateInterval() {
    if (!this.statusUpdateInterval) {
      this.statusUpdateInterval = setInterval(() => {
        this.updateAccountStatuses();
      }, 1000);
    }
  }

  /**
   * 停止所有间隔
   */
  private stopIntervals() {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }

    if (this.statusUpdateInterval) {
      clearInterval(this.statusUpdateInterval);
      this.statusUpdateInterval = null;
    }
  }

  /**
   * 检查并运行下一个任务
   */
  private async checkAndRunNextTask() {
    try {
      // 检查是否启用
      if (!this.isEnabled) {
        return;
      }

      // 检查全局运行标志
      const settings = await db.Settings.getSettings();
      if (!settings.runFlag) {
        return;
      }

      const accountsInfo = Array.from(this.accountMap.values());
      const waitingAccountsInfo = accountsInfo
        .filter((account) => account.status === AccountStatusEnum.WAITING)
        .sort((a, b) => a.order - b.order);

      const activeAccountsInfo = accountsInfo.filter(
        (account) =>
          account.status === AccountStatusEnum.RUNNING ||
          account.status === AccountStatusEnum.WAITING_FOR_ACTION,
      );
      const maxConcurrent = Math.max(
        1,
        Math.min(20, Math.floor(Number((settings as any).maxConcurrentTasks) || 2)),
      );
      // 运行中与等待人工验证共同占用并发名额：既不会无限堆开超过并发上限的窗口，也不会因 1 个号卡验证把其余空闲槽位冻住
      if (activeAccountsInfo.length >= maxConcurrent) {
        return;
      }

      // 检查是否有等待的账号
      if (waitingAccountsInfo.length === 0) {
        return;
      }

      // 获取下一个要执行的账号
      const accountInfo = waitingAccountsInfo[0];
      if (!accountInfo) {
        return;
      }

      // 开始执行任务
      this.startTask(accountInfo.account);
    } catch (error) {
      renderLog(`检查任务时出错: ${error}`, 'error');
    }
  }

  /**
   * 开始执行单个任务
   */
  private startTask(account: Account) {
    renderLog(`开始执行账号任务: ${account.email}`, 'info');

    this.executeTask(account);
  }

  /**
   * 执行单个任务
   */
  private async executeTask(account: Account): Promise<void> {
    const accountInfo = this.accountMap.get(account.id);
    if (!accountInfo) {
      return;
    }

    const type = accountInfo.type;
    const isMuseTask = isMuseTaskType(type);

    if (!isMuseTask && !String(account.password || '').trim()) {
      this.accountMap.set(account.id, {
        ...accountInfo,
        status: AccountStatusEnum.ERROR,
      });
      await db.Account.updateAccount(account.id, {
        status: AccountStatusEnum.ERROR,
        logs: '少密码：未提供登录密码，已跳过',
      });
      this.lastSyncedStatuses.set(account.id, AccountStatusEnum.ERROR);
      return;
    }

    const settings = await db.Settings.getSettings();
    const targetUrl = accountInfo.targetUrl;
    const runOptions = accountInfo.runOptions;

    // 更新状态为运行中
    this.accountMap.set(account.id, {
      ...accountInfo,
      status: AccountStatusEnum.RUNNING,
    });

    // 记录最后打开时间
    try {
      await db.Account.updateAccount(account.id, {
        lastOpenedTimestamp: Date.now(),
      });
    } catch (e) {
      console.error('更新最后打开时间失败', e);
    }

    try {
      console.log(type);

      // 建号与配置类任务（GM / G / MU 注册 / MU-码 / MU-连 / MU-刮 等）始终固定走原版谷歌 Chrome，与 Firefox 日常容器彻底解耦互不干扰
      let loginExecutor: (account: any, callbacks: any) => Promise<BrowserSession>;
      if (type === 'google') {
        loginExecutor = loginWithGoogle;
      } else if (type === 'google_2fa') {
        loginExecutor = loginWithChangeGoogle2FA;
      } else if (type === 'google_pwd') {
        loginExecutor = (acc, cb) => loginWithChangeGooglePassword(acc, cb, runOptions);
      } else if (type === 'gmail') {
        loginExecutor = loginWithGmail;
      } else if (type === 'firefox_gmail') {
        await musePoolManager.ensureStarted();
        loginExecutor = (acc, cb) => Promise.resolve(launchFirefoxContainerTask(acc, 'gmail', cb, runOptions));
      } else if (type === 'outlook') {
        loginExecutor = loginWithOutlook;
      } else if (type === 'flow') {
        loginExecutor = loginWithFlow;
      } else if (type === 'heygen') {
        loginExecutor = loginWithHeygen;
      } else if (type === 'dreamina') {
        loginExecutor = (acc, cb) => loginWithDreamina(acc, cb, 'email');
      } else if (type === 'dreamina_G') {
        loginExecutor = (acc, cb) => loginWithDreamina(acc, cb, 'google');
      } else if (type === 'hailuo_G') {
        loginExecutor = loginWithHailuo;
      } else if (type === 'dola_G') {
        loginExecutor = loginWithDola;
      } else if (type === 'runninghub_G') {
        loginExecutor = loginWithRunningHub;
      } else if (isLoginOperationType(type)) {
        loginExecutor = (acc, cb) => loginWithOperation(type, acc, cb);
      } else if (type === 'muse') {
        loginExecutor = (acc, cb) => loginWithMuse(acc, cb, runOptions);
      } else if (type === 'muse_invite') {
        loginExecutor = (acc, cb) => loginWithMuseInvite(acc, cb, runOptions);
      } else if (type === 'muse_connect') {
        loginExecutor = (acc, cb) => loginWithMuseConnect(acc, cb, runOptions);
      } else if (type === 'muse_disconnect') {
        loginExecutor = (acc, cb) => loginWithMuseDisconnect(acc, cb, runOptions);
      } else if (type === 'muse_collect') {
        loginExecutor = (acc, cb) => loginWithMuseCollect(acc, cb, runOptions);
      } else if (type === 'muse_privacy') {
        loginExecutor = (acc, cb) => loginWithMuseDisableAiImprove(acc, cb, runOptions);
      } else if (type === 'muse_reset') {
        loginExecutor = (acc, cb) =>
          runOptions?.resetBrowserEngine === 'firefox'
            ? Promise.resolve(launchFirefoxContainerTask(acc, 'muse_reset', cb, runOptions))
            : loginWithMuseReset(acc, cb, runOptions);
      } else {
        loginExecutor = loginWithEmail;
      }

      const browserSession = await loginExecutor(account, {
        targetUrl,
        onWaitingForActions: async (reason?: string) => {
          const accountInfo = this.accountMap.get(account.id);
          if (!accountInfo) {
            return;
          }
          this.accountMap.set(account.id, {
            ...accountInfo,
            status: AccountStatusEnum.WAITING_FOR_ACTION,
          });
          await db.Account.updateAccount(account.id, {
            status: AccountStatusEnum.WAITING_FOR_ACTION,
            ...(reason ? { logs: reason } : {}),
          });
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.WAITING_FOR_ACTION);
        },
        onResumed: async (logMessage?: string) => {
          const accountInfo = this.accountMap.get(account.id);
          if (!accountInfo) {
            return;
          }
          this.accountMap.set(account.id, {
            ...accountInfo,
            status: AccountStatusEnum.RUNNING,
          });
          await db.Account.updateAccount(account.id, {
            status: AccountStatusEnum.RUNNING,
            ...(logMessage ? { logs: logMessage } : {}),
          });
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.RUNNING);
        },
        onSuccess: async (logMessage?: string) => {
          const accountInfo = this.accountMap.get(account.id);
          if (!accountInfo) {
            return;
          }
          this.accountMap.set(account.id, {
            ...accountInfo,
            status: AccountStatusEnum.SUCCESS,
          });
          await db.Account.updateAccount(account.id, {
            status: AccountStatusEnum.SUCCESS,
            lastVerifiedTimestamp: Date.now(),
            ...(logMessage !== undefined
              ? { logs: logMessage }
              : type === 'gmail' || type === 'firefox_gmail' || type === 'outlook'
                ? { logs: '' }
                : {}),
          });
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.SUCCESS);
          syncAccountQrVerifyMeta(account.id, 'clear');

          // Muse 四步均可独立设置完成后是否自动关窗：注册（muse）、兑现邀请码（muse_invite）、关联连接器（muse_connect）默认保留窗口；领取邀请码（muse_collect）默认自动关窗
          const shouldCloseAfterMuseStep =
            (type === 'muse' && runOptions?.autoCloseAfterSignup === true) ||
            (type === 'muse_invite' && runOptions?.autoCloseAfterRedeem === true) ||
            (type === 'muse_connect' && runOptions?.autoCloseAfterConnect === true) ||
            (type === 'muse_disconnect' && runOptions?.autoCloseAfterDisconnect === true) ||
            (type === 'muse_collect' && runOptions?.autoCloseAfterCollect !== false) ||
            (type === 'muse_privacy' && runOptions?.autoCloseAfterPrivacy !== false) ||
            (type === 'muse_reset' && runOptions?.autoCloseAfterReset !== false);

          if ((settings.autoCloseBrowserOnSuccess && !isMuseTask) || shouldCloseAfterMuseStep) {
            renderLog(`[TaskManager] ${account.email} (${type}) 触发完成后自动关窗`, 'info');
            const delaySec = shouldCloseAfterMuseStep
              ? 1.2
              : Number(settings.autoCloseBrowserOnSuccessDelaySec) === 10
                ? 10
                : 5;
            await new Promise((resolve) => setTimeout(resolve, delaySec * 1000));
            const latest = this.accountMap.get(account.id);
            const museSess = latest?.browserSession as MuseBrowserSession | undefined;
            if (latest?.browserSession && !museSess?.skippedWithoutLaunch) {
              await this.disposeAccount(account.id, {
                keepInMap: true,
                markStatus: {
                  status: AccountStatusEnum.SUCCESS,
                },
              });
              this.simpleAccountMap.delete(account.id);
            }
          }
          void this.checkAndRunNextTask();
        },
        onError: async (error) => {
          const accountInfo = this.accountMap.get(account.id);
          if (!accountInfo) {
            return;
          }
          this.accountMap.set(account.id, {
            ...accountInfo,
            status: AccountStatusEnum.ERROR,
          });
          const errText = error instanceof Error ? error.message : String(error);
          await db.Account.updateAccount(account.id, {
            status: AccountStatusEnum.ERROR,
            logs: errText,
          });
          markAccountDeletedInNote(account.id, errText);
          if (QR_VERIFY_REGEX.test(errText)) {
            syncAccountQrVerifyMeta(account.id, 'mark');
          }
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.ERROR);
        },
        onFileDownloaded: (_filePath) => {
          // 下载历史功能已移除
        },
      });

      // Muse 任务完成后浏览器需长期保留显示并支持手动关闭，登记到 simpleAccountMap
      if (isMuseTask && browserSession?.process?.pid) {
        this.registerExternalBrowser(account, browserSession.process.pid);
      }

      // 更新下账号
      const accountInfo = this.accountMap.get(account.id);
      if (accountInfo) {
        this.accountMap.set(account.id, {
          ...accountInfo,
          browserSession,
        });
      }

      // 自动排列窗口功能已移除
    } catch (error) {
      renderLog(`账号 ${account.email} 执行失败: ${error}`, 'error');

      await this.disposeAccount(account.id, {
        keepInMap: true,
        ...(isMuseTask ? { killWindow: false, detachOnly: true } : {}),
      });

      const accountInfoAfterFail = this.accountMap.get(account.id);
      if (accountInfoAfterFail) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.accountMap.set(account.id, {
          ...accountInfoAfterFail,
          status: AccountStatusEnum.ERROR,
          browserSession: undefined,
        });

        try {
          await db.Account.updateAccount(account.id, {
            status: AccountStatusEnum.ERROR,
            logs: errorMessage,
          });
          markAccountDeletedInNote(account.id, errorMessage);
          if (QR_VERIFY_REGEX.test(errorMessage)) {
            syncAccountQrVerifyMeta(account.id, 'mark');
          }
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.ERROR);
        } catch (dbError) {
          renderLog(`更新账号错误状态失败: ${dbError}`, 'error');
        }
      }
    }
  }

  /**
   * 批量更新账号状态到数据库
   */
  private async updateAccountStatuses() {
    try {
      if (!this.isEnabled || this.accountMap.size === 0) {
        return;
      }

      for (const [id, accountInfo] of this.accountMap.entries()) {
        if (
          accountInfo.status !== AccountStatusEnum.RUNNING &&
          accountInfo.status !== AccountStatusEnum.WAITING_FOR_ACTION
        ) {
          continue;
        }

        const session = accountInfo.browserSession;
        if (!session) {
          continue;
        }

        const ffSession = session as FirefoxVirtualBrowserSession;
        if (ffSession.isFirefoxVirtualSession) {
          if (ffSession.isAlive()) {
            continue;
          }
          accountInfo.browserSession = undefined;
          accountInfo.status = AccountStatusEnum.ERROR;
          await db.Account.updateAccount(id, {
            status: AccountStatusEnum.ERROR,
            logs: 'Firefox 容器连接已断开，任务已中断',
          });
          this.lastSyncedStatuses.set(id, AccountStatusEnum.ERROR);
          continue;
        }

        const pid = session.process?.pid;
        const processAlive = !!pid && isPidAlive(pid);
        let browserConnected = false;
        try {
          browserConnected = !!session.browser?.isConnected?.();
        } catch {
          browserConnected = false;
        }

        if (processAlive || browserConnected) {
          continue;
        }

        accountInfo.browserSession = undefined;
        accountInfo.status = AccountStatusEnum.ERROR;

        await db.Account.updateAccount(id, {
          status: AccountStatusEnum.ERROR,
          logs: '浏览器已关闭，任务已中断',
        });
        this.lastSyncedStatuses.set(id, AccountStatusEnum.ERROR);
      }

      const needUpdateInfo: {
        id: number;
        status: AccountStatusEnum;
      }[] = [];

      // 收集需要更新的状态
      this.accountMap.forEach((accountInfo) => {
        needUpdateInfo.push({
          id: accountInfo.account.id,
          status: accountInfo.status,
        });
      });

      const diff = needUpdateInfo.filter(({ id, status }) => {
        return this.lastSyncedStatuses.get(id) !== status;
      });

      if (diff.length === 0) {
        return;
      }

      await db.Account.updateAccountsInBulk(diff);
      diff.forEach(({ id, status }) => this.lastSyncedStatuses.set(id, status));
    } catch (error) {
      renderLog(`更新账号状态时出错: ${error}`, 'error');
    }
  }

  private async disposeAccount(
    id: number,
    options?: {
      keepInMap?: boolean;
      markStatus?: { status: AccountStatusEnum; logs?: string };
      killWindow?: boolean;
      detachOnly?: boolean;
    },
  ) {
    const accountInfo = this.accountMap.get(id);
    if (!accountInfo) {
      return;
    }
    if (this.disposingIds.has(id)) {
      return;
    }

    this.disposingIds.add(id);
    try {
      await this.closeBrowserForAccount(
        accountInfo,
        options?.killWindow ?? true,
        options?.detachOnly ?? false,
      );

      if (options?.keepInMap) {
        accountInfo.browserSession = undefined;
      } else {
        this.removeAccountFromMap(id);
      }

      if (options?.markStatus) {
        try {
          await db.Account.updateAccount(id, {
            status: options.markStatus.status,
            ...(options.markStatus.logs ? { logs: options.markStatus.logs } : {}),
          });
          if (options.keepInMap) {
            this.lastSyncedStatuses.set(id, options.markStatus.status);
          } else {
            this.lastSyncedStatuses.delete(id);
          }
        } catch (error) {
          renderLog(`更新账号 ${accountInfo.account.email} 状态失败: ${error}`, 'error');
        }
      }
    } finally {
      this.disposingIds.delete(id);
    }
  }

  private async closeBrowserForAccount(
    accountInfo: {
      account: Account;
      browserSession?: BrowserSession;
    },
    killWindow: boolean,
    detachOnly = false,
  ) {
    const { browserSession, account } = accountInfo;

    if (browserSession) {
      try {
        if (detachOnly && typeof (browserSession as MuseBrowserSession).detachSession === 'function') {
          await (browserSession as MuseBrowserSession).detachSession();
        } else {
          await browserSession.closeBrowser();
        }
      } catch (error) {
        renderLog(`关闭账号 ${account.email} 浏览器失败: ${error}`, 'warn');
      }
      accountInfo.browserSession = undefined;
      // 会话关闭已经等待正常退出并处理超时，不能再紧接着强制结束进程。
      return;
    }

    if (killWindow && !detachOnly) {
      try {
        killChromeBrowserByWindowname(btoa(account.email).replace(/=/g, ''));
      } catch { }
    }
  }

  // bringBrowserToFrontByAccountId 已移除

  /**
   * 根据ID数组打开浏览器
   * @param ids 要打开浏览器的ID数组
   */
  public async openBrowsersByIds(ids: number[], urlMap?: Record<number, string>) {
    try {
      const accounts = await db.Account.getAccountsByIds(ids);

      // 记录最后打开时间
      try {
        await db.Account.updateAccountsInBulk(
          ids.map((id) => ({
            id,
            lastOpenedTimestamp: Date.now(),
          })),
        );
      } catch (e) {
        console.error('批量更新最后打开时间失败', e);
      }

      const emailOf = Object.fromEntries(accounts.map((account) => [account.id, account.email]));
      const openMap = await spawnFallbackOpen(ids, emailOf, urlMap || {});
      if (!openMap) return;
      for (const account of accounts) {
        if (!openMap[account.id]) continue;
        // 保存所有pid，确保正确关闭窗口
        let pids = this.simpleAccountMap.get(account.id)?.pids || [];
        pids.push(openMap[account.id]);

        this.simpleAccountMap.set(account.id, {
          account,
          pids,
        });
      }
      return openMap;
    } catch (error) {
      console.error(error);
    }
  }

  /**
   * 根据ID数组关闭浏览器
   * @param ids 要打开浏览器的ID数组
   */
  public async closeBrowsersByIds(ids: number[]) {
    const pendingIds = [...new Set(ids)];
    // 保持 8 个关闭任务并行；任意一个完成就接着处理下一个，不等整批最慢的窗口。
    const closeNext = async () => {
      while (pendingIds.length) {
        const id = pendingIds.shift()!;
        const managedAccount = this.accountMap.get(id);
        if (managedAccount) {
          try {
            const shouldMarkInterrupted =
              !!managedAccount.browserSession &&
              (
                managedAccount.status === AccountStatusEnum.RUNNING ||
                managedAccount.status === AccountStatusEnum.WAITING_FOR_ACTION
              );

            await this.disposeAccount(id, shouldMarkInterrupted ? {
              markStatus: {
                status: AccountStatusEnum.ERROR,
                logs: '浏览器已关闭，任务已中断',
              },
            } : undefined);
          } catch (error) {
            console.error(error);
          }
        }

        const pids = this.simpleAccountMap.get(id)?.pids;
        if (pids) {
          try {
            for (let i = pids.length - 1; i >= 0; i--) {
              if (isPidAlive(pids[i])) {
                await closeChromeProcess(pids[i]);
              }
            }
          } catch (error) {
            console.error(error);
          }
          const remaining = pids.filter(pid => isPidAlive(pid));
          if (remaining.length) {
            this.simpleAccountMap.set(id, { ...this.simpleAccountMap.get(id)!, pids: remaining });
          } else {
            this.simpleAccountMap.delete(id);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, pendingIds.length) }, closeNext));
  }

  public async closeBrowsersByPids(pids: number[]) {
    const wanted = new Set(pids);
    const ids = new Set<number>();
    for (const [id, account] of this.accountMap) {
      if (wanted.has(account.browserSession?.process?.pid ?? -1)) ids.add(id);
    }
    for (const [id, account] of this.simpleAccountMap) {
      if (account.pids.some(pid => wanted.has(pid))) ids.add(id);
    }
    await this.closeBrowsersByIds([...ids]);
  }

  /**
   * 根据ID数组查询状态
   * @param ids 要获取状态的ID数组
   */
  /**
   * 登记由其它模块（例如 Flow 批量轮换池）自己启动的浏览器，
   * 让账号管理里显示「已打开」，也能从账号管理里关闭。
   */
  public registerExternalBrowser(account: any, pid: number) {
    if (!account?.id || !pid) return;
    const pids = (this.simpleAccountMap.get(account.id)?.pids || []).filter((p) => p !== pid && isPidAlive(p));
    pids.push(pid);
    this.simpleAccountMap.set(account.id, { account, pids });
  }

  /** 取消登记（浏览器已关闭） */
  public unregisterExternalBrowser(id: number, pid?: number) {
    const cur = this.simpleAccountMap.get(id);
    if (!cur) return;
    const remaining = (cur.pids || []).filter((p) => p !== pid && isPidAlive(p));
    if (remaining.length) this.simpleAccountMap.set(id, { ...cur, pids: remaining });
    else this.simpleAccountMap.delete(id);
  }

  public getOpenStatesByIds(ids: number[]) {
    return ids.reduce((acc: Record<number, boolean>, id: number) => {
      acc[id] = false;

      const managedAccount = this.accountMap.get(id);
      const managedPid = managedAccount?.browserSession?.process?.pid;
      if (managedPid && isPidAlive(managedPid)) {
        acc[id] = true;
        return acc;
      }

      const simpleEntry = this.simpleAccountMap.get(id);
      if (simpleEntry?.pids?.length) {
        const alivePids = simpleEntry.pids.filter((pid) => isPidAlive(pid));
        if (alivePids.length > 0) {
          if (alivePids.length !== simpleEntry.pids.length) {
            simpleEntry.pids = alivePids;
          }
          acc[id] = true;
        } else {
          this.simpleAccountMap.delete(id);
        }
      }
      return acc;
    }, {} as Record<number, boolean>);
  }

  /**
   * 只读查询登录任务状态（供 mini 悬浮栏画面角标使用）
   * @param id 账号ID
   */
  public getTaskStatus(id: number): AccountStatusEnum | undefined {
    return this.accountMap.get(id)?.status;
  }

  public setTempBusyEmail(email: string, busy: boolean): void {
    const key = String(email || '').trim().toLowerCase();
    if (!key) return;
    if (busy) {
      this.tempBusyEmails.add(key);
    } else {
      this.tempBusyEmails.delete(key);
    }
  }

  /**
   * 判断指定账号或浏览器进程是否正在执行自动化登录/注册任务（供 Muse 群控后台扫描避让，防止与 Playwright 争抢页面或误点弹窗）
   */
  public isBrowserBusyInTask(opts: { accountId?: number; pid?: number; email?: string }): boolean {
    if (opts.accountId != null) {
      const info = this.accountMap.get(opts.accountId);
      const st = info?.status;
      if (st === AccountStatusEnum.RUNNING || st === AccountStatusEnum.WAITING_FOR_ACTION) {
        return true;
      }
      const accEmail = String(info?.account?.email || '').trim().toLowerCase();
      if (accEmail && this.tempBusyEmails.has(accEmail)) {
        return true;
      }
    }
    const targetPid = opts.pid && opts.pid > 0 ? opts.pid : 0;
    const targetEmail = opts.email ? opts.email.trim().toLowerCase() : '';
    if (targetEmail && this.tempBusyEmails.has(targetEmail)) {
      return true;
    }
    if (!targetPid && !targetEmail) return false;

    for (const info of this.accountMap.values()) {
      if (
        info.status !== AccountStatusEnum.RUNNING &&
        info.status !== AccountStatusEnum.WAITING_FOR_ACTION
      ) {
        continue;
      }
      if (targetPid && info.browserSession?.process?.pid === targetPid) {
        return true;
      }
      if (targetEmail && String(info.account?.email || '').trim().toLowerCase() === targetEmail) {
        return true;
      }
    }
    return false;
  }
}

const taskManager = new TaskManager();

function cleanupProcesses() {
  taskManager.disable(true);
}

// 注册进程事件处理器
process.on('SIGINT', async () => {
  await cleanupProcesses();
});

process.on('SIGTERM', async () => {
  await cleanupProcesses();
});

process.on('exit', async () => {
  await cleanupProcesses();
});

// 处理未捕获的异常
process.on('uncaughtException', async (err) => {
  await cleanupProcesses();
});

export { taskManager };
