import { lowDb } from '@main/lowdb';
import { IPC } from '@main/IPC';

const STORE_KEY = 'museInvitePool';
export const DEFAULT_INVITE_MAX_USES = 30;

export interface MuseInviteCodeRecord {
  code: string;
  maxUses: number;
  /** 用户是否手动修改过该码的总次数上限；未手动修改时始终优先跟随收集到的官方 maxUses */
  customMaxUses?: boolean;
  usedEmails: string[];
  /** 记录每个本地兑现邮箱对应的时间戳，便于与刮刮乐收集快照时间比对，避免重算或漏算 */
  usedAtByEmail?: Record<string, number>;
  ownerEmail?: string;
  exhausted?: boolean;
  exhaustedReason?: string;
  createdAt: number;
}

export interface MuseRedeemedAccountRecord {
  email: string;
  code: string;
  redeemedAt: number;
}

export interface MuseCollectedInviteRecord {
  code: string;
  email: string;
  maxUses?: number;
  useCount?: number;
  collectedAt: number;
}

export interface MuseCollectedInviteView extends MuseCollectedInviteRecord {
  effectiveMaxUses: number;
  effectiveUseCount: number;
  remainingUses: number;
}

export interface MuseInvitePoolPersisted {
  codes: MuseInviteCodeRecord[];
  redeemedAccounts: Record<string, MuseRedeemedAccountRecord>;
  collectedInvites: MuseCollectedInviteRecord[];
}

export interface MuseInviteCodeView extends MuseInviteCodeRecord {
  inFlightEmails: string[];
  usedCount: number;
  collectedBaseUseCount?: number;
  inFlightCount: number;
  remainingUses: number;
}

export interface MuseInvitePoolState {
  codes: MuseInviteCodeView[];
  redeemedAccounts: Record<string, MuseRedeemedAccountRecord>;
  collectedInvites: MuseCollectedInviteView[];
  totalCodes: number;
  availableCodes: number;
  totalRemainingUses: number;
}

export type ClaimInviteResult =
  | { status: 'already_redeemed'; code: string; redeemedAt: number }
  | { status: 'claimed'; code: string }
  | { status: 'no_code_available' };

export interface InFlightClaimEntry {
  codeKey: string;
  batchId?: string;
}

// 内存中的并发占用锁：emailKey -> { codeKey, batchId }
const inFlightByEmail = new Map<string, InFlightClaimEntry>();

// 按批次记录本轮每个码已确认使用的次数：batchId -> (codeKey -> count)
const roundConfirmedByBatch = new Map<string, Map<string, number>>();

function incrementBatchConfirmedCount(batchId: string | undefined, codeKey: string): void {
  if (!batchId || !codeKey) return;
  let codeMap = roundConfirmedByBatch.get(batchId);
  if (!codeMap) {
    if (roundConfirmedByBatch.size >= 60) {
      const oldestKey = roundConfirmedByBatch.keys().next().value;
      if (oldestKey) roundConfirmedByBatch.delete(oldestKey);
    }
    codeMap = new Map<string, number>();
    roundConfirmedByBatch.set(batchId, codeMap);
  }
  codeMap.set(codeKey, (codeMap.get(codeKey) || 0) + 1);
}

export function normalizeInviteEmail(email: string): string {
  return String(email || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toLowerCase();
}

export function normalizeInviteCodeKey(code: string): string {
  return String(code || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toUpperCase();
}

export function parseInviteCodesFromText(rawText: string): string[] {
  const text = String(rawText || '').replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (!text.trim()) return [];

  const tokens = text
    .split(/[\r\n,;\t\s，；、|]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    // 兼容可能粘贴出的“邀请码:XXXXXX”格式
    const cleaned = raw.replace(/^(?:邀请码|兑换码|code)[:：=]*/i, '').trim();
    if (!cleaned) continue;
    if (!/^[A-Za-z0-9_-]{4,32}$/.test(cleaned)) continue;
    const key = normalizeInviteCodeKey(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

function loadRawStore(): MuseInvitePoolPersisted {
  const raw = lowDb.get(STORE_KEY).value() as Partial<MuseInvitePoolPersisted> | undefined;
  const codes: MuseInviteCodeRecord[] = Array.isArray(raw?.codes)
    ? raw!.codes
        .filter((c) => c && typeof c.code === 'string' && c.code.trim())
        .map((c) => {
          const usedAtByEmail: Record<string, number> = {};
          if (c.usedAtByEmail && typeof c.usedAtByEmail === 'object') {
            for (const [ek, ts] of Object.entries(c.usedAtByEmail)) {
              const normEk = normalizeInviteEmail(ek);
              if (normEk && Number.isFinite(ts) && Number(ts) > 0) {
                usedAtByEmail[normEk] = Number(ts);
              }
            }
          }
          return {
            code: c.code.trim(),
            maxUses:
              Number.isFinite(c.maxUses) && Number(c.maxUses) > 0
                ? Math.floor(Number(c.maxUses))
                : DEFAULT_INVITE_MAX_USES,
            customMaxUses: Boolean(c.customMaxUses),
            usedEmails: Array.isArray(c.usedEmails)
              ? Array.from(new Set(c.usedEmails.map(normalizeInviteEmail).filter(Boolean)))
              : [],
            usedAtByEmail,
            ownerEmail: c.ownerEmail ? String(c.ownerEmail).trim() : undefined,
            exhausted: Boolean(c.exhausted),
            exhaustedReason: c.exhaustedReason ? String(c.exhaustedReason) : undefined,
            createdAt: Number(c.createdAt) || Date.now(),
          };
        })
    : [];

  const redeemedAccounts: Record<string, MuseRedeemedAccountRecord> = {};
  if (raw?.redeemedAccounts && typeof raw.redeemedAccounts === 'object') {
    for (const [k, v] of Object.entries(raw.redeemedAccounts)) {
      if (!v || typeof v !== 'object' || !v.code) continue;
      const emailKey = normalizeInviteEmail(v.email || k);
      if (!emailKey) continue;
      redeemedAccounts[emailKey] = {
        email: v.email || emailKey,
        code: String(v.code).trim(),
        redeemedAt: Number(v.redeemedAt) || Date.now(),
      };
    }
  }

  const collectedInvites: MuseCollectedInviteRecord[] = Array.isArray(raw?.collectedInvites)
    ? raw!.collectedInvites
        .filter((item) => item && typeof item.code === 'string' && item.code.trim())
        .map((item) => ({
          code: item.code.trim(),
          email: String(item.email || '').trim(),
          maxUses:
            Number.isFinite(item.maxUses) && Number(item.maxUses) > 0
              ? Math.floor(Number(item.maxUses))
              : undefined,
          useCount:
            Number.isFinite(item.useCount) && Number(item.useCount) >= 0
              ? Math.floor(Number(item.useCount))
              : undefined,
          collectedAt: Number(item.collectedAt) || Date.now(),
        }))
    : [];

  return { codes, redeemedAccounts, collectedInvites };
}

function saveRawStore(data: MuseInvitePoolPersisted): void {
  lowDb.set(STORE_KEY, data).write();
}

interface StoreLookupContext {
  codeByKey: Map<string, MuseInviteCodeRecord>;
  collectedByKey: Map<string, MuseCollectedInviteRecord>;
  redeemedByCodeKey: Map<string, Map<string, number>>;
  inFlightMap: Map<string, string[]>;
}

function buildLookupContext(raw: MuseInvitePoolPersisted): StoreLookupContext {
  const codeByKey = new Map<string, MuseInviteCodeRecord>();
  for (const item of raw.codes) {
    const key = normalizeInviteCodeKey(item.code);
    if (key) codeByKey.set(key, item);
  }

  const collectedByKey = new Map<string, MuseCollectedInviteRecord>();
  for (const col of raw.collectedInvites) {
    const key = normalizeInviteCodeKey(col.code);
    if (key && !collectedByKey.has(key)) {
      collectedByKey.set(key, col);
    }
  }

  const redeemedByCodeKey = new Map<string, Map<string, number>>();
  for (const [emailKey, rec] of Object.entries(raw.redeemedAccounts)) {
    const cKey = normalizeInviteCodeKey(rec.code);
    if (!cKey || !emailKey) continue;
    let m = redeemedByCodeKey.get(cKey);
    if (!m) {
      m = new Map<string, number>();
      redeemedByCodeKey.set(cKey, m);
    }
    m.set(emailKey, Number(rec.redeemedAt) || 0);
  }

  const inFlightMap = new Map<string, string[]>();
  for (const [emailKey, entry] of inFlightByEmail.entries()) {
    const arr = inFlightMap.get(entry.codeKey) || [];
    arr.push(emailKey);
    inFlightMap.set(entry.codeKey, arr);
  }

  return { codeByKey, collectedByKey, redeemedByCodeKey, inFlightMap };
}

interface ResolvedCodeStats {
  effectiveMaxUses: number;
  effectiveUsedCount: number;
  collectedBaseUseCount?: number;
  allLocalEmails: string[];
  emailTimeMap: Map<string, number>;
  inFlightEmails: string[];
  inFlightCount: number;
  isHardExhausted: boolean;
  remainingUses: number;
}

/**
 * 统一核算单个邀请码的真实总上限、累计已用次数与剩余可用次数：
 * - 总上限：若用户未手工改写（!customMaxUses）且收集库中已有官方 maxUses，始终与收集库一致；
 * - 累计已用：以收集时服务端返回的 useCount 为基数，叠加收集时间点之后的本地新增兑现，绝不从 0 重算，也不在重收码后重复累加。
 */
function resolveCodeStats(
  codeKey: string,
  ctx: StoreLookupContext,
): ResolvedCodeStats {
  const codeItem = ctx.codeByKey.get(codeKey);
  const colItem = ctx.collectedByKey.get(codeKey);

  const effectiveMaxUses =
    codeItem?.customMaxUses && Number.isFinite(codeItem.maxUses) && codeItem.maxUses > 0
      ? Math.floor(codeItem.maxUses)
      : colItem?.maxUses && Number.isFinite(colItem.maxUses) && colItem.maxUses > 0
        ? Math.floor(colItem.maxUses)
        : codeItem?.maxUses && Number.isFinite(codeItem.maxUses) && codeItem.maxUses > 0
          ? Math.floor(codeItem.maxUses)
          : DEFAULT_INVITE_MAX_USES;

  const emailTimeMap = new Map<string, number>();
  const redeemedMap = ctx.redeemedByCodeKey.get(codeKey);
  if (redeemedMap) {
    for (const [ek, ts] of redeemedMap.entries()) {
      emailTimeMap.set(ek, ts);
    }
  }
  if (codeItem) {
    for (const ek of codeItem.usedEmails) {
      const normEk = normalizeInviteEmail(ek);
      if (!normEk) continue;
      const recordedTs =
        codeItem.usedAtByEmail?.[normEk] ??
        emailTimeMap.get(normEk) ??
        codeItem.createdAt ??
        0;
      emailTimeMap.set(normEk, recordedTs);
    }
  }

  const allLocalEmails = Array.from(emailTimeMap.keys());
  let effectiveUsedCount = allLocalEmails.length;
  let collectedBaseUseCount: number | undefined;

  if (colItem && colItem.useCount !== undefined && Number.isFinite(colItem.useCount)) {
    collectedBaseUseCount = Math.max(0, Math.floor(colItem.useCount));
    const collectTs = Number(colItem.collectedAt) || 0;
    let localAfterCollect = 0;
    for (const [, ts] of emailTimeMap.entries()) {
      if (ts > collectTs) {
        localAfterCollect += 1;
      }
    }
    effectiveUsedCount = Math.max(
      allLocalEmails.length,
      collectedBaseUseCount + localAfterCollect,
    );
  }

  const inFlightEmails = (ctx.inFlightMap.get(codeKey) || []).filter(
    (e) => !emailTimeMap.has(e),
  );
  const inFlightCount = inFlightEmails.length;

  // 若此前仅因旧上限标记“已用满”，但与收集总上限对齐后仍有余量，则不视为硬耗尽
  const isSoftFullFlag = Boolean(codeItem?.exhaustedReason?.startsWith('已用满'));
  const isHardExhausted = Boolean(
    codeItem?.exhausted && (!isSoftFullFlag || effectiveUsedCount >= effectiveMaxUses),
  );

  const remainingUses = isHardExhausted
    ? 0
    : Math.max(0, effectiveMaxUses - effectiveUsedCount - inFlightCount);

  return {
    effectiveMaxUses,
    effectiveUsedCount,
    collectedBaseUseCount,
    allLocalEmails,
    emailTimeMap,
    inFlightEmails,
    inFlightCount,
    isHardExhausted,
    remainingUses,
  };
}

function broadcastInvitePoolState(): MuseInvitePoolState {
  const state = getMuseInvitePoolState();
  try {
    IPC.send('museInvitePoolChange', state);
  } catch {
    // 窗口未就绪时忽略广播错误
  }
  return state;
}

export function getMuseInvitePoolState(): MuseInvitePoolState {
  const raw = loadRawStore();
  const ctx = buildLookupContext(raw);

  let availableCodes = 0;
  let totalRemainingUses = 0;

  const codes: MuseInviteCodeView[] = raw.codes.map((item) => {
    const codeKey = normalizeInviteCodeKey(item.code);
    const colItem = ctx.collectedByKey.get(codeKey);
    const stats = resolveCodeStats(codeKey, ctx);

    if (stats.remainingUses > 0) {
      availableCodes += 1;
      totalRemainingUses += stats.remainingUses;
    }

    const exhaustedNow = stats.isHardExhausted || stats.effectiveUsedCount >= stats.effectiveMaxUses;
    const exhaustedReasonNow = stats.isHardExhausted
      ? item.exhaustedReason
      : stats.effectiveUsedCount >= stats.effectiveMaxUses
        ? `已用满 ${stats.effectiveMaxUses} 次`
        : undefined;

    return {
      ...item,
      maxUses: stats.effectiveMaxUses,
      ownerEmail: item.ownerEmail || colItem?.email || undefined,
      usedEmails: stats.allLocalEmails,
      exhausted: exhaustedNow,
      exhaustedReason: exhaustedReasonNow,
      inFlightEmails: stats.inFlightEmails,
      usedCount: stats.effectiveUsedCount,
      collectedBaseUseCount: stats.collectedBaseUseCount,
      inFlightCount: stats.inFlightCount,
      remainingUses: stats.remainingUses,
    };
  });

  const collectedInvites: MuseCollectedInviteView[] = raw.collectedInvites.map((col) => {
    const codeKey = normalizeInviteCodeKey(col.code);
    const stats = resolveCodeStats(codeKey, ctx);
    return {
      ...col,
      effectiveMaxUses: stats.effectiveMaxUses,
      effectiveUseCount: stats.effectiveUsedCount,
      remainingUses: stats.remainingUses,
    };
  });

  return {
    codes,
    redeemedAccounts: raw.redeemedAccounts,
    collectedInvites,
    totalCodes: codes.length,
    availableCodes,
    totalRemainingUses,
  };
}

export function addMuseInviteCodes(
  rawText: string,
  maxUses = DEFAULT_INVITE_MAX_USES,
): { added: number; skipped: number; state: MuseInvitePoolState } {
  const parsed = parseInviteCodesFromText(rawText);
  const safeMaxUses =
    Number.isFinite(maxUses) && Number(maxUses) > 0
      ? Math.min(9999, Math.floor(Number(maxUses)))
      : DEFAULT_INVITE_MAX_USES;

  const store = loadRawStore();
  const existingKeys = new Set(store.codes.map((c) => normalizeInviteCodeKey(c.code)));
  const collectedByKey = new Map(
    store.collectedInvites.map((c) => [normalizeInviteCodeKey(c.code), c] as const),
  );

  let added = 0;
  let skipped = 0;
  const now = Date.now();

  for (const code of parsed) {
    const key = normalizeInviteCodeKey(code);
    if (existingKeys.has(key)) {
      skipped += 1;
      continue;
    }
    existingKeys.add(key);
    const matchedCollected = collectedByKey.get(key);
    const initialMax =
      matchedCollected?.maxUses && matchedCollected.maxUses > 0
        ? matchedCollected.maxUses
        : safeMaxUses;

    store.codes.push({
      code,
      maxUses: initialMax,
      customMaxUses: !matchedCollected?.maxUses && safeMaxUses !== DEFAULT_INVITE_MAX_USES,
      usedEmails: [],
      usedAtByEmail: {},
      ownerEmail: matchedCollected?.email || undefined,
      exhausted: false,
      createdAt: now,
    });
    added += 1;
  }

  if (added > 0) {
    saveRawStore(store);
  }
  const state = broadcastInvitePoolState();
  return { added, skipped, state };
}

export function removeMuseInviteCode(code: string): MuseInvitePoolState {
  const targetKey = normalizeInviteCodeKey(code);
  const store = loadRawStore();
  store.codes = store.codes.filter((c) => normalizeInviteCodeKey(c.code) !== targetKey);
  for (const [emailKey, entry] of inFlightByEmail.entries()) {
    if (entry.codeKey === targetKey) {
      inFlightByEmail.delete(emailKey);
    }
  }
  saveRawStore(store);
  return broadcastInvitePoolState();
}

export function updateMuseInviteMaxUses(payload: {
  code?: string;
  maxUses: number;
}): MuseInvitePoolState {
  const safeMaxUses =
    Number.isFinite(payload.maxUses) && Number(payload.maxUses) > 0
      ? Math.min(9999, Math.floor(Number(payload.maxUses)))
      : DEFAULT_INVITE_MAX_USES;
  const targetKey = payload.code ? normalizeInviteCodeKey(payload.code) : '';
  const store = loadRawStore();
  const ctx = buildLookupContext(store);

  for (const item of store.codes) {
    const codeKey = normalizeInviteCodeKey(item.code);
    if (targetKey && codeKey !== targetKey) continue;
    item.maxUses = safeMaxUses;
    item.customMaxUses = true;
    const stats = resolveCodeStats(codeKey, ctx);
    if (stats.effectiveUsedCount < safeMaxUses && item.exhaustedReason?.startsWith('已用满')) {
      item.exhausted = false;
      item.exhaustedReason = undefined;
    } else if (stats.effectiveUsedCount >= safeMaxUses) {
      item.exhausted = true;
      item.exhaustedReason = `已用满 ${safeMaxUses} 次`;
    }
  }

  saveRawStore(store);
  return broadcastInvitePoolState();
}

export function clearExhaustedMuseInviteCodes(): MuseInvitePoolState {
  const store = loadRawStore();
  const ctx = buildLookupContext(store);
  store.codes = store.codes.filter((c) => {
    const stats = resolveCodeStats(normalizeInviteCodeKey(c.code), ctx);
    if (stats.isHardExhausted) return false;
    return stats.effectiveUsedCount < stats.effectiveMaxUses;
  });
  saveRawStore(store);
  return broadcastInvitePoolState();
}

export function resetMuseAccountRedemptions(emails: string[]): MuseInvitePoolState {
  const store = loadRawStore();
  for (const email of emails || []) {
    const emailKey = normalizeInviteEmail(email);
    if (!emailKey) continue;
    delete store.redeemedAccounts[emailKey];
    inFlightByEmail.delete(emailKey);
  }
  saveRawStore(store);
  return broadcastInvitePoolState();
}

export interface ClaimInviteOptions {
  forceReRedeem?: boolean;
  excludeCodeKeys?: Set<string>;
  allowedCodeKeys?: string[];
  perCodeRoundLimit?: number;
  /** 临时设置单码累计最大可用总次数（仅本次运行生效，不改动持久化的 maxUses） */
  tempMaxUses?: number;
  batchId?: string;
}

export function claimInviteCodeForAccount(
  email: string,
  options?: ClaimInviteOptions,
): ClaimInviteResult {
  const emailKey = normalizeInviteEmail(email);
  if (!emailKey) {
    return { status: 'no_code_available' };
  }

  const store = loadRawStore();
  const prevRedeemed = store.redeemedAccounts[emailKey];
  if (prevRedeemed && !options?.forceReRedeem) {
    return {
      status: 'already_redeemed',
      code: prevRedeemed.code,
      redeemedAt: prevRedeemed.redeemedAt,
    };
  }

  // 释放当前邮箱可能残留的旧占用
  inFlightByEmail.delete(emailKey);

  const ctx = buildLookupContext(store);

  // 若指定了本轮勾选使用的邀请码集合，仅从勾选集合中分配
  const allowedSet =
    Array.isArray(options?.allowedCodeKeys) && options!.allowedCodeKeys.length > 0
      ? new Set(options!.allowedCodeKeys.map(normalizeInviteCodeKey).filter(Boolean))
      : null;

  const roundLimit =
    Number.isFinite(options?.perCodeRoundLimit) && Number(options?.perCodeRoundLimit) > 0
      ? Math.floor(Number(options!.perCodeRoundLimit))
      : 0;
  const tempCap =
    Number.isFinite(options?.tempMaxUses) && Number(options?.tempMaxUses) > 0
      ? Math.floor(Number(options!.tempMaxUses))
      : 0;
  const batchId = options?.batchId ? String(options.batchId) : '';
  const batchConfirmedMap = batchId ? roundConfirmedByBatch.get(batchId) : undefined;

  const batchInFlightCountByKey = new Map<string, number>();
  for (const [, entry] of inFlightByEmail.entries()) {
    if (batchId && entry.batchId === batchId) {
      batchInFlightCountByKey.set(
        entry.codeKey,
        (batchInFlightCountByKey.get(entry.codeKey) || 0) + 1,
      );
    }
  }

  // 建立 codeKey -> ownerEmailKey 映射，用于防止自兑（A -> A）以及互兑（A <-> B，Muse 会报“推荐码无效”）
  const ownerEmailByCodeKey = new Map<string, string>();
  for (const col of store.collectedInvites) {
    const cKey = normalizeInviteCodeKey(col.code);
    const oEmail = normalizeInviteEmail(col.email);
    if (cKey && oEmail && !ownerEmailByCodeKey.has(cKey)) {
      ownerEmailByCodeKey.set(cKey, oEmail);
    }
  }
  for (const item of store.codes) {
    const cKey = normalizeInviteCodeKey(item.code);
    const oEmail = normalizeInviteEmail(item.ownerEmail || '');
    if (cKey && oEmail) {
      ownerEmailByCodeKey.set(cKey, oEmail);
    }
  }

  // 避免账号兑现自己生成的专属邀请码
  const selfOwnedCodeKeys = new Set<string>();
  for (const [cKey, oEmail] of ownerEmailByCodeKey.entries()) {
    if (oEmail === emailKey) {
      selfOwnedCodeKeys.add(cKey);
    }
  }

  // 统计每个账号已兑现/正在兑现的邀请码归属关系，禁止 A <-> B 互相兑现
  const redeemedOrInFlightByEmail = new Map<string, Set<string>>();
  const addRedeemedRelation = (redeemerEmail: string, usedCodeKey: string) => {
    const rEmail = normalizeInviteEmail(redeemerEmail);
    if (!rEmail || !usedCodeKey) return;
    let set = redeemedOrInFlightByEmail.get(rEmail);
    if (!set) {
      set = new Set<string>();
      redeemedOrInFlightByEmail.set(rEmail, set);
    }
    set.add(usedCodeKey);
  };

  for (const [rKey, rec] of Object.entries(store.redeemedAccounts)) {
    addRedeemedRelation(rec.email || rKey, normalizeInviteCodeKey(rec.code));
  }
  for (const item of store.codes) {
    const cKey = normalizeInviteCodeKey(item.code);
    if (!cKey) continue;
    for (const uEmail of item.usedEmails) {
      addRedeemedRelation(uEmail, cKey);
    }
  }
  for (const [rEmail, entry] of inFlightByEmail.entries()) {
    addRedeemedRelation(rEmail, entry.codeKey);
  }

  // 若对方（otherEmail）已经兑现或正在兑现当前账号（emailKey）名下的任意邀请码，则当前账号不能再兑现对方的邀请码
  const reciprocalBlockedOwners = new Set<string>();
  for (const [otherEmail, usedCodeKeys] of redeemedOrInFlightByEmail.entries()) {
    if (otherEmail === emailKey) continue;
    for (const usedKey of usedCodeKeys) {
      if (selfOwnedCodeKeys.has(usedKey)) {
        reciprocalBlockedOwners.add(otherEmail);
        break;
      }
    }
  }

  // 收集全部符合本轮条件的可用候选码，并按「累计已用 + 当前并发占用」从少到多排序（优先使用次数少的邀请码）
  // 在同负载下优先拆解潜在互兑风险（优先消耗会被其他尚未兑现账号互兑拦截的码，其次延伸单向环），避免批量互兑卡死
  interface CandidateCode {
    code: string;
    codeKey: string;
    totalLoad: number;
    batchLoad: number;
    antiCyclePriority: number;
    origIndex: number;
  }
  const candidates: CandidateCode[] = [];

  for (let i = 0; i < store.codes.length; i++) {
    const item = store.codes[i];
    const codeKey = normalizeInviteCodeKey(item.code);
    if (allowedSet && !allowedSet.has(codeKey)) continue;
    if (options?.excludeCodeKeys?.has(codeKey)) continue;
    if (selfOwnedCodeKeys.has(codeKey)) continue;

    const ownerKey = ownerEmailByCodeKey.get(codeKey) || normalizeInviteEmail(item.ownerEmail || '');
    if (ownerKey && ownerKey === emailKey) continue;
    if (ownerKey && reciprocalBlockedOwners.has(ownerKey)) continue;

    const stats = resolveCodeStats(codeKey, ctx);
    if (stats.isHardExhausted) continue;
    if (stats.emailTimeMap.has(emailKey)) continue;

    const confirmedInBatch = batchConfirmedMap?.get(codeKey) || 0;
    const inFlightInBatch = batchInFlightCountByKey.get(codeKey) || 0;
    const batchLoad = confirmedInBatch + inFlightInBatch;

    // 校验本轮单码可使用次数限制（例如默认本轮每个码只用 1 次）
    if (roundLimit > 0 && batchId && batchLoad >= roundLimit) {
      continue;
    }

    // 若开启了临时最大总次数限制，仅本次运行按 min(真实总上限, 临时上限) 截断，不修改持久化的真实总上限
    const effectiveCap =
      tempCap > 0 ? Math.min(stats.effectiveMaxUses, tempCap) : stats.effectiveMaxUses;
    const totalLoad = stats.effectiveUsedCount + stats.inFlightCount;
    const effectiveRemaining = Math.max(0, effectiveCap - totalLoad);

    if (effectiveRemaining > 0) {
      let antiCyclePriority = 2;
      if (ownerKey) {
        const ownerUsedCodes = redeemedOrInFlightByEmail.get(ownerKey);
        if (ownerUsedCodes && ownerUsedCodes.size > 0) {
          antiCyclePriority = 1;
          for (const usedKey of ownerUsedCodes) {
            const targetOwner = ownerEmailByCodeKey.get(usedKey);
            if (
              targetOwner &&
              targetOwner !== emailKey &&
              !redeemedOrInFlightByEmail.has(targetOwner)
            ) {
              // 该码会因互兑限制被尚未兑现的 targetOwner 禁用，当前账号优先把它消耗掉，防止最后一人落单
              antiCyclePriority = 0;
              break;
            }
          }
        }
      }
      candidates.push({
        code: item.code,
        codeKey,
        totalLoad,
        batchLoad,
        antiCyclePriority,
        origIndex: i,
      });
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      if (a.totalLoad !== b.totalLoad) return a.totalLoad - b.totalLoad;
      if (a.batchLoad !== b.batchLoad) return a.batchLoad - b.batchLoad;
      if (a.antiCyclePriority !== b.antiCyclePriority) {
        return a.antiCyclePriority - b.antiCyclePriority;
      }
      return a.origIndex - b.origIndex;
    });
    const best = candidates[0];
    inFlightByEmail.set(emailKey, { codeKey: best.codeKey, batchId: batchId || undefined });
    broadcastInvitePoolState();
    return { status: 'claimed', code: best.code };
  }

  return { status: 'no_code_available' };
}

export function confirmInviteCodeUsed(
  email: string,
  code: string,
  fallbackBatchId?: string,
): MuseInvitePoolState {
  const emailKey = normalizeInviteEmail(email);
  const codeKey = normalizeInviteCodeKey(code);
  const prevInFlight = inFlightByEmail.get(emailKey);
  inFlightByEmail.delete(emailKey);
  incrementBatchConfirmedCount(prevInFlight?.batchId || fallbackBatchId, codeKey);

  const now = Date.now();
  const store = loadRawStore();

  if (emailKey && code.trim()) {
    store.redeemedAccounts[emailKey] = {
      email: String(email || '').trim() || emailKey,
      code: code.trim(),
      redeemedAt: now,
    };
  }

  const found = store.codes.find((c) => normalizeInviteCodeKey(c.code) === codeKey);
  if (found) {
    if (!found.usedEmails.includes(emailKey)) {
      found.usedEmails.push(emailKey);
    }
    found.usedAtByEmail = found.usedAtByEmail || {};
    found.usedAtByEmail[emailKey] = now;

    const ctx = buildLookupContext(store);
    const stats = resolveCodeStats(codeKey, ctx);
    if (stats.effectiveUsedCount >= stats.effectiveMaxUses) {
      found.exhausted = true;
      found.exhaustedReason = `已用满 ${stats.effectiveMaxUses} 次`;
    }
  }

  saveRawStore(store);
  return broadcastInvitePoolState();
}

export function releaseInviteCodeClaim(email: string): MuseInvitePoolState {
  const emailKey = normalizeInviteEmail(email);
  if (inFlightByEmail.has(emailKey)) {
    inFlightByEmail.delete(emailKey);
    return broadcastInvitePoolState();
  }
  return getMuseInvitePoolState();
}

export function markInviteCodeExhausted(code: string, reason: string): MuseInvitePoolState {
  const codeKey = normalizeInviteCodeKey(code);
  const store = loadRawStore();
  const found = store.codes.find((c) => normalizeInviteCodeKey(c.code) === codeKey);
  if (found) {
    found.exhausted = true;
    found.exhaustedReason = reason;
    saveRawStore(store);
  }
  for (const [emailKey, entry] of inFlightByEmail.entries()) {
    if (entry.codeKey === codeKey) {
      inFlightByEmail.delete(emailKey);
    }
  }
  return broadcastInvitePoolState();
}

export function findCollectedMuseInviteByEmail(
  email: string,
): MuseCollectedInviteRecord | undefined {
  const emailKey = normalizeInviteEmail(email);
  if (!emailKey) return undefined;
  const store = loadRawStore();
  return store.collectedInvites.find(
    (item) => normalizeInviteEmail(item.email) === emailKey && Boolean(item.code),
  );
}

export function recordCollectedMuseInviteCode(payload: {
  email: string;
  code: string;
  maxUses?: number;
  useCount?: number;
}): MuseInvitePoolState {
  const cleanCode = String(payload.code || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
  const cleanEmail = String(payload.email || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
  if (!cleanCode) {
    return getMuseInvitePoolState();
  }

  const codeKey = normalizeInviteCodeKey(cleanCode);
  const emailKey = normalizeInviteEmail(cleanEmail);
  const store = loadRawStore();
  const now = Date.now();

  const idx = store.collectedInvites.findIndex(
    (item) =>
      normalizeInviteCodeKey(item.code) === codeKey ||
      (emailKey && normalizeInviteEmail(item.email) === emailKey),
  );

  const resolvedMaxUses =
    Number.isFinite(payload.maxUses) && Number(payload.maxUses) > 0
      ? Math.floor(Number(payload.maxUses))
      : idx >= 0
        ? store.collectedInvites[idx].maxUses
        : undefined;

  const resolvedUseCount =
    Number.isFinite(payload.useCount) && Number(payload.useCount) >= 0
      ? Math.floor(Number(payload.useCount))
      : idx >= 0
        ? store.collectedInvites[idx].useCount
        : undefined;

  const nextRecord: MuseCollectedInviteRecord = {
    code: cleanCode,
    email: cleanEmail,
    maxUses: resolvedMaxUses,
    useCount: resolvedUseCount,
    collectedAt: now,
  };

  if (idx >= 0) {
    store.collectedInvites[idx] = nextRecord;
  } else {
    store.collectedInvites.unshift(nextRecord);
  }

  // 若待兑现池中已有该邀请码，同步归属邮箱与官方上限/已用状态
  const poolItem = store.codes.find((c) => normalizeInviteCodeKey(c.code) === codeKey);
  if (poolItem) {
    if (!poolItem.ownerEmail && cleanEmail) {
      poolItem.ownerEmail = cleanEmail;
    }
    if (resolvedMaxUses && !poolItem.customMaxUses) {
      poolItem.maxUses = resolvedMaxUses;
    }
    const ctx = buildLookupContext(store);
    const stats = resolveCodeStats(codeKey, ctx);
    if (stats.effectiveUsedCount >= stats.effectiveMaxUses) {
      poolItem.exhausted = true;
      poolItem.exhaustedReason = `已用满 ${stats.effectiveMaxUses} 次`;
    } else if (poolItem.exhaustedReason?.startsWith('已用满')) {
      poolItem.exhausted = false;
      poolItem.exhaustedReason = undefined;
    }
  }

  saveRawStore(store);
  return broadcastInvitePoolState();
}

export function removeCollectedMuseInviteCode(code: string): MuseInvitePoolState {
  const targetKey = normalizeInviteCodeKey(code);
  const store = loadRawStore();
  store.collectedInvites = store.collectedInvites.filter(
    (item) => normalizeInviteCodeKey(item.code) !== targetKey,
  );
  saveRawStore(store);
  return broadcastInvitePoolState();
}

export function clearCollectedMuseInviteCodes(): MuseInvitePoolState {
  const store = loadRawStore();
  store.collectedInvites = [];
  saveRawStore(store);
  return broadcastInvitePoolState();
}

export function transferCollectedCodesToRedeemPool(
  fallbackMaxUses?: number,
): { added: number; skipped: number; updated: number; state: MuseInvitePoolState } {
  const safeFallbackMax =
    Number.isFinite(fallbackMaxUses) && Number(fallbackMaxUses) > 0
      ? Math.min(9999, Math.floor(Number(fallbackMaxUses)))
      : DEFAULT_INVITE_MAX_USES;

  const store = loadRawStore();
  const existingMap = new Map(
    store.codes.map((c) => [normalizeInviteCodeKey(c.code), c] as const),
  );
  let added = 0;
  let skipped = 0;
  let updated = 0;
  const now = Date.now();

  for (const item of store.collectedInvites) {
    const key = normalizeInviteCodeKey(item.code);
    if (!key) continue;
    // 优先使用收集时获取到的真实官方总次数上限（而非强行覆盖），缺失时再回退默认 30
    const targetMax =
      item.maxUses && Number.isFinite(item.maxUses) && item.maxUses > 0
        ? Math.floor(item.maxUses)
        : safeFallbackMax;

    const existing = existingMap.get(key);
    if (existing) {
      let itemChanged = false;
      if (!existing.customMaxUses && existing.maxUses !== targetMax) {
        existing.maxUses = targetMax;
        itemChanged = true;
      }
      if (!existing.ownerEmail && item.email) {
        existing.ownerEmail = item.email;
        itemChanged = true;
      }
      if (itemChanged) {
        updated += 1;
      } else {
        skipped += 1;
      }
      continue;
    }

    const rec: MuseInviteCodeRecord = {
      code: item.code,
      maxUses: targetMax,
      customMaxUses: false,
      usedEmails: [],
      usedAtByEmail: {},
      ownerEmail: item.email || undefined,
      exhausted: false,
      createdAt: now,
    };
    store.codes.push(rec);
    existingMap.set(key, rec);
    added += 1;
  }

  // 根据收集基数与本地记录刷新已满标记
  const ctx = buildLookupContext(store);
  for (const c of store.codes) {
    const stats = resolveCodeStats(normalizeInviteCodeKey(c.code), ctx);
    if (stats.effectiveUsedCount >= stats.effectiveMaxUses) {
      c.exhausted = true;
      c.exhaustedReason = `已用满 ${stats.effectiveMaxUses} 次`;
    } else if (c.exhaustedReason?.startsWith('已用满')) {
      c.exhausted = false;
      c.exhaustedReason = undefined;
    }
  }

  if (added > 0 || updated > 0) {
    saveRawStore(store);
  }
  const state = broadcastInvitePoolState();
  return { added, skipped, updated, state };
}
