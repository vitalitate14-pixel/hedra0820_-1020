import { shell } from 'electron';
import { IPCMain } from '@main/IPC/IPCMain';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { musePoolManager } from '@main/musePool/manager';

/** Muse 多窗口员工群控 IPC —— 纯新增模块，绝不修改任何原有逻辑 */
export function MusePoolHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
  IPC.on('musePoolGetState', async () => {
    await musePoolManager.ensureStarted();
    return musePoolManager.getState();
  });

  IPC.on('musePoolRefresh', async () => {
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

  IPC.on('musePoolForgetWorker', async (key) => {
    return musePoolManager.forgetRememberedWorker(String(key || ''));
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

  IPC.on('musePoolGetTaskHistory', async (key) => {
    return musePoolManager.getTaskHistory(String(key || ''));
  });

  IPC.on('musePoolResendTasks', async (payload) => {
    return musePoolManager.resendTasks({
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
}
