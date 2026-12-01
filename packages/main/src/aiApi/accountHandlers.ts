/**
 * AI 操作接口扩展：覆盖「账号管理」主表、批量建号/登录/维护任务、密码备份与回滚、Muse 邀约码库、全局设置
 */
import { existsSync, readFileSync } from 'node:fs';
import { db } from '@main/db/DBServer';
import { AccountStatusEnum } from '@main/db/types';
import { lowDb } from '@main/lowdb';
import { IPC } from '@main/IPC';
import { taskManager, type TaskRunType } from '@main/modules/taskManager';
import { getAccountMeta, setAccountMeta } from '@main/helpers/metaStore';
import { getMuseCloudLinkStatusMap } from '@main/modules/MuseCloudLinkStore';
import { enableChromeDevModeForAccounts } from '@main/modules/ChromeDevModeEnabler';
import {
  getFbBanCheckHistory,
  getFbBanCheckProgress,
  startFbBanCheck,
  stopFbBanCheck,
} from '@main/modules/FbBanEmailChecker';
import {
  appendPasswordBackupBatch,
  findPasswordBackupBatch,
  getPasswordBackupFilePath,
  listPasswordBackupBatches,
  type PasswordBackupItem,
} from '@main/modules/PasswordBackupStore';
import { getGoogle2FABackupPath } from '@main/modules/ChangeGoogle2FA';
import {
  addMuseInviteCodes,
  clearCollectedMuseInviteCodes,
  clearExhaustedMuseInviteCodes,
  getMuseInvitePoolState,
  removeCollectedMuseInviteCode,
  removeMuseInviteCode,
  resetMuseAccountRedemptions,
  transferCollectedCodesToRedeemPool,
  updateMuseInviteMaxUses,
} from '@main/modules/MuseInviteStore';
import { getFocusGuardStatus, pauseFocusGuard } from '@main/helpers/focusGuard';
import { firefoxPoolManager } from '@main/firefoxPool/manager';
import { musePoolManager } from '@main/musePool/manager';
import { ensureBaseDataPath } from '@main/helpers/bookmarksTemplate';
import { spawnFallbackOpen } from '@main/helpers/chromeOperator';

const VALID_RUN_TYPES = new Set<TaskRunType>([
  'google',
  'google_2fa',
  'google_pwd',
  'email',
  'gmail',
  'firefox_gmail',
  'outlook',
  'flow',
  'heygen',
  'heygen_email',
  'dreamina',
  'dreamina_G',
  'hailuo_G',
  'dola_G',
  'runninghub',
  'runninghub_G',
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
  'muse',
  'muse_invite',
  'muse_connect',
  'muse_disconnect',
  'muse_collect',
  'muse_privacy',
  'muse_reset',
]);

const HIGH_RISK_RUN_TYPES = new Set<TaskRunType>(['google_2fa', 'google_pwd', 'muse_disconnect', 'muse_reset']);

function normIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0)));
}

function normStrList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((s) => String(s || '').trim()).filter(Boolean);
  if (typeof raw === 'string') return raw.split(/[,，、\n]+/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function stripOrdTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return [];
  return tags.filter((t) => typeof t === 'string' && t.trim() && !/^[\s\u200B]*ord:/i.test(t) && !t.startsWith('__ord_'));
}

function formatDateDay(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function maskSecret(val?: string): string {
  const s = String(val || '');
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return `${s.slice(0, 3)}••••${s.slice(-3)}`;
}

function normalizeMultiUrls(urls?: string[] | string): string {
  const arr = Array.isArray(urls)
    ? urls
    : typeof urls === 'string'
      ? urls.split(/\r?\n/)
      : [];
  const cleaned = arr
    .map((u) => String(u || '').trim())
    .filter(Boolean)
    .map((u) => (/^(?:https?|chrome|chrome-extension):\/\//i.test(u) ? u : `https://${u}`));
  return Array.from(new Set(cleaned)).join('\n');
}

function readGlobalGroups(): string[] {
  if (lowDb.has('groups').value()) {
    const raw = lowDb.get('groups').value();
    if (Array.isArray(raw)) {
      return Array.from(new Set(raw.map((g: unknown) => String(g || '').trim()).filter(Boolean)));
    }
  }
  const metaMap = (lowDb.get('accountMeta').value() as Record<string, { tags?: string[] }>) || {};
  const set = new Set<string>();
  for (const m of Object.values(metaMap)) {
    for (const t of stripOrdTags(m?.tags)) set.add(t);
  }
  return Array.from(set);
}

async function resolveAccountIds(body: any): Promise<number[]> {
  const ids = new Set<number>(normIdList(body?.accountIds));
  if (body?.accountId != null) {
    const n = Number(body.accountId);
    if (Number.isInteger(n) && n > 0) ids.add(n);
  }
  const emails = normStrList(body?.emails || body?.email).map((e) => e.toLowerCase());
  if (emails.length > 0) {
    const emailSet = new Set(emails);
    const all = await db.Account.getAllAccounts();
    for (const a of all) {
      if (emailSet.has(String(a.email || '').trim().toLowerCase())) {
        ids.add(Number(a.id));
      }
    }
  }
  return Array.from(ids);
}

function parseAccountLines(rawText: string): Array<{ email: string; password: string; twoFactorCode: string }> {
  const out: Array<{ email: string; password: string; twoFactorCode: string }> = [];
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const parts = line.includes('----')
      ? line.split('----')
      : line.includes('\t')
        ? line.split('\t')
        : line.split(/[,，\s]+/);
    const email = String(parts[0] || '').trim();
    const password = String(parts[1] || '').trim();
    const twoFactorCode = String(parts[2] || '').trim();
    if (email && email.includes('@')) {
      out.push({ email, password, twoFactorCode });
    }
  }
  return out;
}

export function createAccountHandlers(): Record<string, (body: any) => Promise<any>> {
  return {
    /** 账号库总览、多条件筛选查询、详情、批量导入、标签/备注/分组管理、删除 */
    async accounts(body) {
      const action = String(body?.action || 'list');

      if (action === 'summary') {
        const all = await db.Account.getAllAccounts();
        const metaMap = getAccountMeta(all.map((a) => Number(a.id)));
        const cloudMap = getMuseCloudLinkStatusMap();
        const ffBindings = firefoxPoolManager.getAllBindings();
        const openStates = taskManager.getOpenStatesByIds(all.map((a) => Number(a.id))) || {};
        const today = formatDateDay(Date.now());

        const byStatus: Record<string, number> = {};
        const tagCounts: Record<string, number> = {};
        let todaySuccess = 0;
        let boundFirefox = 0;
        let museDisconnected = 0;
        let googleDisconnected = 0;
        let chromeOpen = 0;
        let firefoxOpen = 0;

        for (const a of all) {
          const st = String(a.status || 'waiting');
          byStatus[st] = (byStatus[st] || 0) + 1;
          if (st === 'success' && formatDateDay(a.lastVerifiedTimestamp) === today) todaySuccess++;
          if (ffBindings[`acc:${a.id}`]) boundFirefox++;
          const cl = cloudMap[String(a.email || '').trim().toLowerCase()];
          if (cl?.museState === 'disconnected' || cl?.museState === 'none') museDisconnected++;
          if (cl?.googleState === 'deleted' || cl?.googleState === 'none') googleDisconnected++;
          if (openStates[a.id]) chromeOpen++;
          if (firefoxPoolManager.hasLiveTabForAccount(a.id)) firefoxOpen++;
          for (const t of stripOrdTags(metaMap[a.id]?.tags)) {
            tagCounts[t] = (tagCounts[t] || 0) + 1;
          }
        }
        return {
          total: all.length,
          today,
          todaySuccess,
          byStatus,
          boundFirefox,
          museDisconnected,
          googleDisconnected,
          chromeOpen,
          firefoxOpen,
          groups: readGlobalGroups(),
          topTags: Object.entries(tagCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 30)
            .map(([tag, count]) => ({ tag, count })),
        };
      }

      if (action === 'list' || action === 'get') {
        const all = await db.Account.getAllAccounts();
        const metaMap = getAccountMeta(all.map((a) => Number(a.id)));
        const cloudMap = getMuseCloudLinkStatusMap();
        const ffBindings = firefoxPoolManager.getAllBindings();
        const openStates = taskManager.getOpenStatesByIds(all.map((a) => Number(a.id))) || {};
        const includeSecrets = Boolean(body?.includeSecrets);

        const targetIds = action === 'get' ? new Set(await resolveAccountIds(body)) : null;
        const keyword = String(body?.keyword || '').trim().toLowerCase();
        const statusFilter = normStrList(body?.status);
        const includeTags = normStrList(body?.tags || body?.tag);
        const excludeTags = normStrList(body?.excludeTags);
        const excludeTodaySuccess = Boolean(body?.excludeTodaySuccess);
        const onlyTodaySuccess = Boolean(body?.onlyTodaySuccess);
        const museCloudFilter = String(body?.museCloudState || '').trim();
        const googleLinkFilter = String(body?.googleMuseState || '').trim();
        const hasFirefoxFilter = typeof body?.hasFirefox === 'boolean' ? body.hasFirefox : null;
        const openOnly = Boolean(body?.openOnly);
        const today = formatDateDay(Date.now());

        const matched = all.filter((a) => {
          if (targetIds && !targetIds.has(Number(a.id))) return false;
          const emailLower = String(a.email || '').trim().toLowerCase();
          const meta = metaMap[a.id] || { tags: [], note: '' };
          const tags = stripOrdTags(meta.tags);
          const cleanNote = String(meta.note || '').replace(/<[^>]*>/g, '');
          const st = String(a.status || 'waiting');
          const isTodayOk = st === 'success' && formatDateDay(a.lastVerifiedTimestamp) === today;

          if (keyword && !emailLower.includes(keyword) && !cleanNote.toLowerCase().includes(keyword) && !tags.some((t) => t.toLowerCase().includes(keyword))) {
            return false;
          }
          if (statusFilter.length > 0 && !statusFilter.includes(st)) return false;
          if (excludeTodaySuccess && isTodayOk) return false;
          if (onlyTodaySuccess && !isTodayOk) return false;
          if (includeTags.length > 0 && !includeTags.some((t) => tags.includes(t))) return false;
          if (excludeTags.length > 0 && excludeTags.some((t) => tags.includes(t))) return false;

          const cl = cloudMap[emailLower];
          if (museCloudFilter) {
            const ms = cl?.museState === 'connected' ? 'connected' : (cl?.museState === 'disconnected' || cl?.museState === 'none') ? 'disconnected' : 'unchecked';
            if (ms !== museCloudFilter) return false;
          }
          if (googleLinkFilter) {
            const gs = cl?.googleState === 'linked' ? 'linked' : (cl?.googleState === 'deleted' || cl?.googleState === 'none') ? 'disconnected' : 'unchecked';
            if (gs !== googleLinkFilter) return false;
          }
          const ff = ffBindings[`acc:${a.id}`];
          if (hasFirefoxFilter !== null && Boolean(ff) !== hasFirefoxFilter) return false;
          const isChromeOpen = Boolean(openStates[a.id]);
          const isFfOpen = firefoxPoolManager.hasLiveTabForAccount(a.id);
          if (openOnly && !isChromeOpen && !isFfOpen) return false;
          return true;
        });

        const offset = Math.max(0, Number(body?.offset) || 0);
        const limit = Math.min(500, Math.max(1, Number(body?.limit) || (action === 'get' ? 200 : 100)));
        const slice = matched.slice(offset, offset + limit);

        return {
          totalMatched: matched.length,
          offset,
          limit,
          items: slice.map((a) => {
            const emailLower = String(a.email || '').trim().toLowerCase();
            const meta = metaMap[a.id] || { tags: [], note: '' };
            const cl = cloudMap[emailLower];
            const ff = ffBindings[`acc:${a.id}`];
            const verifiedDay = formatDateDay(a.lastVerifiedTimestamp);
            return {
              id: a.id,
              email: a.email,
              status: a.status,
              verifiedDay: verifiedDay || null,
              lastOpenedAt: a.lastOpenedTimestamp ? new Date(a.lastOpenedTimestamp).toISOString() : null,
              hasPassword: Boolean(a.password),
              has2FA: Boolean(a.twoFactorCode),
              ...(includeSecrets ? { password: a.password || '', twoFactorCode: a.twoFactorCode || '' } : {}),
              tags: stripOrdTags(meta.tags),
              note: String(meta.note || '').replace(/<[^>]*>/g, ''),
              logs: a.logs || '',
              museCloudState: cl?.museState || null,
              googleMuseState: cl?.googleState || null,
              firefox: ff ? { ffInstanceId: ff.ffInstanceId, containerName: ff.containerName, museSyncedAt: ff.museSyncedAt || null } : null,
              chromeOpen: Boolean(openStates[a.id]),
              firefoxOpen: firefoxPoolManager.hasLiveTabForAccount(a.id),
            };
          }),
        };
      }

      if (action === 'add') {
        const list: Array<{ email: string; password: string; twoFactorCode: string; tags?: string[]; note?: string }> = [];
        if (Array.isArray(body?.accounts)) {
          for (const item of body.accounts) {
            const email = String(item?.email || '').trim();
            if (!email || !email.includes('@')) continue;
            list.push({
              email,
              password: String(item?.password || '').trim(),
              twoFactorCode: String(item?.twoFactorCode || '').trim(),
              tags: normStrList(item?.tags),
              note: typeof item?.note === 'string' ? item.note : undefined,
            });
          }
        }
        if (typeof body?.text === 'string' && body.text.trim()) {
          for (const parsed of parseAccountLines(body.text)) {
            list.push(parsed);
          }
        }
        if (!list.length) {
          throw new Error('请传入 accounts 数组或 text（每行「邮箱----密码----2FA」）');
        }
        const upsert = Boolean(body?.upsert);
        const defaultTags = normStrList(body?.tags);
        const savedIds: number[] = [];

        if (upsert) {
          for (const item of list) {
            const saved = await db.Account.upsertAccountCredentials({
              email: item.email,
              password: item.password,
              twoFactorCode: item.twoFactorCode,
            });
            if (saved?.id) {
              savedIds.push(saved.id);
              const tagsToAdd = [...defaultTags, ...(item.tags || [])];
              if (tagsToAdd.length > 0 || item.note !== undefined) {
                const cur = getAccountMeta([saved.id])[saved.id] || { tags: [], note: '' };
                setAccountMeta(saved.id, {
                  tags: Array.from(new Set([...cur.tags, ...tagsToAdd])),
                  note: item.note !== undefined ? item.note : cur.note,
                });
                IPC.send('accountMetaChange', saved.id);
              }
            }
          }
        } else {
          await db.Account.addAccounts(
            list.map((i) => ({ email: i.email, password: i.password, twoFactorCode: i.twoFactorCode })),
          );
          const all = await db.Account.getAllAccounts();
          const byEmail = new Map(all.map((a) => [String(a.email || '').trim().toLowerCase(), a]));
          for (const item of list) {
            const acc = byEmail.get(item.email.toLowerCase());
            if (!acc) continue;
            savedIds.push(acc.id);
            const tagsToAdd = [...defaultTags, ...(item.tags || [])];
            if (tagsToAdd.length > 0 || item.note !== undefined) {
              const cur = getAccountMeta([acc.id])[acc.id] || { tags: [], note: '' };
              setAccountMeta(acc.id, {
                tags: Array.from(new Set([...cur.tags, ...tagsToAdd])),
                note: item.note !== undefined ? item.note : cur.note,
              });
              IPC.send('accountMetaChange', acc.id);
            }
          }
        }
        return { submitted: list.length, affectedIds: savedIds };
      }

      if (action === 'update_meta') {
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('请指定 accountIds 或 emails');
        const addTags = normStrList(body?.addTags);
        const removeTags = new Set(normStrList(body?.removeTags));
        const setTags = Array.isArray(body?.setTags) ? normStrList(body.setTags) : null;
        const hasNote = typeof body?.note === 'string';
        const appendNote = typeof body?.appendNote === 'string' ? body.appendNote.trim() : '';

        const curMap = getAccountMeta(ids);
        for (const id of ids) {
          const cur = curMap[id] || { tags: [], note: '' };
          let nextTags = setTags !== null ? setTags : [...cur.tags];
          if (addTags.length > 0) nextTags = Array.from(new Set([...nextTags, ...addTags]));
          if (removeTags.size > 0) nextTags = nextTags.filter((t) => !removeTags.has(t));
          let nextNote = hasNote ? String(body.note) : cur.note;
          if (appendNote) {
            nextNote = nextNote.trim() ? `${nextNote}\n${appendNote}` : appendNote;
          }
          setAccountMeta(id, { tags: nextTags, note: nextNote });
          IPC.send('accountMetaChange', id);
        }
        return { updatedCount: ids.length, ids };
      }

      if (action === 'list_groups') {
        return { groups: readGlobalGroups() };
      }

      if (action === 'add_group') {
        const name = String(body?.group || body?.name || '').trim();
        if (!name) throw new Error('请提供分组名 group');
        const groups = Array.from(new Set([...readGlobalGroups(), name]));
        lowDb.set('groups', groups).write();
        IPC.send('groupsChange', groups);
        return { groups };
      }

      if (action === 'rename_group') {
        const oldName = String(body?.oldName || body?.group || '').trim();
        const newName = String(body?.newName || body?.name || '').trim();
        if (!oldName || !newName || oldName === newName || ['全部', '未分组'].includes(newName)) {
          throw new Error('请提供有效的 oldName 和 newName');
        }
        const groups = readGlobalGroups();
        if (groups.includes(newName)) throw new Error(`新分组名称「${newName}」已存在`);
        const nextGroups = Array.from(
          new Set(groups.includes(oldName) ? groups.map((g) => (g === oldName ? newName : g)) : [...groups, newName]),
        );
        const prevMeta = (lowDb.get('accountMeta').value() as Record<string, any>) || {};
        const nextMeta = { ...prevMeta };
        let migratedAccounts = 0;
        for (const [k, meta] of Object.entries(prevMeta)) {
          if (!meta || typeof meta !== 'object') continue;
          const tags = Array.isArray(meta.tags) ? meta.tags : [];
          const running = Array.isArray(meta.runningGroups) ? meta.runningGroups : undefined;
          const times = meta.lastOpenTimeByGroup && typeof meta.lastOpenTimeByGroup === 'object' ? meta.lastOpenTimeByGroup : undefined;
          const hasOldTag = tags.includes(oldName);
          const hasOldRunning = Boolean(running?.includes(oldName));
          const hasOldTime = Boolean(times && Object.prototype.hasOwnProperty.call(times, oldName));
          if (!hasOldTag && !hasOldRunning && !hasOldTime) continue;
          const updated = { ...meta };
          if (hasOldTag) {
            updated.tags = Array.from(new Set(tags.map((t: string) => (t === oldName ? newName : t))));
            migratedAccounts++;
          }
          if (hasOldRunning && running) {
            updated.runningGroups = Array.from(new Set(running.map((g: string) => (g === oldName ? newName : g))));
          }
          if (hasOldTime && times) {
            const copy = { ...times };
            copy[newName] = Math.max(Number(copy[newName] || 0), Number(copy[oldName] || 0));
            delete copy[oldName];
            updated.lastOpenTimeByGroup = copy;
          }
          nextMeta[k] = updated;
        }
        lowDb.set('groups', nextGroups).write();
        lowDb.set('accountMeta', nextMeta).write();
        IPC.send('groupsChange', nextGroups);
        return { ok: true, oldName, newName, migratedAccounts, groups: nextGroups };
      }

      if (action === 'delete_group') {
        if (!body?.confirm) throw new Error('删除分组需传 confirm:true');
        const name = String(body?.group || body?.name || '').trim();
        if (!name) throw new Error('请提供要删除的分组名 group');
        const groups = readGlobalGroups().filter((g) => g !== name);
        lowDb.set('groups', groups).write();
        IPC.send('groupsChange', groups);
        return { groups };
      }

      if (action === 'delete') {
        if (!body?.confirm) throw new Error('删除账号不可恢复，请先向用户确认并传 confirm:true');
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('未找到要删除的账号');
        await db.Account.deleteAccounts(ids);
        return { deletedCount: ids.length, deletedIds: ids };
      }

      throw new Error(`未知 accounts action：${action}`);
    },

    /** 账号批量任务执行、停止、重置、开关浏览器、开启开发者模式、FB 封号检测 */
    async account_tasks(body) {
      const action = String(body?.action || 'run');

      if (action === 'run') {
        const type = String(body?.type || '').trim() as TaskRunType;
        if (!VALID_RUN_TYPES.has(type)) {
          throw new Error(`不支持的任务类型：${type}（可选：${Array.from(VALID_RUN_TYPES).join(', ')}）`);
        }
        if (HIGH_RISK_RUN_TYPES.has(type) && !body?.confirm) {
          throw new Error(`任务 ${type} 会修改账号安全设置、解绑授权或永久清空 Muse 数据，请先向用户确认并传 confirm:true`);
        }
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('请指定 accountIds 或 emails');
        const runOptions = body?.runOptions && typeof body.runOptions === 'object' ? { ...body.runOptions } : {};
        if (type === 'google_pwd') {
          if (typeof body?.newPassword === 'string' && body.newPassword.trim()) {
            runOptions.newPassword = body.newPassword.trim();
          }
          if (body?.newPasswordMap && typeof body.newPasswordMap === 'object') {
            runOptions.newPasswordMap = body.newPasswordMap;
          }
          if (!runOptions.newPassword && !runOptions.newPasswordMap) {
            throw new Error('执行 google_pwd 自动改密码必须提供 newPassword 或 newPasswordMap');
          }
        }
        const targetUrl = typeof body?.targetUrl === 'string' && body.targetUrl.trim() ? body.targetUrl.trim() : undefined;
        await taskManager.run(ids, type, targetUrl, runOptions);
        return { started: true, type, count: ids.length, accountIds: ids };
      }

      if (action === 'stop') {
        const ids = await resolveAccountIds(body);
        if (ids.length > 0) {
          await taskManager.stopTaskByAccountIds(ids);
          for (const id of ids) {
            const acc = await db.Account.getAccountById(id);
            if (acc && (acc.status === AccountStatusEnum.RUNNING || acc.status === AccountStatusEnum.WAITING_FOR_ACTION)) {
              await db.Account.updateAccount(id, { status: AccountStatusEnum.WAITING });
            }
          }
          return { stoppedCount: ids.length, accountIds: ids };
        }
        const all = await db.Account.getAllAccounts();
        const activeIds = all
          .filter((a) => a.status === AccountStatusEnum.RUNNING || a.status === AccountStatusEnum.WAITING_FOR_ACTION)
          .map((a) => Number(a.id));
        if (activeIds.length > 0) {
          await taskManager.stopTaskByAccountIds(activeIds);
          await db.Account.resetRunningAccountsStatus();
        }
        return { stoppedCount: activeIds.length, accountIds: activeIds };
      }

      if (action === 'reset_status') {
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('请指定 accountIds 或 emails');
        await db.Account.updateAccountsInBulk(ids.map((id) => ({ id, status: AccountStatusEnum.WAITING, logs: '' })));
        return { resetCount: ids.length, accountIds: ids };
      }

      if (action === 'open_browsers') {
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('请指定 accountIds 或 emails');
        const engine = String(body?.engine || 'chrome') as 'chrome' | 'firefox';
        const multiUrl = normalizeMultiUrls(body?.urls || body?.url);

        if (engine === 'firefox') {
          await musePoolManager.ensureStarted().catch(() => {});
          const targetUrls = multiUrl
            ? multiUrl.split('\n').filter((u) => !/^chrome(?:-extension)?:\/\//i.test(u))
            : ['https://muse.ai/'];
          const results: Array<{ accountId: number; ok: boolean; error?: string }> = [];
          for (const id of ids) {
            let lastRes: { ok: boolean; error?: string } = { ok: false, error: '未打开' };
            for (let i = 0; i < targetUrls.length; i++) {
              const r = await firefoxPoolManager.openAccountTab(
                id,
                targetUrls[i],
                i === 0 && ids.length === 1,
                i === 0 && ids.length === 1,
                targetUrls.length > 1,
              );
              if (i === 0 || r.ok) lastRes = r;
            }
            results.push({ accountId: id, ok: Boolean(lastRes.ok), error: lastRes.error });
          }
          return { engine: 'firefox', results };
        }

        const accounts = await db.Account.getAccountsByIds(ids);
        const emailOf = Object.fromEntries(accounts.map((a) => [a.id, a.email]));
        const urlMap: Record<number, string> = {};
        if (multiUrl) {
          for (const id of ids) urlMap[id] = multiUrl;
        }
        const openMap = (await taskManager.openBrowsersByIds(ids, urlMap)) || (await spawnFallbackOpen(ids, emailOf, urlMap)) || {};
        return { engine: 'chrome', opened: Object.keys(openMap).map(Number), openMap };
      }

      if (action === 'close_browsers') {
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('请指定 accountIds 或 emails');
        const engine = String(body?.engine || 'all') as 'all' | 'chrome' | 'firefox';
        let closedFirefox = 0;
        if (engine === 'all' || engine === 'firefox') {
          const ffTargets = engine === 'firefox' ? ids : ids.filter((id) => firefoxPoolManager.hasLiveTabForAccount(id));
          if (ffTargets.length > 0) {
            await musePoolManager.ensureStarted().catch(() => {});
            closedFirefox = await firefoxPoolManager.closeAccountTabs(ffTargets);
          }
        }
        if (engine === 'all' || engine === 'chrome') {
          await taskManager.closeBrowsersByIds(ids).catch(() => {});
        }
        return { engine, accountIds: ids, closedFirefox };
      }

      if (action === 'browser_states') {
        const targetIds = await resolveAccountIds(body);
        const all = await db.Account.getAllAccounts();
        const emailById = new Map(all.map((a) => [Number(a.id), String(a.email || '')]));
        const checkIds = targetIds.length > 0 ? targetIds : all.map((a) => Number(a.id));
        const chromeMap = taskManager.getOpenStatesByIds(checkIds) || {};
        const items = checkIds
          .map((id) => {
            const chrome = Boolean(chromeMap[id]);
            const firefox = firefoxPoolManager.hasLiveTabForAccount(id);
            return { accountId: id, email: emailById.get(id) || '', chrome, firefox, open: chrome || firefox };
          })
          .filter((x) => (targetIds.length > 0 ? true : x.open));
        return {
          totalChecked: checkIds.length,
          openCount: items.filter((x) => x.open).length,
          chromeOpenCount: items.filter((x) => x.chrome).length,
          firefoxOpenCount: items.filter((x) => x.firefox).length,
          accounts: items.slice(0, 300),
        };
      }

      if (action === 'enable_dev_mode') {
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('请指定 accountIds 或 emails');
        const concurrency = Number(body?.concurrency) > 0 ? Number(body.concurrency) : 5;
        return enableChromeDevModeForAccounts(ids, { concurrency });
      }

      if (action === 'fb_ban_check_start') {
        const ids = await resolveAccountIds(body);
        if (!ids.length) throw new Error('请指定 accountIds 或 emails');
        return startFbBanCheck({
          accountIds: ids,
          concurrency: Number(body?.concurrency) || undefined,
          tagName: typeof body?.tagName === 'string' ? body.tagName : undefined,
          verificationTagName: typeof body?.verificationTagName === 'string' ? body.verificationTagName : undefined,
          checkFbBan: typeof body?.checkFbBan === 'boolean' ? body.checkFbBan : undefined,
          checkGmailLogin: typeof body?.checkGmailLogin === 'boolean' ? body.checkGmailLogin : undefined,
          checkMuseQuota: typeof body?.checkMuseQuota === 'boolean' ? body.checkMuseQuota : undefined,
        });
      }
      if (action === 'fb_ban_check_stop') {
        return { stopped: await stopFbBanCheck() };
      }
      if (action === 'fb_ban_check_status') {
        return { progress: getFbBanCheckProgress() };
      }
      if (action === 'fb_ban_check_history') {
        const limit = Math.min(200, Math.max(1, Number(body?.limit) || 50));
        const list = getFbBanCheckHistory();
        return { total: list.length, items: list.slice(0, limit) };
      }

      throw new Error(`未知 account_tasks action：${action}`);
    },

    /** 本地密码批量修改、老密码备份查询与一键回滚、2FA 更换备份查询 */
    async passwords(body) {
      const action = String(body?.action || 'list_backups');

      if (action === 'list_backups') {
        const includeSecrets = Boolean(body?.includeSecrets);
        const { backupFilePath, batches } = listPasswordBackupBatches();
        const limit = Math.min(50, Math.max(1, Number(body?.limit) || 20));
        return {
          backupFilePath,
          totalBatches: batches.length,
          batches: batches.slice(0, limit).map((b) => ({
            batchId: b.batchId,
            ts: new Date(b.ts).toISOString(),
            note: b.note || null,
            count: b.items.length,
            items: b.items.map((it) => ({
              accountId: it.accountId,
              email: it.email,
              oldPassword: includeSecrets ? it.oldPassword : maskSecret(it.oldPassword),
              newPassword: includeSecrets ? it.newPassword : maskSecret(it.newPassword),
            })),
          })),
        };
      }

      if (action === 'update_local') {
        if (!body?.confirm) throw new Error('批量修改本地保存的密码需先向用户确认并传 confirm:true');
        const updates: Array<{ id: number; password: string }> = [];
        if (Array.isArray(body?.updates)) {
          for (const u of body.updates) {
            const id = Number(u?.id);
            const pwd = String(u?.password || '').trim();
            if (Number.isInteger(id) && id > 0 && pwd) updates.push({ id, password: pwd });
          }
        } else if (typeof body?.unifiedPassword === 'string' && body.unifiedPassword.trim()) {
          const ids = await resolveAccountIds(body);
          const pwd = body.unifiedPassword.trim();
          for (const id of ids) updates.push({ id, password: pwd });
        }
        if (!updates.length) throw new Error('请提供 updates 数组，或 accountIds + unifiedPassword');

        const existingList = await db.Account.getAccountsByIds(updates.map((u) => u.id));
        const byId = new Map(existingList.map((a) => [Number(a.id), a]));
        const backupItems: PasswordBackupItem[] = [];
        const toUpdate: Array<{ id: number; password: string }> = [];
        for (const u of updates) {
          const acc = byId.get(u.id);
          if (!acc) continue;
          backupItems.push({
            accountId: u.id,
            email: acc.email || '',
            oldPassword: acc.password || '',
            newPassword: u.password,
          });
          toUpdate.push(u);
        }
        if (!toUpdate.length) throw new Error('未找到对应的账号记录');
        const batch = appendPasswordBackupBatch(backupItems, String(body?.note || 'AI 批量修改本地密码'));
        await db.Account.updateAccountsInBulk(toUpdate);
        return {
          updatedCount: toUpdate.length,
          batchId: batch.batchId,
          backupFilePath: getPasswordBackupFilePath(),
        };
      }

      if (action === 'restore_backup') {
        if (!body?.confirm) throw new Error('回滚老密码需先向用户确认并传 confirm:true');
        const batchId = String(body?.batchId || '').trim();
        const batch = findPasswordBackupBatch(batchId);
        if (!batch) throw new Error(`未找到备份批次：${batchId}`);
        const filterIds = normIdList(body?.accountIds);
        const targets = filterIds.length > 0
          ? batch.items.filter((it) => filterIds.includes(Number(it.accountId)))
          : batch.items;
        if (!targets.length) throw new Error('该批次中没有可恢复的账号');
        const existingList = await db.Account.getAccountsByIds(targets.map((t) => Number(t.accountId)));
        const byId = new Map(existingList.map((a) => [Number(a.id), a]));
        const preBackup: PasswordBackupItem[] = [];
        const toUpdate: Array<{ id: number; password: string }> = [];
        for (const t of targets) {
          const acc = byId.get(Number(t.accountId));
          if (!acc) continue;
          preBackup.push({
            accountId: Number(t.accountId),
            email: acc.email || t.email,
            oldPassword: acc.password || '',
            newPassword: t.oldPassword,
          });
          toUpdate.push({ id: Number(t.accountId), password: t.oldPassword });
        }
        if (!toUpdate.length) throw new Error('备份中的账号在数据库中已不存在');
        appendPasswordBackupBatch(preBackup, `AI 回滚老密码（来自 ${batchId}）`);
        await db.Account.updateAccountsInBulk(toUpdate);
        return { restoredCount: toUpdate.length, batchId };
      }

      if (action === 'list_2fa_backups') {
        const filePath = getGoogle2FABackupPath();
        const includeSecrets = Boolean(body?.includeSecrets);
        const limit = Math.min(100, Math.max(1, Number(body?.limit) || 30));
        if (!existsSync(filePath)) return { backupFilePath: filePath, total: 0, records: [] };
        const lines = readFileSync(filePath, 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const parsed = lines
          .slice(-limit)
          .reverse()
          .map((l) => {
            try {
              const r = JSON.parse(l);
              return {
                ...r,
                oldSecret: includeSecrets ? r.oldSecret : maskSecret(r.oldSecret),
                newSecret: includeSecrets ? r.newSecret : maskSecret(r.newSecret),
              };
            } catch {
              return { raw: l };
            }
          });
        return { backupFilePath: filePath, total: lines.length, records: parsed };
      }

      throw new Error(`未知 passwords action：${action}`);
    },

    /** Muse 邀约码库管理 */
    async muse_invites(body) {
      const action = String(body?.action || 'state');

      if (action === 'state') {
        return getMuseInvitePoolState();
      }
      if (action === 'add_codes') {
        const rawText = Array.isArray(body?.codes) ? body.codes.join('\n') : String(body?.rawText || body?.codes || '');
        if (!rawText.trim()) throw new Error('请提供 codes 或 rawText');
        const maxUses = Number(body?.maxUses) > 0 ? Number(body.maxUses) : undefined;
        return addMuseInviteCodes(rawText, maxUses);
      }
      if (action === 'remove_code') {
        if (!body?.confirm) throw new Error('删除邀约码需传 confirm:true');
        const code = String(body?.code || '').trim();
        if (!code) throw new Error('请提供 code');
        return removeMuseInviteCode(code);
      }
      if (action === 'update_max_uses') {
        const maxUses = Number(body?.maxUses);
        if (!Number.isFinite(maxUses) || maxUses <= 0) throw new Error('请提供有效的 maxUses');
        return updateMuseInviteMaxUses({
          code: typeof body?.code === 'string' && body.code.trim() ? body.code.trim() : undefined,
          maxUses,
        });
      }
      if (action === 'clear_exhausted') {
        if (!body?.confirm) throw new Error('清理已用尽邀约码需传 confirm:true');
        return clearExhaustedMuseInviteCodes();
      }
      if (action === 'transfer_collected_to_pool') {
        const maxUses = Number(body?.maxUses) > 0 ? Number(body.maxUses) : undefined;
        return transferCollectedCodesToRedeemPool(maxUses);
      }
      if (action === 'reset_redemptions') {
        if (!body?.confirm) throw new Error('重置账号兑现记录需传 confirm:true');
        const emails = normStrList(body?.emails);
        if (!emails.length) throw new Error('请提供 emails');
        return resetMuseAccountRedemptions(emails);
      }
      if (action === 'remove_collected') {
        if (!body?.confirm) throw new Error('删除已收集邀约码需传 confirm:true');
        const code = String(body?.code || '').trim();
        if (!code) throw new Error('请提供 code');
        return removeCollectedMuseInviteCode(code);
      }
      if (action === 'clear_collected') {
        if (!body?.confirm) throw new Error('清空全部已收集邀约码需传 confirm:true');
        return clearCollectedMuseInviteCodes();
      }

      throw new Error(`未知 muse_invites action：${action}`);
    },

    /** 应用全局设置读取与修改（并发数、运行开关、自动关窗、人工人机验证、路径、防抢焦点等） */
    async settings(body) {
      const action = String(body?.action || 'get');

      if (action === 'get') {
        const s = await db.Settings.getSettings();
        return {
          settings: s,
          baseDataPath: ensureBaseDataPath(),
          focusGuard: getFocusGuardStatus(),
        };
      }

      if (action === 'update') {
        const patch = body?.patch && typeof body.patch === 'object' ? { ...body.patch } : {};
        if (Object.keys(patch).length === 0) throw new Error('请提供要修改的 patch 对象');
        if (patch.maxConcurrentTasks !== undefined) {
          const n = Math.floor(Number(patch.maxConcurrentTasks));
          if (!Number.isFinite(n) || n < 1 || n > 20) {
            throw new Error('maxConcurrentTasks 必须在 1~20 之间');
          }
          patch.maxConcurrentTasks = n;
        }
        await db.Settings.updateSettings(patch);
        const latest = await db.Settings.getSettings();
        return { updated: true, settings: latest };
      }

      if (action === 'focus_guard_status') {
        return getFocusGuardStatus();
      }

      if (action === 'focus_guard_pause') {
        const minutes = Number(body?.minutes ?? 0);
        return pauseFocusGuard(Number.isFinite(minutes) ? minutes : 0);
      }

      throw new Error(`未知 settings action：${action}`);
    },
  };
}
