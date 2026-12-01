import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, shell } from 'electron';
import sqlite3 from 'sqlite3';
import totp from 'totp-generator';
import { db } from '@main/db/DBServer';
import { runBrowserWindowNative } from '@main/helpers/browserWindowNative';
import type { MusePluginClient, MusePluginServer } from '@main/musePool/pluginServer';
import { MUSE_PLUGIN_PORT } from '@main/musePool/pluginServer';
import {
  ensureFirefoxExtensionInstalled,
  getFirefoxProfilesRoot,
  inspectFirefoxExecutable,
  killMarionetteProcessesForProfile,
  launchFirefoxProcess,
  listRunningFirefoxProfiles,
  normalizeProfilePath,
  resolveFirefoxExecutable,
  resolveFirefoxExtensionDir,
} from './instanceManager';
import { FirefoxPoolStore, sanitizeFirefoxPoolSettings } from './store';
import type {
  FirefoxAccountBinding,
  FirefoxInstanceInfo,
  FirefoxInstanceRecord,
  FirefoxLiveContainerInfo,
  FirefoxLiveTabInfo,
  FirefoxPoolSettings,
  FirefoxPoolState,
} from './types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface CachedMiniFrame {
  seq: number;
  at: number;
  data: string;
  deviceWidth: number;
  deviceHeight: number;
  url: string;
  title: string;
}

export class FirefoxPoolManager {
  private store = new FirefoxPoolStore();
  private server: MusePluginServer | null = null;
  private onChanged: (() => void) | null = null;

  private controllerClientIdByInst = new Map<string, string>();
  private flowCapableByInst = new Map<string, boolean>();
  private liveContainersByInst = new Map<string, FirefoxLiveContainerInfo[]>();
  private liveTabsByInst = new Map<string, FirefoxLiveTabInfo[]>();
  private lastKnownPidByInst = new Map<string, number>();
  private launchingLocks = new Map<string, Promise<string>>();
  private flowUpgradeLocks = new Map<string, Promise<string>>();
  private flowRpcListeners = new Map<string, Set<(ev: any) => void>>();
  private flowDownloadListeners = new Set<(ev: any) => void>();
  private miniFrameCacheByAcc = new Map<number, CachedMiniFrame>();
  private miniCaptureInFlightByAcc = new Map<number, Promise<CachedMiniFrame | null>>();
  private initialized = false;
  private storeLoaded = false;

  private ensureStoreLoaded() {
    if (!this.storeLoaded) {
      this.storeLoaded = true;
      this.store.load();
    }
  }

  init(server: MusePluginServer, onChanged?: () => void) {
    if (this.initialized) return;
    this.initialized = true;
    this.server = server;
    this.onChanged = onChanged || null;
    this.ensureStoreLoaded();

    server.on('ff_controller_online', (client: MusePluginClient, rawData: any) => {
      this.handleControllerState(client, rawData, true);
    });
    server.on('ff_controller_state', (client: MusePluginClient, rawData: any) => {
      this.handleControllerState(client, rawData, false);
    });
    server.on('ff_request_totp', (client: MusePluginClient, msg: any) => {
      void this.handleRequestTotp(client, msg);
    });
    server.on('ff_resolve_container_account', (client: MusePluginClient, msg: any) => {
      this.handleResolveContainerAccount(client, msg);
    });
    const dispatchFlowRpc = (client: MusePluginClient, msg: any) => {
      const instId = String(msg?.ffInstanceId || client.ffInstanceId || '').trim();
      const tabId = Number(msg?.tabId);
      if (!instId || !Number.isFinite(tabId)) return;
      const key = `${instId}:${tabId}`;
      const set = this.flowRpcListeners.get(key);
      if (!set) return;
      for (const fn of [...set]) {
        try { fn(msg); } catch {}
      }
    };
    server.on('flow_rpc_start', dispatchFlowRpc);
    server.on('flow_rpc_done', dispatchFlowRpc);
    server.on('flow_rpc_error', dispatchFlowRpc);
    server.on('flow_download_done', (client: MusePluginClient, msg: any) => {
      const instId = String(msg?.ffInstanceId || client.ffInstanceId || '').trim();
      const ev = { ...msg, ffInstanceId: instId, ts: Date.now() };
      for (const fn of [...this.flowDownloadListeners]) {
        try { fn(ev); } catch {}
      }
    });
    server.on('disconnect', (client: MusePluginClient) => {
      if (client.clientRole === 'firefox_controller' && client.ffInstanceId) {
        const curId = this.controllerClientIdByInst.get(client.ffInstanceId);
        if (curId === client.id) {
          this.controllerClientIdByInst.delete(client.ffInstanceId);
          this.flowCapableByInst.delete(client.ffInstanceId);
          this.liveTabsByInst.delete(client.ffInstanceId);
          this.onChanged?.();
        }
      }
    });
  }

  private async handleRequestTotp(client: MusePluginClient, msg: any) {
    const respId = String(msg?.ff_req_id || '');
    if (!respId || !this.server) return;
    const accId = Number(msg?.accountId) || 0;
    try {
      const acc = accId > 0 ? await db.Account.getAccountById(accId) : null;
      const rawSecret = String(acc?.twoFactorCode || '')
        .replace(/[\s\-\u200B-\u200D\uFEFF]+/g, '')
        .toUpperCase();
      if (!rawSecret) {
        this.server.sendRaw(client, { ff_resp_id: respId, ok: false, error: '该账号未配置 2FA 密钥' });
        return;
      }
      const code = String(totp(rawSecret) || '').replace(/\D/g, '').padStart(6, '0');
      this.server.sendRaw(client, { ff_resp_id: respId, ok: true, code });
    } catch (e: any) {
      this.server.sendRaw(client, {
        ff_resp_id: respId,
        ok: false,
        error: String(e?.message || '生成 2FA 验证码失败'),
      });
    }
  }

  private handleResolveContainerAccount(client: MusePluginClient, msg: any) {
    const respId = String(msg?.ff_req_id || '');
    if (!respId || !this.server) return;
    const instId = String(msg?.ffInstanceId || client.ffInstanceId || '').trim();
    const cookieStoreId = String(msg?.cookieStoreId || '').trim();
    const containerName = String(msg?.containerName || '').trim();
    this.ensureStoreLoaded();

    let hit: FirefoxAccountBinding | undefined;
    for (const b of Object.values(this.store.state.bindings)) {
      if (instId && b.ffInstanceId !== instId) continue;
      if (cookieStoreId && b.cookieStoreId && b.cookieStoreId === cookieStoreId) {
        hit = b;
        break;
      }
      if (containerName && b.containerName === containerName) {
        hit = b;
        break;
      }
    }

    if (hit) {
      this.server.sendRaw(client, {
        ff_resp_id: respId,
        ok: true,
        accountId: hit.accountId,
        email: hit.email,
        containerName: hit.containerName,
      });
    } else {
      this.server.sendRaw(client, { ff_resp_id: respId, ok: false });
    }
  }

  private applyResolvedStoreMap(instId: string, resolvedStoreMap?: Record<string, string>) {
    if (!resolvedStoreMap || typeof resolvedStoreMap !== 'object') return;
    let changed = false;
    for (const b of Object.values(this.store.state.bindings)) {
      if (b.ffInstanceId !== instId) continue;
      const resolved = resolvedStoreMap[b.containerName];
      if (resolved && b.cookieStoreId !== resolved) {
        b.cookieStoreId = String(resolved);
        changed = true;
      }
    }
    if (changed) {
      this.store.save();
    }
  }

  private handleControllerState(client: MusePluginClient, rawData: any, isOnline: boolean) {
    const instId = String(rawData?.ffInstanceId || client.ffInstanceId || '').trim();
    if (!instId) return;

    this.controllerClientIdByInst.set(instId, client.id);
    this.flowCapableByInst.set(
      instId,
      Boolean(rawData?.capabilities?.flow && rawData?.capabilities?.flowHook && Number(rawData?.capabilities?.flowHookVersion || 0) >= 4),
    );

    const containers: FirefoxLiveContainerInfo[] = Array.isArray(rawData?.containers)
      ? rawData.containers.map((c: any) => ({
          cookieStoreId: String(c?.cookieStoreId || ''),
          name: String(c?.name || ''),
          color: c?.color ? String(c.color) : undefined,
          icon: c?.icon ? String(c.icon) : undefined,
          hasMuseSession: typeof c?.hasMuseSession === 'boolean' ? c.hasMuseSession : undefined,
          hasGoogleSession: typeof c?.hasGoogleSession === 'boolean' ? c.hasGoogleSession : undefined,
        }))
      : [];
    const tabs: FirefoxLiveTabInfo[] = Array.isArray(rawData?.tabs)
      ? rawData.tabs.map((t: any) => ({
          tabId: Number(t?.tabId) || 0,
          windowId: Number(t?.windowId) || 0,
          cookieStoreId: String(t?.cookieStoreId || ''),
          containerName: String(t?.containerName || ''),
          url: String(t?.url || ''),
          title: String(t?.title || ''),
          active: Boolean(t?.active),
          discarded: Boolean(t?.discarded),
        }))
      : [];

    this.liveContainersByInst.set(instId, containers);
    this.liveTabsByInst.set(instId, tabs);

    // 同步已有容器名称到 cookieStoreId 及 Muse Cookie 登录态，防止重建重复容器或关页后丢失已登录状态
    let bindingUpdated = false;
    const byName = new Map(containers.map((c) => [c.name, c]));
    const byStore = new Map(containers.map((c) => [c.cookieStoreId, c]));
    for (const b of Object.values(this.store.state.bindings)) {
      if (b.ffInstanceId !== instId) continue;
      const cInfo = (b.cookieStoreId && byStore.get(b.cookieStoreId)) || byName.get(b.containerName);
      if (cInfo?.cookieStoreId && b.cookieStoreId !== cInfo.cookieStoreId) {
        b.cookieStoreId = cInfo.cookieStoreId;
        bindingUpdated = true;
      }
      const loginRequired = [...(this.server?.clients.values() || [])].some((tab) => tab.ffInstanceId === instId && tab.loginRequired && (tab.ffCookieStoreId === b.cookieStoreId || tab.ffContainerName === b.containerName));
      if (loginRequired && b.museSyncedAt) {
        b.museSyncedAt = undefined;
        b.museLoginStatus = 'login_required';
        b.museLoginCheckedAt = Date.now();
        bindingUpdated = true;
      } else if (!loginRequired && !b.museLoginStatus && cInfo?.hasMuseSession === true && !b.museSyncedAt) {
        b.museSyncedAt = Date.now();
        bindingUpdated = true;
      }
      // 同步火狐容器内 Google / Gmail 登录态（与 Muse 同步登录完全独立）
      if (!b.googleLoginStatus && cInfo?.hasGoogleSession === true && !b.googleLoggedInAt) {
        b.googleLoggedInAt = Date.now();
        bindingUpdated = true;
      }
      // museSyncedAt 是同步成功记录；一次空 Cookie 快照不能抹掉历史成功记录。
    }
    if (bindingUpdated) this.store.save();

    if (isOnline) {
      void listRunningFirefoxProfiles()
        .then((m) => {
          const inst = this.store.state.instances.find((it) => it.id === instId);
          if (!inst) return;
          const pid = m.get(normalizeProfilePath(inst.profileDir)) || m.get(inst.profileDir);
          if (pid) this.lastKnownPidByInst.set(instId, pid);
        })
        .catch(() => {});
      void this.syncContainersForInstance(instId).catch(() => {});
    }
    this.onChanged?.();
  }

  private ensureInstanceRecord(id?: string): FirefoxInstanceRecord {
    const list = this.store.state.instances;
    if (id) {
      const existing = list.find((it) => it.id === id);
      if (existing) return existing;
    }
    let idx = 1;
    while (list.some((it) => it.id === `ff-${idx}`) || existsSync(join(getFirefoxProfilesRoot(), `ff-${idx}`))) idx++;
    const nextId = id || `ff-${idx}`;
    const num = nextId.replace(/^ff-/, '');
    const rec: FirefoxInstanceRecord = {
      id: nextId,
      name: `Firefox ${num}`,
      profileDir: join(getFirefoxProfilesRoot(), nextId),
      createdAt: Date.now(),
    };
    list.push(rec);
    this.store.save();
    return rec;
  }

  getBinding(accountId: number): FirefoxAccountBinding | undefined {
    this.ensureStoreLoaded();
    return this.store.state.bindings[`acc:${accountId}`];
  }

  getAllBindings(): Record<string, FirefoxAccountBinding> {
    this.ensureStoreLoaded();
    return this.store.state.bindings;
  }

  isEngineEnabled(): boolean {
    this.ensureStoreLoaded();
    return Boolean(this.store.state.settings.enabled);
  }

  isFirefoxAccount(accountId?: number): boolean {
    if (accountId == null) return false;
    this.ensureStoreLoaded();
    if (!this.store.state.settings.enabled) return false;
    return Boolean(this.store.state.bindings[`acc:${accountId}`]);
  }

  hasAnyBindings(): boolean {
    this.ensureStoreLoaded();
    return Object.keys(this.store.state.bindings || {}).length > 0;
  }

  hasLiveTabForAccount(accountId?: number): boolean {
    if (accountId == null) return false;
    return Boolean(this.findLiveTabForAccount(accountId)?.tab);
  }

  findAccountIdByContainer(ffInstanceId?: string, cookieStoreId?: string, containerName?: string): number | undefined {
    if (!ffInstanceId) return undefined;
    for (const b of Object.values(this.store.state.bindings)) {
      if (b.ffInstanceId !== ffInstanceId) continue;
      if (cookieStoreId && b.cookieStoreId && b.cookieStoreId === cookieStoreId) return b.accountId;
      if (containerName && b.containerName === containerName) return b.accountId;
    }
    return undefined;
  }

  findLiveTabForAccount(accountId: number): {
    ffInstanceId: string;
    cookieStoreId?: string;
    containerName: string;
    tab?: FirefoxLiveTabInfo;
  } | null {
    const b = this.getBinding(accountId);
    if (!b) return null;
    const tabs = this.liveTabsByInst.get(b.ffInstanceId) || [];
    const matched = tabs.filter(
      (t) =>
        (b.cookieStoreId && t.cookieStoreId === b.cookieStoreId) ||
        (b.containerName && t.containerName === b.containerName),
    );
    const tab = matched.find((t) => /muse\.ai/i.test(t.url || '')) || matched[0];
    return {
      ffInstanceId: b.ffInstanceId,
      cookieStoreId: b.cookieStoreId || tab?.cookieStoreId,
      containerName: b.containerName,
      tab,
    };
  }

  private async resolveInstancePid(inst: FirefoxInstanceRecord): Promise<number | undefined> {
    const cached = this.lastKnownPidByInst.get(inst.id);
    if (cached && cached > 0) {
      try {
        process.kill(cached, 0);
        return cached;
      } catch {
        this.lastKnownPidByInst.delete(inst.id);
      }
    }
    const runningMap = await listRunningFirefoxProfiles();
    const pid = runningMap.get(normalizeProfilePath(inst.profileDir)) || runningMap.get(inst.profileDir);
    if (pid) this.lastKnownPidByInst.set(inst.id, pid);
    return pid;
  }

  private async activateOsFirefoxWindow(instId: string): Promise<void> {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return;
    const inst = this.store.state.instances.find((it) => it.id === instId);
    if (!inst) return;
    const pid = await this.resolveInstancePid(inst);
    if (pid) {
      await runBrowserWindowNative(['activate-app', String(pid)]).catch(() => {});
    }
  }

  async getState(): Promise<FirefoxPoolState> {
    const settings = this.store.state.settings;
    const resolvedExe = resolveFirefoxExecutable(settings.firefoxExecutablePath);
    const exeCheck = inspectFirefoxExecutable(resolvedExe);
    const runningMap = await listRunningFirefoxProfiles();
    const bindings = this.store.state.bindings;

    const assignedCountByInst = new Map<string, number>();
    for (const b of Object.values(bindings)) {
      assignedCountByInst.set(b.ffInstanceId, (assignedCountByInst.get(b.ffInstanceId) || 0) + 1);
    }

    const instances: FirefoxInstanceInfo[] = this.store.state.instances.map((inst) => {
      const controllerClientId = this.controllerClientIdByInst.get(inst.id);
      const controllerConnected = Boolean(
        controllerClientId && this.server?.clients.has(controllerClientId),
      );
      const pid = runningMap.get(normalizeProfilePath(inst.profileDir)) || runningMap.get(inst.profileDir);
      if (pid) this.lastKnownPidByInst.set(inst.id, pid);
      const tabs = this.liveTabsByInst.get(inst.id) || [];
      const containers = this.liveContainersByInst.get(inst.id) || [];
      const onlineTabCount = tabs.filter((t) => /muse\.ai/i.test(t.url)).length;
      return {
        id: inst.id,
        name: inst.name,
        profileDir: inst.profileDir,
        running: Boolean(pid || controllerConnected),
        pid,
        controllerConnected,
        controllerClientId: controllerConnected ? controllerClientId : undefined,
        assignedCount: assignedCountByInst.get(inst.id) || 0,
        onlineTabCount,
        containers,
        tabs,
      };
    });

    return {
      settings: { ...settings },
      resolvedExecutablePath: resolvedExe,
      executableExists: exeCheck.exists,
      editionWarning: exeCheck.warning,
      extensionDir: resolveFirefoxExtensionDir(),
      profilesRoot: getFirefoxProfilesRoot(),
      instances,
      bindings: { ...bindings },
    };
  }

  async updateSettings(patch: Partial<FirefoxPoolSettings>): Promise<FirefoxPoolState> {
    this.store.state.settings = sanitizeFirefoxPoolSettings({
      ...this.store.state.settings,
      ...patch,
    });
    this.store.save();
    this.onChanged?.();
    return this.getState();
  }

  private buildUniqueContainerName(
    instId: string,
    accountId: number,
    email: string,
    preferredLabel?: string,
  ): string {
    const used = new Set<string>();
    for (const b of Object.values(this.store.state.bindings)) {
      if (b.ffInstanceId === instId && b.accountId !== accountId) {
        used.add(b.containerName);
      }
    }
    const local = (email || '').split('@')[0] || `acc${accountId}`;
    const base = (preferredLabel || local || `账号${accountId}`).trim().slice(0, 28);
    if (!used.has(base)) return base;
    const withId = `${base}-${accountId}`.slice(0, 32);
    if (!used.has(withId)) return withId;
    return `acc-${accountId}`;
  }

  async assignAccounts(
    accounts: Array<{ accountId: number; email: string; preferredLabel?: string }>,
    targetInstanceId?: string,
    targetInstanceIds?: string[],
  ): Promise<{ assigned: number; state: FirefoxPoolState }> {
    const maxPerBrowser = this.store.state.settings.maxAccountsPerBrowser || 35;
    const targets = [...new Set(targetInstanceIds || (targetInstanceId ? [targetInstanceId] : []))];
    const planned = new Map<number, string>();
    if (targets.length) {
      for (const id of targets) {
        if (!this.store.state.instances.some((inst) => inst.id === id)) throw new Error(`实例 ${id} 不存在，请刷新后重新选择`);
      }
      const counts = new Map(targets.map((id) => [id, Object.values(this.store.state.bindings).filter((b) => b.ffInstanceId === id).length]));
      for (const item of accounts) {
        const existing = this.store.state.bindings[`acc:${item.accountId}`];
        if (existing && targets.includes(existing.ffInstanceId)) continue;
        if (planned.has(item.accountId)) continue;
        const available = targets.filter((id) => counts.get(id)! < maxPerBrowser).sort((a, b) => counts.get(a)! - counts.get(b)!);
        if (!available.length) throw new Error('所选实例容量不足，请增加目标实例或减少勾选账号；本次未分配');
        planned.set(item.accountId, available[0]);
        counts.set(available[0], counts.get(available[0])! + 1);
      }
    }
    if (this.store.state.instances.length === 0) {
      this.ensureInstanceRecord();
    }

    const countInInst = (instId: string) =>
      Object.values(this.store.state.bindings).filter((b) => b.ffInstanceId === instId).length;

    const touchedInsts = new Set<string>();
    let assigned = 0;

    for (const item of accounts) {
      if (!Number.isFinite(item.accountId)) continue;
      const key = `acc:${item.accountId}`;
      const existing = this.store.state.bindings[key];

      // 没传指定实例时，已分配过且有效就不强行迁移（保住已有容器里的登录态！）
      if (existing && (!targets.length || targets.includes(existing.ffInstanceId))) {
        if (!this.store.state.instances.some((i) => i.id === existing.ffInstanceId)) {
          this.ensureInstanceRecord(existing.ffInstanceId);
        }
        continue;
      }

      let chosenInstId = planned.get(item.accountId) || '';
      if (!chosenInstId) {
        const candidate = this.store.state.instances.find((inst) => countInInst(inst.id) < maxPerBrowser);
        if (candidate) {
          chosenInstId = candidate.id;
        } else {
          chosenInstId = this.ensureInstanceRecord().id;
        }
      } else {
        this.ensureInstanceRecord(chosenInstId);
      }

      const containerName =
        existing && existing.ffInstanceId === chosenInstId
          ? existing.containerName
          : this.buildUniqueContainerName(chosenInstId, item.accountId, item.email, item.preferredLabel);

      this.store.state.bindings[key] = {
        accountId: item.accountId,
        email: item.email,
        ffInstanceId: chosenInstId,
        containerName,
        cookieStoreId: existing && existing.ffInstanceId === chosenInstId ? existing.cookieStoreId : undefined,
        assignedAt: Date.now(),
      };
      touchedInsts.add(chosenInstId);
      assigned++;
    }

    if (assigned > 0) {
      this.store.save();
      for (const instId of touchedInsts) {
        void this.syncContainersForInstance(instId).catch(() => {});
      }
      this.onChanged?.();
    }
    return { assigned, state: await this.getState() };
  }

  async unassignAccounts(accountIds: number[]): Promise<FirefoxPoolState> {
    let changed = false;
    for (const id of accountIds) {
      const k = `acc:${id}`;
      if (this.store.state.bindings[k]) {
        delete this.store.state.bindings[k];
        this.miniFrameCacheByAcc.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.store.save();
      this.onChanged?.();
    }
    return this.getState();
  }

  private async syncContainersForInstance(instId: string): Promise<void> {
    if (!this.server) return;
    const ctrlId = this.controllerClientIdByInst.get(instId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return;

    const needed = Object.values(this.store.state.bindings)
      .filter((b) => b.ffInstanceId === instId)
      .map((b) => ({ name: b.containerName, email: b.email, accountId: b.accountId }));
    if (needed.length === 0) return;

    const res = await this.server
      .call(ctrlId, 'ff_sync_containers', { containers: needed }, 12_000)
      .catch(() => null);
    if (!res?.ok || !res?.containerMap) return;

    this.applyResolvedStoreMap(instId, res.containerMap);
  }

  async ensureInstanceReady(instId: string, opts?: { background?: boolean }): Promise<string> {
    const pending = this.launchingLocks.get(instId);
    if (pending) return pending;

    const task = (async () => {
      if (!this.server) throw new Error('Muse 通信服务尚未初始化');
      const inst = this.ensureInstanceRecord(instId);
      // 防止误连到扩展初始化阶段残留的无头 -marionette 进程（否则用户看不到任何浏览器窗口且处于 webdriver 模式）
      const killedZombie = await killMarionetteProcessesForProfile(inst.profileDir).catch(() => 0);
      if (killedZombie > 0) {
        this.controllerClientIdByInst.delete(instId);
        this.liveTabsByInst.delete(instId);
        await sleep(400);
      }

      const existingCtrl = this.controllerClientIdByInst.get(instId);
      if (existingCtrl && this.server.clients.has(existingCtrl)) {
        await this.syncContainersForInstance(instId).catch(() => {});
        return existingCtrl;
      }

      const exe = resolveFirefoxExecutable(this.store.state.settings.firefoxExecutablePath);
      if (!exe || !existsSync(exe)) {
        throw new Error(
          '未检测到 Firefox Developer Edition，请在火狐配置中指定可执行文件路径（建议先安装 Firefox Developer Edition）',
        );
      }

      const runningMap = await listRunningFirefoxProfiles();
      const runningPid =
        runningMap.get(normalizeProfilePath(inst.profileDir)) || runningMap.get(inst.profileDir);

      if (!runningPid) {
        const rootDir = getFirefoxProfilesRoot();
        if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true });
        await ensureFirefoxExtensionInstalled(exe, inst.profileDir, inst.id, MUSE_PLUGIN_PORT);
        const launchedPid = launchFirefoxProcess(exe, inst.profileDir, {
          background: Boolean(opts?.background),
        });
        if (launchedPid) {
          this.lastKnownPidByInst.set(inst.id, launchedPid);
        }
      } else {
        this.lastKnownPidByInst.set(inst.id, runningPid);
      }

      // 等待 Firefox 扩展控制器连上 :18198（首次冷启动多容器实例较慢，给足 45 秒）
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        const ctrl = this.controllerClientIdByInst.get(inst.id);
        if (ctrl && this.server.clients.has(ctrl)) {
          await this.syncContainersForInstance(inst.id).catch(() => {});
          return ctrl;
        }
        await sleep(300);
      }
      throw new Error(
        `启动 ${inst.name} 超时（扩展尚未连上 :${MUSE_PLUGIN_PORT}，请确认已使用 Firefox Developer Edition 开发版）`,
      );
    })();

    this.launchingLocks.set(instId, task);
    try {
      return await task;
    } finally {
      this.launchingLocks.delete(instId);
    }
  }

  async deleteInstance(instanceId: string, trashProfile = false): Promise<FirefoxPoolState> {
    this.ensureStoreLoaded();
    const inst = this.store.state.instances.find((item) => item.id === instanceId);
    if (!inst) throw new Error('实例不存在');
    await this.closeInstance(instanceId);
    if (trashProfile && existsSync(inst.profileDir)) {
      const expected = join(getFirefoxProfilesRoot(), instanceId);
      if (!/^ff-\d+$/.test(instanceId) || normalizeProfilePath(inst.profileDir) !== normalizeProfilePath(expected)) {
        throw new Error('资料目录不匹配，未删除实例');
      }
      await shell.trashItem(inst.profileDir);
    }
    for (const [key, binding] of Object.entries(this.store.state.bindings)) {
      if (binding.ffInstanceId !== instanceId) continue;
      this.miniFrameCacheByAcc.delete(binding.accountId);
      delete this.store.state.bindings[key];
    }
    this.store.state.instances = this.store.state.instances.filter((item) => item.id !== instanceId);
    this.liveContainersByInst.delete(instanceId);
    this.store.save();
    this.onChanged?.();
    return this.getState();
  }

  async renameInstance(instanceId: string, name: string): Promise<FirefoxPoolState> {
    this.ensureStoreLoaded();
    const inst = this.store.state.instances.find((item) => item.id === instanceId);
    if (!inst) throw new Error('实例不存在');
    const clean = String(name || '').trim();
    if (!clean || clean.length > 40) throw new Error('实例名称须为 1～40 个字符');
    inst.name = clean;
    this.store.save();
    this.onChanged?.();
    return this.getState();
  }

  async createInstance(): Promise<FirefoxPoolState> {
    this.ensureInstanceRecord();
    this.onChanged?.();
    return this.getState();
  }

  async launchInstance(instId: string): Promise<{ ok: boolean; error?: string; state: FirefoxPoolState }> {
    try {
      await this.ensureInstanceReady(instId, { background: false });
      return { ok: true, state: await this.getState() };
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e), state: await this.getState() };
    }
  }

  async closeInstance(instId: string): Promise<FirefoxPoolState> {
    const inst = this.store.state.instances.find((it) => it.id === instId);
    if (inst) {
      const runningMap = await listRunningFirefoxProfiles();
      const pid =
        runningMap.get(normalizeProfilePath(inst.profileDir)) ||
        runningMap.get(inst.profileDir) ||
        this.lastKnownPidByInst.get(instId);
      if (!pid && this.controllerClientIdByInst.has(instId)) {
        throw new Error(`无法识别 ${instId} 的 Firefox 进程，实例尚未关闭`);
      }
      if (pid) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
        const waitEnd = Date.now() + 5_500;
        while (Date.now() < waitEnd) {
          try {
            process.kill(pid, 0);
            await sleep(250);
          } catch {
            break;
          }
        }
        try {
          process.kill(pid, 0);
          process.kill(pid, 'SIGKILL');
          await sleep(300);
        } catch {}
        try {
          process.kill(pid, 0);
          throw new Error(`无法关闭 ${instId} 的 Firefox 进程（PID ${pid}）`);
        } catch (e: any) {
          if (e?.code !== 'ESRCH') throw e;
        }
      }
      this.lastKnownPidByInst.delete(instId);
      this.controllerClientIdByInst.delete(instId);
      this.flowCapableByInst.delete(instId);
      this.liveTabsByInst.delete(instId);
      this.onChanged?.();
    }
    return this.getState();
  }

  async openAccountTab(
    accountId: number,
    url = 'https://muse.ai/',
    active = true,
    focusWindow = false,
    reuseOnlySameHost = false,
  ): Promise<{
    ok: boolean;
    error?: string;
    ffInstanceId?: string;
    cookieStoreId?: string;
    containerName?: string;
    tabId?: number;
  }> {
    const binding = this.getBinding(accountId);
    if (!binding) {
      return { ok: false, error: '该账号尚未绑定 Firefox 容器' };
    }
    let ctrlId: string;
    try {
      ctrlId = await this.ensureInstanceReady(binding.ffInstanceId, {
        background: !focusWindow,
      });
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) };
    }
    if (!this.server) return { ok: false, error: 'Muse 通信服务未启动' };

    const res = await this.server
      .call(
        ctrlId,
        'ff_open_tab',
        {
          containerName: binding.containerName,
          cookieStoreId: binding.cookieStoreId || '',
          accountId: binding.accountId,
          email: binding.email,
          url,
          active,
          focusWindow,
          reuseExisting: true,
          reuseOnlySameHost,
        },
        15_000,
      )
      .catch((e: any) => ({ ok: false, error: String(e?.message || e) }));

    if (res?.ok && res?.cookieStoreId && binding.cookieStoreId !== res.cookieStoreId) {
      binding.cookieStoreId = String(res.cookieStoreId);
      this.store.save();
    }
    if (res?.ok && active && focusWindow) {
      await this.activateOsFirefoxWindow(binding.ffInstanceId);
    }
    return {
      ok: Boolean(res?.ok),
      error: res?.error,
      ffInstanceId: binding.ffInstanceId,
      cookieStoreId: res?.cookieStoreId || binding.cookieStoreId,
      containerName: binding.containerName,
      tabId: res?.tabId,
    };
  }

  async openAccountLoginHelper(
    accountId: number,
    url = 'https://accounts.google.com/ServiceLogin?hl=zh-CN',
    focusWindow = true,
  ): Promise<{ ok: boolean; error?: string }> {
    const binding = this.getBinding(accountId);
    if (!binding) {
      return { ok: false, error: '该账号尚未分配到 Firefox 容器' };
    }
    const acc = await db.Account.getAccountById(accountId).catch(() => null);
    if (!acc?.email) {
      return { ok: false, error: '未在账号库中找到该账号信息' };
    }
    let ctrlId: string;
    try {
      ctrlId = await this.ensureInstanceReady(binding.ffInstanceId, { background: !focusWindow });
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) };
    }
    if (!this.server) return { ok: false, error: 'Muse 通信服务未启动' };

    const res = await this.server
      .call(
        ctrlId,
        'ff_arm_login_helper',
        {
          accountId,
          email: acc.email,
          password: acc.password || '',
          hasTotp: Boolean(String(acc.twoFactorCode || '').trim()),
          containerName: binding.containerName,
          cookieStoreId: binding.cookieStoreId || '',
          url,
          active: true,
          focusWindow,
          autoRedirectMuse: true,
        },
        15_000,
      )
      .catch((e: any) => ({ ok: false, error: String(e?.message || e) }));

    if (res?.ok && res?.cookieStoreId && binding.cookieStoreId !== res.cookieStoreId) {
      binding.cookieStoreId = String(res.cookieStoreId);
      this.store.save();
    }
    if (res?.ok && focusWindow) {
      await this.activateOsFirefoxWindow(binding.ffInstanceId);
    }
    return { ok: Boolean(res?.ok), error: res?.error };
  }

  async closeAccountTabs(accountIds: number[]): Promise<number> {
    if (!this.server) return 0;
    const byInst = new Map<string, { storeIds: string[]; containerNames: string[] }>();
    for (const accId of accountIds) {
      const b = this.getBinding(accId);
      if (!b) continue;
      if (!b.cookieStoreId && !b.containerName) continue;
      if (!byInst.has(b.ffInstanceId)) {
        byInst.set(b.ffInstanceId, { storeIds: [], containerNames: [] });
      }
      const bucket = byInst.get(b.ffInstanceId)!;
      if (b.cookieStoreId) bucket.storeIds.push(b.cookieStoreId);
      if (b.containerName) bucket.containerNames.push(b.containerName);
      this.miniFrameCacheByAcc.delete(accId);
    }
    let closed = 0;
    for (const [instId, bucket] of byInst.entries()) {
      const ctrlId = this.controllerClientIdByInst.get(instId);
      if (!ctrlId || !this.server.clients.has(ctrlId)) continue;
      const res = await this.server
        .call(
          ctrlId,
          'ff_close_tabs',
          {
            cookieStoreIds: bucket.storeIds,
            containerNames: bucket.containerNames,
          },
          10_000,
        )
        .catch(() => null);
      if (res?.resolvedStoreMap) {
        this.applyResolvedStoreMap(instId, res.resolvedStoreMap);
      }
      closed += Number(res?.closedCount || 0);
    }
    return closed;
  }

  async reloadAccountTab(accountId: number, fallbackUrl = 'https://muse.ai/'): Promise<boolean> {
    if (!this.server) return false;
    const b = this.getBinding(accountId);
    if (!b || (!b.cookieStoreId && !b.containerName)) return false;
    const ctrlId = this.controllerClientIdByInst.get(b.ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return false;
    const res = await this.server
      .call(
        ctrlId,
        'ff_reload_tab',
        {
          cookieStoreIds: b.cookieStoreId ? [b.cookieStoreId] : [],
          containerNames: b.containerName ? [b.containerName] : [],
          fallbackUrl,
        },
        10_000,
      )
      .catch(() => null);
    if (res?.resolvedStoreMap) {
      this.applyResolvedStoreMap(b.ffInstanceId, res.resolvedStoreMap);
    }
    return Boolean(res?.ok);
  }

  async focusAccountTab(accountId: number): Promise<boolean> {
    if (!this.server) return false;
    const b = this.getBinding(accountId);
    if (!b || (!b.cookieStoreId && !b.containerName)) return false;
    const ctrlId = this.controllerClientIdByInst.get(b.ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return false;
    const live = this.findLiveTabForAccount(accountId);
    const res = await this.server
      .call(
        ctrlId,
        'ff_focus_tab',
        {
          tabId: live?.tab?.tabId || 0,
          cookieStoreId: b.cookieStoreId || '',
          containerName: b.containerName || '',
        },
        8_000,
      )
      .catch(() => null);
    if (res?.resolvedStoreMap) {
      this.applyResolvedStoreMap(b.ffInstanceId, res.resolvedStoreMap);
    }
    if (res?.ok) {
      await this.activateOsFirefoxWindow(b.ffInstanceId);
      return true;
    }
    return false;
  }

  isAccountControllerOnline(accountId: number): boolean {
    const b = this.getBinding(accountId);
    if (!b) return false;
    const ctrlId = this.controllerClientIdByInst.get(b.ffInstanceId);
    return Boolean(ctrlId && this.server?.clients.has(ctrlId));
  }

  async openSecondTabInContainer(
    accountId: number,
    url: string,
    opts?: { active?: boolean; focusWindow?: boolean; reuseOnlySameHost?: boolean },
  ): Promise<{ ok: boolean; tabId?: number; ffInstanceId?: string; error?: string }> {
    const binding = this.getBinding(accountId);
    if (!binding) return { ok: false, error: '该账号尚未绑定 Firefox 容器' };
    let ctrlId: string;
    try {
      ctrlId = await this.ensureInstanceReady(binding.ffInstanceId, {
        background: !opts?.active && !opts?.focusWindow,
      });
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) };
    }
    if (!this.server) return { ok: false, error: 'Muse 通信服务未启动' };
    const res = await this.server
      .call(
        ctrlId,
        'ff_open_tab',
        {
          containerName: binding.containerName,
          cookieStoreId: binding.cookieStoreId || '',
          url,
          active: opts?.active === true,
          focusWindow: Boolean(opts?.focusWindow),
          reuseExisting: opts?.reuseOnlySameHost === true,
          reuseOnlySameHost: opts?.reuseOnlySameHost === true,
        },
        15_000,
      )
      .catch((e: any) => ({ ok: false, error: String(e?.message || e) }));
    if (res?.ok && res?.cookieStoreId && binding.cookieStoreId !== res.cookieStoreId) {
      binding.cookieStoreId = String(res.cookieStoreId);
      this.store.save();
    }
    return {
      ok: Boolean(res?.ok),
      tabId: res?.tabId ? Number(res.tabId) : undefined,
      ffInstanceId: binding.ffInstanceId,
      error: res?.error,
    };
  }

  async armLoginHelperForAccount(
    accountId: number,
    opts?: {
      url?: string;
      noOpenTab?: boolean;
      active?: boolean;
      focusWindow?: boolean;
      autoRedirectMuse?: boolean;
      reuseOnlySameHost?: boolean;
    },
  ): Promise<{ ok: boolean; tabId?: number; ffInstanceId?: string; error?: string }> {
    const binding = this.getBinding(accountId);
    if (!binding) return { ok: false, error: '该账号尚未分配到 Firefox 容器' };
    const acc = await db.Account.getAccountById(accountId).catch(() => null);
    if (!acc?.email) return { ok: false, error: '未在账号库中找到该账号信息' };
    let ctrlId: string;
    try {
      ctrlId = await this.ensureInstanceReady(binding.ffInstanceId, {
        background: opts?.active === false && !opts?.focusWindow,
      });
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) };
    }
    if (!this.server) return { ok: false, error: 'Muse 通信服务未启动' };
    const res = await this.server
      .call(
        ctrlId,
        'ff_arm_login_helper',
        {
          accountId,
          email: acc.email,
          password: acc.password || '',
          hasTotp: Boolean(String(acc.twoFactorCode || '').trim()),
          containerName: binding.containerName,
          cookieStoreId: binding.cookieStoreId || '',
          url: opts?.url || 'https://accounts.google.com/ServiceLogin?hl=zh-CN',
          noOpenTab: Boolean(opts?.noOpenTab),
          active: opts?.active !== false,
          focusWindow: Boolean(opts?.focusWindow),
          reuseExisting: true,
          reuseOnlySameHost: Boolean(opts?.reuseOnlySameHost),
          autoRedirectMuse: opts?.autoRedirectMuse === true,
        },
        15_000,
      )
      .catch((e: any) => ({ ok: false, error: String(e?.message || e) }));
    if (res?.ok && res?.cookieStoreId && binding.cookieStoreId !== res.cookieStoreId) {
      binding.cookieStoreId = String(res.cookieStoreId);
      this.store.save();
    }
    if (res?.ok && opts?.focusWindow) {
      await this.activateOsFirefoxWindow(binding.ffInstanceId);
    }
    return {
      ok: Boolean(res?.ok),
      tabId: res?.tabId ? Number(res.tabId) : undefined,
      ffInstanceId: binding.ffInstanceId,
      error: res?.error,
    };
  }

  async execInSpecificTab(
    ffInstanceId: string,
    tabId: number,
    code: string,
    timeoutMs = 15_000,
    opts?: { fallbackUrl?: string },
  ): Promise<any> {
    if (!this.server) throw new Error('通信服务未就绪');
    const ctrlId = this.controllerClientIdByInst.get(ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) {
      throw new Error('Firefox 控制器未连接');
    }
    const wakeTimeoutMs = Math.max(2_000, Math.min(10_000, timeoutMs - 2_000));
    const res = await this.server.call(
      ctrlId,
      'ff_exec_in_tab',
      {
        tabId,
        code,
        wakeTimeoutMs,
        ...(opts?.fallbackUrl ? { fallbackUrl: opts.fallbackUrl } : {}),
      },
      timeoutMs,
    );
    if (!res?.ok) {
      throw new Error(String(res?.error || 'Firefox 标签页脚本执行失败'));
    }
    return res.result;
  }

  async navigateTabInInstance(ffInstanceId: string, tabId: number, url: string, active?: boolean): Promise<boolean> {
    if (!this.server) return false;
    const ctrlId = this.controllerClientIdByInst.get(ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return false;
    const res = await this.server
      .call(ctrlId, 'ff_navigate_tab', { tabId, url, active }, 10_000)
      .catch(() => null);
    return Boolean(res?.ok);
  }

  async closeTabInInstance(ffInstanceId: string, tabId: number): Promise<boolean> {
    if (!this.server) return false;
    const ctrlId = this.controllerClientIdByInst.get(ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return false;
    const res = await this.server
      .call(ctrlId, 'ff_close_tab_id', { tabId }, 10_000)
      .catch(() => null);
    return Boolean(res?.ok);
  }

  /** 截取指定标签页画面（JPEG base64，不含 data: 前缀），失败返回 null；用于卡住排查快照 */
  async captureTabJpeg(ffInstanceId: string, tabId: number, width = 1000): Promise<string | null> {
    if (!this.server) return null;
    const ctrlId = this.controllerClientIdByInst.get(ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return null;
    const res = await this.server
      .call(ctrlId, 'ff_capture_tab', { tabId, width, quality: 70 }, 8_000)
      .catch(() => null);
    return res?.ok && res?.data ? String(res.data) : null;
  }

  /** 在火狐窗口内部将指定标签页切为当前页（绝不改写 URL，不置前窗口，防止标签闪烁循环跳页） */
  async pulseTabInInstance(ffInstanceId: string, tabId: number, _containerName?: string): Promise<boolean> {
    if (!this.server) return false;
    const ctrlId = this.controllerClientIdByInst.get(ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return false;
    const res = await this.server
      .call(ctrlId, 'ff_pulse_tab', { tabId }, 2_500)
      .catch(() => null);
    return Boolean(res?.ok);
  }

  /** 将指定火狐实例窗口置前并精准定位激活指定 tabId（供人工排查/手动点重发使用） */
  async focusSpecificTab(
    ffInstanceId: string,
    tabId?: number,
    containerName?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const ctrlId = await this.ensureInstanceReady(ffInstanceId, { background: false });
      if (!this.server) return { ok: false, error: '通信服务未就绪' };
      const res = await this.server
        .call(
          ctrlId,
          'ff_focus_tab',
          {
            tabId: Number(tabId) || 0,
            containerName: containerName || '',
          },
          8_000,
        )
        .catch((e: any) => ({ ok: false, error: String(e?.message || e) }));
      await this.activateOsFirefoxWindow(ffInstanceId);
      return { ok: Boolean(res?.ok), error: res?.error };
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  /** 批量注册开始前：自动清理该火狐实例内上次残留的临时邮箱页、未登录的 platform.muse.ai 页与未绑定的 muse-reg-* 标签页（保留已入库正式账号的 muse.ai 会话） */
  async cleanupStaleSignupTabs(ffInstanceId: string): Promise<number> {
    if (!this.server) return 0;
    const ctrlId = this.controllerClientIdByInst.get(ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return 0;

    const boundContainerNames = new Set(
      Object.values(this.store.state.bindings)
        .filter((b) => b.ffInstanceId === ffInstanceId && b.containerName)
        .map((b) => b.containerName),
    );

    const stateRes = await this.server.call(ctrlId, 'ff_list_state', {}, 12_000).catch(() => null);
    const containers: any[] = Array.isArray(stateRes?.data?.containers) ? stateRes.data.containers : [];
    const defaultTabs: any[] = Array.isArray(stateRes?.data?.defaultTabs) ? stateRes.data.defaultTabs : [];

    const staleTabIds: number[] = [];
    for (const c of containers) {
      const cName = String(c?.name || '');
      const isBound = boundContainerNames.has(cName);
      const tabs: any[] = Array.isArray(c?.tabs) ? c.tabs : [];
      for (const t of tabs) {
        const tid = Number(t?.tabId || t?.id);
        const url = String(t?.url || '');
        if (!Number.isFinite(tid) || tid <= 0) continue;
        const isTempMail = /10minutemail\.net|itempmails\.com|temp-mail\.org/i.test(url) || cName.startsWith('mail-');
        const isLiveMuseApp = /^https?:\/\/muse\.ai(\/|$)/i.test(url);
        const isUnboundReg =
          !isBound &&
          !isLiveMuseApp &&
          (cName.startsWith('muse-reg-') ||
            cName.startsWith('outlook-reg-') ||
            /platform\.muse\.ai/i.test(url));
        const isStalePlatform = /platform\.muse\.ai/i.test(url);
        if (isTempMail || isUnboundReg || isStalePlatform) {
          staleTabIds.push(tid);
        }
      }
    }
    for (const t of defaultTabs) {
      const tid = Number(t?.tabId || t?.id);
      const url = String(t?.url || '');
      if (Number.isFinite(tid) && tid > 0 && /10minutemail\.net|itempmails\.com|temp-mail\.org|platform\.muse\.ai/i.test(url)) {
        staleTabIds.push(tid);
      }
    }

    let closed = 0;
    for (const tid of staleTabIds) {
      const ok = await this.closeTabInInstance(ffInstanceId, tid);
      if (ok) closed++;
    }
    return closed;
  }

  /**
   * 清理指定火狐实例下「没有 Muse 登录凭证 (hatch_sess)」的无效托管账号（自动切回独立 Chrome，不删账号数据），
   * 并清理残留的空临时邮箱容器与失败注册容器
   */
  async pruneInstanceInvalidContainers(ffInstanceId: string): Promise<{
    ok: boolean;
    unassignedAccounts: number;
    removedContainers: number;
    closedTabs: number;
    state: FirefoxPoolState;
    error?: string;
  }> {
    this.ensureStoreLoaded();
    const inst = this.store.state.instances.find((it) => it.id === ffInstanceId);
    if (!inst) {
      return {
        ok: false,
        unassignedAccounts: 0,
        removedContainers: 0,
        closedTabs: 0,
        state: await this.getState(),
        error: `未找到火狐实例 ${ffInstanceId}`,
      };
    }

    // 1) 从 containers.json 构建容器名 -> userContextId 映射
    const uidByName = new Map<string, number>();
    const containersJsonPath = join(inst.profileDir, 'containers.json');
    if (existsSync(containersJsonPath)) {
      try {
        const cj = JSON.parse(readFileSync(containersJsonPath, 'utf8'));
        for (const ident of Array.isArray(cj?.identities) ? cj.identities : []) {
          if (ident?.name && Number(ident?.userContextId) > 0) {
            uidByName.set(String(ident.name), Number(ident.userContextId));
          }
        }
      } catch {}
    }

    // 2) 读取 cookies.sqlite（含 WAL）找出真正拥有 muse.ai 登录凭证 hatch_sess 的容器 userContextId
    const validMuseUids = new Set<number>();
    const ckSrc = join(inst.profileDir, 'cookies.sqlite');
    if (existsSync(ckSrc)) {
      const tmpDir = mkdtempSync(join(tmpdir(), 'ff-prune-ck-'));
      try {
        for (const ext of ['', '-wal', '-shm']) {
          if (existsSync(ckSrc + ext)) {
            copyFileSync(ckSrc + ext, join(tmpDir, 'cookies.sqlite' + ext));
          }
        }
        const dbFile = join(tmpDir, 'cookies.sqlite');
        const rows = await new Promise<Array<{ originAttributes: string }>>((resolve) => {
          const conn = new sqlite3.Database(dbFile, sqlite3.OPEN_READONLY, (err) => {
            if (err) return resolve([]);
            conn.all(
              "SELECT DISTINCT originAttributes FROM moz_cookies WHERE host LIKE '%muse.ai%' AND name = 'hatch_sess'",
              (qErr, resRows: any[]) => {
                conn.close(() => resolve(qErr || !Array.isArray(resRows) ? [] : resRows));
              },
            );
          });
        });
        for (const r of rows) {
          const oa = String(r?.originAttributes || '');
          const m = oa.match(/userContextId=(\d+)/);
          if (m) validMuseUids.add(Number(m[1]));
        }
      } catch {
      } finally {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }

    // 3) 将该实例下没有 hatch_sess 登录态的绑定账号自动移回独立 Chrome
    let unassignedAccounts = 0;
    for (const [key, b] of Object.entries(this.store.state.bindings)) {
      if (b.ffInstanceId !== ffInstanceId) continue;
      let uid = 0;
      if (b.cookieStoreId && b.cookieStoreId.startsWith('firefox-container-')) {
        uid = Number(b.cookieStoreId.replace('firefox-container-', '')) || 0;
      }
      if (!uid && b.containerName) {
        uid = uidByName.get(b.containerName) || 0;
      }
      if (!uid || !validMuseUids.has(uid)) {
        delete this.store.state.bindings[key];
        this.miniFrameCacheByAcc.delete(b.accountId);
        unassignedAccounts += 1;
      }
    }

    if (unassignedAccounts > 0) {
      this.store.save();
    }

    // 4) 清理无用标签页，并通知扩展删除未绑定的空容器
    let closedTabs = await this.cleanupStaleSignupTabs(ffInstanceId).catch(() => 0);
    let removedContainers = 0;

    const ctrlId = this.controllerClientIdByInst.get(ffInstanceId);
    if (this.server && ctrlId && this.server.clients.has(ctrlId)) {
      const keepBindings = Object.values(this.store.state.bindings).filter((b) => b.ffInstanceId === ffInstanceId);
      const keepCookieStoreIds = keepBindings.map((b) => b.cookieStoreId).filter(Boolean);
      const keepContainerNames = keepBindings.map((b) => b.containerName).filter(Boolean);

      const pruneRes = await this.server
        .call(
          ctrlId,
          'ff_prune_containers',
          { keepCookieStoreIds, keepContainerNames },
          15_000,
        )
        .catch(() => null);
      if (pruneRes?.ok) {
        removedContainers = Number(pruneRes.removedContainers) || 0;
        closedTabs += Number(pruneRes.closedTabs) || 0;
      }
    }

    this.onChanged?.();
    return {
      ok: true,
      unassignedAccounts,
      removedContainers,
      closedTabs,
      state: await this.getState(),
    };
  }

  /**
   * 扫描外部自己打开的 Firefox 配置目录（如系统默认 Firefox/Profiles 及外部运行进程目录），
   * 无损克隆其中已登录的 Muse 会话（含默认页与多容器）导入到软件托管火狐池（不关闭、不影响外部原浏览器）
   */
  async importExternalFirefoxMuse(): Promise<{
    ok: boolean;
    imported: number;
    skipped: number;
    error?: string;
    state: FirefoxPoolState;
  }> {
    this.ensureStoreLoaded();
    const managedRoot = normalizeProfilePath(getFirefoxProfilesRoot());
    const externalDirs = new Set<string>();

    const collectProfileDirs = (dirPath: string, depth = 0) => {
      if (!dirPath || depth > 3) return;
      try {
        const norm = normalizeProfilePath(dirPath);
        if (norm && norm.startsWith(managedRoot)) return;
        if (existsSync(join(dirPath, 'cookies.sqlite'))) {
          externalDirs.add(norm || dirPath);
          return;
        }
        for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          collectProfileDirs(join(dirPath, ent.name), depth + 1);
        }
      } catch {
        // macOS 未授权前静默访问 ~/Library/Application Support/Firefox 可能报 EPERM，后续自动弹出原生选择器授权
      }
    };

    // 1) 尝试直接扫描系统标准 Firefox 目录
    const stdRoots =
      process.platform === 'darwin'
        ? [
            join(homedir(), 'Library', 'Application Support', 'Firefox'),
            join(homedir(), 'Library', 'Application Support', 'Firefox Developer Edition'),
          ]
        : process.platform === 'win32'
          ? [join(process.env.APPDATA || '', 'Mozilla', 'Firefox')]
          : [join(homedir(), '.mozilla', 'firefox')];

    for (const root of stdRoots) {
      if (root && existsSync(root)) {
        collectProfileDirs(root, 0);
      }
    }

    // 2) 当前正在运行的自定义 -profile 外部 Firefox 进程
    const runningMap = await listRunningFirefoxProfiles();
    for (const pDir of runningMap.keys()) {
      collectProfileDirs(pDir, 0);
    }

    // 3) macOS 隐私保护拦截静默读取 ~/Library/Application Support/Firefox 时，自动弹出原生文件选择器（点一次「打开」即可由系统内核授予读取权限）
    if (externalDirs.size === 0) {
      const defaultFfDir =
        stdRoots.find((r) => r && existsSync(r)) ||
        (process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') : homedir());
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
      const pickRes = win
        ? await dialog.showOpenDialog(win, {
            title: '请选择外部 Firefox 配置目录（已自动定位，直接点右下角「授权并导入」即可）',
            message: '因 macOS 隐私保护限制跨应用目录直读，请直接点击「授权并导入」读取外部 Firefox（也可在外部火狐地址栏输 about:profiles 查看根目录后选择）',
            defaultPath: defaultFfDir,
            buttonLabel: '授权并导入',
            properties: ['openDirectory', 'multiSelections', 'showHiddenFiles'],
          })
        : await dialog.showOpenDialog({
            title: '请选择外部 Firefox 配置目录（直接点「授权并导入」即可）',
            defaultPath: defaultFfDir,
            buttonLabel: '授权并导入',
            properties: ['openDirectory', 'multiSelections', 'showHiddenFiles'],
          });

      if (pickRes.canceled || !pickRes.filePaths?.length) {
        return {
          ok: true,
          imported: 0,
          skipped: 0,
          state: await this.getState(),
          error: '已取消目录选择',
        };
      }

      for (const chosen of pickRes.filePaths) {
        collectProfileDirs(chosen, 0);
      }
    }

    if (externalDirs.size === 0) {
      return {
        ok: true,
        imported: 0,
        skipped: 0,
        state: await this.getState(),
        error: '所选目录内未找到 Firefox 的 cookies.sqlite 文件（可在自开火狐地址栏输入 about:profiles 查看「根目录」位置）',
      };
    }

    interface ExtractedSession {
      containerName: string;
      cookies: any[];
    }
    const sessions: ExtractedSession[] = [];
    const existingBoundNames = new Set(Object.values(this.store.state.bindings).map((b) => b.containerName));
    let skipped = 0;

    for (const pDir of externalDirs) {
      const ckSrc = join(pDir, 'cookies.sqlite');
      const tmpDir = mkdtempSync(join(tmpdir(), 'ff-ext-import-'));
      try {
        for (const ext of ['', '-wal', '-shm']) {
          if (existsSync(ckSrc + ext)) {
            copyFileSync(ckSrc + ext, join(tmpDir, 'cookies.sqlite' + ext));
          }
        }
        const dbFile = join(tmpDir, 'cookies.sqlite');
        const rows = await new Promise<any[]>((resolve) => {
          const conn = new sqlite3.Database(dbFile, sqlite3.OPEN_READONLY, (err) => {
            if (err) return resolve([]);
            conn.all(
              "SELECT originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies WHERE host LIKE '%muse.ai%'",
              (qErr, resRows: any[]) => {
                conn.close(() => resolve(qErr || !Array.isArray(resRows) ? [] : resRows));
              },
            );
          });
        });

        const byOa = new Map<string, any[]>();
        for (const r of rows) {
          const oa = String(r?.originAttributes || '');
          const list = byOa.get(oa) || [];
          list.push(r);
          byOa.set(oa, list);
        }

        for (const [, list] of byOa.entries()) {
          const sessCk = list.find((c) => c.name === 'hatch_sess' && c.value);
          if (!sessCk) continue;
          const shortHash = createHash('sha1').update(String(sessCk.value)).digest('hex').slice(0, 8);
          const containerName = `ext-muse-${shortHash}`;
          if (existingBoundNames.has(containerName)) {
            skipped += 1;
            continue;
          }
          existingBoundNames.add(containerName);
          sessions.push({ containerName, cookies: list });
        }
      } catch {
      } finally {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }

    if (sessions.length === 0) {
      return {
        ok: true,
        imported: 0,
        skipped,
        state: await this.getState(),
      };
    }

    // 优先选择已支持 1.3.4 Cookie 注入或当前未启动的空闲托管实例，避免跟正在运行的旧窗口争抢 Profile 锁
    const maxPerBrowser = this.store.state.settings.maxAccountsPerBrowser || 35;
    const curRunningMap = await listRunningFirefoxProfiles();
    let targetInst = this.store.state.instances.find((inst) => {
      const cnt = Object.values(this.store.state.bindings).filter((b) => b.ffInstanceId === inst.id).length;
      if (cnt >= maxPerBrowser) return false;
      const isRunning = Boolean(
        curRunningMap.get(normalizeProfilePath(inst.profileDir)) || curRunningMap.get(inst.profileDir),
      );
      return !isRunning;
    });

    if (!targetInst) {
      for (const inst of this.store.state.instances) {
        const cnt = Object.values(this.store.state.bindings).filter((b) => b.ffInstanceId === inst.id).length;
        if (cnt >= maxPerBrowser) continue;
        const cid = this.controllerClientIdByInst.get(inst.id);
        if (cid && this.server?.clients.has(cid)) {
          const p = await this.server.call(cid, 'ff_set_cookies', { containerName: '' }, 1_800).catch(() => null);
          if (p) {
            targetInst = inst;
            break;
          }
        }
      }
    }

    if (!targetInst) {
      targetInst = this.ensureInstanceRecord();
    }

    const ctrlId = await this.ensureInstanceReady(targetInst.id, { background: false });
    if (!this.server) {
      return { ok: false, imported: 0, skipped, error: '通信服务未启动', state: await this.getState() };
    }

    let imported = 0;
    for (const sess of sessions) {
      const injectRes = await this.server
        .call(
          ctrlId,
          'ff_set_cookies',
          {
            containerName: sess.containerName,
            cookies: sess.cookies,
          },
          15_000,
        )
        .catch(() => null);
      if (!injectRes?.ok) continue;

      const cookieStoreId = String(injectRes.cookieStoreId || '');
      const openRes = await this.openContainerTabInInstance(
        targetInst.id,
        sess.containerName,
        'https://muse.ai/',
        { active: true, focusWindow: false, reuseExisting: true, cookieStoreId },
      );

      let detectedEmail = '';
      if (openRes.ok && openRes.tabId) {
        await sleep(2500);
        detectedEmail = await this.execInSpecificTab(
          targetInst.id,
          openRes.tabId,
          `(() => {
            const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/g;
            const badHost = /@(muse\\.ai|meta\\.com|facebook\\.com|instagram\\.com|sentry\\.io|w3\\.org|example\\.com)$/i;
            const sources = [document.body?.innerText || ''];
            for (const s of Array.from(document.querySelectorAll('script'))) {
              if (s.textContent && s.textContent.includes('@')) sources.push(s.textContent);
            }
            for (const txt of sources) {
              const matches = txt.match(emailRe) || [];
              const hit = matches.find((m) => !badHost.test(m));
              if (hit) return hit.toLowerCase();
            }
            return '';
          })()`,
          10_000,
        ).catch(() => '');
      }

      const finalEmail =
        (typeof detectedEmail === 'string' && detectedEmail.includes('@') ? detectedEmail.trim() : '') ||
        `${sess.containerName}@muse-firefox.local`;

      await db.Account.addAccounts([{ email: finalEmail, password: '', twoFactorCode: '' }]);
      const allAccs = await db.Account.getAllAccounts();
      const savedAcc = allAccs.find((a) => a.email.toLowerCase() === finalEmail.toLowerCase());
      if (savedAcc?.id) {
        this.bindContainerToAccount({
          accountId: savedAcc.id,
          email: finalEmail,
          ffInstanceId: targetInst.id,
          containerName: sess.containerName,
          cookieStoreId: cookieStoreId || openRes.cookieStoreId,
        });
        imported += 1;
      }
    }

    this.onChanged?.();
    return {
      ok: true,
      imported,
      skipped,
      state: await this.getState(),
    };
  }

  /** 标记某托管账号容器已完成 Muse 登录（即使后续自动关闭标签省内存也持久记住登录态） */
  markAccountMuseSynced(accountId: number, synced = true): void {
    this.setAccountLoginCheck(accountId, synced ? 'logged_in' : 'login_required');
  }

  setAccountLoginCheck(accountId: number, status: 'logged_in' | 'login_required' | 'unknown'): void {
    this.ensureStoreLoaded();
    const b = this.store.state.bindings[`acc:${accountId}`];
    if (!b) return;
    b.museLoginStatus = status;
    b.museLoginCheckedAt = Date.now();
    b.museSyncedAt = status === 'logged_in' ? Date.now() : undefined;
    this.store.save();
    this.onChanged?.();
  }

  /** 标记某托管账号容器的 Google / Gmail 邮箱登录状态（与 Muse 同步登录独立记录） */
  markAccountGoogleLoggedIn(accountId: number, loggedIn = true): void {
    this.setAccountGoogleLoginCheck(accountId, loggedIn ? 'logged_in' : 'login_required');
  }

  setAccountGoogleLoginCheck(accountId: number, status: 'logged_in' | 'login_required' | 'unknown'): void {
    this.ensureStoreLoaded();
    const b = this.store.state.bindings[`acc:${accountId}`];
    if (!b) return;
    b.googleLoginStatus = status;
    b.googleLoginCheckedAt = Date.now();
    if (status === 'logged_in') {
      b.googleLoggedInAt = Date.now();
    } else if (status === 'login_required') {
      b.googleLoggedInAt = undefined;
    }
    this.store.save();
    this.onChanged?.();
  }

  /** 将已创建的临时注册容器直接绑定到新入库的账号 */
  bindContainerToAccount(opts: {
    accountId: number;
    email: string;
    ffInstanceId: string;
    containerName: string;
    cookieStoreId?: string;
  }): void {
    this.ensureInstanceRecord(opts.ffInstanceId);
    this.store.state.bindings[`acc:${opts.accountId}`] = {
      accountId: opts.accountId,
      email: opts.email,
      ffInstanceId: opts.ffInstanceId,
      containerName: opts.containerName,
      cookieStoreId: opts.cookieStoreId,
      assignedAt: Date.now(),
      museSyncedAt: Date.now(),
    };
    this.store.save();
  }

  /** 在指定 Firefox 实例的指定名称容器内打开标签页（支持无账号绑定的临时注册容器） */
  async openContainerTabInInstance(
    ffInstanceId: string,
    containerName: string,
    url: string,
    opts?: { active?: boolean; focusWindow?: boolean; reuseExisting?: boolean; cookieStoreId?: string; newWindow?: boolean },
  ): Promise<{ ok: boolean; error?: string; tabId?: number; cookieStoreId?: string }> {
    let ctrlId: string;
    try {
      ctrlId = await this.ensureInstanceReady(ffInstanceId, {
        background: !opts?.focusWindow,
      });
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) };
    }
    if (!this.server) return { ok: false, error: 'Muse 通信服务未启动' };
    const res = await this.server
      .call(
        ctrlId,
        'ff_open_tab',
        {
          containerName,
          cookieStoreId: opts?.cookieStoreId || '',
          url,
          active: opts?.active !== false,
          focusWindow: Boolean(opts?.focusWindow),
          reuseExisting: Boolean(opts?.reuseExisting),
          newWindow: Boolean(opts?.newWindow),
        },
        15_000,
      )
      .catch((e: any) => ({ ok: false, error: String(e?.message || e) }));
    return {
      ok: Boolean(res?.ok),
      error: res?.error,
      tabId: res?.tabId,
      cookieStoreId: res?.cookieStoreId,
    };
  }

  async listTabsForAccount(accountId: number): Promise<FirefoxLiveTabInfo[]> {
    const b = this.getBinding(accountId);
    if (!b || !this.server) return [];
    const ctrlId = this.controllerClientIdByInst.get(b.ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return [];
    const res = await this.server
      .call(
        ctrlId,
        'ff_list_container_tabs',
        {
          cookieStoreId: b.cookieStoreId || '',
          containerName: b.containerName || '',
        },
        8_000,
      )
      .catch(() => null);
    if (res?.ok && Array.isArray(res.tabs)) {
      return res.tabs;
    }
    return [];
  }

  async execInAccountTab(accountId: number, code: string, fallbackUrl = 'https://muse.ai/'): Promise<any> {
    if (!this.server) throw new Error('通信服务未就绪');
    const live = this.findLiveTabForAccount(accountId);
    if (!live?.tab?.tabId) throw new Error('该账号 Firefox 容器标签页尚未打开');
    const ctrlId = this.controllerClientIdByInst.get(live.ffInstanceId);
    if (!ctrlId) throw new Error('Firefox 控制器未连接');
    return this.server.call(
      ctrlId,
      'ff_exec_in_tab',
      { tabId: live.tab.tabId, code, fallbackUrl, wakeTimeoutMs: 10_000 },
      20_000,
    );
  }

  /** 主动休眠指定闲置账号的后台容器标签以释放内存（再次使用时会自动刷新唤醒） */
  async discardAccountTabs(accountIds: number[]): Promise<number> {
    if (!this.server) return 0;
    const byInst = new Map<string, { cookieStoreIds: string[]; containerNames: string[] }>();
    for (const accId of accountIds) {
      const b = this.getBinding(accId);
      if (!b) continue;
      if (!byInst.has(b.ffInstanceId)) {
        byInst.set(b.ffInstanceId, { cookieStoreIds: [], containerNames: [] });
      }
      const bucket = byInst.get(b.ffInstanceId)!;
      if (b.cookieStoreId) bucket.cookieStoreIds.push(b.cookieStoreId);
      if (b.containerName) bucket.containerNames.push(b.containerName);
    }
    let discardedTotal = 0;
    for (const [instId, bucket] of byInst.entries()) {
      const ctrlId = this.controllerClientIdByInst.get(instId);
      if (!ctrlId || !this.server.clients.has(ctrlId)) continue;
      const res = await this.server
        .call(ctrlId, 'ff_discard_tabs', bucket, 8_000)
        .catch(() => null);
      if (res?.ok) {
        discardedTotal += Number(res.discardedCount) || 0;
      }
    }
    return discardedTotal;
  }

  /**
   * 为 Mini 悬浮窗提供当前所有已打开的 Firefox 容器标签虚拟窗口条目
   */
  listOpenContainerWindowsForMini(): Array<{
    id: string;
    pid: number;
    windowId: number;
    name: string;
    title: string;
    dedicatedProcess: boolean;
    ffAccountId: number;
    ffInstanceId: string;
    ffTabId: number;
  }> {
    const out: Array<{
      id: string;
      pid: number;
      windowId: number;
      name: string;
      title: string;
      dedicatedProcess: boolean;
      ffAccountId: number;
      ffInstanceId: string;
      ffTabId: number;
    }> = [];

    const instIndexMap = new Map<string, number>();
    this.store.state.instances.forEach((inst, idx) => instIndexMap.set(inst.id, idx + 1));

    for (const b of Object.values(this.store.state.bindings)) {
      const ctrlId = this.controllerClientIdByInst.get(b.ffInstanceId);
      if (!ctrlId || !this.server?.clients.has(ctrlId)) continue;
      const live = this.findLiveTabForAccount(b.accountId);
      if (!live?.tab) continue;

      const pid = this.lastKnownPidByInst.get(b.ffInstanceId) || 980_000 + (instIndexMap.get(b.ffInstanceId) || 1);
      const virtualWinId = 9_000_000 + b.accountId;
      out.push({
        id: `${pid}:${virtualWinId}`,
        pid,
        windowId: virtualWinId,
        name: b.email,
        title: `🦊 ${b.containerName}${live.tab.title ? ` · ${live.tab.title}` : ''}`,
        dedicatedProcess: true,
        ffAccountId: b.accountId,
        ffInstanceId: b.ffInstanceId,
        ffTabId: live.tab.tabId,
      });
    }
    return out;
  }

  /**
   * 为 Mini 悬浮窗截取指定 Firefox 容器标签页实时画面（支持后台非激活标签直接截图，带帧率防抖缓存）
   */
  async captureAccountTabForMini(
    accountId: number,
    opts?: { width?: number; quality?: number; fps?: number },
  ): Promise<CachedMiniFrame | null> {
    if (!this.server) return null;
    const b = this.getBinding(accountId);
    if (!b) return null;
    const ctrlId = this.controllerClientIdByInst.get(b.ffInstanceId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) return null;
    const live = this.findLiveTabForAccount(accountId);
    if (!live?.tab?.tabId || live.tab.discarded) return null;

    const fps = Math.max(0.5, Math.min(4, Number(opts?.fps) || 1.5));
    const minIntervalMs = Math.round(1000 / fps);
    const cached = this.miniFrameCacheByAcc.get(accountId);
    const now = Date.now();
    if (cached && now - cached.at < minIntervalMs) {
      return cached;
    }

    const inFlight = this.miniCaptureInFlightByAcc.get(accountId);
    if (inFlight) return inFlight;

    const job = (async () => {
      try {
        const res = await this.server!.call(
          ctrlId,
          'ff_capture_tab',
          {
            tabId: live.tab!.tabId,
            cookieStoreId: b.cookieStoreId || '',
            containerName: b.containerName || '',
            width: Math.max(120, Math.min(1280, Number(opts?.width) || 320)),
            quality: Math.max(30, Math.min(88, Number(opts?.quality) || 58)),
          },
          4_000,
        );
        if (!res?.ok || !res?.data) return cached || null;
        const next: CachedMiniFrame = {
          seq: (cached?.seq || 0) + 1,
          at: Date.now(),
          data: String(res.data),
          deviceWidth: Number(res.deviceWidth) || 1280,
          deviceHeight: Number(res.deviceHeight) || 800,
          url: String(res.url || live.tab?.url || ''),
          title: String(res.title || live.tab?.title || ''),
        };
        this.miniFrameCacheByAcc.set(accountId, next);
        return next;
      } catch {
        return cached || null;
      } finally {
        this.miniCaptureInFlightByAcc.delete(accountId);
      }
    })();

    this.miniCaptureInFlightByAcc.set(accountId, job);
    return job;
  }

  // ───────────────────────────── Flow 生图共享火狐容器桥接 API ─────────────────────────────

  hasFlowCapability(instId: string): boolean {
    return this.flowCapableByInst.get(instId) === true;
  }

  isInstanceConnected(instId: string): boolean {
    const ctrlId = this.controllerClientIdByInst.get(instId);
    return Boolean(ctrlId && this.server?.clients.has(ctrlId));
  }

  getInstanceName(instId: string): string {
    this.ensureStoreLoaded();
    const inst = this.store.state.instances.find((it) => it.id === instId);
    return inst?.name || instId;
  }

  getInstanceProfileDir(instId: string): string {
    this.ensureStoreLoaded();
    const inst = this.store.state.instances.find((it) => it.id === instId);
    return inst?.profileDir || '';
  }

  getInstanceDownloadDir(instId: string): string {
    const profileDir = this.getInstanceProfileDir(instId);
    if (profileDir) {
      for (const fname of ['user.js', 'prefs.js']) {
        const p = join(profileDir, fname);
        if (!existsSync(p)) continue;
        try {
          const text = readFileSync(p, 'utf8');
          const m = text.match(/user_pref\(\s*"browser\.download\.dir"\s*,\s*"([^"]+)"\s*\)/);
          if (m && m[1]) {
            const unescaped = m[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"');
            if (existsSync(unescaped)) return unescaped;
          }
        } catch {}
      }
    }
    try {
      return app.getPath('downloads');
    } catch {
      return join(homedir(), 'Downloads');
    }
  }

  getLiveTab(instId: string, tabId: number): FirefoxLiveTabInfo | undefined {
    const list = this.liveTabsByInst.get(instId) || [];
    return list.find((t) => t.tabId === tabId);
  }

  async refreshInstanceState(instId: string): Promise<FirefoxLiveTabInfo[]> {
    const ctrlId = this.controllerClientIdByInst.get(instId);
    if (!ctrlId || !this.server?.clients.has(ctrlId)) return [];
    const res = await this.server.call(ctrlId, 'ff_list_state', {}, 8_000).catch(() => null);
    if (res?.ok && res?.data) {
      const client = this.server.clients.get(ctrlId);
      if (client) this.handleControllerState(client, res.data, false);
    }
    return this.liveTabsByInst.get(instId) || [];
  }

  /**
   * 确保指定 FirefoxPool 实例已启动且加载了带 Flow 能力的扩展（v1.4.9+）。
   * 若当前实例正在运行旧版扩展（无 flow 能力），会自动重启一次该实例完成热升级。
   */
  async ensureInstanceFlowReady(instId: string, opts?: { background?: boolean }): Promise<string> {
    const existingLock = this.flowUpgradeLocks.get(instId);
    if (existingLock) return existingLock;

    const task = (async () => {
      let ctrlId = await this.ensureInstanceReady(instId, opts);
      if (!this.hasFlowCapability(instId)) {
        // 给刚连接的扩展短暂同步窗口
        await this.refreshInstanceState(instId).catch(() => {});
      }
      if (!this.hasFlowCapability(instId)) {
        await this.closeInstance(instId).catch(() => {});
        await sleep(500);
        ctrlId = await this.ensureInstanceReady(instId, opts);
        await this.refreshInstanceState(instId).catch(() => {});
      }
      if (!this.hasFlowCapability(instId)) {
        throw new Error(`火狐实例 ${this.getInstanceName(instId)} 扩展升级未生效，请关闭该火狐窗口后重试`);
      }
      return ctrlId;
    })();

    this.flowUpgradeLocks.set(instId, task);
    try {
      return await task;
    } finally {
      this.flowUpgradeLocks.delete(instId);
    }
  }

  async callInstance(
    instId: string,
    action: string,
    params: Record<string, any> = {},
    timeoutMs = 25_000,
  ): Promise<any> {
    if (!this.server) throw new Error('Muse/火狐通信服务未启动');
    const ctrlId = this.controllerClientIdByInst.get(instId);
    if (!ctrlId || !this.server.clients.has(ctrlId)) {
      throw new Error(`火狐实例 ${this.getInstanceName(instId)} 未连接（${action}）`);
    }
    return this.server.call(ctrlId, action, params, timeoutMs);
  }

  onFlowRpcEvent(instId: string, tabId: number, fn: (ev: any) => void): () => void {
    const key = `${instId}:${tabId}`;
    let set = this.flowRpcListeners.get(key);
    if (!set) {
      set = new Set();
      this.flowRpcListeners.set(key, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) this.flowRpcListeners.delete(key);
    };
  }

  onFlowDownloadDone(fn: (ev: any) => void): () => void {
    this.flowDownloadListeners.add(fn);
    return () => {
      this.flowDownloadListeners.delete(fn);
    };
  }
}

export const firefoxPoolManager = new FirefoxPoolManager();
