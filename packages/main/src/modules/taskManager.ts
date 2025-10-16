import { renderLog } from '@main/helpers/LogsHelper';
import { db } from '@main/db/DBServer';
import { AccountStatusEnum } from '@main/db/types';
import { Account } from '@main/db/entity';
import { sample, uniqBy } from 'lodash';
import { loginWithGoogle } from './LoginWIthGoogle';
import { loginWithGmail } from './LoginWithGmail';
import { loginWithFlow } from './LoginWithFlow';
import { loginWithHeygen } from './LoginWithHeygen';
import { killChromeBrowserByWindowname } from '@main/helpers/browserKillHelper';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import { IPC } from '@main/IPC';
import { BrowserSession } from '@main/modules/LoginCommon';
import { loginWithEmail } from './LoginWithEmail';
import { spawnFallbackOpen, isPidAlive } from '@main/helpers/chromeOperator';

export class TaskManager {
  private accountMap: Map<
    Account['id'],
    {
      account: Account;
      status: AccountStatusEnum;
      browserSession?: BrowserSession;
      // 执行顺序
      order: number;
      type: 'google' | 'email' | 'gmail' | 'flow' | 'heygen';
    }
  > = new Map();

  private lastSyncedStatuses: Map<Account['id'], AccountStatusEnum> = new Map();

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
  public async run(ids: number[], type: 'google' | 'email' | 'gmail' | 'flow' | 'heygen') {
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

      // 如果 accounts 存在就关闭下
      for (const account of accounts) {
        const accountInfo = this.accountMap.get(account.id);
        if (accountInfo) {
          await this.disposeAccount(account.id);
        }

        const getMaxOrder = Array.from(this.accountMap.values()).reduce((max, accountInfo) => {
          return Math.max(max, accountInfo.order);
        }, 0);

        this.accountMap.set(account.id, {
          account,
          status: AccountStatusEnum.WAITING,
          order: getMaxOrder + 1,
          type,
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
    await Promise.all(ids.map((id) => this.disposeAccount(id)));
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

      const runningAccountsInfo = accountsInfo.filter(
        (account) => account.status === AccountStatusEnum.RUNNING,
      );
      // 检查是否已达到最大并发数
      if (runningAccountsInfo.length >= 2) {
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

    // 更新状态为运行中
    this.accountMap.set(account.id, {
      ...accountInfo,
      status: AccountStatusEnum.RUNNING,
    });

    try {
      console.log(type);
      
      const loginExecutor =
        type === 'google'
          ? loginWithGoogle
          : type === 'gmail'
            ? loginWithGmail
            : type === 'flow'
              ? loginWithFlow
              : type === 'heygen'
                ? loginWithHeygen
                : loginWithEmail;

      const browserSession = await loginExecutor(account, {
        onWaitingForActions: async () => {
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
          });
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.WAITING_FOR_ACTION);
        },
        onSuccess: async () => {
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
            lastLoginTimestamp: Date.now(),
          });
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.SUCCESS);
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
          await db.Account.updateAccount(account.id, {
            status: AccountStatusEnum.ERROR,
            logs: error instanceof Error ? error.message : String(error),
          });
          this.lastSyncedStatuses.set(account.id, AccountStatusEnum.ERROR);
        },
        onFileDownloaded: (_filePath) => {
          // 下载历史功能已移除
        },
      });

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

      await this.disposeAccount(account.id, { keepInMap: true });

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
      await this.closeBrowserForAccount(accountInfo, options?.killWindow ?? true);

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
  ) {
    const { browserSession, account } = accountInfo;

    if (browserSession) {
      try {
        await browserSession.closeBrowser();
      } catch (error) {
        renderLog(`关闭账号 ${account.email} 浏览器失败: ${error}`, 'warn');
      }
      try {
        browserSession.process?.kill('SIGKILL');
      } catch {}
      try {
        browserSession.process?.kill('SIGTERM');
      } catch {}
      accountInfo.browserSession = undefined;
    }

    if (killWindow) {
      try {
        killChromeBrowserByWindowname(btoa(account.email).replace(/=/g, ''));
      } catch {}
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
    for (const id of ids) {
      const pids = this.simpleAccountMap.get(id)?.pids;
      if (pids) {
        try {
          for (let i = pids.length - 1; i >= 0; i--) {
            if (isPidAlive(pids[i])) {
              process.kill(pids[i]);
            }
          }
        } catch (error) {
          console.error(error);
        }
        this.simpleAccountMap.delete(id);
      }
    }
  }

  /**
   * 根据ID数组查询状态
   * @param ids 要获取状态的ID数组
   */
  public getOpenStatesByIds(ids: number[]) {
    return ids.reduce((acc: Record<number, boolean>, id: number) => {
      let pids = this.simpleAccountMap.get(id)?.pids;
      if (pids) {
        acc[id] = false;
        for (let i = 0; i < pids.length; i++) {
          if (isPidAlive(pids[i])) {
            acc[id] = true;
            break;
          }
        }
      } else {
        acc[id] = false;
      }
      return acc;
    }, {} as Record<number, boolean>);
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
