/**
 * AI 操作接口扩展：覆盖多模式工作台（Flow生视频 / Flow生图 / GPT生图 / Dola生视频 / RH生视频 · Chrome/火狐双引擎 · 强制使用 · 任务表 · 审核 · VK 回传）全部操作
 */
import { existsSync } from 'node:fs';
import { db } from '@main/db/DBServer';
import { firefoxPoolManager } from '@main/firefoxPool/manager';
import { getAccountMeta } from '@main/helpers/metaStore';
import { flowPoolManager } from '@main/flowPool/manager';
import type { FlowRow, FlowWorkbenchKind } from '@main/flowPool/types';

function normWorkbenchKind(raw: unknown): FlowWorkbenchKind {
  return raw === 'image' || raw === 'gpt_image' || raw === 'dola_video' || raw === 'rh_video' ? raw : 'video';
}

function toNumberList(body: any): number[] {
  if (Array.isArray(body?.accountIds)) {
    return Array.from(new Set(body.accountIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)));
  }
  if (body?.accountId != null) {
    const n = Number(body.accountId);
    if (Number.isInteger(n) && n > 0) return [n];
  }
  return [];
}

async function resolveAccountIdsFromBody(body: any): Promise<number[]> {
  const ids = new Set<number>(toNumberList(body));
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
    for (const acc of all) {
      const em = String(acc.email || '').trim().toLowerCase();
      if (em && emailSet.has(em) && Number.isInteger(Number(acc.id))) {
        ids.add(Number(acc.id));
      }
    }
  }
  return Array.from(ids);
}

function resolveRowIds(body: any, rows: FlowRow[]): string[] {
  const ids = new Set<string>();
  if (Array.isArray(body?.rowIds)) {
    for (const id of body.rowIds) {
      const s = String(id || '').trim();
      if (s) ids.add(s);
    }
  }
  if (body?.rowId) {
    const s = String(body.rowId).trim();
    if (s) ids.add(s);
  }
  if (Array.isArray(body?.groupNames) || body?.groupName) {
    const rawNames: string[] = [
      ...(Array.isArray(body?.groupNames) ? body.groupNames : []),
      ...(body?.groupName ? [body.groupName] : []),
    ].map((x) => String(x || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim().toLowerCase());
    const nameSet = new Set(rawNames.filter(Boolean));
    for (const r of rows) {
      const gk = String(r.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim().toLowerCase();
      if (nameSet.has(gk)) ids.add(r.id);
    }
  }
  return Array.from(ids);
}

function resolveSingleRow(body: any, rows: FlowRow[]): FlowRow {
  const rowId = String(body?.rowId || body?.sourceRowId || '').trim();
  if (rowId) {
    const hit = rows.find((r) => r.id === rowId);
    if (hit) return hit;
  }
  const groupName = String(body?.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim().toLowerCase();
  if (groupName) {
    const hit = rows.find(
      (r) => String(r.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim().toLowerCase() === groupName,
    );
    if (hit) return hit;
  }
  throw new Error('未找到匹配的任务行，请传入有效的 rowId 或 groupName');
}

function summarizeRow(r: FlowRow, includePromptVersions = false, globalMode: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES' = 'VIDEO_REFERENCES') {
  return {
    id: r.id,
    groupName: r.groupName,
    imageName: r.imageName,
    imagePath: r.imagePath || null,
    flippedPath: r.flippedPath || null,
    uploadName: r.uploadName || null,
    endImageName: r.endImageName || null,
    endImagePath: r.endImagePath || null,
    endFlippedPath: r.endFlippedPath || null,
    endUploadName: r.endUploadName || null,
    extraImageNames: Array.isArray(r.extraImageNames) ? r.extraImageNames : [],
    extraImagePaths: Array.isArray(r.extraImagePaths) ? r.extraImagePaths : [],
    audioName: r.audioName || null,
    audioPath: r.audioPath || null,
    audioStartSec: r.audioStartSec ?? null,
    audioEndSec: r.audioEndSec ?? null,
    rhRemoteTaskId: r.rhRemoteTaskId || null,
    dolaConversationId: r.dolaConversationId || null,
    hasDualImages: Boolean(r.endImageName || r.endImagePath),
    mode: r.mode || null,
    effectiveMode: r.mode || globalMode,
    status: r.status,
    attempts: r.attempts,
    uploadAttempts: r.uploadAttempts || 0,
    message: r.message || null,
    accountId: r.accountId ?? null,
    accountEmail: r.accountEmail || null,
    outputPath: r.outputPath || null,
    outputCount: r.outputPaths?.length || (r.outputPath ? 1 : 0),
    outputPaths: r.outputPaths || (r.outputPath ? [r.outputPath] : []),
    replaceOld: r.replaceOld !== false,
    forceRegenerate: Boolean(r.forceRegenerate),
    pendingRegenAfterRun: Boolean(r.pendingRegenAfterRun),
    regenCount: r.regenCount || 0,
    roundTarget: r.roundTarget || 1,
    roundDone: r.roundDone || 0,
    reviewStatus: r.reviewStatus || null,
    rejectedOutputPath: r.rejectedOutputPath || null,
    vkReturnState: r.vkReturnState || null,
    vkDeliveredAt: r.vkDeliveredAt || null,
    activePromptVersion: r.activePromptVersion || 1,
    promptVersionCount: r.promptVersions?.length || 1,
    prompt: r.prompt,
    spokenScript: r.spokenScript || null,
    ...(includePromptVersions
      ? {
          promptVersions: r.promptVersions || [],
          videoPromptVersions: r.videoPromptVersions || {},
        }
      : {}),
  };
}

export function createFlowHandlers(): Record<string, (body: any) => Promise<any>> {
  return {
    /** Flow 总览 / 查任务行 / 查账号池 / 查设置 / 查日志 */
    async flow_overview(body) {
      const action = String(body?.action || 'summary');
      const st = flowPoolManager.getState();

      if (action === 'summary') {
        const counts = {
          total: st.rows.length,
          pending: 0,
          assigned: 0,
          running: 0,
          done: 0,
          generated: 0,
          failed: 0,
          missingImage: 0,
          dualImageCount: 0,
          frameModeCount: 0,
          forceRegen: 0,
          reviewPass: 0,
          reviewUsable: 0,
          reviewReject: 0,
          vkReturnPending: 0,
          vkReturnRunning: 0,
        };
        for (const r of st.rows) {
          counts[r.status] = (counts[r.status] || 0) + 1;
          if (!r.imagePath || (Boolean(r.endImageName) && !r.endImagePath)) counts.missingImage++;
          if (r.endImageName || r.endImagePath) counts.dualImageCount++;
          if ((r.mode || st.settings.mode) === 'VIDEO_FRAMES') counts.frameModeCount++;
          if (r.forceRegenerate) counts.forceRegen++;
          if (r.reviewStatus === 'pass') counts.reviewPass++;
          else if (r.reviewStatus === 'usable') counts.reviewUsable++;
          else if (r.reviewStatus === 'reject') counts.reviewReject++;
          if (r.vkReturnState === 'pending_regen') counts.vkReturnPending++;
          else if (r.vkReturnState === 'running_regen') counts.vkReturnRunning++;
        }
        const logLimit = Math.min(200, Math.max(0, Number(body?.logLimit ?? 25)));
        return {
          running: st.running,
          paused: st.paused,
          anyTabRunning: Boolean(st.anyTabRunning),
          activeTaskTabId: st.activeTaskTabId || null,
          taskTabs: st.taskTabs || [],
          currentTaskOutputDir: st.currentTaskOutputDir || flowPoolManager.getEffectiveOutputDir(false) || null,
          serverListening: st.serverListening,
          serverError: st.serverError || null,
          strayClients: st.strayClients,
          consecutiveFailures: st.consecutiveFailures,
          alert: st.alert || null,
          lastVkReturnReceipt: st.lastVkReturnReceipt || null,
          rowCounts: counts,
          activeSlots: st.slots,
          firefoxFlow: flowPoolManager.firefoxFlowStatus(),
          settingsSummary: {
            workbenchKind: st.settings.workbenchKind || 'video',
            materialDir: st.settings.materialDir,
            outputDir: st.settings.outputDir,
            outputBatchMode: st.settings.outputBatchMode || 'date_batch',
            currentBatchSubdir: st.settings.currentBatchSubdir || '',
            forceUseAccounts: Boolean(st.settings.forceUseAccounts),
            clearBeforeBatch: Boolean(st.settings.clearBeforeBatch),
            backgroundLaunch: Boolean(st.settings.backgroundLaunch),
            model: st.settings.model,
            aspectRatio: st.settings.aspectRatio,
            duration: st.settings.duration,
            mode: st.settings.mode,
            resolution: st.settings.resolution,
            maxConcurrent: st.settings.maxConcurrent,
            batchSize: st.settings.batchSize,
            maxPerAccount: st.settings.maxPerAccount,
            maxPerChunk: st.settings.maxPerChunk,
            imageBrowserEngine: st.settings.imageBrowserEngine || 'chrome',
            imageModel: st.settings.imageModel || 'nano_banana_2_1',
            imageThinkingLevel: st.settings.imageThinkingLevel || 'low',
            imageAspectRatio: st.settings.imageAspectRatio || '9:16',
            imageCount: st.settings.imageCount || 2,
            imageDownloadRes: st.settings.imageDownloadRes || '2K',
            imageFallback1k: Boolean(st.settings.imageFallback1k),
            imageUploadCompressMode: st.settings.imageUploadCompressMode || 'original',
            imagePerAccountConcurrency: st.settings.imagePerAccountConcurrency ?? 3,
            imageSubmitDelaySec: st.settings.imageSubmitDelaySec ?? 2,
            imageMaxConcurrent: st.settings.imageMaxConcurrent ?? st.settings.maxConcurrent,
            imageBatchSize: st.settings.imageBatchSize ?? st.settings.imageMaxConcurrent ?? st.settings.batchSize,
            imageRoundBatchSize: st.settings.imageRoundBatchSize ?? 100,
            imageMaxPerAccount: st.settings.imageMaxPerAccount ?? 0,
            gptAspectRatio: st.settings.gptAspectRatio || 'auto',
            gptPerChat: st.settings.gptPerChat ?? 15,
            gptMaxPerAccount: st.settings.gptMaxPerAccount ?? 0,
            gptCollageMode: st.settings.gptCollageMode || 'smart',
            gptWebSearch: Boolean(st.settings.gptWebSearch),
            dolaModel: st.settings.dolaModel || 'Seedance 2.0 Fast',
            dolaDuration: st.settings.dolaDuration ?? 5,
            dolaAspectRatio: st.settings.dolaAspectRatio || '9:16',
            dolaMaxPerAccount: st.settings.dolaMaxPerAccount ?? 0,
            rhModule: st.settings.rhModule || 'multi',
            rhDuration: st.settings.rhDuration ?? 10,
            rhResolutionMp: st.settings.rhResolutionMp ?? 1.5,
            rhAspectRatio: st.settings.rhAspectRatio || '9:16',
            rhPlus: Boolean(st.settings.rhPlus),
            rhMaxPerAccount: st.settings.rhMaxPerAccount ?? 0,
            rhDefaultAudioPath: st.settings.rhDefaultAudioPath || null,
            maxRetries: st.settings.maxRetries,
            generateRounds: st.settings.generateRounds || 1,
            multiRoundMode: st.settings.multiRoundMode || 'by_round',
            startOrderMode: st.settings.startOrderMode || 'continue',
            activeBatchId: st.settings.activeBatchId || null,
            selectedAccountCount: st.settings.accountIds?.length || 0,
            enabledGroups: st.settings.enabledGroups || [],
            excludedGroups: st.settings.excludedGroups || [],
          },
          recentLogs: logLimit > 0 ? st.logs.slice(-logLimit) : [],
        };
      }

      if (action === 'list_rows') {
        let rows = st.rows.slice();
        if (body?.status) {
          const want = new Set(String(body.status).split(/[,，\s]+/).filter(Boolean));
          rows = rows.filter((r) => want.has(r.status));
        }
        if (body?.onlyFailed === true) {
          rows = rows.filter((r) => r.status === 'failed');
        }
        if (body?.missingImage === true) {
          rows = rows.filter((r) => !r.imagePath || (Boolean(r.endImageName) && !r.endImagePath));
        }
        if (body?.onlyDualImage === true) {
          rows = rows.filter((r) => Boolean(r.endImageName || r.endImagePath));
        }
        if (body?.rowMode === 'VIDEO_FRAMES' || body?.rowMode === 'VIDEO_REFERENCES') {
          rows = rows.filter((r) => (r.mode || st.settings.mode) === body.rowMode);
        }
        if (body?.forceRegenerate === true) {
          rows = rows.filter((r) => Boolean(r.forceRegenerate));
        }
        if (body?.reviewStatus) {
          const want = String(body.reviewStatus);
          rows = rows.filter((r) => (want === 'none' ? !r.reviewStatus : r.reviewStatus === want));
        }
        if (body?.vkReturnState) {
          const want = String(body.vkReturnState);
          rows = rows.filter((r) => r.vkReturnState === want);
        }
        if (body?.search) {
          const kw = String(body.search).trim().toLowerCase();
          rows = rows.filter(
            (r) =>
              r.groupName.toLowerCase().includes(kw) ||
              r.imageName.toLowerCase().includes(kw) ||
              (r.endImageName || '').toLowerCase().includes(kw) ||
              r.prompt.toLowerCase().includes(kw) ||
              (r.spokenScript || '').toLowerCase().includes(kw) ||
              (r.message || '').toLowerCase().includes(kw),
          );
        }
        const total = rows.length;
        const offset = Math.max(0, Number(body?.offset || 0));
        const limit = Math.min(500, Math.max(1, Number(body?.limit || 100)));
        const includeVersions = body?.includePromptVersions === true;
        return {
          total,
          offset,
          limit,
          rows: rows.slice(offset, offset + limit).map((r) => summarizeRow(r, includeVersions, st.settings.mode)),
        };
      }

      if (action === 'get_row') {
        const row = resolveSingleRow(body, st.rows);
        return { row: summarizeRow(row, true, st.settings.mode) };
      }

      if (action === 'list_accounts') {
        const slotByAcc = new Map(st.slots.map((s) => [s.accountId, s]));
        const allIds = Array.from(
          new Set([
            ...(st.settings.accountIds || []),
            ...Object.keys(st.accountStates || {}).map(Number),
            ...Object.keys(st.accountRecords || {}).map(Number),
          ]),
        ).filter((n) => Number.isInteger(n) && n > 0);

        const [dbAccounts, metaMap, ffState] = await Promise.all([
          db.Account.getAllAccounts().catch(() => []),
          Promise.resolve(getAccountMeta(allIds)),
          firefoxPoolManager.getState().catch(() => null),
        ]);
        const emailById = new Map<number, string>();
        for (const a of dbAccounts) emailById.set(Number(a.id), String(a.email || ''));
        const ffBindings = (ffState?.bindings || {}) as Record<string, any>;

        const selectedSet = new Set(st.settings.accountIds || []);
        const today = new Date();
        const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

        let list = allIds.map((id) => {
          const stateInfo = st.accountStates?.[id];
          const rec = st.accountRecords?.[id];
          const slot = slotByAcc.get(id);
          const meta = metaMap[id];
          const ffBind = ffBindings[`acc:${id}`] || ffBindings[String(id)];
          const cleanTags = Array.isArray(meta?.tags)
            ? meta.tags.filter((t: string) => t && !/^\u200bord:/i.test(String(t)))
            : [];
          return {
            accountId: id,
            selectedInPool: selectedSet.has(id),
            email: slot?.email || emailById.get(id) || null,
            tags: cleanTags,
            firefoxBound: Boolean(ffBind),
            firefoxInstanceId: ffBind?.ffInstanceId || null,
            state: stateInfo?.state || (slot ? 'active' : 'idle'),
            message: stateInfo?.message || slot?.message || null,
            points: slot?.points ?? stateInfo?.points ?? rec?.lastPoints ?? null,
            phase: slot?.phase || null,
            browserEngine: slot?.browserEngine || null,
            assignedCount: slot?.assignedTotal ?? stateInfo?.assignedCount ?? 0,
            doneCount: slot?.doneCount ?? stateInfo?.doneCount ?? 0,
            failCount: slot?.failCount ?? stateInfo?.failCount ?? 0,
            totalGenerated: rec?.totalGenerated || 0,
            dayKey: rec?.dayKey || null,
            dayGenerated: rec?.dayGenerated || 0,
            projectGenerated: rec?.projectGenerated || 0,
            lastProjectUrl: rec?.lastProjectUrl || null,
            exhaustedAt: rec?.exhaustedAt || null,
            pointsResetTime: rec?.pointsResetTime || null,
            abnormalCount: rec?.abnormalCount || 0,
            lastAbnormalDay: rec?.lastAbnormalDay || null,
            abnormalRelieved: Boolean(rec?.abnormalRelieved),
            abnormalForceBypassDay: rec?.abnormalForceBypassDay || null,
            forceBypassActiveToday: rec?.abnormalForceBypassDay === todayStr,
            imageTotalGenerated: rec?.imageTotalGenerated || 0,
            imageDayKey: rec?.imageDayKey || null,
            imageDayGenerated: rec?.imageDayGenerated || 0,
            imageExhaustedAt: rec?.imageExhaustedAt || null,
            lastImageProjectUrl: rec?.lastImageProjectUrl || null,
            imageProjectUploadedImages: rec?.imageProjectUploadedImages || [],
            gptDayGenerated: rec?.gptDayGenerated || 0,
            gptTotalGenerated: rec?.gptTotalGenerated || 0,
            gptQuotaResetAt: rec?.gptQuotaResetAt || null,
            gptQuotaResetHint: rec?.gptQuotaResetHint || null,
            dolaPoints: rec?.dolaPoints ?? null,
            dolaDayGenerated: rec?.dolaDayGenerated || 0,
            dolaExhaustedUtcDay: rec?.dolaExhaustedUtcDay || null,
            rhPoints: rec?.rhPoints ?? null,
            rhDayGenerated: rec?.rhDayGenerated || 0,
            rhExhaustedAt: rec?.rhExhaustedAt || null,
            lastError: rec?.lastError || null,
          };
        });

        if (body?.onlySelected === true) list = list.filter((a) => a.selectedInPool);
        if (body?.state) list = list.filter((a) => a.state === String(body.state));
        if (body?.onlyAbnormal === true) list = list.filter((a) => a.abnormalCount > 0 && !a.abnormalRelieved);
        if (body?.onlyCooldown === true) list = list.filter((a) => a.state === 'cooldown' || Boolean(a.exhaustedAt) || Boolean(a.imageExhaustedAt));
        if (body?.onlyForceBypass === true) list = list.filter((a) => a.forceBypassActiveToday);
        if (body?.onlyImageExhausted === true) list = list.filter((a) => Boolean(a.imageExhaustedAt));
        if (body?.group) {
          const gkw = String(body.group).trim().toLowerCase();
          list = list.filter((a) => a.tags.some((t: string) => t.toLowerCase().includes(gkw)));
        }
        if (body?.search) {
          const kw = String(body.search).trim().toLowerCase();
          list = list.filter(
            (a) =>
              String(a.accountId).includes(kw) ||
              (a.email || '').toLowerCase().includes(kw) ||
              a.tags.some((t: string) => t.toLowerCase().includes(kw)) ||
              (a.lastError || '').toLowerCase().includes(kw),
          );
        }
        const limit = Math.min(500, Math.max(1, Number(body?.limit || 200)));
        return {
          workbenchKind: st.settings.workbenchKind || 'video',
          forceUseAccounts: Boolean(st.settings.forceUseAccounts),
          total: list.length,
          activeSlotCount: st.slots.length,
          activeBatchId: st.settings.activeBatchId || null,
          accountBatches: st.settings.accountBatches || [],
          enabledGroups: st.settings.enabledGroups || [],
          excludedGroups: st.settings.excludedGroups || [],
          accounts: list.slice(0, limit),
        };
      }

      if (action === 'firefox_status') {
        return flowPoolManager.firefoxFlowStatus();
      }

      if (action === 'get_settings') {
        return {
          settings: st.settings,
          effectiveOutputDir: flowPoolManager.getEffectiveOutputDir(false),
          currentTaskOutputDir: st.currentTaskOutputDir || null,
        };
      }

      if (action === 'logs') {
        const limit = Math.min(500, Math.max(1, Number(body?.limit || 100)));
        const level = body?.level ? String(body.level) : '';
        const logs = level ? st.logs.filter((l) => l.level === level) : st.logs;
        return { total: logs.length, logs: logs.slice(-limit) };
      }

      throw new Error('未知 action，支持：summary / list_rows / get_row / list_accounts / firefox_status / get_settings / logs');
    },

    /** Flow 任务标签页、目录绑定、文件整理与设置修改 */
    async flow_tabs(body) {
      const action = String(body?.action || '');
      if (action === 'list') {
        const st = flowPoolManager.getState();
        return { activeTaskTabId: st.activeTaskTabId, taskTabs: st.taskTabs || [] };
      }
      if (action === 'switch') {
        const tabId = String(body?.tabId || '').trim();
        if (!tabId) throw new Error('请传入 tabId');
        flowPoolManager.switchTaskTab(tabId);
        const st = flowPoolManager.getState();
        return { ok: true, activeTaskTabId: st.activeTaskTabId, taskTabs: st.taskTabs || [] };
      }
      if (action === 'switch_workbench') {
        const kind = normWorkbenchKind(body?.kind);
        flowPoolManager.switchWorkbenchKind(kind);
        const st = flowPoolManager.getState();
        return {
          ok: true,
          workbenchKind: st.settings.workbenchKind || kind,
          activeTaskTabId: st.activeTaskTabId,
          taskTabs: st.taskTabs || [],
          selectedAccountCount: st.settings.accountIds?.length || 0,
        };
      }
      if (action === 'add') {
        const kind = body?.kind ? normWorkbenchKind(body.kind) : undefined;
        const tab = flowPoolManager.addTaskTab(body?.name ? String(body.name) : undefined, kind);
        const st = flowPoolManager.getState();
        return { ok: true, tab, activeTaskTabId: st.activeTaskTabId, taskTabs: st.taskTabs || [] };
      }
      if (action === 'rename') {
        const tabId = String(body?.tabId || '').trim();
        const name = String(body?.name || '').trim();
        if (!tabId || !name) throw new Error('请传入 tabId 和 name');
        flowPoolManager.renameTaskTab(tabId, name);
        return { ok: true, tabId, name };
      }
      if (action === 'move') {
        const tabId = String(body?.tabId || '').trim();
        const direction = Number(body?.direction);
        if (!tabId || !Number.isFinite(direction) || direction === 0) throw new Error('请传入 tabId 和 direction（-1 左移 / 1 右移）');
        flowPoolManager.moveTaskTab(tabId, direction);
        const st = flowPoolManager.getState();
        return { ok: true, taskTabs: st.taskTabs || [] };
      }
      if (action === 'delete') {
        if (body?.confirm !== true) throw new Error('删除任务标签需要传入 confirm: true 确认');
        const tabId = String(body?.tabId || '').trim();
        if (!tabId) throw new Error('请传入 tabId');
        flowPoolManager.deleteTaskTab(tabId);
        const st = flowPoolManager.getState();
        return { ok: true, activeTaskTabId: st.activeTaskTabId, taskTabs: st.taskTabs || [] };
      }
      if (action === 'bind_output_dir') {
        const folder = String(body?.folder || '').trim();
        if (!folder) throw new Error('请传入要绑定的保存目录绝对路径 folder');
        flowPoolManager.bindTaskOutputDir(folder);
        return { ok: true, folder };
      }
      if (action === 'new_batch_folder') {
        return flowPoolManager.createNewBatchFolder();
      }
      if (action === 'organize_output_dir') {
        return flowPoolManager.organizeCurrentBatchToSubdir(body?.targetSubdir ? String(body.targetSubdir) : undefined);
      }
      if (action === 'organize_task_media') {
        const execute = body?.execute === true;
        if (execute && body?.confirm !== true) {
          throw new Error('实际移动整理媒体文件需要同时传入 execute: true 和 confirm: true（不传 confirm 时请先用 execute: false 预览）');
        }
        const suiteNames = Array.isArray(body?.suiteNames) ? body.suiteNames.map(String) : undefined;
        const sourceRoot = body?.sourceRoot ? String(body.sourceRoot) : undefined;
        return flowPoolManager.organizeTaskMedia(execute, suiteNames, sourceRoot);
      }
      if (action === 'update_settings') {
        const patch = body?.patch && typeof body.patch === 'object' ? body.patch : null;
        if (!patch) throw new Error('请传入 patch 对象');
        flowPoolManager.updateSettings(patch);
        return { ok: true, settings: flowPoolManager.getState().settings };
      }
      throw new Error(
        '未知 action，支持：list / switch / switch_workbench / add / rename / move / delete / bind_output_dir / new_batch_folder / organize_output_dir / organize_task_media / update_settings',
      );
    },

    /** Flow 任务行管理：粘贴/删除/查找素材/检测成片/改词/版本切换/换图/拆分/翻转/重置/标记问题行 */
    async flow_rows(body) {
      const action = String(body?.action || '');
      const st = flowPoolManager.getState();

      if (action === 'set_rows') {
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        if (!rows.length) throw new Error('请传入非空的 rows 数组（每项需包含 imageName, groupName, prompt）');
        const mode = body?.mode === 'append' ? 'append' : 'replace';
        if (mode === 'replace' && st.rows.length > 0 && body?.confirm !== true) {
          throw new Error(`当前任务标签已有 ${st.rows.length} 行，覆盖模式需要传入 confirm: true 确认（或改用 mode: "append" 追加）`);
        }
        const cleanRows = rows.map((r: any) => {
          const rowMode =
            r?.mode === 'VIDEO_FRAMES' || r?.mode === 'VIDEO_REFERENCES'
              ? (r.mode as 'VIDEO_FRAMES' | 'VIDEO_REFERENCES')
              : undefined;
          const endImageName = String(r?.endImageName || r?.end_image_name || '').trim();
          const extraImageNames = Array.isArray(r?.extraImageNames)
            ? r.extraImageNames.map((x: any) => String(x || '').trim()).filter(Boolean)
            : [];
          return {
            imageName: String(r?.imageName || '').trim(),
            ...(endImageName ? { endImageName } : {}),
            ...(extraImageNames.length ? { extraImageNames } : {}),
            ...(rowMode ? { mode: rowMode } : {}),
            groupName: String(r?.groupName || '').trim(),
            prompt: String(r?.prompt || '').trim(),
            ...(r?.spokenScript != null ? { spokenScript: String(r.spokenScript) } : {}),
          };
        });
        flowPoolManager.setRows(cleanRows, mode, body?.opts && typeof body.opts === 'object' ? body.opts : undefined);
        const after = flowPoolManager.getState();
        return {
          ok: true,
          mode,
          inputCount: cleanRows.length,
          totalRows: after.rows.length,
          dualImageCount: after.rows.filter((r) => Boolean(r.endImageName || r.endImagePath)).length,
          missingImage: after.rows.filter((r) => !r.imagePath || (Boolean(r.endImageName) && !r.endImagePath)).length,
          generated: after.rows.filter((r) => r.status === 'generated' || r.status === 'done').length,
        };
      }

      if (action === 'delete_rows') {
        if (body?.confirm !== true) throw new Error('删除任务行需要传入 confirm: true 确认');
        const ids = resolveRowIds(body, st.rows);
        if (!ids.length) throw new Error('请传入要删除的 rowIds 或 groupNames');
        flowPoolManager.deleteRows(ids);
        return { ok: true, deletedCount: ids.length, remaining: flowPoolManager.getState().rows.length };
      }

      if (action === 'find_assets') {
        if (body?.materialDir) {
          const dir = String(body.materialDir).trim();
          if (!existsSync(dir)) throw new Error(`素材目录不存在：${dir}`);
          flowPoolManager.updateSettings({ materialDir: dir });
        }
        return flowPoolManager.findAssets();
      }

      if (action === 'refresh_images') {
        return flowPoolManager.refreshImages();
      }

      if (action === 'check_generated') {
        if (body?.folder) {
          const folder = String(body.folder).trim();
          if (!existsSync(folder)) throw new Error(`文件夹不存在：${folder}`);
          return { ...flowPoolManager.checkGeneratedInFolder(folder), folder };
        }
        return flowPoolManager.checkGenerated();
      }

      if (action === 'update_row') {
        const target = resolveSingleRow(body, st.rows);
        const rawRowMode =
          body?.rowMode !== undefined
            ? body.rowMode
            : body?.mode === 'VIDEO_FRAMES' || body?.mode === 'VIDEO_REFERENCES' || body?.mode === '' || body?.mode === null || body?.mode === 'global'
              ? body.mode
              : undefined;
        const normalizedRowMode =
          rawRowMode === undefined
            ? undefined
            : rawRowMode === 'VIDEO_FRAMES' || rawRowMode === 'VIDEO_REFERENCES'
              ? rawRowMode
              : '';
        const res = await flowPoolManager.updateRowFromReview({
          rowId: target.id,
          prompt: body?.prompt !== undefined ? String(body.prompt) : undefined,
          imageName: body?.imageName !== undefined ? String(body.imageName) : undefined,
          imagePath: body?.imagePath !== undefined ? String(body.imagePath) : undefined,
          endImageName: body?.endImageName !== undefined ? String(body.endImageName) : undefined,
          endImagePath: body?.endImagePath !== undefined ? String(body.endImagePath) : undefined,
          clearEndImage: body?.clearEndImage === true,
          mode: normalizedRowMode,
          groupName: body?.newGroupName !== undefined ? String(body.newGroupName) : undefined,
          sourceRowId: body?.sourceRowId ? String(body.sourceRowId) : undefined,
          sourcePrompt: body?.sourcePrompt !== undefined ? String(body.sourcePrompt) : undefined,
          markRegen: body?.markRegen === true,
          autoStart: body?.autoStart === true,
          fromStart: typeof body?.fromStart === 'boolean' ? body.fromStart : undefined,
          keepOldVideo: typeof body?.keepOldVideo === 'boolean' ? body.keepOldVideo : undefined,
          targetVersion: body?.targetVersion != null ? Number(body.targetVersion) : undefined,
        });
        return { ok: res.ok, row: summarizeRow(res.row, true, flowPoolManager.getState().settings.mode) };
      }

      if (action === 'set_row_image') {
        const target = resolveSingleRow(body, st.rows);
        const imagePath = String(body?.imagePath || body?.endImagePath || '').trim();
        if (!imagePath) throw new Error('请传入图片绝对路径 imagePath');
        const slot = body?.slot === 'end' ? 'end' : 'primary';
        return flowPoolManager.setRowImage(target.id, imagePath, slot);
      }

      if (action === 'set_end_image_by_name') {
        const target = resolveSingleRow(body, st.rows);
        const endImageName = String(body?.endImageName ?? body?.imageName ?? '').trim();
        return flowPoolManager.setRowEndImageByName(target.id, endImageName);
      }

      if (action === 'clear_end_image') {
        const ids = resolveRowIds(body, st.rows);
        if (!ids.length) {
          const target = resolveSingleRow(body, st.rows);
          flowPoolManager.clearRowEndImage(target.id);
          return { ok: true, count: 1 };
        }
        for (const id of ids) {
          flowPoolManager.clearRowEndImage(id);
        }
        return { ok: true, count: ids.length };
      }

      if (action === 'swap_row_images') {
        const target = resolveSingleRow(body, st.rows);
        return flowPoolManager.swapRowImages(target.id);
      }

      if (action === 'set_rows_mode') {
        const ids = resolveRowIds(body, st.rows);
        if (!ids.length) throw new Error('请传入要切换模式的 rowIds 或 groupNames');
        const raw = body?.rowMode !== undefined ? body.rowMode : body?.mode;
        const nextMode =
          raw === 'VIDEO_FRAMES' || raw === 'VIDEO_REFERENCES'
            ? raw
            : undefined;
        const res = flowPoolManager.setRowsMode(ids, nextMode);
        return { ok: true, mode: nextMode || null, ...res };
      }

      if (action === 'list_sibling_images') {
        const images = flowPoolManager.listSiblingImages({
          imagePath: body?.imagePath ? String(body.imagePath) : undefined,
          groupName: body?.groupName ? String(body.groupName) : undefined,
        });
        return { total: images.length, images };
      }

      if (action === 'switch_prompt_version') {
        const target = resolveSingleRow(body, st.rows);
        const version = Number(body?.version);
        if (!Number.isInteger(version) || version < 1) throw new Error('请传入有效的版本号 version（从 1 开始）');
        const res = await flowPoolManager.switchPromptVersion({
          rowId: target.id,
          version,
          markRegen: body?.markRegen === true,
          autoStart: body?.autoStart === true,
          keepOldVideo: typeof body?.keepOldVideo === 'boolean' ? body.keepOldVideo : undefined,
        });
        return { ok: res.ok, row: summarizeRow(res.row, true, flowPoolManager.getState().settings.mode) };
      }

      if (action === 'split_row') {
        const target = resolveSingleRow(
          { rowId: body?.sourceRowId || body?.rowId, groupName: body?.sourceGroupName || body?.groupName },
          st.rows,
        );
        return flowPoolManager.splitRow({
          sourceRowId: target.id,
          imagePath: body?.imagePath ? String(body.imagePath) : undefined,
          imageName: body?.imageName ? String(body.imageName) : undefined,
          groupName: body?.newGroupName ? String(body.newGroupName) : undefined,
          prompt: body?.prompt !== undefined ? String(body.prompt) : undefined,
          sourcePrompt: body?.sourcePrompt !== undefined ? String(body.sourcePrompt) : undefined,
          autoStart: body?.autoStart === true,
          fromStart: typeof body?.fromStart === 'boolean' ? body.fromStart : undefined,
        });
      }

      if (action === 'flip_rows') {
        const ids = resolveRowIds(body, st.rows);
        if (!ids.length) throw new Error('请传入要翻转的 rowIds 或 groupNames');
        const target = body?.target === 'end' || body?.target === 'both' ? body.target : 'primary';
        return flowPoolManager.flipRows(ids, body?.flip !== false, body?.rerun === true, target);
      }

      if (action === 'set_replace_old') {
        const ids = resolveRowIds(body, st.rows);
        if (!ids.length) throw new Error('请传入 rowIds 或 groupNames');
        flowPoolManager.setReplaceOld(ids, body?.value !== false);
        return { ok: true, count: ids.length, replaceOld: body?.value !== false };
      }

      if (action === 'reset_rows') {
        const ids = resolveRowIds(body, st.rows);
        flowPoolManager.resetRows(ids.length ? ids : null, body?.onlyFailed === true);
        return { ok: true, scope: ids.length ? ids : 'all', onlyFailed: body?.onlyFailed === true };
      }

      if (action === 'cancel_regenerate') {
        const ids = resolveRowIds(body, st.rows);
        flowPoolManager.cancelRegenerate(ids.length ? ids : null);
        return { ok: true, scope: ids.length ? ids : 'all' };
      }

      if (action === 'set_row_audio') {
        const target = resolveSingleRow(body, st.rows);
        const audioPath = String(body?.audioPath || '').trim();
        if (!audioPath) throw new Error('请传入音频绝对路径 audioPath');
        if (!existsSync(audioPath)) throw new Error(`音频文件不存在：${audioPath}`);
        return flowPoolManager.setRowAudio(target.id, audioPath);
      }

      if (action === 'mark_problem_rows') {
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        if (!rows.length) throw new Error('请传入要匹配标记的 rows 数组');
        return flowPoolManager.markProblemRowsFromPaste(rows, body?.opts && typeof body.opts === 'object' ? body.opts : {});
      }

      throw new Error(
        '未知 action，支持：set_rows / delete_rows / find_assets / refresh_images / check_generated / update_row / set_row_image / set_end_image_by_name / clear_end_image / swap_row_images / set_rows_mode / set_row_audio / list_sibling_images / switch_prompt_version / split_row / flip_rows / set_replace_old / reset_rows / cancel_regenerate / mark_problem_rows',
      );
    },

    /** Flow 运行控制与账号池控制：启动/选中补跑重跑/暂停/恢复/停止/清警报/手动开窗/跳过账号/清项目/清冷却/异常标记 */
    async flow_run(body) {
      const action = String(body?.action || '');
      const st = flowPoolManager.getState();

      if (action === 'start') {
        const targetIds = resolveRowIds(body, st.rows);
        await flowPoolManager.start(
          typeof body?.fromStart === 'boolean' ? body.fromStart : undefined,
          targetIds.length ? targetIds : null,
        );
        return { ok: true, running: flowPoolManager.getState().running, targetCount: targetIds.length || st.rows.length };
      }

      if (action === 'start_selected') {
        const ids = resolveRowIds(body, st.rows);
        if (!ids.length) throw new Error('请传入要运行的 rowIds 或 groupNames');
        const mode = body?.mode === 'regenerate' ? 'regenerate' : 'supplement';
        await flowPoolManager.startSelected(ids, mode, typeof body?.fromStart === 'boolean' ? body.fromStart : undefined);
        return { ok: true, mode, count: ids.length };
      }

      if (action === 'pause') {
        flowPoolManager.pause();
        return { ok: true, paused: true };
      }

      if (action === 'resume') {
        flowPoolManager.resume();
        return { ok: true, paused: false };
      }

      if (action === 'stop') {
        await flowPoolManager.stop(body?.stopAll === true);
        return { ok: true, stopAll: body?.stopAll === true };
      }

      if (action === 'ack_alert') {
        flowPoolManager.ackAlert();
        return { ok: true };
      }

      if (action === 'open_account_manual') {
        return flowPoolManager.openAccountManualOnly({
          accountId: body?.accountId != null ? Number(body.accountId) : undefined,
          email: body?.email ? String(body.email) : undefined,
        });
      }

      if (action === 'skip_account') {
        const ids = await resolveAccountIdsFromBody(body);
        if (!ids.length) throw new Error('请传入 accountId 或 email');
        await flowPoolManager.skipAccount(ids[0], body?.reason ? String(body.reason) : 'AI 手动跳过');
        return { ok: true, accountId: ids[0] };
      }

      if (action === 'skip_and_mark') {
        return flowPoolManager.skipAndMarkAccount(
          {
            accountId: body?.accountId != null ? Number(body.accountId) : undefined,
            pid: body?.pid != null ? Number(body.pid) : undefined,
            email: body?.email ? String(body.email) : undefined,
          },
          {
            markAbnormal: body?.markAbnormal !== false,
            uncheckFromPool: body?.uncheckFromPool === true,
            reason: body?.reason ? String(body.reason) : undefined,
          },
        );
      }

      if (action === 'clear_project') {
        const ids = await resolveAccountIdsFromBody(body);
        if (!ids.length) throw new Error('请传入 accountId / accountIds / email / emails');
        flowPoolManager.clearAccountProject(ids);
        return { ok: true, accountIds: ids };
      }

      if (action === 'clear_cooldown') {
        const ids = await resolveAccountIdsFromBody(body);
        if (!ids.length) throw new Error('请传入 accountId / accountIds / email / emails');
        flowPoolManager.clearCooldown(ids);
        return { ok: true, accountIds: ids };
      }

      if (action === 'force_use_accounts') {
        let globalUpdated: boolean | undefined;
        if (typeof body?.global === 'boolean') {
          flowPoolManager.updateSettings({ forceUseAccounts: body.global });
          globalUpdated = body.global;
        }
        const ids = await resolveAccountIdsFromBody(body);
        if (!ids.length && globalUpdated === undefined) {
          throw new Error('请传入 accountId / accountIds / email / emails，或传 global: true/false 切换全局强制使用开关');
        }
        const res = ids.length ? flowPoolManager.forceUseAccounts(ids) : { count: 0 };
        return {
          ok: true,
          accountIds: ids,
          count: res.count,
          forceUseAccounts: Boolean(flowPoolManager.getState().settings.forceUseAccounts),
        };
      }

      if (action === 'mark_abnormal') {
        const ids = await resolveAccountIdsFromBody(body);
        if (!ids.length) throw new Error('请传入 accountId / accountIds / email / emails');
        const mode = body?.mode === 'clear' ? 'clear' : 'inc';
        const res = flowPoolManager.markAbnormal(ids, mode);
        return { ok: true, accountIds: ids, mode, ...res };
      }

      if (action === 'firefox_status') {
        return flowPoolManager.firefoxFlowStatus();
      }

      if (action === 'firefox_launch') {
        return flowPoolManager.firefoxFlowLaunch(body?.focus !== false);
      }

      if (action === 'firefox_close') {
        return flowPoolManager.firefoxFlowClose();
      }

      if (action === 'firefox_open_account') {
        const ids = await resolveAccountIdsFromBody(body);
        if (!ids.length) throw new Error('请传入 accountId 或 email');
        return flowPoolManager.firefoxFlowOpenAccount(ids[0]);
      }

      throw new Error(
        '未知 action，支持：start / start_selected / pause / resume / stop / ack_alert / open_account_manual / skip_account / skip_and_mark / clear_project / clear_cooldown / force_use_accounts / mark_abnormal / firefox_status / firefox_launch / firefox_close / firefox_open_account',
      );
    },

    /** Flow 素材快速审核：扫描成片、标记行审核状态、保存审核记录、移动归档已选/淘汰素材 */
    async flow_review(body) {
      const action = String(body?.action || '');
      const st = flowPoolManager.getState();

      if (action === 'scan') {
        const res = flowPoolManager.visualReviewScan(
          body?.customDir ? String(body.customDir) : undefined,
          body?.onlyCurrentTasks !== false,
          body?.includeOldVersions === true,
        );
        return res;
      }

      if (action === 'set_row_status') {
        const ids = resolveRowIds(body, st.rows);
        if (!ids.length) throw new Error('请传入 rowIds 或 groupNames');
        const rawStatus = body?.status;
        const status = rawStatus === 'pass' || rawStatus === 'usable' || rawStatus === 'reject' ? rawStatus : undefined;
        flowPoolManager.setRowReviewStatus(ids, status);
        return { ok: true, count: ids.length, status: status || null };
      }

      if (action === 'save') {
        const statuses = body?.statuses && typeof body.statuses === 'object' ? body.statuses : {};
        return flowPoolManager.visualReviewSave({
          rootDir: body?.rootDir ? String(body.rootDir) : undefined,
          batchName: body?.batchName ? String(body.batchName) : undefined,
          statuses,
        });
      }

      if (action === 'move') {
        if (body?.confirm !== true) {
          throw new Error('移动/归档审核素材会改动本地文件位置，请传入 confirm: true 确认');
        }
        const mode = body?.mode === 'reject' ? 'reject' : 'selected';
        const statuses = body?.statuses && typeof body.statuses === 'object' ? body.statuses : {};
        return flowPoolManager.visualReviewMove({
          rootDir: body?.rootDir ? String(body.rootDir) : undefined,
          batchName: body?.batchName ? String(body.batchName) : undefined,
          statuses,
          mode,
          preserveHierarchy: typeof body?.preserveHierarchy === 'boolean' ? body.preserveHierarchy : undefined,
          groupKey: body?.groupKey ? String(body.groupKey) : undefined,
        });
      }

      throw new Error('未知 action，支持：scan / set_row_status / save / move');
    },

    /** Flow 与 VideoKit 联动：查 VK 连接状态、列推送批次、预览推送载荷、推送成片到 VK */
    async flow_vk(body) {
      const action = String(body?.action || '');
      const st = flowPoolManager.getState();

      if (action === 'status') {
        return flowPoolManager.getVkBridgeStatus();
      }

      if (action === 'list_batches') {
        return {
          groups: flowPoolManager.getVkBatchGroups(),
          batches: flowPoolManager.getVkBatches(),
        };
      }

      const rowIds = resolveRowIds(body, st.rows);
      const pushOpts = {
        vkBatchPath: body?.vkBatchPath ? String(body.vkBatchPath) : undefined,
        scope:
          body?.scope === 'all' || body?.scope === 'suite' || body?.scope === 'selected' || body?.scope === 'approved'
            ? (body.scope as 'all' | 'suite' | 'selected' | 'approved')
            : undefined,
        suiteName: body?.suiteName ? String(body.suiteName) : undefined,
        rowIds: rowIds.length ? rowIds : undefined,
        folderMode:
          body?.folderMode === 'suite' || body?.folderMode === 'selected_assets'
            ? (body.folderMode as 'suite' | 'selected_assets')
            : undefined,
        autoAnalyze: typeof body?.autoAnalyze === 'boolean' ? body.autoAnalyze : undefined,
        replace: typeof body?.replace === 'boolean' ? body.replace : undefined,
        fillMissingScripts: typeof body?.fillMissingScripts === 'boolean' ? body.fillMissingScripts : undefined,
        targetInstanceId: body?.targetInstanceId ? String(body.targetInstanceId) : undefined,
        targetMode:
          body?.targetMode === 'dev' || body?.targetMode === 'packaged' || body?.targetMode === 'all'
            ? (body.targetMode as 'dev' | 'packaged' | 'all')
            : undefined,
        targetPort: body?.targetPort != null ? Number(body.targetPort) : undefined,
        scriptOverrides: body?.scriptOverrides && typeof body.scriptOverrides === 'object' ? body.scriptOverrides : undefined,
      };

      if (action === 'preview_push') {
        return flowPoolManager.buildVkPushPayload(pushOpts);
      }

      if (action === 'push') {
        return flowPoolManager.pushToVideoKit(pushOpts);
      }

      throw new Error('未知 action，支持：status / list_batches / preview_push / push');
    },
  };
}
