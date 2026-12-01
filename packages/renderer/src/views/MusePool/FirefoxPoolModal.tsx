import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Divider,
  Empty,
  Input,
  InputNumber,
  Modal,
  Segmented,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  ChromeOutlined,
  PlusOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  RocketOutlined,
  StopOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { IPC } from '@renderer/IPC';
import './FirefoxPoolModal.less';
import type { FirefoxPoolState, MuseWorkerCard } from '@mainTypes';

const { Text } = Typography;

const OUTLOOK_EMAIL_LINE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseOutlookAccountsText(raw: string): {
  valid: Array<{ email: string; password: string; twoFactorCode?: string }>;
  invalidLines: number[];
  with2faCount: number;
} {
  const lines = String(raw || '').split(/\r?\n/);
  const valid: Array<{ email: string; password: string; twoFactorCode?: string }> = [];
  const invalidLines: number[] = [];
  const seen = new Set<string>();
  let with2faCount = 0;

  lines.forEach((rawLine, idx) => {
    const line = rawLine.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ').trim();
    if (!line) return;
    let parts: string[];
    if (line.includes('----')) {
      parts = line.split('----');
    } else if (line.includes('\t')) {
      parts = line.split('\t');
    } else if (line.includes(',')) {
      parts = line.split(',');
    } else {
      parts = line.split(/\s+/);
    }
    const clean = parts.map((p) => p.replace(/^"+|"+$/g, '').trim());
    const email = clean[0] || '';
    const password = clean[1] || '';
    const twoFactorCode = (clean[2] || '').trim();
    if (!OUTLOOK_EMAIL_LINE_RE.test(email) || !password) {
      invalidLines.push(idx + 1);
      return;
    }
    const low = email.toLowerCase();
    if (seen.has(low)) return;
    seen.add(low);
    if (twoFactorCode) with2faCount += 1;
    valid.push({ email, password, ...(twoFactorCode ? { twoFactorCode } : {}) });
  });

  return { valid, invalidLines, with2faCount };
}

export interface FirefoxModalAccountGroup {
  key: string;
  name: string;
  accountIds: number[];
}

interface FirefoxPoolModalProps {
  open: boolean;
  onClose: () => void;
  workers?: MuseWorkerCard[];
  activeGroupName?: string;
  activeGroupAccountIds?: number[];
  accountGroups?: FirefoxModalAccountGroup[];
  initialSelectedAccountIds?: number[];
  initialTab?: 'instances' | 'assign' | 'batch_signup';
  initialSignupMode?: 'tempmail' | 'outlook';
  onPoolChanged?: () => void;
}

export const FirefoxPoolModal: React.FC<FirefoxPoolModalProps> = ({
  open,
  onClose,
  workers = [],
  activeGroupName,
  activeGroupAccountIds = [],
  accountGroups = [],
  initialSelectedAccountIds,
  initialTab,
  initialSignupMode,
  onPoolChanged,
}) => {
  const [ffState, setFfState] = useState<FirefoxPoolState | null>(null);
  const [batchOpenProgress, setBatchOpenProgress] = useState<{ done: number; total: number } | null>(null);
  const stopBatchOpenRef = useRef(false);
  const [loginCheckProgress, setLoginCheckProgress] = useState('');
  const stopLoginCheckRef = useRef(false);
  const [googleCheckProgress, setGoogleCheckProgress] = useState('');
  const stopGoogleCheckRef = useRef(false);
  const [batchGoogleProgress, setBatchGoogleProgress] = useState<string>('');
  const batchGoogleAbortRef = useRef<boolean>(false);
  const [stoppingGoogleLogin, setStoppingGoogleLogin] = useState<boolean>(false);
  const [googleLoginAccIds, setGoogleLoginAccIds] = useState<Set<number>>(new Set());
  const [googleErrorByAccId, setGoogleErrorByAccId] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [busyAction, setBusyAction] = useState<string>('');

  const [maxPerBrowser, setMaxPerBrowser] = useState<number>(35);
  const [executablePath, setExecutablePath] = useState<string>('');
  const [autoCloseAfterSync, setAutoCloseAfterSync] = useState<boolean>(true);
  const [batchSyncProgress, setBatchSyncProgress] = useState<string>('');
  const batchSyncAbortRef = useRef<boolean>(false);
  const [stoppingSync, setStoppingSync] = useState<boolean>(false);
  const [syncingAccIds, setSyncingAccIds] = useState<Set<number>>(new Set());
  const [syncErrorByAccId, setSyncErrorByAccId] = useState<
    Record<number, { text: string; gmailNotLoggedIn?: boolean }>
  >({});
  const [activeInstanceId, setActiveInstanceId] = useState<string>('');
  const [checkedSyncAccIds, setCheckedSyncAccIds] = useState<Set<number>>(new Set());
  const [checkedInstIds, setCheckedInstIds] = useState<Set<string>>(new Set());
  const [launchAlsoOpenMuse, setLaunchAlsoOpenMuse] = useState<boolean>(false);
  const [batchInstProgress, setBatchInstProgress] = useState<string>('');
  const batchInstAbortRef = useRef<boolean>(false);
  const [instSearch, setInstSearch] = useState<string>('');

  const [tabKey, setTabKey] = useState<'instances' | 'assign' | 'batch_signup'>('instances');
  const [batchSignupMode, setBatchSignupMode] = useState<'tempmail' | 'outlook'>('tempmail');
  const [outlookRawText, setOutlookRawText] = useState<string>('');
  const [skipBoundOutlook, setSkipBoundOutlook] = useState<boolean>(true);
  const parsedOutlook = useMemo(() => parseOutlookAccountsText(outlookRawText), [outlookRawText]);

  useEffect(() => {
    if (!open) return;
    if (initialTab) setTabKey(initialTab);
    if (initialSignupMode) setBatchSignupMode(initialSignupMode);
  }, [open, initialTab, initialSignupMode]);

  const handleImportOutlookFromDb = async () => {
    try {
      const allAccs = (await window.db?.Account?.getAllAccounts?.()) || [];
      const outlookAccs = allAccs.filter((a: any) =>
        /@(outlook|hotmail|live|msn)\.[a-z0-9.-]+$/i.test(String(a?.email || '').trim()),
      );
      if (outlookAccs.length === 0) {
        message.info('软件账号库里暂时没有 Outlook / Hotmail 邮箱，可以直接粘贴「邮箱----密码----2FA」');
        return;
      }
      const lines = outlookAccs.map((a: any) =>
        [String(a.email || '').trim(), String(a.password || '').trim(), String(a.twoFactorCode || '').trim()]
          .filter((v, idx) => idx < 2 || Boolean(v))
          .join('----'),
      );
      setOutlookRawText(lines.join('\n'));
      message.success(`已从账号库载入 ${outlookAccs.length} 个 Outlook 邮箱`);
    } catch (e: any) {
      message.error(`读取账号库失败：${e?.message || e}`);
    }
  };
  const [batchTotalCount, setBatchTotalCount] = useState<number>(51);
  const [batchInstanceCount, setBatchInstanceCount] = useState<number>(3);
  const [batchPerInstance, setBatchPerInstance] = useState<number>(5);
  const [batchWaitSuccessBeforeNext, setBatchWaitSuccessBeforeNext] = useState<boolean>(() => {
    const raw = localStorage.getItem('ff_batch_wait_success_v1');
    return raw === null ? true : raw === '1';
  });
  const [batchSeparateWindow, setBatchSeparateWindow] = useState<boolean>(() => {
    const raw = localStorage.getItem('ff_batch_separate_window_v1');
    return raw === null ? true : raw === '1';
  });
  const [batchMailTabsPerInst, setBatchMailTabsPerInst] = useState<number>(1);
  const [batchStaggerMin, setBatchStaggerMin] = useState<number>(1);
  const [batchStaggerMax, setBatchStaggerMax] = useState<number>(2);
  const [batchOtpTimeoutSec, setBatchOtpTimeoutSec] = useState<number>(() => {
    const v = Number(localStorage.getItem('ff_batch_otp_timeout_sec'));
    const saved = Number.isFinite(v) && v >= 15 ? Math.min(1800, v) : 600;
    const next = localStorage.getItem('ff_batch_slow_network_timeout_v1') ? saved : Math.max(600, saved);
    localStorage.setItem('ff_batch_slow_network_timeout_v1', '1');
    localStorage.setItem('ff_batch_otp_timeout_sec', String(next));
    return next;
  });
  const [batchOtpRefreshSec, setBatchOtpRefreshSec] = useState<number>(() => {
    const v = Number(localStorage.getItem('ff_batch_otp_refresh_sec'));
    return Number.isFinite(v) && v >= 0 ? v : 60;
  });
  const [batchOtpResendSec, setBatchOtpResendSec] = useState<number>(() => {
    const v = Number(localStorage.getItem('ff_batch_otp_resend_sec'));
    return Number.isFinite(v) && v >= 0 ? v : 70;
  });
  const [batchHoldOnFailure, setBatchHoldOnFailure] = useState<boolean>(true);
  const [recoveringOrphans, setRecoveringOrphans] = useState<boolean>(false);
  const [recoverBanner, setRecoverBanner] = useState<string>('');
  const [batchProvider, setBatchProvider] = useState<'dual' | 'random' | '10minutemail' | 'itempmails' | 'tempmail' | 'all3'>('dual');
  const [batchAutoRedeemInvite, setBatchAutoRedeemInvite] = useState<boolean>(true);
  const [batchSelectedInviteCodes, setBatchSelectedInviteCodes] = useState<string[]>([]);
  const [invitePoolCodes, setInvitePoolCodes] = useState<any[]>([]);
  const [inviteRedeemedMap, setInviteRedeemedMap] = useState<Record<string, any>>({});
  const [reRedeemingPending, setReRedeemingPending] = useState<boolean>(false);
  const [redeemPickerOpen, setRedeemPickerOpen] = useState(false);
  const [redeemInstanceIds, setRedeemInstanceIds] = useState<string[]>([]);
  const [redeemAccountIds, setRedeemAccountIds] = useState<number[]>([]);
  const [batchCloseTempMail, setBatchCloseTempMail] = useState<boolean>(true);
  const [batchCloseMuseTab, setBatchCloseMuseTab] = useState<boolean>(false);
  const [batchState, setBatchState] = useState<any>(null);
  const [assignFilter, setAssignFilter] = useState<string>('muse_ready');
  const [onlyChromeInGroup, setOnlyChromeInGroup] = useState<boolean>(false);
  const [assignSearch, setAssignSearch] = useState<string>('');
  const [selectedAccIds, setSelectedAccIds] = useState<Set<number>>(new Set());
  const [targetInstanceIds, setTargetInstanceIds] = useState<string[]>([]);
  const [renameInstance, setRenameInstance] = useState<{ id: string; name: string } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [deleteInstance, setDeleteInstance] = useState<{ id: string; name: string; count: number } | null>(null);
  const [trashInstanceProfile, setTrashInstanceProfile] = useState(false);

  const fetchState = useCallback(async (syncInputs = false) => {
    setLoading(true);
    try {
      const st = await IPC.send('firefoxPoolGetState');
      setFfState(st);
      if (syncInputs && st?.settings) {
        setMaxPerBrowser(st.settings.maxAccountsPerBrowser || 35);
        setExecutablePath(st.settings.firefoxExecutablePath || '');
      }
    } catch (e: any) {
      message.error(`获取 Firefox 引擎状态失败：${e?.message || e}`);
    } finally {
      setLoading(false);
    }
  }, []);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      fetchState(true);
      const presetIds = (initialSelectedAccountIds || []).filter((id) => Number.isFinite(id) && id > 0);
      const activeSet = new Set(activeGroupAccountIds);
      if (presetIds.length > 0) {
        setSelectedAccIds(new Set(presetIds));
        setTabKey('assign');
      }
      if (
        activeGroupName &&
        activeGroupAccountIds.length > 0 &&
        (presetIds.length === 0 || presetIds.every((id) => activeSet.has(id)))
      ) {
        setAssignFilter('active_group');
      } else {
        setAssignFilter('muse_ready');
      }
    }
    wasOpenRef.current = open;
  }, [open, fetchState, initialSelectedAccountIds, activeGroupName, activeGroupAccountIds]);

  const fetchBatchState = useCallback(async () => {
    try {
      const st = await IPC.send('firefoxPoolGetBatchSignupState');
      setBatchState(st);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    IPC.send('museInviteGetState')
      .then((st: any) => {
        setInvitePoolCodes(Array.isArray(st?.codes) ? st.codes : []);
        setInviteRedeemedMap(st?.redeemedAccounts || {});
      })
      .catch(() => {});
    const off = IPC.on('museInvitePoolChange', (st: any) => {
      setInvitePoolCodes(Array.isArray(st?.codes) ? st.codes : []);
      setInviteRedeemedMap(st?.redeemedAccounts || {});
    });
    return () => {
      if (typeof off === 'function') off();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    fetchBatchState();
    if (
      tabKey !== 'batch_signup' &&
      !batchState?.running &&
      !batchState?.waitingManual &&
      !recoveringOrphans &&
      !reRedeemingPending
    ) {
      return;
    }
    const timer = setInterval(fetchBatchState, 1200);
    return () => clearInterval(timer);
  }, [open, tabKey, batchState?.running, batchState?.waitingManual, recoveringOrphans, reRedeemingPending, fetchBatchState]);

  const handleStartBatchSignup = async () => {
    if (batchSignupMode === 'outlook' && parsedOutlook.valid.length === 0) {
      message.warning('请先粘贴或导入至少 1 个有效的 Outlook 账号（邮箱----密码----2FA）');
      return;
    }
    try {
      const res = await IPC.send('firefoxPoolStartBatchSignup', {
        mode: batchSignupMode,
        outlookAccounts: batchSignupMode === 'outlook' ? parsedOutlook.valid : undefined,
        skipBoundOutlook: batchSignupMode === 'outlook' ? skipBoundOutlook : undefined,
        totalCount: batchSignupMode === 'outlook' ? parsedOutlook.valid.length : batchTotalCount,
        instanceCount: batchInstanceCount,
        perInstanceConcurrency: batchPerInstance,
        waitSuccessBeforeNext: batchWaitSuccessBeforeNext,
        separateSignupWindow: batchSeparateWindow,
        mailTabsPerInstance: batchMailTabsPerInst,
        staggerMinSec: batchStaggerMin,
        staggerMaxSec: batchStaggerMax,
        otpTimeoutSec: batchOtpTimeoutSec,
        otpRefreshIntervalSec: batchOtpRefreshSec,
        otpResendDelaySec: batchOtpResendSec,
        tempMailProvider: batchProvider,
        autoRedeemInvite: batchAutoRedeemInvite,
        allowedInviteCodes: batchSelectedInviteCodes,
        holdOnFailure: batchHoldOnFailure,
        closeTempMailOnDone: batchCloseTempMail,
        closeMuseTabOnDone: batchCloseMuseTab,
      });
      setBatchState(res?.state || null);
      if (res?.ok) {
        const count = res?.state?.total ?? (batchSignupMode === 'outlook' ? parsedOutlook.valid.length : batchTotalCount);
        message.success(
          batchSignupMode === 'outlook'
            ? `已启动 Outlook 批量注册：共 ${count} 个（${batchInstanceCount} 火狐 × 每窗 ${batchPerInstance} 并发）`
            : `已启动火狐批量注册：共 ${count} 个（${batchInstanceCount} 火狐 × 每窗 ${batchPerInstance} 并发）`,
        );
      } else {
        message.warning(res?.error || '启动失败');
      }
    } catch (e: any) {
      message.error(`启动批量注册失败：${e?.message || e}`);
    }
  };

  const handleStopBatchSignup = async () => {
    try {
      const st = await IPC.send('firefoxPoolStopBatchSignup');
      setBatchState(st);
      message.info('已发送停止信号，等待当前步骤结束');
    } catch (e: any) {
      message.error(`停止失败：${e?.message || e}`);
    }
  };

  const handleBatchItemAction = async (
    index: number,
    action: 'focus_muse' | 'focus_mail' | 'resend_otp' | 'abandon',
  ) => {
    try {
      const res = await IPC.send('firefoxPoolBatchItemAction', { index, action });
      if (res?.state) setBatchState(res.state);
      if (res?.ok) {
        if (res.message) message.success(res.message);
      } else {
        message.warning(res?.error || '操作未生效');
      }
    } catch (e: any) {
      message.error(`操作异常：${e?.message || e}`);
    }
  };

  const handleRecoverSignupContainers = async () => {
    setRecoveringOrphans(true);
    setRecoverBanner('⏳ 正在逐个打开未入库容器检查登录态并补兑邀请码，请查看下方实时进度列表…');
    try {
      const res = await IPC.send('firefoxPoolRecoverSignupContainers', {
        autoRedeemInvite: batchAutoRedeemInvite,
        allowedInviteCodes: batchSelectedInviteCodes,
      });
      await fetchBatchState();
      if (!res?.ok) {
        setRecoverBanner(`⚠️ 找回中断：${res?.error || '未知原因'}`);
        message.warning(res?.error || '找回失败');
        return;
      }
      if (res.recovered === 0) {
        setRecoverBanner('✅ 扫描完毕：当前所有已登录注册容器均已全部入库，没有遗漏容器。');
        message.info('当前所有已登录容器均已入库，无遗漏');
      } else {
        setRecoverBanner(`✅ 全部找回完成！共找回入库 ${res.recovered} 个容器，成功补兑邀请码 ${res.redeemed} 个。`);
        message.success(`已找回并入库 ${res.recovered} 个已登录容器（补兑邀请码 ${res.redeemed} 个）`);
        await fetchState(false);
        onPoolChanged?.();
      }
    } catch (e: any) {
      setRecoverBanner(`❌ 找回异常：${e?.message || e}`);
      message.error(`找回异常：${e?.message || e}`);
    } finally {
      setRecoveringOrphans(false);
    }
  };

  const handleRedeemUnredeemed = async (accountIds?: number[]) => {
    if (!accountIds?.length) { message.warning('请先选择要补兑的账号容器'); return; }
    setReRedeemingPending(true);
    setTabKey('batch_signup');
    setRecoverBanner('⏳ 正在并发打开未兑码容器，自动补过「开始」并补兑邀请码…');
    try {
      const res = await IPC.send('firefoxPoolRedeemUnredeemed', {
        allowedInviteCodes: batchSelectedInviteCodes,
        accountIds,
      });
      await fetchBatchState();
      if (!res?.ok) {
        setRecoverBanner(`⚠️ 补兑中断：${res?.error || '未知错误'}`);
        message.warning(res?.error || '补兑失败');
        return;
      }
      if (res.total === 0) {
        setRecoverBanner('本次所选账号中没有可补兑的目标：可能已兑码，或尚无有效的 Muse 登录状态。');
        message.info('所选账号中没有可补兑目标，请检查登录状态');
      } else {
        setRecoverBanner(
          `✅ 补兑处理完成：共扫描 ${res.total} 个，成功补兑 ${res.redeemed} 个${
            res.stillPending > 0 ? `，仍有 ${res.stillPending} 个卡在「开始」页（已在下方保留，可点 🎯Muse页 手动点一下开始后自动补兑）` : ''
          }。`,
        );
        message.success(`补兑完成：成功 ${res.redeemed}/${res.total} 个`);
      }
    } catch (e: any) {
      setRecoverBanner(`❌ 补兑异常：${e?.message || e}`);
      message.error(`补兑异常：${e?.message || e}`);
    } finally {
      setReRedeemingPending(false);
    }
  };

  const workerByAccId = useMemo(() => {
    const map = new Map<number, MuseWorkerCard>();
    for (const w of workers) {
      if (w.accountId && !map.has(w.accountId)) {
        map.set(w.accountId, w);
      }
    }
    return map;
  }, [workers]);
  const redeemCandidates = useMemo(() => Object.values(ffState?.bindings || {}).filter((binding) =>
    redeemInstanceIds.includes(binding.ffInstanceId) &&
    !inviteRedeemedMap[String(binding.email || '').trim().toLowerCase()] &&
    !workerByAccId.get(binding.accountId)?.archiveKind
  ), [ffState?.bindings, redeemInstanceIds, inviteRedeemedMap, workerByAccId]);

  const accountRows = useMemo(() => {
    const bindings = ffState?.bindings || {};
    const byId = new Map<
      number,
      {
        accountId: number;
        email: string;
        employeeName: string;
        everConnected: boolean;
        online: boolean;
        ffInstanceId?: string;
        containerName?: string;
      }
    >();
    for (const a of ffState?.accounts || []) {
      if (!a?.id) continue;
      const b = bindings[`acc:${a.id}`] || bindings[String(a.id)];
      byId.set(a.id, {
        accountId: a.id,
        email: a.email,
        employeeName: a.employeeName || '',
        everConnected: Boolean(a.everConnected),
        online: Boolean(a.online),
        ffInstanceId: b?.ffInstanceId,
        containerName: b?.containerName,
      });
    }
    for (const w of workers) {
      if (!w.accountId) continue;
      const b = bindings[`acc:${w.accountId}`] || bindings[String(w.accountId)];
      const prev = byId.get(w.accountId);
      const isFfOnline = Boolean(w.online && String(w.instanceId || '').startsWith('FF-'));
      byId.set(w.accountId, {
        accountId: w.accountId,
        email: w.email || prev?.email || '',
        employeeName: w.employeeName || prev?.employeeName || '',
        everConnected: Boolean(w.everConnected || prev?.everConnected),
        online: isFfOnline || Boolean(prev?.online),
        ffInstanceId: b?.ffInstanceId || w.firefoxInfo?.ffInstanceId || prev?.ffInstanceId,
        containerName: b?.containerName || w.firefoxInfo?.containerName || prev?.containerName,
      });
    }
    return Array.from(byId.values());
  }, [workers, ffState?.bindings, ffState?.accounts]);

  const rowByAccId = useMemo(() => {
    const m = new Map<number, (typeof accountRows)[number]>();
    for (const r of accountRows) m.set(r.accountId, r);
    return m;
  }, [accountRows]);

  const activeGroupIdSet = useMemo(() => new Set(activeGroupAccountIds), [activeGroupAccountIds]);

  const groupIdSetMap = useMemo(() => {
    const map = new Map<string, Set<number>>();
    for (const g of accountGroups) {
      map.set(`grp:${g.key}`, new Set(g.accountIds));
    }
    return map;
  }, [accountGroups]);

  const filteredAssignRows = useMemo(() => {
    const kw = assignSearch.trim().toLowerCase();
    const selectedGroupSet = assignFilter.startsWith('grp:') ? groupIdSetMap.get(assignFilter) : undefined;
    return accountRows.filter((row) => {
      if (onlyChromeInGroup && row.ffInstanceId) return false;
      if (assignFilter === 'muse_ready' && !row.everConnected) return false;
      if (assignFilter === 'chrome' && row.ffInstanceId) return false;
      if (assignFilter === 'firefox' && !row.ffInstanceId) return false;
      if (assignFilter === 'active_group' && !activeGroupIdSet.has(row.accountId)) return false;
      if (selectedGroupSet && !selectedGroupSet.has(row.accountId)) return false;
      if (!kw) return true;
      return (
        row.email.toLowerCase().includes(kw) ||
        row.employeeName.toLowerCase().includes(kw) ||
        (row.ffInstanceId || '').toLowerCase().includes(kw) ||
        (row.containerName || '').toLowerCase().includes(kw)
      );
    });
  }, [accountRows, assignFilter, assignSearch, activeGroupIdSet, groupIdSetMap, onlyChromeInGroup]);

  const handleToggleEngineEnabled = async (nextEnabled: boolean) => {
    setSavingSettings(true);
    try {
      const st = await IPC.send('firefoxPoolUpdateSettings', { enabled: nextEnabled });
      setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
      message.success(
        nextEnabled
          ? '🦊 已开启 Muse 的 Firefox 多容器接管；账号列表普通打开和建号任务仍使用 Chrome'
          : '已停用 Firefox 接管：当前全软件 100% 走原谷歌 Chrome，绝不自动弹火狐',
      );
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`切换状态失败：${e?.message || e}`);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveSettings = async () => {
    setSavingSettings(true);
    try {
      const st = await IPC.send('firefoxPoolUpdateSettings', {
        maxAccountsPerBrowser: Math.max(5, Math.min(120, Math.round(Number(maxPerBrowser) || 35))),
        firefoxExecutablePath: executablePath.trim() || undefined,
      });
      setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
      setMaxPerBrowser(st.settings.maxAccountsPerBrowser);
      setExecutablePath(st.settings.firefoxExecutablePath || '');
      message.success(`已保存设置：每个 Firefox 最多 ${st.settings.maxAccountsPerBrowser} 个账号`);
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`保存失败：${e?.message || e}`);
    } finally {
      setSavingSettings(false);
    }
  };

  useEffect(() => {
    const list = ffState?.instances || [];
    if (list.length === 0) {
      if (activeInstanceId) setActiveInstanceId('');
      return;
    }
    if (!activeInstanceId || !list.some((i) => i.id === activeInstanceId)) {
      setActiveInstanceId(list[0].id);
    }
  }, [ffState?.instances, activeInstanceId]);

  const handleCreateInstance = async () => {
    setBusyAction('create');
    try {
      const st = await IPC.send('firefoxPoolCreateInstance');
      setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
      const newest = st?.instances?.[st.instances.length - 1];
      if (newest?.id) {
        setActiveInstanceId(newest.id);
      }
      message.success('已新建 Firefox 实例');
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`新建失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handleLaunchInstance = async (instanceId: string) => {
    setBusyAction(`launch:${instanceId}`);
    try {
      const res = await IPC.send('firefoxPoolLaunchInstance', instanceId);
      setFfState((prev) => ({ ...res.state, accounts: prev?.accounts }));
      if (res.ok) {
        message.success(`已启动 ${instanceId}，等待容器插件连线（约 2~5 秒）`);
      } else {
        message.error(res.error || `启动 ${instanceId} 失败`);
      }
      setTimeout(() => {
        fetchState(false);
        onPoolChanged?.();
      }, 2500);
    } catch (e: any) {
      message.error(`启动失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handleCloseInstance = async (instanceId: string) => {
    setBusyAction(`close:${instanceId}`);
    try {
      const st = await IPC.send('firefoxPoolCloseInstance', instanceId);
      setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
      message.success(`已关闭 ${instanceId}`);
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`关闭失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handleBatchLaunchInstances = async (
    targetInstIds: string[],
    bindingsMap: Map<string, Array<{ accountId: number }>>,
    instNameMap: Map<string, string>,
  ) => {
    if (!targetInstIds.length || busyAction) return;
    batchInstAbortRef.current = false;
    setBusyAction('batchInstLaunch');
    let okInst = 0;
    let failInst = 0;
    let okTabs = 0;
    let failTabs = 0;

    const pauseMs = async (ms: number) => {
      const end = Date.now() + ms;
      while (!batchInstAbortRef.current && Date.now() < end) {
        await new Promise((r) => setTimeout(r, Math.min(150, end - Date.now())));
      }
    };

    try {
      for (let i = 0; i < targetInstIds.length; i++) {
        if (batchInstAbortRef.current) break;
        const instId = targetInstIds[i];
        const label = instNameMap.get(instId) || instId;
        setBatchInstProgress(
          `正在依次启动实例 (${i + 1}/${targetInstIds.length})：${label}…`,
        );
        let launched = false;
        try {
          const res = await IPC.send('firefoxPoolLaunchInstance', instId);
          setFfState((prev) => ({ ...res.state, accounts: prev?.accounts }));
          if (res.ok) {
            launched = true;
            okInst++;
          } else {
            failInst++;
          }
        } catch {
          failInst++;
        }

        if (launched && launchAlsoOpenMuse && !batchInstAbortRef.current) {
          await pauseMs(600);
          const accIds = (bindingsMap.get(instId) || []).map((b) => b.accountId);
          for (let j = 0; j < accIds.length; j++) {
            if (batchInstAbortRef.current) break;
            setBatchInstProgress(
              `[${label}] (${i + 1}/${targetInstIds.length}) 依次打开 Muse (${j + 1}/${accIds.length})…`,
            );
            try {
              const tabRes = await IPC.send('firefoxPoolOpenAccountTab', {
                accountId: accIds[j],
                url: 'https://muse.ai/',
                active: false,
                focusWindow: false,
                reuseOnlySameHost: true,
              });
              if (tabRes.ok) okTabs++;
              else failTabs++;
            } catch {
              failTabs++;
            }
            if (j < accIds.length - 1 && !batchInstAbortRef.current) {
              await pauseMs(450);
            }
          }
        }

        await fetchState(false);
        if (i < targetInstIds.length - 1 && !batchInstAbortRef.current) {
          await pauseMs(700);
        }
      }

      onPoolChanged?.();
      const tabPart = launchAlsoOpenMuse ? `；Muse 标签成功 ${okTabs} 个${failTabs > 0 ? `，失败 ${failTabs} 个` : ''}` : '';
      if (batchInstAbortRef.current) {
        message.info(`⏹ 已停止批量打开（已启动 ${okInst} 个实例${tabPart}）`);
      } else if (failInst > 0 || failTabs > 0) {
        message.warning(`批量打开完成：成功 ${okInst}/${targetInstIds.length} 个实例（失败 ${failInst}）${tabPart}`, 5);
      } else {
        message.success(`批量打开完成：成功启动 ${okInst} 个实例${tabPart}`);
      }
    } finally {
      setBatchInstProgress('');
      setBusyAction('');
    }
  };

  const handleBatchCloseInstances = async (
    targetInstIds: string[],
    instNameMap: Map<string, string>,
  ) => {
    if (!targetInstIds.length || busyAction) return;
    batchInstAbortRef.current = false;
    setBusyAction('batchInstClose');
    let okCnt = 0;
    let failCnt = 0;
    try {
      for (let i = 0; i < targetInstIds.length; i++) {
        if (batchInstAbortRef.current) break;
        const instId = targetInstIds[i];
        const label = instNameMap.get(instId) || instId;
        setBatchInstProgress(`正在依次关闭实例 (${i + 1}/${targetInstIds.length})：${label}…`);
        try {
          const st = await IPC.send('firefoxPoolCloseInstance', instId);
          setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
          okCnt++;
        } catch {
          failCnt++;
        }
        if (i < targetInstIds.length - 1 && !batchInstAbortRef.current) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
      await fetchState(false);
      onPoolChanged?.();
      if (batchInstAbortRef.current) {
        message.info(`⏹ 已停止批量关闭（已关闭 ${okCnt} 个实例）`);
      } else if (failCnt > 0) {
        message.warning(`批量关闭完成：成功 ${okCnt} 个，失败 ${failCnt} 个`);
      } else {
        message.success(`批量关闭完成：已关闭 ${okCnt} 个实例`);
      }
    } finally {
      setBatchInstProgress('');
      setBusyAction('');
    }
  };

  const handleCheckLogin = async (accountIds: number[]) => {
    if (!accountIds.length || busyAction) return;
    setBusyAction('checkLogin');
    stopLoginCheckRef.current = false;
    let logged = 0, required = 0, unknown = 0;
    try {
      for (let i = 0; i < accountIds.length && !stopLoginCheckRef.current; i++) {
        setLoginCheckProgress(`${i + 1}/${accountIds.length}`);
        const result = await IPC.send('firefoxPoolCheckLogin', accountIds[i]);
        if (result.status === 'logged_in') logged++;
        else if (result.status === 'login_required') required++;
        else unknown++;
        await fetchState(false);
      }
      onPoolChanged?.();
      message.info(`检测完成：已登录 ${logged}，需重新登录 ${required}，未确认 ${unknown}`);
    } catch (e: any) { message.error(`检测失败：${e?.message || e}`); }
    finally { setBusyAction(''); setLoginCheckProgress(''); }
  };

  const isGoogleLoginRunning =
    busyAction.startsWith('batchGoogle:') || busyAction.startsWith('googleLogin:') || googleLoginAccIds.size > 0;

  const handleCheckGoogleLogin = async (accountIds: number[]) => {
    if (!accountIds.length || busyAction) return;
    setBusyAction('checkGoogleLogin');
    stopGoogleCheckRef.current = false;
    let logged = 0, required = 0, unknown = 0;
    try {
      for (let i = 0; i < accountIds.length && !stopGoogleCheckRef.current; i++) {
        setGoogleCheckProgress(`${i + 1}/${accountIds.length}`);
        const result = await IPC.send('firefoxPoolCheckGoogleLogin', accountIds[i]);
        if (result.status === 'logged_in') logged++;
        else if (result.status === 'login_required') required++;
        else unknown++;
        await fetchState(false);
      }
      onPoolChanged?.();
      message.info(`谷歌邮箱核验完成：已登录 ${logged}，未登录 ${required}，未确认 ${unknown}`);
    } catch (e: any) {
      message.error(`谷歌邮箱检测失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
      setGoogleCheckProgress('');
    }
  };

  const handleStopGoogleLogin = async (accountIds?: number[]) => {
    if (!accountIds || accountIds.length === 0) {
      batchGoogleAbortRef.current = true;
    }
    setStoppingGoogleLogin(true);
    try {
      await IPC.send(
        'firefoxPoolCancelLoginGoogle',
        accountIds && accountIds.length > 0 ? { accountIds } : undefined,
      );
      message.info('已发送停止谷歌登录信号…');
    } catch (e: any) {
      message.error(`停止谷歌登录异常：${e?.message || e}`);
    } finally {
      setStoppingGoogleLogin(false);
    }
  };

  const handleLoginSingleGoogle = async (accountId: number) => {
    setBusyAction(`googleLogin:${accountId}`);
    setGoogleLoginAccIds((prev) => new Set(prev).add(accountId));
    try {
      const row = rowByAccId.get(accountId);
      message.loading({
        key: `ff_google_${accountId}`,
        content: `正在火狐容器中自动登录 ${row?.email || accountId} 的 Google 邮箱…`,
        duration: 0,
      });
      const res = await IPC.send('firefoxPoolLoginGoogle', {
        accountId,
        focusWindow: true,
        closeTabAfterLogin: false,
      });
      if (res.ok) {
        setGoogleErrorByAccId((prev) => {
          if (!prev[accountId]) return prev;
          const next = { ...prev };
          delete next[accountId];
          return next;
        });
        message.success({
          key: `ff_google_${accountId}`,
          content: res.alreadyLoggedIn
            ? `${row?.email || ''} 该火狐容器已登录 Google 邮箱`
            : `✅ ${row?.email || ''} 火狐容器 Google 邮箱登录成功`,
          duration: 4,
        });
        await fetchState(false);
        onPoolChanged?.();
      } else if (res.aborted) {
        message.info({
          key: `ff_google_${accountId}`,
          content: `⏹ 已停止 ${row?.email || accountId} 的谷歌登录`,
          duration: 2.5,
        });
      } else {
        const reason = res.error || '未知原因';
        setGoogleErrorByAccId((prev) => ({ ...prev, [accountId]: reason }));
        message.error({
          key: `ff_google_${accountId}`,
          content: `谷歌登录失败：${reason}`,
          duration: 5,
        });
      }
    } catch (e: any) {
      message.error({
        key: `ff_google_${accountId}`,
        content: `谷歌登录异常：${e?.message || e}`,
        duration: 5,
      });
    } finally {
      setGoogleLoginAccIds((prev) => {
        const next = new Set(prev);
        next.delete(accountId);
        return next;
      });
      setBusyAction('');
    }
  };

  const handleBatchLoginGoogle = async (instanceId: string, targetAccIds: number[]) => {
    if (!targetAccIds.length || busyAction) {
      if (!targetAccIds.length) message.info('没有需要登录 Google 邮箱的账号');
      return;
    }
    batchGoogleAbortRef.current = false;
    setBusyAction(`batchGoogle:${instanceId}`);
    let okCnt = 0;
    let failCnt = 0;
    let lastFailReason = '';
    try {
      for (let i = 0; i < targetAccIds.length; i++) {
        if (batchGoogleAbortRef.current) break;
        const accId = targetAccIds[i];
        const row = rowByAccId.get(accId);
        setGoogleLoginAccIds((prev) => new Set(prev).add(accId));
        setBatchGoogleProgress(
          `[${instanceId}] 正在批量登录谷歌邮箱 (${i + 1}/${targetAccIds.length})：${row?.email || accId}…`,
        );
        try {
          const res = await IPC.send('firefoxPoolLoginGoogle', {
            accountId: accId,
            focusWindow: i === 0,
            closeTabAfterLogin: autoCloseAfterSync,
          }).catch((e: any) => ({ ok: false, aborted: false, error: String(e?.message || e) }));
          if (res.ok) {
            okCnt++;
            setGoogleErrorByAccId((prev) => {
              if (!prev[accId]) return prev;
              const next = { ...prev };
              delete next[accId];
              return next;
            });
            setCheckedSyncAccIds((prev) => {
              if (!prev.has(accId)) return prev;
              const next = new Set(prev);
              next.delete(accId);
              return next;
            });
          } else if (!res.aborted && !batchGoogleAbortRef.current) {
            failCnt++;
            const reason = res.error || '未知原因';
            lastFailReason = `${row?.email || accId}: ${reason}`;
            setGoogleErrorByAccId((prev) => ({ ...prev, [accId]: reason }));
            setBatchGoogleProgress(
              `[${instanceId}] ⚠️ (${i + 1}/${targetAccIds.length}) ${lastFailReason}`,
            );
          }
          await fetchState(false);
        } finally {
          setGoogleLoginAccIds((prev) => {
            const next = new Set(prev);
            next.delete(accId);
            return next;
          });
        }
      }
      onPoolChanged?.();
      if (batchGoogleAbortRef.current) {
        message.info(`⏹ 已停止批量登录谷歌（已完成 ${okCnt}/${targetAccIds.length} 个）`);
      } else if (failCnt > 0) {
        message.warning(`批量登录谷歌完成：成功 ${okCnt}/${targetAccIds.length}，失败 ${failCnt}（最近：${lastFailReason}）`, 5);
      } else {
        message.success(`批量登录谷歌完成：全部成功 ${okCnt} 个`);
      }
    } finally {
      setBatchGoogleProgress('');
      setBusyAction('');
    }
  };

  const handleBatchOpenMuse = async (instanceId: string, accountIds: number[]) => {
    if (!accountIds.length || busyAction) return;
    stopBatchOpenRef.current = false;
    setBusyAction(`batchOpen:${instanceId}`);
    setBatchOpenProgress({ done: 0, total: accountIds.length });
    let succeeded = 0;
    const failures: string[] = [];
    let attempted = 0;
    try {
      for (const accountId of accountIds) {
        if (stopBatchOpenRef.current) break;
        try {
          const res = await IPC.send('firefoxPoolOpenAccountTab', {
            accountId, url: 'https://muse.ai/', active: false, focusWindow: false,
            reuseOnlySameHost: true,
          });
          if (res.ok) succeeded++;
          else failures.push(`${accountId}: ${res.error || '打开失败'}`);
        } catch (e: any) {
          failures.push(`${accountId}: ${e?.message || e}`);
        }
        attempted++;
        setBatchOpenProgress({ done: attempted, total: accountIds.length });
      }
      const summary = `${instanceId}：成功 ${succeeded} 个，失败 ${failures.length} 个${attempted < accountIds.length ? `，未处理 ${accountIds.length - attempted} 个` : ''}`;
      if (failures.length) Modal.warning({ title: '批量打开 Muse 完成', content: <div>{summary}<br />{failures.slice(0, 5).join('；')}{failures.length > 5 ? '…' : ''}</div> });
      else message.success(summary);
      await fetchState(false);
      onPoolChanged?.();
    } finally {
      setBatchOpenProgress(null);
      setBusyAction('');
    }
  };

  const handleOpenAccountTab = async (accountId: number, url: string) => {
    setBusyAction(`open:${accountId}:${url}`);
    try {
      const res = await IPC.send('firefoxPoolOpenAccountTab', {
        accountId,
        url,
        active: true,
        focusWindow: true,
      });
      if (res.ok) {
        message.success(`已在容器中打开 ${url.includes('google') ? 'Google 登录页' : 'Muse'}`);
        setTimeout(() => {
          fetchState(false);
          onPoolChanged?.();
        }, 1200);
      } else {
        message.error(res.error || '打开容器标签失败');
      }
    } catch (e: any) {
      message.error(`打开失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const isSyncRunning =
    busyAction.startsWith('batchSync:') || busyAction.startsWith('sync:') || syncingAccIds.size > 0;

  const handleStopSyncLogin = async (accountIds?: number[]) => {
    if (!accountIds || accountIds.length === 0) {
      batchSyncAbortRef.current = true;
    }
    setStoppingSync(true);
    try {
      await IPC.send(
        'firefoxPoolCancelSyncMuseLogin',
        accountIds && accountIds.length > 0 ? { accountIds } : undefined,
      );
      message.info('已发送停止同步信号，正在关闭临时 Chrome…');
    } catch (e: any) {
      message.error(`停止同步异常：${e?.message || e}`);
    } finally {
      setStoppingSync(false);
    }
  };

  const handleSyncSingleMuseLogin = async (accountId: number) => {
    setBusyAction(`sync:${accountId}`);
    setSyncingAccIds((prev) => new Set(prev).add(accountId));
    try {
      const row = rowByAccId.get(accountId);
      message.loading({
        key: `ff_sync_${accountId}`,
        content: `正在为 ${row?.email || accountId} 从原 Chrome 获取验证码同步登录火狐 Muse…`,
        duration: 0,
      });
      const res = await IPC.send('firefoxPoolSyncMuseLogin', {
        accountId,
        otpTimeoutSec: batchOtpTimeoutSec,
        focusWindow: true,
        closeTabAfterLogin: false,
      });
      if (res.ok) {
        setSyncErrorByAccId((prev) => {
          if (!prev[accountId]) return prev;
          const next = { ...prev };
          delete next[accountId];
          return next;
        });
        setCheckedSyncAccIds((prev) => {
          if (!prev.has(accountId)) return prev;
          const next = new Set(prev);
          next.delete(accountId);
          return next;
        });
        message.success({
          key: `ff_sync_${accountId}`,
          content: res.alreadyLoggedIn
            ? `${row?.email || ''} 该火狐容器已处于 Muse 登录状态`
            : `✅ ${row?.email || ''} 已成功同步登录到火狐容器（原临时 Chrome 已自动关闭释放内存）`,
          duration: 4,
        });
        await fetchState(false);
        onPoolChanged?.();
      } else if (res.aborted) {
        message.info({
          key: `ff_sync_${accountId}`,
          content: `⏹ 已停止 ${row?.email || accountId} 的同步登录`,
          duration: 2.5,
        });
      } else if (res.gmailNotLoggedIn) {
        const reason = res.error || '原 Chrome 邮箱未登录或需谷歌验证，已跳过';
        setSyncErrorByAccId((prev) => ({
          ...prev,
          [accountId]: { text: reason, gmailNotLoggedIn: true },
        }));
        message.warning({
          key: `ff_sync_${accountId}`,
          content: `⏭️ ${row?.email || accountId}：${reason}`,
          duration: 5,
        });
      } else {
        const reason = res.error || '未知原因';
        setSyncErrorByAccId((prev) => ({
          ...prev,
          [accountId]: { text: reason },
        }));
        message.error({
          key: `ff_sync_${accountId}`,
          content: `同步失败：${reason}`,
          duration: 5,
        });
      }
    } catch (e: any) {
      message.error({
        key: `ff_sync_${accountId}`,
        content: `同步异常：${e?.message || e}`,
        duration: 5,
      });
    } finally {
      setSyncingAccIds((prev) => {
        const next = new Set(prev);
        next.delete(accountId);
        return next;
      });
      setBusyAction('');
    }
  };

  const handleBatchSyncInstance = async (instanceId: string, targetAccIds: number[]) => {
    if (!targetAccIds.length) {
      message.info('没有需要同步的账号（可先勾选账号或确认未登录项）');
      return;
    }
    batchSyncAbortRef.current = false;
    setBusyAction(`batchSync:${instanceId}`);
    let okCnt = 0;
    let skippedGmailCnt = 0;
    let failCnt = 0;
    let lastFailReason = '';
    const concurrency = 1;
    let cursor = 0;

    try {
      const runWorker = async () => {
        while (!batchSyncAbortRef.current) {
          const idx = cursor++;
          if (idx >= targetAccIds.length) break;
          const accId = targetAccIds[idx];
          const row = rowByAccId.get(accId);
          setSyncingAccIds((prev) => new Set(prev).add(accId));
          setBatchSyncProgress(
            `[${instanceId}] 正在同步 (${idx + 1}/${targetAccIds.length})：${row?.employeeName || row?.email || accId}…`,
          );
          try {
            const res = await IPC.send('firefoxPoolSyncMuseLogin', {
              accountId: accId,
              otpTimeoutSec: batchOtpTimeoutSec,
              focusWindow: false,
              closeTabAfterLogin: autoCloseAfterSync,
            }).catch((e: any) => ({
              ok: false,
              aborted: false,
              gmailNotLoggedIn: false,
              error: String(e?.message || e),
            }));
            if (res.ok) {
              okCnt++;
              setSyncErrorByAccId((prev) => {
                if (!prev[accId]) return prev;
                const next = { ...prev };
                delete next[accId];
                return next;
              });
              setCheckedSyncAccIds((prev) => {
                if (!prev.has(accId)) return prev;
                const next = new Set(prev);
                next.delete(accId);
                return next;
              });
            } else if (!res.aborted && !batchSyncAbortRef.current) {
              const reason = res.error || '未知原因';
              if (res.gmailNotLoggedIn) {
                skippedGmailCnt++;
                setSyncErrorByAccId((prev) => ({
                  ...prev,
                  [accId]: { text: reason, gmailNotLoggedIn: true },
                }));
                setBatchSyncProgress(
                  `[${instanceId}] ⏭️ (${idx + 1}/${targetAccIds.length}) ${row?.employeeName || row?.email || accId}：邮箱未登录/需验证，已跳过`,
                );
              } else {
                failCnt++;
                lastFailReason = `${row?.employeeName || row?.email || accId}: ${reason}`;
                setSyncErrorByAccId((prev) => ({
                  ...prev,
                  [accId]: { text: reason },
                }));
                setBatchSyncProgress(
                  `[${instanceId}] ⚠️ (${idx + 1}/${targetAccIds.length}) ${lastFailReason}`,
                );
              }
            }
            await fetchState(false);
          } finally {
            setSyncingAccIds((prev) => {
              const next = new Set(prev);
              next.delete(accId);
              return next;
            });
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, targetAccIds.length) }, () => runWorker()),
      );

      const parts = [`成功 ${okCnt}/${targetAccIds.length} 个`];
      if (skippedGmailCnt > 0) parts.push(`邮箱未登录跳过 ${skippedGmailCnt} 个`);
      if (failCnt > 0) parts.push(`其它失败 ${failCnt} 个（最近：${lastFailReason}）`);

      if (batchSyncAbortRef.current) {
        message.info(`⏹ 已停止同步（${parts.join('，')}）`);
      } else if (skippedGmailCnt > 0 || failCnt > 0) {
        message.warning(`批量同步完成：${parts.join('，')}`, 6);
      } else {
        message.success(`批量同步完成：${parts.join('，')}`);
      }
      await fetchState(false);
      onPoolChanged?.();
    } finally {
      setSyncingAccIds(new Set());
      setBatchSyncProgress('');
      setBusyAction('');
    }
  };

  const handleCloseCheckedTabs = async (ids: number[]) => {
    if (!ids.length) return;
    setBusyAction('closeCheckedTabs');
    try {
      const res = await IPC.send('firefoxPoolCloseAccountTabs', ids);
      message.success(`已关闭 ${res?.closed ?? 0} 个勾选容器标签页`);
      fetchState(false);
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`关闭标签失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handleCloseAccountTab = async (accountId: number) => {
    setBusyAction(`closeTab:${accountId}`);
    try {
      await IPC.send('firefoxPoolCloseAccountTabs', [accountId]);
      message.success('已关闭该容器标签页');
      fetchState(false);
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`关闭标签失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handleUnassign = async (ids: number[]) => {
    if (!ids.length) return;
    setBusyAction('unassign');
    try {
      const st = await IPC.send('firefoxPoolUnassignAccounts', ids);
      setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
      setSelectedAccIds((prev) => {
        const next = new Set(prev);
        ids.forEach((id) => next.delete(id));
        return next;
      });
      setCheckedSyncAccIds((prev) => {
        const next = new Set(prev);
        ids.forEach((id) => next.delete(id));
        return next;
      });
      message.success(`已将 ${ids.length} 个账号切回独立 Chrome 模式（原有 Chrome 数据不受影响）`);
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`操作失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handlePruneInstance = async (instanceId: string) => {
    setBusyAction(`prune:${instanceId}`);
    try {
      const res = await IPC.send('firefoxPoolPruneInstance', instanceId);
      if (!res?.ok) {
        message.error(res?.error || '清理失败');
        return;
      }
      setFfState((prev) => ({ ...res.state, accounts: prev?.accounts }));
      message.success(
        `清理完成：已将 ${res.unassignedAccounts} 个未登录 Muse 的谷歌账号切回 Chrome${
          res.removedContainers > 0 ? `，删除 ${res.removedContainers} 个残留空容器` : ''
        }`,
      );
      onPoolChanged?.();
    } catch (e: any) {
      message.error(`清理失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handleImportExternalFirefox = async () => {
    setBusyAction('importExt');
    try {
      const res = await IPC.send('firefoxPoolImportExternalMuse');
      if (!res?.ok) {
        message.error(res?.error || '导入外部火狐失败');
        return;
      }
      setFfState((prev) => ({ ...res.state, accounts: prev?.accounts }));
      if (res.imported === 0) {
        if (res.error === '已取消目录选择') return;
        message.info(
          res.skipped > 0
            ? `外部火狐中的 ${res.skipped} 个已登录 Muse 均已导入过，无需重复导入`
            : res.error || '未在所选 Firefox 配置中发现新的已登录 Muse 账号',
        );
      } else {
        message.success(
          `✅ 已成功从你自己打开的外部 Firefox 无损克隆导入 ${res.imported} 个 Muse 账号${
            res.skipped > 0 ? `（跳过已导入 ${res.skipped} 个）` : ''
          }！`,
        );
        onPoolChanged?.();
      }
    } catch (e: any) {
      message.error(`导入异常：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const handleAssignSelected = async () => {
    const ids = Array.from(selectedAccIds);
    if (!ids.length) {
      message.warning('请先勾选要托管到 Firefox 的账号');
      return;
    }
    setBusyAction('assign');
    try {
      const res = await IPC.send('firefoxPoolAssignAccounts', {
        accountIds: ids,
        targetInstanceIds: targetInstanceIds.length ? targetInstanceIds : undefined,
      });
      setFfState((prev) => ({ ...res.state, accounts: prev?.accounts }));
      message.success(`已将 ${res.assigned} 个账号分配到 Firefox 容器`);
      onPoolChanged?.();
      if (targetInstanceIds.length) {
        setActiveInstanceId(targetInstanceIds[0]);
      }
      setTabKey('instances');
    } catch (e: any) {
      message.error(`分配失败：${e?.message || e}`);
    } finally {
      setBusyAction('');
    }
  };

  const totalFfBound = useMemo(() => Object.keys(ffState?.bindings || {}).length, [ffState?.bindings]);
  const onlineInstCount = useMemo(
    () => (ffState?.instances || []).filter((i) => i.controllerConnected).length,
    [ffState?.instances],
  );

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width="calc(100vw - 48px)"
      className="firefox-pool-modal"
      bodyStyle={{ maxHeight: 'calc(100dvh - 140px)', overflowY: 'auto', overflowX: 'hidden' }}
      centered
      destroyOnClose={false}
      title={
        <Space size={8} wrap>
          <span>🦊 Firefox 多容器引擎（谷歌建号 → 火狐日常省内存）</span>
          <Tag color={ffState?.settings?.enabled ? 'success' : 'default'}>
            {ffState?.settings?.enabled ? '🟢 已开启火狐接管' : '⚪ 接管已关闭（全走 Chrome）'}
          </Tag>
          <Tag color="orange">已分配容器 {totalFfBound} 个</Tag>
          <Tag color={onlineInstCount > 0 ? 'success' : 'default'}>
            在线实例 {onlineInstCount}/{ffState?.instances?.length || 0}
          </Tag>
        </Space>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <Modal title="选择补过开始 / 补兑邀请码的容器" open={redeemPickerOpen} width={800}
          okText={`开始处理勾选的 ${redeemAccountIds.filter((id) => redeemCandidates.some((b) => b.accountId === id)).length} 个账号`}
          okButtonProps={{ disabled: !redeemCandidates.some((b) => redeemAccountIds.includes(b.accountId)) }}
          onCancel={() => setRedeemPickerOpen(false)}
          onOk={() => {
            const ids = redeemCandidates.filter((b) => redeemAccountIds.includes(b.accountId)).map((b) => b.accountId);
            if (!ids.length) return;
            setRedeemPickerOpen(false);
            void handleRedeemUnredeemed(ids);
          }}>
          <Text type="secondary">先选火狐实例，再勾选需要处理的账号容器。不勾选的不会处理；已兑码和已归档账号自动排除。</Text>
          <Select mode="multiple" allowClear placeholder="选择一个或多个火狐实例" style={{ width: '100%', marginBlock: 12 }}
            value={redeemInstanceIds} onChange={(ids) => { setRedeemInstanceIds(ids); setRedeemAccountIds([]); }}
            options={(ffState?.instances || []).map((inst) => ({ value: inst.id, label: `${inst.name || inst.id} (${inst.id})` }))} />
          <Space style={{ marginBottom: 10 }}>
            <Button size="small" disabled={!redeemCandidates.length} onClick={() => setRedeemAccountIds(redeemCandidates.map((b) => b.accountId))}>全选所选实例的未兑码账号 ({redeemCandidates.length})</Button>
            <Button size="small" onClick={() => setRedeemAccountIds([])}>清空勾选</Button>
          </Space>
          <div style={{ maxHeight: '45vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {!redeemCandidates.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={redeemInstanceIds.length ? '所选实例没有未兑码账号' : '请先选择实例'} />}
            {redeemCandidates.map((binding) => <Checkbox key={binding.accountId} checked={redeemAccountIds.includes(binding.accountId)}
              style={{ margin: 0, padding: '8px 10px', border: '1px solid #eee', borderRadius: 6 }}
              onChange={(e) => setRedeemAccountIds((prev) => e.target.checked ? [...prev, binding.accountId] : prev.filter((id) => id !== binding.accountId))}>
              <Tag>{ffState?.instances.find((inst) => inst.id === binding.ffInstanceId)?.name || binding.ffInstanceId}</Tag>
              <Tag color="blue">{workerByAccId.get(binding.accountId)?.employeeName || binding.containerName}</Tag>
              {binding.email}
            </Checkbox>)}
          </div>
        </Modal>
        <Modal title="删除火狐实例" open={Boolean(deleteInstance)} okText="删除实例" cancelText="取消" okButtonProps={{ danger: true }} confirmLoading={busyAction === 'deleteInstance'}
          onCancel={() => { if (busyAction !== 'deleteInstance') setDeleteInstance(null); }}
          onOk={async () => {
            if (!deleteInstance || busyAction) return;
            setBusyAction('deleteInstance');
            try {
              const id = deleteInstance.id;
              const st = await IPC.send('firefoxPoolDeleteInstance', { instanceId: id, trashProfile: trashInstanceProfile });
              setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
              setTargetInstanceIds((prev) => prev.filter((value) => value !== id));
              setActiveInstanceId(st.instances[0]?.id || '');
              setDeleteInstance(null);
              onPoolChanged?.();
              message.success('实例已删除，账号数据仍保留');
            } catch (e: any) { message.error(`删除失败：${e?.message || e}`); }
            finally { setBusyAction(''); }
          }}>
          <p>删除「{deleteInstance?.name}」（{deleteInstance?.id}）会关闭该实例，并解除其 {deleteInstance?.count || 0} 个账号的火狐绑定。账号本身仍保留在软件中。</p>
          <Checkbox checked={trashInstanceProfile} disabled={busyAction === 'deleteInstance'} onChange={(e) => setTrashInstanceProfile(e.target.checked)}>同时将本地浏览器资料移到系统废纸篓（含登录状态）</Checkbox>
          <p style={{ color: '#888', marginTop: 10 }}>默认保留资料目录；重新分配账号需要重新同步登录。</p>
        </Modal>
        <Modal
          title={`修改实例名称 · ${renameInstance?.id || ''}`}
          open={Boolean(renameInstance)}
          confirmLoading={renaming}
          okText="保存"
          cancelText="取消"
          onCancel={() => { if (!renaming) setRenameInstance(null); }}
          onOk={async () => {
            if (!renameInstance || renaming) return;
            const name = renameInstance.name.trim();
            if (!name) { message.warning('请输入实例名称'); return; }
            setRenaming(true);
            try {
              const st = await IPC.send('firefoxPoolRenameInstance', { instanceId: renameInstance.id, name });
              setFfState((prev) => ({ ...st, accounts: prev?.accounts }));
              setRenameInstance(null);
              onPoolChanged?.();
              message.success('实例名称已保存');
            } catch (e: any) { message.error(`改名失败：${e?.message || e}`); }
            finally { setRenaming(false); }
          }}
        >
          <Input autoFocus maxLength={40} showCount value={renameInstance?.name || ''} disabled={renaming} onChange={(e) => setRenameInstance((prev) => prev ? { ...prev, name: e.target.value } : prev)} placeholder="输入实例名称" />
        </Modal>
        <Alert
          type={ffState?.settings?.enabled ? 'success' : 'warning'}
          showIcon
          style={{ paddingBlock: 7 }}
          message={
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, flex: 1, minWidth: 280 }}>
                {ffState?.settings?.enabled ? (
                  <>
                    <strong>火狐日常接管运行中：</strong>
                    已分配容器的账号在「Muse 专用打开、群发、点允许、轮巡、Mini窗」使用火狐；账号列表普通打开使用 Chrome；
                    <strong>所有建号任务（GM / MU注册 / MU-码 / MU-连）仍 100% 固定走原谷歌 Chrome</strong>，绝不串台！
                  </>
                ) : (
                  <>
                    <strong>当前火狐接管处于关闭状态（防误弹保护）：</strong>
                    账号页与 Muse 工作台 <strong>100% 走原谷歌 Chrome，绝不自动弹出火狐</strong>。
                    建议先在下方将谷歌注册好的员工点「🔄 同步登录 Muse（Chrome取码）」落座到火狐容器，准备好后再打开右侧开关！
                  </>
                )}
              </span>
              <Space size={6}>
                <Text strong style={{ fontSize: 12.5 }}>启用火狐日常接管：</Text>
                <Switch
                  checked={Boolean(ffState?.settings?.enabled)}
                  loading={savingSettings}
                  checkedChildren="已启用"
                  unCheckedChildren="已停用"
                  onChange={handleToggleEngineEnabled}
                />
              </Space>
            </div>
          }
        />

        <Card size="small" bodyStyle={{ padding: '10px 12px' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
            <Space size={6}>
              <Text strong style={{ fontSize: 12.5 }}>
                单 Firefox 最大账号数：
              </Text>
              <InputNumber
                size="small"
                min={5}
                max={120}
                value={maxPerBrowser}
                onChange={(v) => setMaxPerBrowser(Number(v) || 35)}
                style={{ width: 72 }}
              />
              {[30, 35, 40, 50].map((preset) => (
                <Tag
                  key={preset}
                  color={maxPerBrowser === preset ? 'orange' : 'default'}
                  style={{ margin: 0, cursor: 'pointer', fontSize: 11 }}
                  onClick={() => setMaxPerBrowser(preset)}
                >
                  {preset}个
                </Tag>
              ))}
            </Space>

            <Divider type="vertical" style={{ margin: 0 }} />

            <Space size={6} style={{ flex: 1, minWidth: 260 }}>
              <Text style={{ fontSize: 12, whiteSpace: 'nowrap' }}>Firefox 程序路径：</Text>
              <Input
                size="small"
                value={executablePath}
                onChange={(e) => setExecutablePath(e.target.value)}
                placeholder={ffState?.resolvedExecutablePath || '自动探测 Firefox Developer Edition'}
                style={{ flex: 1, minWidth: 180, fontSize: 12 }}
              />
            </Space>

            <Space size={6}>
              <Button
                size="small"
                type="primary"
                loading={savingSettings}
                onClick={handleSaveSettings}
              >
                保存配置
              </Button>
              <Button
                size="small"
                icon={<ReloadOutlined spin={loading} />}
                onClick={() => fetchState(false)}
              >
                刷新状态
              </Button>
            </Space>
          </div>
          {ffState && !ffState.executableExists && (
            <div style={{ marginTop: 6, color: '#cf1322', fontSize: 12 }}>
              ⚠️ 未检测到 Firefox 可执行文件（当前路径：{ffState.resolvedExecutablePath}），请安装 Firefox Developer Edition 或填写路径。
            </div>
          )}
          {ffState && ffState.executableExists && ffState.editionWarning && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 8, paddingBlock: 5 }}
              message={<span style={{ fontSize: 12 }}>{ffState.editionWarning}</span>}
            />
          )}
        </Card>

        <Tabs
          activeKey={tabKey}
          onChange={(k) => setTabKey(k as 'instances' | 'assign' | 'batch_signup')}
          size="small"
          items={[
            {
              key: 'instances',
              label: `🦊 Firefox 实例与容器 (${ffState?.instances?.length || 0} 个浏览器 · ${totalFfBound} 账号)`,
              children: (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <Space size={10} wrap>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        推荐流程：谷歌 Chrome 完成建号 → 勾选或按实例「从原 Chrome 取验证码同步登录火狐」。
                      </Text>
                      <Checkbox
                        checked={autoCloseAfterSync}
                        onChange={(e) => setAutoCloseAfterSync(e.target.checked)}
                        style={{ fontSize: 12 }}
                      >
                        批量同步后自动关标签省内存（登录态保留）
                      </Checkbox>
                    </Space>
                    <Space size={6} wrap>
                      {batchSyncProgress && (
                        <Tag color="processing" style={{ margin: 0 }}>
                          <SyncOutlined spin /> {batchSyncProgress}
                        </Tag>
                      )}
                      {batchGoogleProgress && (
                        <Tag color="cyan" style={{ margin: 0 }}>
                          <SyncOutlined spin /> {batchGoogleProgress}
                        </Tag>
                      )}
                      {isGoogleLoginRunning && (
                        <Button
                          size="small"
                          type="primary"
                          danger
                          icon={<StopOutlined />}
                          loading={stoppingGoogleLogin}
                          onClick={() => handleStopGoogleLogin()}
                        >
                          ⏹ 停止登录谷歌
                        </Button>
                      )}
                      {isSyncRunning && (
                        <Button
                          size="small"
                          type="primary"
                          danger
                          icon={<StopOutlined />}
                          loading={stoppingSync}
                          onClick={() => handleStopSyncLogin()}
                        >
                          ⏹ 停止同步
                        </Button>
                      )}
                      <Tooltip title="自动扫描你自己打开的外部 Firefox 配置目录，把里面已登录的 Muse 账号（含普通默认页与多容器）无损克隆导入到软件火狐池（不关闭、不影响原浏览器）">
                        <Button
                          size="small"
                          loading={busyAction === 'importExt'}
                          onClick={handleImportExternalFirefox}
                        >
                          📥 导入外部自开火狐 Muse
                        </Button>
                      </Tooltip>
                      <Button
                        size="small"
                        type="primary"
                        icon={<PlusOutlined />}
                        loading={busyAction === 'create'}
                        onClick={handleCreateInstance}
                      >
                        新建 Firefox 实例
                      </Button>
                    </Space>
                  </div>

                  {!ffState?.instances || ffState.instances.length === 0 ? (
                    <Empty description="暂无 Firefox 实例，请先点击「批量分配 / 切换引擎」或新建实例" />
                  ) : (
                    (() => {
                      const allBindings = Object.values(ffState.bindings || {});
                      const bindingsByInst = new Map<string, typeof allBindings>();
                      for (const b of allBindings) {
                        const list = bindingsByInst.get(b.ffInstanceId) || [];
                        list.push(b);
                        bindingsByInst.set(b.ffInstanceId, list);
                      }

                      const isAccountMuseReady = (
                        b: (typeof allBindings)[number],
                        instObj?: (typeof ffState.instances)[number],
                      ) => {
                        if (b.museLoginStatus) return b.museLoginStatus === 'logged_in';
                        if (rowByAccId.get(b.accountId)?.online) return true;
                        if (b.museSyncedAt) return true;
                        const cHit = instObj?.containers?.find(
                          (c) =>
                            (b.cookieStoreId && c.cookieStoreId === b.cookieStoreId) ||
                            (b.containerName && c.name === b.containerName),
                        );
                        return Boolean(cHit?.hasMuseSession);
                      };

                      const isAccountGoogleReady = (
                        b: (typeof allBindings)[number],
                        instObj?: (typeof ffState.instances)[number],
                      ) => {
                        if (b.googleLoginStatus) return b.googleLoginStatus === 'logged_in';
                        if (b.googleLoggedInAt) return true;
                        const cHit = instObj?.containers?.find(
                          (c) =>
                            (b.cookieStoreId && c.cookieStoreId === b.cookieStoreId) ||
                            (b.containerName && c.name === b.containerName),
                        );
                        return Boolean(cHit?.hasGoogleSession);
                      };

                      const inst =
                        ffState.instances.find((i) => i.id === activeInstanceId) || ffState.instances[0];
                      const instBindings = bindingsByInst.get(inst.id) || [];
                      const liveTabsByStore = new Map((inst.tabs || []).map((t) => [t.cookieStoreId, t]));
                      const liveContainersByStore = new Map(
                        (inst.containers || []).map((c) => [c.cookieStoreId, c]),
                      );
                      const liveContainersByName = new Map(
                        (inst.containers || []).map((c) => [c.name, c]),
                      );

                      const searchKw = instSearch.trim().toLowerCase();
                      const filteredInstBindings = searchKw
                        ? instBindings.filter((b) => {
                            const w = workerByAccId.get(b.accountId);
                            const r = rowByAccId.get(b.accountId);
                            const emp = (w?.employeeName || r?.employeeName || '').toLowerCase();
                            return (
                              b.email.toLowerCase().includes(searchKw) ||
                              b.containerName.toLowerCase().includes(searchKw) ||
                              emp.includes(searchKw)
                            );
                          })
                        : instBindings;

                      const checkedInInstIds = instBindings
                        .filter((b) => checkedSyncAccIds.has(b.accountId))
                        .map((b) => b.accountId);
                      const unsyncedInInstIds = instBindings
                        .filter((b) => !isAccountMuseReady(b, inst))
                        .map((b) => b.accountId);
                      const googleUnloggedInInstIds = instBindings
                        .filter((b) => !isAccountGoogleReady(b, inst))
                        .map((b) => b.accountId);
                      const unredeemedInInstIds = instBindings
                        .filter((b) => !inviteRedeemedMap[String(b.email || '').trim().toLowerCase()])
                        .map((b) => b.accountId);
                      const readyInInstCount = instBindings.length - unsyncedInInstIds.length;
                      const googleReadyInInstCount = instBindings.length - googleUnloggedInInstIds.length;

                      const visibleIds = filteredInstBindings.map((b) => b.accountId);
                      const checkedVisibleCount = visibleIds.filter((id) => checkedSyncAccIds.has(id)).length;
                      const allVisibleChecked =
                        visibleIds.length > 0 && checkedVisibleCount === visibleIds.length;
                      const someVisibleChecked = checkedVisibleCount > 0 && !allVisibleChecked;

                      const instNameMap = new Map(
                        ffState.instances.map((i) => [i.id, i.name ? `${i.name} (${i.id})` : i.id]),
                      );
                      const nonEmptyInstIds = ffState.instances
                        .filter((i) => (bindingsByInst.get(i.id)?.length || 0) > 0)
                        .map((i) => i.id);
                      const runningInstIds = ffState.instances
                        .filter((i) => i.running)
                        .map((i) => i.id);
                      const validCheckedInstIds = ffState.instances
                        .filter((i) => checkedInstIds.has(i.id))
                        .map((i) => i.id);
                      const targetBatchLaunchIds =
                        validCheckedInstIds.length > 0 ? validCheckedInstIds : nonEmptyInstIds;
                      const targetBatchCloseIds =
                        validCheckedInstIds.length > 0
                          ? validCheckedInstIds.filter((id) =>
                              ffState.instances.some((i) => i.id === id && i.running),
                            )
                          : runningInstIds;

                      return (
                        <>
                          {/* 批量实例操作栏 */}
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              flexWrap: 'wrap',
                              gap: 8,
                              padding: '5px 10px',
                              borderRadius: 8,
                              background: 'rgba(22, 119, 255, 0.04)',
                              border: '1px solid rgba(22, 119, 255, 0.14)',
                            }}
                          >
                            <Space size={6} wrap>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                实例批控{validCheckedInstIds.length > 0 ? `（已勾 ${validCheckedInstIds.length} 个）` : '（未勾则针对全部有号/运行中实例）'}：
                              </Text>
                              <Button
                                size="small"
                                disabled={!nonEmptyInstIds.length || Boolean(busyAction)}
                                onClick={() => setCheckedInstIds(new Set(nonEmptyInstIds))}
                              >
                                选有号 ({nonEmptyInstIds.length})
                              </Button>
                              <Button
                                size="small"
                                disabled={!runningInstIds.length || Boolean(busyAction)}
                                onClick={() => setCheckedInstIds(new Set(runningInstIds))}
                              >
                                选运行中 ({runningInstIds.length})
                              </Button>
                              {validCheckedInstIds.length > 0 && (
                                <Button
                                  size="small"
                                  type="text"
                                  disabled={Boolean(busyAction)}
                                  onClick={() => setCheckedInstIds(new Set())}
                                >
                                  清空
                                </Button>
                              )}
                            </Space>

                            <Space size={8} wrap>
                              {batchInstProgress && (
                                <Tag color="processing" style={{ margin: 0 }}>
                                  <SyncOutlined spin /> {batchInstProgress}
                                </Tag>
                              )}
                              {(busyAction === 'batchInstLaunch' || busyAction === 'batchInstClose') && (
                                <Button
                                  size="small"
                                  type="primary"
                                  danger
                                  icon={<StopOutlined />}
                                  onClick={() => {
                                    batchInstAbortRef.current = true;
                                  }}
                                >
                                  停止
                                </Button>
                              )}
                              <Tooltip title="开启后，每启动完一个实例，会依次逐个打开该实例下所有账号的 Muse 标签页（带间隔防卡死）">
                                <Space size={4} style={{ cursor: 'pointer' }} onClick={() => !busyAction && setLaunchAlsoOpenMuse((v) => !v)}>
                                  <Switch
                                    size="small"
                                    checked={launchAlsoOpenMuse}
                                    disabled={Boolean(busyAction)}
                                    onChange={setLaunchAlsoOpenMuse}
                                  />
                                  <Text style={{ fontSize: 12 }}>打开实例同时依次开全 Muse</Text>
                                </Space>
                              </Tooltip>
                              <Button
                                size="small"
                                type="primary"
                                icon={<RocketOutlined />}
                                loading={busyAction === 'batchInstLaunch'}
                                disabled={!targetBatchLaunchIds.length || (Boolean(busyAction) && busyAction !== 'batchInstLaunch')}
                                onClick={() =>
                                  void handleBatchLaunchInstances(
                                    targetBatchLaunchIds,
                                    bindingsByInst,
                                    instNameMap,
                                  )
                                }
                              >
                                {validCheckedInstIds.length > 0
                                  ? `批量打开实例 (${targetBatchLaunchIds.length})`
                                  : `批量打开有号实例 (${targetBatchLaunchIds.length})`}
                              </Button>
                              <Button
                                size="small"
                                danger
                                icon={<PoweroffOutlined />}
                                loading={busyAction === 'batchInstClose'}
                                disabled={!targetBatchCloseIds.length || (Boolean(busyAction) && busyAction !== 'batchInstClose')}
                                onClick={() =>
                                  void handleBatchCloseInstances(targetBatchCloseIds, instNameMap)
                                }
                              >
                                批量关闭 ({targetBatchCloseIds.length})
                              </Button>
                            </Space>
                          </div>

                          {/* 顶部实例标签栏：一键快速切换实例，替代冗长的流式垂直堆叠列表 */}
                          <div
                            className="ff-instance-grid"
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              gap: 6,
                              padding: '6px 8px',
                              borderRadius: 8,
                              background: 'rgba(0, 0, 0, 0.025)',
                              border: '1px solid rgba(0, 0, 0, 0.06)',
                            }}
                          >
                            {ffState.instances.map((tabInst) => {
                              const isSelected = tabInst.id === inst.id;
                              const bList = bindingsByInst.get(tabInst.id) || [];
                              const readyCnt = bList.filter((b) => isAccountMuseReady(b, tabInst)).length;
                              const checkedCnt = bList.filter((b) => checkedSyncAccIds.has(b.accountId)).length;
                              const instSyncing =
                                busyAction === `batchSync:${tabInst.id}` ||
                                bList.some((b) => syncingAccIds.has(b.accountId));
                              const dotColor = tabInst.controllerConnected
                                ? '#52c41a'
                                : tabInst.running
                                  ? '#faad14'
                                  : '#bfbfbf';

                              return (
                                <div
                                  key={tabInst.id}
                                  onClick={() => setActiveInstanceId(tabInst.id)}
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 5,
                                    padding: '4px 10px',
                                    borderRadius: 6,
                                    cursor: 'pointer',
                                    userSelect: 'none',
                                    fontSize: 12,
                                    fontWeight: isSelected ? 600 : 400,
                                    color: isSelected ? '#d46b08' : 'inherit',
                                    background: isSelected ? 'rgba(250, 140, 22, 0.14)' : '#fff',
                                    border: isSelected
                                      ? '1.5px solid #fa8c16'
                                      : '1px solid rgba(0, 0, 0, 0.1)',
                                    boxShadow: isSelected ? '0 1px 4px rgba(250, 140, 22, 0.18)' : 'none',
                                    transition: 'all 0.15s',
                                  }}
                                >
                                  <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', alignItems: 'center' }}>
                                    <Checkbox
                                      checked={checkedInstIds.has(tabInst.id)}
                                      disabled={Boolean(busyAction)}
                                      onChange={(e) => {
                                        const checked = e.target.checked;
                                        setCheckedInstIds((prev) => {
                                          const next = new Set(prev);
                                          if (checked) next.add(tabInst.id);
                                          else next.delete(tabInst.id);
                                          return next;
                                        });
                                      }}
                                    />
                                  </span>
                                  <span
                                    style={{
                                      width: 7,
                                      height: 7,
                                      borderRadius: '50%',
                                      background: dotColor,
                                      display: 'inline-block',
                                    }}
                                  />
                                  <span className="ff-instance-name" title={`${tabInst.name || tabInst.id} (${tabInst.id})`}>🦊 {tabInst.name || tabInst.id} ({tabInst.id})</span>
                                  <span style={{ fontSize: 11, opacity: 0.78 }}>
                                    ({readyCnt}/{bList.length})
                                  </span>
                                  {checkedCnt > 0 && (
                                    <Tag
                                      color="orange"
                                      style={{
                                        margin: 0,
                                        paddingInline: 4,
                                        fontSize: 10,
                                        lineHeight: '15px',
                                      }}
                                    >
                                      勾{checkedCnt}
                                    </Tag>
                                  )}
                                  {instSyncing && <SyncOutlined spin style={{ color: '#1677ff', fontSize: 11 }} />}
                                </div>
                              );
                            })}
                          </div>

                          {/* 当前选中的单个 Firefox 实例详情卡片 */}
                          <Card
                            key={inst.id}
                            size="small"
                            title={
                              <Space size={6} wrap>
                                <Text strong style={{ fontSize: 13 }}>
                                  {inst.name || inst.id} ({inst.id})
                                </Text>
                                <Button size="small" type="link" disabled={Boolean(busyAction)} onClick={() => setRenameInstance({ id: inst.id, name: inst.name || inst.id })}>改名</Button>
                                <Tag
                                  color={inst.controllerConnected ? 'success' : inst.running ? 'warning' : 'default'}
                                  style={{ margin: 0, fontSize: 11 }}
                                >
                                  {inst.controllerConnected
                                    ? '🟢 容器桥接已连线'
                                    : inst.running
                                      ? `🟡 进程启动中 (PID:${inst.pid})`
                                      : '⚪ 未启动'}
                                </Tag>
                                <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                                  容量 {inst.assignedCount} / {ffState.settings.maxAccountsPerBrowser}
                                </Tag>
                                <Tag color={readyInInstCount === instBindings.length && instBindings.length > 0 ? 'success' : 'default'} style={{ margin: 0, fontSize: 11 }}>
                                  Muse {readyInInstCount} / {instBindings.length}
                                </Tag>
                                <Tag color={googleReadyInInstCount === instBindings.length && instBindings.length > 0 ? 'cyan' : 'default'} style={{ margin: 0, fontSize: 11 }}>
                                  谷歌邮箱 {googleReadyInInstCount} / {instBindings.length}
                                </Tag>
                                <Tag style={{ margin: 0, fontSize: 11 }}>
                                  已开标签 {inst.tabs?.length || 0} 个
                                </Tag>
                              </Space>
                            }
                          >
                            <div style={{ marginBottom: 10 }}>
                              <Space size={6} wrap>
                                {busyAction === 'checkLogin' ? <Button size="small" danger onClick={() => { stopLoginCheckRef.current = true; }}>停止检测 ({loginCheckProgress})</Button> : <>
                                  <Tooltip title="逐个打开并激活 Muse 页面，核验聊天页或验证码登录页；检测结果自动写回。加载超时显示未确认。"><Button size="small" disabled={Boolean(busyAction) || !instBindings.length} onClick={() => void handleCheckLogin(instBindings.map((b) => b.accountId))}>检测全部登录状态</Button></Tooltip>
                                  <Button size="small" disabled={Boolean(busyAction) || !checkedInInstIds.length} onClick={() => void handleCheckLogin(checkedInInstIds)}>检测勾选 ({checkedInInstIds.length})</Button>
                                </>}
                                {busyAction === 'checkGoogleLogin' ? (
                                  <Button size="small" danger onClick={() => { stopGoogleCheckRef.current = true; }}>
                                    停止核验邮箱 ({googleCheckProgress})
                                  </Button>
                                ) : (
                                  <Tooltip title="核验该实例容器内 Google 邮箱登录态（与 Muse 检测完全独立，不影响 Muse 标签页）">
                                    <Button
                                      size="small"
                                      disabled={Boolean(busyAction) || !(checkedInInstIds.length || instBindings.length)}
                                      onClick={() => void handleCheckGoogleLogin(checkedInInstIds.length ? checkedInInstIds : instBindings.map((b) => b.accountId))}
                                    >
                                      🔍 核验谷歌邮箱 ({checkedInInstIds.length || instBindings.length})
                                    </Button>
                                  </Tooltip>
                                )}
                                {isGoogleLoginRunning && (
                                  <Button
                                    size="small"
                                    type="primary"
                                    danger
                                    icon={<StopOutlined />}
                                    loading={stoppingGoogleLogin}
                                    onClick={() => handleStopGoogleLogin()}
                                  >
                                    ⏹ 停止登录谷歌
                                  </Button>
                                )}
                                <Tooltip title="在当前火狐实例的各自容器中，依次自动填邮箱/密码/2FA 登录已勾选账号的 Google 邮箱（独立记录在「火狐邮箱登录」列）">
                                  <Button
                                    size="small"
                                    style={{ borderColor: '#0891b2', color: '#0e7490' }}
                                    disabled={checkedInInstIds.length === 0 || Boolean(busyAction)}
                                    onClick={() => handleBatchLoginGoogle(inst.id, checkedInInstIds)}
                                  >
                                    📧 登录勾选谷歌 ({checkedInInstIds.length})
                                  </Button>
                                </Tooltip>
                                {googleUnloggedInInstIds.length > 0 && (
                                  <Tooltip title="一键在火狐容器中批量登录当前实例所有尚未登录 Google 邮箱的账号">
                                    <Button
                                      size="small"
                                      style={{ borderColor: '#06b6d4', color: '#0891b2', background: '#ecfeff' }}
                                      disabled={Boolean(busyAction)}
                                      onClick={() => handleBatchLoginGoogle(inst.id, googleUnloggedInInstIds)}
                                    >
                                      📧 登录未登谷歌 ({googleUnloggedInInstIds.length})
                                    </Button>
                                  </Tooltip>
                                )}
                                {batchOpenProgress && busyAction === `batchOpen:${inst.id}` ? (
                                  <Button size="small" danger onClick={() => { stopBatchOpenRef.current = true; }}>
                                    停止打开 ({batchOpenProgress.done}/{batchOpenProgress.total})
                                  </Button>
                                ) : (
                                  <>
                                    <Tooltip title="逐个在本实例所有账号的火狐容器中打开 Muse；已有 Muse 页面会复用">
                                      <Button size="small" disabled={!instBindings.length || Boolean(busyAction)} onClick={() => void handleBatchOpenMuse(inst.id, instBindings.map((b) => b.accountId))}>
                                        打开全部 Muse ({instBindings.length})
                                      </Button>
                                    </Tooltip>
                                    <Button size="small" disabled={!checkedInInstIds.length || Boolean(busyAction)} onClick={() => void handleBatchOpenMuse(inst.id, checkedInInstIds)}>
                                      打开勾选 Muse ({checkedInInstIds.length})
                                    </Button>
                                  </>
                                )}
                                {isSyncRunning && (
                                  <Button
                                    size="small"
                                    type="primary"
                                    danger
                                    icon={<StopOutlined />}
                                    loading={stoppingSync}
                                    onClick={() => handleStopSyncLogin()}
                                  >
                                    ⏹ 停止同步
                                  </Button>
                                )}
                                <Tooltip title="仅同步当前实例下已勾选的账号（逐个顺序执行：先静默唤醒原 Chrome 就绪 Gmail 后再打开火狐容器填邮箱发码，避免提前多开导致会话过期）">
                                  <Button
                                    size="small"
                                    type="primary"
                                    icon={<SyncOutlined spin={busyAction === `batchSync:${inst.id}`} />}
                                    disabled={checkedInInstIds.length === 0 || Boolean(busyAction)}
                                    onClick={() => handleBatchSyncInstance(inst.id, checkedInInstIds)}
                                  >
                                    🔄 同步勾选 ({checkedInInstIds.length})
                                  </Button>
                                </Tooltip>
                                {unsyncedInInstIds.length > 0 && (
                                  <Tooltip title="一键同步当前实例下全部尚未同步登录 Muse 的账号">
                                    <Button
                                      size="small"
                                      type="primary"
                                      ghost
                                      icon={<SyncOutlined spin={busyAction === `batchSync:${inst.id}`} />}
                                      disabled={Boolean(busyAction)}
                                      onClick={() => handleBatchSyncInstance(inst.id, unsyncedInInstIds)}
                                    >
                                      🔄 同步未登录 ({unsyncedInInstIds.length})
                                    </Button>
                                  </Tooltip>
                                )}
                                <Button
                                  size="small"
                                  danger
                                  ghost
                                  disabled={Boolean(busyAction && busyAction !== `prune:${inst.id}`)}
                                  loading={busyAction === `prune:${inst.id}`}
                                  onClick={() => handlePruneInstance(inst.id)}
                                >
                                  🧹 清理无 Muse 账号/空容器
                                </Button>
                                <Button
                                  size="small"
                                  type={inst.running ? 'default' : 'primary'}
                                  icon={<RocketOutlined />}
                                  loading={busyAction === `launch:${inst.id}`}
                                  onClick={() => handleLaunchInstance(inst.id)}
                                >
                                  {inst.running ? '重新拉起/置前' : '启动 Firefox'}
                                </Button>
                                {inst.running && (
                                  <Button
                                    size="small"
                                    danger
                                    icon={<PoweroffOutlined />}
                                    loading={busyAction === `close:${inst.id}`}
                                    onClick={() => handleCloseInstance(inst.id)}
                                  >
                                    关闭实例
                                  </Button>
                                )}
                                <Button size="small" danger disabled={Boolean(busyAction)} onClick={() => { setTrashInstanceProfile(false); setDeleteInstance({ id: inst.id, name: inst.name || inst.id, count: instBindings.length }); }}>删除实例</Button>
                              </Space>
                            </div>
                            {instBindings.length === 0 ? (
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                该实例暂未分配账号，可切换到上方「批量分配 / 切换引擎」分配。
                              </Text>
                            ) : (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                {/* 本实例勾选与筛选工具栏 */}
                                <div
                                  className="ff-account-list"
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                    flexWrap: 'wrap',
                                    gap: 8,
                                    padding: '4px 8px',
                                    borderRadius: 6,
                                    background: 'rgba(0, 0, 0, 0.02)',
                                  }}
                                >
                                  <Space size={8} wrap>
                                    <Checkbox
                                      checked={allVisibleChecked}
                                      indeterminate={someVisibleChecked}
                                      onChange={(e) => {
                                        const check = e.target.checked;
                                        setCheckedSyncAccIds((prev) => {
                                          const next = new Set(prev);
                                          visibleIds.forEach((id) => {
                                            if (check) next.add(id);
                                            else next.delete(id);
                                          });
                                          return next;
                                        });
                                      }}
                                      style={{ fontSize: 12 }}
                                    >
                                      全选当前列表 ({checkedVisibleCount}/{filteredInstBindings.length})
                                    </Checkbox>
                                    <Button
                                      size="small"
                                      style={{ fontSize: 11.5 }}
                                      disabled={unsyncedInInstIds.length === 0}
                                      onClick={() => {
                                        setCheckedSyncAccIds((prev) => {
                                          const next = new Set(prev);
                                          instBindings.forEach((b) => next.delete(b.accountId));
                                          unsyncedInInstIds.forEach((id) => next.add(id));
                                          return next;
                                        });
                                      }}
                                    >
                                      选未登Muse ({unsyncedInInstIds.length})
                                    </Button>
                                    <Button
                                      size="small"
                                      style={{ fontSize: 11.5 }}
                                      disabled={googleUnloggedInInstIds.length === 0}
                                      onClick={() => {
                                        setCheckedSyncAccIds((prev) => {
                                          const next = new Set(prev);
                                          instBindings.forEach((b) => next.delete(b.accountId));
                                          googleUnloggedInInstIds.forEach((id) => next.add(id));
                                          return next;
                                        });
                                      }}
                                    >
                                      选未登谷歌 ({googleUnloggedInInstIds.length})
                                    </Button>
                                    <Button
                                      size="small"
                                      style={{ fontSize: 11.5 }}
                                      disabled={unredeemedInInstIds.length === 0}
                                      onClick={() => {
                                        setCheckedSyncAccIds((prev) => {
                                          const next = new Set(prev);
                                          instBindings.forEach((b) => next.delete(b.accountId));
                                          unredeemedInInstIds.forEach((id) => next.add(id));
                                          return next;
                                        });
                                      }}
                                    >
                                      选未兑码 ({unredeemedInInstIds.length})
                                    </Button>
                                    <Button
                                      size="small"
                                      style={{ fontSize: 11.5 }}
                                      disabled={checkedInInstIds.length === 0}
                                      onClick={() => {
                                        setCheckedSyncAccIds((prev) => {
                                          const next = new Set(prev);
                                          instBindings.forEach((b) => next.delete(b.accountId));
                                          return next;
                                        });
                                      }}
                                    >
                                      清空本实例勾选 ({checkedInInstIds.length})
                                    </Button>
                                    <Input.Search
                                      size="small"
                                      allowClear
                                      placeholder="搜本实例邮箱 / 工号 / 容器"
                                      value={instSearch}
                                      onChange={(e) => setInstSearch(e.target.value)}
                                      style={{ width: 190 }}
                                    />
                                  </Space>

                                  {checkedInInstIds.length > 0 && (
                                    <Space size={6} wrap>
                                      <Button
                                        size="small"
                                        style={{ fontSize: 11.5 }}
                                        loading={busyAction === 'closeCheckedTabs'}
                                        onClick={() => handleCloseCheckedTabs(checkedInInstIds)}
                                      >
                                        关勾选标签
                                      </Button>
                                      <Button
                                        size="small"
                                        danger
                                        style={{ fontSize: 11.5 }}
                                        loading={busyAction === 'unassign'}
                                        onClick={() => handleUnassign(checkedInInstIds)}
                                      >
                                        勾选切回 Chrome
                                      </Button>
                                    </Space>
                                  )}
                                </div>

                                {/* 当前实例容器账号列表 */}
                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 6,
                                    maxHeight: '50vh',
                                    overflowY: 'auto',
                                    overflowX: 'auto',
                                    paddingRight: 2,
                                  }}
                                >
                                  <div className="ff-account-row ff-account-header">
                                    <div className="ff-account-details"><span /><span>工号 / 容器</span><span>邮箱</span><span>火狐邮箱</span><span>Muse 状态</span><span>邀请码</span></div><span>操作</span>
                                  </div>
                                  {filteredInstBindings.map((b) => {
                                    const w = workerByAccId.get(b.accountId);
                                    const rowInfo = rowByAccId.get(b.accountId);
                                    const liveTab = b.cookieStoreId
                                      ? liveTabsByStore.get(b.cookieStoreId)
                                      : inst.tabs?.find((t) => t.containerName === b.containerName);
                                    const liveContainer = b.cookieStoreId
                                      ? liveContainersByStore.get(b.cookieStoreId)
                                      : liveContainersByName.get(b.containerName);
                                    const isMuseLive = Boolean(rowInfo?.online);
                                    const hasMuseSaved = b.museLoginStatus ? b.museLoginStatus === 'logged_in' : Boolean(b.museSyncedAt || liveContainer?.hasMuseSession);
                                    const hasGoogleSaved = b.googleLoginStatus ? b.googleLoginStatus === 'logged_in' : Boolean(b.googleLoggedInAt || liveContainer?.hasGoogleSession);
                                    const isRowSyncing = syncingAccIds.has(b.accountId);
                                    const isRowGoogleLogging = googleLoginAccIds.has(b.accountId);
                                    const isChecked = checkedSyncAccIds.has(b.accountId);
                                    const empLabel = w?.employeeName || rowInfo?.employeeName || '';

                                    return (
                                      <div
                                        key={b.accountId}
                                        className="ff-account-row"
                                        onClick={() => {
                                          setCheckedSyncAccIds((prev) => {
                                            const next = new Set(prev);
                                            if (next.has(b.accountId)) next.delete(b.accountId);
                                            else next.add(b.accountId);
                                            return next;
                                          });
                                        }}
                                        style={{
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 8,
                                          padding: '5px 8px',
                                          borderRadius: 6,
                                          cursor: 'pointer',
                                          border: isChecked
                                            ? '1px solid #fa8c16'
                                            : '1px solid rgba(0,0,0,0.08)',
                                          background: isChecked
                                            ? 'rgba(250, 140, 22, 0.08)'
                                            : isMuseLive || hasMuseSaved
                                              ? 'rgba(82, 196, 26, 0.06)'
                                              : 'rgba(0,0,0,0.015)',
                                        }}
                                      >
                                        <div className="ff-account-details">
                                          <span onClick={(e) => e.stopPropagation()}>
                                            <Checkbox
                                              checked={isChecked}
                                              onChange={(e) => {
                                                const checked = e.target.checked;
                                                setCheckedSyncAccIds((prev) => {
                                                  const next = new Set(prev);
                                                  if (checked) next.add(b.accountId);
                                                  else next.delete(b.accountId);
                                                  return next;
                                                });
                                              }}
                                            />
                                          </span>
                                          <Tooltip title={`容器：${b.containerName}`}><Tag color={empLabel ? 'blue' : 'orange'} style={{ margin: 0, fontSize: 11 }}>{empLabel || b.containerName}</Tag></Tooltip>
                                          <Text style={{ fontSize: 12 }} ellipsis={{ tooltip: b.email }}>
                                            {b.email}
                                          </Text>
                                          {isRowGoogleLogging ? (
                                            <Tag color="processing" style={{ margin: 0, fontSize: 10.5 }}>
                                              <SyncOutlined spin /> 正在登录谷歌…
                                            </Tag>
                                          ) : googleErrorByAccId[b.accountId] ? (
                                            <Tooltip title={googleErrorByAccId[b.accountId]}>
                                              <Tag color="error" style={{ margin: 0, fontSize: 10.5 }}>
                                                ⚠️ {googleErrorByAccId[b.accountId].slice(0, 14)}
                                              </Tag>
                                            </Tooltip>
                                          ) : hasGoogleSaved ? (
                                            <Tooltip title={`Google 邮箱已在火狐容器登录${b.googleLoginCheckedAt || b.googleLoggedInAt ? `（${new Date(b.googleLoginCheckedAt || b.googleLoggedInAt || 0).toLocaleString()}）` : ''}`}>
                                              <Tag color="cyan" style={{ margin: 0, fontSize: 10.5 }}>
                                                ✅ 邮箱已登录
                                              </Tag>
                                            </Tooltip>
                                          ) : b.googleLoginStatus === 'login_required' ? (
                                            <Tooltip title={`最近核验：${b.googleLoginCheckedAt ? new Date(b.googleLoginCheckedAt).toLocaleString() : '暂无'}，需登录 Google 邮箱`}>
                                              <Tag color="error" style={{ margin: 0, fontSize: 10.5 }}>
                                                🔑 邮箱未登录
                                              </Tag>
                                            </Tooltip>
                                          ) : (
                                            <Tooltip title="尚未在该火狐容器登录或核验 Google 邮箱">
                                              <Tag color="default" style={{ margin: 0, fontSize: 10.5 }}>
                                                ⚪ 邮箱未确认
                                              </Tag>
                                            </Tooltip>
                                          )}
                                          {b.museLoginStatus && !isRowSyncing ? (
                                            <Tooltip title={`最近检测：${b.museLoginCheckedAt ? new Date(b.museLoginCheckedAt).toLocaleString() : '暂无'}；可点击检测重新核验`}>
                                              <Tag color={b.museLoginStatus === 'logged_in' ? 'success' : b.museLoginStatus === 'login_required' ? 'error' : 'warning'} style={{ margin: 0, fontSize: 10.5 }}>
                                                {b.museLoginStatus === 'logged_in' ? '✅ 已核验登录' : b.museLoginStatus === 'login_required' ? '🔑 需重新登录/验证码' : '⚠️ 未确认，请重测'}
                                              </Tag>
                                            </Tooltip>
                                          ) : isRowSyncing ? (
                                            <Tag color="processing" style={{ margin: 0, fontSize: 10.5 }}>
                                              <SyncOutlined spin /> 正在同步登录…
                                            </Tag>
                                          ) : (
                                            <Tag
                                              color={
                                                isMuseLive || hasMuseSaved
                                                  ? 'success'
                                                  : liveTab
                                                    ? 'processing'
                                                    : 'default'
                                              }
                                              style={{ margin: 0, fontSize: 10.5 }}
                                            >
                                              {isMuseLive
                                                ? '🟢 已连群控 · 待核验'
                                                : hasMuseSaved
                                                  ? '历史已同步 · 待核验'
                                                  : liveTab
                                                    ? '🌐 容器页已开 (待登录)'
                                                    : '⚪ 待同步登录'}
                                            </Tag>
                                          )}
                                          {inviteRedeemedMap[String(b.email || '').trim().toLowerCase()] ? (
                                            <Tag color="purple" style={{ margin: 0, fontSize: 10.5 }}>
                                              🎫 已兑码 ({inviteRedeemedMap[String(b.email || '').trim().toLowerCase()]?.code})
                                            </Tag>
                                          ) : (
                                            <Tag color="warning" style={{ margin: 0, fontSize: 10.5 }}>
                                              🟠 未兑码/待点开始
                                            </Tag>
                                          )}
                                          {!isRowSyncing && syncErrorByAccId[b.accountId] && (
                                            <Tooltip title={syncErrorByAccId[b.accountId].text}>
                                              <Tag
                                                color={syncErrorByAccId[b.accountId].gmailNotLoggedIn ? 'orange' : 'error'}
                                                style={{ margin: 0, fontSize: 10.5 }}
                                              >
                                                {syncErrorByAccId[b.accountId].gmailNotLoggedIn
                                                  ? '📧 原Chrome邮箱未登录/需验证·已跳过'
                                                  : `⚠️ 同步失败: ${syncErrorByAccId[b.accountId].text.slice(0, 18)}`}
                                              </Tag>
                                            </Tooltip>
                                          )}
                                        </div>
                                        <Space
                                          className="ff-account-actions"
                                          size={4}
                                          style={{ flexShrink: 0 }}
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          <Tooltip title="打开该账号原来的 Chrome 资料目录，进入 Gmail，方便查看验证码">
                                            <Button size="small" icon={<ChromeOutlined />} disabled={Boolean(busyAction)}
                                              onClick={async () => {
                                                try {
                                                  const failed = await IPC.send('openBrowsersByIds', [b.accountId], { [b.accountId]: 'https://mail.google.com/mail/u/0/' }, 'chrome');
                                                  if (failed.length) message.warning('无法打开对应 Chrome，请检查账号资料');
                                                } catch (e: any) { message.error(`打开 Chrome 失败：${e?.message || e}`); }
                                              }}>打开 Chrome</Button>
                                          </Tooltip>
                                          {isRowGoogleLogging ? (
                                            <Button
                                              size="small"
                                              type="link"
                                              danger
                                              icon={<StopOutlined />}
                                              style={{ paddingInline: 4, fontSize: 12 }}
                                              onClick={() => handleStopGoogleLogin([b.accountId])}
                                            >
                                              停谷歌
                                            </Button>
                                          ) : (
                                            <Tooltip title="在该火狐专属容器中自动填邮箱/密码/2FA 登录 Google 邮箱">
                                              <Button
                                                size="small"
                                                type="link"
                                                style={{ paddingInline: 4, fontSize: 12, color: '#0891b2', fontWeight: 500 }}
                                                disabled={Boolean(busyAction)}
                                                onClick={() => handleLoginSingleGoogle(b.accountId)}
                                              >
                                                📧 登录谷歌
                                              </Button>
                                            </Tooltip>
                                          )}
                                          {isRowSyncing ? (
                                            <Button
                                              size="small"
                                              type="link"
                                              danger
                                              icon={<StopOutlined />}
                                              style={{ paddingInline: 4, fontSize: 12 }}
                                              onClick={() => handleStopSyncLogin([b.accountId])}
                                            >
                                              停止
                                            </Button>
                                          ) : (
                                            <Tooltip title="从原 Chrome 的现成 Gmail 自动读取 6 位验证码填入该火狐容器登录 Muse（取完码立即关闭 Chrome，零扫码风控）">
                                              <Button
                                                size="small"
                                                type="link"
                                                style={{ paddingInline: 4, fontSize: 12, color: '#d46b08', fontWeight: 500 }}
                                                disabled={Boolean(busyAction)}
                                                onClick={() => handleSyncSingleMuseLogin(b.accountId)}
                                              >
                                                {b.museLoginStatus === 'login_required' ? '🔄 重新登录 Muse' : '🔄 同步登录 Muse'}
                                              </Button>
                                            </Tooltip>
                                          )}
                                          <Tooltip title="在该火狐专属容器中打开 muse.ai（若处于登录页会自动识别容器并填入邮箱）">
                                            <Button
                                              size="small"
                                              type="link"
                                              style={{ paddingInline: 4, fontSize: 12 }}
                                              loading={busyAction === `open:${b.accountId}:https://muse.ai/`}
                                              onClick={() => handleOpenAccountTab(b.accountId, 'https://muse.ai/')}
                                            >
                                              打开 Muse
                                            </Button>
                                          </Tooltip>
                                          {liveTab && (
                                            <Button
                                              size="small"
                                              type="text"
                                              style={{ paddingInline: 4, fontSize: 12 }}
                                              loading={busyAction === `closeTab:${b.accountId}`}
                                              onClick={() => handleCloseAccountTab(b.accountId)}
                                            >
                                              关标签
                                            </Button>
                                          )}
                                          <Tooltip title="从 Firefox 容器移出，恢复使用原来的独立 Chrome 目录">
                                            <Button
                                              size="small"
                                              type="text"
                                              danger
                                              style={{ paddingInline: 4, fontSize: 12 }}
                                              onClick={() => handleUnassign([b.accountId])}
                                            >
                                              切回 Chrome
                                            </Button>
                                          </Tooltip>
                                        </Space>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </Card>
                        </>
                      );
                    })()
                  )}
                </div>
              ),
            },
            {
              key: 'assign',
              label: `📦 批量分配 / 切换引擎 (${accountRows.length} 个软件账号)`,
              children: (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                    <Select
                      size="small"
                      showSearch
                      optionFilterProp="label"
                      value={assignFilter}
                      onChange={(v) => setAssignFilter(v)}
                      style={{ width: 245 }}
                      options={[
                        {
                          label: `✅ 已在谷歌建好 Muse 的员工 (${accountRows.filter((r) => r.everConnected).length})`,
                          value: 'muse_ready',
                        },
                        { label: `全部软件账号 (${accountRows.length})`, value: 'all' },
                        {
                          label: `当前仍用 Chrome (${accountRows.filter((r) => !r.ffInstanceId).length})`,
                          value: 'chrome',
                        },
                        {
                          label: `已分配 Firefox 容器 (${accountRows.filter((r) => Boolean(r.ffInstanceId)).length})`,
                          value: 'firefox',
                        },
                        ...(activeGroupName
                          ? [
                              {
                                label: `📌 当前所在分组：${activeGroupName} (${accountRows.filter((r) => activeGroupIdSet.has(r.accountId)).length})`,
                                value: 'active_group',
                              },
                            ]
                          : []),
                        ...accountGroups.map((g) => ({
                          label: `📁 分组：${g.name} (${g.accountIds.length})`,
                          value: `grp:${g.key}`,
                        })),
                      ]}
                    />
                    <Checkbox
                      checked={onlyChromeInGroup}
                      onChange={(e) => setOnlyChromeInGroup(e.target.checked)}
                      style={{ fontSize: 12 }}
                    >
                      仅未绑火狐(Chrome)
                    </Checkbox>
                    <Input.Search
                      size="small"
                      allowClear
                      placeholder="搜邮箱 / 工号 / ff-1 / 容器名"
                      value={assignSearch}
                      onChange={(e) => setAssignSearch(e.target.value)}
                      style={{ width: 205 }}
                    />
                    <Button
                      size="small"
                      onClick={() => {
                        const visibleIds = filteredAssignRows.map((r) => r.accountId);
                        const allChecked =
                          visibleIds.length > 0 && visibleIds.every((id) => selectedAccIds.has(id));
                        setSelectedAccIds((prev) => {
                          const next = new Set(prev);
                          if (allChecked) {
                            visibleIds.forEach((id) => next.delete(id));
                          } else {
                            visibleIds.forEach((id) => next.add(id));
                          }
                          return next;
                        });
                      }}
                    >
                      全选/反选当前筛选 ({filteredAssignRows.length})
                    </Button>
                    <Button
                      size="small"
                      onClick={() => setSelectedAccIds(new Set())}
                      disabled={selectedAccIds.size === 0}
                    >
                      清空勾选 ({selectedAccIds.size})
                    </Button>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 8,
                      alignItems: 'center',
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: 'rgba(250, 140, 22, 0.08)',
                      border: '1px solid rgba(250, 140, 22, 0.25)',
                    }}
                  >
                    <Text style={{ fontSize: 12 }}>分配目标：</Text>
                    <Select
                      size="small"
                      mode="multiple"
                      allowClear
                      placeholder="自动分配；可选择一个或多个实例"
                      value={targetInstanceIds}
                      onChange={setTargetInstanceIds}
                      style={{ minWidth: 280, flex: 1 }}
                      options={[
                        ...(ffState?.instances || []).map((i) => ({
                          label: `${i.name || i.id} · ${i.id} (当前 ${i.assignedCount}/${ffState?.settings?.maxAccountsPerBrowser || 35})`,
                          value: i.id,
                        })),
                      ]}
                    />
                    <Text type="secondary" style={{ width: '100%', fontSize: 12 }}>
                      {targetInstanceIds.length ? '仅分配到所选实例，优先放入账号较少的实例；容量不足时整批不分配。' : '未选择实例时自动填充，满额后创建新实例。'} 已在目标范围内的账号保留原容器；跨实例重新分配需要重新同步登录。
                    </Text>
                    <Button
                      size="small"
                      type="primary"
                      loading={busyAction === 'assign'}
                      disabled={selectedAccIds.size === 0}
                      onClick={handleAssignSelected}
                    >
                      🦊 将勾选 ({selectedAccIds.size}) 分配到 Firefox 容器
                    </Button>
                    <Button
                      size="small"
                      icon={<ChromeOutlined />}
                      loading={busyAction === 'unassign'}
                      disabled={selectedAccIds.size === 0}
                      onClick={() => handleUnassign(Array.from(selectedAccIds))}
                    >
                      将勾选切回独立 Chrome
                    </Button>
                  </div>

                  <div
                    style={{
                      maxHeight: '42vh',
                      overflowY: 'auto',
                      border: '1px solid rgba(0,0,0,0.08)',
                      borderRadius: 6,
                      padding: 6,
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))',
                      gap: 6,
                    }}
                  >
                    {filteredAssignRows.map((row) => {
                      const checked = selectedAccIds.has(row.accountId);
                      return (
                        <div
                          key={row.accountId}
                          onClick={() => {
                            setSelectedAccIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(row.accountId)) next.delete(row.accountId);
                              else next.add(row.accountId);
                              return next;
                            });
                          }}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: '6px 8px',
                            borderRadius: 6,
                            cursor: 'pointer',
                            border: checked ? '1px solid #fa8c16' : '1px solid rgba(0,0,0,0.08)',
                            background: checked ? 'rgba(250, 140, 22, 0.08)' : 'transparent',
                          }}
                        >
                          <Checkbox checked={checked} />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                              {row.employeeName && (
                                <Tag color="blue" style={{ margin: 0, fontSize: 10.5, paddingInline: 4 }}>
                                  {row.employeeName}
                                </Tag>
                              )}
                              <Tag
                                color={row.ffInstanceId ? 'orange' : 'default'}
                                style={{ margin: 0, fontSize: 10.5, paddingInline: 4 }}
                              >
                                {row.ffInstanceId ? `🦊 ${row.ffInstanceId}` : 'Chrome'}
                              </Tag>
                            </div>
                            <div
                              style={{
                                fontSize: 11.5,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                marginTop: 2,
                              }}
                              title={row.email}
                            >
                              {row.email}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ),
            },
            {
              key: 'batch_signup',
              label: `批量注册 Muse${batchState?.running ? ` (${batchState.completed}/${batchState.total})` : ''}`,
              children: (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <Segmented
                      value={batchSignupMode}
                      disabled={Boolean(batchState?.running)}
                      onChange={(v) => setBatchSignupMode(v as 'tempmail' | 'outlook')}
                      options={[
                        { label: '⚡ 临时邮箱自动取号', value: 'tempmail' },
                        { label: '📧 Outlook 账密+2FA 批量注册', value: 'outlook' },
                      ]}
                    />
                    {batchSignupMode === 'outlook' && (
                      <Space size={10}>
                        <Checkbox
                          checked={skipBoundOutlook}
                          disabled={Boolean(batchState?.running)}
                          onChange={(e) => setSkipBoundOutlook(e.target.checked)}
                        >
                          跳过已绑定 Muse 的邮箱
                        </Checkbox>
                        <Button
                          size="small"
                          disabled={Boolean(batchState?.running)}
                          onClick={handleImportOutlookFromDb}
                        >
                          从软件账号库载入 Outlook
                        </Button>
                      </Space>
                    )}
                  </div>

                  <Alert
                    type="info"
                    showIcon
                    message={
                      batchSignupMode === 'outlook'
                        ? '一户一容器 · 先登录 Outlook（自动切密码 + 2FA TOTP），再注册 Muse 并自动巡检收件箱+垃圾箱拿码'
                        : '火狐多开错峰并发注册 Muse（platform.muse.ai -> activation_view=setup）'
                    }
                    description={
                      batchSignupMode === 'outlook'
                        ? '每个 Outlook 账号使用独立火狐容器（已绑定过直接复用）。先登录进邮箱拦截坏号，再在同容器提交 Muse 注册并自动拿 6 位验证码，完成后自动把邮箱+密码+2FA 完整入库并绑定容器。'
                        : '每个注册槽位使用独立火狐容器（Cookie 互不干扰），按随机间隔错峰提交邮箱；进入等验证码阶段后立即释放发车锁，多个容器并发等码、填生日并跳转激活。'
                    }
                  />

                  {batchSignupMode === 'outlook' && (
                    <Card size="small" style={{ borderRadius: 8 }}>
                      <Input.TextArea
                        rows={5}
                        disabled={Boolean(batchState?.running)}
                        value={outlookRawText}
                        onChange={(e) => setOutlookRawText(e.target.value)}
                        placeholder={
                          '每行 1 个账号，兼容全部常见格式（2FA 可选，第 4 列起多余字段自动忽略）：\n' +
                          'user1@outlook.com----MyPass123----JBSWY3DPEHPK3PXP\n' +
                          'user2@hotmail.com\tMyPass456\tJBSWY3DPEHPK3PXP\n' +
                          'user3@outlook.com,MyPass789'
                        }
                      />
                      <div style={{ marginTop: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <Space size={8}>
                          <Tag color={parsedOutlook.valid.length > 0 ? 'green' : 'default'}>
                            已识别有效账号 {parsedOutlook.valid.length} 个（含 2FA {parsedOutlook.with2faCount} 个）
                          </Tag>
                          {parsedOutlook.invalidLines.length > 0 && (
                            <Tag color="warning">
                              格式异常 {parsedOutlook.invalidLines.length} 行（第 {parsedOutlook.invalidLines.slice(0, 6).join(', ')}
                              {parsedOutlook.invalidLines.length > 6 ? '…' : ''} 行，需至少含邮箱和密码）
                            </Tag>
                          )}
                        </Space>
                        {outlookRawText.trim() && !batchState?.running && (
                          <Button size="small" type="link" onClick={() => setOutlookRawText('')}>
                            清空
                          </Button>
                        )}
                      </div>
                    </Card>
                  )}

                  <Card size="small" style={{ borderRadius: 8 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center' }}>
                      {batchSignupMode === 'tempmail' && (
                        <Space size={6}>
                          <Text type="secondary">一次性注册总数</Text>
                          <InputNumber
                            min={1}
                            max={500}
                            value={batchTotalCount}
                            disabled={Boolean(batchState?.running)}
                            onChange={(v) => setBatchTotalCount(Number(v) || 10)}
                            style={{ width: 82 }}
                          />
                        </Space>
                      )}
                      <Space size={6}>
                        <Text type="secondary">同时火狐数</Text>
                        <InputNumber
                          min={1}
                          max={16}
                          value={batchInstanceCount}
                          disabled={Boolean(batchState?.running)}
                          onChange={(v) => setBatchInstanceCount(Number(v) || 2)}
                          style={{ width: 72 }}
                        />
                      </Space>
                      <Space size={6}>
                        <Text type="secondary">每窗并发数</Text>
                        <InputNumber
                          min={1}
                          max={30}
                          value={batchPerInstance}
                          disabled={Boolean(batchState?.running)}
                          onChange={(v) => setBatchPerInstance(Number(v) || 1)}
                          style={{ width: 70 }}
                        />
                      </Space>
                      {batchSignupMode === 'tempmail' && (
                        <Tooltip title="每个火狐窗口固定打开几组常驻临时邮箱页（1组 = 固定只开 1个10m + 1个it 共2页；收完验证码立即自动换号归还池子复用，避免开太多邮箱页触发500限流）">
                          <Space size={6}>
                            <Text type="secondary">每窗邮箱组数</Text>
                            <InputNumber
                              min={1}
                              max={10}
                              value={batchMailTabsPerInst}
                              disabled={Boolean(batchState?.running)}
                              onChange={(v) => setBatchMailTabsPerInst(Number(v) || 1)}
                              style={{ width: 66 }}
                            />
                          </Space>
                        </Tooltip>
                      )}
                      <Space size={6}>
                        <Text type="secondary">错峰延迟(秒)</Text>
                        <InputNumber
                          min={0}
                          max={30}
                          step={0.5}
                          value={batchStaggerMin}
                          disabled={Boolean(batchState?.running)}
                          onChange={(v) => setBatchStaggerMin(v === null ? 0 : Number(v))}
                          style={{ width: 68 }}
                        />
                        <Text type="secondary">~</Text>
                        <InputNumber
                          min={0}
                          max={60}
                          step={0.5}
                          value={batchStaggerMax}
                          disabled={Boolean(batchState?.running)}
                          onChange={(v) => setBatchStaggerMax(v === null ? 0 : Number(v))}
                          style={{ width: 68 }}
                        />
                      </Space>
                      {batchSignupMode === 'tempmail' && (
                        <Space size={6}>
                          <Text type="secondary">临时邮箱</Text>
                          <Select
                            value={batchProvider}
                            disabled={Boolean(batchState?.running)}
                            onChange={(v) => setBatchProvider(v)}
                            style={{ width: 195 }}
                            options={[
                              { value: 'dual', label: '双站常驻 (10m + itemp)' },
                              { value: 'all3', label: '三站常驻 (10m + itemp + temp-mail)' },
                              { value: 'tempmail', label: '仅 temp-mail.org (页内换号)' },
                              { value: '10minutemail', label: '仅 10minutemail (页内换号)' },
                              { value: 'itempmails', label: '仅 itempmails (页内换号)' },
                            ]}
                          />
                        </Space>
                      )}
                      <Space size={6}>
                        <Tooltip title="等待验证码的总时长，可设置 15～1800 秒；慢网络建议 600～900 秒，修改后自动保存，下次任务生效。"><Text type="secondary">等码超时(秒)</Text></Tooltip>
                        <InputNumber
                          min={15}
                          max={1800}
                          value={batchOtpTimeoutSec}
                          disabled={Boolean(batchState?.running)}
                          onChange={(v) => {
                            const next = Math.min(1800, Math.max(15, Number(v) || 600));
                            setBatchOtpTimeoutSec(next);
                            localStorage.setItem('ff_batch_otp_timeout_sec', String(next));
                          }}
                          style={{ width: 68 }}
                        />
                      </Space>
                      <Space size={6}>
                        <Text type="secondary">邮箱刷新(秒)</Text>
                        <InputNumber
                          min={0}
                          max={300}
                          value={batchOtpRefreshSec}
                          disabled={Boolean(batchState?.running)}
                          onChange={(v) => {
                            const next = v === null ? 60 : Math.max(0, Number(v));
                            setBatchOtpRefreshSec(next);
                            localStorage.setItem('ff_batch_otp_refresh_sec', String(next));
                          }}
                          style={{ width: 68 }}
                        />
                      </Space>
                      <Space size={6}>
                        <Text type="secondary">重发验证码(秒)</Text>
                        <InputNumber
                          min={0}
                          max={600}
                          value={batchOtpResendSec}
                          disabled={Boolean(batchState?.running)}
                          onChange={(v) => {
                            const next = v === null ? 70 : Math.max(0, Number(v));
                            setBatchOtpResendSec(next);
                            localStorage.setItem('ff_batch_otp_resend_sec', String(next));
                          }}
                          style={{ width: 68 }}
                        />
                      </Space>
                    </div>

                    <Divider style={{ margin: '10px 0' }} />

                    {batchAutoRedeemInvite && (
                      <div style={{ marginBottom: 10 }}>
                        <div style={{ fontSize: 12, color: '#666', marginBottom: 4 }}>
                          选择本次要平均分配使用的邀请码（不选则默认使用池内全部可用邀请码）：
                        </div>
                        <Select
                          mode="multiple"
                          allowClear
                          showSearch
                          optionFilterProp="searchText"
                          optionLabelProp="shortLabel"
                          style={{ width: '100%' }}
                          placeholder="不选则使用全部可用邀请码（可输入邀请码或来源邮箱搜索）"
                          disabled={Boolean(batchState?.running)}
                          value={batchSelectedInviteCodes}
                          onChange={(vals) => setBatchSelectedInviteCodes(vals)}
                          options={invitePoolCodes
                            .filter((c) => !c.exhausted && (c.remainingUses ?? 0) > 0)
                            .map((c) => {
                              const owner = String(c.ownerEmail || '').trim();
                              const rem = c.remainingUses ?? Math.max(0, (c.maxUses ?? 30) - (c.usedCount ?? 0));
                              return {
                                value: c.code,
                                searchText: `${c.code} ${owner}`,
                                shortLabel: owner ? `${c.code} (${owner} · 余${rem})` : `${c.code} (余${rem})`,
                                label: (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                    <Tag color="blue" style={{ margin: 0, fontFamily: 'monospace', fontWeight: 600 }}>
                                      {c.code}
                                    </Tag>
                                    <span style={{ fontSize: 12, color: '#555' }}>
                                      累计已用 <b>{c.usedCount ?? 0}</b> / {c.maxUses ?? 30}
                                    </span>
                                    <Tag color="success" style={{ margin: 0, fontSize: 11 }}>
                                      总余 {rem} 次
                                    </Tag>
                                    {c.inFlightCount > 0 && (
                                      <Tag color="processing" style={{ margin: 0, fontSize: 11 }}>
                                        执行中 {c.inFlightCount}
                                      </Tag>
                                    )}
                                    {owner && (
                                      <span style={{ fontSize: 11.5, color: '#888' }}>来源: {owner}</span>
                                    )}
                                  </div>
                                ),
                              };
                            })}
                        />
                      </div>
                    )}

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                      <Space size={14} wrap>
                        <Tooltip title="开启后：每窗并发数 = 同时跑几路；每一路必须当前账号注册成功（或点「放弃关页」）才会补下一个。某一路卡住只暂停那一路等你处理，其它路照常跑，绝不连续白费邮箱。建议同时开启「注册时单独窗口」。">
                          <Space size={6}>
                            <Switch
                              size="small"
                              checked={batchWaitSuccessBeforeNext}
                              disabled={Boolean(batchState?.running)}
                              onChange={(checked) => {
                                setBatchWaitSuccessBeforeNext(checked);
                                localStorage.setItem('ff_batch_wait_success_v1', checked ? '1' : '0');
                              }}
                            />
                            <Text strong style={{ fontSize: 12 }}>必须注册成功才下一个</Text>
                          </Space>
                        </Tooltip>
                        <Tooltip title="开启后：每个注册容器单独弹出一个小窗口显示并操作（始终是该窗口的可见页，不会被邮箱页等切到后台），注册成功后自动关闭该窗口；卡住待人工处理时保留窗口。注意别把窗口最小化。">
                          <Space size={6}>
                            <Switch
                              size="small"
                              checked={batchSeparateWindow}
                              disabled={Boolean(batchState?.running)}
                              onChange={(checked) => {
                                setBatchSeparateWindow(checked);
                                localStorage.setItem('ff_batch_separate_window_v1', checked ? '1' : '0');
                              }}
                            />
                            <Text strong style={{ fontSize: 12 }}>注册时单独窗口（成功自动关）</Text>
                          </Space>
                        </Tooltip>
                        <Space size={6}>
                          <Switch
                            size="small"
                            checked={batchAutoRedeemInvite}
                            disabled={Boolean(batchState?.running)}
                            onChange={setBatchAutoRedeemInvite}
                          />
                          <Text type="secondary" style={{ fontSize: 12 }}>自动从邀请码库兑现</Text>
                        </Space>
                        <Tooltip title="开启后：超时或卡住的账号不关闭 Muse 页面、不占用后续并发槽位，保留在列表支持点「🎯Muse页」手动重发/填码，手动推进后后台会自动接力完成入库与兑码">
                          <Space size={6}>
                            <Switch
                              size="small"
                              checked={batchHoldOnFailure}
                              disabled={Boolean(batchState?.running)}
                              onChange={setBatchHoldOnFailure}
                            />
                            <Text type="secondary" style={{ fontSize: 12 }}>卡住保留页面待人工接力</Text>
                          </Space>
                        </Tooltip>
                        <Space size={6}>
                          <Switch
                            size="small"
                            checked={batchCloseTempMail}
                            disabled={Boolean(batchState?.running)}
                            onChange={setBatchCloseTempMail}
                          />
                          <Text type="secondary" style={{ fontSize: 12 }}>整批结束后关闭常驻邮箱页</Text>
                        </Space>
                        <Space size={6}>
                          <Switch
                            size="small"
                            checked={batchCloseMuseTab}
                            disabled={Boolean(batchState?.running)}
                            onChange={setBatchCloseMuseTab}
                          />
                          <Text type="secondary" style={{ fontSize: 12 }}>完成后关闭 Muse 页</Text>
                        </Space>
                      </Space>

                      <Space wrap>
                        <Button
                          disabled={Boolean(batchState?.running) || recoveringOrphans || reRedeemingPending}
                          loading={recoveringOrphans}
                          onClick={handleRecoverSignupContainers}
                        >
                          {recoveringOrphans
                            ? `正在找回 (${batchState?.completed ?? 0}/${batchState?.total ?? '…'})`
                            : '🔍 找回未入库容器'}
                        </Button>
                        <Button
                          disabled={Boolean(batchState?.running) || recoveringOrphans || reRedeemingPending}
                          loading={reRedeemingPending}
                          onClick={() => { setRedeemInstanceIds([]); setRedeemAccountIds([]); setRedeemPickerOpen(true); void fetchState(false); }}
                        >
                          {reRedeemingPending
                            ? `正在补兑 (${batchState?.completed ?? 0}/${batchState?.total ?? '…'})`
                            : '🎫 补过开始 & 补兑未兑码'}
                        </Button>
                        {batchState?.running ? (
                          <Button danger icon={<StopOutlined />} onClick={handleStopBatchSignup}>
                            停止注册 ({batchState.completed}/{batchState.total})
                          </Button>
                        ) : (
                          <Button type="primary" icon={<RocketOutlined />} onClick={handleStartBatchSignup}>
                            {batchSignupMode === 'outlook'
                              ? `开始 Outlook 批量注册 (${parsedOutlook.valid.length}个 · ${batchInstanceCount}×${batchPerInstance}并发)`
                              : `开始批量注册 (${batchInstanceCount}×${batchPerInstance}并发)`}
                          </Button>
                        )}
                      </Space>
                    </div>
                  </Card>

                  {recoverBanner && (
                    <Alert
                      type={recoverBanner.startsWith('✅') ? 'success' : recoverBanner.startsWith('⏳') ? 'info' : 'warning'}
                      showIcon
                      closable={!recoveringOrphans}
                      onClose={() => setRecoverBanner('')}
                      message={recoverBanner}
                    />
                  )}

                  {batchState && batchState.total > 0 && (
                    <Card size="small" style={{ borderRadius: 8 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                        <Space size={10}>
                          <Tag color={batchState.running ? 'processing' : 'default'}>
                            {batchState.running ? `运行中 · 活跃槽位 ${batchState.activeSlots}` : '已结束'}
                          </Tag>
                          <Text style={{ fontSize: 12 }}>
                            进度：{batchState.completed} / {batchState.total}
                          </Text>
                          <Tag color="success">成功 {batchState.succeeded}</Tag>
                          {batchState.waitingManual > 0 && (
                            <Tag color="warning">⚠️ 待人工接力 {batchState.waitingManual}</Tag>
                          )}
                          {batchState.failed > 0 && <Tag color="error">失败 {batchState.failed}</Tag>}
                        </Space>
                        <Button size="small" icon={<ReloadOutlined />} onClick={fetchBatchState}>
                          刷新状态
                        </Button>
                      </div>

                      <div style={{ maxHeight: 300, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {(batchState.items || []).map((item: any) => (
                          <div
                            key={item.index}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '6px 10px',
                              borderRadius: 6,
                              border: item.status === 'waiting_manual' ? '1px solid #ffd591' : '1px solid #f0f0f0',
                              background: item.status === 'waiting_manual' ? 'rgba(250, 173, 20, 0.06)' : undefined,
                              fontSize: 12,
                              gap: 8,
                            }}
                          >
                            <Space size={8} style={{ minWidth: 0 }}>
                              <Tag style={{ margin: 0 }}>#{item.index}</Tag>
                              <Tag color="orange" style={{ margin: 0 }}>🦊 {item.ffInstanceId}</Tag>
                              <Text type="secondary" style={{ fontSize: 11 }}>{item.provider}</Text>
                              <Text copyable={Boolean(item.email)} style={{ fontSize: 12 }}>
                                {item.email || item.containerName}
                              </Text>
                            </Space>
                            <Space size={6} wrap>
                              <Text
                                type={
                                  item.status === 'failed'
                                    ? 'danger'
                                    : item.status === 'waiting_manual'
                                      ? 'warning'
                                      : 'secondary'
                                }
                                style={{ fontSize: 11.5 }}
                                title={item.error || item.stage}
                              >
                                {item.error || item.stage}
                              </Text>
                              {(item.status === 'running' || item.status === 'waiting_manual') && item.museTabId && (
                                <>
                                  <Button
                                    size="small"
                                    type="link"
                                    style={{ paddingInline: 4, fontSize: 11.5 }}
                                    onClick={() => handleBatchItemAction(item.index, 'focus_muse')}
                                  >
                                    🎯Muse页
                                  </Button>
                                  {item.mailTabId && (
                                    <Button
                                      size="small"
                                      type="link"
                                      style={{ paddingInline: 4, fontSize: 11.5 }}
                                      onClick={() => handleBatchItemAction(item.index, 'focus_mail')}
                                    >
                                      📬邮箱页
                                    </Button>
                                  )}
                                  <Button
                                    size="small"
                                    type="link"
                                    style={{ paddingInline: 4, fontSize: 11.5 }}
                                    onClick={() => handleBatchItemAction(item.index, 'resend_otp')}
                                  >
                                    🔄重发码
                                  </Button>
                                </>
                              )}
                              {item.status === 'waiting_manual' && (
                                <Button
                                  size="small"
                                  type="text"
                                  danger
                                  style={{ paddingInline: 4, fontSize: 11.5 }}
                                  onClick={() => handleBatchItemAction(item.index, 'abandon')}
                                >
                                  放弃关页
                                </Button>
                              )}
                              <Tag
                                color={
                                  item.status === 'success'
                                    ? 'success'
                                    : item.status === 'waiting_manual'
                                      ? 'warning'
                                      : item.status === 'failed'
                                        ? 'error'
                                        : item.status === 'running'
                                          ? 'processing'
                                          : 'default'
                                }
                                style={{ margin: 0 }}
                              >
                                {item.status === 'success'
                                  ? '成功'
                                  : item.status === 'waiting_manual'
                                    ? '待人工接力'
                                    : item.status === 'failed'
                                      ? '失败'
                                      : item.status === 'running'
                                        ? '进行中'
                                        : '排队'}
                              </Tag>
                            </Space>
                          </div>
                        ))}
                      </div>
                    </Card>
                  )}
                </div>
              ),
            },
          ]}
        />
      </div>
    </Modal>
  );
};
