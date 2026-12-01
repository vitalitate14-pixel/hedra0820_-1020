/**
 * AI 操作接口扩展：覆盖 Muse 群控全部剩余操作 + 火狐容器管理全部操作
 */
import { db } from '@main/db/DBServer';
import { firefoxBatchSignupRunner } from '@main/firefoxPool/batchSignup';
import { firefoxPoolManager } from '@main/firefoxPool/manager';
import {
  cancelFirefoxGoogleLogin,
  cancelFirefoxMuseSyncLogin,
  checkFirefoxGoogleLogin,
  detectMuseStageInTab,
  loginFirefoxGoogleAccount,
  syncFirefoxMuseLoginFromChrome,
} from '@main/firefoxPool/taskRunner';
import { musePoolManager } from '@main/musePool/manager';
import type { MuseWorkerCard } from '@main/musePool/types';

export interface AiApiSharedCtx {
  loadWorkers: (includeArchived?: boolean) => Promise<{ st: any; workers: MuseWorkerCard[]; groupName: (id: string) => string }>;
  filterWorkers: (workers: MuseWorkerCard[], groupName: (id: string) => string, q: any) => MuseWorkerCard[];
  resolveKeys: (body: any, opts?: { includeArchived?: boolean; online?: boolean }) => Promise<{ keys: string[]; emps: string[]; workers: MuseWorkerCard[] }>;
  startBgJob: (kind: string, fn: () => Promise<any>) => { id: string };
}

async function resolveFirefoxAccountIds(body: any, workers: MuseWorkerCard[]): Promise<number[]> {
  const out = new Set<number>();
  if (Array.isArray(body?.accountIds)) {
    for (const n of body.accountIds.map(Number)) {
      if (Number.isInteger(n) && n > 0) out.add(n);
    }
  }
  if (body?.accountId != null) {
    const n = Number(body.accountId);
    if (Number.isInteger(n) && n > 0) out.add(n);
  }
  for (const w of workers) {
    const id = w.accountId ?? (w.key.startsWith('acc:') ? Number(w.key.slice(4)) : 0);
    if (Number.isInteger(id) && id > 0) out.add(id);
  }
  const rawEmails: string[] = [];
  if (Array.isArray(body?.emails)) {
    for (const e of body.emails) {
      const s = String(e || '').trim().toLowerCase();
      if (s) rawEmails.push(s);
    }
  }
  if (body?.email) {
    const s = String(body.email).trim().toLowerCase();
    if (s) rawEmails.push(s);
  }
  if (rawEmails.length > 0) {
    const emailSet = new Set(rawEmails);
    const all = await db.Account.getAllAccounts().catch(() => []);
    for (const a of all) {
      if (emailSet.has(String(a.email || '').trim().toLowerCase()) && Number.isInteger(Number(a.id))) {
        out.add(Number(a.id));
      }
    }
  }
  return Array.from(out);
}

export function createExtraHandlers(ctx: AiApiSharedCtx): Record<string, (body: any) => Promise<any>> {
  return {
    /** 单个/批量窗口控制：刷新、聚焦前台、停止生成、处理待核实工号 */
    async worker_control(body) {
      const action = String(body?.action || '');
      if (action === 'cancel_batch_job') {
        return musePoolManager.cancelBatchJob(body?.groupId ? String(body.groupId) : undefined);
      }
      const { keys, emps } = await ctx.resolveKeys(body);
      if (action === 'reload') {
        const res = await musePoolManager.reloadWorkersPages(keys);
        return { action, total: keys.length, employees: emps, ...res };
      }
      if (action === 'focus') {
        await musePoolManager.focusBrowserWindow(keys[0]);
        return { action, employee: emps[0], key: keys[0], ok: true };
      }
      if (action === 'stop_tasks') {
        const res = await musePoolManager.stopTasks(keys);
        return { action, total: keys.length, employees: emps, res };
      }
      if (action === 'resolve_pending_verify') {
        const decision = body?.decision === 'confirm_lock' ? 'confirm_lock' : 'release';
        const res = await musePoolManager.resolvePendingVerify(keys[0], decision);
        return { action, employee: emps[0], decision, res };
      }
      throw new Error('未知 action，支持：reload / focus / stop_tasks / resolve_pending_verify / cancel_batch_job');
    },

    /** 账号与分组管理：查分组、改工号、分分组、改软件分类、归档/恢复、新建/改名/删分组、移除成员 */
    async manage_workers(body) {
      const action = String(body?.action || '');
      if (action === 'list_groups') {
        const st = await musePoolManager.getState({ includeAllAccounts: true });
        return {
          groups: st.groups,
          softwareGroups: st.softwareGroups,
          softwareCategoryStats: st.softwareCategoryStats,
          quickTemplates: st.quickTemplates,
        };
      }
      if (action === 'save_group') {
        return musePoolManager.saveGroup({
          id: body?.groupId ? String(body.groupId) : undefined,
          name: String(body?.name || ''),
        });
      }
      if (action === 'delete_group') {
        if (body?.confirm !== true) throw new Error('删除分组需要传入 confirm: true 确认');
        return musePoolManager.deleteGroup(String(body?.groupId || ''));
      }
      if (action === 'save_templates') {
        if (!Array.isArray(body?.templates)) throw new Error('请传入 templates 数组');
        return musePoolManager.saveQuickTemplates(body.templates.map(String));
      }
      if (action === 'update_settings') {
        return musePoolManager.updateSettings(body?.patch || {});
      }

      const includeArchived = action === 'set_archive' && !body?.kind;
      const { keys, emps } = await ctx.resolveKeys(body, { includeArchived });

      if (action === 'set_employee') {
        if (keys.length !== 1) throw new Error('修改工号一次只能指定 1 个账号');
        await musePoolManager.setEmployeeName(keys[0], String(body?.employeeName || ''));
        return { ok: true, key: keys[0], employeeName: String(body?.employeeName || '') };
      }
      if (action === 'assign_group') {
        let groupId = String(body?.groupId || '');
        if (!groupId && body?.groupName) {
          const st = await musePoolManager.getState();
          const hit = st.groups.find((g) => g.name === body.groupName || g.name.includes(String(body.groupName)));
          if (!hit) throw new Error(`找不到分组「${body.groupName}」`);
          groupId = hit.id;
        }
        await musePoolManager.assignWorkersGroup(keys, groupId);
        return { ok: true, count: keys.length, groupId, employees: emps };
      }
      if (action === 'update_software_group') {
        const mode = body?.mode === 'toggle' ? 'toggle' : body?.mode === 'clear' ? 'clear' : 'replace';
        return musePoolManager.updateWorkersSoftwareGroup({
          keys,
          groupName: body?.softwareGroup ? String(body.softwareGroup) : undefined,
          mode,
          createIfMissing: Boolean(body?.createIfMissing),
        });
      }
      if (action === 'set_archive') {
        const rawKind = body?.kind;
        const kind = rawKind === 'waste' || rawKind === 'taken_over' || rawKind === 'suspended' ? rawKind : null;
        if (kind && body?.confirm !== true) throw new Error('归档账号需要传入 confirm: true 确认');
        await musePoolManager.setWorkersArchiveStatus({
          keys,
          kind,
          note: body?.note ? String(body.note) : undefined,
          syncSoftwareGroup: body?.syncSoftwareGroup ? String(body.syncSoftwareGroup) : undefined,
          closeBrowsers: body?.closeBrowsers !== false,
        });
        return { ok: true, count: keys.length, kind, employees: emps };
      }
      if (action === 'remove_members') {
        if (body?.confirm !== true) throw new Error('移除成员需要传入 confirm: true 确认');
        const mode = body?.mode === 'group_only' ? 'group_only' : 'forget_member';
        return musePoolManager.removeMembers(keys, mode, {
          releaseEmployeeId: Boolean(body?.releaseEmployeeIds),
        });
      }
      throw new Error('未知 action，支持：list_groups / save_group / delete_group / set_employee / assign_group / update_software_group / set_archive / remove_members / save_templates / update_settings');
    },

    /** 自动化：值班轮巡、定时任务、自动分配工号、表格核对、滑窗群发默认配置 */
    async automation(body) {
      const action = String(body?.action || '');
      if (action === 'status') {
        const st = await musePoolManager.getState();
        return {
          batchSendConfig: st.batchSendConfig,
          batchSendJob: st.batchSendJob,
          patrolConfig: st.patrolConfig,
          patrolJob: st.patrolJob,
          autoAssignConfig: st.autoAssignConfig,
          autoAssignJob: st.autoAssignJob,
          scheduledTasks: st.scheduledTasks,
        };
      }
      if (action === 'batch_send_config') {
        if (body?.patch) return (await musePoolManager.updateBatchSendConfig(body.patch)).batchSendConfig;
        return (await musePoolManager.getState()).batchSendConfig;
      }
      if (action === 'patrol_config') {
        return (await musePoolManager.updatePatrolConfig(body?.patch || {})).patrolConfig;
      }
      if (action === 'patrol_start') {
        const { keys } = await ctx.resolveKeys(body);
        return musePoolManager.startPatrol({ targetKeys: keys, config: body?.config });
      }
      if (action === 'patrol_control') {
        const act = body?.control === 'pause' || body?.control === 'resume' || body?.control === 'next_wave_now' ? body.control : 'stop';
        return musePoolManager.controlPatrol({ action: act, closeCurrentWave: Boolean(body?.closeCurrentWave) });
      }
      if (action === 'schedule_save') {
        return musePoolManager.saveScheduledTask(body?.task || {});
      }
      if (action === 'schedule_toggle') {
        return musePoolManager.toggleScheduledTask(String(body?.id || ''), Boolean(body?.enabled));
      }
      if (action === 'schedule_run_now') {
        return musePoolManager.runScheduledTaskNow(String(body?.id || ''));
      }
      if (action === 'schedule_delete') {
        if (body?.confirm !== true) throw new Error('删除定时任务需要传入 confirm: true');
        return musePoolManager.deleteScheduledTask(String(body?.id || ''));
      }
      if (action === 'preview_sheet_sync') {
        return musePoolManager.previewSheetSync(body?.sheetUrl ? String(body.sheetUrl) : undefined);
      }
      if (action === 'auto_assign_config') {
        return (await musePoolManager.updateAutoAssignConfig(body?.patch || {})).autoAssignConfig;
      }
      if (action === 'auto_assign_start') {
        const { keys } = await ctx.resolveKeys(body);
        return musePoolManager.startAutoAssign(keys, body?.config);
      }
      if (action === 'auto_assign_stop') {
        return musePoolManager.stopAutoAssign();
      }
      throw new Error('未知 action，支持：status / batch_send_config / patrol_config / patrol_start / patrol_control / schedule_save / schedule_toggle / schedule_run_now / schedule_delete / preview_sheet_sync / auto_assign_config / auto_assign_start / auto_assign_stop');
    },

    /** 火狐多容器引擎全套操作 */
    async firefox_pool(body) {
      await musePoolManager.ensureStarted();
      const action = String(body?.action || '');

      if (action === 'state') {
        const [ffState, poolState] = await Promise.all([
          firefoxPoolManager.getState(),
          musePoolManager.getState({ includeAllAccounts: true }).catch(() => null),
        ]);
        const empByAcc = new Map<number, string>();
        for (const w of poolState?.workers || []) {
          if (w.accountId && w.employeeName) empByAcc.set(w.accountId, w.employeeName);
        }
        const filterInst = body?.instanceId ? String(body.instanceId).trim() : '';
        const filterKw = body?.search ? String(body.search).trim().toLowerCase() : '';
        const instances = filterInst
          ? (ffState.instances || []).filter((i: any) => i.id === filterInst || String(i.name || '').includes(filterInst))
          : ffState.instances || [];
        let bindingsList = Object.values(ffState.bindings || {}).map((b: any) => ({
          accountId: b.accountId,
          emp: empByAcc.get(b.accountId) || '',
          email: b.email,
          inst: b.ffInstanceId,
          container: b.containerName,
          museLogin: b.museLoginStatus || null,
          googleLogin: b.googleLoginStatus || null,
          googleLoggedInAt: b.googleLoggedInAt || null,
        }));
        if (filterInst) {
          const instIds = new Set(instances.map((i: any) => i.id));
          bindingsList = bindingsList.filter((b) => instIds.has(b.inst) || b.inst === filterInst);
        }
        if (filterKw) {
          bindingsList = bindingsList.filter(
            (b) =>
              String(b.accountId).includes(filterKw) ||
              String(b.email || '').toLowerCase().includes(filterKw) ||
              String(b.emp || '').toLowerCase().includes(filterKw) ||
              String(b.container || '').toLowerCase().includes(filterKw),
          );
        }
        return {
          settings: ffState.settings,
          resolvedExecutablePath: ffState.resolvedExecutablePath,
          executableExists: ffState.executableExists,
          editionWarning: ffState.editionWarning || null,
          instances,
          bindingsCount: Object.keys(ffState.bindings || {}).length,
          filteredBindingsCount: bindingsList.length,
          bindingsSummary: bindingsList.slice(0, 300),
        };
      }
      if (action === 'update_settings') {
        return firefoxPoolManager.updateSettings(body?.patch || {});
      }
      if (action === 'create_instance') {
        return firefoxPoolManager.createInstance();
      }
      if (action === 'rename_instance') {
        return firefoxPoolManager.renameInstance(String(body?.instanceId || ''), String(body?.name || ''));
      }
      if (action === 'delete_instance') {
        if (body?.confirm !== true) throw new Error('删除火狐实例需要传入 confirm: true');
        return firefoxPoolManager.deleteInstance(String(body?.instanceId || ''), Boolean(body?.trashProfile));
      }
      if (action === 'launch_instance') {
        return firefoxPoolManager.launchInstance(String(body?.instanceId || ''));
      }
      if (action === 'close_instance') {
        return firefoxPoolManager.closeInstance(String(body?.instanceId || ''));
      }
      if (action === 'prune_instance') {
        return firefoxPoolManager.pruneInstanceInvalidContainers(String(body?.instanceId || ''));
      }
      if (action === 'import_external') {
        return firefoxPoolManager.importExternalFirefoxMuse();
      }

      if (action === 'assign_accounts') {
        const { workers } = body?.employees || body?.group ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = await resolveFirefoxAccountIds(body, workers);
        if (!ids.length) throw new Error('请指定要分配的账号（employees / accountIds / emails）');
        const list: Array<{ accountId: number; email: string; preferredLabel?: string }> = [];
        for (const id of ids) {
          const w = workers.find((x) => x.accountId === id);
          if (w?.email) list.push({ accountId: id, email: w.email, preferredLabel: w.employeeName || undefined });
          else {
            const acc = await db.Account.getAccountById(id).catch(() => null);
            if (acc?.email) list.push({ accountId: id, email: acc.email });
          }
        }
        return firefoxPoolManager.assignAccounts(
          list,
          body?.targetInstanceId ? String(body.targetInstanceId) : undefined,
          Array.isArray(body?.targetInstanceIds) ? body.targetInstanceIds.map(String) : undefined,
        );
      }
      if (action === 'unassign_accounts') {
        if (body?.confirm !== true) throw new Error('取消分配容器需要传入 confirm: true');
        const { workers } = body?.employees || body?.group ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = await resolveFirefoxAccountIds(body, workers);
        return firefoxPoolManager.unassignAccounts(ids);
      }
      if (action === 'open_tab' || action === 'open_login_helper') {
        const { workers } = body?.employees ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = await resolveFirefoxAccountIds(body, workers);
        if (!ids.length) throw new Error('请指定账号（employees / accountId / accountIds / email / emails）');
        if (action === 'open_login_helper') {
          return firefoxPoolManager.openAccountLoginHelper(
            ids[0],
            body?.url ? String(body.url) : 'https://accounts.google.com/ServiceLogin?hl=zh-CN',
            body?.focusWindow !== false,
          );
        }
        return firefoxPoolManager.openAccountTab(
          ids[0],
          body?.url ? String(body.url) : 'https://muse.ai/',
          body?.active !== false,
          body?.focusWindow !== false,
          Boolean(body?.reuseOnlySameHost),
        );
      }
      if (action === 'close_tabs') {
        const { workers } = body?.employees || body?.group ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = await resolveFirefoxAccountIds(body, workers);
        return { closed: await firefoxPoolManager.closeAccountTabs(ids) };
      }
      if (action === 'check_login') {
        const { workers } = body?.employees || body?.group ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = (await resolveFirefoxAccountIds(body, workers)).slice(0, 20);
        if (!ids.length) throw new Error('请指定要检测登录态的账号');
        const job = ctx.startBgJob('ff_check_login', async () => {
          const results: any[] = [];
          for (const id of ids) {
            try {
              const opened = await firefoxPoolManager.openAccountTab(id, 'https://muse.ai/', true, false, true);
              if (!opened.ok || !opened.tabId || !opened.ffInstanceId) throw new Error(opened.error || '无法打开');
              const deadline = Date.now() + 25_000;
              let status: 'logged_in' | 'login_required' | 'unknown' = 'unknown';
              while (Date.now() < deadline) {
                const st = await detectMuseStageInTab(opened.ffInstanceId, opened.tabId);
                if (st === 'chat') { status = 'logged_in'; break; }
                if (['otp', 'email', 'saved_login', 'checkpoint'].includes(st)) { status = 'login_required'; break; }
                await new Promise((r) => setTimeout(r, 1000));
              }
              firefoxPoolManager.setAccountLoginCheck(id, status);
              results.push({ accountId: id, status });
            } catch (e: any) {
              results.push({ accountId: id, status: 'unknown', error: String(e?.message || e) });
            }
          }
          return { total: ids.length, results };
        });
        return { jobId: job.id, total: ids.length, tip: '正在后台检测 Muse 登录态，用 hedra_job 查看结果。' };
      }
      if (action === 'check_google_login') {
        const { workers } = body?.employees || body?.group ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = (await resolveFirefoxAccountIds(body, workers)).slice(0, 20);
        if (!ids.length) throw new Error('请指定要检测 Google 登录态的账号');
        const job = ctx.startBgJob('ff_check_google_login', async () => {
          const results: any[] = [];
          for (const id of ids) {
            try {
              const r = await checkFirefoxGoogleLogin(id);
              results.push({ accountId: id, ...r });
            } catch (e: any) {
              results.push({ accountId: id, status: 'unknown', error: String(e?.message || e) });
            }
          }
          return { total: ids.length, results };
        });
        return { jobId: job.id, total: ids.length, tip: '正在后台检测火狐容器 Google 登录态，用 hedra_job 查看结果。' };
      }
      if (action === 'login_google') {
        const { workers } = body?.employees || body?.group ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = (await resolveFirefoxAccountIds(body, workers)).slice(0, 10);
        if (!ids.length) throw new Error('请指定要登录 Google 的账号');
        const job = ctx.startBgJob('ff_login_google', async () => {
          const out: any[] = [];
          for (const id of ids) {
            out.push({
              accountId: id,
              ...(await loginFirefoxGoogleAccount(id, {
                focusWindow: Boolean(body?.focusWindow),
                closeTabAfterLogin: Boolean(body?.closeTabAfterLogin),
                timeoutSec: body?.timeoutSec != null ? Number(body.timeoutSec) : undefined,
              })),
            });
          }
          return out;
        });
        return { jobId: job.id, total: ids.length, tip: '正在火狐容器后台自动登录 Google，用 hedra_job 查看结果。' };
      }
      if (action === 'cancel_login_google') {
        const { workers } = body?.employees || body?.group ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = await resolveFirefoxAccountIds(body, workers);
        return cancelFirefoxGoogleLogin(ids.length ? ids : undefined);
      }
      if (action === 'sync_muse_login') {
        const { workers } = body?.employees ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = await resolveFirefoxAccountIds(body, workers);
        if (!ids.length) throw new Error('请指定账号');
        const job = ctx.startBgJob('ff_sync_muse_login', async () => {
          const out: any[] = [];
          for (const id of ids.slice(0, 10)) {
            out.push({
              accountId: id,
              ...(await syncFirefoxMuseLoginFromChrome(id, {
                otpTimeoutSec: body?.otpTimeoutSec,
                focusWindow: Boolean(body?.focusWindow),
                closeTabAfterLogin: Boolean(body?.closeTabAfterLogin),
              })),
            });
          }
          return out;
        });
        return { jobId: job.id, total: Math.min(10, ids.length) };
      }
      if (action === 'cancel_sync_muse_login') {
        const { workers } = body?.employees ? await ctx.resolveKeys(body) : { workers: [] };
        const ids = await resolveFirefoxAccountIds(body, workers);
        return cancelFirefoxMuseSyncLogin(ids.length ? ids : undefined);
      }
      if (action === 'batch_signup_state') {
        return firefoxBatchSignupRunner.getState();
      }
      if (action === 'batch_signup_start') {
        if (body?.confirm !== true) throw new Error('启动批量注册需要传入 confirm: true');
        return firefoxBatchSignupRunner.start(body?.config || {});
      }
      if (action === 'batch_signup_stop') {
        return firefoxBatchSignupRunner.stop();
      }
      if (action === 'recover_signup_containers') {
        return firefoxBatchSignupRunner.recoverOrphanContainers(body || {});
      }
      if (action === 'redeem_unredeemed') {
        return firefoxBatchSignupRunner.redeemUnredeemedBoundAccounts(body || {});
      }

      throw new Error('未知 firefox_pool action');
    },
  };
}
