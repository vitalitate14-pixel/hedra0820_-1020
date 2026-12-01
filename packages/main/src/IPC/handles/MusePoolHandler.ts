import { getAiApiStatus, readAiApiLog, resetAiApiToken, setAiApiEnabled } from '@main/aiApi/server';
import { shell } from 'electron';
import { IPCMain } from '@main/IPC/IPCMain';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { db } from '@main/db/DBServer';
import { musePoolManager } from '@main/musePool/manager';
import { authSheetMonitor } from '@main/musePool/authSheetMonitor';
import { firefoxPoolManager } from '@main/firefoxPool/manager';
import {
  cancelFirefoxGoogleLogin,
  cancelFirefoxMuseSyncLogin,
  checkFirefoxGoogleLogin,
  detectMuseStageInTab,
  loginFirefoxGoogleAccount,
  syncFirefoxMuseLoginFromChrome,
} from '@main/firefoxPool/taskRunner';
import { firefoxBatchSignupRunner } from '@main/firefoxPool/batchSignup';
import {
  ackDesktopPetAlerts,
  closePetWindow,
  dismissDesktopPetBubble,
  getPetState,
  openPetWindow,
  showDesktopPetBubble,
  togglePetWindow,
  triggerPetTestAlert,
  updateDesktopPetSettings,
} from '@main/helpers/petWindowManager';

/** Muse 多窗口员工群控 IPC —— 纯新增模块，绝不修改任何原有逻辑 */
export function MusePoolHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
  IPC.on('musePoolGetState', async () => {
    await musePoolManager.ensureStarted();
    return musePoolManager.getState();
  });

  IPC.on('musePoolRefresh', async () => {
    await musePoolManager.ensureStarted();
    await musePoolManager.scanAndBridgeOpenBrowsers();
    return musePoolManager.getState();
  });

  IPC.on('musePoolUpdateSettings', async (patch) => {
    return musePoolManager.updateSettings(patch || {});
  });

  IPC.on('musePoolSetEmployeeName', async (payload) => {
    return musePoolManager.setEmployeeName(payload?.key || '', payload?.employeeName || '');
  });

  IPC.on('musePoolSaveQuickTemplates', async (templates) => {
    return musePoolManager.saveQuickTemplates(Array.isArray(templates) ? templates : []);
  });

  IPC.on('musePoolSaveGroup', async (payload) => {
    return musePoolManager.saveGroup({
      id: payload?.id,
      name: String(payload?.name || ''),
      memberKeys: Array.isArray(payload?.memberKeys) ? payload.memberKeys : undefined,
      switchToGroup: payload?.switchToGroup,
    });
  });

  IPC.on('musePoolDeleteGroup', async (groupId) => {
    return musePoolManager.deleteGroup(String(groupId || ''));
  });

  IPC.on('musePoolAssignWorkersGroup', async (payload) => {
    return musePoolManager.assignWorkersGroup(
      Array.isArray(payload?.keys) ? payload.keys : [],
      String(payload?.groupId || ''),
    );
  });

  IPC.on('musePoolUpdateSoftwareGroup', async (payload) => {
    return musePoolManager.updateWorkersSoftwareGroup({
      keys: Array.isArray(payload?.keys) ? payload.keys : [],
      groupName: payload?.groupName,
      mode:
        payload?.mode === 'toggle'
          ? 'toggle'
          : payload?.mode === 'clear'
            ? 'clear'
            : 'replace',
      createIfMissing: payload?.createIfMissing,
    });
  });

  IPC.on('musePoolSetArchiveStatus', async (payload) => {
    const rawKind = payload?.kind;
    const kind =
      rawKind === 'waste' || rawKind === 'taken_over' || rawKind === 'suspended' ? rawKind : null;
    return musePoolManager.setWorkersArchiveStatus({
      keys: Array.isArray(payload?.keys) ? payload.keys : [],
      kind,
      note: payload?.note,
      syncSoftwareGroup: payload?.syncSoftwareGroup,
      closeBrowsers: payload?.closeBrowsers,
    });
  });

  IPC.on('musePoolClearGroupSentLogs', async (groupId) => {
    return musePoolManager.clearGroupSentLogs(String(groupId || ''));
  });

  IPC.on('musePoolSendMessages', async (payload) => {
    return musePoolManager.sendMessages(
      Array.isArray(payload?.items) ? payload.items : [],
      payload?.options,
    );
  });

  IPC.on('musePoolPickImages', async () => {
    return musePoolManager.pickImages();
  });

  IPC.on('musePoolRespondApproval', async (payload) => {
    return musePoolManager.respondToApproval(
      Array.isArray(payload?.keys) ? payload.keys : [],
      payload?.decision === 'reject' ? 'reject' : 'allow',
    );
  });

  IPC.on('musePoolStopTasks', async (keys) => {
    return musePoolManager.stopTasks(Array.isArray(keys) ? keys : []);
  });

  IPC.on('musePoolFocusWindow', async (key) => {
    return musePoolManager.focusBrowserWindow(String(key || ''));
  });

  IPC.on('musePoolOpenAccounts', async (accountIds) => {
    return musePoolManager.openAccountsToMuse(Array.isArray(accountIds) ? accountIds : []);
  });

  IPC.on('musePoolOpenWorkers', async (payload) => {
    if (Array.isArray(payload)) {
      return musePoolManager.openWorkersToMuse(payload);
    }
    return musePoolManager.openWorkersToMuse(
      Array.isArray(payload?.keys) ? payload.keys : [],
      { groupId: payload?.groupId },
    );
  });

  IPC.on('musePoolReloadWorkers', async (payload) => {
    if (Array.isArray(payload)) {
      const res = await musePoolManager.reloadWorkersPages(payload);
      return { reloaded: res.reloaded, stopped: res.stopped };
    }
    const res = await musePoolManager.reloadWorkersPages(
      Array.isArray(payload?.keys) ? payload.keys : [],
      { groupId: payload?.groupId },
    );
    return { reloaded: res.reloaded, stopped: res.stopped };
  });

  IPC.on('musePoolCloseWorkers', async (payload) => {
    if (Array.isArray(payload)) {
      return musePoolManager.closeWorkersBrowsers(payload);
    }
    return musePoolManager.closeWorkersBrowsers(
      Array.isArray(payload?.keys) ? payload.keys : [],
      { groupId: payload?.groupId },
    );
  });

  IPC.on('musePoolCancelBatchJob', async (groupId) => {
    return musePoolManager.cancelBatchJob(groupId ? String(groupId) : undefined);
  });

  IPC.on('musePoolForgetWorker', async (payload) => {
    const key = typeof payload === 'string' ? payload : payload?.key;
    const releaseEmployeeId = typeof payload === 'object' && payload ? Boolean(payload.releaseEmployeeId) : false;
    return musePoolManager.forgetRememberedWorker(String(key || ''), releaseEmployeeId);
  });

  IPC.on('musePoolRemoveMembers', async (payload) => {
    return musePoolManager.removeMembers(
      Array.isArray(payload?.keys) ? payload.keys : [],
      payload?.mode === 'group_only' ? 'group_only' : 'forget_member',
      { releaseEmployeeId: Boolean(payload?.releaseEmployeeId) },
    );
  });

  IPC.on('musePoolListRememberedWorkers', async () => {
    return musePoolManager.listRememberedWorkers();
  });

  IPC.on('musePoolOpenExternalUrl', async (url) => {
    const clean = String(url || '').trim();
    if (/^https?:\/\//i.test(clean)) {
      await shell.openExternal(clean);
    }
  });

  IPC.on('musePoolSaveScheduledTask', async (input) => {
    return musePoolManager.saveScheduledTask(input);
  });

  IPC.on('musePoolToggleScheduledTask', async (payload) => {
    return musePoolManager.toggleScheduledTask(String(payload?.id || ''), Boolean(payload?.enabled));
  });

  IPC.on('musePoolDeleteScheduledTask', async (id) => {
    return musePoolManager.deleteScheduledTask(String(id || ''));
  });

  IPC.on('musePoolRunScheduledTaskNow', async (id) => {
    return musePoolManager.runScheduledTaskNow(String(id || ''));
  });

  IPC.on('musePoolPreviewSheetSync', async (payload) => {
    return musePoolManager.previewSheetSync(payload?.sheetUrl);
  });

  IPC.on('musePoolUpdateAutoAssignConfig', async (patch) => {
    return musePoolManager.updateAutoAssignConfig(patch || {});
  });

  IPC.on('musePoolStartAutoAssign', async (payload) => {
    return musePoolManager.startAutoAssign(
      Array.isArray(payload?.targetKeys) ? payload.targetKeys : [],
      payload?.config,
    );
  });

  IPC.on('musePoolStopAutoAssign', async (payload) => {
    return musePoolManager.stopAutoAssign(payload);
  });

  IPC.on('musePoolUpdateBatchSendConfig', async (patch) => {
    return musePoolManager.updateBatchSendConfig(patch || {});
  });

  IPC.on('musePoolStartBatchSend', async (payload) => {
    return musePoolManager.startBatchSend({
      targetKeys: Array.isArray(payload?.targetKeys) ? payload.targetKeys : [],
      targetEmails: Array.isArray(payload?.targetEmails) ? payload.targetEmails.map(String) : undefined,
      targetEmployeeIds: Array.isArray(payload?.targetEmployeeIds)
        ? payload.targetEmployeeIds.map(String)
        : undefined,
      softwareCategory: payload?.softwareCategory ? String(payload.softwareCategory) : undefined,
      softwareCategories: Array.isArray(payload?.softwareCategories)
        ? payload.softwareCategories.map(String)
        : undefined,
      text: String(payload?.text || ''),
      images: Array.isArray(payload?.images) ? payload.images : undefined,
      groupId: payload?.groupId,
      config: payload?.config,
    });
  });

  IPC.on('musePoolStopBatchSend', async (payload) => {
    return musePoolManager.stopBatchSend(payload);
  });

  IPC.on('musePoolRetryBatchSend', async () => {
    return musePoolManager.retryFailedBatchSend();
  });

  IPC.on('musePoolUpdatePatrolConfig', async (patch) => {
    return musePoolManager.updatePatrolConfig(patch || {});
  });

  IPC.on('musePoolStartPatrol', async (payload) => {
    return musePoolManager.startPatrol({
      targetKeys: Array.isArray(payload?.targetKeys) ? payload.targetKeys : [],
      targetEmails: Array.isArray(payload?.targetEmails) ? payload.targetEmails.map(String) : undefined,
      targetEmployeeIds: Array.isArray(payload?.targetEmployeeIds)
        ? payload.targetEmployeeIds.map(String)
        : undefined,
      softwareCategory: payload?.softwareCategory ? String(payload.softwareCategory) : undefined,
      softwareCategories: Array.isArray(payload?.softwareCategories)
        ? payload.softwareCategories.map(String)
        : undefined,
      groupId: payload?.groupId,
      config: payload?.config,
    });
  });

  IPC.on('musePoolControlPatrol', async (payload) => {
    return musePoolManager.controlPatrol({
      action:
        payload?.action === 'pause' ||
        payload?.action === 'resume' ||
        payload?.action === 'next_wave_now'
          ? payload.action
          : 'stop',
      closeCurrentWave: payload?.closeCurrentWave,
    });
  });

  IPC.on('musePoolGetTaskHistory', async (key) => {
    return musePoolManager.getTaskHistory(String(key || ''));
  });

  IPC.on('musePoolResendTasks', async (payload) => {
    return musePoolManager.resendTasks({
      keys: Array.isArray(payload?.keys) ? payload.keys : [],
      runId: payload?.runId ? String(payload.runId) : undefined,
    });
  });

  IPC.on('aiApiGetStatus', async () => getAiApiStatus());
  IPC.on('aiApiSetEnabled', async (payload) => setAiApiEnabled(Boolean(payload?.enabled)));
  IPC.on('aiApiResetToken', async () => resetAiApiToken());
  IPC.on('aiApiGetLog', async (payload) => readAiApiLog(Number(payload?.limit) || 100));

  IPC.on('musePoolPatrolConnect', async (payload) => {
    return musePoolManager.patrolConnectTabs({
      keys: Array.isArray(payload?.keys) ? payload.keys : [],
      perTabWaitMs: payload?.perTabWaitMs,
    });
  });

  IPC.on('musePoolCheckQuota', async (payload) => {
    await musePoolManager.ensureStarted();
    return musePoolManager.checkWorkersQuota({
      keys: Array.isArray(payload?.keys) ? payload.keys : [],
      delayMs: payload?.delayMs,
      autoOpen: Boolean(payload?.autoOpen),
      autoCloseOpened: payload?.autoCloseOpened,
      concurrency: payload?.concurrency,
    });
  });

  IPC.on('musePoolRecheckTasks', async (payload) => {
    return musePoolManager.recheckTasks({
      keys: Array.isArray(payload?.keys) ? payload.keys : [],
      runId: payload?.runId ? String(payload.runId) : undefined,
    });
  });

  IPC.on('musePoolResolvePendingVerify', async (payload) => {
    return musePoolManager.resolvePendingVerify(
      String(payload?.key || ''),
      payload?.action === 'confirm_lock' ? 'confirm_lock' : 'release',
    );
  });

  // Firefox 多容器引擎 IPC
  IPC.on('firefoxPoolCheckLogin', async (accountId) => {
    await musePoolManager.ensureStarted();
    const id = Number(accountId);
    try {
      const opened = await firefoxPoolManager.openAccountTab(id, 'https://muse.ai/', true, false, true);
      if (!opened.ok || !opened.tabId || !opened.ffInstanceId) throw new Error(opened.error || '无法打开 Muse 页面');
      const deadline = Date.now() + 30000;
      let status: 'logged_in' | 'login_required' | 'unknown' = 'unknown';
      while (Date.now() < deadline) {
        const stage = await detectMuseStageInTab(opened.ffInstanceId, opened.tabId);
        if (stage === 'chat') { status = 'logged_in'; break; }
        if (['otp', 'email', 'saved_login', 'checkpoint'].includes(stage)) { status = 'login_required'; break; }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      firefoxPoolManager.setAccountLoginCheck(id, status);
      return { status };
    } catch (e: any) {
      firefoxPoolManager.setAccountLoginCheck(id, 'unknown');
      return { status: 'unknown' as const, error: String(e?.message || e) };
    }
  });
  IPC.on('firefoxPoolCheckGoogleLogin', async (accountId) => {
    await musePoolManager.ensureStarted();
    return checkFirefoxGoogleLogin(Number(accountId));
  });
  IPC.on('firefoxPoolLoginGoogle', async (payload) => {
    await musePoolManager.ensureStarted();
    return loginFirefoxGoogleAccount(Number(payload?.accountId || 0), {
      focusWindow: Boolean(payload?.focusWindow),
      closeTabAfterLogin: Boolean(payload?.closeTabAfterLogin),
      timeoutSec: payload?.timeoutSec,
    });
  });
  IPC.on('firefoxPoolCancelLoginGoogle', async (payload) => {
    const ids = Array.isArray(payload?.accountIds)
      ? payload.accountIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : undefined;
    return cancelFirefoxGoogleLogin(ids);
  });
  IPC.on('firefoxPoolGetState', async () => {
    await musePoolManager.ensureStarted();
    const [ffState, poolState, dbAccounts] = await Promise.all([
      firefoxPoolManager.getState(),
      musePoolManager.getState({ includeAllAccounts: true }).catch(() => null),
      db.Account.getAllAccounts().catch(() => []),
    ]);
    const workerMetaByAccId = new Map<
      number,
      { employeeName: string; everConnected: boolean; online: boolean }
    >();
    for (const w of poolState?.workers || []) {
      if (w.accountId) {
        workerMetaByAccId.set(w.accountId, {
          employeeName: w.employeeName || '',
          everConnected: Boolean(w.everConnected),
          online: Boolean(w.online && String(w.instanceId || '').startsWith('FF-')),
        });
      }
    }
    return {
      ...ffState,
      accounts: (dbAccounts || []).map((a: any) => {
        const wm = workerMetaByAccId.get(Number(a.id));
        return {
          id: Number(a.id),
          email: String(a.email || ''),
          employeeName: wm?.employeeName || '',
          everConnected: wm?.everConnected || false,
          online: wm?.online || false,
        };
      }),
    };
  });

  IPC.on('firefoxPoolUpdateSettings', async (patch) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.updateSettings(patch || {});
  });

  IPC.on('firefoxPoolAssignAccounts', async (payload) => {
    await musePoolManager.ensureStarted();
    const rawIds = Array.isArray(payload?.accountIds) ? payload.accountIds : [];
    const ids = Array.from(new Set(rawIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)));
    const poolState = await musePoolManager.getState({ includeAllAccounts: true }).catch(() => null);
    const workerByAccId = new Map<number, { employeeName?: string; email?: string }>();
    for (const w of poolState?.workers || []) {
      if (w.accountId) workerByAccId.set(w.accountId, { employeeName: w.employeeName, email: w.email });
    }
    const list: Array<{ accountId: number; email: string; preferredLabel?: string }> = [];
    for (const id of ids) {
      const fromWorker = workerByAccId.get(id);
      if (fromWorker?.email) {
        list.push({
          accountId: id,
          email: fromWorker.email,
          preferredLabel: fromWorker.employeeName || undefined,
        });
        continue;
      }
      const acc = await db.Account.getAccountById(id).catch(() => null);
      if (acc?.email) {
        list.push({ accountId: id, email: acc.email });
      }
    }
    return firefoxPoolManager.assignAccounts(
      list,
      payload?.targetInstanceId ? String(payload.targetInstanceId) : undefined,
      Array.isArray(payload?.targetInstanceIds) ? payload.targetInstanceIds.map(String) : undefined,
    );
  });

  IPC.on('firefoxPoolUnassignAccounts', async (accountIds) => {
    await musePoolManager.ensureStarted();
    const ids = Array.isArray(accountIds)
      ? accountIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    return firefoxPoolManager.unassignAccounts(ids);
  });

  IPC.on('firefoxPoolCreateInstance', async () => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.createInstance();
  });
  IPC.on('firefoxPoolRenameInstance', async (payload) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.renameInstance(String(payload?.instanceId || ''), String(payload?.name || ''));
  });
  IPC.on('firefoxPoolDeleteInstance', async (payload) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.deleteInstance(String(payload?.instanceId || ''), payload?.trashProfile === true);
  });

  IPC.on('firefoxPoolLaunchInstance', async (instanceId) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.launchInstance(String(instanceId || ''));
  });

  IPC.on('firefoxPoolCloseInstance', async (instanceId) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.closeInstance(String(instanceId || ''));
  });

  IPC.on('firefoxPoolOpenAccountTab', async (payload) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.openAccountTab(
      Number(payload?.accountId || 0),
      payload?.url || 'https://muse.ai/',
      payload?.active !== false,
      payload?.focusWindow !== false,
      Boolean(payload?.reuseOnlySameHost),
    );
  });

  IPC.on('firefoxPoolOpenLoginHelper', async (payload) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.openAccountLoginHelper(
      Number(payload?.accountId || 0),
      payload?.url || 'https://accounts.google.com/ServiceLogin?hl=zh-CN',
      payload?.focusWindow !== false,
    );
  });

  IPC.on('firefoxPoolSyncMuseLogin', async (payload) => {
    await musePoolManager.ensureStarted();
    return syncFirefoxMuseLoginFromChrome(Number(payload?.accountId || 0), {
      otpTimeoutSec: payload?.otpTimeoutSec,
      focusWindow: Boolean(payload?.focusWindow),
      closeTabAfterLogin: Boolean(payload?.closeTabAfterLogin),
    });
  });

  IPC.on('firefoxPoolCancelSyncMuseLogin', async (payload) => {
    const ids = Array.isArray(payload?.accountIds)
      ? payload.accountIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : undefined;
    return cancelFirefoxMuseSyncLogin(ids);
  });

  IPC.on('firefoxPoolCloseAccountTabs', async (accountIds) => {
    await musePoolManager.ensureStarted();
    const ids = Array.isArray(accountIds)
      ? accountIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const closed = await firefoxPoolManager.closeAccountTabs(ids);
    return { closed };
  });

  IPC.on('firefoxPoolStartBatchSignup', async (config) => {
    await musePoolManager.ensureStarted();
    return firefoxBatchSignupRunner.start(config || {});
  });

  IPC.on('firefoxPoolStopBatchSignup', async () => {
    return firefoxBatchSignupRunner.stop();
  });

  IPC.on('firefoxPoolGetBatchSignupState', async () => {
    return firefoxBatchSignupRunner.getState();
  });

  IPC.on('firefoxPoolRecoverSignupContainers', async (payload) => {
    await musePoolManager.ensureStarted();
    return firefoxBatchSignupRunner.recoverOrphanContainers(payload || {});
  });

  IPC.on('firefoxPoolPruneInstance', async (instanceId) => {
    await musePoolManager.ensureStarted();
    return firefoxPoolManager.pruneInstanceInvalidContainers(String(instanceId || ''));
  });

  IPC.on('firefoxPoolBatchItemAction', async (payload) => {
    await musePoolManager.ensureStarted();
    return firefoxBatchSignupRunner.performItemAction({
      index: Number(payload?.index) || 0,
      action: payload?.action || 'focus_muse',
    });
  });

  IPC.on('firefoxPoolImportExternalMuse', async () => {
    await musePoolManager.ensureStarted();
    const res = await firefoxPoolManager.importExternalFirefoxMuse();
    if (res.imported > 0) {
      try {
        IPC.send('accountDataChange');
      } catch {}
    }
    return res;
  });

  IPC.on('firefoxPoolRedeemUnredeemed', async (payload) => {
    await musePoolManager.ensureStarted();
    return firefoxBatchSignupRunner.redeemUnredeemedBoundAccounts(payload || {});
  });

  // 24-授权处理总表精准自动授权监控 IPC
  IPC.on('authSheetGetState', async () => {
    return authSheetMonitor.getState();
  });

  IPC.on('authSheetUpdateConfig', async (patch) => {
    return authSheetMonitor.updateConfig(patch || {});
  });

  IPC.on('authSheetScanNow', async (payload) => {
    return authSheetMonitor.scanNow({
      executePending: payload?.executePending,
    });
  });

  IPC.on('authSheetSelectTaskFilter', async (payload) => {
    return authSheetMonitor.selectTaskFilter({
      tab: payload?.tab,
      batch: payload?.batch,
    });
  });

  IPC.on('authSheetTriggerRow', async (payload) => {
    return authSheetMonitor.triggerRow(
      String(payload?.rowKey || ''),
      payload?.force !== false,
    );
  });

  IPC.on('authSheetMarkRowManual', async (payload) => {
    return authSheetMonitor.markRowManualHandled(String(payload?.rowKey || ''));
  });

  IPC.on('authSheetMarkReportsRead', async (payload) => {
    return authSheetMonitor.markReportsRead(
      payload?.reportKey ? String(payload.reportKey) : undefined,
    );
  });

  IPC.on('authSheetClearLogs', async () => {
    return authSheetMonitor.clearLogs();
  });

  // 桌面宠物悬浮提醒窗 IPC
  IPC.on('petGetState', async () => {
    return getPetState();
  });

  IPC.on('petOpen', async () => {
    return openPetWindow();
  });

  IPC.on('petClose', async () => {
    return closePetWindow();
  });

  IPC.on('petToggle', async () => {
    return togglePetWindow();
  });

  IPC.on('petDismissBubble', async () => {
    return dismissDesktopPetBubble();
  });

  IPC.on('petShowBubble', async () => {
    return showDesktopPetBubble();
  });

  IPC.on('petUpdateSettings', async (patch) => {
    return updateDesktopPetSettings(patch || {});
  });

  IPC.on('petAckAlerts', async (alertId) => {
    return ackDesktopPetAlerts(alertId ? String(alertId) : undefined);
  });

  IPC.on('petTestAlert', async () => {
    return triggerPetTestAlert();
  });

  IPC.on('petOpenMainConsole', async (payload) => {
    const { restoreOrCreateWindow } = await import('@main/mainWindow');
    await restoreOrCreateWindow();
    if (payload?.openAuthModal) {
      setTimeout(() => {
        try {
          IPC.send('openAuthSheetModalFromPet');
        } catch {}
      }, 160);
    }
    return { ok: true };
  });
}
