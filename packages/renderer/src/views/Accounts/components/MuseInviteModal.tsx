import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Empty,
  Flex,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { MuseInviteCodeView, MuseInvitePoolState } from '@mainTypes';
import { IPC } from '@renderer/IPC';

const { Text } = Typography;

export interface MuseInviteTargetAccount {
  id: number;
  email: string;
  status?: string;
}

export type MuseInviteModalTab = 'redeem' | 'collect';

export type MuseCodeFilterMode =
  | 'all'
  | 'used_lt'
  | 'used_lte'
  | 'used_eq'
  | 'used_gte'
  | 'rem_gte'
  | 'rem_lt';

export interface MuseRedeemRunOptions {
  forceReRedeem?: boolean;
  autoCloseAfterRedeem?: boolean;
  allowedCodes?: string[];
  perCodeRoundLimit?: number;
  tempMaxUses?: number;
  batchId?: string;
}

export interface MuseCollectRunOptions {
  forceReCollect?: boolean;
  autoCloseAfterCollect?: boolean;
}

export interface MuseAutoCloseConfig {
  signup: boolean;
  redeem: boolean;
  connect: boolean;
  disconnect: boolean;
  collect: boolean;
  privacy: boolean;
  reset: boolean;
}

export const MUSE_AUTO_CLOSE_STORAGE_KEYS: Record<keyof MuseAutoCloseConfig, string> = {
  signup: '__MUSE_SIGNUP_AUTO_CLOSE__',
  redeem: '__MUSE_REDEEM_AUTO_CLOSE_V2__',
  connect: '__MUSE_CONNECT_AUTO_CLOSE__',
  disconnect: '__MUSE_DISCONNECT_AUTO_CLOSE__',
  collect: '__MUSE_COLLECT_AUTO_CLOSE__',
  privacy: '__MUSE_PRIVACY_AUTO_CLOSE__',
  reset: '__MUSE_RESET_AUTO_CLOSE__',
};

export function readMuseAutoCloseConfig(): MuseAutoCloseConfig {
  const readBool = (key: string, defaultVal: boolean): boolean => {
    try {
      const saved = localStorage.getItem(key);
      if (saved === '1' || saved === 'true') return true;
      if (saved === '0' || saved === 'false') return false;
      return defaultVal;
    } catch {
      return defaultVal;
    }
  };
  return {
    signup: readBool(MUSE_AUTO_CLOSE_STORAGE_KEYS.signup, false),
    redeem: readBool(MUSE_AUTO_CLOSE_STORAGE_KEYS.redeem, false),
    connect: readBool(MUSE_AUTO_CLOSE_STORAGE_KEYS.connect, false),
    disconnect: readBool(MUSE_AUTO_CLOSE_STORAGE_KEYS.disconnect, true),
    collect: readBool(MUSE_AUTO_CLOSE_STORAGE_KEYS.collect, true),
    privacy: readBool(MUSE_AUTO_CLOSE_STORAGE_KEYS.privacy, true),
    reset: readBool(MUSE_AUTO_CLOSE_STORAGE_KEYS.reset, true),
  };
}

export function writeMuseAutoCloseItem(key: keyof MuseAutoCloseConfig, value: boolean): void {
  try {
    localStorage.setItem(MUSE_AUTO_CLOSE_STORAGE_KEYS[key], value ? '1' : '0');
  } catch {
    // ignore
  }
}

interface MuseInviteModalProps {
  open: boolean;
  initialTab?: MuseInviteModalTab;
  targetAccounts: MuseInviteTargetAccount[];
  runFlag: boolean;
  msg: any;
  autoCloseConfig?: MuseAutoCloseConfig;
  onAutoCloseChange?: (key: keyof MuseAutoCloseConfig, value: boolean) => void;
  onClose: () => void;
  onConfirmRun: (ids: number[], options: MuseRedeemRunOptions) => Promise<void> | void;
  onConfirmCollect: (ids: number[], options: MuseCollectRunOptions) => Promise<void> | void;
}

const AUTO_CLOSE_REDEEM_STORAGE_KEY = MUSE_AUTO_CLOSE_STORAGE_KEYS.redeem;
const AUTO_CLOSE_COLLECT_STORAGE_KEY = MUSE_AUTO_CLOSE_STORAGE_KEYS.collect;

function normalizeEmailKey(email: string): string {
  return String(email || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toLowerCase();
}

function normalizeCodeKey(code: string): string {
  return String(code || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toUpperCase();
}

function formatTime(ts?: number): string {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

function calcItemEffectiveRemaining(
  item: MuseInviteCodeView,
  enableTempCap: boolean,
  tempCapValue: number,
): number {
  if (item.exhausted) return 0;
  const safeCap =
    enableTempCap && Number.isFinite(tempCapValue) && tempCapValue > 0
      ? Math.min(item.maxUses, Math.floor(tempCapValue))
      : item.maxUses;
  return Math.max(0, safeCap - item.usedCount - item.inFlightCount);
}

function checkItemMatchesFilter(
  item: MuseInviteCodeView,
  mode: MuseCodeFilterMode,
  threshold: number,
  enableTempCap: boolean,
  tempCapValue: number,
): boolean {
  const val = Number.isFinite(threshold) && threshold >= 0 ? Math.floor(threshold) : 0;
  const effRem = calcItemEffectiveRemaining(item, enableTempCap, tempCapValue);
  switch (mode) {
    case 'all':
      return true;
    case 'used_lt':
      return item.usedCount < val;
    case 'used_lte':
      return item.usedCount <= val;
    case 'used_eq':
      return item.usedCount === val;
    case 'used_gte':
      return item.usedCount >= val;
    case 'rem_gte':
      return effRem >= val;
    case 'rem_lt':
      return effRem < val;
    default:
      return true;
  }
}

export const MuseInviteModal: React.FC<MuseInviteModalProps> = ({
  open,
  initialTab = 'redeem',
  targetAccounts,
  runFlag,
  msg,
  autoCloseConfig,
  onAutoCloseChange,
  onClose,
  onConfirmRun,
  onConfirmCollect,
}) => {
  const [activeTab, setActiveTab] = useState<MuseInviteModalTab>(initialTab);
  const [poolState, setPoolState] = useState<MuseInvitePoolState>({
    codes: [],
    redeemedAccounts: {},
    collectedInvites: [],
    totalCodes: 0,
    availableCodes: 0,
    totalRemainingUses: 0,
  });
  const [rawInput, setRawInput] = useState('');
  // 手动粘贴添加时的默认单码总上限（Muse 官方最大 30 次；从刮刮乐收集转入的邀请码会自动沿用收集到的实际已用/总数）
  const [maxUses, setMaxUses] = useState<number>(30);
  // 本轮每个被勾选的邀请码可使用次数，默认 1 次
  const [perCodeRoundLimit, setPerCodeRoundLimit] = useState<number>(1);

  // 临时设置单码累计最大可用次数（仅对当前筛选/执行生效，不修改邀请码持久化的真实总上限）
  const [enableTempMaxUses, setEnableTempMaxUses] = useState<boolean>(false);
  const [tempMaxUses, setTempMaxUses] = useState<number>(5);

  // 自定义筛选（例如：已用不足 5 次）
  const [filterMode, setFilterMode] = useState<MuseCodeFilterMode>('all');
  const [filterThreshold, setFilterThreshold] = useState<number>(5);

  // 本轮勾选使用的邀请码集合（存储大写 codeKey）
  const [selectedCodeKeys, setSelectedCodeKeys] = useState<string[]>([]);
  const seenCodeKeysRef = useRef<Set<string>>(new Set());

  // 用 ref 保存最新筛选和临时限次状态，供异步池状态广播回调准确过滤勾选集合
  const criteriaRef = useRef({
    filterMode,
    filterThreshold,
    enableTempMaxUses,
    tempMaxUses,
  });
  criteriaRef.current = {
    filterMode,
    filterThreshold,
    enableTempMaxUses,
    tempMaxUses,
  };

  const [forceReRedeem, setForceReRedeem] = useState(false);
  const [forceReCollect, setForceReCollect] = useState(false);

  const [autoCloseAfterRedeem, setAutoCloseAfterRedeem] = useState<boolean>(() => {
    if (autoCloseConfig) return autoCloseConfig.redeem;
    try {
      const saved = localStorage.getItem(AUTO_CLOSE_REDEEM_STORAGE_KEY);
      return saved === '1' || saved === 'true';
    } catch {
      return false;
    }
  });
  const [autoCloseAfterCollect, setAutoCloseAfterCollect] = useState<boolean>(() => {
    if (autoCloseConfig) return autoCloseConfig.collect;
    try {
      const saved = localStorage.getItem(AUTO_CLOSE_COLLECT_STORAGE_KEY);
      if (saved === '0' || saved === 'false') return false;
      return true;
    } catch {
      return true;
    }
  });

  useEffect(() => {
    if (autoCloseConfig) {
      setAutoCloseAfterRedeem(autoCloseConfig.redeem);
      setAutoCloseAfterCollect(autoCloseConfig.collect);
    }
  }, [autoCloseConfig]);

  const [submitting, setSubmitting] = useState(false);
  const [collectingStarted, setCollectingStarted] = useState(false);

  const safeRoundLimit = useMemo(
    () =>
      Number.isFinite(perCodeRoundLimit) && perCodeRoundLimit > 0
        ? Math.floor(perCodeRoundLimit)
        : 1,
    [perCodeRoundLimit],
  );

  const safeTempMax = useMemo(
    () => (Number.isFinite(tempMaxUses) && tempMaxUses > 0 ? Math.floor(tempMaxUses) : 1),
    [tempMaxUses],
  );

  const safeFilterThreshold = useMemo(
    () =>
      Number.isFinite(filterThreshold) && filterThreshold >= 0
        ? Math.floor(filterThreshold)
        : 0,
    [filterThreshold],
  );

  const recomputeSelectionForCriteria = useCallback(
    (
      codes: MuseInviteCodeView[],
      nextMode: MuseCodeFilterMode,
      nextThreshold: number,
      nextEnableTemp: boolean,
      nextTempVal: number,
    ) => {
      const safeTh =
        Number.isFinite(nextThreshold) && nextThreshold >= 0 ? Math.floor(nextThreshold) : 0;
      const safeTp = Number.isFinite(nextTempVal) && nextTempVal > 0 ? Math.floor(nextTempVal) : 1;
      const matchedUsable: string[] = [];
      for (const item of codes) {
        const key = normalizeCodeKey(item.code);
        if (!key) continue;
        seenCodeKeysRef.current.add(key);
        const matched = checkItemMatchesFilter(item, nextMode, safeTh, nextEnableTemp, safeTp);
        const effRem = calcItemEffectiveRemaining(item, nextEnableTemp, safeTp);
        if (matched && effRem > 0 && !item.exhausted) {
          matchedUsable.push(key);
        }
      }
      setSelectedCodeKeys(matchedUsable);
    },
    [],
  );

  const syncSelectionWithState = useCallback((nextState: MuseInvitePoolState) => {
    setPoolState(nextState);
    const {
      filterMode: curMode,
      filterThreshold: curTh,
      enableTempMaxUses: curEnableTemp,
      tempMaxUses: curTempVal,
    } = criteriaRef.current;

    setSelectedCodeKeys((prev) => {
      const prevSet = new Set(prev);
      const nextSelected: string[] = [];
      for (const item of nextState.codes || []) {
        const key = normalizeCodeKey(item.code);
        if (!key) continue;
        const matched = checkItemMatchesFilter(item, curMode, curTh, curEnableTemp, curTempVal);
        const effRem = calcItemEffectiveRemaining(item, curEnableTemp, curTempVal);
        const canUse = matched && effRem > 0 && !item.exhausted;

        if (!seenCodeKeysRef.current.has(key)) {
          seenCodeKeysRef.current.add(key);
          if (canUse) {
            nextSelected.push(key);
          }
        } else if (prevSet.has(key) && canUse) {
          nextSelected.push(key);
        }
      }
      return nextSelected;
    });
  }, []);

  const loadPoolState = useCallback(async () => {
    try {
      const state = await IPC.send('museInviteGetState');
      if (state) syncSelectionWithState(state);
    } catch {
      // ignore
    }
  }, [syncSelectionWithState]);

  useEffect(() => {
    if (!open) {
      setCollectingStarted(false);
      seenCodeKeysRef.current = new Set();
      return;
    }
    setActiveTab(initialTab);
    void loadPoolState();
    const off = IPC.on('museInvitePoolChange', (nextState) => {
      if (nextState) syncSelectionWithState(nextState);
    });
    return () => {
      off();
    };
  }, [open, initialTab, loadPoolState, syncSelectionWithState]);

  const { alreadyRedeemedList, pendingList } = useMemo(() => {
    const redeemedMap = poolState.redeemedAccounts || {};
    const redeemed: MuseInviteTargetAccount[] = [];
    const pending: MuseInviteTargetAccount[] = [];
    for (const acc of targetAccounts) {
      const key = normalizeEmailKey(acc.email);
      if (key && redeemedMap[key]) {
        redeemed.push(acc);
      } else {
        pending.push(acc);
      }
    }
    return { alreadyRedeemedList: redeemed, pendingList: pending };
  }, [targetAccounts, poolState.redeemedAccounts]);

  const collectedList = poolState.collectedInvites || [];
  const effectiveTargets = forceReRedeem ? targetAccounts : pendingList;

  const { alreadyCollectedList, pendingCollectList } = useMemo(() => {
    const collectedEmailSet = new Set(
      collectedList.map((item) => normalizeEmailKey(item.email)).filter(Boolean),
    );
    const collected: MuseInviteTargetAccount[] = [];
    const pending: MuseInviteTargetAccount[] = [];
    for (const acc of targetAccounts) {
      const key = normalizeEmailKey(acc.email);
      if (key && collectedEmailSet.has(key)) {
        collected.push(acc);
      } else {
        pending.push(acc);
      }
    }
    return { alreadyCollectedList: collected, pendingCollectList: pending };
  }, [targetAccounts, collectedList]);

  const effectiveCollectTargets = forceReCollect ? targetAccounts : pendingCollectList;

  const selectedKeySet = useMemo(() => new Set(selectedCodeKeys), [selectedCodeKeys]);

  // 经自定义筛选且按「已用次数从少到多」优先排序后的邀请码列表
  const filteredSortedCodes = useMemo(() => {
    const matched = poolState.codes.filter((item) =>
      checkItemMatchesFilter(
        item,
        filterMode,
        safeFilterThreshold,
        enableTempMaxUses,
        safeTempMax,
      ),
    );
    return [...matched].sort((a, b) => {
      const loadA = a.usedCount + a.inFlightCount;
      const loadB = b.usedCount + b.inFlightCount;
      if (loadA !== loadB) return loadA - loadB;
      return b.remainingUses - a.remainingUses;
    });
  }, [poolState.codes, filterMode, safeFilterThreshold, enableTempMaxUses, safeTempMax]);

  const filteredAvailableCodes = useMemo(
    () =>
      filteredSortedCodes.filter(
        (c) =>
          !c.exhausted &&
          calcItemEffectiveRemaining(c, enableTempMaxUses, safeTempMax) > 0,
      ),
    [filteredSortedCodes, enableTempMaxUses, safeTempMax],
  );

  // 当前在筛选范围内被勾选的可用邀请码数量与本轮可提供的总次数
  const { activeCheckedCount, selectedRoundCapacity } = useMemo(() => {
    let checkedCnt = 0;
    let cap = 0;
    for (const item of filteredAvailableCodes) {
      const key = normalizeCodeKey(item.code);
      if (!selectedKeySet.has(key)) continue;
      const effRem = calcItemEffectiveRemaining(item, enableTempMaxUses, safeTempMax);
      if (effRem <= 0) continue;
      checkedCnt += 1;
      cap += Math.min(effRem, safeRoundLimit);
    }
    return { activeCheckedCount: checkedCnt, selectedRoundCapacity: cap };
  }, [filteredAvailableCodes, selectedKeySet, enableTempMaxUses, safeTempMax, safeRoundLimit]);

  const collectedByCodeKey = useMemo(() => {
    const m = new Map<string, (typeof collectedList)[number]>();
    for (const col of collectedList) {
      const k = normalizeCodeKey(col.code);
      if (k && !m.has(k)) m.set(k, col);
    }
    return m;
  }, [collectedList]);

  const hasLegacyTenLimitCodes = useMemo(
    () =>
      poolState.codes.some((c) => {
        const col = collectedByCodeKey.get(normalizeCodeKey(c.code));
        if (col?.maxUses && col.maxUses === c.maxUses) return false;
        return c.maxUses < 30;
      }),
    [poolState.codes, collectedByCodeKey],
  );

  const handleChangeFilterMode = (nextMode: MuseCodeFilterMode) => {
    setFilterMode(nextMode);
    recomputeSelectionForCriteria(
      poolState.codes,
      nextMode,
      safeFilterThreshold,
      enableTempMaxUses,
      safeTempMax,
    );
  };

  const handleChangeFilterThreshold = (val: number | null) => {
    const nextVal = val !== null && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
    const nextMode: MuseCodeFilterMode = filterMode === 'all' ? 'used_lt' : filterMode;
    setFilterThreshold(nextVal);
    if (filterMode === 'all') {
      setFilterMode('used_lt');
    }
    recomputeSelectionForCriteria(
      poolState.codes,
      nextMode,
      nextVal,
      enableTempMaxUses,
      safeTempMax,
    );
  };

  const handleToggleTempMaxUses = (checked: boolean) => {
    setEnableTempMaxUses(checked);
    recomputeSelectionForCriteria(
      poolState.codes,
      filterMode,
      safeFilterThreshold,
      checked,
      safeTempMax,
    );
  };

  const handleChangeTempMaxUses = (val: number | null) => {
    const nextTemp = val !== null && Number.isFinite(val) && val > 0 ? Math.floor(val) : 1;
    setTempMaxUses(nextTemp);
    if (enableTempMaxUses) {
      recomputeSelectionForCriteria(
        poolState.codes,
        filterMode,
        safeFilterThreshold,
        true,
        nextTemp,
      );
    }
  };

  const handleToggleCodeChecked = (code: string, checked: boolean) => {
    const key = normalizeCodeKey(code);
    if (!key) return;
    setSelectedCodeKeys((prev) => {
      const s = new Set(prev);
      if (checked) s.add(key);
      else s.delete(key);
      return Array.from(s);
    });
  };

  const handleSelectAllAvailableCodes = () => {
    setSelectedCodeKeys(filteredAvailableCodes.map((c) => normalizeCodeKey(c.code)));
  };

  const handleInvertAvailableCodes = () => {
    setSelectedCodeKeys((prev) => {
      const prevSet = new Set(prev);
      return filteredAvailableCodes
        .map((c) => normalizeCodeKey(c.code))
        .filter((k) => !prevSet.has(k));
    });
  };

  const handleClearSelectedCodes = () => {
    setSelectedCodeKeys([]);
  };

  const handleUpgradeAllMaxUsesTo30 = async () => {
    const next = await IPC.send('museInviteUpdateMaxUses', { maxUses: 30 });
    syncSelectionWithState(next);
    msg.success('已将池内邀请码总上限同步为官方 30 次');
  };

  const handleUpdateSingleCodeMaxUses = async (code: string, nextMax: number) => {
    if (!Number.isFinite(nextMax) || nextMax < 1) return;
    const next = await IPC.send('museInviteUpdateMaxUses', {
      code,
      maxUses: Math.floor(nextMax),
    });
    syncSelectionWithState(next);
  };

  const copyTextToClipboard = async (text: string, successTip: string) => {
    if (!text.trim()) {
      msg.warning('暂无可复制的邀约码');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      msg.success(successTip);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      msg.success(successTip);
    }
  };

  const handleCopyPureCodes = () => {
    const text = collectedList.map((item) => item.code).join('\n');
    void copyTextToClipboard(text, `已复制 ${collectedList.length} 个纯邀约码`);
  };

  const handleCopySelectedCodes = () => {
    const codes = filteredAvailableCodes
      .filter((item) => selectedKeySet.has(normalizeCodeKey(item.code)))
      .map((item) => item.code);
    void copyTextToClipboard(codes.join('\n'), `已复制 ${codes.length} 个选中的邀请码`);
  };

  const handleCopyWithEmail = () => {
    const text = collectedList.map((item) => `${item.email}----${item.code}`).join('\n');
    void copyTextToClipboard(text, `已复制 ${collectedList.length} 条「邮箱----邀约码」明细`);
  };

  const handleExportTxt = () => {
    if (!collectedList.length) {
      msg.warning('暂无可导出的邀约码');
      return;
    }
    const lines = collectedList.map((item) => {
      const used = item.effectiveUseCount ?? item.useCount ?? 0;
      const total = item.effectiveMaxUses ?? item.maxUses ?? 30;
      const rem = item.remainingUses ?? Math.max(0, total - used);
      return `${item.code}\t${item.email}\t已用:${used}/${total}(余${rem})\t${formatTime(item.collectedAt)}`;
    });
    const blob = new Blob([lines.join('\r\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `muse_invites_${new Date().toISOString().slice(0, 10)}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    msg.success(`已导出 ${collectedList.length} 个邀约码到 TXT`);
  };

  const handleTransferToRedeemPool = async () => {
    if (!collectedList.length) {
      msg.warning('当前没有已收集的邀约码可转入');
      return;
    }
    setSubmitting(true);
    try {
      const res = await IPC.send('museInviteTransferCollectedToPool');
      syncSelectionWithState(res.state);
      if (res.added > 0 || res.updated > 0) {
        const parts: string[] = [];
        if (res.added > 0) parts.push(`新增转入 ${res.added} 个`);
        if (res.updated > 0) parts.push(`同步配额 ${res.updated} 个`);
        if (res.skipped > 0) parts.push(`已在池中 ${res.skipped} 个`);
        msg.success(`已按收集到的实际已用/总次数同步到待兑现池（${parts.join('，')}）`);
      } else {
        msg.info('所有收集到的邀约码均已同步在待兑现池中');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveCollected = async (code: string) => {
    const next = await IPC.send('museInviteRemoveCollected', code);
    syncSelectionWithState(next);
  };

  const handleClearCollected = async () => {
    const next = await IPC.send('museInviteClearCollected');
    syncSelectionWithState(next);
    msg.success('已清空收集列表');
  };

  const handleStartCollect = async () => {
    if (!runFlag) {
      msg.warning('请先开启顶部运行开关');
      return;
    }
    if (!targetAccounts.length) {
      msg.warning('请先在列表中勾选需要收集邀约码的账号');
      return;
    }
    if (!effectiveCollectTargets.length) {
      msg.info(
        '所选账号均已收集过邀约码，已自动跳过（如需重新刮取请勾选左下角「强制重跑已收集过的账号」）',
      );
      return;
    }
    setSubmitting(true);
    try {
      await onConfirmCollect(
        effectiveCollectTargets.map((a) => a.id),
        { forceReCollect, autoCloseAfterCollect },
      );
      setCollectingStarted(true);
      const skipTip =
        !forceReCollect && alreadyCollectedList.length > 0
          ? `（已自动跳过 ${alreadyCollectedList.length} 个收集过的账号）`
          : '';
      msg.success(
        `已下发 ${effectiveCollectTargets.length} 个账号的刮刮乐收码任务${skipTip}，刮出的邀约码将实时汇总到下方列表！`,
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddCodesOnly = async () => {
    const text = rawInput.trim();
    if (!text) {
      msg.warning('请先粘贴或输入至少一个邀请码');
      return;
    }
    setSubmitting(true);
    try {
      const res = await IPC.send('museInviteAddCodes', { rawText: text, maxUses });
      syncSelectionWithState(res.state);
      setRawInput('');
      if (res.added > 0) {
        msg.success(
          `成功添加 ${res.added} 个邀请码（单码总上限 ${maxUses} 次${res.skipped > 0 ? `，跳过重复 ${res.skipped} 个` : ''}）`,
        );
      } else if (res.skipped > 0) {
        msg.info(`输入的 ${res.skipped} 个邀请码均已在池中`);
      } else {
        msg.warning('未识别到有效格式的邀请码');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartRedeem = async () => {
    if (!runFlag) {
      msg.warning('请先开启顶部运行开关');
      return;
    }
    if (!targetAccounts.length) {
      msg.warning('未选择任何账号');
      return;
    }

    setSubmitting(true);
    try {
      let latestState = poolState;
      const activeSelectedSet = new Set(selectedCodeKeys);

      if (rawInput.trim()) {
        const beforeKeys = new Set(poolState.codes.map((c) => normalizeCodeKey(c.code)));
        const res = await IPC.send('museInviteAddCodes', {
          rawText: rawInput.trim(),
          maxUses,
        });
        latestState = res.state;
        for (const item of res.state.codes) {
          const k = normalizeCodeKey(item.code);
          const matched = checkItemMatchesFilter(
            item,
            filterMode,
            safeFilterThreshold,
            enableTempMaxUses,
            safeTempMax,
          );
          const effRem = calcItemEffectiveRemaining(item, enableTempMaxUses, safeTempMax);
          if (!beforeKeys.has(k) && matched && effRem > 0 && !item.exhausted) {
            activeSelectedSet.add(k);
          }
        }
        syncSelectionWithState(res.state);
        setRawInput('');
        if (res.added > 0) {
          msg.success(`已自动保存并勾选新增的 ${res.added} 个邀请码`);
        }
      }

      const redeemedMap = latestState.redeemedAccounts || {};
      const runnableAccounts = forceReRedeem
        ? targetAccounts
        : targetAccounts.filter((a) => !redeemedMap[normalizeEmailKey(a.email)]);

      if (runnableAccounts.length === 0) {
        msg.warning(
          '所选账号均已兑现过邀请码（1 个 Muse 账号仅能用 1 个邀请码）。如需重跑请勾选下方强制重兑或重置记录',
        );
        return;
      }

      // 仅纳入同时符合「当前筛选条件 + 临时最大总次数 + 已勾选」的邀请码，并按已用次数从少到多排序
      const candidateItems = latestState.codes
        .filter((item) => {
          const k = normalizeCodeKey(item.code);
          if (!activeSelectedSet.has(k) || item.exhausted) return false;
          if (
            !checkItemMatchesFilter(
              item,
              filterMode,
              safeFilterThreshold,
              enableTempMaxUses,
              safeTempMax,
            )
          ) {
            return false;
          }
          return calcItemEffectiveRemaining(item, enableTempMaxUses, safeTempMax) > 0;
        })
        .sort((a, b) => a.usedCount + a.inFlightCount - (b.usedCount + b.inFlightCount));

      const finalAllowedCodes: string[] = [];
      let thisRoundCapacity = 0;
      for (const item of candidateItems) {
        finalAllowedCodes.push(normalizeCodeKey(item.code));
        const effRem = calcItemEffectiveRemaining(item, enableTempMaxUses, safeTempMax);
        thisRoundCapacity += Math.min(effRem, safeRoundLimit);
      }

      if (finalAllowedCodes.length === 0 || thisRoundCapacity <= 0) {
        msg.warning('当前筛选或临时最大次数条件下没有已勾选的可用邀请码，请调整筛选/勾选后再试');
        return;
      }

      const idsToRun = runnableAccounts.slice(0, thisRoundCapacity).map((a) => a.id);

      if (thisRoundCapacity < runnableAccounts.length) {
        msg.info(
          `本轮勾选 ${finalAllowedCodes.length} 个邀请码（优先分配已用次数少的码），本轮共可分配 ${thisRoundCapacity} 次，将先为前 ${idsToRun.length} 个账号兑现`,
        );
      }

      const batchId = `round_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await onConfirmRun(idsToRun, {
        forceReRedeem,
        autoCloseAfterRedeem,
        allowedCodes: finalAllowedCodes,
        perCodeRoundLimit: safeRoundLimit,
        tempMaxUses: enableTempMaxUses ? safeTempMax : undefined,
        batchId,
      });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveCode = async (code: string) => {
    const next = await IPC.send('museInviteRemoveCode', code);
    syncSelectionWithState(next);
  };

  const handleClearExhausted = async () => {
    const next = await IPC.send('museInviteClearExhausted');
    syncSelectionWithState(next);
    msg.success('已清理用完的邀请码');
  };

  const handleResetSelectedAccounts = async () => {
    const emails = targetAccounts.map((a) => a.email).filter(Boolean);
    if (!emails.length) return;
    const next = await IPC.send('museInviteResetAccounts', emails);
    syncSelectionWithState(next);
    msg.success(`已重置 ${emails.length} 个所选账号的本地兑现记录`);
  };

  const allAvailableChecked =
    filteredAvailableCodes.length > 0 &&
    filteredAvailableCodes.every((c) => selectedKeySet.has(normalizeCodeKey(c.code)));
  const someAvailableChecked =
    filteredAvailableCodes.some((c) => selectedKeySet.has(normalizeCodeKey(c.code))) &&
    !allAvailableChecked;

  const runnableCountForButton = rawInput.trim()
    ? effectiveTargets.length
    : Math.min(effectiveTargets.length, selectedRoundCapacity);

  const renderFooter = () => {
    if (activeTab === 'collect') {
      return (
        <Flex justify="space-between" align="center" wrap="wrap" gap={8}>
          <Space size={12} wrap>
            <Checkbox
              checked={autoCloseAfterCollect}
              onChange={(e) => {
                const next = e.target.checked;
                setAutoCloseAfterCollect(next);
                writeMuseAutoCloseItem('collect', next);
                onAutoCloseChange?.('collect', next);
              }}
            >
              收集完成后自动关闭浏览器
            </Checkbox>
            <Checkbox
              checked={forceReCollect}
              onChange={(e) => setForceReCollect(e.target.checked)}
            >
              强制重跑已收集过的账号
            </Checkbox>
            {collectingStarted && (
              <Tag color="processing" style={{ margin: 0 }}>
                后台刮码收集中，列表实时自动刷新
              </Tag>
            )}
          </Space>
          <Space>
            <Button onClick={onClose}>关闭窗口</Button>
            <Button
              type="primary"
              loading={submitting}
              disabled={!runFlag || targetAccounts.length === 0}
              onClick={handleStartCollect}
            >
              {`开始批量刮码收集 (${effectiveCollectTargets.length} 个账号)`}
            </Button>
          </Space>
        </Flex>
      );
    }

    return (
      <Flex justify="space-between" align="center" wrap="wrap" gap={8}>
        <Space size={12} wrap>
          <Checkbox
            checked={autoCloseAfterRedeem}
            onChange={(e) => {
              const next = e.target.checked;
              setAutoCloseAfterRedeem(next);
              writeMuseAutoCloseItem('redeem', next);
              onAutoCloseChange?.('redeem', next);
            }}
          >
            兑现完成后自动关闭浏览器
          </Checkbox>
          <Checkbox
            checked={forceReRedeem}
            onChange={(e) => setForceReRedeem(e.target.checked)}
          >
            强制重跑已兑现过的账号
          </Checkbox>
          {alreadyRedeemedList.length > 0 && (
            <Popconfirm
              title={`确定清除所选 ${alreadyRedeemedList.length} 个已兑现账号的本地记录吗？`}
              onConfirm={handleResetSelectedAccounts}
              okText="确定"
              cancelText="取消"
            >
              <Button size="small" type="link" style={{ padding: 0 }}>
                重置已兑现标记 ({alreadyRedeemedList.length})
              </Button>
            </Popconfirm>
          )}
        </Space>
        <Space>
          <Button onClick={onClose}>取消</Button>
          <Button
            type="primary"
            loading={submitting}
            disabled={!runFlag || targetAccounts.length === 0}
            onClick={handleStartRedeem}
          >
            {rawInput.trim()
              ? `保存并开始兑现 (${effectiveTargets.length} 个账号)`
              : `开始批量兑现 (${runnableCountForButton} 个账号)`}
          </Button>
        </Space>
      </Flex>
    );
  };

  return (
    <Modal
      open={open}
      title="Muse 邀请码中心（批量兑现 & 刮刮乐收码）"
      width={780}
      onCancel={onClose}
      footer={renderFooter()}
    >
      <Tabs
        activeKey={activeTab}
        onChange={(k) => setActiveTab(k as MuseInviteModalTab)}
        size="small"
        style={{ marginTop: -8 }}
        items={[
          {
            key: 'redeem',
            label: `批量兑现邀请码（池总余 ${poolState.totalRemainingUses} 次）`,
            children: (
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <Alert
                  type="info"
                  showIcon
                  message={
                    <span>
                      当前选中 <b>{targetAccounts.length}</b> 个账号：待兑现{' '}
                      <b style={{ color: '#1677ff' }}>{pendingList.length}</b> 个
                      {alreadyRedeemedList.length > 0 && (
                        <span>
                          ，已兑现跳过 <b>{alreadyRedeemedList.length}</b> 个
                        </span>
                      )}
                      {' · '}本轮已勾选 <b>{activeCheckedCount}</b> 个码 × 单码本次{' '}
                      <b>{safeRoundLimit}</b> 次
                      {enableTempMaxUses ? `（临时总上限 ${safeTempMax} 次）` : ''} = 本轮可分配{' '}
                      <b
                        style={{
                          color: selectedRoundCapacity > 0 ? '#52c41a' : '#ff4d4f',
                        }}
                      >
                        {selectedRoundCapacity}
                      </b>{' '}
                      次
                    </span>
                  }
                  description="规则：分配时自动优先使用「已用次数最少」的邀请码；下方可自定义条件筛选（如“已用不足 5 次”）、临时设置最大总次数（不改动原本 30 次记录），完成后默认保留浏览器窗口不关闭。"
                />

                <div>
                  <Flex
                    justify="space-between"
                    align="center"
                    wrap="wrap"
                    gap={6}
                    style={{ marginBottom: 6 }}
                  >
                    <Text strong>批量添加邀请码（支持换行、空格、逗号分隔多个邀请码）</Text>
                    <Space size={6}>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        单码总上限(官方30):
                      </Text>
                      <InputNumber
                        size="small"
                        min={1}
                        max={9999}
                        value={maxUses}
                        onChange={(v) => setMaxUses(Number(v) || 30)}
                        style={{ width: 72 }}
                      />
                      <Button size="small" onClick={handleAddCodesOnly} loading={submitting}>
                        仅加入池中
                      </Button>
                    </Space>
                  </Flex>
                  <Input.TextArea
                    rows={2}
                    value={rawInput}
                    onChange={(e) => setRawInput(e.target.value)}
                    placeholder={'粘贴一个或多个 6 位邀请码，一行一个或空格分隔，例如：\nAB12CD\nEF34GH'}
                  />
                </div>

                <div>
                  {/* 第一栏：自定义条件筛选 + 临时最大总次数限制 */}
                  <Flex
                    justify="space-between"
                    align="center"
                    wrap="wrap"
                    gap={8}
                    style={{
                      marginBottom: 6,
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'rgba(250, 173, 20, 0.06)',
                      border: '1px solid rgba(250, 173, 20, 0.25)',
                    }}
                  >
                    <Space size={6} wrap>
                      <Text strong style={{ fontSize: 12 }}>
                        自定义筛选:
                      </Text>
                      <Select<MuseCodeFilterMode>
                        size="small"
                        value={filterMode}
                        onChange={handleChangeFilterMode}
                        style={{ width: 146 }}
                        options={[
                          { value: 'all', label: '全部邀请码' },
                          { value: 'used_lt', label: '已用不足 (< N 次)' },
                          { value: 'used_lte', label: '已用不超过 (≤ N 次)' },
                          { value: 'used_eq', label: '已用等于 (= N 次)' },
                          { value: 'used_gte', label: '已用不少于 (≥ N 次)' },
                          { value: 'rem_gte', label: '剩余不少于 (≥ N 次)' },
                          { value: 'rem_lt', label: '剩余不足 (< N 次)' },
                        ]}
                      />
                      <InputNumber
                        size="small"
                        min={0}
                        max={9999}
                        value={filterThreshold}
                        onChange={handleChangeFilterThreshold}
                        style={{ width: 64 }}
                      />
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        次
                      </Text>
                      {filterMode === 'all' ? (
                        <Tag
                          color="blue"
                          style={{ margin: 0, cursor: 'pointer' }}
                          onClick={() => {
                            setFilterMode('used_lt');
                            setFilterThreshold(5);
                            recomputeSelectionForCriteria(
                              poolState.codes,
                              'used_lt',
                              5,
                              enableTempMaxUses,
                              safeTempMax,
                            );
                          }}
                        >
                          快捷: 已用&lt;5次
                        </Tag>
                      ) : (
                        <>
                          <Tag color="blue" style={{ margin: 0 }}>
                            筛出 {filteredSortedCodes.length}/{poolState.codes.length}
                          </Tag>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: '0 2px' }}
                            onClick={() => handleChangeFilterMode('all')}
                          >
                            重置筛选
                          </Button>
                        </>
                      )}
                    </Space>

                    <Space size={6} wrap>
                      <Tooltip title="仅对本轮生效，不会修改邀请码原本的 30 次总上限记录；累计已达到该临时上限的邀请码会自动跳过">
                        <Checkbox
                          checked={enableTempMaxUses}
                          onChange={(e) => handleToggleTempMaxUses(e.target.checked)}
                        >
                          <Text
                            strong
                            style={{
                              fontSize: 12,
                              color: enableTempMaxUses ? '#d46b08' : undefined,
                            }}
                          >
                            临时最大总次数:
                          </Text>
                        </Checkbox>
                      </Tooltip>
                      <InputNumber
                        size="small"
                        min={1}
                        max={9999}
                        value={tempMaxUses}
                        onChange={(v) => {
                          const nextVal = v !== null && Number(v) > 0 ? Math.floor(Number(v)) : 1;
                          setTempMaxUses(nextVal);
                          if (!enableTempMaxUses) {
                            setEnableTempMaxUses(true);
                          }
                          recomputeSelectionForCriteria(
                            poolState.codes,
                            filterMode,
                            safeFilterThreshold,
                            true,
                            nextVal,
                          );
                        }}
                        style={{ width: 64 }}
                      />
                    </Space>
                  </Flex>

                  {/* 第二栏：本轮勾选 + 单码本次限用次数 */}
                  <Flex
                    justify="space-between"
                    align="center"
                    wrap="wrap"
                    gap={8}
                    style={{
                      marginBottom: 6,
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'rgba(22, 119, 255, 0.05)',
                      border: '1px solid rgba(22, 119, 255, 0.15)',
                    }}
                  >
                    <Space size={10} wrap>
                      <Checkbox
                        checked={allAvailableChecked}
                        indeterminate={someAvailableChecked}
                        disabled={filteredAvailableCodes.length === 0}
                        onChange={(e) =>
                          e.target.checked
                            ? handleSelectAllAvailableCodes()
                            : handleClearSelectedCodes()
                        }
                      >
                        <Text strong style={{ fontSize: 13 }}>
                          本轮勾选 ({activeCheckedCount}/{filteredAvailableCodes.length}{' '}
                          {filterMode !== 'all' ? '筛选可用' : '可用'})
                        </Text>
                      </Checkbox>
                      {filteredAvailableCodes.length > 0 && (
                        <Space size={4}>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: '0 2px' }}
                            onClick={handleSelectAllAvailableCodes}
                          >
                            全选
                          </Button>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: '0 2px' }}
                            onClick={handleInvertAvailableCodes}
                          >
                            反选
                          </Button>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: '0 2px' }}
                            onClick={handleClearSelectedCodes}
                          >
                            清空
                          </Button>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: '0 2px' }}
                            disabled={activeCheckedCount === 0}
                            onClick={handleCopySelectedCodes}
                          >
                            复制选中
                          </Button>
                        </Space>
                      )}
                      <Tag color="cyan" style={{ margin: 0 }}>
                        按已用从少到多优先分配
                      </Tag>
                    </Space>

                    <Space size={8} wrap>
                      <Text strong style={{ fontSize: 12, color: '#1677ff' }}>
                        每个码本次可使用次数:
                      </Text>
                      <InputNumber
                        size="small"
                        min={1}
                        max={999}
                        value={perCodeRoundLimit}
                        onChange={(v) => setPerCodeRoundLimit(Math.max(1, Number(v) || 1))}
                        style={{ width: 64 }}
                      />
                      {hasLegacyTenLimitCodes && (
                        <Tooltip title="将池内总上限低于 30 的旧邀请码一键同步为官方 30 次">
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0 }}
                            onClick={handleUpgradeAllMaxUsesTo30}
                          >
                            同步总上限为30次
                          </Button>
                        </Tooltip>
                      )}
                      {poolState.codes.some((c) => c.remainingUses === 0 || c.exhausted) && (
                        <Button
                          size="small"
                          type="link"
                          danger
                          onClick={handleClearExhausted}
                          style={{ padding: 0 }}
                        >
                          清理已用完
                        </Button>
                      )}
                    </Space>
                  </Flex>

                  <div
                    style={{
                      maxHeight: 240,
                      overflowY: 'auto',
                      border: '1px solid var(--color-border, #e5e7eb)',
                      borderRadius: 8,
                      padding: '8px 10px',
                    }}
                  >
                    {poolState.codes.length === 0 ? (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description="暂无邀请码，请在上方输入框批量粘贴，或从「刮刮乐收集邀约码」页一键同步转入"
                        style={{ margin: '12px 0' }}
                      />
                    ) : filteredSortedCodes.length === 0 ? (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description="没有符合当前筛选条件的邀请码，请调整上方筛选数值或点击「重置筛选」"
                        style={{ margin: '12px 0' }}
                      />
                    ) : (
                      <Space direction="vertical" size={6} style={{ width: '100%' }}>
                        {filteredSortedCodes.map((item) => {
                          const codeKey = normalizeCodeKey(item.code);
                          const effRem = calcItemEffectiveRemaining(
                            item,
                            enableTempMaxUses,
                            safeTempMax,
                          );
                          const canSelect = effRem > 0 && !item.exhausted;
                          const isChecked = canSelect && selectedKeySet.has(codeKey);
                          const roundQuota = isChecked ? Math.min(effRem, safeRoundLimit) : 0;
                          const baseCount = item.collectedBaseUseCount ?? 0;
                          const usedTipParts: string[] = [];
                          if (baseCount > 0) {
                            usedTipParts.push(`收集时官方已用：${baseCount} 次`);
                          }
                          if (item.usedEmails.length > 0) {
                            usedTipParts.push(
                              `软件内兑现邮箱 (${item.usedEmails.length})：\n${item.usedEmails.join('\n')}`,
                            );
                          }
                          const usedTip =
                            usedTipParts.length > 0
                              ? usedTipParts.join('\n')
                              : '尚未被任何邮箱使用';
                          return (
                            <Flex
                              key={item.code}
                              justify="space-between"
                              align="center"
                              onClick={() => {
                                if (canSelect) handleToggleCodeChecked(item.code, !isChecked);
                              }}
                              style={{
                                padding: '5px 8px',
                                borderRadius: 6,
                                cursor: canSelect ? 'pointer' : 'default',
                                background: isChecked
                                  ? 'rgba(22, 119, 255, 0.06)'
                                  : 'rgba(0, 0, 0, 0.02)',
                                border: isChecked
                                  ? '1px solid rgba(22, 119, 255, 0.25)'
                                  : '1px solid transparent',
                              }}
                            >
                              <Space size={8} wrap>
                                <span onClick={(e) => e.stopPropagation()}>
                                  <Checkbox
                                    checked={isChecked}
                                    disabled={!canSelect}
                                    onChange={(e) =>
                                      handleToggleCodeChecked(item.code, e.target.checked)
                                    }
                                  />
                                </span>
                                <Tooltip title={usedTip}>
                                  <Tag
                                    color={effRem > 0 ? 'blue' : 'default'}
                                    style={{
                                      fontFamily: 'monospace',
                                      fontSize: 13,
                                      fontWeight: 600,
                                      margin: 0,
                                    }}
                                  >
                                    {item.code}
                                  </Tag>
                                </Tooltip>
                                <span
                                  onClick={(e) => e.stopPropagation()}
                                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                                >
                                  <Text type="secondary" style={{ fontSize: 12 }}>
                                    累计已用 <b>{item.usedCount}</b> /
                                  </Text>
                                  <Tooltip title="永久总上限（官方最大 30；若只需临时限流请用上方「临时最大总次数」）">
                                    <InputNumber
                                      size="small"
                                      min={1}
                                      max={9999}
                                      value={item.maxUses}
                                      onChange={(v) => {
                                        if (v && Number(v) > 0) {
                                          void handleUpdateSingleCodeMaxUses(item.code, Number(v));
                                        }
                                      }}
                                      style={{ width: 58 }}
                                    />
                                  </Tooltip>
                                </span>
                                {item.ownerEmail && (
                                  <Text type="secondary" style={{ fontSize: 11 }}>
                                    来源: {item.ownerEmail}
                                  </Text>
                                )}
                                {item.inFlightCount > 0 && (
                                  <Tag color="processing" style={{ margin: 0 }}>
                                    执行中 {item.inFlightCount}
                                  </Tag>
                                )}
                                {enableTempMaxUses ? (
                                  effRem > 0 ? (
                                    <Tag color="orange" style={{ margin: 0 }}>
                                      临时余 {effRem} 次 (限{Math.min(item.maxUses, safeTempMax)})
                                    </Tag>
                                  ) : item.remainingUses > 0 && !item.exhausted ? (
                                    <Tag color="warning" style={{ margin: 0 }}>
                                      已达临时上限 {safeTempMax} 次
                                    </Tag>
                                  ) : (
                                    <Tag color="default" style={{ margin: 0 }}>
                                      {item.exhaustedReason || '已用满'}
                                    </Tag>
                                  )
                                ) : item.remainingUses > 0 ? (
                                  <Tag color="success" style={{ margin: 0 }}>
                                    总余 {item.remainingUses} 次
                                  </Tag>
                                ) : (
                                  <Tag color="default" style={{ margin: 0 }}>
                                    {item.exhaustedReason || '已用满'}
                                  </Tag>
                                )}
                                {isChecked && (
                                  <Tag color="geekblue" style={{ margin: 0 }}>
                                    本轮可用 {roundQuota} 次
                                  </Tag>
                                )}
                              </Space>
                              <span onClick={(e) => e.stopPropagation()}>
                                <Button
                                  type="text"
                                  danger
                                  size="small"
                                  onClick={() => handleRemoveCode(item.code)}
                                >
                                  移除
                                </Button>
                              </span>
                            </Flex>
                          );
                        })}
                      </Space>
                    )}
                  </div>
                </div>
              </Space>
            ),
          },
          {
            key: 'collect',
            label: `刮刮乐收集邀约码（已收 ${collectedList.length} 个）`,
            children: (
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <Alert
                  type="success"
                  showIcon
                  message={
                    <span>
                      当前选中 <b>{targetAccounts.length}</b> 个账号（待收集{' '}
                      <b style={{ color: '#16a34a' }}>{pendingCollectList.length}</b> 个
                      {alreadyCollectedList.length > 0 && (
                        <>
                          ，已收集过 <b>{alreadyCollectedList.length}</b> 个默认自动跳过
                        </>
                      )}
                      ）· 本地累计已收{' '}
                      <b style={{ color: '#1677ff' }}>{collectedList.length}</b> 个专属邀约码
                    </span>
                  }
                  description="自动点开 Muse 右上角「邀请」刮开刮刮乐并提取 6 位邀约码。默认「收集过的账号下次自动跳过」且「收集完成后自动关闭该账号浏览器」；转入待兑现池时自动同步收集到的实际已用/总次数，不会从零重新计算。"
                />

                <Flex justify="space-between" align="center" wrap="wrap" gap={8}>
                  <Space size={6} wrap>
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      disabled={!collectedList.length}
                      onClick={handleCopyPureCodes}
                    >
                      复制全部纯邀约码 ({collectedList.length})
                    </Button>
                    <Button
                      size="small"
                      disabled={!collectedList.length}
                      onClick={handleCopyWithEmail}
                    >
                      复制「邮箱----邀约码」
                    </Button>
                    <Button
                      size="small"
                      disabled={!collectedList.length}
                      onClick={handleExportTxt}
                    >
                      导出 TXT
                    </Button>
                  </Space>

                  <Space size={6} wrap>
                    <Button
                      size="small"
                      type="primary"
                      disabled={!collectedList.length}
                      loading={submitting}
                      onClick={handleTransferToRedeemPool}
                    >
                      一键同步到待兑现池（保持已用/总数一致）
                    </Button>
                    {collectedList.length > 0 && (
                      <Popconfirm
                        title="确定清空全部已收集的邀约码记录吗？"
                        onConfirm={handleClearCollected}
                        okText="清空"
                        cancelText="取消"
                      >
                        <Button size="small" danger type="text">
                          清空
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>
                </Flex>

                <div
                  style={{
                    maxHeight: 280,
                    overflowY: 'auto',
                    border: '1px solid var(--color-border, #e5e7eb)',
                    borderRadius: 8,
                    padding: '8px 10px',
                  }}
                >
                  {collectedList.length === 0 ? (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description="暂无已收集的邀约码，勾选账号后点击右下角「开始批量刮码收集」即可自动刮取汇总"
                      style={{ margin: '24px 0' }}
                    />
                  ) : (
                    <Space direction="vertical" size={6} style={{ width: '100%' }}>
                      {collectedList.map((item) => (
                        <Flex
                          key={`${item.code}-${item.email}`}
                          justify="space-between"
                          align="center"
                          style={{
                            padding: '6px 10px',
                            borderRadius: 6,
                            background: 'rgba(0, 0, 0, 0.02)',
                          }}
                        >
                          <Space size={10} wrap>
                            <Tag
                              color="purple"
                              style={{
                                fontFamily: 'monospace',
                                fontSize: 14,
                                fontWeight: 700,
                                margin: 0,
                                cursor: 'pointer',
                              }}
                              onClick={() =>
                                void copyTextToClipboard(item.code, `已复制邀约码 ${item.code}`)
                              }
                            >
                              {item.code}
                            </Tag>
                            <Text style={{ fontSize: 13 }}>{item.email || '-'}</Text>
                            {(() => {
                              const used = item.effectiveUseCount ?? item.useCount ?? 0;
                              const total = item.effectiveMaxUses ?? item.maxUses ?? 30;
                              const rem = item.remainingUses ?? Math.max(0, total - used);
                              return (
                                <Tag
                                  color={rem > 0 ? 'cyan' : 'default'}
                                  style={{ margin: 0 }}
                                >
                                  累计已用 {used} / {total}（余 {rem} 次）
                                </Tag>
                              );
                            })()}
                            <Text type="secondary" style={{ fontSize: 11 }}>
                              {formatTime(item.collectedAt)}
                            </Text>
                          </Space>
                          <Space size={4}>
                            <Button
                              type="link"
                              size="small"
                              style={{ padding: '0 4px' }}
                              onClick={() =>
                                void copyTextToClipboard(item.code, `已复制邀约码 ${item.code}`)
                              }
                            >
                              复制
                            </Button>
                            <Button
                              type="text"
                              danger
                              size="small"
                              onClick={() => handleRemoveCollected(item.code)}
                            >
                              删除
                            </Button>
                          </Space>
                        </Flex>
                      ))}
                    </Space>
                  )}
                </div>
              </Space>
            ),
          },
        ]}
      />
    </Modal>
  );
};
