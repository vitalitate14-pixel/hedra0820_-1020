import React, { useState, useMemo, useEffect, useCallback, useRef, ReactElement, ReactNode } from 'react';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import { useDBSWR } from '@renderer/hooks/useDBSWR';
import {
  Table, Input, InputNumber, Flex, Space, Tag, Spin, message, Button, Modal, Switch, Checkbox,
  Tooltip, Divider, Select, Typography, Popover, Dropdown, App, Avatar
} from 'antd';
import type { ColumnsType, TableRowSelection } from 'antd/es/table/interface';
import AddAccountsModal from './AddAccountsModal';
import { IPC } from '@renderer/IPC';
import { getSelectedGroup, getGroupUrlMap, getViewMode as storageGetViewMode, setViewMode as storageSetViewMode, getGroupCollapse, setGroupCollapse } from '@renderer/utils/storage';
import { buildUrlMapByGroup } from '@renderer/utils/openStrategy';
import GroupHeader from '@renderer/components/accounts/GroupHeader';
import { AccountStatusEnum } from '@mainTypes';
import { Icon } from '@iconify/react';
import { SearchOutlined } from '@ant-design/icons';
import { Button as AntdButton } from 'antd';
import isEqual from 'lodash/isEqual';

import totp from "totp-generator";
import { ORD_PREFIX, isHiddenOrdTag, stripOrdTags, getOrderFromMeta, ensureOrdTag } from '@renderer/utils/tags';
import { AccountMeta } from '@main/helpers/metaStore';
import NativeNoteEditor from './components/NativeNoteEditor';
import CombinedStatusTag from './components/CombinedStatusTag';
import { GROUP_TAG_STORAGE_KEY } from './constants';
import { useGroupManager } from './hooks/useGroupManager';
// 不再单独渲染 SystemProfiles 组件，而是复用相同面板

const { Search } = Input;
const { Paragraph } = Typography;

const statusColors = { waiting: 'default', running: 'processing', waiting_for_action: 'warning', error: 'error', success: 'success' } as const;
const statusText = { waiting: '等待中', running: '运行中', waiting_for_action: '等待操作', error: '错误', success: '成功' } as const;
const DEFAULT_PAGE_SIZES = [10, 20, 45, 80, 100, 200];
const MAX_PAGE_SIZE = 500;
const PAGE_SIZE_STORAGE_KEY = '__PAGE_SIZE__';

const heygenIconUrl = new URL('../../assets/icons/heygen.ico', import.meta.url).href;
const flowIconUrl = new URL('../../assets/icons/Flow.ico', import.meta.url).href;
const hedraIconUrl = new URL('../../assets/icons/hedra.ico', import.meta.url).href;
type RunIconSource =
  | { type: 'iconify'; name: string }
  | { type: 'image'; src: string; alt: string };
const RUN_CONFIG = {
  heygen: {
    label: 'HeyGen - 谷歌登录',
    shortLabel: 'HG',
    tooltip: '运行(HG) - HeyGen 注册（使用 Google 账号）',
    icon: { type: 'image', src: heygenIconUrl, alt: 'HeyGen' } as RunIconSource,
  },
  flow: {
    label: 'Flow - 谷歌登录',
    shortLabel: 'FL',
    tooltip: '运行(FL) - Flow 自动登录（使用 Google 账号）',
    icon: { type: 'image', src: flowIconUrl, alt: 'Flow' } as RunIconSource,
  },
  gmail: {
    label: '仅登陆邮箱',
    shortLabel: 'GM',
    tooltip: '运行(GM) - 仅登录Gmail邮箱（不注册Hedra）',
    icon: { type: 'image', src: 'https://cdn.simpleicons.org/gmail/EA4335', alt: 'Gmail' } as RunIconSource,
  },
  google: {
    label: 'Hedra - 谷歌登录',
    shortLabel: 'G',
    tooltip: '运行(G) - Hedra 谷歌账号登录',
    icon: { type: 'image', src: 'https://www.hedra.com/apple-touch-icon.png', alt: 'Hedra' } as RunIconSource,
  },
  email: {
    label: 'Hedra - 子邮箱登录',
    shortLabel: 'M',
    tooltip: '运行(M) - Hedra 子邮箱注册或者其他邮箱注册',
    icon: { type: 'image', src: hedraIconUrl, alt: 'Hedra' } as RunIconSource,
  },
} as const;
type RunType = keyof typeof RUN_CONFIG;
const ROW_RUN_ORDER: RunType[] = ['heygen', 'flow', 'gmail', 'google', 'email'];
const renderRunIcon = (icon: RunIconSource, size: number) => {
  if (icon.type === 'iconify') {
    return <Icon icon={icon.name} width={size} height={size} />;
  }
  return <img src={icon.src} alt={icon.alt} style={{ width: size, height: size, objectFit: 'contain' }} />;
};
interface AccountData {
  id: number;
  email: string;
  password: string;
  twoFactorCode: string;
  status: keyof typeof statusColors;
  logs: string;
  lastLoginTimestamp: number;
}
type Meta = { tags: string[]; note: string };

export default function Accounts() {
  const { message: appMessage } = App.useApp();
  const [msg, msgHolder] = message.useMessage();
  const [modal, modalHolder] = Modal.useModal();

  const [searchText, setSearchText] = useState('');
  const [selectedRowKeysState, setSelectedRowKeysState] = useState<React.Key[]>([]);
  const [isWaitToRun, setIsWaitToRun] = useState<boolean>(false);
  const [isCompact, setIsCompact] = useState<boolean>(true);
  
  // 滚动位置保持相关状态
  const savedScrollPosition = useRef<number>(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isRestoringScrollRef = useRef<boolean>(false);


  const [openMap, setOpenMap] = useState<Record<number, boolean>>({});
  const [metaMap, setMetaMap] = useState<Record<number, Meta>>({});
  const [sortOrder, setSortOrder] = useState<Record<number, number>>({});

  // 初始化排序状态（只在组件首次加载时执行一次）
  const [isSortInitialized, setIsSortInitialized] = useState(false);
  useEffect(() => {
    if (!isSortInitialized) {
      const newSortOrder: Record<number, number> = {};
      Object.entries(metaMap).forEach(([id, meta]) => {
        const order = getOrderFromMeta(meta);
        if (order != null) {
          newSortOrder[Number(id)] = order;
        }
      });
      setSortOrder(newSortOrder);
      setIsSortInitialized(true);
    }
  }, [metaMap, isSortInitialized]);

  const saveTimers = useRef<Record<number, any>>({}); // 备注自动保存的防抖
  const editingStates = useRef<Record<string, boolean>>({}); // 编辑状态，避免重新渲染
  const isAnyNoteEditingRef = useRef(false); // 使用ref避免重新渲染
  const handleNoteEditingChange = useCallback((editing: boolean) => {
    isAnyNoteEditingRef.current = editing;
  }, []);

  // 清理定时器
  useEffect(() => {
    return () => {
      Object.values(saveTimers.current).forEach(timer => {
        if (timer) clearTimeout(timer);
      });
    };
  }, []);

  // —— 标签筛选与拖拽排序相关 ——

  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [tagMode, setTagMode] = useState<'any'|'all'>('any');
  const [isDragDisabled, setIsDragDisabled] = useState(false);
  // 批量标签编辑弹窗
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchAdd, setBatchAdd] = useState<string[]>([]);
  const [batchDelMode, setBatchDelMode] = useState(false);
  const [batchRmPick, setBatchRmPick] = useState<string[]>([]);
  const [candidateBk, setCandidateBk] = useState<string[]>([]);      // 书签标签候选
  const [candidateGrp, setCandidateGrp] = useState<string[]>([]);     // 分组标签候选
  // 系统用户批量编辑
  const [sysBatchOpen, setSysBatchOpen] = useState(false);
  const [sysBatchAdd, setSysBatchAdd] = useState<string[]>([]);
  const [sysBatchDelMode, setSysBatchDelMode] = useState(false);
  const [sysBatchRmPick, setSysBatchRmPick] = useState<string[]>([]);

  async function loadCandidateTags() {
    try {
      const bkSet = new Set<string>();
      // 书签名称
      const { data: C } = await IPC.send('getPresetBookmarks');
      let O = C?.roots?.bookmark_bar?.children;
      O && O.length && O.forEach((x: any) => { if (x?.name) bkSet.add(String(x.name)); });
      O = C?.roots?.other?.children;
      O && O.length && O.forEach((x: any) => { if (x?.name) bkSet.add(String(x.name)); });
      O = C?.roots?.synced?.children;
      O && O.length && O.forEach((x: any) => { if (x?.name) bkSet.add(String(x.name)); });
      // 设置页分组标签（localStorage）
      let grpArr: string[] = [];
      try {
        const raw = localStorage.getItem(GROUP_TAG_STORAGE_KEY) || '[]';
        grpArr = (JSON.parse(raw || '[]') || []).filter(Boolean).map(String);
      } catch {}
      setCandidateBk(Array.from(bkSet).sort());
      setCandidateGrp(Array.from(new Set(grpArr)).sort());
    } catch (e) {
      // 忽略错误，候选留空
      setCandidateBk([]);
      setCandidateGrp([]);
    }
  }
  const selectedRef = useRef<number[]>([]);
  useEffect(() => {
    selectedRef.current = selectedRowKeysState.map(Number);
  }, [selectedRowKeysState]);

  // —— 分组视图（基于本地分组标签）——
  const [viewMode, setViewMode] = useState<'list'|'group'>(() => 'group');
  // 用户类型：自动登录用户 / 系统用户
  const [userType, setUserType] = useState<'auto' | 'system'>(() => {
    try { return (localStorage.getItem('__USER_TYPE__') as any) || 'auto'; } catch { return 'auto'; }
  });
  useEffect(() => { try { localStorage.setItem('__USER_TYPE__', userType); } catch {} }, [userType]);

  // 窗口大小变化监听器，用于触发重新渲染
  const [windowSize, setWindowSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  
  useEffect(() => {
    let timeoutId: NodeJS.Timeout;
    
    const handleResize = () => {
      // 防抖处理，避免过于频繁的重新渲染
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        setWindowSize({ width: window.innerWidth, height: window.innerHeight });
      }, 100);
    };
    
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      clearTimeout(timeoutId);
    };
  }, []);

  // 带滚动位置保持的选择更新函数
  const setSelectedRowKeysWithScrollPreserve = useCallback((newValue: React.Key[] | ((prev: React.Key[]) => React.Key[])) => {
    if (viewMode === 'group' && scrollContainerRef.current) {
      // 保存当前滚动位置
      const currentScrollTop = scrollContainerRef.current.scrollTop;
      savedScrollPosition.current = currentScrollTop;
      
      // 更新选择状态
      setSelectedRowKeysState(newValue);
      
      // 立即尝试恢复（在状态更新后）
      requestAnimationFrame(() => {
        if (scrollContainerRef.current && savedScrollPosition.current > 0) {
          isRestoringScrollRef.current = true;
          scrollContainerRef.current.scrollTop = savedScrollPosition.current;
          setTimeout(() => { isRestoringScrollRef.current = false; }, 50);
        }
      });
      
      // 额外的延迟恢复，确保渲染完成
      setTimeout(() => {
        if (scrollContainerRef.current && savedScrollPosition.current > 0) {
          isRestoringScrollRef.current = true;
          scrollContainerRef.current.scrollTop = savedScrollPosition.current;
          setTimeout(() => { isRestoringScrollRef.current = false; }, 50);
        }
      }, 100);
    } else {
      setSelectedRowKeysState(newValue);
    }
  }, [viewMode]);

  // 创建代理的setSelectedRowKeys，所有原始调用都将使用滚动位置保持
  const setSelectedRowKeys = setSelectedRowKeysWithScrollPreserve;
  const selectedRowKeys = selectedRowKeysState;
  const hasSelection = selectedRowKeys.length > 0;

  // 监听selectedRowKeys变化，在分组模式下保持滚动位置
  useEffect(() => {
    if (viewMode === 'group' && scrollContainerRef.current && savedScrollPosition.current > 0) {
      // 延迟恢复滚动位置，确保组件重新渲染完成
      setTimeout(() => {
        if (scrollContainerRef.current) {
          isRestoringScrollRef.current = true;
          scrollContainerRef.current.scrollTop = savedScrollPosition.current;
          setTimeout(() => { isRestoringScrollRef.current = false; }, 50);
        }
      }, 10);
    }
    
    // 强制更新虚拟列表的选择状态显示，但不重新渲染整个列表
    if (viewMode === 'group') {
      // 触发虚拟列表的选择状态更新，但不重新计算布局
      setTimeout(() => {
        // 这里可以添加一个轻微的DOM更新来刷新选择状态
        const list = scrollContainerRef.current;
        if (list) {
          // 触发一个微小的重新渲染以更新复选框状态
          list.style.pointerEvents = 'none';
          requestAnimationFrame(() => {
            if (list) list.style.pointerEvents = '';
          });
        }
      }, 5);
    }
  }, [selectedRowKeys, viewMode]);


  useEffect(() => { try { storageSetViewMode('group'); } catch {} }, []);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try { return getGroupCollapse(); } catch { return {}; }
  });
  function saveCollapse(next: Record<string, boolean>) {
    setCollapsed(next);
    try { setGroupCollapse(next); } catch {}
  }
  const { readGroups, writeGroups, groupList, groupSet, getAccountTags, isAccountInNamedGroup } =
    useGroupManager(metaMap, { storageKey: GROUP_TAG_STORAGE_KEY });

  // 分组索引与渲染数据在 filteredData 定义后再声明（见下）

  const { data, isLoading, mutate } = useDBSWR<'Account', 'getAllAccounts'>(['Account.getAllAccounts']);
  const { data: settings, mutate: mutateSettings } = useDBSWR<'Settings', 'getSettings'>(['Settings.getSettings']);
  useEffect(() => {
    const handler = ((_: Event) => { mutateSettings(); }) as EventListener;
    window.addEventListener('APP_SETTINGS_UPDATED', handler);
    return () => {
      window.removeEventListener('APP_SETTINGS_UPDATED', handler);
    };
  }, [mutateSettings]);

  const allIds = useMemo(() => (data || []).map((a: AccountData) => a.id), [data]);

  const handleRefresh = async <T extends Record<number, boolean | Meta>,>(
    setFunc: React.Dispatch<React.SetStateAction<T | {}>>,
    type: 'getBrowserOpenStates' | 'getAccountMeta') => {
    if (!allIds.length) {
      setFunc((prevState) => {
        // 如果原来有东西，现在没有了，就更新，如果之前就没有就不更新
        if (Object.keys(prevState).length) {
          return {}
        } else {
          return prevState;
        }
      });
    } else {
      try {
        const states: Record<number, boolean> | Record<number, AccountMeta> = await IPC.send(type, allIds);
        setFunc((prevState) => {
          // 如果不相同再更新，返回结果可能是state或者meta
          if (!isEqual(prevState, states)) {
            return states;
          } else {
            return prevState;
          }
        });
      } catch (error) {
        appMessage.error(error.message || String(error));
      }
    }
  }

  // 拉取各种状态
  const refreshOpenStates = async () => {
    await handleRefresh(setOpenMap, 'getBrowserOpenStates');
  };

  const refreshMeta = async () => {
    await handleRefresh(setMetaMap, 'getAccountMeta');
  };

  useEffect(() => {
    refreshOpenStates(); refreshMeta();
    const t1 = setInterval(() => {
      // 只有在没有编辑备注时才刷新
      if (!isAnyNoteEditingRef.current) {
        refreshOpenStates();
      }
    }, 5000);
    return () => { clearInterval(t1); };
  }, [allIds]);

  useEffect(() => {
    const remover = IPC.on('accountDataChange', () => {
      mutate();
      setTimeout(() => {
        refreshOpenStates();
        refreshMeta();
      }, 600);
    });
    return () => remover();
  }, [allIds]);

  // 创建一个不刷新状态的版本，用于在分组模式下保持状态
  const silentRefreshOpenStates = async () => {
    // 如果正在编辑备注，暂停刷新
    if (isAnyNoteEditingRef.current) return;
    
    if (viewMode === 'group') {
      // 在分组模式下，只更新状态但不强制重新渲染
      try {
        const states: Record<number, boolean> = await IPC.send('getBrowserOpenStates', allIds);
        setOpenMap(prev => {
          // 只更新真的有变化的状态
          const hasChanges = !isEqual(prev, states);
          return hasChanges ? states : prev;
        });
      } catch (error) {
        // 静默处理错误，不影响用户体验
        console.warn('Silent refresh failed:', error);
      }
    } else {
      await refreshOpenStates();
    }
  };

  const silentRefreshMeta = async () => {
    // 如果正在编辑备注或操作菜单展开，暂停刷新
    if (isAnyNoteEditingRef.current || isActionsMenuOpenRef.current) return;
    
    if (viewMode === 'group') {
      try {
        const meta: Record<number, AccountMeta> = await IPC.send('getAccountMeta', allIds);
        setMetaMap(prev => {
          const hasChanges = !isEqual(prev, meta);
          return hasChanges ? meta : prev;
        });
      } catch (error) {
        console.warn('Silent meta refresh failed:', error);
      }
    } else {
      await refreshMeta();
    }
  };


  // 搜索过滤（不包含排序，避免编辑标签时重新排序）
  const prevDataRef = useRef<AccountData[]>();
  const filteredData = useMemo(() => {
    let newData: AccountData[] = [];
    if (!data) {
      newData = [];
    } else if (!searchText.trim()) {
      newData = data;
    } else {
      const kw = searchText.toLowerCase();
      newData = (data as AccountData[]).filter((a) =>
        a.email.toLowerCase().includes(kw) ||
        a.status.toLowerCase().includes(kw as any) ||
        (a.logs || '').toLowerCase().includes(kw) ||
        (metaMap[a.id]?.note || '').toLowerCase().includes(kw) ||
        (metaMap[a.id]?.tags || []).join(',').toLowerCase().includes(kw)
      );
    }

    // 叠加标签筛选
    if (tagFilter.length) {
      newData = newData.filter((acc: any) => {
        const safe = stripOrdTags(metaMap[acc.id]?.tags || []);
        return tagMode === 'all' ? tagFilter.every(x => safe.includes(x)) : tagFilter.some(x => safe.includes(x));
      });
    }

    if (isEqual(prevDataRef.current, newData)) {
      return prevDataRef.current;
    } else {
      prevDataRef.current = newData;
      return newData;
    }
  }, [data, searchText, metaMap, tagFilter, tagMode]);

  // 排序后的数据（使用独立的排序状态，完全避免编辑标签时重新排序）
  const sortedData = useMemo(() => {
    const arr = (filteredData || []).slice();
    arr.sort((a, b) => {
      const orderA = sortOrder[a.id] ?? Number.POSITIVE_INFINITY;
      const orderB = sortOrder[b.id] ?? Number.POSITIVE_INFINITY;
      if (orderA !== orderB) return orderA - orderB;
      return a.id - b.id;
    });
    return arr;
  }, [filteredData, sortOrder]);

  const getGroupMemberIds = useCallback(
    (groupName: string, base: AccountData[] = sortedData) => {
      if (!base?.length) return [];
      if (groupName === '全部') {
        return base.map((acc) => acc.id);
      }
      return base.filter((acc) => isAccountInNamedGroup(acc.id, groupName)).map((acc) => acc.id);
    },
    [sortedData, isAccountInNamedGroup],
  );

  const getGroupMemberCount = useCallback(
    (groupName: string, base: AccountData[] = sortedData) => getGroupMemberIds(groupName, base).length,
    [getGroupMemberIds],
  );

  const updateSelectionByGroup = useCallback(
    (groupName: string, updater: (groupIds: number[], current: number[]) => number[]) => {
      const groupIds = getGroupMemberIds(groupName);
      setSelectedRowKeys((prev) => {
        const current = prev.map(Number);
        const next = updater(groupIds, current);
        return Array.from(new Set(next)).map((id) => id as React.Key);
      });
    },
    [getGroupMemberIds, setSelectedRowKeys],
  );

  // 标签候选集合
  const allTags = useMemo(() => {
    const set = new Set<string>();
    Object.values(metaMap || {}).forEach((m: any) => stripOrdTags(m?.tags || []).forEach(t => set.add(t)));
    return Array.from(set).sort();
  }, [metaMap]);

  // —— 分组索引与渲染（依赖 filteredData 与 metaMap），放在 filteredData 定义之后 ——
  const groupedIndex = useMemo(() => {
    const byGroup: Record<string, number[]> = {};
    const tagCache = new Map<number, Set<string>>();
    const tagsOf = (id: number) => {
      let cached = tagCache.get(id);
      if (!cached) {
        cached = new Set(getAccountTags(id));
        tagCache.set(id, cached);
      }
      return cached;
    };

    const base = sortedData;
    for (const name of groupList) {
      byGroup[name] = [];
    }

    const assigned = new Set<number>();
    for (const acc of base) {
      const tagSet = tagsOf(acc.id);
      let matched = false;
      for (const groupName of groupList) {
        if (tagSet.has(groupName)) {
          byGroup[groupName].push(acc.id);
          matched = true;
        }
      }
      if (matched) {
        assigned.add(acc.id);
      }
    }

    const rest: number[] = base.filter((acc) => !assigned.has(acc.id)).map((acc) => acc.id);

    return { byGroup, rest, baseMap: Object.fromEntries(base.map((a: any) => [a.id, a])) as Record<number, any> };
  }, [sortedData, groupList, getAccountTags]);

  const groupedRows = useMemo(() => {
    const out: any[] = [];
    for (const name of groupList) {
      const ids = groupedIndex.byGroup[name] || [];
      const isCol = !!collapsed[name];
      out.push({ __group: true, key: `grp:${name}`, name, count: ids.length, collapsed: isCol });
      if (!isCol) out.push(...ids.map((id) => ({ ...(groupedIndex.baseMap[id] || { id }), __rowKey: `${id}#${name}` })));
    }
    const restName = '未分组';
    const restIds = groupedIndex.rest || [];
    const restCol = !!collapsed[restName];
    out.push({ __group: true, key: `grp:${restName}`, name: restName, count: restIds.length, collapsed: restCol });
    if (!restCol) out.push(...restIds.map((id) => ({ ...(groupedIndex.baseMap[id] || { id }), __rowKey: `${id}#${restName}` })));
    return out;
  }, [groupedIndex, collapsed, openMap, groupList]);

  // 左右分栏分组模式：使用稳定的状态管理
  const GroupSplitLayout = React.useMemo<React.FC<{ candidateBk: string[]; candidateGrp: string[]; defaultPageSize?: number }>>(() => {
    return function GroupSplitLayoutInner({ candidateBk, candidateGrp, defaultPageSize }: { candidateBk: string[]; candidateGrp: string[]; defaultPageSize?: number }) {
      const containerRef = scrollContainerRef;
      const [selectedGroup, setSelectedGroup] = useState<string>(() => {
        // 从localStorage读取上次选择的分组，默认为'全部'
        return localStorage.getItem('selectedGroup') || '全部';
      });
      const [currentPage, setCurrentPage] = useState(() => {
        // 从localStorage读取上次的页码，默认为0
        try {
          const saved = localStorage.getItem('__CURRENT_PAGE__');
          return saved ? parseInt(saved, 10) : 0;
        } catch {
          return 0;
        }
      });
      
      // 保存页码到localStorage
      useEffect(() => {
        try {
          localStorage.setItem('__CURRENT_PAGE__', currentPage.toString());
        } catch {}
      }, [currentPage]);
      
      const computedDefaultPageSize = useMemo(() => {
        const fromSettings = Number(defaultPageSize);
        const fallback = 45;
        if (!Number.isFinite(fromSettings) || fromSettings <= 0) return fallback;
        return Math.min(Math.max(1, Math.floor(fromSettings)), MAX_PAGE_SIZE);
      }, [defaultPageSize]);
      const readStoredPageSize = () => {
        try {
          const raw = localStorage.getItem(PAGE_SIZE_STORAGE_KEY);
          if (!raw) return null;
          const parsed = parseInt(raw, 10);
          if (!Number.isFinite(parsed) || parsed <= 0) return null;
          return Math.min(Math.max(1, parsed), MAX_PAGE_SIZE);
        } catch {
          return null;
        }
      };
      const [pageSize, setPageSize] = useState(() => {
        const stored = readStoredPageSize();
        return stored ?? computedDefaultPageSize;
      });
      const [isPageSizeCustomized, setIsPageSizeCustomized] = useState(() => {
        const stored = readStoredPageSize();
        return stored != null && stored !== computedDefaultPageSize;
      });
      const [customPageSize, setCustomPageSize] = useState<number | null>(null);
      useEffect(() => {
        if (isPageSizeCustomized) return;
        setPageSize((prev) => {
          if (prev === computedDefaultPageSize) {
            return prev;
          }
          setCurrentPage(0);
          return computedDefaultPageSize;
        });
      }, [computedDefaultPageSize, isPageSizeCustomized]);
      useEffect(() => {
        if (isPageSizeCustomized) {
          try { localStorage.setItem(PAGE_SIZE_STORAGE_KEY, pageSize.toString()); } catch {}
        } else {
          try { localStorage.removeItem(PAGE_SIZE_STORAGE_KEY); } catch {}
        }
      }, [pageSize, isPageSizeCustomized]);
      useEffect(() => {
        if (!isPageSizeCustomized) return;
        if (pageSize === computedDefaultPageSize) {
          setIsPageSizeCustomized(false);
        }
      }, [isPageSizeCustomized, pageSize, computedDefaultPageSize]);

      const pageSizeOptions = useMemo(() => {
        const set = new Set<number>(DEFAULT_PAGE_SIZES);
        set.add(pageSize);
        return Array.from(set)
          .sort((a, b) => a - b)
          .map((value) => ({ label: `${value}条`, value }));
      }, [pageSize]);
      const applyCustomPageSize = useCallback(() => {
        if (customPageSize == null || Number.isNaN(customPageSize)) {
          appMessage.warning('请输入自定义条数');
          return;
        }
        const sanitized = Math.floor(customPageSize);
        if (sanitized <= 0) {
          appMessage.warning('请输入大于 0 的条数');
          return;
        }
        const limited = Math.min(sanitized, MAX_PAGE_SIZE);
        if (limited !== sanitized) {
          appMessage.info(`每页最多支持 ${MAX_PAGE_SIZE} 条，已自动调整至 ${limited} 条`);
        }
        setPageSize(limited);
        setIsPageSizeCustomized(limited !== computedDefaultPageSize);
        setCurrentPage(0);
        setCustomPageSize(null);
      }, [customPageSize, appMessage, setCurrentPage, computedDefaultPageSize]);
      const handleCustomPageKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          applyCustomPageSize();
        }
      }, [applyCustomPageSize]);
      const [sysProfiles, setSysProfiles] = useState<Array<{ directory: string; name?: string; gaiaName?: string; userName?: string; avatarUrl?: string; email?: string }>>([]);
      const [sysSelected, setSysSelected] = useState<Record<string, boolean>>({});
      const [sysStates, setSysStates] = useState<Record<string, boolean>>({});
      const [sysMeta, setSysMeta] = useState<Record<string, { tags: string[]; note: string }>>({});
      const [sysEditing, setSysEditing] = useState<{ directory: string; tags: string; note: string } | null>(null);
      // 系统用户批量标签编辑状态（放在作用域内）
      const [sysBatchOpen, setSysBatchOpen] = useState(false);
      const [sysBatchAdd, setSysBatchAdd] = useState<string[]>([]);
      const [sysBatchDelMode, setSysBatchDelMode] = useState(false);
      const [sysBatchRmPick, setSysBatchRmPick] = useState<string[]>([]);
      
      // 分组管理状态
      const [groupModalVisible, setGroupModalVisible] = useState(false);
      const [groupModalType, setGroupModalType] = useState<'create' | 'rename' | 'defaultUrl'>('create');
      const [groupModalValue, setGroupModalValue] = useState('');
      const [currentGroupName, setCurrentGroupName] = useState('');
      const [forceRefresh, setForceRefresh] = useState(0);
      const [quickGroupModalVisible, setQuickGroupModalVisible] = useState(false);
      const [quickGroupName, setQuickGroupName] = useState('');
      const [quickGroups, setQuickGroups] = useState<string[]>([]);
      const [quickDetailMap, setQuickDetailMap] = useState<Record<string, string>>({});
      useEffect(() => {
        if (!quickGroupModalVisible) return;
        const groups = readGroups();
        try {
          setQuickGroups(groups);
          const raw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
          const detail = raw ? JSON.parse(raw) : {};
          setQuickDetailMap(detail || {});
        } catch {
          setQuickGroups(groups);
          setQuickDetailMap({});
        }
      }, [quickGroupModalVisible, forceRefresh]);
      // 左侧大类折叠：自动/系统
      const [collapseAuto, setCollapseAuto] = useState<boolean>(() => {
        try { return localStorage.getItem('__COL_AUTO__') === '1'; } catch { return false; }
      });
      const [collapseSystem, setCollapseSystem] = useState<boolean>(() => {
        try { return localStorage.getItem('__COL_SYS__') === '1'; } catch { return false; }
      });
      const toggleCollapseAuto = useCallback(() => {
        setCollapseAuto(prev => { const n = !prev; try { localStorage.setItem('__COL_AUTO__', n ? '1' : '0'); } catch {} return n; });
      }, []);
      const toggleCollapseSystem = useCallback(() => {
        setCollapseSystem(prev => { const n = !prev; try { localStorage.setItem('__COL_SYS__', n ? '1' : '0'); } catch {} return n; });
      }, []);
      // 仅保留大分类折叠（不折叠整列）
      
      // 分组拖动排序处理函数
      const handleGroupDragEnd = useCallback((result: any) => {
        const { destination, source } = result;
        
        // 没有拖拽到有效位置或拖拽到相同位置
        if (!destination || destination.index === source.index) return;
        
        // 获取当前分组列表（排除'全部'和'未分组'）
        const newGroups = [...groupList];
        
        // 调整索引：allGroups中'全部'在索引0，所以自定义分组的索引需要减1
        const adjustedSourceIndex = source.index - 1;
        const adjustedDestinationIndex = destination.index - 1;
        
        // 确保索引在有效范围内
        if (adjustedSourceIndex < 0 || adjustedSourceIndex >= newGroups.length ||
            adjustedDestinationIndex < 0 || adjustedDestinationIndex >= newGroups.length) {
          return;
        }
        
        const [draggedGroup] = newGroups.splice(adjustedSourceIndex, 1);
        newGroups.splice(adjustedDestinationIndex, 0, draggedGroup);
        
        // 更新分组顺序
        writeGroups(newGroups);
        
        // 强制刷新状态
        setForceRefresh(prev => prev + 1);
        
        appMessage.success('分组顺序已更新');
      }, [groupList]);
      
      // 稳定的分组切换函数
      const handleGroupChange = useCallback((group: string) => {
        // 支持大类+分组形式：auto#分组名 / system#分组名
        let nextType: 'auto'|'system' = userType;
        let pureGroup = group;
        if (group.includes('#')) {
          const [cat, name] = group.split('#');
          if (cat === 'auto' || cat === 'system') {
            nextType = cat as any;
            pureGroup = name;
          }
        }
        // 同步更新，先更新类别，再更新分组，然后强制刷新相关状态
        setUserType(nextType);
        setSelectedGroup(pureGroup);
        localStorage.setItem('selectedGroup', pureGroup);
        localStorage.setItem('__USER_TYPE__', nextType);
        
        // 只有在真正切换分组时才重置页码
        if (userType !== nextType || selectedGroup !== pureGroup) {
          setCurrentPage(0);
        }
        
        // 如果设置了默认链接，自动打开 - 使用与设置页面相同的格式
        let defaultUrl = '';
        if (pureGroup !== '全部' && pureGroup !== '未分组' && pureGroup !== '系统用户') {
          // 从设置页面格式读取
          const detailRaw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
          if (detailRaw) {
            try {
              const detail: Record<string, string> = JSON.parse(detailRaw);
              defaultUrl = detail[pureGroup] || '';
            } catch (e) {
              console.warn('解析__GROUP_TAGS_DETAIL__失败:', e);
            }
          }
          
          // 如果设置页面格式没有找到，尝试旧格式
          if (!defaultUrl) {
            defaultUrl = localStorage.getItem(`group_default_url_${pureGroup}`) || '';
          }
        }
        
        if (defaultUrl && defaultUrl.trim() && nextType === 'auto') {
          // 延迟执行，确保状态更新完成
          setTimeout(() => {
            const filteredData =
              pureGroup === '全部'
                ? sortedData || []
                : (sortedData || []).filter((item) => isAccountInNamedGroup(item.id, pureGroup));
            
            if (filteredData.length > 0) {
              // 找到第一个匹配的账号并打开
              const firstAccount = filteredData[0];
              if (firstAccount && (firstAccount as any).link) {
                window.open((firstAccount as any).link, '_blank');
              }
            }
          }, 100);
        }
        // 触发状态刷新，确保系统用户侧即时更新
        setForceRefresh(v => v + 1);
      }, [sortedData, metaMap]);
      
      // 分组管理处理函数
      const handleGroupAction = useCallback((action: 'create' | 'rename' | 'defaultUrl', groupName?: string) => {
        setGroupModalType(action);
        setCurrentGroupName(groupName || '');
        
        if (action === 'create') {
          setGroupModalValue('');
        } else if (action === 'rename') {
          setGroupModalValue(groupName || '');
        } else if (action === 'defaultUrl') {
          // 优先从设置页面格式读取
          let currentUrl = '';
          const detailRaw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
          if (detailRaw) {
            try {
              const detail: Record<string, string> = JSON.parse(detailRaw);
              currentUrl = detail[groupName || ''] || '';
            } catch (e) {
              console.warn('解析__GROUP_TAGS_DETAIL__失败:', e);
            }
          }
          
          // 如果设置页面格式没有找到，尝试旧格式
          if (!currentUrl) {
            currentUrl = localStorage.getItem(`group_default_url_${groupName}`) || '';
          }
          
          setGroupModalValue(currentUrl);
        }
        
        setGroupModalVisible(true);
      }, []);
      
      const handleGroupModalOk = useCallback(async () => {
        if (!groupModalValue.trim()) {
          appMessage.warning('请输入有效内容');
          return;
        }
        
        if (groupModalType === 'create') {
          const groups = [...groupList];
          if (groups.includes(groupModalValue.trim())) {
            appMessage.warning('分组已存在！');
            return;
          }
          groups.push(groupModalValue.trim());
          writeGroups(groups);
          // 移除不必要的状态更新，避免重新渲染
          appMessage.success('分组创建成功');
        } else if (groupModalType === 'rename') {
          const groups = [...groupList];
          const index = groups.indexOf(currentGroupName);
          if (index !== -1) {
            const oldGroupName = currentGroupName;
            const newGroupName = groupModalValue.trim();
            
            // 检查新分组名是否已存在
            if (groups.includes(newGroupName) && newGroupName !== oldGroupName) {
              appMessage.warning('分组名称已存在！');
              return;
            }
            
            // 更新分组列表
            groups[index] = newGroupName;
            writeGroups(groups);
            
            // 更新默认链接的localStorage键名 - 与设置页面保持同步
            // 首先尝试从设置页面的格式读取
            const detailRaw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
            let detail: Record<string, string> = {};
            if (detailRaw) {
              try {
                detail = JSON.parse(detailRaw);
              } catch (e) {
                console.warn('解析__GROUP_TAGS_DETAIL__失败:', e);
              }
            }
            
            // 检查设置页面格式的URL
            const oldUrlFromDetail = detail[oldGroupName];
            if (oldUrlFromDetail) {
              // 更新设置页面格式的URL
              detail[newGroupName] = oldUrlFromDetail;
              delete detail[oldGroupName];
              localStorage.setItem('__GROUP_TAGS_DETAIL__', JSON.stringify(detail));
              console.log(`默认链接已迁移(设置页面格式): ${oldGroupName} -> ${newGroupName}: ${oldUrlFromDetail}`);
            } else {
              // 兼容旧格式
              const oldDefaultUrl = localStorage.getItem(`group_default_url_${oldGroupName}`);
              if (oldDefaultUrl) {
                // 同时更新两种格式
                localStorage.setItem(`group_default_url_${newGroupName}`, oldDefaultUrl);
                localStorage.removeItem(`group_default_url_${oldGroupName}`);
                
                // 也更新设置页面的格式
                detail[newGroupName] = oldDefaultUrl;
                localStorage.setItem('__GROUP_TAGS_DETAIL__', JSON.stringify(detail));
                console.log(`默认链接已迁移(兼容格式): ${oldGroupName} -> ${newGroupName}: ${oldDefaultUrl}`);
              }
            }
            
            // 更新所有账号的标签，将旧分组名替换为新分组名
            const updatePromises = Object.keys(metaMap).map(async (idStr) => {
              const id = parseInt(idStr);
              const meta = metaMap[id];
              if (meta && meta.tags) {
                const oldTags = meta.tags;
                const newTags = oldTags.map(tag => 
                  tag === oldGroupName ? newGroupName : tag
                );
                
                // 只有当标签发生变化时才更新
                if (JSON.stringify(oldTags) !== JSON.stringify(newTags)) {
                  try {
                    await IPC.send('setAccountMeta', { id, tags: newTags });
                    return { id, newTags };
                  } catch (error) {
                    console.error(`更新账号 ${id} 标签失败:`, error);
                    return null;
                  }
                }
              }
              return null;
            });
            
            // 等待所有更新完成
            const results = await Promise.all(updatePromises);
            const updatedIds = results.filter(r => r !== null).map(r => r.id);
            
            // 更新本地状态
            setMetaMap((prev) => {
              const next = { ...prev };
              updatedIds.forEach(id => {
                const result = results.find(r => r && r.id === id);
                if (result) {
                  next[id] = { ...next[id], tags: result.newTags };
                }
              });
              return next;
            });
            
            // 更新选中的分组
            if (selectedGroup === currentGroupName) {
              setSelectedGroup(newGroupName);
              // 同时更新localStorage中的选中分组
              localStorage.setItem('selectedGroup', newGroupName);
            }
            
            // 优化：减少强制刷新，只在必要时刷新一次
            setForceRefresh(prev => prev + 1);
            
            appMessage.success(`分组重命名成功，已更新 ${updatedIds.length} 个账号的标签`);
          }
        } else if (groupModalType === 'defaultUrl') {
          // 使用与设置页面相同的存储格式
          const detailRaw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
          let detail: Record<string, string> = {};
          if (detailRaw) {
            try {
              detail = JSON.parse(detailRaw);
            } catch (e) {
              console.warn('解析__GROUP_TAGS_DETAIL__失败:', e);
            }
          }
          
          // 更新设置页面格式
          detail[currentGroupName] = groupModalValue.trim();
          localStorage.setItem('__GROUP_TAGS_DETAIL__', JSON.stringify(detail));
          
          // 同时更新旧格式以保持兼容性
          localStorage.setItem(`group_default_url_${currentGroupName}`, groupModalValue.trim());
          
          appMessage.success('默认链接设置成功');
        }
        
        setGroupModalVisible(false);
        setGroupModalValue('');
      }, [groupModalType, groupModalValue, currentGroupName, selectedGroup, setMetaMap]);
      
      // 仅显示有成员的分组（保留“全部”“未分组”）
      const autoGroupsUsed = useMemo(() => {
        const counts: Record<string, number> = {};
        (sortedData || []).forEach((item) => {
          getAccountTags(item.id).forEach((tag) => {
            if (groupSet.has(tag)) {
              counts[tag] = (counts[tag] || 0) + 1;
            }
          });
        });
        return groupList.filter((g) => (counts[g] || 0) > 0);
      }, [sortedData, getAccountTags, groupList, groupSet, forceRefresh]);

      const sysGroupsUsed = useMemo(() => {
        const counts: Record<string, number> = {};
        (sysProfiles || []).forEach((profile) => {
          const tags = (sysMeta[profile.directory]?.tags || []).filter((tag) => !isHiddenOrdTag(tag));
          tags.forEach((tag) => {
            if (groupSet.has(tag)) {
              counts[tag] = (counts[tag] || 0) + 1;
            }
          });
        });
        return groupList.filter((g) => (counts[g] || 0) > 0);
      }, [sysProfiles, sysMeta, groupList, groupSet, forceRefresh]);
      
      // 根据选中的分组过滤数据
      const filteredData = useMemo(() => {
        if (selectedGroup === '系统用户') {
          // 系统用户不参与账号过滤，由右侧面板单独渲染
          return [] as any[];
        }
        if (selectedGroup === '全部') {
          return sortedData || [];
        }
        return (sortedData || []).filter((item) => isAccountInNamedGroup(item.id, selectedGroup));
      }, [selectedGroup, sortedData, isAccountInNamedGroup]);
      
      // 计算总页数
      const totalPages = Math.ceil(filteredData.length / pageSize);
      
      // 当总页数变化时，调整当前页码
      useEffect(() => {
        if (userType === 'system') return;
        if (totalPages > 0 && currentPage >= totalPages) {
          setCurrentPage(totalPages - 1);
        }
      }, [userType, totalPages, currentPage]);
      
      // 当页面大小变化时，调整当前页码
      useEffect(() => {
        if (userType === 'system') return;
        if (totalPages > 0 && currentPage >= totalPages) {
          setCurrentPage(totalPages - 1);
        }
      }, [userType, pageSize, totalPages, currentPage]);
      
      // 获取当前页数据
      const currentPageData = useMemo(() => {
        const start = currentPage * pageSize;
        const end = start + pageSize;
        return filteredData.slice(start, end);
      }, [filteredData, currentPage, pageSize]);
      
      
      // 滚动位置保持
      useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        
        const onScroll = () => {
          savedScrollPosition.current = el.scrollTop || 0;
        };
        
        el.addEventListener('scroll', onScroll, { passive: true } as any);
        
        return () => { 
          el.removeEventListener('scroll', onScroll); 
        };
      }, [groupModalType, groupModalValue, appMessage, groupList, currentGroupName, writeGroups]);

      // 系统用户数据加载与状态轮询
      useEffect(() => {
        let mounted = true;
        (async () => {
          try {
            const list = await IPC.send('getSystemChromeProfiles');
            if (!mounted) return;
            const arr = Array.isArray(list) ? list : [];
            setSysProfiles(arr);
            const dirs = arr.map((x) => x.directory);
            try {
              const meta = await IPC.send('getSystemProfileMeta', dirs);
              if (mounted) setSysMeta(meta || {});
            } catch {}
            try {
              const st = await IPC.send('getSystemProfileOpenStates', dirs);
              if (mounted) setSysStates(st || {});
            } catch {}
          } catch {
            if (mounted) { setSysProfiles([]); setSysMeta({}); setSysStates({}); }
          }
        })();
        return () => { mounted = false; };
      }, []);

      useEffect(() => {
        if (!sysProfiles.length) return;
        const dirs = sysProfiles.map(p => p.directory);
        const timer = setInterval(async () => {
          // 只有在没有编辑备注时才刷新
          if (!isAnyNoteEditingRef.current) {
            try {
              const st = await IPC.send('getSystemProfileOpenStates', dirs);
              setSysStates(st || {});
            } catch {}
          }
        }, 2000);
        const onSysMetaUpdated = async (e: any) => {
          try {
            const dir = e?.detail?.directory;
            if (dir) {
              const m = await IPC.send('getSystemProfileMeta', [dir]);
              setSysMeta((prev) => ({ ...prev, ...(m || {}) }));
            } else {
              const m = await IPC.send('getSystemProfileMeta', dirs);
              setSysMeta((prev) => ({ ...prev, ...(m || {}) }));
            }
          } catch {}
        };
        window.addEventListener('SYS_META_UPDATED', onSysMetaUpdated as any);
        return () => clearInterval(timer);
      }, [sysProfiles]);

      const isSysGroup = userType === 'system';

      // 系统用户按分组过滤
      const sysFiltered = useMemo(() => {
        if (userType !== 'system') return sysProfiles;
        if (selectedGroup === '全部') return sysProfiles;
        if (selectedGroup === '未分组') {
          return (sysProfiles || []).filter((profile) => {
            const tags = (sysMeta[profile.directory]?.tags || []).filter((tag) => !isHiddenOrdTag(tag));
            return !tags.some((tag) => groupSet.has(tag));
          });
        }
        return (sysProfiles || []).filter((profile) => {
          const tags = (sysMeta[profile.directory]?.tags || []).filter((tag) => !isHiddenOrdTag(tag));
          return tags.includes(selectedGroup);
        });
      }, [userType, selectedGroup, sysProfiles, sysMeta, groupSet]);
      const sysTotal = sysFiltered.length;
      const sysTotalPages = Math.ceil(sysTotal / pageSize) || 1;
      const sysCurrentPageData = React.useMemo(() => {
        const start = currentPage * pageSize;
        const end = start + pageSize;
        return sysFiltered.slice(start, end);
      }, [sysFiltered, currentPage, pageSize]);
      useEffect(() => {
        if (!isSysGroup) return;
        const last = Math.max(0, sysTotalPages - 1);
        if (currentPage > last) {
          setCurrentPage(last);
        }
      }, [isSysGroup, sysTotalPages, currentPage]);

      // 恢复滚动位置
      useEffect(() => {
        const el = containerRef.current;
        if (el && savedScrollPosition.current > 0) {
          isRestoringScrollRef.current = true;
          el.scrollTop = savedScrollPosition.current;
          setTimeout(() => { isRestoringScrollRef.current = false; }, 50);
        }
      }, [groupedRows]);

      const onHeaderDrop = useCallback((from: string, to: string) => {
        if (!from || !to || from === to) return;
        const arr = [...groupList];
        const iFrom = arr.indexOf(from);
        const iTo = arr.indexOf(to);
        if (iFrom === -1 || iTo === -1) return;
        arr.splice(iFrom, 1);
        arr.splice(iTo, 0, from);
        writeGroups(arr);
        setMetaMap((prev) => ({ ...prev }));
      }, [groupList, writeGroups]);

      const onToggleSelect = useCallback((id: number, checked: boolean) => {
        // 简单直接的状态更新
        setSelectedRowKeys(prev => 
          checked ? (prev as number[]).concat(id) : (prev as number[]).filter(k => k !== id)
        );
      }, []);

      const onToggleCollapse = useCallback((name: string, isCol: boolean) => {
        const next = { ...collapsed, [name]: !isCol };
        saveCollapse(next);
      }, [collapsed]);

      // 完全独立的行组件，使用内部状态避免重新渲染
      const RowItem = React.memo(function RowItem({ item, index, height }: { item: any; index: number; height?: number }) {
        if (item.__group) {
          const name = item.name;
          const isCol = !!item.collapsed;
          return (
            <div
              key={item.key}
              style={{ 
                height: height || 42, 
                padding: 6, 
                background: '#f8f9ff', 
                borderTop: '1px solid #eaeaea', 
                borderBottom: '1px solid #eee', 
                display: 'flex', 
                alignItems: 'center', 
                justifyContent: 'space-between', 
                cursor: 'pointer',
                willChange: 'auto',
                contain: 'layout style'
              }}
              draggable
              onDragStart={(ev) => { try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', name); } catch {} }}
              onDragOver={(ev) => { try { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; } catch {} }}
              onDrop={(ev) => { try { const from = ev.dataTransfer.getData('text/plain'); onHeaderDrop(from, name); } catch {} }}
              onClick={() => onToggleCollapse(name, isCol)}
              className="group-header-click"
            >
              <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                {(isCol ? '▸' : '▾') + ' ' + name + '（' + item.count + '）' + (isCol ? ' 👊' : ' 🖐️')}
              </div>
              <Space onClick={(ev) => ev.stopPropagation()}>
                <Button
                  size="small"
                  onClick={() =>
                    updateSelectionByGroup(name, (ids, prev) => [...prev, ...ids])
                  }
                >
                  本组全选
                </Button>
                <Button
                  size="small"
                  onClick={() =>
                    updateSelectionByGroup(name, (ids, prev) => {
                      const current = new Set(prev);
                      const keep = prev.filter((id) => !ids.includes(id));
                      const toggleAdd = ids.filter((id) => !current.has(id));
                      return [...keep, ...toggleAdd];
                    })
                  }
                >
                  本组反选
                </Button>
                <Button
                  size="small"
                  onClick={() =>
                    updateSelectionByGroup(name, (ids, prev) =>
                      prev.filter((id) => !ids.includes(id)),
                    )
                  }
                >
                  清除选择
                </Button>
              </Space>
            </div>
          );
        }
        
        const recAny: any = item;
        const selected = selectedRowKeys.includes(recAny.id);
        const itemHeight = height || undefined; // use CSS variable for consistency
        
        return (
          <div 
            key={recAny.__rowKey || recAny.id} 
            className={isCompact ? 'app-row-compact' : 'app-row-regular'} 
            style={{ background: selected ? 'var(--row-selected-bg)' : 'white' }}
          >
            <div style={{ position: 'relative', width: '100%' }}>
              <div style={{ position: 'absolute', left: 2, top: '50%', transform: 'translateY(-50%)', zIndex: 10 }}>
                <Checkbox
                  checked={selected}
                  onChange={(e) => onToggleSelect(recAny.id, e.target.checked)}
                />
              </div>
              <div style={{ paddingLeft: 24 }}>
                {isCompact ? RenderRowCompact(recAny) : RenderRowCard(recAny)}
              </div>
            </div>
          </div>
        );
      }, (prev, next) => {
        if (prev.height !== next.height) return false;
        if (prev.item.__group !== next.item.__group) return false;
        if (prev.item.__group) {
          return prev.item.name === next.item.name && 
                 prev.item.count === next.item.count && 
                 prev.item.collapsed === next.item.collapsed;
        } else {
          // 对于行项目，检查ID、选中状态和元数据
          const prevId = prev.item.id;
          const nextId = next.item.id;
          const prevMeta = metaMap[prevId];
          const nextMeta = metaMap[nextId];
          return prevId === nextId && 
                 selectedRowKeys.includes(prevId) === selectedRowKeys.includes(nextId) &&
                 JSON.stringify(prevMeta) === JSON.stringify(nextMeta);
        }
      });

      // 左右分栏布局
      return (
        <div style={{ height: '100%', display: 'flex' }}>
          {/* 左侧分组列表 */}
          <div style={{ 
            width: 200, 
            borderRight: '1px solid #f0f0f0', 
            background: '#fafafa',
            display: 'flex',
            flexDirection: 'column'
          }}>
            <div style={{ 
              padding: '12px 16px', 
              borderBottom: '1px solid #e8e8e8',
              background: '#f0f0f0',
              fontWeight: 600,
              fontSize: '14px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center'
            }}>
              <span>分组列表</span>
              <Button 
                size="small" 
                type="primary"
                onClick={() => setQuickGroupModalVisible(true)}
              >
                + 新建
              </Button>
            </div>
            <div style={{ flex: 1, overflow: 'auto' }}>
              {/* 自动登录用户分段 */}
              <div className={"text-strong py-1s px-2s"} style={{ fontWeight: 700, cursor: 'pointer' }} onClick={toggleCollapseAuto}>
                {(collapseAuto ? '▸' : '▾')} 自动登录用户
              </div>
              <DragDropContext onDragEnd={handleGroupDragEnd}>
                <Droppable droppableId="group-list-auto">
                  {(provided, snapshot) => (
                    <div ref={provided.innerRef} {...provided.droppableProps} style={{ display: collapseAuto ? 'none' : 'block' }}>
                      {(['全部', ...autoGroupsUsed, '未分组']).map((group, index) => {
                const count = group === '全部'
                  ? (sortedData || []).length
                  : getGroupMemberCount(group);
                        const isDraggable = group !== '全部' && group !== '未分组';
                        const key = `auto#${group}`;
                        const itemBody = (
                          <div
                            className={(userType === 'auto' && selectedGroup === group) ? 'border-b bg-primary-weak' : 'border-b'}
                          >
                            <div
                              onClick={() => handleGroupChange(key)}
                              className={"flex items-center justify-between px-2s py-1s"}
                              style={{ cursor: 'pointer' }}
                            >
                              <div className={"flex items-center gap-base"}>
                                {isDraggable && <div style={{ cursor: 'grab', padding: '2px', fontSize: '14px', lineHeight: 1 }} className={"text-subtle"} title="拖拽排序">⋮⋮</div>}
                        <span>{group}</span>
                      </div>
                              <div className={"flex items-center gap-base"} onClick={(e) => e.stopPropagation()}>
                                <span style={{ padding: '2px 6px' }} className={(userType === 'auto' && selectedGroup === group) ? 'text-primary bg-primary-weak-strong' : 'text-subtle'}>
                                  <span className={"fs-12 radius-pill"}>{count}</span>
                                </span>
                                {group !== '全部' && group !== '未分组' && (
                          <Dropdown
                                    trigger={['click']}
                              menu={{
                                items: [
                                        { key: 'rename', label: '重命名分组', onClick: () => handleGroupAction('rename', group) },
                                        { key: 'defaultUrl', label: '设置默认链接', onClick: () => handleGroupAction('defaultUrl', group) },
                                        { key: 'delete', label: '删除分组', danger: true, onClick: () => {
                                      Modal.confirm({
                                        title: '确认删除',
                                        content: `确定要删除分组"${group}"吗？删除后，该分组下的所有账号将变为未分组状态。`,
                                        onOk: async () => {
                                          const groups = [...groupList];
                                          const index = groups.indexOf(group);
                                          if (index !== -1) {
                                            groups.splice(index, 1);
                                            writeGroups(groups);
                                            localStorage.removeItem(`group_default_url_${group}`);
                                            const updatePromises = Object.keys(metaMap).map(async (idStr) => {
                                              const id = parseInt(idStr);
                                              const meta = metaMap[id];
                                              if (meta && meta.tags) {
                                                const oldTags = meta.tags;
                                                    const newTags = oldTags.filter(t => t !== group);
                                                if (JSON.stringify(oldTags) !== JSON.stringify(newTags)) {
                                                      try { await IPC.send('setAccountMeta', { id, tags: newTags }); return { id, newTags }; } catch { return null; }
                                                }
                                              }
                                              return null;
                                            });
                                            const results = await Promise.all(updatePromises);
                                            const updatedIds = results.filter(r => r !== null).map(r => r.id);
                                            setMetaMap((prev) => {
                                                  const next = { ...prev } as any;
                                              updatedIds.forEach(id => {
                                                const result = results.find(r => r && r.id === id);
                                                    if (result) next[id] = { ...next[id], tags: result.newTags };
                                              });
                                              return next;
                                            });
                                                if (selectedGroup === group) setSelectedGroup('全部');
                                                setForceRefresh(v => v + 1);
                                                appMessage.success('分组删除成功');
                                              }
                                            }
                                          });
                                        } }
                                      ]
                                    }}
                                  >
                                    <Button size="small" type="text" className="btn-plain btn-char btn-compact">⋮</Button>
                                  </Dropdown>
                                )}
                              </div>
                            </div>
                            {/* 组项菜单：重命名/默认链接/删除 */}
                            
                          </div>
                        );
                        if (isDraggable) {
                          return (
                            <Draggable key={key} draggableId={key} index={index}>
                              {(provided2) => (
                                <div ref={provided2.innerRef} {...provided2.draggableProps} {...provided2.dragHandleProps} style={provided2.draggableProps.style as any}>
                                  {itemBody}
                                </div>
                              )}
                            </Draggable>
                          );
                        }
                        return <div key={key}>{itemBody}</div>;
                      })}
                      {provided.placeholder}
                    </div>
                  )}
                </Droppable>
              </DragDropContext>

              {/* 系统用户分段 */}
              <div className={"text-strong py-1s px-2s border-t-weak"} style={{ fontWeight: 700, cursor: 'pointer' }} onClick={toggleCollapseSystem}>
                {(collapseSystem ? '▸' : '▾')} 系统用户
              </div>
              <DragDropContext onDragEnd={(result: any) => {
                const { destination, source } = result;
                if (!destination || destination.index === source.index) return;
                const arr = [...groupList];
                const moved = arr.splice(source.index, 1);
                arr.splice(destination.index, 0, moved[0]);
                writeGroups(arr);
                setForceRefresh(v => v + 1);
              }}>
                <Droppable droppableId="group-list-system">
                  {(provided) => (
                    <div ref={provided.innerRef} {...provided.droppableProps} style={{ display: collapseSystem ? 'none' : 'block' }}>
                      {(['全部', ...sysGroupsUsed, '未分组']).map((group, index) => {
                  // 统计系统用户数量（基于标签）
                        const count = group === '全部'
                          ? (sysProfiles || []).length
                          : group === '未分组'
                            ? (sysProfiles || []).filter((p) => {
                                const tags = (sysMeta[p.directory]?.tags || []).filter(t => !isHiddenOrdTag(t));
                                return !tags.some((t) => groupSet.has(t));
                              }).length
                            : (sysProfiles || []).filter((p) => {
                                const tags = (sysMeta[p.directory]?.tags || []).filter(t => !isHiddenOrdTag(t));
                                return tags.includes(group);
                              }).length;
                        const key = `system#${group}`;
                        const isDraggable = group !== '全部' && group !== '未分组';
                        const body = (
                          <div key={key} style={{ borderBottom: '1px solid var(--color-border)' }} className={(userType === 'system' && selectedGroup === group) ? 'bg-primary-weak' : undefined}>
                            <div onClick={() => handleGroupChange(key)} style={{ padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                {isDraggable && <div style={{ cursor: 'grab', padding: '2px', fontSize: '14px', lineHeight: 1 }} className={"text-subtle"} title="拖拽排序">⋮⋮</div>}
                                <span>{group}</span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }} onClick={(e) => e.stopPropagation()}>
                                <span style={{ padding: '2px 6px' }} className={(userType === 'system' && selectedGroup === group) ? 'text-primary bg-primary-weak-strong' : 'text-subtle'}>
                                  <span className={"fs-12 radius-pill"}>{count}</span>
                                </span>
                                {group !== '全部' && group !== '未分组' && (
                                  <Dropdown
                                    trigger={['click']}
                                    menu={{
                                      items: [
                                        { key: 'rename', label: '重命名分组', onClick: () => handleGroupAction('rename', group) },
                                        { key: 'defaultUrl', label: '设置默认链接', onClick: () => handleGroupAction('defaultUrl', group) },
                                        { key: 'delete', label: '删除分组', danger: true, onClick: () => {
                                          Modal.confirm({
                                            title: '确认删除',
                                            content: `确定要删除分组"${group}"吗？删除后，该分组下的所有账号将变为未分组状态。`,
                                            onOk: async () => {
                                              const groups = [...groupList];
                                              const index = groups.indexOf(group);
                                              if (index !== -1) {
                                                groups.splice(index, 1);
                                                writeGroups(groups);
                                                localStorage.removeItem(`group_default_url_${group}`);
                                                const updatePromises = Object.keys(metaMap).map(async (idStr) => {
                                                  const id = parseInt(idStr);
                                                  const meta = metaMap[id];
                                                  if (meta && meta.tags) {
                                                    const oldTags = meta.tags;
                                                    const newTags = oldTags.filter(t => t !== group);
                                                    if (JSON.stringify(oldTags) !== JSON.stringify(newTags)) {
                                                      try { await IPC.send('setAccountMeta', { id, tags: newTags }); return { id, newTags }; } catch { return null; }
                                                    }
                                                  }
                                                  return null;
                                                });
                                                const results = await Promise.all(updatePromises);
                                                const updatedIds = results.filter(r => r !== null).map(r => r.id);
                                                setMetaMap((prev) => {
                                                  const next = { ...prev } as any;
                                                  updatedIds.forEach(id => {
                                                    const result = results.find(r => r && r.id === id);
                                                    if (result) next[id] = { ...next[id], tags: result.newTags };
                                                  });
                                                  return next;
                                                });
                                                if (selectedGroup === group) setSelectedGroup('全部');
                                                setForceRefresh(v => v + 1);
                                                appMessage.success('分组删除成功');
                                              }
                                            }
                                          });
                                        } }
                                      ]
                                    }}
                                  >
                                    <Button size="small" type="text" className="btn-plain btn-char btn-compact">⋮</Button>
                            </Dropdown>
                        )}
                      </div>
                    </div>
                  </div>
                );
                        return isDraggable ? (
                          <Draggable key={key} draggableId={key} index={index}>
                            {(p2) => (
                              <div ref={p2.innerRef} {...p2.draggableProps} {...p2.dragHandleProps} style={p2.draggableProps.style as any}>
                                {body}
                        </div>
                      )}
                    </Draggable>
                        ) : body;
              })}
              {provided.placeholder}
                    </div>
                  )}
                </Droppable>
              </DragDropContext>
            </div>
          </div>
          
          {/* 右侧数据列表（系统用户与账号共用同一面板） */}
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
            <>
            {/* 顶部工具栏 */}
            <div style={{ 
              padding: '12px 16px', 
              borderBottom: '1px solid #f0f0f0', 
              background: '#fafafa',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                <span style={{ fontWeight: 600 }}>{selectedGroup}（{isSysGroup ? sysTotal : totalPages * pageSize > 0 ? filteredData.length : filteredData.length} 条）</span>
                <Space size="small">
                  <span className={"fs-12 text-muted"}>每页显示：</span>
                  <Select
                    value={pageSize}
                    onChange={(value) => {
                      setPageSize(value);
                      setCurrentPage(0);
                      setIsPageSizeCustomized(value !== computedDefaultPageSize);
                    }}
                    style={{ width: 96 }}
                    size="small"
                    options={pageSizeOptions}
                  />
                  <InputNumber
                    size="small"
                    style={{ width: 92 }}
                    min={1}
                    max={MAX_PAGE_SIZE}
                    controls={false}
                    placeholder="自定义"
                    value={customPageSize ?? undefined}
                    onChange={(value) => setCustomPageSize(value == null ? null : value)}
                    onKeyDown={handleCustomPageKeyDown}
                  />
                  <Button size="small" onClick={applyCustomPageSize}>应用</Button>
                </Space>
                
                {/* 当前页面选择操作 */}
                <Space size="small">
                  <Button 
                    size="small" 
                    onClick={() => {
                      if (isSysGroup) {
                        const dirs = sysCurrentPageData.map((it) => it.directory);
                        setSysSelected((prev) => {
                          const next = { ...prev } as Record<string, boolean>;
                          dirs.forEach(d => next[d] = true);
                          return next;
                        });
                      } else {
                        const currentPageIds = currentPageData.map((item: any) => item.id);
                        setSelectedRowKeys(prev => {
                          const newSet = new Set(prev.map(Number));
                          currentPageIds.forEach((id: number) => newSet.add(id));
                          return Array.from(newSet);
                        });
                      }
                    }}
                  >
                    本页全选
                  </Button>
                  <Button 
                    size="small" 
                    onClick={() => {
                      if (isSysGroup) {
                        const dirs = sysCurrentPageData.map((it) => it.directory);
                        setSysSelected((prev) => {
                          const next = { ...prev } as Record<string, boolean>;
                          dirs.forEach(d => { next[d] = !next[d]; });
                          return next;
                        });
                      } else {
                        const currentPageIds = currentPageData.map((item: any) => item.id);
                        setSelectedRowKeys(prev => {
                          const newSet = new Set(prev.map(Number));
                          currentPageIds.forEach((id: number) => {
                            if (newSet.has(id)) {
                              newSet.delete(id);
                            } else {
                              newSet.add(id);
                            }
                          });
                          return Array.from(newSet);
                        });
                      }
                    }}
                  >
                    本页反选
                  </Button>
                  <Button 
                    size="small" 
                    onClick={() => {
                      if (isSysGroup) {
                        const dirs = new Set(sysCurrentPageData.map((it) => it.directory));
                        setSysSelected((prev) => Object.fromEntries(Object.entries(prev).map(([k, v]) => [k, dirs.has(k) ? false : v])) as Record<string, boolean>);
                      } else {
                        const currentPageIds = currentPageData.map((item: any) => item.id);
                        setSelectedRowKeys(prev => 
                          prev.map(Number).filter(id => !currentPageIds.includes(id))
                        );
                      }
                    }}
                  >
                    清除本页
                  </Button>
                  {isSysGroup && (
                    <>
                      <Button size="small" onClick={async () => {
                        const dirs = Object.keys(sysSelected).filter(k => sysSelected[k]);
                        if (!dirs.length) return msg.warning('请先勾选账号');
                        try {
                          // 若选择了分组，尝试按分组默认链接批量打开
                          let urlMap: Record<string, string> | undefined = undefined;
                          if (selectedGroup && selectedGroup !== '全部' && selectedGroup !== '未分组') {
                            let defaultUrl = '';
                            const detailRaw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
                            if (detailRaw) {
                              try {
                                const detail: Record<string, string> = JSON.parse(detailRaw);
                                defaultUrl = detail[selectedGroup] || '';
                              } catch {}
                            }
                            if (!defaultUrl) defaultUrl = localStorage.getItem(`group_default_url_${selectedGroup}`) || '';
                            if (defaultUrl && defaultUrl.trim()) {
                              urlMap = {};
                              for (const d of dirs) urlMap[d] = defaultUrl.trim();
                            }
                          }
                          await IPC.send('openSystemProfiles', dirs, urlMap);
                          const st = await IPC.send('getSystemProfileOpenStates', dirs);
                          setSysStates(prev => ({ ...prev, ...(st || {}) }));
                        } catch (e) { msg.error(String(e)); }
                      }}>批量打开</Button>
                      <Button size="small" onClick={async () => { await loadCandidateTags(); setSysBatchOpen(true); }}>批量编辑标签</Button>
                      {/* 系统用户：批量编辑标签弹窗（正确作用域） */}
                      <Modal
                        open={sysBatchOpen}
                        title={'系统用户：批量编辑标签'}
                        okText={sysBatchDelMode ? '删除' : '保存'}
                        cancelText={'取消'}
                        width={760}
                        styles={{ body: { maxHeight: 480, overflow: 'auto' } }}
                        onOk={async () => {
                          const dirs = Object.keys(sysSelected).filter((k) => sysSelected[k]);
                          if (!dirs.length) { msg.warning('请先勾选账号'); return; }
                          try {
                            const metaMap = await IPC.send('getSystemProfileMeta', dirs) as Record<string, { tags: string[]; note: string }>;
                            for (const dir of dirs) {
                              const meta = metaMap[dir] || { tags: [], note: '' } as any;
                              const old = Array.isArray(meta.tags) ? meta.tags.slice() : [];
                              let nextTags: string[];
                              if (sysBatchDelMode) {
                                const visible = (old || []).filter(Boolean).filter(t => !sysBatchRmPick.includes(t));
                                nextTags = Array.from(new Set(visible));
                              } else {
                                const visible = (old || []).filter(Boolean);
                                const merged = Array.from(new Set([...visible, ...sysBatchAdd]));
                                nextTags = merged;
                              }
                              await IPC.send('setSystemProfileMeta', { directory: dir, tags: nextTags });
                            }
                            // 保存后刷新一次本地元数据，确保 UI 立即显示
                            try {
                              const fresh = await IPC.send('getSystemProfileMeta', dirs) as Record<string, { tags: string[]; note: string }>;
                              setSysMeta((prev) => ({ ...prev, ...(fresh || {}) }));
                            } catch {}
                            msg.success(sysBatchDelMode ? '已批量删除所选标签' : '批量标签已保存');
                          } finally {
                            setSysBatchOpen(false); setSysBatchAdd([]); setSysBatchRmPick([]); setSysBatchDelMode(false);
                          }
                        }}
                        onCancel={() => { setSysBatchOpen(false); setSysBatchAdd([]); setSysBatchRmPick([]); setSysBatchDelMode(false); }}
                      >
                        <Space direction="vertical" style={{ width: '100%' }} size={12}>
                          <Space align="center">
                            <span className={"text-muted"}>删除模式：</span>
                            <Switch checked={sysBatchDelMode} onChange={v => { setSysBatchDelMode(!!v); setSysBatchRmPick([]); }} />
                          </Space>

                          {sysBatchDelMode ? (
                            <div style={{ maxHeight: 360, overflow: 'auto' }}>
                              <div style={{ fontWeight: 600, marginBottom: 6 }}>可删除的标签</div>
                              <Checkbox.Group value={sysBatchRmPick} onChange={(vals) => setSysBatchRmPick(vals as string[])} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                {(() => {
                                  const dirs = Object.keys(sysSelected).filter(k => sysSelected[k]);
                                  const union = new Set<string>();
                                  dirs.forEach(d => { (sysMeta[d]?.tags || []).forEach(t => union.add(t)); });
                                  const list = Array.from(union.values());
                                  return list.length ? list.map(t => <Checkbox key={'rm_'+t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（当前选择无可删除标签）</span>;
                                })()}
                              </Checkbox.Group>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', gap: 12 }}>
                              <div style={{ flex: 1, minWidth: 220 }}>
                                <div style={{ fontWeight: 600, marginBottom: 6 }}>书签标签</div>
                                <div style={{ maxHeight: 320, overflow: 'auto' }}>
                                  <Checkbox.Group
                                    value={sysBatchAdd.filter(t => candidateBk.includes(t))}
                                    onChange={(vals) => {
                                      const fromBk = (vals || []) as string[];
                                      const keepGrp = sysBatchAdd.filter(t => candidateGrp.includes(t));
                                      setSysBatchAdd(Array.from(new Set([...fromBk, ...keepGrp])));
                                    }}
                                    style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                                  >
                                    {candidateBk.length ? candidateBk.map(t => <Checkbox key={'bk_'+t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                                  </Checkbox.Group>
                                </div>
                              </div>
                              <div style={{ flex: 1, minWidth: 220 }}>
                                <div style={{ fontWeight: 600, marginBottom: 6 }}>分组标签</div>
                                <div style={{ maxHeight: 320, overflow: 'auto' }}>
                                  <Checkbox.Group
                                    value={sysBatchAdd.filter(t => candidateGrp.includes(t))}
                                    onChange={(vals) => {
                                      const fromGrp = (vals || []) as string[];
                                      const keepBk = sysBatchAdd.filter(t => candidateBk.includes(t));
                                      setSysBatchAdd(Array.from(new Set([...fromGrp, ...keepBk])));
                                    }}
                                    style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                                  >
                                    {candidateGrp.length ? candidateGrp.map(t => <Checkbox key={'grp_'+t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                                  </Checkbox.Group>
                                </div>
                              </div>
                            </div>
                          )}
                        </Space>
                      </Modal>
                    </>
                  )}
                </Space>
              </div>
              
              {/* 分页控制器 */}
              {(isSysGroup ? (sysTotalPages > 1) : (totalPages > 1)) && (
                <Space size="small">
                  <span style={{ fontSize: '12px' }} className={"text-muted"}>
                    第 {currentPage + 1} 页，共 {isSysGroup ? sysTotalPages : totalPages} 页
                  </span>
                  <Button 
                    size="small" 
                    disabled={currentPage === 0}
                    onClick={() => setCurrentPage(0)}
                  >
                    首页
                  </Button>
                  <Button 
                    size="small" 
                    disabled={currentPage === 0}
                    onClick={() => setCurrentPage((prev) => Math.max(0, prev - 1))}
                  >
                    上一页
                  </Button>
                  <Button 
                    size="small" 
                    disabled={isSysGroup ? currentPage >= sysTotalPages - 1 : currentPage >= totalPages - 1}
                    onClick={() => setCurrentPage((prev) => {
                      const last = (isSysGroup ? sysTotalPages : totalPages) - 1;
                      return prev >= last ? Math.max(0, last) : prev + 1;
                    })}
                  >
                    下一页
                  </Button>
                  <Button 
                    size="small" 
                    disabled={isSysGroup ? currentPage >= sysTotalPages - 1 : currentPage >= totalPages - 1}
                    onClick={() => {
                      const last = (isSysGroup ? sysTotalPages : totalPages) - 1;
                      setCurrentPage(Math.max(0, last));
                    }}
                  >
                    末页
                  </Button>
                </Space>
              )}
            </div>
            
            {/* 数据列表 */}
            <div 
              ref={containerRef} 
              className="group-list split-layout" 
              style={{ 
                flex: 1,
                overflow: 'auto',
                contain: 'layout style paint'
              }}
            >
              {isSysGroup ? (
                sysCurrentPageData.length ? (
                  <div>
                    {sysCurrentPageData.map((item, index) => (
                      <div 
                        key={item.directory}
                        className="v-row"
                        style={{ 
                          height: isCompact ? 40 : 72,
                          display: 'flex', alignItems: 'center', padding: '0 4px',
                          borderBottom: '1px solid #f0f0f0', background: 'white', boxSizing: 'border-box'
                        }}
                      >
                        <div style={{ position: 'relative', width: '100%' }}>
                          <div style={{ position: 'absolute', left: 2, top: '50%', transform: 'translateY(-50%)', zIndex: 10 }}>
                            <Checkbox
                              checked={!!sysSelected[item.directory]}
                              onChange={(e) => setSysSelected((p) => ({ ...p, [item.directory]: e.target.checked }))}
                            />
                          </div>
              <div style={{ paddingLeft: 24, display: 'flex', alignItems: 'center', gap: 4, width: '100%' }}>
                {/* 打开按钮（移动到头像前面） */}
                <Button size="small" onClick={async () => {
                  try {
                    await IPC.send('openSystemProfiles', [item.directory]);
                    const st = await IPC.send('getSystemProfileOpenStates', [item.directory]);
                    setSysStates(prev => ({ ...prev, ...(st || {}) }));
                  } catch {}
                }}>打开</Button>
                {/* 头像 */}
                <Avatar size={30} src={item.avatarUrl} style={{ backgroundColor: 'var(--text-subtle)' }}>{(item.name || item.directory || '?').slice(0,1)}</Avatar>

                {/* 名字（与邮箱样式一致，无底色） */}
                <span
                  style={{
                    padding: '1px 4px',
                    margin: '0 2px',
                    width: 100,
                    textAlign: 'left',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontWeight: 600
                  }}
                >
                  {item.gaiaName || item.name || item.userName || (item && item.email ? String(item.email).split('@')[0] : '')}
                </span>

                {/* 邮箱（无底色，与自动用户宽度一致） */}
                            {item.email ? (
                              <Tooltip title="点击复制邮箱地址">
                    <Tag
                      color="blue"
                      onClick={() => { IPC.send('writeToClipboard', item.email || ''); msg.success('邮箱已复制'); }}
                      style={{
                        ...uniformTagStyle,
                        width: 200,
                        textAlign: 'left',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        margin: '0 2px'
                      }}
                    >
                      {item.email}
                    </Tag>
                              </Tooltip>
                            ) : null}

                {/* 标签 */}
                <Space size={0} wrap={false} style={{ overflow: 'hidden', flex: '0 1 auto', minWidth: 0 }}>
                  {(stripOrdTags(sysMeta[item.directory]?.tags || []) as string[]).map((t, i) => {
                    const isGroup = groupTagsCache.includes(t);
                    const cls = isGroup ? 'tag--group' : undefined;
                    return <Tag key={i} className={cls} style={{ ...(isGroup ? (tagStyleCache as any).groupStyle : (tagStyleCache as any).baseStyle), marginRight: 4 }}>{t}</Tag>
                  })}
                  <Button size="small" type="link" style={{ padding: '2px 4px', minWidth: 'auto', height: 20 }} onClick={() => {
                    const m = sysMeta[item.directory] || { tags: [], note: '' };
                    (editTagsModalRef as any).current?.showSystem?.(item.directory, m.tags || []);
                  }}>⊕</Button>
                            </Space>

                {/* 备注就地编辑 */}
                <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', display: 'flex', alignItems: 'center' }}>
                  <NativeNoteEditor
                    id={item.directory}
                    value={sysMeta[item.directory]?.note || ''}
                    onEditingChange={handleNoteEditingChange}
                    onSave={async (val) => {
                      try {
                        await IPC.send('setSystemProfileMeta', { 
                          directory: item.directory, 
                          tags: sysMeta[item.directory]?.tags || [], 
                          note: val 
                        });
                        // 更新本地状态
                        setSysMeta((prev) => ({
                          ...prev,
                          [item.directory]: {
                            ...prev[item.directory],
                            note: val
                          }
                        }));
                      } catch (error) {
                        console.error('保存备注失败:', error);
                      }
                    }}
                  />
                </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ textAlign: 'center', padding: 40 }} className={"text-subtle"}>
                    暂无数据
                  </div>
                )
              ) : (
                currentPageData.length ? (
                  <div>
                    {currentPageData.map((item, index) => (
                      <RowItem 
                        key={item.id} 
                        item={item} 
                        index={index} 
                      />
                    ))}
                  </div>
                ) : (
                  <div style={{ textAlign: 'center', padding: 40 }} className={"text-subtle"}>
                    {searchText ? '没有找到匹配的数据' : '该分组暂无数据'}
                  </div>
                )
              )}
            </div>
            </>
          </div>
          
          {/* 分组管理Modal */}
          <Modal
            title={
              groupModalType === 'create' ? '新建分组' :
              groupModalType === 'rename' ? '重命名分组' :
              '设置默认链接'
            }
            open={groupModalVisible}
            onOk={handleGroupModalOk}
            onCancel={() => {
              setGroupModalVisible(false);
              setGroupModalValue('');
            }}
            okText="确定"
            cancelText="取消"
          >
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'block', marginBottom: 8 }}>
                {groupModalType === 'create' ? '分组名称：' :
                 groupModalType === 'rename' ? '新分组名称：' :
                 '默认链接地址：'}
              </label>
              <Input
                value={groupModalValue}
                onChange={(e) => setGroupModalValue(e.target.value)}
                placeholder={
                  groupModalType === 'create' ? '请输入分组名称' :
                  groupModalType === 'rename' ? '请输入新分组名称' :
                  '请输入默认链接地址'
                }
                onPressEnter={handleGroupModalOk}
                autoFocus
              />
            </div>
            {groupModalType === 'defaultUrl' && (
              <div style={{ fontSize: '12px' }} className={"text-muted"}>
                设置后，切换到该分组时会自动打开第一个账号的链接
              </div>
            )}
          </Modal>

          {/* 快速分组设置（与设置页体验一致的简化版）*/}
          <Modal
            open={quickGroupModalVisible}
            title={'分组标签设置'}
            onOk={async () => { setQuickGroupModalVisible(false); }}
            onCancel={() => { setQuickGroupModalVisible(false); setQuickGroupName(''); }}
            okText={'完成'}
            cancelText={'取消'}
          >
            <Space direction="vertical" style={{ width: '100%' }}>
              {/* 添加分组 */}
              <Space.Compact style={{ width: '100%' }}>
                <Input value={quickGroupName} onChange={(e) => setQuickGroupName(e.target.value)} placeholder={'输入新分组名称'} onPressEnter={async () => {
                  const name = (quickGroupName || '').trim();
                  if (!name) { appMessage.warning('请输入分组名称'); return; }
                  const groups = [...groupList];
                  if (groups.includes(name)) { appMessage.warning('分组已存在'); return; }
                  groups.push(name);
                  writeGroups(groups);
                  setQuickGroups(groups);
                  setQuickGroupName('');
                  setForceRefresh(v => v + 1);
                }} />
                <Button type="primary" onClick={async () => {
                  const name = (quickGroupName || '').trim();
                  if (!name) { appMessage.warning('请输入分组名称'); return; }
                  const groups = [...groupList];
                  if (groups.includes(name)) { appMessage.warning('分组已存在'); return; }
                  groups.push(name);
                  writeGroups(groups);
                  setQuickGroups(groups);
                  setQuickGroupName('');
                  setForceRefresh(v => v + 1);
                }}>添加</Button>
              </Space.Compact>

              {/* 分组列表（可拖拽、可删除、可设置默认链接） */}
              <div style={{ maxHeight: 260, overflow: 'auto' }} className={"p-base radius-4 border"}>
                <DragDropContext onDragEnd={(result: any) => {
                  const { destination, source } = result;
                  if (!destination || destination.index === source.index) return;
                  const arr = Array.from(quickGroups);
                  const [mv] = arr.splice(source.index, 1);
                  arr.splice(destination.index, 0, mv);
                  writeGroups(arr);
                  setQuickGroups(arr);
                  setForceRefresh(v => v + 1);
                }}>
                  <Droppable droppableId={'quick-group-list'}>
                    {(provided) => (
                      <div ref={provided.innerRef} {...provided.droppableProps}>
                        {quickGroups.length ? quickGroups.map((g, index) => (
                          <Draggable key={g} draggableId={g} index={index}>
                            {(p2) => (
                              <div ref={p2.innerRef} {...p2.draggableProps} {...p2.dragHandleProps} style={{ ...p2.draggableProps.style as any, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 10px', borderBottom: '1px solid var(--color-border)' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                  <span style={{ cursor: 'grab' }} className={"text-subtle"}>⋮⋮</span>
                                  <span>{g}</span>
                                </div>
                                <Space>
                                  <Input
                                    size="small"
                                    style={{ width: 260 }}
                                    placeholder={'默认链接（https://...）'}
                                    value={quickDetailMap[g] || ''}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setQuickDetailMap((prev) => ({ ...prev, [g]: val }));
                                    }}
                                    onBlur={() => {
                                      const detail = { ...(quickDetailMap || {}) };
                                      localStorage.setItem('__GROUP_TAGS_DETAIL__', JSON.stringify(detail));
                                    }}
                                  />
                                  <Button danger size="small" onClick={() => {
                                    Modal.confirm({
                                      title: '确认删除',
                                      content: `确定删除分组"${g}"？该分组下账号将变为未分组。`,
                                      onOk: async () => {
                                        const arr = quickGroups.filter(x => x !== g);
                                        writeGroups(arr);
                                        setQuickGroups(arr);
                                        // 清除默认链接
                                        localStorage.removeItem(`group_default_url_${g}`);
                                        const raw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
                                        const detail = raw ? JSON.parse(raw) : {};
                                        if (detail[g]) { delete detail[g]; localStorage.setItem('__GROUP_TAGS_DETAIL__', JSON.stringify(detail)); setQuickDetailMap(detail); }
                                        setForceRefresh(v => v + 1);
                                      }
                                    });
                                  }}>删除</Button>
                                </Space>
                              </div>
                            )}
                          </Draggable>
                        )) : <span className={"text-subtle"}>暂无分组</span>}
                        {provided.placeholder}
                      </div>
                    )}
                  </Droppable>
                </DragDropContext>
              </div>
            </Space>
          </Modal>
          {/* 系统用户 标签/备注 编辑 */}
          <Modal
            open={!!sysEditing}
            title={sysEditing ? `编辑：${sysEditing.directory}` : ''}
            onOk={async () => {
              if (!sysEditing) return;
              const tags = (sysEditing.tags || '').split(',').map(s => s.trim()).filter(Boolean);
              try {
                await IPC.send('setSystemProfileMeta', { directory: sysEditing.directory, tags, note: sysEditing.note || '' });
                const m = await IPC.send('getSystemProfileMeta', [sysEditing.directory]);
                setSysMeta((prev) => ({ ...prev, ...(m || {}) }));
              } catch {}
              setSysEditing(null);
            }}
            onCancel={() => setSysEditing(null)}
          >
            <Space direction="vertical" style={{ width: '100%' }}>
              <div>
                <Typography.Text>标签（逗号分隔）</Typography.Text>
                <Input value={sysEditing?.tags || ''} onChange={(e) => setSysEditing((p) => (p ? { ...p, tags: e.target.value } : p))} />
              </div>
              <div>
                <Typography.Text>备注</Typography.Text>
                <Input.TextArea rows={4} value={sysEditing?.note || ''} onChange={(e) => setSysEditing((p) => (p ? { ...p, note: e.target.value } : p))} />
              </div>
            </Space>
          </Modal>
        </div>
      );
    };
  }, [
    groupedRows,
    isCompact,
    collapsed,
    sortedData,
    metaMap,
    selectedRowKeys,
    userType,
    groupList,
    groupSet,
    writeGroups,
    getGroupMemberCount,
    isAccountInNamedGroup,
    getAccountTags,
    updateSelectionByGroup,
  ]);

  // 当前选中账号的可删除标签（去隐藏）
  const selectedRemovableTags = useMemo(() => {
    const set = new Set<string>();
    (selectedRowKeys as any[]).map(Number).forEach((id) => {
      stripOrdTags(metaMap[id]?.tags || []).forEach(t => set.add(t));
    });
    return Array.from(set).sort();
  }, [selectedRowKeys, metaMap]);

  // 复制选中 TSV
  function copySelectedTSV() {
    const ids = selectedRowKeys.map(Number);
    if (!ids.length) return msg.warning('请先勾选账号');
    const rows = (data || []).filter((a: any) => ids.includes(a.id));
    if (!rows.length) return;
    const lines = rows.map((a: any) => [a.email || '', a.password || '', a.twoFactorCode || ''].join('\t'));
    const text = lines.join('\n');
    IPC.send('writeToClipboard', text);
    msg.success(`已复制 ${rows.length} 条（email / password / twoFactorCode）`);
  }

  // 排序：基础排序、预览构建与保存（已移除，使用独立的 sortOrder 状态）
  function getDragIds(fromId: number) {
    const sel = selectedRef.current || [];
    return sel.includes(fromId) && sel.length ? sel.slice() : [fromId];
  }
  function buildPreview(fromId: number, toId: number, pos: 'top'|'bottom') {
    const base = sortedData;
    const ids = base.map((x: any) => x.id);
    const move = getDragIds(fromId).filter(id => ids.includes(id));
    if (!move.length) return null;
    move.forEach(mid => { const i = ids.indexOf(mid); if (i >= 0) ids.splice(i, 1); });
    let insertAt = ids.indexOf(toId);
    if (insertAt < 0) return null;
    if (pos === 'bottom') insertAt += 1;
    ids.splice(insertAt, 0, ...move);
    return ids;
  }
  async function applyNewOrder(idsInOrder: number[]) {
    // 更新本地排序状态
    const newSortOrder: Record<number, number> = {};
    idsInOrder.forEach((id, idx) => {
      newSortOrder[id] = (idx + 1) * 10;
    });
    setSortOrder(prev => ({ ...prev, ...newSortOrder }));

    setMetaMap(prev => {
      const next: any = { ...prev };
      idsInOrder.forEach((id, idx) => {
        const old = next[id] || {};
        const withOrder = { ...old, order: (idx + 1) * 10 };
        const tags = ensureOrdTag(withOrder.tags || old.tags || [], withOrder);
        next[id] = { ...withOrder, tags };
      });
      return next;
    });
    for (let i = 0; i < idsInOrder.length; i++) {
      const id = idsInOrder[i];
      const meta: any = metaMap[id] || {};
      let tags = Array.isArray(meta.tags) ? meta.tags.slice() : [];
      tags = ensureOrdTag(tags, { ...meta, order: (i + 1) * 10 });
      const err = await IPC.send('setAccountMeta', { id, tags });
      if (err) { msg.error(err); return; }
    }
    msg.success('顺序已保存');
  }
  // 新的拖拽处理函数
  const handleDragEnd = useCallback(async (result: any) => {
    const { destination, source, draggableId } = result;
    
    // 没有拖拽到有效位置
    if (!destination) return;
    
    // 拖拽到相同位置
    if (destination.index === source.index) return;
    
    const currentData = sortedData;
    const draggedId = parseInt(draggableId);
    
    // 重新排序
    const newOrder = Array.from(currentData);
    const [draggedItem] = newOrder.splice(source.index, 1);
    newOrder.splice(destination.index, 0, draggedItem);
    
    // 应用新顺序
    const newIds = newOrder.map((item: any) => item.id);
    await applyNewOrder(newIds);
  }, [sortedData, metaMap]);

  // 样式注入：复选框样式 + 分组模式优化
  useEffect(() => {
    const css = `
    .ant-table-tbody .ant-checkbox-inner, .ant-table-thead .ant-checkbox-inner { width: 22px; height: 22px; }
    .ant-table-tbody .ant-checkbox-inner::after, .ant-table-thead .ant-checkbox-inner::after { transform: rotate(45deg) scale(1.15) translate(-50%, -50%); }
    .group-header { background: #f8f9ff !important; }
    
    /* 分组模式：去除表格行间距 */
    .ant-table-tbody > tr > td {
      padding: 2px 8px !important;
      border-bottom: 1px solid #f0f0f0 !important;
    }
    .ant-table-tbody > tr {
      margin: 0 !important;
    }
    .ant-table-tbody > tr:hover > td {
      background-color: #f5f5f5 !important;
    }
    
    /* 复选框选中状态高亮 */
    .ant-table-tbody > tr.ant-table-row-selected > td {
      background-color: #f6ffed !important;
      border-color: #52c41a !important;
    }
    .ant-table-tbody > tr.ant-table-row-selected:hover > td {
      background-color: #f6ffed !important;
    }
    
    /* 复选框选中时的行高亮 */
    .ant-table-tbody > tr:has(.ant-checkbox-checked) > td {
      background-color: #f6ffed !important;
      border-color: #52c41a !important;
    }
    .ant-table-tbody > tr:has(.ant-checkbox-checked):hover > td {
      background-color: #f6ffed !important;
    }
    
    /* 优化分组列表渲染性能 */
    .group-list {
      contain: layout style paint;
      transform: translateZ(0);
      backface-visibility: hidden;
    }
    .group-list .v-row {
      contain: layout style;
      transform: translateZ(0);
      will-change: auto;
    }
    .group-list .v-row:hover {
      background-color: #f5f5f5 !important;
      transition: background-color 0.1s ease;
    }
    .group-header-click {
      contain: layout style;
      transform: translateZ(0);
    }
    .group-header-click:hover {
      background-color: #e6f0ff !important;
      transition: background-color 0.1s ease;
    }
    `;
    const id = 'drag-row-style';
    let st = document.getElementById(id) as HTMLStyleElement | null;
    if (!st) { st = document.createElement('style'); st.id = id; document.head.appendChild(st); }
    st.textContent = css;
  }, []);

  /* 编辑标签 */
  const editTagsModalRef = useRef(null);
  const EditTagsModal = React.forwardRef((props, ref) => {
    const [open, setOpen] = useState(false);
    const [editTagsForId, setEditTagsForId] = useState<number | null>(null);
    const [editingTags, setEditingTags] = useState<string[]>([]);
    const [tagListBk, setTagListBk] = useState<string[]>([]);
    const [tagListGrp, setTagListGrp] = useState<string[]>([]);
    const [delMode, setDelMode] = useState(false);
    const [rmPick, setRmPick] = useState<string[]>([]);
    // 模式：账号/系统用户
    const [isSystemMode, setIsSystemMode] = useState(false);
    const [sysDirectory, setSysDirectory] = useState<string | null>(null);

    // 将方法挂到 ref 上
    React.useImperativeHandle(ref, () => ({
      show: (id: number) => {
        setIsSystemMode(false);
        setSysDirectory(null);
        setEditTagsForId(id);
        setEditingTags(metaMap[id]?.tags || []);
        setRmPick([]);
        setDelMode(false);
        setOpen(true);
      },
      showSystem: (directory: string, currentTags: string[]) => {
        setIsSystemMode(true);
        setSysDirectory(directory || null);
        setEditTagsForId(null);
        setEditingTags((currentTags || []).slice());
        // 删除模式下需要显示可删除标签（系统标签同样可见）
        setRmPick([]);
        setDelMode(false);
        setOpen(true);
      }
    }));

    useEffect(() => {
      (async () => {
        const bk = new Set<string>();
        const grp: string[] = [];
        try {
          const { data } = await IPC.send('getPresetBookmarks');
          // bookmark_bar
          let bookmarks = data?.roots?.bookmark_bar?.children;
          if (bookmarks && bookmarks.length) {
            bookmarks.forEach((item: any) => item?.name && bk.add(String(item.name)));
          }
          // other
          bookmarks = data?.roots?.other?.children;
          if (bookmarks && bookmarks.length) {
            bookmarks.forEach((item: any) => item?.name && bk.add(String(item.name)));
          }
          // synced
          bookmarks = data?.roots?.synced?.children;
          if (bookmarks && bookmarks.length) {
            bookmarks.forEach((item: any) => item?.name && bk.add(String(item.name)));
          }
        } catch {}
        // 分组标签（来自设置）
        try {
          const raw = localStorage.getItem('__GROUP_TAGS__') || '[]';
          (JSON.parse(raw || '[]') || []).forEach((name: any) => { if (name && typeof name === 'string') grp.push(String(name)); });
        } catch {}
        setTagListBk(Array.from(bk).sort());
        setTagListGrp(Array.from(new Set(grp)).sort());
      })();
    })

    const closeEditTags = () => {
      setEditTagsForId(null);
      setEditingTags([]);
      setRmPick([]);
      setDelMode(false);
      setOpen(false);
    };
    const handleSaveTags = async () => {
      try {
        let nextTags = editingTags;
        if (delMode) {
          // 删除模式：从当前账号的可见标签中删除所选，保留隐藏排序标签
          const meta = isSystemMode ? { tags: editingTags } as any : (metaMap[editTagsForId!] || { tags: [], note: '' });
          const old = Array.isArray(meta.tags) ? meta.tags.slice() : [];
          const keptHidden = old.filter(isHiddenOrdTag);
          const visible = stripOrdTags(old).filter(t => !rmPick.includes(t));
          nextTags = visible.concat(keptHidden) as any;
          // 不重新生成排序标签，保持现有排序
        }
        if (isSystemMode) {
          if (!sysDirectory) return;
          await IPC.send('setSystemProfileMeta', { directory: sysDirectory, tags: nextTags });
          try {
            // 通知系统用户面板刷新指定目录的元数据
            window.dispatchEvent(new CustomEvent('SYS_META_UPDATED', { detail: { directory: sysDirectory } }));
          } catch {}
          msg.success(delMode ? '已删除所选标签' : '标签已保存');
        } else {
          if (editTagsForId == null) return;
        const error = await IPC.send('setAccountMeta', { id: editTagsForId, tags: nextTags });
        if (!error) {
          setMetaMap(prev => {
            const current = prev[editTagsForId] || { note: '' };
              return { ...prev, [editTagsForId]: { ...current, tags: nextTags } } as any;
          });
          msg.success(delMode ? '已删除所选标签' : '标签已保存');
        } else {
          msg.error(error);
          }
        }
      } catch (error) {
        msg.error(error.message || String(error));
      } finally {
        closeEditTags();
      }
    };
    return (
      <Modal
        open={open}
        title='编辑标签'
        okText={delMode ? '删除' : '保存'}
        cancelText='取消'
        width={760}
        styles={{ body: { maxHeight: 480, overflow: 'auto' } }}
        onOk={handleSaveTags}
        onCancel={closeEditTags}
      >
        <Space align="center" style={{ marginBottom: 8 }}>
          <span style={{ color: 'var(--color-danger)' }}>删除模式：</span>
          <Switch checked={delMode} onChange={v => { setDelMode(!!v); setRmPick([]); }} />
        </Space>
        {delMode ? (
          <div style={{ maxHeight: 360, overflow: 'auto' }}>
            <Checkbox.Group value={rmPick} onChange={(vals) => setRmPick(vals as string[])} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {(isSystemMode
                ? (editingTags || [])
                : stripOrdTags(metaMap[editTagsForId || -1]?.tags || [])
              ).map((t: string) => <Checkbox key={'rm_'+t} value={t}>{t}</Checkbox>)}
            </Checkbox.Group>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ flex: 1, minWidth: 220 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>书签标签</div>
              <div style={{ maxHeight: 320, overflow: 'auto' }}>
                <Checkbox.Group
                  value={editingTags.filter(t => tagListBk.includes(t))}
                  onChange={(vals: any) => {
                    const fromBk = (vals || []) as string[];
                    const keepGrp = editingTags.filter(t => tagListGrp.includes(t));
                    setEditingTags(Array.from(new Set([...fromBk, ...keepGrp])));
                  }}
                  style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                  {tagListBk.length ? tagListBk.map(tag => <Checkbox key={'bk_'+tag} value={tag}>{tag}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                </Checkbox.Group>
              </div>
            </div>
            <div style={{ flex: 1, minWidth: 220 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>分组标签</div>
              <div style={{ maxHeight: 320, overflow: 'auto' }}>
                <Checkbox.Group
                  value={editingTags.filter(t => tagListGrp.includes(t))}
                  onChange={(vals: any) => {
                    const fromGrp = (vals || []) as string[];
                    const keepBk = editingTags.filter(t => tagListBk.includes(t));
                    setEditingTags(Array.from(new Set([...fromGrp, ...keepBk])));
                  }}
                  style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                  {tagListGrp.length ? tagListGrp.map(tag => <Checkbox key={'grp_'+tag} value={tag}>{tag}</Checkbox>) : <span className={"text-primary"}>（空）</span>}
                </Checkbox.Group>
              </div>
            </div>
          </div>
        )}
      </Modal >
    )
  });


  // 运行
  async function runAccountsByIDs(
    type: RunType,
    ids?: number[],
  ) {
    const accountIDs = ids && ids.length ? ids : selectedRowKeys.map(Number);
    if (!accountIDs.length) return;
    setIsWaitToRun(true); setTimeout(() => setIsWaitToRun(false), 3000);

    const selected = (data || []).filter((a: AccountData) => accountIDs.includes(a.id));
    const hasWaiting = selected.some((a) => a.status === AccountStatusEnum.WAITING_FOR_ACTION);

    if (hasWaiting) {
      modal.confirm({
        title: '有账号正在等待操作，重新执行将会覆盖操作，是否继续？',
        onOk: () => IPC.send('runAccountsByIDs', accountIDs, type),
      });
    } else {
      IPC.send('runAccountsByIDs', accountIDs, type);
    }
  }
  const handleRunClick = useCallback(async (runType: RunType) => {
    if (!hasSelection) {
      msg.warning('请先勾选账号');
      return;
    }
    if (!settings?.runFlag) {
      msg.warning('请先开启运行开关');
      return;
    }
    await runAccountsByIDs(runType);
    await silentRefreshOpenStates();
    setTimeout(() => { silentRefreshOpenStates(); }, 1200);
  }, [hasSelection, settings?.runFlag, msg, runAccountsByIDs, silentRefreshOpenStates]);

  // 删除（连配置）
  const handleDeleteSelected = () => {
    const ids = selectedRowKeys.map(Number);
    if (!ids.length) return msg.warning('请先勾选账号');
    modal.confirm({
      title: '删除所选账号及其配置？',
      content: `将删除 ${ids.length} 个账号，并清理对应的浏览器配置目录（不可恢复），确认继续？`,
      okButtonProps: { danger: true },
      onOk: async () => {
        const r = await IPC.send('deleteAccountsAndProfiles', ids);
        if (r.removed) {
          msg.success(`已删除 ${r.removed || 0} 个账号并清理配置`);
          setSelectedRowKeys([]);
          await mutate();
          setTimeout(() => { refreshOpenStates(); refreshMeta(); }, 600);
        }
        if (r.errors?.length) {
          for (const { id, error } of r.errors) {
            msg.error(id + " " + (error || '删除失败'));
          }
        }

      },
    });
  };

  function CopyableLabel({ name, value }) {
    return (
      // 如果没有值就不显示
      value &&
      <Tooltip title={`点击复制${name}`}>
        <span
          style={{
            cursor: 'pointer',
            userSelect: 'none' as any,
            padding: '1px 4px',
            borderBottom: '1px dashed #bbb',
            margin: '0 4px'
          }}
          onClick={() => {
            const content = name === "二步验证码" ? totp(value.replaceAll(' ', '')) : value;
            IPC.send('writeToClipboard', content);
            msg.success(name + '已复制');
          }}>
          复制{name}
        </span>
      </Tooltip>
    )
  }

  // 缓存统一的标签样式，避免重复创建对象
  const uniformTagStyle = useMemo(() => ({
      fontSize: 12,
      padding: '4px 8px',
      cursor: 'pointer',
      userSelect: 'none' as any,
      height: '24px',
      lineHeight: '16px',
      display: 'inline-flex',
      alignItems: 'center',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis'
  }), []);

  const BaseInfo = React.memo(function BaseInfo({ rec }: { rec: AccountData }) {

    return (
      <div style={{ 
        display: 'flex', 
        alignItems: 'center', 
        whiteSpace: 'nowrap', 
        overflow: 'hidden',
        flexShrink: 0
      }}>
        <Tooltip title="点击复制邮箱地址">
          <Tag
            className={"tag--field"}
            style={{
              ...uniformTagStyle,
              width: 200,
              textAlign: 'left',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
            onClick={() => { IPC.send('writeToClipboard', rec.email || ''); msg.success('邮箱已复制'); }}
          >
            {rec.email}
          </Tag>
        </Tooltip>
        <Tooltip title="点击复制密码">
          <Tag
            className={"tag--field"}
            style={uniformTagStyle}
            onClick={() => { IPC.send('writeToClipboard', rec.password || ''); msg.success('密码已复制'); }}
          >
            PWD
          </Tag>
        </Tooltip>
        {rec.twoFactorCode ? (
          <Tooltip title="点击复制二步验证码">
            <Tag
              className={"tag--field"}
              style={uniformTagStyle}
              onClick={() => {
                const code = totp((rec.twoFactorCode || '').replaceAll(' ', ''));
                IPC.send('writeToClipboard', code);
                msg.success('二步验证码已复制');
              }}
            >
              2FA
            </Tag>
          </Tooltip>
        ) : null}
      </div>
    );
  }, (prevProps, nextProps) => {
    // 只比较关键属性
    return prevProps.rec.id === nextProps.rec.id &&
           prevProps.rec.email === nextProps.rec.email &&
           prevProps.rec.password === nextProps.rec.password &&
           prevProps.rec.twoFactorCode === nextProps.rec.twoFactorCode;
  });

  // 分组标签列表 - 每次都重新读取以确保最新数据
  const groupTagsCache = groupList;
  
  // 缓存标签样式，避免重复计算
  const tagStyleCache = useMemo(() => {
      const baseStyle = {
        height: '24px',
        lineHeight: '16px',
        display: 'inline-flex',
        alignItems: 'center',
        fontSize: 12,
        padding: '4px 8px',
        marginRight: 4,
        marginBottom: 4
      };
      
    const groupStyle = {
          ...baseStyle,
      backgroundColor: 'var(--group-tag-bg)',
      color: 'var(--group-tag-text)',
          border: 'var(--border-width) solid var(--group-tag-border)'
    };
    
    return { baseStyle, groupStyle };
  }, []);

  const EditTag = React.memo(function EditTag({ id, tags, compact = false }: { id: number; tags: string[]; compact?: boolean }) {
    // 过滤掉ord标签
    const visibleTags = useMemo(() => stripOrdTags(tags || []), [tags]);
    
    // 根据窗口宽度动态调整显示的标签数量
    const max = useMemo(() => {
      if (compact) {
        // 精简模式下根据窗口宽度调整
        if (windowSize.width > 1400) return 5;
        if (windowSize.width > 1200) return 4;
        if (windowSize.width > 1000) return 3;
        return 2;
      } else {
        // 卡片模式下固定显示更多
        return 8;
      }
    }, [compact, windowSize.width]);
    
    const head = visibleTags.slice(0, max);
    const rest = visibleTags.slice(max);
    const extra = rest.length;
    
    // 为标签设置样式的函数
    const getTagStyle = useCallback((tagName: string) => {
      return groupTagsCache.includes(tagName) ? tagStyleCache.groupStyle : tagStyleCache.baseStyle;
    }, [groupTagsCache, tagStyleCache]);
    
    const more = extra > 0 ? (
      <Popover content={
        <Space wrap>
          {rest.map((t, i) => {
            const isGroup = groupTagsCache.includes(t);
            const cls = isGroup ? 'tag--group' : undefined;
            return <Tag key={i} className={cls} style={getTagStyle(t)}>{t}</Tag>;
          })}
        </Space>
      }>
        <Tag>+{extra}</Tag>
      </Popover>
    ) : null;

    return (
      <div style={{ 
        display: 'flex', 
        alignItems: 'center', 
        overflow: 'hidden', 
        whiteSpace: 'nowrap', 
        flexWrap: 'nowrap',
        maxWidth: '100%',
        minWidth: 0
      }}>
        {
          compact ? (
            <>
              {head.length ? head.map((t, i) => {
                const isGroup = groupTagsCache.includes(t);
                const cls = isGroup ? 'tag--group' : undefined;
                return <Tag key={i} className={cls} style={{ ...getTagStyle(t), marginRight: 4 }}>{t}</Tag>;
              }) : <span className={"text-subtle"}>无标签</span>}
              {more}
            </>
          ) :
            visibleTags && visibleTags.length ?
              visibleTags.map((t, i) => {
                const isGroup = groupTagsCache.includes(t);
                const cls = isGroup ? 'tag--group' : undefined;
                return <Tag key={i} className={cls} style={{ ...getTagStyle(t), marginRight: 4, marginBottom: 4 }}>{t}</Tag>;
              }) :
              <span className={"text-subtle"}>无标签</span>
        }
        <Tooltip title="编辑标签">
          <Button 
            size="small" 
            type="link" 
            onClick={() => editTagsModalRef.current.show(id)}
            style={{ 
              padding: '2px 4px', 
              minWidth: 'auto',
              height: '20px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: 'transparent',
              border: 'none',
              boxShadow: 'none',
              flexShrink: 0
            }}
          >
            ⊕
          </Button>
        </Tooltip>
        
      </div>
    )
  }, (prevProps, nextProps) => {

    // 只比较关键属性，避免不必要的重新渲染
    return prevProps.id === nextProps.id && 
           prevProps.compact === nextProps.compact &&
           JSON.stringify(prevProps.tags) === JSON.stringify(nextProps.tags);
  });



  
  const isActionsMenuOpenRef = useRef(false);

  const OpenBrowserButton = useMemo(() => ({ id, groupName }: { id: number; groupName?: string }) => {
    return (
      <Tooltip title='打开（持久化 Profile）'>
        <Button size="small" className="btn-plain btn-char"
          style={{ flexShrink: 0, minWidth: 'fit-content' }}
          onClick={async () => {
            // 读取分组默认链接，按账号标签匹配（忽略大小写/前后空格，过滤隐藏排序标签；自动补协议）
            let urlMap: Record<number, string> | undefined;
            try {
              const map = getGroupUrlMap();
              // 当前行分组优先，否则回退到当前选中的分组
              const currentGroup = groupName || getSelectedGroup();
              const ids = [id];
              const built = buildUrlMapByGroup(ids, currentGroup, map);
              urlMap = Object.keys(built).length ? built : undefined;
              // 未匹配到分组默认链接时，不再按标签回退，保持为空以打开默认空白页
            } catch {}
            const notRegistered = await IPC.send('openBrowsersByIds', [id], urlMap || undefined);
            if (notRegistered.length) {
              msg.error("打开失败");
            }
            // 在分组模式下使用静默刷新，保持位置状态
            await silentRefreshOpenStates();
            setTimeout(silentRefreshOpenStates, 700);
          }}>开</Button>
      </Tooltip>
    )
  }, [metaMap, viewMode]);

  const CloseBrowserButton = useMemo(() => ({ id }: { id: number }) => {
    return (
      <Tooltip title="关闭该浏览器">
        <Button
          size="small"
          danger
          className="btn-danger-plain btn-char"
          style={{ flexShrink: 0, minWidth: 'fit-content' }}
          onClick={async () => {
            await IPC.send('closeBrowsersByIds', [id]);
            // 在分组模式下使用静默刷新，保持位置状态
            await silentRefreshOpenStates();
            setTimeout(() => {
              silentRefreshOpenStates();
            }, 700);
          }}>关</Button>
      </Tooltip>
    )
  }, [viewMode]);

  const RowActions = React.memo(function RowActions({ id }: { id: number }) {
    return (
      <Space size={4}>
        {ROW_RUN_ORDER.map((type) => {
          const config = RUN_CONFIG[type];
          return (
            <Tooltip key={type} title={config.tooltip}>
              <Button
                size="small"
                type="text"
                className="btn-plain btn-char"
                onMouseDown={(e) => { e.stopPropagation(); }}
                onClick={async (e) => {
                  e.stopPropagation();
                  await runAccountsByIDs(type, [id]);
                  await silentRefreshOpenStates();
                  setTimeout(silentRefreshOpenStates, 1200);
                }}
                style={{ minWidth: 28 }}
              >
                {config.shortLabel}
              </Button>
            </Tooltip>
          );
        })}
      </Space>
    );
  });



  /* 列表组件 */
  // 卡片渲染（3 行）
  function RenderRowCard(rec: AccountData) {
    const meta = metaMap[rec.id] || { tags: [], note: '' };

    return (
      <div style={{ padding: 0, lineHeight: 1.0 }}>
        <Flex align="center" justify="space-between" wrap={false} style={{ minHeight: 34 }}>
          <Space size={1} wrap={false} style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
            <BaseInfo rec={rec} />
          </Space>
          <div style={{ flexShrink: 0, minWidth: 'fit-content' }}>
            <CombinedStatusTag
              status={rec.status}
              label={statusText[rec.status]}
              opened={!!openMap[rec.id]}
            />
          </div>
        </Flex>

        <Flex align="center" justify="space-between" wrap={false} style={{ marginTop: 0, minHeight: 24 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', display: 'flex', alignItems: 'center' }}>
            <Space size={0} wrap={false} style={{ overflow: 'hidden', flex: '1 1 auto', minWidth: 0 }}>
              <EditTag id={rec.id} tags={meta.tags} />
            </Space>
            <div style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden' }}>
              <NativeNoteEditor
                id={rec.id}
                value={meta.note || ''}
                onEditingChange={handleNoteEditingChange}
                onSave={async (val) => {
                  try {
                    await IPC.send('setAccountMeta', { 
                      id: rec.id, 
                      tags: meta.tags || [], 
                      note: val 
                    });
                    // 更新本地状态
                    setMetaMap(prev => ({
                      ...prev,
                      [rec.id]: {
                        ...prev[rec.id],
                        note: val
                      }
                    }));
                  } catch (error) {
                    console.error('保存备注失败:', error);
                  }
                }}
              />
            </div>
          </div>
          <Space size={0} wrap={false} style={{ flexShrink: 0, minWidth: 'fit-content', marginLeft: 8 }}>
            <OpenBrowserButton id={rec.id} groupName={(rec as any).__rowKey ? String((rec as any).__rowKey).split('#')[1] : undefined} />
            <CloseBrowserButton id={rec.id} />
            <RowActions id={rec.id} />
          </Space>
        </Flex>
      </div>
    );
  };

  // 精简一行
  function RenderRowCompact(rec: AccountData) {
    const meta = metaMap[rec.id] || { tags: [], note: '' };

    return (
      <div style={{ padding: 0 }}>
        <Flex align="center" justify="space-between" wrap={false} style={{ minHeight: 32 }}>
          <Space size={1} wrap={false} style={{ flex: '1 1 auto', minWidth: 0, alignItems: 'center', overflow: 'hidden' }}>
            <BaseInfo rec={rec} />
            <Space size={0} wrap={false} style={{ overflow: 'hidden', flex: '1 1 auto', minWidth: 0 }}>
              <EditTag id={rec.id} tags={meta.tags} compact={true} />
            </Space>
            <NativeNoteEditor
              id={rec.id}
              value={meta.note || ''}
              onEditingChange={handleNoteEditingChange}
              onSave={async (val) => {
                try {
                  await IPC.send('setAccountMeta', { 
                    id: rec.id, 
                    tags: meta.tags || [], 
                    note: val 
                  });
                  // 更新本地状态
                  setMetaMap(prev => ({
                    ...prev,
                    [rec.id]: {
                      ...prev[rec.id],
                      note: val
                    }
                  }));
                } catch (error) {
                  console.error('保存备注失败:', error);
                }
              }}
            />
          </Space>

          <Space size={0} style={{ flexShrink: 0, minWidth: 'fit-content' }}>
            <CombinedStatusTag
              status={rec.status}
              label={statusText[rec.status]}
              opened={!!openMap[rec.id]}
            />
            <OpenBrowserButton id={rec.id} groupName={(rec as any).__rowKey ? String((rec as any).__rowKey).split('#')[1] : undefined} />
            <CloseBrowserButton id={rec.id} />
            <RowActions id={rec.id} />
          </Space>
        </Flex>
      </div>
    );
  };

  // 使用函数的方式调用，识别为函数模板而不是组件，不然渲染的时候会识别为新组件造成图标重新挂载会闪烁
  const columns: ColumnsType<any> = [
    { title: '账号', key: '__card', render: (_v, rec) => {
      if (rec && rec.__group) {
        const name = rec.name as string;
        const isCol = !!rec.collapsed;
        return (
          <GroupHeader
            name={name}
            count={rec.count}
            collapsed={isCol}
            onToggleCollapse={(n, col) => { const next = { ...collapsed, [n]: !col }; saveCollapse(next); }}
            onSelectAll={(n) => updateSelectionByGroup(n, (ids, prev) => [...prev, ...ids])}
            onInvert={(n) =>
              updateSelectionByGroup(n, (ids, prev) => {
                const current = new Set(prev);
                const keep = prev.filter((id) => !ids.includes(id));
                const toggleAdd = ids.filter((id) => !current.has(id));
                return [...keep, ...toggleAdd];
              })
            }
            onClear={(n) =>
              updateSelectionByGroup(n, (ids, prev) => prev.filter((id) => !ids.includes(id)))
            }
            onHeaderDrop={(from, to) => {
              const arr = [...groupList];
              const iFrom = arr.indexOf(from);
              const iTo = arr.indexOf(to);
              if (iFrom === -1 || iTo === -1) return;
              arr.splice(iFrom, 1);
              arr.splice(iTo, 0, from);
              writeGroups(arr);
            }}
          />
        );
      }
      return (isCompact ? RenderRowCompact(rec as AccountData) : RenderRowCard(rec as AccountData));
    } },
  ];

  const rowSelection: TableRowSelection<any> = {
    selectedRowKeys: (viewMode === 'group')
      ? (function() {
          const rows = groupedRows;
          const map: Record<number, string[]> = {};
          rows.forEach((r: any) => { if (!r.__group) { (map[r.id] ||= []).push(r.__rowKey || String(r.id)); } });
          const out: Array<string|number> = [];
          selectedRowKeys.map(Number).forEach(id => { (map[id] || []).forEach(k => out.push(k)); });
          return out;
        })()
      : selectedRowKeys,
    onChange: (keys) => {
      if (viewMode === 'group') {
        const ids = Array.from(new Set((keys as any[]).map(k => String(k)).map(k => Number(k.split('#')[0]))));
        setSelectedRowKeys(ids);
      } else {
        setSelectedRowKeys(keys);
      }
    },
    columnWidth: 40,
  };

  if (isLoading) {
    return <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: 400 }}><Spin size="large" /></div>;
  }

  // === 批量选择操作 ===
  // 仅对“当前可见”的账号进行全选/反选
  const getVisibleIds = () => {
    const list = sortedData;
    return list.filter((r: any) => !r.__group).map((r: any) => r.id);
  };
  const onSelectAll = () => setSelectedRowKeys(getVisibleIds());
  const onInvert = () => {
    const visible = new Set(getVisibleIds());
    const selected = new Set(selectedRowKeys.map(Number));
    const keep = selectedRowKeys.map(Number).filter((id: number) => !visible.has(id));
    const toggleAdd = Array.from(visible).filter((id: number) => !selected.has(id));
    setSelectedRowKeys([...keep, ...toggleAdd]);
  };
  const onClear = () => setSelectedRowKeys([]);

  // === VPN 自动安装 ===
  const onAutoInstallVpn = async () => {
    try {
      const need: any = await IPC.send('checkIfNeedInstallVpnExt');
      if (need?.ok === false && need?.error) { msg.error(need.error); return; }
      if (need === false) { msg.info('已安装，无需处理'); return; }
      const r: any = await IPC.send('installVpnExtIfNeeded');
      if (r?.ok || r === true) msg.success('VPN 扩展安装完成');
      else msg.error(r?.error || '安装失败');
    } catch (e: any) {
      msg.error(e?.message || String(e));
    }
  };

  // === 导出/导入配置 ===
  const exportAllConfig = async () => {
    try {
      msg.loading('正在导出配置...', 0);
      
      // 1. 获取账号数据
      const accountsData = data || [];
      const accountMeta = metaMap || {};
      
      // 2. 获取设置数据
      const settingsData = settings || {};
      
      // 3. 获取本地存储数据
      const localStorage_data = {
        __GROUP_TAGS__: localStorage.getItem('__GROUP_TAGS__'),
        __GROUP_TAGS_DETAIL__: localStorage.getItem('__GROUP_TAGS_DETAIL__'),
        __VIEW_MODE__: localStorage.getItem('__VIEW_MODE__'),
        __GROUP_COLLAPSE__: localStorage.getItem('__GROUP_COLLAPSE__')
      };
      
      // 4. 获取书签数据
      const bookmarksResult = await IPC.send('getPresetBookmarks');
      const bookmarksData = bookmarksResult?.data || null;
      
      // 5. 组装导出数据
      const exportData = {
        version: '1.0',
        exportTime: new Date().toISOString(),
        data: {
          accounts: accountsData,
          accountMeta: accountMeta,
          settings: settingsData,
          localStorage: localStorage_data,
          bookmarks: bookmarksData
        }
      };
      
      // 6. 生成文件并下载
      const jsonStr = JSON.stringify(exportData, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      
      const a = document.createElement('a');
      a.href = url;
      a.download = `hedra-config-backup-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      
      msg.destroy();
      msg.success(`配置导出成功！包含 ${accountsData.length} 个账号`);
      
    } catch (error: any) {
      msg.destroy();
      msg.error(`导出失败: ${error?.message || String(error)}`);
    }
  };

  const importAllConfig = async (file: File) => {
    try {
      msg.loading('正在导入配置...', 0);
      
      // 0. 记录导入前的状态
      console.log('导入前的分组:', localStorage.getItem('__GROUP_TAGS__'));
      
      // 1. 读取文件内容
      const text = await file.text();
      const importData = JSON.parse(text);
      
      console.log('导入的数据:', importData);
      
      // 2. 验证数据格式
      if (!importData.data) {
        throw new Error('无效的配置文件格式');
      }
      
      const { accounts, accountMeta, settings, localStorage: localStorageData, bookmarks } = importData.data;
      
      // 3. 确认导入
      const confirmed = await new Promise((resolve) => {
        modal.confirm({
          title: '确认导入配置？',
          content: (
            <div>
              <p>即将导入以下数据，<strong style={{color: 'var(--color-danger)'}}>当前数据将被覆盖</strong>：</p>
              <ul>
                <li>账号数据: {accounts?.length || 0} 个账号</li>
                <li>账号元数据: {Object.keys(accountMeta || {}).length} 个账号的标签和备注</li>
                <li>系统设置: {Object.keys(settings || {}).length} 项设置</li>
                <li>分组配置: {localStorageData?.__GROUP_TAGS__ ? JSON.parse(localStorageData.__GROUP_TAGS__).length : 0} 个分组</li>
                <li>书签数据: {bookmarks ? (() => {
                  try {
                    const count = bookmarks.roots?.bookmark_bar?.children?.filter((x: any) => x && x.type === 'url').length || 0;
                    return `${count}个书签`;
                  } catch {
                    return '包含';
                  }
                })() : '不包含'}</li>
              </ul>
              <p style={{color: 'var(--color-danger)', fontWeight: 'bold'}}>建议先备份当前配置！</p>
              <p className={"text-primary"} style={{fontSize: '12px'}}>导入完成后，账号数据和对应的标签、备注都会自动恢复。</p>
            </div>
          ),
          okText: '确认导入',
          cancelText: '取消',
          okButtonProps: { danger: true },
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      
      if (!confirmed) {
        msg.destroy();
        return;
      }
      
      // 4. 导入本地存储数据
      if (localStorageData) {
        Object.entries(localStorageData).forEach(([key, value]) => {
          if (value !== null && typeof value === 'string') {
            localStorage.setItem(key, value);
            console.log(`导入本地存储: ${key} = ${value}`);
          }
        });
        
        // 特别检查分组数据
        if (localStorageData.__GROUP_TAGS__) {
          try {
            const groups = JSON.parse(localStorageData.__GROUP_TAGS__);
            console.log('导入的分组标签:', groups);
          } catch (e) {
            console.warn('分组标签解析失败:', e);
          }
        }
      }
      
      // 5. 导入书签数据 (如果存在)
      if (bookmarks) {
        try {
          console.log('正在导入书签数据:', bookmarks);
          // 检查书签数据格式并转换
          if (bookmarks.roots && bookmarks.roots.bookmark_bar && bookmarks.roots.bookmark_bar.children) {
            const entries = bookmarks.roots.bookmark_bar.children
              .filter((x: any) => x && x.type === 'url' && (x.url || x.name))
              .map((x: any) => ({
                name: String(x.name || ''),
                url: String(x.url || '')
              }));
            console.log('转换后的书签条目:', entries);
            const result = await IPC.send('savePresetBookmarks', { entries });
            console.log('书签保存结果:', result);
          } else {
            // 如果是旧格式，直接保存
            const result = await IPC.send('savePresetBookmarks', bookmarks);
            console.log('书签保存结果(直接):', result);
          }
        } catch (error) {
          console.warn('书签导入失败:', error);
        }
      }
      
      // 6. 导入账号数据 (如果存在且不为空)
      if (accounts && Array.isArray(accounts) && accounts.length > 0) {
        try {
          // 过滤有效账号数据
          const validAccounts = accounts
            .filter((acc: any) => acc && acc.email && acc.password)
            .filter((acc: any) => acc.email.includes('@'))
            .map((acc: any) => ({
              email: String(acc.email || '').trim(),
              password: String(acc.password || '').trim(),
              twoFactorCode: String(acc.twoFactorCode || '').trim()
            }));
          
          if (validAccounts.length > 0) {
            await window.db.Account.addAccounts(validAccounts);
            console.log(`成功导入 ${validAccounts.length} 个账号`);
          }
        } catch (error) {
          console.warn('账号数据导入失败:', error);
        }
      }
      
      // 7. 导入账号元数据（通过邮箱匹配）
      if (accountMeta && typeof accountMeta === 'object' && accounts && Array.isArray(accounts)) {
        // 等待账号数据刷新
        await mutate();
        const currentAccounts = data || [];
        
        // 创建邮箱到元数据的映射
        const emailToMeta: Record<string, any> = {};
        for (const [idStr, meta] of Object.entries(accountMeta)) {
          const oldId = parseInt(idStr);
          const oldAccount = accounts.find((acc: any) => acc.id === oldId);
          if (oldAccount && oldAccount.email && meta && typeof meta === 'object') {
            emailToMeta[oldAccount.email.toLowerCase()] = meta as { tags?: string[]; note?: string };
          }
        }
        
        // 为当前账号设置元数据
        for (const account of currentAccounts) {
          const email = String(account.email || '').toLowerCase();
          const metaObj = emailToMeta[email];
          if (metaObj) {
            try {
              await IPC.send('setAccountMeta', { id: account.id, tags: metaObj.tags, note: metaObj.note });
            } catch (error) {
              console.warn(`账号${account.email}元数据导入失败:`, error);
            }
          }
        }
      }
      
      // 8. 刷新数据
      await mutate(); // 刷新账号数据
      await mutateSettings(); // 刷新设置数据
      await refreshMeta(); // 刷新元数据
      
      // 9. 刷新页面状态
      setViewMode(localStorageData?.__VIEW_MODE__ || 'list');
      if (localStorageData?.__GROUP_COLLAPSE__) {
        try {
          setCollapsed(JSON.parse(localStorageData.__GROUP_COLLAPSE__));
        } catch {}
      }
      
      // 10. 强制触发分组重新加载
      if (localStorageData?.__GROUP_TAGS__) {
        try {
          // 触发组件重新渲染以显示分组
          setMetaMap(prev => ({ ...prev }));
        } catch {}
      }
      
      msg.destroy();
      
      // 统计导入结果
      const importResults = [];
      if (accounts && Array.isArray(accounts) && accounts.length > 0) {
        const validCount = accounts.filter((acc: any) => acc && acc.email && acc.password && acc.email.includes('@')).length;
        if (validCount > 0) importResults.push(`${validCount}个账号`);
      }
      if (localStorageData) {
        importResults.push('本地配置');
        // 检查分组数据
        if (localStorageData.__GROUP_TAGS__) {
          try {
            const groups = JSON.parse(localStorageData.__GROUP_TAGS__);
            if (Array.isArray(groups) && groups.length > 0) {
              importResults.push(`${groups.length}个分组`);
            }
          } catch {}
        }
      }
      if (bookmarks) {
        let bookmarkCount = 0;
        try {
          if (bookmarks.roots && bookmarks.roots.bookmark_bar && bookmarks.roots.bookmark_bar.children) {
            bookmarkCount = bookmarks.roots.bookmark_bar.children.filter((x: any) => x && x.type === 'url').length;
          }
          importResults.push(`${bookmarkCount}个书签`);
        } catch {
          importResults.push('书签数据');
        }
      }
      if (accountMeta && Object.keys(accountMeta).length > 0) {
        importResults.push(`${Object.keys(accountMeta).length}个账号的元数据`);
      }
      
      const resultText = importResults.length > 0 
        ? `已导入: ${importResults.join('、')}`
        : '配置导入完成';
      
      msg.success(`${resultText}！页面将自动刷新`);
      
      // 立即尝试刷新分组状态
      try {
        const currentGroups = readGroups();
        console.log('当前分组:', currentGroups);
        if (currentGroups.length > 0) {
          // 强制触发分组视图更新
          setViewMode('group');
        }
      } catch (e) {
        console.warn('分组状态刷新失败:', e);
      }
      
      // 延迟刷新页面以确保数据同步
      setTimeout(() => {
        window.location.reload();
      }, 1500);
      
    } catch (error: any) {
      msg.destroy();
      msg.error(`导入失败: ${error?.message || String(error)}`);
    }
  };

  const handleImportFile = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = (e: any) => {
      const file = e.target?.files?.[0];
      if (file) {
        importAllConfig(file);
      }
    };
    input.click();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {msgHolder}
      {modalHolder}

      <EditTagsModal ref={editTagsModalRef} />
      {/* 批量编辑标签弹窗 */}
      <Modal
        open={batchOpen}
        title={'批量编辑标签'}
        okText={batchDelMode ? '删除' : '保存'}
        cancelText={'取消'}
        width={760}
        styles={{ body: { maxHeight: 480, overflow: 'auto' } }}
        onOk={async () => {
          const ids = (selectedRowKeys as any[]).map(Number);
          if (!ids.length) { msg.warning('请先勾选账号'); return; }
          try {
            for (const id of ids) {
              const meta = metaMap[id] || { tags: [], note: '' } as any;
              const old = Array.isArray(meta.tags) ? meta.tags.slice() : [];
              let nextTags: string[];
              if (batchDelMode) {
                const keptHidden = old.filter(isHiddenOrdTag);
                const visible = stripOrdTags(old).filter(t => !batchRmPick.includes(t));
                nextTags = visible.concat(keptHidden) as any;
                // 不重新生成排序标签，保持现有排序
              } else {
                const keptHidden = old.filter(isHiddenOrdTag);
                const visible = stripOrdTags(old);
                // 先删除再添加，避免重复
                const merged = Array.from(new Set([...visible, ...batchAdd]));
                nextTags = merged.concat(keptHidden) as any;
                // 不重新生成排序标签，保持现有排序
              }
              const err = await IPC.send('setAccountMeta', { id, tags: nextTags });
              if (err) { msg.error(err); return; }
              setMetaMap(prev => {
                const current = prev[id] || { note: '' };
                // 只更新 tags，保持其他字段（包括 order）不变
                return {
                  ...prev,
                  [id]: {
                    ...current,
                    tags: nextTags
                  }
                };
              });
            }
            msg.success(batchDelMode ? '已批量删除所选标签' : '批量标签已保存');
          } finally {
            setBatchOpen(false); setBatchAdd([]); setBatchRmPick([]); setBatchDelMode(false);
          }
        }}
        onCancel={() => { setBatchOpen(false); setBatchAdd([]); setBatchRmPick([]); setBatchDelMode(false); }}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Space align="center">
            <span className={"text-muted"}>删除模式：</span>
            <Switch checked={batchDelMode} onChange={v => { setBatchDelMode(!!v); setBatchRmPick([]); }} />
          </Space>

          {batchDelMode ? (
            <div style={{ maxHeight: 360, overflow: 'auto' }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>可删除的标签</div>
              <Checkbox.Group value={batchRmPick} onChange={(vals) => setBatchRmPick(vals as string[])} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {selectedRemovableTags.length ? selectedRemovableTags.map(t => <Checkbox key={'rm_'+t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（当前选择无可删除标签）</span>}
              </Checkbox.Group>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 12 }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>书签标签</div>
                <div style={{ maxHeight: 320, overflow: 'auto' }}>
                  <Checkbox.Group
                    value={batchAdd.filter(t => candidateBk.includes(t))}
                    onChange={(vals) => {
                      const fromBk = (vals || []) as string[];
                      const keepGrp = batchAdd.filter(t => candidateGrp.includes(t));
                      setBatchAdd(Array.from(new Set([...fromBk, ...keepGrp])));
                    }}
                    style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                  >
                    {candidateBk.length ? candidateBk.map(t => <Checkbox key={'bk_'+t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                  </Checkbox.Group>
                </div>
              </div>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>分组标签</div>
                <div style={{ maxHeight: 320, overflow: 'auto' }}>
                  <Checkbox.Group
                    value={batchAdd.filter(t => candidateGrp.includes(t))}
                    onChange={(vals) => {
                      const fromGrp = (vals || []) as string[];
                      const keepBk = batchAdd.filter(t => candidateBk.includes(t));
                      setBatchAdd(Array.from(new Set([...fromGrp, ...keepBk])));
                    }}
                    style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                  >
                    {candidateGrp.length ? candidateGrp.map(t => <Checkbox key={'grp_'+t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                  </Checkbox.Group>
                </div>
              </div>
            </div>
          )}
        </Space>
      </Modal>

      {/* 系统用户：批量编辑标签（已移至 GroupSplitLayoutInner 内部以使用其作用域变量） */}

      {/* 顶部工具栏 */}
      <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
        <div style={{ width: '100%' }}>
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {/* 第1行 */}
            <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
              <Space wrap>
                {/* 按钮类 */}
                <AddAccountsModal />
                
                <Popover
                trigger="click"
                content={
                  <div style={{ maxHeight: 320, overflow: 'auto', padding: 6 }}>
                    <Checkbox.Group
                      value={tagFilter}
                      onChange={(vals) => setTagFilter(vals as string[])}
                      style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                    >
                      {allTags.map(t => <Checkbox key={t} value={t}>{t}</Checkbox>)}
                    </Checkbox.Group>
                    <Divider />
                    <Space wrap>
                      <span className={"text-muted"}>匹配方式：</span>
                      <Switch checked={tagMode === 'all'} onChange={(v) => setTagMode(v ? 'all' : 'any')} />
                      <span>{tagMode === 'all' ? '全部匹配' : '任意匹配'}</span>
                      <Button size="small" onClick={() => setTagFilter([])}>清空</Button>
                      <Button size="small" onClick={() => setTagFilter(allTags.slice(0, 400))}>全选</Button>
                    </Space>
                  </div>
                }
              >
                <Button>筛选{tagFilter.length ? `（${tagFilter.length}）` : ''}</Button>
                </Popover>
                <Button type="link" onClick={() => setTagFilter([])}>清空筛选</Button>
                <Divider type="vertical" />
                <Button 
                  icon={<Icon icon="mdi:export" />} 
                  onClick={exportAllConfig}
                  type="default"
                  size="small"
                >
                  导出配置
                </Button>
                <Button 
                  icon={<Icon icon="mdi:import" />} 
                  onClick={handleImportFile}
                  type="default"
                  size="small"
                >
                  导入配置
                </Button>
              </Space>
            <Space wrap align="center">
              <Space>
                <span>运行开关：</span>
                <Switch checked={settings?.runFlag} onChange={(checked) => { window.db.Settings.updateRunFlag(checked).then(() => mutateSettings()); }} />
              </Space>
              <Search placeholder="搜索邮箱/状态/信息/标签/备注" allowClear enterButton prefix={<SearchOutlined />}
                onSearch={(v) => setSearchText(v)} onChange={(e) => setSearchText(e.target.value)}
                style={{ width: 360 }} />
              <Space size="small">
                <Button
                  disabled={!hasSelection}
                  onClick={async () => {
                    const ids = selectedRowKeys.map(Number);
                    if (!ids.length) return msg.warning('请先勾选账号');
                    const r: any = await IPC.send('applyBookmarksToIds', ids);
                    if (r?.ok) msg.success(`书签下发：成功 ${r.updated || 0}/${r.total || ids.length}` + (r.locked?.length ? `，锁定 ${r.locked.length}` : ''));
                    else msg.error(r?.error || '下发失败');
                  }}
                >
                  批量下发书签
                </Button>
                <Button
                  disabled={!hasSelection}
                  onClick={async () => {
                    const ids = selectedRowKeys.map(Number);
                    if (!ids.length) return msg.warning('请先勾选账号');
                    await loadCandidateTags();
                    setBatchOpen(true);
                  }}
                >
                  批量编辑标签
                </Button>
              </Space>
            </Space>
            </Space>

            {/* 第2行 */}
            <Space wrap size="small" align="center">
              <Space size="small">
                <Button onClick={onSelectAll}>全选</Button>
                <Button onClick={onInvert}>反选</Button>
                <Button onClick={onClear}>清空选择</Button>
                <Button danger type="text" onClick={handleDeleteSelected}>删除所选</Button>
                <Button type="primary" onClick={copySelectedTSV}>复制选中数据</Button>
              </Space>
              <Divider type="vertical" style={{ height: 24 }} />
              <Space size="small">
                <Button
                  icon={<Icon icon="mdi:window-open" />}
                  disabled={!hasSelection}
                  onClick={async () => {
                    const ids = selectedRowKeys.map(Number);
                    if (!ids.length) return msg.warning('请先勾选账号');
                    const map = getGroupUrlMap();
                    const currentGroup = viewMode === 'group' ? getSelectedGroup() : '';
                    const urlMap = buildUrlMapByGroup(ids, currentGroup, map);
                    
                    const notRegistered = await IPC.send('openBrowsersByIds', ids, urlMap);
                    if (notRegistered.length) msg.warning(`有 ${notRegistered.length} 个账号已阻止打开`);
                    await silentRefreshOpenStates();
                    setTimeout(() => { silentRefreshOpenStates(); }, 800);
                  }}
                >
                  打开选中
                </Button>
                {userType === 'auto' && (
                  <Button
                    icon={<Icon icon="mdi:window-close" />}
                    danger
                    disabled={!hasSelection}
                    onClick={async () => {
                      const ids = selectedRowKeys.map(Number);
                      if (!ids.length) return msg.warning('请先勾选账号');
                      await IPC.send('closeBrowsersByIds', ids);
                      await silentRefreshOpenStates();
                      setTimeout(() => { silentRefreshOpenStates(); }, 700);
                    }}
                  >
                    关闭选中
                  </Button>
                )}
              </Space>
              <Divider type="vertical" style={{ height: 32 }} />
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  padding: '6px 12px',
                  borderRadius: 10,
                  border: '1px solid rgba(64, 120, 255, 0.25)',
                  background: 'rgba(64, 120, 255, 0.08)',
                }}
              >
                <Icon icon="mdi:play-circle-outline" width={26} height={26} style={{ color: 'var(--color-primary)' }} />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontWeight: 600, color: 'var(--color-primary)' }}>批量运行</span>
                  <span style={{ fontSize: 12, color: 'var(--text-subtle)' }}>选择账号后点击对应任务</span>
                </div>
                <Space size={8} wrap>
                  {ROW_RUN_ORDER.map((type) => {
                    const config = RUN_CONFIG[type];
                    return (
                      <Tooltip key={type} title={config.tooltip}>
                        <Button
                          size="middle"
                          type="primary"
                          ghost
                          shape="round"
                          icon={renderRunIcon(config.icon, 22)}
                          disabled={!settings?.runFlag || !hasSelection}
                          loading={isWaitToRun}
                          onClick={() => handleRunClick(type)}
                        >
                          {config.shortLabel}
                        </Button>
                      </Tooltip>
                    );
                  })}
                </Space>
              </div>
              <Divider type="vertical" style={{ height: 32 }} />
              <Space size="small">
                <Button
                  disabled={!hasSelection}
                  onClick={async () => {
                    const ids = selectedRowKeys.map(Number);
                    if (!ids.length) return msg.warning('请先勾选账号');
                    const r: any = await IPC.send('applyBookmarksToIds', ids);
                    if (r?.ok) msg.success(`书签下发：成功 ${r.updated || 0}/${r.total || ids.length}` + (r.locked?.length ? `，锁定 ${r.locked.length}` : ''));
                    else msg.error(r?.error || '下发失败');
                  }}
                >
                  批量下发书签
                </Button>
                <Button
                  disabled={!hasSelection}
                  onClick={async () => {
                    const ids = selectedRowKeys.map(Number);
                    if (!ids.length) return msg.warning('请先勾选账号');
                    await loadCandidateTags();
                    setBatchOpen(true);
                  }}
                >
                  批量编辑标签
                </Button>
              </Space>
            </Space>
          </Space>
        </div>
      </Flex>
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        {viewMode === 'group' ? (
          <GroupSplitLayout candidateBk={candidateBk} candidateGrp={candidateGrp} defaultPageSize={settings?.defaultPageSize} />
        ) : (
          // 列表模式：支持拖拽排序
          <DragDropContext onDragEnd={handleDragEnd}>
            <Droppable droppableId="accounts-list">
              {(provided, snapshot) => (
                <div
                  ref={provided.innerRef}
                  {...provided.droppableProps}
                  style={{
                    backgroundColor: snapshot.isDraggingOver ? '#f0f8ff' : 'transparent',
                    transition: 'background-color 0.2s ease',
                    minHeight: '200px',
                    padding: '0px'
                  }}
                >
                  {(() => {
                    const renderData = sortedData;
                    if (!renderData.length) {
                      return (
                        <div style={{ textAlign: 'center', padding: '40px' }} className={"text-subtle"}>
                          {searchText ? '没有找到匹配的数据' : '暂无数据'}
                        </div>
                      );
                    }
                    
                    return renderData.map((rec: any, index: number) => (
                      <Draggable
                        key={rec.id}
                        draggableId={String(rec.id)}
                        index={index}
                        isDragDisabled={isDragDisabled}
                      >
                        {(provided, snapshot) => (
                          <div
                            ref={provided.innerRef}
                            {...provided.draggableProps}
                            style={{
                              ...provided.draggableProps.style,
                              backgroundColor: selectedRowKeys.includes(rec.id) ? '#c3f1ffff' : 'white',
                              border: selectedRowKeys.includes(rec.id) ? '1px solid #dcffdcff' : '1px solid #f0f0f0',
                              borderBottom: '1px solid #f0f0f0',
                              marginBottom: '1px',
                              padding: '2px 4px',
                              transform: snapshot.isDragging 
                                ? provided.draggableProps.style?.transform
                                : 'none',
                              position: 'relative'
                            }}
                            // 调试信息
                            data-debug-selected={selectedRowKeys.includes(rec.id)}
                            data-debug-keys={JSON.stringify(selectedRowKeys)}
                            
                          >
                            {/* 拖拽手柄 */}
                            <div
                              {...provided.dragHandleProps}
                              style={{
                                position: 'absolute',
                                left: '2px',
                                top: '50%',
                                transform: 'translateY(-50%)',
                                cursor: 'grab',
                                color: 'var(--text-subtle)',
                                fontSize: '12px',
                                zIndex: 10,
                                padding: '0px'
                              }}
                              title="拖拽排序"
                            >
                              ⋮⋮
                            </div>
                            
                            {/* 复选框 */}
                            <div style={{ position: 'absolute', left: '20px', top: '50%', transform: 'translateY(-50%)', zIndex: 10 }}>
                              <Checkbox
                                checked={selectedRowKeys.includes(rec.id)}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setSelectedRowKeys(prev => 
                                    checked 
                                      ? [...prev, rec.id]
                                      : prev.filter(key => key !== rec.id)
                                  );
                                }}
                              />
                            </div>
                            
                            {/* 账号内容 */}
                            <div style={{ paddingLeft: '44px' }}>
                              {isCompact ? RenderRowCompact(rec) : RenderRowCard(rec)}
                            </div>
                          </div>
                        )}
                      </Draggable>
                    ));
                  })()}
                  {provided.placeholder}
                </div>
              )}
            </Droppable>
          </DragDropContext>
        )}
      </div>
    </div>
  );
}
