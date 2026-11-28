import React, { useState, useMemo, useEffect, useCallback, useRef, ReactElement, ReactNode } from 'react';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/zh-cn';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');
import { useDBSWR } from '@renderer/hooks/useDBSWR';
import {
  Table, Input, InputNumber, Flex, Space, Tag, Spin, message, Button, Modal, Switch, Checkbox,
  Tooltip, Divider, Select, Typography, Popover, Dropdown, App, Avatar, List, Slider, Pagination, Radio
} from 'antd';
import type { ColumnsType, TableRowSelection } from 'antd/es/table/interface';
import AddAccountsModal from './AddAccountsModal';
import CopyExtensionsModal from '../BatchReplication/CopyExtensionsModal';
import FbBanCheckModal from './components/FbBanCheckModal';
import { BatchPasswordModal } from './components/BatchPasswordModal';
import { BatchInstallExtensionModal } from './components/BatchInstallExtensionModal';

import UsageHistoryPanel from './UsageHistoryPanel';
import { IPC } from '@renderer/IPC';
import type { MuseWorkerCard } from '@main/musePool/types';
import { formatQuotaDisplay } from '@renderer/utils/museQuota';
import { invoke } from '#preload';
import {
  getSelectedGroup, getGroupUrlMap, setGroupUrlMap, removeLegacyGroupUrlKeys,
  getViewMode as storageGetViewMode,
  setViewMode as storageSetViewMode, getGroupCollapse, setGroupCollapse,
  getPresetOpenLinks, setPresetOpenLinks, getActivePresetLinkId,
  setActivePresetLinkId, parseActivePresetLinkIds, serializeActivePresetLinkIds, PresetOpenLink
} from '@renderer/utils/storage';
import { buildUrlMapByGroup, normalizeMultiUrls, resolveActivePresetUrls, resolveOpeningUrls } from '@renderer/utils/openStrategy';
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
import { getAccountStatusLabel } from './utils/statusDisplay';
import { AccountExtensionIcons, AccountHistoryBadge } from './components/AccountExtensionIcons';
import { BrowserHistoryModal } from './components/BrowserHistoryModal';
import {
  MuseInviteModal,
  readMuseAutoCloseConfig,
  writeMuseAutoCloseItem,
  type MuseAutoCloseConfig,
  type MuseInviteModalTab,
} from './components/MuseInviteModal';
import { FirefoxPoolModal } from '../MusePool/FirefoxPoolModal';
import type { FirefoxAccountBinding } from '@mainTypes';
import { ColorableTag } from './components/ColorableTag';
import { TagColorModal } from './components/TagColorModal';
import { useAccountExtensions } from './hooks/useAccountExtensions';
import { GROUP_TAG_STORAGE_KEY, TAG_COLORS_STORAGE_KEY, PRESET_TAG_COLORS } from './constants';
import { useGroupManager } from './hooks/useGroupManager';
import { useMiniSwitcher } from '@renderer/hooks/useMiniSwitcher';
import AccountTableView from './layouts/AccountTableView';
import AccountDetailView from './layouts/AccountDetailView';
import '@renderer/styles/new-views.less';
// 不再单独渲染 SystemProfiles 组件，而是复用相同面板

const { Paragraph } = Typography;

const statusColors = { waiting: 'default', running: 'processing', waiting_for_action: 'warning', error: 'error', success: 'success' } as const;
const DEFAULT_PAGE_SIZES = [4, 10, 20, 45, 80, 100, 200];
const MAX_PAGE_SIZE = 200;
const CLASSIC_LIST_PAGE_SIZE = 100;
const PAGE_SIZE_STORAGE_KEY = '__PAGE_SIZE__';
const QUICK_GROUP_TARGET_STORAGE_KEY = '__QUICK_GROUP_TARGET__';
const QUICK_GROUP_TARGET_UPDATED_EVENT = 'QUICK_GROUP_TARGET_UPDATED';
const yieldToRenderer = () => new Promise<void>((resolve) => setTimeout(resolve, 16));

type ColumnVisibility = {
  email: boolean;
  password: boolean;
  twoFactor: boolean;
  groupTags: boolean;
  bookmarkTags: boolean;
  note: boolean;
  runStatus: boolean;
  openStatus: boolean;
  lastRunTime: boolean;
  openButton: boolean;
  closeButton: boolean;
  menu: boolean;
  badges: boolean;
  actions: boolean;
  ext: boolean;
  fbBanStatus: boolean;
  gmailLoginStatus: boolean;
  employeeNumber: boolean;
  firefoxInstance: boolean;
  museSync: boolean;
  museQuota: boolean;
  museCloudLink: boolean;
  googleMuseLink: boolean;
  flowPoints: boolean;
  flowResetTime: boolean;
  flowLastUsed: boolean;
};

const DEFAULT_COLUMN_VISIBILITY: ColumnVisibility = {
  email: true,
  password: true,
  twoFactor: true,
  groupTags: false,
  bookmarkTags: false,
  note: true,
  runStatus: false,
  openStatus: false,
  lastRunTime: true,
  openButton: true,
  closeButton: true,
  menu: false,
  badges: true,
  actions: true,
  ext: true,
  fbBanStatus: true,
  gmailLoginStatus: true,
  employeeNumber: true,
  firefoxInstance: true,
  museSync: true,
  museQuota: true,
  museCloudLink: true,
  googleMuseLink: true,
  flowPoints: true,
  flowResetTime: true,
  flowLastUsed: true,
};

const heygenIconUrl = new URL('../../assets/icons/heygen.ico', import.meta.url).href;
const flowIconUrl = new URL('../../assets/icons/Flow.ico', import.meta.url).href;
const hedraIconUrl = new URL('../../assets/icons/hedra.ico', import.meta.url).href;
const dreaminaIconUrl = new URL('../../assets/icons/dreamina.ico', import.meta.url).href;
const hailuoIconUrl = new URL('../../assets/icons/hailuo.jpg', import.meta.url).href;
type RunIconSource =
  | { type: 'iconify'; name: string; color?: string }
  | { type: 'image'; src: string; alt: string };
const RUN_CONFIG = {
  heygen: {
    label: 'HeyGen - 谷歌登录',
    shortLabel: 'HeyGen',
    tooltip: 'HeyGen 注册/登录（使用 Google 账号）',
    icon: { type: 'image', src: heygenIconUrl, alt: 'HeyGen' } as RunIconSource,
  },
  flow: {
    label: 'Flow - 谷歌登录',
    shortLabel: 'Flow',
    tooltip: 'Flow 自动登录（使用 Google 账号）',
    icon: { type: 'image', src: flowIconUrl, alt: 'Flow' } as RunIconSource,
  },
  gmail: {
    label: 'Gmail - 登录 Google 账号',
    shortLabel: 'Gmail登录',
    tooltip: '仅登录 Google 账号中心并核对邮箱，无需进入 Gmail',
    icon: { type: 'image', src: 'https://cdn.simpleicons.org/gmail/EA4335', alt: 'Gmail' } as RunIconSource,
  },
  outlook: {
    label: 'Outlook - Chrome 自动登录邮箱',
    shortLabel: 'Outlook登录',
    tooltip: '使用谷歌浏览器（Chrome）自动登录 Outlook / Hotmail 邮箱（账密 + 2FA + 自动跳过提示页，遇真人验证暂停等待人工）',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%230078D4"/><path d="M5 7.5A1.5 1.5 0 0 1 6.5 6h11A1.5 1.5 0 0 1 19 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 16.5v-9zm1.7.3l5.3 3.9 5.3-3.9H6.7zm10.8 1.7l-4.9 3.6a1 1 0 0 1-1.2 0L6.5 9.5v7h11v-7z" fill="white"/></svg>',
      alt: 'Outlook',
    } as RunIconSource,
  },
  google: {
    label: 'Hedra - 谷歌登录',
    shortLabel: 'Hedra·谷歌',
    tooltip: 'Hedra 谷歌账号登录',
    icon: { type: 'image', src: hedraIconUrl, alt: 'Hedra' } as RunIconSource,
  },
  email: {
    label: 'Hedra - 子邮箱登录',
    shortLabel: 'Hedra·邮箱',
    tooltip: 'Hedra 子邮箱注册或者其他邮箱注册',
    icon: { type: 'image', src: hedraIconUrl, alt: 'Hedra' } as RunIconSource,
  },
  dreamina: {
    label: 'Dreamina - 邮箱登录',
    shortLabel: 'Dreamina·邮箱',
    tooltip: 'Dreamina 邮箱登录',
    icon: { type: 'image', src: dreaminaIconUrl, alt: 'Dreamina' } as RunIconSource,
  },
  dreamina_G: {
    label: 'Dreamina - 谷歌登录',
    shortLabel: 'Dreamina·谷歌',
    tooltip: 'Dreamina 谷歌登录',
    icon: { type: 'image', src: dreaminaIconUrl, alt: 'Dreamina' } as RunIconSource,
  },
  hailuo_G: {
    label: 'Hailuo - 谷歌登录',
    shortLabel: 'Hailuo·谷歌',
    tooltip: 'Hailuo 谷歌登录',
    icon: { type: 'image', src: hailuoIconUrl, alt: 'Hailuo' } as RunIconSource,
  },
  dola_G: {
    label: 'Dola - 谷歌一键登录/开通',
    shortLabel: 'Dola·谷歌',
    tooltip: '使用 Chrome 批量用 Google 账号自动登录/开通 Dola（自动确认 18+ 年龄弹窗，支持 Seedance 2.5 / 2.0）',
    icon: { type: 'iconify', name: 'mdi:movie-open-star-outline', color: '#7c3aed' } as RunIconSource,
  },
  runninghub_G: {
    label: 'RunningHub - 谷歌一键登录/开通',
    shortLabel: 'RH·谷歌',
    tooltip: '使用 Chrome 批量用 Google 账号自动登录/开通 RunningHub（自动勾选协议并顺手领取每日登录赠送积分）',
    icon: { type: 'iconify', name: 'mdi:hub-outline', color: '#059669' } as RunIconSource,
  },
  muse: {
    label: 'Muse - Chrome 批量注册（Gmail / Outlook）',
    shortLabel: 'Chrome注册',
    tooltip: '使用谷歌浏览器（Chrome）批量注册 Muse（自动识别 Gmail / Outlook 账密+2FA 收验证码 + 随机年龄）',
    icon: { type: 'iconify', name: 'mdi:google-chrome', color: '#2563eb' } as RunIconSource,
  },
  muse_invite: {
    label: 'Muse - 兑邀请码',
    shortLabel: '兑邀请码',
    tooltip: 'Muse 批量兑现邀请码（单码30次 / 支持勾选与限次）',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%2310B981"/><path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4V8zm9 1v6h1.8V9H13zm-3.8 0v6H11V9H9.2z" fill="white"/></svg>',
      alt: 'Muse Invite',
    } as RunIconSource,
  },
  muse_connect: {
    label: 'Muse - 关联谷歌云端',
    shortLabel: '关联谷歌云端',
    tooltip: 'Muse 批量关联 Google 云端硬盘/表格/文档并开启全部权限',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%230EA5E9"/><path d="M10.6 13.4a1 1 0 0 1 0-1.4l2.4-2.4a1 1 0 1 1 1.4 1.4L12 13.4a1 1 0 0 1-1.4 0zm-2.1 2.1a3 3 0 0 1 0-4.2l1.8-1.8-1.4-1.4-1.8 1.8a5 5 0 0 0 7.1 7.1l1.8-1.8-1.4-1.4-1.8 1.8a3 3 0 0 1-4.3-.1zm7-7a3 3 0 0 1 0 4.2l-1.8 1.8 1.4 1.4 1.8-1.8a5 5 0 0 0-7.1-7.1L8 8.8l1.4 1.4 1.8-1.8a3 3 0 0 1 4.3.1z" fill="white"/></svg>',
      alt: 'Muse Connect',
    } as RunIconSource,
  },
  muse_disconnect: {
    label: 'Muse - 断开谷歌云端',
    shortLabel: '断开谷歌云端',
    tooltip: '自动登录并断开 Muse 全部 Google 云端连接器 + 删除 Google「关联的应用 → Muse」授权',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%23EF4444"/><path d="M6.4 5L5 6.4l4.1 4.1-2 2a4.5 4.5 0 0 0 6.4 6.4l2-2L17.6 19 19 17.6 6.4 5zm5.7 12.5a2.5 2.5 0 0 1-3.5-3.5l1.9-1.9 3.5 3.5-1.9 1.9zm4.8-4.8l1.9-1.9a4.5 4.5 0 0 0-6.4-6.4l-1.9 1.9 1.4 1.4 1.9-1.9a2.5 2.5 0 0 1 3.5 3.5l-1.9 1.9 1.5 1.5z" fill="white"/></svg>',
      alt: 'Muse Disconnect',
    } as RunIconSource,
  },
  muse_collect: {
    label: 'Muse - 刮邀请码',
    shortLabel: '刮邀请码',
    tooltip: 'Muse 点开右上角邀请 → 自动刮开刮刮乐 → 批量收集汇总专属邀请码',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%23A855F7"/><path d="M12 4.5l1.9 3.9 4.3.6-3.1 3 .7 4.3-3.8-2-3.8 2 .7-4.3-3.1-3 4.3-.6L12 4.5z" fill="white"/></svg>',
      alt: 'Muse Collect',
    } as RunIconSource,
  },
  muse_privacy: {
    label: 'Muse - 关闭「帮助改进我们的 AI 模型」',
    shortLabel: '关AI训练',
    tooltip: 'Muse 设置 → 数据控制 → 批量关闭「帮助改进我们的 AI 模型」开关（已关闭自动跳过，兼容 Chrome 与 Firefox）',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%230F766E"/><path d="M12 4L6 6.7v4.8c0 3.7 2.5 7.1 6 8.5 3.5-1.4 6-4.8 6-8.5V6.7L12 4zm-2.5 6.8l5.7 5.7-1.1 1.1-5.7-5.7 1.1-1.1z" fill="white"/></svg>',
      alt: 'Muse Privacy',
    } as RunIconSource,
  },
  muse_reset: {
    label: 'Muse - 批量重置 Muse',
    shortLabel: '重置Muse',
    tooltip: 'Muse 设置 → 数据控制 → 点击「重置Muse」并输入智能体名称（默认 Muse）确认永久清空聊天记录、文件与任务（支持 Chrome 与 Firefox）',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%23DC2626"/><path d="M12 5a7 7 0 1 1-6.2 10.2l1.6-.9A5.2 5.2 0 1 0 12 6.8v2.4L8.2 6 12 2.8V5z" fill="white"/></svg>',
      alt: 'Muse Reset',
    } as RunIconSource,
  },
  google_2fa: {
    label: 'Google - 换2FA（二步验证）',
    shortLabel: '换2FA',
    tooltip: '自动进入 Google 身份验证器设置页更换新 2FA 密钥（新旧密钥先落盘备份，校验通过后自动更新数据库）',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%23F59E0B"/><path d="M12 4L6 6.7v4.8c0 3.7 2.5 7.1 6 8.5 3.5-1.4 6-4.8 6-8.5V6.7L12 4zm0 4.5a2.2 2.2 0 0 1 1.2 4v2.3h-2.4v-2.3a2.2 2.2 0 0 1 1.2-4z" fill="white"/></svg>',
      alt: 'Change 2FA',
    } as RunIconSource,
  },
  google_pwd: {
    label: 'Google - 改Google密码',
    shortLabel: '改Google密码',
    tooltip: '自动登录 Google 并批量修改为指定的新密码（先备份老密码，Google 确认生效后同步更新数据库）',
    icon: {
      type: 'image',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="%232563EB"/><path d="M12.65 10A5.5 5.5 0 1 0 11 16.9V20h3v-2h2v-2h-2v-1.2a5.5 5.5 0 0 0-1.35-4.8zM7.5 13a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z" fill="white"/></svg>',
      alt: 'Change Password',
    } as RunIconSource,
  },
} as const;
type RunType = keyof typeof RUN_CONFIG;
const ROW_RUN_ORDER: RunType[] = [
  'muse',
  'muse_invite',
  'muse_connect',
  'muse_disconnect',
  'muse_collect',
  'muse_privacy',
  'muse_reset',
  'google_2fa',
  'google_pwd',
  'heygen',
  'flow',
  'gmail',
  'outlook',
  'google',
  'email',
  'dreamina',
  'dreamina_G',
  'hailuo_G',
  'dola_G',
  'runninghub_G',
];
const renderRunIcon = (icon: RunIconSource, size: number) => {
  if (icon.type === 'iconify') {
    return <Icon icon={icon.name} width={size} height={size} style={icon.color ? { color: icon.color } : undefined} />;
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
  lastVerifiedTimestamp: number;
  lastOpenedTimestamp: number;
}
type Meta = { tags: string[]; note: string; badges?: string[]; thumbnails?: Array<{ id: string; data: string; label?: string }>; lastOpenTimeByGroup?: Record<string, number>; runningGroups?: string[] };
type SystemProfile = {
  directory: string;
  name?: string;
  gaiaName?: string;
  userName?: string;
  avatarUrl?: string;
  email?: string;
};

interface ColumnSettingsProps {
  columnVisibility: ColumnVisibility;
  toggleColumnVisibility: (key: keyof ColumnVisibility) => void;
  onReset: () => void;
}

const ColumnSettings = React.memo(({ columnVisibility, toggleColumnVisibility, onReset }: ColumnSettingsProps) => {
  const [open, setOpen] = useState(false);

  const items = useMemo(() => {
    const list = [
      { key: 'email', label: '邮箱' },
      { key: 'flowPoints', label: 'Flow 积分' },
      { key: 'flowResetTime', label: 'Flow 每日更新点数时间' },
      { key: 'flowLastUsed', label: 'Flow 最近使用(轮换池)' },
      { key: 'password', label: '密码' },
      { key: 'twoFactor', label: '二步验证码' },
      { key: 'groupTags', label: '分组标签' },
      { key: 'bookmarkTags', label: '书签标签' },
      { key: 'note', label: '备注' },
      { key: 'runStatus', label: '运行状态' },
      { key: 'openStatus', label: '打开状态' },
      { key: 'lastRunTime', label: '最新打开时间' },
      { key: 'openButton', label: '打开按钮' },
      { key: 'closeButton', label: '关闭按钮' },
      { key: 'menu', label: '自动登录软件菜单' },
      { key: 'badges', label: '用途标识' },
      { key: 'actions', label: '操作' },
      { key: 'ext', label: '插件' },
    ];

    const menuItems: any[] = list.map(item => ({
      key: item.key,
      label: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 100 }}>
          <Checkbox checked={columnVisibility[item.key as keyof ColumnVisibility]} />
          <span>{item.label}</span>
        </div>
      ),
      onClick: (e: any) => {
        e.domEvent.stopPropagation();
        toggleColumnVisibility(item.key as keyof ColumnVisibility);
      }
    }));

    menuItems.push({ type: 'divider' });
    menuItems.push({
      key: 'reset',
      label: '重置默认',
      onClick: onReset
    });

    return menuItems;
  }, [columnVisibility, toggleColumnVisibility, onReset]);

  return (
    <Dropdown
      menu={{ items }}
      open={open}
      onOpenChange={(nextOpen, info) => {
        if (info.source === 'menu') return;
        setOpen(nextOpen);
      }}
      trigger={['click']}
    >
      <Button
        type="text"
        size="small"
        icon={<Icon icon="mdi:cog" width={18} />}
        title="列展示设置"
      />
    </Dropdown>
  );
});

/* ===== 顶级分组管理 Modal（不依赖 GroupSplitLayout 的独立版本） ===== */
function TopLevelGroupModal({ open, onClose, groupList, writeGroups, readGroups, onUpdateGroup, appMessage }: {
  open: boolean;
  onClose: () => void;
  groupList: string[];
  writeGroups: (groups: string[]) => void;
  readGroups: () => string[];
  onUpdateGroup: (oldName: string, newName?: string) => Promise<void>;
  appMessage: any;
}) {
  const [groupName, setGroupName] = useState('');
  const [groups, setGroups] = useState<string[]>([]);
  const [detailMap, setDetailMap] = useState<Record<string, string>>({});
  const [quickGroupTarget, setQuickGroupTarget] = useState('');

  useEffect(() => {
    if (!open) return;
    const gs = groupList.length ? groupList : readGroups();
    setGroups(gs);
    try {
      setDetailMap(getGroupUrlMap());
    } catch {
      setDetailMap({});
    }
    try {
      setQuickGroupTarget(localStorage.getItem(QUICK_GROUP_TARGET_STORAGE_KEY) || '');
    } catch {
      setQuickGroupTarget('');
    }
  }, [open, groupList, readGroups]);

  const handleAdd = useCallback(() => {
    const name = (groupName || '').trim();
    if (!name || ['全部', '未分组'].includes(name)) { appMessage.warning('请输入有效的分组名称'); return; }
    if (groups.includes(name)) { appMessage.warning('分组已存在'); return; }
    const next = [...groups, name];
    writeGroups(next);
    setGroups(next);
    setGroupName('');
  }, [groupName, groups, writeGroups, appMessage]);

  const handleRename = useCallback((oldGroup: string) => {
    let nextVal = oldGroup;
    Modal.confirm({
      title: '重命名分组',
      content: (
        <Input
          defaultValue={oldGroup}
          autoFocus
          placeholder="请输入新分组名称"
          onChange={e => { nextVal = e.target.value; }}
        />
      ),
      okText: '确定',
      cancelText: '取消',
      onOk: async () => {
        const clean = (nextVal || '').trim();
        if (!clean || ['全部', '未分组'].includes(clean)) {
          appMessage.warning('请输入有效分组名称');
          throw new Error('Invalid group name');
        }
        if (clean === oldGroup) return;
        if (groups.includes(clean)) {
          appMessage.warning('分组名称已存在');
          throw new Error('Duplicate group name');
        }
        await onUpdateGroup(oldGroup, clean);
        setGroups(prev => prev.map(x => (x === oldGroup ? clean : x)));
        setDetailMap(getGroupUrlMap());
        if (quickGroupTarget === oldGroup) setQuickGroupTarget(clean);
        appMessage.success('分组已重命名（账号标签已同步更新）');
      },
    });
  }, [groups, onUpdateGroup, quickGroupTarget, appMessage]);

  return (
    <Modal
      open={open}
      title="分组标签设置"
      width={680}
      onOk={() => onClose()}
      onCancel={() => { onClose(); setGroupName(''); }}
      okText="完成"
      cancelText="取消"
    >
      <Space direction="vertical" style={{ width: '100%' }}>
        {/* 添加分组 */}
        <Space.Compact style={{ width: '100%' }}>
          <Input value={groupName} onChange={e => setGroupName(e.target.value)}
            placeholder="输入新分组名称" onPressEnter={handleAdd} />
          <Button type="primary" onClick={handleAdd}>添加</Button>
        </Space.Compact>

        {/* 分组列表（可拖拽、可重命名、可删除、可设置默认链接） */}
        <div style={{ maxHeight: 320, overflow: 'auto' }} className="p-base radius-4 border">
          <DragDropContext onDragEnd={(result: any) => {
            const { destination, source } = result;
            if (!destination || destination.index === source.index) return;
            const arr = Array.from(groups);
            const [mv] = arr.splice(source.index, 1);
            arr.splice(destination.index, 0, mv);
            writeGroups(arr);
            setGroups(arr);
          }}>
            <Droppable droppableId="top-level-group-list">
              {(provided) => (
                <div ref={provided.innerRef} {...provided.droppableProps}>
                  {groups.length ? groups.map((g, index) => (
                    <Draggable key={g} draggableId={g} index={index}>
                      {(p2) => (
                        <div ref={p2.innerRef} {...p2.draggableProps} {...p2.dragHandleProps}
                          style={{ ...p2.draggableProps.style as any, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 10px', borderBottom: '1px solid var(--color-border)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                            <span style={{ cursor: 'grab' }} className="text-subtle">⋮⋮</span>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g}</span>
                            {quickGroupTarget === g && (
                              <span style={{ fontSize: 12, color: '#1677ff', background: '#e6f4ff', borderRadius: 999, padding: '0 8px', flexShrink: 0 }}>
                                快捷分组
                              </span>
                            )}
                          </div>
                          <Space size={6}>
                            <Button
                              size="small"
                              type={quickGroupTarget === g ? 'primary' : 'default'}
                              onClick={() => {
                                try {
                                  localStorage.setItem(QUICK_GROUP_TARGET_STORAGE_KEY, g);
                                  window.dispatchEvent(new CustomEvent(QUICK_GROUP_TARGET_UPDATED_EVENT, { detail: { group: g } }));
                                } catch { }
                                setQuickGroupTarget(g);
                                appMessage.success(`已设「${g}」为快捷分组`);
                              }}
                            >
                              {quickGroupTarget === g ? '已设快捷' : '设为快捷'}
                            </Button>
                            <Input
                              size="small"
                              style={{ width: 210 }}
                              placeholder="默认链接（https://...）"
                              value={detailMap[g] || ''}
                              onChange={e => {
                                const val = e.target.value;
                                setDetailMap(prev => ({ ...prev, [g]: val }));
                              }}
                              onBlur={() => {
                                setGroupUrlMap(detailMap, { replace: true, sync: true });
                              }}
                            />
                            <Button size="small" onClick={() => handleRename(g)}>改名</Button>
                            <Button danger size="small" onClick={() => {
                              Modal.confirm({
                                title: '确认删除',
                                content: `确定删除分组"${g}"？账号会移出该分组（不影响账号所在的其他分组）。`,
                                onOk: async () => {
                                  await onUpdateGroup(g, undefined);
                                  setGroups(prev => prev.filter(x => x !== g));
                                  setDetailMap(getGroupUrlMap());
                                  if (quickGroupTarget === g) setQuickGroupTarget('');
                                  appMessage.success('分组已删除');
                                }
                              });
                            }}>删除</Button>
                          </Space>
                        </div>
                      )}
                    </Draggable>
                  )) : <span className="text-subtle">暂无分组</span>}
                  {provided.placeholder}
                </div>
              )}
            </Droppable>
          </DragDropContext>
        </div>
      </Space>
    </Modal>
  );
}

interface PresetLinksModalProps {
  open: boolean;
  onClose: () => void;
  presetLinks: PresetOpenLink[];
  onPresetLinksChange: (links: PresetOpenLink[]) => void;
  appMessage: any;
}

function PresetLinksModal({ open, onClose, presetLinks, onPresetLinksChange, appMessage }: PresetLinksModalProps) {
  const [newLabel, setNewLabel] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);

  const handleSave = () => {
    const label = newLabel.trim();
    const url = normalizeMultiUrls(newUrl);
    if (!label) {
      appMessage.warning('请输入链接名称');
      return;
    }
    if (!url) {
      appMessage.warning('请输入至少一个链接地址 (URL)');
      return;
    }

    const nextLinks = editingId
      ? presetLinks.map((p) => (p.id === editingId ? { ...p, name: label, url } : p))
      : [...presetLinks, { id: String(Date.now()), name: label, url }];
    setPresetOpenLinks(nextLinks);
    onPresetLinksChange(nextLinks);
    setNewLabel('');
    setNewUrl('');
    setEditingId(null);
    appMessage.success(editingId ? '已更新预设链接' : '添加预设成功');
  };

  const handleEdit = (item: PresetOpenLink) => {
    setEditingId(item.id);
    setNewLabel(item.name);
    setNewUrl(item.url);
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setNewLabel('');
    setNewUrl('');
  };

  const handleDelete = (id: string, name: string) => {
    Modal.confirm({
      title: '确认删除',
      content: `确定要删除预设链接「${name}」吗？`,
      okText: '确认',
      cancelText: '取消',
      onOk: () => {
        const nextLinks = presetLinks.filter(p => p.id !== id);
        setPresetOpenLinks(nextLinks);
        onPresetLinksChange(nextLinks);
        if (editingId === id) handleCancelEdit();

        const activeIds = parseActivePresetLinkIds(getActivePresetLinkId());
        if (activeIds.includes(id)) {
          const nextSerialized = serializeActivePresetLinkIds(activeIds.filter((x) => x !== id));
          setActivePresetLinkId(nextSerialized);
          window.dispatchEvent(new CustomEvent('ACTIVE_PRESET_LINK_CHANGED', { detail: { id: nextSerialized } }));
        }

        appMessage.success('删除预设成功');
      }
    });
  };

  return (
    <Modal
      open={open}
      title="预设打开链接配置"
      onOk={onClose}
      onCancel={onClose}
      okText="完成"
      cancelButtonProps={{ style: { display: 'none' } }}
      width={560}
    >
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <div style={{ background: '#f5f5f5', padding: 12, borderRadius: 6 }}>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            💡 支持单个链接或<strong>同时打开多个链接（每行填一个网址）</strong>。无论是打开谷歌浏览器还是火狐容器，都会按这里的列表一次性打开所有标签页。
          </Typography.Text>
        </div>

        <div className="border radius-4 p-base" style={{ padding: 12, background: 'var(--color-bg-container)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <Typography.Text strong>{editingId ? '编辑预设链接' : '添加新链接'}</Typography.Text>
            {editingId && (
              <Button size="small" type="link" onClick={handleCancelEdit} style={{ padding: 0 }}>
                取消编辑
              </Button>
            )}
          </div>
          <Space direction="vertical" style={{ width: '100%' }} size={8}>
            <Input
              placeholder="链接名称（如：Muse + 邮箱）"
              value={newLabel}
              onChange={e => setNewLabel(e.target.value)}
            />
            <Input.TextArea
              rows={3}
              placeholder={'每行填一个网址，可同时打开多个标签页，例如：\nhttps://muse.ai/\nhttps://mail.google.com/'}
              value={newUrl}
              onChange={e => setNewUrl(e.target.value)}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                当前已输入 {newUrl.split(/\r?\n/).map(s => s.trim()).filter(Boolean).length} 个链接
              </Typography.Text>
              <Button type="primary" onClick={handleSave}>
                {editingId ? '保存修改' : '添加'}
              </Button>
            </div>
          </Space>
        </div>

        <div>
          <Typography.Text strong style={{ display: 'block', marginBottom: 8 }}>已配置的预设（{presetLinks.length}）</Typography.Text>
          <div style={{ maxHeight: 240, overflowY: 'auto', border: '1px solid var(--color-border)', borderRadius: 4 }}>
            {presetLinks.length ? (
              <List
                size="small"
                dataSource={presetLinks}
                renderItem={item => {
                  const urls = String(item.url || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                  return (
                    <List.Item
                      actions={[
                        <Button key="edit" size="small" type="text" onClick={() => handleEdit(item)}>
                          编辑
                        </Button>,
                        <Button key="delete" danger size="small" type="text" onClick={() => handleDelete(item.id, item.name)}>
                          删除
                        </Button>,
                      ]}
                    >
                      <List.Item.Meta
                        title={
                          <Space size={6}>
                            <span>{item.name}</span>
                            {urls.length > 1 && <Tag color="blue" style={{ margin: 0 }}>{urls.length} 个链接</Tag>}
                          </Space>
                        }
                        description={
                          <div style={{ fontSize: 12, color: '#64748b' }}>
                            {urls.map((u, idx) => (
                              <div key={`${item.id}-${idx}`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 340 }} title={u}>
                                {urls.length > 1 ? `${idx + 1}. ` : ''}{u}
                              </div>
                            ))}
                          </div>
                        }
                      />
                    </List.Item>
                  );
                }}
              />
            ) : (
              <div style={{ padding: '24px 0', textAlign: 'center', color: '#bfbfbf' }}>暂无预设链接</div>
            )}
          </div>
        </div>
      </Space>
    </Modal>
  );
}

export default function Accounts() {
  const { message: appMessage } = App.useApp();
  const [msg, msgHolder] = message.useMessage();
  const [modal, modalHolder] = Modal.useModal();
  const miniSwitcher = useMiniSwitcher();

  const [searchText, setSearchText] = useState('');
  const handleSearch = useCallback((value: string) => setSearchText(value), []);
  const [onlyNotRunToday, setOnlyNotRunToday] = useState(false);

  const [forceUpdateCounter, setForceUpdateCounter] = useState(0);

  const [columnVisibility, setColumnVisibility] = useState<ColumnVisibility>(() => {
    try {
      const saved = localStorage.getItem('__COLUMN_VISIBILITY__');
      if (saved) {
        const parsed = JSON.parse(saved);
        // 兼容旧 fbCheckResult 列拆分：若新键尚未保存，继承旧 fbCheckResult 的显隐状态
        const migrated = { ...DEFAULT_COLUMN_VISIBILITY, ...parsed };
        if (parsed.fbBanStatus === undefined && parsed.fbCheckResult !== undefined) {
          migrated.fbBanStatus = Boolean(parsed.fbCheckResult);
        }
        if (parsed.gmailLoginStatus === undefined && parsed.fbCheckResult !== undefined) {
          migrated.gmailLoginStatus = Boolean(parsed.fbCheckResult);
        }
        return migrated;
      }
      return DEFAULT_COLUMN_VISIBILITY;
    } catch {
      return DEFAULT_COLUMN_VISIBILITY;
    }
  });

  const toggleColumnVisibility = useCallback((key: keyof ColumnVisibility) => {
    setColumnVisibility(prev => {
      const cur = prev[key] === undefined ? DEFAULT_COLUMN_VISIBILITY[key] : prev[key];
      const next = { ...prev, [key]: !cur };
      localStorage.setItem('__COLUMN_VISIBILITY__', JSON.stringify(next));
      return next;
    });
    setForceUpdateCounter((c) => c + 1);
  }, []);

  const showGroupTags = columnVisibility.groupTags;
  const showBookmarkTags = columnVisibility.bookmarkTags;

  const [selectedRowKeysState, setSelectedRowKeysState] = useState<React.Key[]>([]);
  const [isWaitToRun, setIsWaitToRun] = useState<boolean>(false);
  const [isCompact, setIsCompact] = useState<boolean>(true);
  const [rowHeight, setRowHeight] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('__ROW_HEIGHT__');
      return saved ? parseInt(saved, 10) : 36;
    } catch {
      return 36;
    }
  });
  const handleRowHeightChange = useCallback((val: number) => {
    setRowHeight(val);
    try {
      localStorage.setItem('__ROW_HEIGHT__', String(val));
    } catch {}
  }, []);
  const [layoutMode, setLayoutMode] = useState<'classic' | 'table' | 'detail'>(() => {
    try { return (localStorage.getItem('__LAYOUT_MODE__') as any) || 'table'; } catch { return 'table'; }
  });
  const [classicListPage, setClassicListPage] = useState(1);
  useEffect(() => { try { localStorage.setItem('__LAYOUT_MODE__', layoutMode); } catch { } }, [layoutMode]);

  // 分组管理 Modal 状态（提升到顶级以便新视图可以访问）
  const [quickGroupModalOpen, setQuickGroupModalOpen] = useState(false);
  const [quickGroupTarget, setQuickGroupTarget] = useState<string>(() => {
    try {
      return localStorage.getItem(QUICK_GROUP_TARGET_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });

  // 滚动位置保持相关状态
  const savedScrollPosition = useRef<number>(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isRestoringScrollRef = useRef<boolean>(false);


  const [openMap, setOpenMap] = useState<Record<number, boolean>>({});
  const [engineOpenMap, setEngineOpenMap] = useState<Record<number, { chrome: boolean; firefox: boolean }>>({});
  const [metaMap, setMetaMap] = useState<Record<number, Meta>>({});
  const [sortOrder, setSortOrder] = useState<Record<number, number>>({});

  const [colSortField, setColSortField] = useState<string | null>(() => {
    try { return localStorage.getItem('__COL_SORT_FIELD__') || null; } catch { return null; }
  });
  const [colSortOrder, setColSortOrder] = useState<'asc' | 'desc' | null>(() => {
    try { return (localStorage.getItem('__COL_SORT_ORDER__') as 'asc' | 'desc' | null) || null; } catch { return null; }
  });

  const handleSortChange = useCallback((field: string) => {
    let nextField: string | null = field;
    let nextOrder: 'asc' | 'desc' | null = 'asc';

    if (colSortField === field) {
      if (colSortOrder === 'asc') {
        nextOrder = 'desc';
      } else if (colSortOrder === 'desc') {
        nextField = null;
        nextOrder = null;
      }
    }

    setColSortField(nextField);
    setColSortOrder(nextOrder);
    try {
      if (nextField) {
        localStorage.setItem('__COL_SORT_FIELD__', nextField);
        localStorage.setItem('__COL_SORT_ORDER__', nextOrder || '');
      } else {
        localStorage.removeItem('__COL_SORT_FIELD__');
        localStorage.removeItem('__COL_SORT_ORDER__');
      }
    } catch {}
  }, [colSortField, colSortOrder]);

  // 当切换到经典视图时清空表头排序以允许拖拽
  useEffect(() => {
    if (layoutMode === 'classic') {
      setColSortField(null);
      setColSortOrder(null);
      try {
        localStorage.removeItem('__COL_SORT_FIELD__');
        localStorage.removeItem('__COL_SORT_ORDER__');
      } catch {}
    }
  }, [layoutMode]);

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

  const isActionsMenuOpenRef = useRef(false);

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
  const [tagMode, setTagMode] = useState<'any' | 'all'>('any');
  const isDragDisabled = !!colSortField;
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
  const [copyExtensionsOpen, setCopyExtensionsOpen] = useState(false);
  const [fbBanCheckOpen, setFbBanCheckOpen] = useState(false);

  const [usageHistoryOpen, setUsageHistoryOpen] = useState(false);
  const [isToolbarCollapsed, setIsToolbarCollapsed] = useState(false);

  // 插件图标显示状态
  const [extensionsCollapsed, setExtensionsCollapsed] = useState(() => {
    return localStorage.getItem('__EXTENSIONS_COLLAPSED__') === 'true';
  });
  const [extensionMap, setExtensionMap] = useState<Record<string, any[]>>({});
  const [extensionLoading, setExtensionLoading] = useState<Record<string, boolean>>({});
  const requestedExtensionsRef = useRef<Set<string>>(new Set());
  const visibleAutoEmailsRef = useRef<string[]>([]);

  // 浏览器历史记录状态
  const [historyMap, setHistoryMap] = useState<Record<string, { count: number; lastVisit?: number }>>({});
  const [historyLoading, setHistoryLoading] = useState<Record<string, boolean>>({});
  const requestedHistoryRef = useRef<Set<string>>(new Set());

  // 离线会话状态映射 { accountId: { status, label } }
  const [loginStatusMap, setLoginStatusMap] = useState<Record<number, { status: string; label: string }>>({});
  const checkedIdsRef = useRef<Set<number>>(new Set());

  // 系统账号（新视图使用）
  const [sysProfilesView, setSysProfilesView] = useState<SystemProfile[]>([]);
  const [sysStatesView, setSysStatesView] = useState<Record<string, boolean>>({});
  const [sysMetaView, setSysMetaView] = useState<Record<string, { tags: string[]; note: string }>>({});
  const [sysExtensionMapView, setSysExtensionMapView] = useState<Record<string, any[]>>({});
  const [sysExtensionLoadingView, setSysExtensionLoadingView] = useState<Record<string, boolean>>({});
  const requestedSystemDetailsRef = useRef<Set<string>>(new Set());
  const visibleSystemDirsRef = useRef<string[]>([]);

  // 全局历史弹窗状态（避免被列表刷新影响）
  const [historyModalEmail, setHistoryModalEmail] = useState<string | null>(null);

  // 标签颜色配置
  const [tagColors, setTagColors] = useState<Record<string, string>>(() => {
    try {
      const saved = localStorage.getItem(TAG_COLORS_STORAGE_KEY);
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  // 保存标签颜色
  const saveTagColor = useCallback((tagName: string, color: string) => {
    setTagColors(prev => {
      const next = { ...prev };
      if (color) {
        next[tagName] = color;
      } else {
        delete next[tagName];
      }
      localStorage.setItem(TAG_COLORS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  // 获取标签颜色
  const getTagColor = useCallback((tagName: string) => {
    return tagColors[tagName] || '';
  }, [tagColors]);

  // 标签颜色版本，用于触发 memo 行组件更新
  const tagColorsVersion = useMemo(() => Object.keys(tagColors).join(',') + Object.values(tagColors).join(','), [tagColors]);

  // 标签颜色选择弹窗状态
  const [colorModalTag, setColorModalTag] = useState<string | null>(null);

  // 预设打开链接状态与模态框控制
  const [presetLinks, setPresetLinks] = useState<PresetOpenLink[]>(() => getPresetOpenLinks());
  const [activePresetId, setActivePresetId] = useState<string>(() => getActivePresetLinkId());
  const [presetModalOpen, setPresetModalOpen] = useState(false);

  useEffect(() => {
    const handleActiveChange = (e: Event) => {
      const customEvent = e as CustomEvent<{ id: string }>;
      if (customEvent?.detail?.id) {
        setActivePresetId(customEvent.detail.id);
      }
    };
    window.addEventListener('ACTIVE_PRESET_LINK_CHANGED', handleActiveChange);

    const stored = getPresetOpenLinks();
    if (stored.length > 0) {
      setPresetLinks(stored);
    }

    return () => {
      window.removeEventListener('ACTIVE_PRESET_LINK_CHANGED', handleActiveChange);
    };
  }, []);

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
      } catch { }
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

  // 初始化加载标签候选（用于筛选显示）
  useEffect(() => {
    loadCandidateTags();
  }, []);

  // —— 分组视图（基于本地分组标签）——
  const [viewMode, setViewMode] = useState<'list' | 'group'>(() => 'group');
  // 用户类型：自动登录用户 / 系统用户
  const [userType, setUserType] = useState<'auto' | 'system'>(() => {
    try { return (localStorage.getItem('__USER_TYPE__') as any) || 'auto'; } catch { return 'auto'; }
  });
  useEffect(() => { try { localStorage.setItem('__USER_TYPE__', userType); } catch { } }, [userType]);
  useEffect(() => { setSelectedRowKeysState([]); }, [userType]);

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


  useEffect(() => { try { storageSetViewMode('group'); } catch { } }, []);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try { return getGroupCollapse(); } catch { return {}; }
  });
  function saveCollapse(next: Record<string, boolean>) {
    setCollapsed(next);
    try { setGroupCollapse(next); } catch { }
  }
  const { readGroups, writeGroups, groupList, groupSet, getAccountTags, isAccountInNamedGroup } =
    useGroupManager(metaMap, { storageKey: GROUP_TAG_STORAGE_KEY });

  useEffect(() => {
    if (!groupList.length) {
      if (quickGroupTarget) setQuickGroupTarget('');
      try { localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY); } catch { }
      return;
    }
    if (!quickGroupTarget || !groupList.includes(quickGroupTarget)) {
      const nextGroup = groupList[0] || '';
      setQuickGroupTarget(nextGroup);
      try {
        if (nextGroup) localStorage.setItem(QUICK_GROUP_TARGET_STORAGE_KEY, nextGroup);
        else localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY);
      } catch { }
    }
  }, [groupList, quickGroupTarget]);

  useEffect(() => {
    const syncQuickGroupTarget = (event?: Event) => {
      const customEvent = event as CustomEvent<{ group?: string }> | undefined;
      const nextGroup = typeof customEvent?.detail?.group === 'string'
        ? (customEvent.detail.group || '')
        : (() => {
          try { return localStorage.getItem(QUICK_GROUP_TARGET_STORAGE_KEY) || ''; } catch { return ''; }
        })();
      setQuickGroupTarget(nextGroup);
    };

    window.addEventListener(QUICK_GROUP_TARGET_UPDATED_EVENT, syncQuickGroupTarget as EventListener);
    return () => {
      window.removeEventListener(QUICK_GROUP_TARGET_UPDATED_EVENT, syncQuickGroupTarget as EventListener);
    };
  }, []);

  // 全局分组与主进程 IPC 权威同步（以主进程 lowDb 为唯一权威源，禁止把旧本地缓存盲目并集合并复活老空组）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const localGroups = readGroups();
        const remoteGroups = await IPC.send('getGroups').catch(() => null as string[] | null);
        if (!cancelled) {
          if (Array.isArray(remoteGroups) && remoteGroups.length > 0) {
            writeGroups(remoteGroups, { sync: false });
          } else if (Array.isArray(remoteGroups) && remoteGroups.length === 0 && localGroups.length > 0) {
            // 仅当主进程为空而本地有初始分组时做一次初始化上传
            IPC.send('syncGroups', localGroups);
          }
        }

        const localUrls = getGroupUrlMap();
        const remoteUrls = await IPC.send('getGroupUrls').catch(() => null as Record<string, string> | null);
        if (!cancelled) {
          if (remoteUrls && Object.keys(remoteUrls).length > 0) {
            setGroupUrlMap(remoteUrls, { sync: false });
          } else if (Object.keys(localUrls).length > 0) {
            IPC.send('syncGroupUrls', localUrls);
          }
        }

        const localLinks = getPresetOpenLinks();
        const remoteLinks: PresetOpenLink[] = (await IPC.send('getPresetOpenLinks').catch(() => [])) || [];
        if (!cancelled) {
          if (remoteLinks.length > localLinks.length) {
            setPresetOpenLinks(remoteLinks);
            setPresetLinks(remoteLinks);
          } else if (localLinks.length > 0) {
            IPC.send('syncPresetOpenLinks', localLinks);
          }
        }
      } catch {}
    })();

    const removerGroups = IPC.on('groupsChange', (newGroups: any) => {
      if (Array.isArray(newGroups)) {
        writeGroups(newGroups, { sync: false });
      }
    });
    const removerLinks = IPC.on('widgetLinksChange' as any, async () => {
      try {
        const latestUrls = await IPC.send('getGroupUrls');
        if (latestUrls && typeof latestUrls === 'object') {
          setGroupUrlMap(latestUrls, { sync: false });
        }
      } catch {}
    });
    return () => {
      cancelled = true;
      removerGroups();
      removerLinks();
    };
  }, [readGroups, writeGroups]);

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

  // 新视图：系统账号数据加载与状态轮询
  useEffect(() => {
    if (userType !== 'system') return;
    let mounted = true;
    (async () => {
      try {
        const list = await IPC.send('getSystemChromeProfiles');
        if (!mounted) return;
        const arr = Array.isArray(list) ? list : [];
        setSysProfilesView(arr);
        if (!arr.length) {
          setSysMetaView({});
          setSysStatesView({});
        }
      } catch {
        if (mounted) {
          setSysProfilesView([]);
          setSysMetaView({});
          setSysStatesView({});
        }
      }
    })();
    return () => { mounted = false; };
  }, [userType]);

  useEffect(() => {
    if (userType !== 'system') return;

    const timer = setInterval(async () => {
      const dirs = visibleSystemDirsRef.current;
      if (!dirs.length) return;
      try {
        const st = await IPC.send('getSystemProfileOpenStates', dirs);
        setSysStatesView((prev) => ({ ...prev, ...(st || {}) }));
      } catch { }
    }, 5000);

    const onSysMetaUpdated = async (e: any) => {
      try {
        const dir = e?.detail?.directory;
        if (dir) {
          const m = await IPC.send('getSystemProfileMeta', [dir]);
          setSysMetaView((prev) => ({ ...prev, ...(m || {}) }));
        } else {
          const m = await IPC.send('getSystemProfileMeta', visibleSystemDirsRef.current);
          setSysMetaView((prev) => ({ ...prev, ...(m || {}) }));
        }
      } catch { }
    };
    window.addEventListener('SYS_META_UPDATED', onSysMetaUpdated as any);

    return () => {
      clearInterval(timer);
      window.removeEventListener('SYS_META_UPDATED', onSysMetaUpdated as any);
    };
  }, [userType, sysProfilesView]);

  // 只加载当前可见账号的插件数据，支持强制刷新（安装/复制插件或关窗后自动更新）。
  const loadVisibleExtensions = useCallback(async (visibleEmails: string[], forceRefresh = false) => {
    const emails = Array.from(new Set(visibleEmails.filter(Boolean)))
      .filter((email) => forceRefresh || !requestedExtensionsRef.current.has(email));
    if (!emails.length) return;
    emails.forEach((email) => requestedExtensionsRef.current.add(email));

    // 批量加载，限制并发
    const BATCH_SIZE = 3;
    const results: Record<string, any[]> = {};

    for (let i = 0; i < emails.length; i += BATCH_SIZE) {
      const batch = emails.slice(i, i + BATCH_SIZE);

      // 设置 loading 状态
      setExtensionLoading(prev => {
        const next = { ...prev };
        batch.forEach(email => { next[email] = true; });
        return next;
      });

      const promises = batch.map(async (email) => {
        try {
          const exts = await IPC.send('getProfileExtensions', email);
          return { email, extensions: exts || [] };
        } catch {
          return { email, extensions: [] };
        }
      });

      const batchResults = await Promise.all(promises);
      batchResults.forEach(({ email, extensions }) => {
        results[email] = extensions;
      });

      // 每批完成后更新状态
      setExtensionMap(prev => ({ ...prev, ...results }));
      setExtensionLoading(prev => {
        const next = { ...prev };
        batch.forEach(email => { next[email] = false; });
        return next;
      });
      await yieldToRenderer();
    }
  }, []);

  const refreshAccountExtensions = useCallback(async (targetEmails?: string[]) => {
    if (userType === 'system') {
      const dirs = visibleSystemDirsRef.current.slice();
      if (!dirs.length) return;
      const BATCH_SIZE = 6;
      for (let i = 0; i < dirs.length; i += BATCH_SIZE) {
        const batch = dirs.slice(i, i + BATCH_SIZE);
        try {
          const extRes = await IPC.send('getSystemProfileExtensions', batch);
          setSysExtensionMapView((prev) => ({ ...prev, ...(extRes || {}) }));
        } catch {}
      }
      return;
    }
    const list = targetEmails && targetEmails.length > 0
      ? Array.from(new Set(targetEmails.filter(Boolean)))
      : visibleAutoEmailsRef.current.slice();
    if (!list.length) return;
    list.forEach((email) => requestedExtensionsRef.current.delete(email));
    await loadVisibleExtensions(list, true);
  }, [userType, loadVisibleExtensions]);

  useEffect(() => {
    const off = IPC.on('profileExtensionsChange', (emails?: string[]) => {
      void refreshAccountExtensions(Array.isArray(emails) && emails.length ? emails : undefined);
    });
    return () => { off?.(); };
  }, [refreshAccountExtensions]);

  // 只加载当前可见账号的浏览历史统计，并在本次运行中缓存。
  const loadVisibleHistory = useCallback(async (visibleEmails: string[]) => {
    const emails = Array.from(new Set(visibleEmails.filter(Boolean)))
      .filter((email) => !requestedHistoryRef.current.has(email));
    if (!emails.length) return;
    emails.forEach((email) => requestedHistoryRef.current.add(email));

    // 批量加载
    const BATCH_SIZE = 3;

    for (let i = 0; i < emails.length; i += BATCH_SIZE) {
      const batch = emails.slice(i, i + BATCH_SIZE);

      setHistoryLoading(prev => {
        const next = { ...prev };
        batch.forEach(email => { next[email] = true; });
        return next;
      });

      const promises = batch.map(async (email) => {
        try {
          const stats = await IPC.send('getBrowserHistorySummary', email);
          return {
            email,
            count: stats?.totalUrls || 0,
            lastVisit: stats?.latestVisitTimestamp || undefined
          };
        } catch {
          return { email, count: 0 };
        }
      });

      const batchResults = await Promise.all(promises);
      const results: Record<string, { count: number; lastVisit?: number }> = {};
      batchResults.forEach(({ email, count, lastVisit }) => {
        results[email] = { count, lastVisit };
      });

      setHistoryMap(prev => ({ ...prev, ...results }));
      setHistoryLoading(prev => {
        const next = { ...prev };
        batch.forEach(email => { next[email] = false; });
        return next;
      });
      await yieldToRenderer();
    }
  }, []);

  const loadVisibleSessions = useCallback(async (visibleRows: any[]) => {
    const uncheckedIds = visibleRows
      .map((row) => Number(row.id))
      .filter((id) => Number.isFinite(id) && !checkedIdsRef.current.has(id));
    if (!uncheckedIds.length) return;
    uncheckedIds.forEach((id) => checkedIdsRef.current.add(id));

    setLoginStatusMap((prev) => {
      const next = { ...prev };
      uncheckedIds.forEach((id) => { next[id] = { status: 'checking', label: '检测中...' }; });
      return next;
    });

    const BATCH_SIZE = 5;
    for (let i = 0; i < uncheckedIds.length; i += BATCH_SIZE) {
      const batch = uncheckedIds.slice(i, i + BATCH_SIZE);
      try {
        const results = await IPC.send('checkLoginSessions', batch);
        setLoginStatusMap((prev) => {
          const next = { ...prev };
          for (const result of results) next[result.id] = { status: result.status, label: result.label };
          return next;
        });
      } catch {
        batch.forEach((id) => checkedIdsRef.current.delete(id));
      }
      await yieldToRenderer();
    }
  }, []);

  const loadVisibleAccountData = useCallback((rows: any[]) => {
    const visibleRows = rows.filter((row) => row?.email && Number.isFinite(Number(row.id)));
    if (!visibleRows.length) return;

    const emails = visibleRows.map((row) => String(row.email));
    visibleAutoEmailsRef.current = Array.from(new Set(emails));
    void loadVisibleExtensions(emails);
    void loadVisibleHistory(emails);
    void loadVisibleSessions(visibleRows);
  }, [loadVisibleExtensions, loadVisibleHistory, loadVisibleSessions]);

  // 插件列筛选：加载当前范围内全部账号的插件（已加载过的会自动跳过）
  const loadExtensionsForAuto = useCallback((rows: any[]) => {
    void loadVisibleExtensions(rows.map((row) => String(row?.email || '')).filter(Boolean));
  }, [loadVisibleExtensions]);

  const loadVisibleSystemAccountData = useCallback((rows: any[]) => {
    const dirs = Array.from(new Set(rows.map((row) => String(row?.id || '')).filter(Boolean)));
    visibleSystemDirsRef.current = dirs;
    const pending = dirs.filter((dir) => !requestedSystemDetailsRef.current.has(dir));
    if (!pending.length) return;
    pending.forEach((dir) => requestedSystemDetailsRef.current.add(dir));

    void (async () => {
      const BATCH_SIZE = 10;
      for (let i = 0; i < pending.length; i += BATCH_SIZE) {
        const batch = pending.slice(i, i + BATCH_SIZE);
        setSysExtensionLoadingView((prev) => {
          const next = { ...prev };
          batch.forEach((dir) => { next[dir] = true; });
          return next;
        });
        try {
          const [meta, states, extensions] = await Promise.all([
            IPC.send('getSystemProfileMeta', batch),
            IPC.send('getSystemProfileOpenStates', batch),
            IPC.send('getSystemProfileExtensions', batch),
          ]);
          setSysMetaView((prev) => ({ ...prev, ...(meta || {}) }));
          setSysStatesView((prev) => ({ ...prev, ...(states || {}) }));
          setSysExtensionMapView((prev) => ({ ...prev, ...(extensions || {}) }));
        } catch {
          batch.forEach((dir) => requestedSystemDetailsRef.current.delete(dir));
        } finally {
          setSysExtensionLoadingView((prev) => {
            const next = { ...prev };
            batch.forEach((dir) => { next[dir] = false; });
            return next;
          });
        }
        await yieldToRenderer();
      }
    })();
  }, []);

  // 系统账号的插件筛选：复用详情加载，但不改变“可见目录”轮询范围
  const loadExtensionsForSystem = useCallback((rows: any[]) => {
    const prevVisible = visibleSystemDirsRef.current;
    loadVisibleSystemAccountData(rows);
    visibleSystemDirsRef.current = prevVisible;
  }, [loadVisibleSystemAccountData]);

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
    if (!allIds.length) {
      setOpenMap((prev) => (Object.keys(prev).length ? {} : prev));
      setEngineOpenMap((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    try {
      const engineStates = await IPC.send('getBrowserEngineOpenStates', allIds);
      const mergedOpen: Record<number, boolean> = {};
      for (const [idStr, st] of Object.entries(engineStates || {})) {
        mergedOpen[Number(idStr)] = Boolean(st?.chrome || st?.firefox);
      }
      setEngineOpenMap((prev) => (isEqual(prev, engineStates) ? prev : engineStates));
      setOpenMap((prev) => (isEqual(prev, mergedOpen) ? prev : mergedOpen));
    } catch {
      await handleRefresh(setOpenMap, 'getBrowserOpenStates');
    }
  };

  // 安全刷新 Meta：合并 lastOpenTimeByGroup（取最大值），其余字段以服务器为准
  const refreshMetaSafe = async (silent = false) => {
    if (silent && (isAnyNoteEditingRef.current || isActionsMenuOpenRef.current)) return;

    if (!allIds.length) {
      setMetaMap((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }

    try {
      const remoteMeta: Record<number, AccountMeta> = await IPC.send('getAccountMeta', allIds);
      setMetaMap((prev) => {
        const merged: Record<number, AccountMeta> = {};
        const allKeys = new Set([...Object.keys(prev), ...Object.keys(remoteMeta)].map(Number));

        for (const id of allKeys) {
          const local = prev[id];
          const remote = remoteMeta[id];

          if (!remote) {
            if (local) merged[id] = local;
            continue;
          }

          if (!local) {
            merged[id] = remote;
            continue;
          }

          const mergedTimes: Record<string, number> = {};
          const localTimes = local.lastOpenTimeByGroup || {};
          const remoteTimes = remote.lastOpenTimeByGroup || {};
          const groups = new Set([...Object.keys(localTimes), ...Object.keys(remoteTimes)]);
          groups.forEach((g) => {
            mergedTimes[g] = Math.max(localTimes[g] || 0, remoteTimes[g] || 0);
          });

          // 如果远程没有 runningGroups (可能是后端未更新)，则保留本地的
          const mergedRunningGroups = remote.runningGroups !== undefined ? remote.runningGroups : local.runningGroups;

          merged[id] = {
            ...remote,
            lastOpenTimeByGroup: Object.keys(mergedTimes).length ? mergedTimes : undefined,
            runningGroups: mergedRunningGroups
          };
        }

        return isEqual(prev, merged) ? prev : merged;
      });
    } catch (error: any) {
      if (silent) {
        console.warn('Silent meta refresh failed:', error);
      } else {
        appMessage.error(error?.message || String(error));
      }
    }
  };

  const refreshMeta = async () => refreshMetaSafe(false);

  useEffect(() => {
    refreshOpenStates();
    refreshMetaSafe();
    const t1 = setInterval(() => {
      // 浏览器打开状态变化频繁，只轮询轻量状态；Meta 由变更事件触发。
      if (!isAnyNoteEditingRef.current) {
        silentRefreshOpenStates();
      }
    }, 5000);
    return () => { clearInterval(t1); };
  }, [allIds]);

  useEffect(() => {
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const remover = IPC.on('accountDataChange', () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        mutate();
        refreshOpenStates();
      }, 250);
    });
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      remover();
    };
  }, [allIds]);

  useEffect(() => {
    const remover = IPC.on('accountMetaChange', async (id) => {
      if (!Number.isFinite(id)) {
        await refreshMetaSafe(true);
        return;
      }
      try {
        const changed = await IPC.send('getAccountMeta', [Number(id)]);
        setMetaMap((prev) => ({ ...prev, ...changed }));
      } catch { }
    });
    return () => remover();
  }, [allIds]);

  // 创建一个不刷新状态的版本，用于在分组模式下保持状态
  const silentRefreshOpenStates = async () => {
    // 如果正在编辑备注，暂停刷新
    if (isAnyNoteEditingRef.current || isActionsMenuOpenRef.current) return;

    if (!allIds.length) {
      setOpenMap((prev) => (Object.keys(prev).length ? {} : prev));
      setEngineOpenMap((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    try {
      const engineStates = await IPC.send('getBrowserEngineOpenStates', allIds);
      const mergedOpen: Record<number, boolean> = {};
      for (const [idStr, st] of Object.entries(engineStates || {})) {
        mergedOpen[Number(idStr)] = Boolean(st?.chrome || st?.firefox);
      }
      setEngineOpenMap((prev) => (isEqual(prev, engineStates) ? prev : engineStates));
      setOpenMap((prev) => (isEqual(prev, mergedOpen) ? prev : mergedOpen));
    } catch (error) {
      if (viewMode === 'group') {
        console.warn('Silent refresh failed:', error);
      } else {
        await handleRefresh(setOpenMap, 'getBrowserOpenStates');
      }
    }
  };

  // 搜索过滤（不包含排序，避免编辑标签时重新排序）
  const prevDataRef = useRef<AccountData[]>();
  const getCurrentSelectedGroup = useCallback(() => {
    try {
      const g = localStorage.getItem('selectedGroup');
      const trimmed = (g || '').trim();
      return trimmed || '全部';
    } catch {
      return '全部';
    }
  }, []);

  const getLastOpenTimestampForFilter = useCallback(
    (acc: AccountData) => {
      const meta = metaMap[acc.id];
      const baseTs = acc.lastOpenedTimestamp || 0;
      const byGroup = meta?.lastOpenTimeByGroup || {};
      const groupMax = Object.keys(byGroup).length ? Math.max(...Object.values(byGroup)) : 0;

      // 分组模式：只看当前分组的时间，没有记录则视为未运行
      if (viewMode === 'group') {
        const currentGroup = getCurrentSelectedGroup();
        if (currentGroup && currentGroup !== '全部') {
          return byGroup[currentGroup] || 0;
        }
        // “全部”分组下沿用全局最大时间
        return Math.max(baseTs, groupMax);
      }

      // 列表/非分组模式：取所有分组/全局时间的最大值
      return Math.max(baseTs, groupMax);
    },
    [metaMap, viewMode, getCurrentSelectedGroup],
  );

  const filteredData = useMemo(() => {
    let newData: AccountData[] = [];
    if (!data) {
      newData = [];
    } else if (!searchText.trim()) {
      newData = data;
    } else {
      const kw = searchText.toLowerCase();
      newData = (data as AccountData[]).filter((a) => {
        const cleanNote = metaMap[a.id]?.note ? metaMap[a.id].note.replace(/<[^>]*>/g, '') : '';
        return a.email.toLowerCase().includes(kw) ||
          a.status.toLowerCase().includes(kw as any) ||
          (a.logs || '').toLowerCase().includes(kw) ||
          cleanNote.toLowerCase().includes(kw) ||
          (metaMap[a.id]?.tags || []).join(',').toLowerCase().includes(kw);
      });
    }

    // 筛选今日未运行
    if (onlyNotRunToday) {
      const todayStart = dayjs().startOf('day').valueOf();
      newData = newData.filter((a) => getLastOpenTimestampForFilter(a) < todayStart);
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
  }, [data, searchText, metaMap, tagFilter, tagMode, onlyNotRunToday]);

  // 排序后的数据（使用独立的排序状态，完全避免编辑标签时重新排序）
  const sortedData = useMemo(() => {
    const arr = (filteredData || []).slice();
    if (colSortField && colSortOrder) {
      console.log('[Sort Debug] Active sort:', colSortField, colSortOrder);
      console.log('[Sort Debug] Original order (emails):', arr.map(x => x.email));
      arr.sort((a, b) => {
        let valA: any = '';
        let valB: any = '';

        if (colSortField === 'email') {
          valA = a.email || '';
          valB = b.email || '';
        } else if (colSortField === 'lastRunTime') {
          valA = Math.max(a.lastOpenedTimestamp || 0, historyMap?.[a.email]?.lastVisit || 0);
          valB = Math.max(b.lastOpenedTimestamp || 0, historyMap?.[b.email]?.lastVisit || 0);
        } else if (colSortField === 'runStatus') {
          valA = getAccountStatusLabel(a.status || 'waiting', a.lastVerifiedTimestamp, a.logs);
          valB = getAccountStatusLabel(b.status || 'waiting', b.lastVerifiedTimestamp, b.logs);
        } else if (colSortField === 'password') {
          valA = a.password || '';
          valB = b.password || '';
        } else if (colSortField === 'twoFactor') {
          valA = a.twoFactorCode || '';
          valB = b.twoFactorCode || '';
        } else if (colSortField === 'note') {
          valA = (metaMap[a.id]?.note || '').replace(/<[^>]*>/g, '');
          valB = (metaMap[b.id]?.note || '').replace(/<[^>]*>/g, '');
        } else if (colSortField === 'badges') {
          valA = (metaMap[a.id]?.badges || []).join(',');
          valB = (metaMap[b.id]?.badges || []).join(',');
        } else if (colSortField === 'groupTags') {
          valA = (metaMap[a.id]?.tags || []).join(',');
          valB = (metaMap[b.id]?.tags || []).join(',');
        } else {
          valA = (a as any)[colSortField] || '';
          valB = (b as any)[colSortField] || '';
        }

        if (valA === valB) {
          return a.id - b.id;
        }

        if (typeof valA === 'string' && typeof valB === 'string') {
          const cmp = valA.localeCompare(valB, 'zh');
          return colSortOrder === 'asc' ? cmp : -cmp;
        } else {
          const cmp = valA < valB ? -1 : 1;
          return colSortOrder === 'asc' ? cmp : -cmp;
        }
      });
      console.log('[Sort Debug] Sorted order (emails):', arr.map(x => x.email));
      return arr;
    }

    arr.sort((a, b) => {
      const orderA = sortOrder[a.id] ?? Number.POSITIVE_INFINITY;
      const orderB = sortOrder[b.id] ?? Number.POSITIVE_INFINITY;
      if (orderA !== orderB) return orderA - orderB;
      return a.id - b.id;
    });
    return arr;
  }, [filteredData, sortOrder, colSortField, colSortOrder, historyMap, metaMap]);

  const classicListPageData = useMemo(() => {
    const start = (classicListPage - 1) * CLASSIC_LIST_PAGE_SIZE;
    return sortedData.slice(start, start + CLASSIC_LIST_PAGE_SIZE);
  }, [classicListPage, sortedData]);
  useEffect(() => {
    const lastPage = Math.max(1, Math.ceil(sortedData.length / CLASSIC_LIST_PAGE_SIZE));
    if (classicListPage > lastPage) setClassicListPage(lastPage);
  }, [classicListPage, sortedData.length]);
  useEffect(() => {
    if (layoutMode === 'classic' && viewMode === 'list' && userType === 'auto') {
      loadVisibleAccountData(classicListPageData);
    }
  }, [classicListPageData, layoutMode, loadVisibleAccountData, userType, viewMode]);

  // 系统账号映射到新视图统一数据结构
  const systemAllData = useMemo(() => {
    return (sysProfilesView || []).map((p) => {
      const dir = p.directory;
      const displayEmail = p.email || p.userName || p.gaiaName || p.name || dir;
      return {
        id: dir as any,
        email: displayEmail || dir,
        password: '',
        twoFactorCode: '',
        status: sysStatesView[dir] ? 'success' : 'waiting',
        logs: '',
        lastLoginTimestamp: 0,
        lastVerifiedTimestamp: 0,
        lastOpenedTimestamp: 0,
      } as any;
    });
  }, [sysProfilesView, sysStatesView]);

  const systemFilteredData = useMemo(() => {
    let rows = systemAllData;

    if (searchText.trim()) {
      const kw = searchText.toLowerCase();
      rows = rows.filter((r: any) => {
        const dir = String(r.id || '').toLowerCase();
        const note = (sysMetaView[String(r.id)]?.note || '').toLowerCase();
        const tags = (sysMetaView[String(r.id)]?.tags || []).join(',').toLowerCase();
        return (
          String(r.email || '').toLowerCase().includes(kw) ||
          dir.includes(kw) ||
          note.includes(kw) ||
          tags.includes(kw)
        );
      });
    }

    if (tagFilter.length) {
      rows = rows.filter((r: any) => {
        const safe = stripOrdTags(sysMetaView[String(r.id)]?.tags || []);
        return tagMode === 'all' ? tagFilter.every((x) => safe.includes(x)) : tagFilter.some((x) => safe.includes(x));
      });
    }

    return rows;
  }, [systemAllData, searchText, sysMetaView, tagFilter, tagMode]);

  const systemSortedData = useMemo(() => {
    const arr = (systemFilteredData || []).slice();
    if (colSortField && colSortOrder) {
      console.log('[System Sort Debug] Active sort:', colSortField, colSortOrder);
      console.log('[System Sort Debug] Original order (emails):', arr.map(x => x.email));
      arr.sort((a: any, b: any) => {
        let valA: any = '';
        let valB: any = '';

        if (colSortField === 'email') {
          valA = a.email || '';
          valB = b.email || '';
        } else if (colSortField === 'lastRunTime') {
          valA = a.lastOpenedTimestamp || 0;
          valB = b.lastOpenedTimestamp || 0;
        } else if (colSortField === 'runStatus') {
          valA = a.status || '';
          valB = b.status || '';
        } else if (colSortField === 'note') {
          valA = (sysMetaView[String(a.id)]?.note || '').replace(/<[^>]*>/g, '');
          valB = (sysMetaView[String(b.id)]?.note || '').replace(/<[^>]*>/g, '');
        } else if (colSortField === 'groupTags') {
          valA = (sysMetaView[String(a.id)]?.tags || []).join(',');
          valB = (sysMetaView[String(b.id)]?.tags || []).join(',');
        } else {
          valA = a[colSortField] || '';
          valB = b[colSortField] || '';
        }

        if (valA === valB) return String(a.id).localeCompare(String(b.id));

        if (typeof valA === 'string' && typeof valB === 'string') {
          const cmp = valA.localeCompare(valB, 'zh');
          return colSortOrder === 'asc' ? cmp : -cmp;
        } else {
          const cmp = valA < valB ? -1 : 1;
          return colSortOrder === 'asc' ? cmp : -cmp;
        }
      });
      console.log('[System Sort Debug] Sorted order (emails):', arr.map(x => x.email));
      return arr;
    }

    arr.sort((a: any, b: any) => String(a.email || '').localeCompare(String(b.email || '')));
    return arr;
  }, [systemFilteredData, colSortField, colSortOrder, sysMetaView]);

  const systemMetaMapForView = useMemo(() => {
    const out: Record<string, { tags: string[]; note: string }> = {};
    (sysProfilesView || []).forEach((p) => {
      out[p.directory] = sysMetaView[p.directory] || { tags: [], note: '' };
    });
    return out;
  }, [sysProfilesView, sysMetaView]);

  const systemOpenMapForView = useMemo(() => {
    const out: Record<string, boolean> = {};
    (sysProfilesView || []).forEach((p) => {
      out[p.directory] = !!sysStatesView[p.directory];
    });
    return out;
  }, [sysProfilesView, sysStatesView]);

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

  const shouldBuildGroupedRows = layoutMode === 'classic' && viewMode === 'group';

  // —— 分组索引与渲染（仅经典分组模式启用）——
  const groupedIndex = useMemo(() => {
    if (!shouldBuildGroupedRows) {
      return {
        byGroup: {} as Record<string, number[]>,
        rest: [] as number[],
        baseMap: {} as Record<number, any>,
      };
    }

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
  }, [shouldBuildGroupedRows, sortedData, groupList, getAccountTags]);

  const groupedRows = useMemo(() => {
    if (!shouldBuildGroupedRows) return [];

    const out: any[] = [];
    for (const name of groupList) {
      const ids = groupedIndex.byGroup[name] || [];
      const isCol = !!collapsed[name];
      const todayStart = dayjs().startOf('day').valueOf();
      const openedTodayCount = ids.filter(id => {
        const acc = groupedIndex.baseMap[id];
        return acc && acc.lastOpenedTimestamp >= todayStart;
      }).length;
      out.push({ __group: true, key: `grp:${name}`, name, count: ids.length, collapsed: isCol, openedTodayCount });
      if (!isCol) out.push(...ids.map((id) => ({ ...(groupedIndex.baseMap[id] || { id }), __rowKey: `${id}#${name}` })));
    }
    const restName = '未分组';
    const restIds = groupedIndex.rest || [];
    const restCol = !!collapsed[restName];
    out.push({ __group: true, key: `grp:${restName}`, name: restName, count: restIds.length, collapsed: restCol });
    if (!restCol) out.push(...restIds.map((id) => ({ ...(groupedIndex.baseMap[id] || { id }), __rowKey: `${id}#${restName}` })));
    return out;
  }, [shouldBuildGroupedRows, groupedIndex, collapsed, groupList]);

  // 左右分栏分组模式：使用稳定的状态管理
  // 依赖留空，组件引用保持稳定，避免刷新时重挂载导致闪烁
  const GroupSplitLayout = React.useMemo<React.FC<any>>(() => {
    return function GroupSplitLayoutInner({
      candidateBk, candidateGrp, defaultPageSize,
      columnVisibility, toggleColumnVisibility,
      onlyNotRunToday, setOnlyNotRunToday,
      setForceUpdateCounter,
      sortedData, groupedRows,
      metaMap, setMetaMap,
      selectedRowKeys, setSelectedRowKeys,
      userType, setUserType,
      groupList, writeGroups, groupSet,
      getAccountTags, isAccountInNamedGroup, getGroupMemberCount,
      updateSelectionByGroup,
      saveCollapse, collapsed,
      RenderRowCard, RenderRowCompact,
      isCompact, onVisibleAccountsChange
    }: any) {
      const containerRef = scrollContainerRef;
      const [isGroupListCollapsed, setIsGroupListCollapsed] = useState(true);
      const [selectedGroup, setSelectedGroup] = useState<string>(() => {
        // 从localStorage读取上次选择的分组，默认为'全部'
        const saved = localStorage.getItem('selectedGroup') || '全部';
        const trimmed = saved.trim();
        return trimmed || '全部';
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
        } catch { }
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
          try { localStorage.setItem(PAGE_SIZE_STORAGE_KEY, pageSize.toString()); } catch { }
        } else {
          try { localStorage.removeItem(PAGE_SIZE_STORAGE_KEY); } catch { }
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
          .map((value) => ({ label: `${value} 条`, value }));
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
      // 同步顶级状态到嵌套状态
      useEffect(() => { if (quickGroupModalOpen) { setQuickGroupModalVisible(true); } }, [quickGroupModalOpen]);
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
        setCollapseAuto(prev => { const n = !prev; try { localStorage.setItem('__COL_AUTO__', n ? '1' : '0'); } catch { } return n; });
      }, []);
      const toggleCollapseSystem = useCallback(() => {
        setCollapseSystem(prev => { const n = !prev; try { localStorage.setItem('__COL_SYS__', n ? '1' : '0'); } catch { } return n; });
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
        let nextType: 'auto' | 'system' = userType;
        let pureGroup = (group || '').trim();
        if (group.includes('#')) {
          const [cat, nameRaw] = group.split('#');
          const name = (nameRaw || '').trim();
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
            defaultUrl =
              localStorage.getItem(`group_default_url_${pureGroup}`) ||
              localStorage.getItem(`group_default_url_${pureGroup} `) ||
              '';
          }
        }

        const activePresetUrl = resolveActivePresetUrls();

        const urlToOpen = activePresetUrl || defaultUrl;

        if (urlToOpen && urlToOpen.trim() && nextType === 'auto') {
          // 延迟执行，确保状态更新完成
          setTimeout(async () => {
            const filteredData =
              pureGroup === '全部'
                ? sortedData || []
                : (sortedData || []).filter((item) => isAccountInNamedGroup(item.id, pureGroup));

            if (filteredData.length > 0) {
              // 找到第一个匹配的账号并按分组默认链接/预设链接打开
              const firstAccount = filteredData[0];
              if (firstAccount?.id) {
                const normalizedUrl = normalizeMultiUrls(urlToOpen);
                const notRegistered = await IPC.send('openBrowsersByIds', [firstAccount.id], { [firstAccount.id]: normalizedUrl });
                if (notRegistered.length) {
                  appMessage.warning('该分组首个账号打开失败');
                } else {
                  await silentRefreshOpenStates();
                  setTimeout(silentRefreshOpenStates, 800);
                }
              }
            }
          }, 100);
        }
        // 触发状态刷新，确保系统用户侧即时更新
        setForceRefresh(v => v + 1);
      }, [userType, selectedGroup, sortedData, isAccountInNamedGroup, appMessage, silentRefreshOpenStates]);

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
            currentUrl = localStorage.getItem(`group_default_url_${groupName} `) || '';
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

            if (newGroupName === oldGroupName) { setGroupModalVisible(false); return; }
            const renameResult = await IPC.send('renameAccountGroup', oldGroupName, newGroupName);
            groups[index] = newGroupName;
            writeGroups(renameResult?.groups || groups, { sync: false });
            removeLegacyGroupUrlKeys(oldGroupName);
            if (renameResult?.groupUrls) {
              setGroupUrlMap(renameResult.groupUrls, { sync: false });
            }

            const replaceTags = (tags: string[] = []) => [...new Set(tags.map(tag => tag === oldGroupName ? newGroupName : tag))];
            setMetaMap(prev => Object.fromEntries(Object.entries(prev as Record<string, AccountMeta>).map(([id, meta]) => [id, { ...meta, tags: replaceTags(meta.tags) }])));
            setSysMeta(prev => Object.fromEntries(Object.entries(prev).map(([id, meta]) => [id, { ...meta, tags: replaceTags(meta.tags) }])));
            setSysMetaView(prev => Object.fromEntries(Object.entries(prev).map(([id, meta]) => [id, { ...meta, tags: replaceTags(meta.tags) }])));

            // 更新选中的分组
            if (selectedGroup === currentGroupName) {
              setSelectedGroup(newGroupName);
              // 同时更新localStorage中的选中分组
              localStorage.setItem('selectedGroup', newGroupName);
            }

            // 优化：减少强制刷新，只在必要时刷新一次
            setForceRefresh(prev => prev + 1);

            appMessage.success(`分组重命名成功，已更新 ${renameResult.count} 个账号的标签`);
          }
        } else if (groupModalType === 'defaultUrl') {
          const detail = getGroupUrlMap();
          const trimmedUrl = groupModalValue.trim();
          if (trimmedUrl) detail[currentGroupName] = trimmedUrl;
          else delete detail[currentGroupName];
          removeLegacyGroupUrlKeys(currentGroupName);
          setGroupUrlMap(detail, { replace: true, sync: true });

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
        // 状态筛选：running 按 openMap（浏览器是否打开），其余按 status 字段
        if (selectedGroup === 'running') {
          return (sortedData || []).filter((item) => !!openMap[item.id]);
        }
        if (selectedGroup === 'success' || selectedGroup === 'error') {
          return (sortedData || []).filter((item) => item.status === selectedGroup);
        }
        if (selectedGroup === 'waiting') {
          return (sortedData || []).filter((item) =>
            item.status === AccountStatusEnum.WAITING ||
            item.status === AccountStatusEnum.RUNNING ||
            item.status === AccountStatusEnum.WAITING_FOR_ACTION
          );
        }
        return (sortedData || []).filter((item) => isAccountInNamedGroup(item.id, selectedGroup));
      }, [selectedGroup, sortedData, isAccountInNamedGroup, openMap]);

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
      }, [filteredData, currentPage, pageSize, columnVisibility]); // 添加显示状态以触发重新渲染

      useEffect(() => {
        if (userType === 'auto') onVisibleAccountsChange?.(currentPageData);
      }, [currentPageData, onVisibleAccountsChange, userType]);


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
        if (userType !== 'system') return;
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
            } catch { }
          } catch {
            if (mounted) { setSysProfiles([]); setSysMeta({}); setSysStates({}); }
          }
        })();
        return () => { mounted = false; };
      }, [userType]);

      useEffect(() => {
        if (userType !== 'system' || !sysProfiles.length) return;
        const dirs = sysProfiles.map(p => p.directory);
        const timer = setInterval(async () => {
          // 只有在没有编辑备注时才刷新
          if (!isAnyNoteEditingRef.current) {
            try {
              const st = await IPC.send('getSystemProfileOpenStates', dirs);
              setSysStates(st || {});
            } catch { }
          }
        }, 5000);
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
          } catch { }
        };
        window.addEventListener('SYS_META_UPDATED', onSysMetaUpdated as any);
        return () => {
          clearInterval(timer);
          window.removeEventListener('SYS_META_UPDATED', onSysMetaUpdated as any);
        };
      }, [sysProfiles, userType]);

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

      // 作为渲染模板调用，避免在父组件每次渲染时创建新的组件类型并重挂载整页。
      const renderRowItem = ({ item, index, height, columnVisibility, selected, tagColorsVersion }: { item: any; index: number; height?: number; columnVisibility: ColumnVisibility; selected: boolean; tagColorsVersion: string }) => {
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
              onDragStart={(ev) => { try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', name); } catch { } }}
              onDragOver={(ev) => { try { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; } catch { } }}
              onDrop={(ev) => { try { const from = ev.dataTransfer.getData('text/plain'); onHeaderDrop(from, name); } catch { } }}
              onClick={() => onToggleCollapse(name, isCol)}
              className="group-header-click"
            >
              <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                {(isCol ? '▸' : '▾') + ' ' + name + '（' + item.count + '）'}
                <span style={{ fontSize: '12px', fontWeight: 'normal', color: 'var(--text-subtle)' }}>
                  {item.openedTodayCount > 0 ? `(${item.openedTodayCount} / ${item.count} 已运)` : ''}
                </span>
                {isCol ? ' 👊' : ' 🖐️'}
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
        // const selected = selectedRowKeys.includes(recAny.id); // 移除闭包依赖
        const itemHeight = height || undefined; // use CSS variable for consistency

        return (
          <div
            key={recAny.__rowKey || recAny.id}
            className={isCompact ? 'app-row-compact' : 'app-row-regular'}
            style={{ background: selected ? 'var(--row-selected-bg)' : 'white' }}
          >
            <div style={{ position: 'relative', width: '100%' }}>
              <div style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', zIndex: 10 }}>
                <Checkbox
                  checked={selected}
                  onChange={(e) => onToggleSelect(recAny.id, e.target.checked)}
                />
              </div>
              <div style={{ paddingLeft: 30 }}>
                {isCompact ? RenderRowCompact(recAny, columnVisibility, getSelectedGroup()) : RenderRowCard(recAny, columnVisibility, getSelectedGroup())}
              </div>
            </div>
          </div>
        );
      };

      // 左右分栏布局
      return (
        <div style={{ height: '100%', display: 'flex' }}>
          {/* 左侧分组列表 */}
          <div style={{
            width: isGroupListCollapsed ? 0 : 200,
            borderRight: isGroupListCollapsed ? 'none' : '1px solid #f0f0f0',
            background: '#fafafa',
            display: isGroupListCollapsed ? 'none' : 'flex',
            flexDirection: 'column',
            transition: 'all 0.3s ease',
            overflow: 'hidden'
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
                type="text"
                icon={<Icon icon="mdi:plus" width={20} />}
                onClick={() => setQuickGroupModalVisible(true)}
                title="新建分组"
              />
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
                                        {
                                          key: 'delete', label: '删除分组', danger: true, onClick: () => {
                                            Modal.confirm({
                                              title: '确认删除',
                                              content: `确定要删除分组"${group}"吗？删除后，账号将从该分组移出（不影响账号所在的其他分组）。`,
                                              onOk: async () => {
                                                const res = await IPC.send('deleteAccountGroup', group);
                                                writeGroups(res?.groups || groupList.filter(x => x !== group), { sync: false });
                                                removeLegacyGroupUrlKeys(group);
                                                if (res?.groupUrls) setGroupUrlMap(res.groupUrls, { sync: false });
                                                const stripDeleted = (tags: string[] = []) => tags.filter(t => t !== group);
                                                setMetaMap((prev: any) => Object.fromEntries(Object.entries(prev).map(([id, m]: any) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                                setSysMeta(prev => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                                setSysMetaView(prev => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                                if (selectedGroup === group) setSelectedGroup('全部');
                                                setForceRefresh(v => v + 1);
                                                appMessage.success('分组删除成功');
                                              }
                                            });
                                          }
                                        }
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
                                        {
                                          key: 'delete', label: '删除分组', danger: true, onClick: () => {
                                            Modal.confirm({
                                              title: '确认删除',
                                              content: `确定要删除分组"${group}"吗？删除后，账号将从该分组移出（不影响账号所在的其他分组）。`,
                                              onOk: async () => {
                                                const res = await IPC.send('deleteAccountGroup', group);
                                                writeGroups(res?.groups || groupList.filter(x => x !== group), { sync: false });
                                                removeLegacyGroupUrlKeys(group);
                                                if (res?.groupUrls) setGroupUrlMap(res.groupUrls, { sync: false });
                                                const stripDeleted = (tags: string[] = []) => tags.filter(t => t !== group);
                                                setMetaMap((prev: any) => Object.fromEntries(Object.entries(prev).map(([id, m]: any) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                                setSysMeta(prev => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                                setSysMetaView(prev => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                                if (selectedGroup === group) setSelectedGroup('全部');
                                                setForceRefresh(v => v + 1);
                                                appMessage.success('分组删除成功');
                                              }
                                            });
                                          }
                                        }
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
            {/* 顶部工具栏 */}
            {/* 顶部工具栏 - 合并为一行 */}
            <div className="accounts-toolbar">
              {/* 左侧：标题与视图设置 */}
              <div className="toolbar-left">
                <Button
                  type="text"
                  size="small"
                  className="btn-plain btn-char toolbar-icon-btn"
                  icon={<Icon icon={isGroupListCollapsed ? "mdi:menu-open" : "mdi:menu-close"} width={18} />}
                  onClick={() => setIsGroupListCollapsed(!isGroupListCollapsed)}
                  title={isGroupListCollapsed ? "展开分组" : "收起分组"}
                />
                <div className="toolbar-chip">
                  <Checkbox
                    indeterminate={(() => {
                      const currentIds = isSysGroup
                        ? sysCurrentPageData.map((it) => it.directory)
                        : currentPageData.map((it: any) => it.id);
                      const selectedCount = isSysGroup
                        ? currentIds.filter((id) => sysSelected[id]).length
                        : currentIds.filter((id) => selectedRowKeys.includes(id)).length;
                      return selectedCount > 0 && selectedCount < currentIds.length;
                    })()}
                    checked={(() => {
                      const currentIds = isSysGroup
                        ? sysCurrentPageData.map((it) => it.directory)
                        : currentPageData.map((it: any) => it.id);
                      if (currentIds.length === 0) return false;
                      const selectedCount = isSysGroup
                        ? currentIds.filter((id) => sysSelected[id]).length
                        : currentIds.filter((id) => selectedRowKeys.includes(id)).length;
                      return selectedCount === currentIds.length;
                    })()}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (isSysGroup) {
                        const dirs = sysCurrentPageData.map((it) => it.directory);
                        setSysSelected((prev) => {
                          const next = { ...prev } as Record<string, boolean>;
                          dirs.forEach(d => next[d] = checked);
                          return next;
                        });
                      } else {
                        const currentPageIds = currentPageData.map((item: any) => item.id);
                        setSelectedRowKeys(prev => {
                          const newSet = new Set(prev.map(Number));
                          currentPageIds.forEach((id: number) => {
                            if (checked) newSet.add(id);
                            else newSet.delete(id);
                          });
                          return Array.from(newSet);
                        });
                      }
                    }}
                  />
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        {
                          key: 'select-all',
                          label: '全选所有',
                          onClick: () => {
                            if (isSysGroup) {
                              const allDirs = sysFiltered.map(x => x.directory);
                              const newSel: Record<string, boolean> = {};
                              allDirs.forEach(d => newSel[d] = true);
                              setSysSelected(newSel);
                            } else {
                              const allIds = filteredData.map((x: any) => x.id);
                              setSelectedRowKeys(allIds);
                            }
                          }
                        },
                        {
                          key: 'invert-page',
                          label: '反选当页',
                          onClick: () => {
                            if (isSysGroup) {
                              const pageDirs = sysCurrentPageData.map(x => x.directory);
                              setSysSelected(prev => {
                                const next = { ...prev };
                                pageDirs.forEach(d => {
                                  next[d] = !next[d];
                                });
                                return next;
                              });
                            } else {
                              const pageIds = currentPageData.map((x: any) => x.id);
                              setSelectedRowKeys(prev => {
                                const currentSet = new Set(prev.map(Number));
                                pageIds.forEach(id => {
                                  if (currentSet.has(id)) currentSet.delete(id);
                                  else currentSet.add(id);
                                });
                                return Array.from(currentSet);
                              });
                            }
                          }
                        },
                        {
                          key: 'clear-all',
                          label: '清空所有',
                          onClick: () => {
                            if (isSysGroup) {
                              setSysSelected({});
                            } else {
                              setSelectedRowKeys([]);
                            }
                          }
                        }
                      ]
                    }}
                  >
                    <Button type="text" className="btn-plain btn-char toolbar-icon-btn" icon={<Icon icon="mdi:chevron-down" width={14} />} />
                  </Dropdown>
                </div>
                <Dropdown
                  menu={{
                    items: [
                      ...(isSysGroup ? [
                        { key: 'all', label: `全部 (${sysTotal})`, onClick: () => handleGroupChange('system#全部') },
                        { key: 'ungrouped', label: `未分组 (${(sysProfiles || []).filter(p => !(sysMeta[p.directory]?.tags || []).some(t => groupSet.has(t))).length})`, onClick: () => handleGroupChange('system#未分组') }
                      ] : [
                        { key: 'all', label: `全部 (${sortedData.length})`, onClick: () => handleGroupChange('auto#全部') },
                        { key: 'ungrouped', label: `未分组 (${getGroupMemberCount('未分组')})`, onClick: () => handleGroupChange('auto#未分组') }
                      ]),
                      { type: 'divider' },
                      ...groupList.filter(g => g !== '全部' && g !== '未分组').flatMap(g => {
                        const autoCount = getGroupMemberCount(g);
                        const sysCount = (sysProfiles || []).filter(p => (sysMeta[p.directory]?.tags || []).includes(g)).length;

                        if (autoCount > 0 && sysCount > 0) {
                          return [
                            { key: `auto#${g}`, label: `${g} (自动: ${autoCount})`, onClick: () => handleGroupChange(`auto#${g}`) },
                            { key: `system#${g}`, label: `${g} (系统: ${sysCount})`, onClick: () => handleGroupChange(`system#${g}`) }
                          ];
                        } else if (sysCount > 0) {
                          return [{ key: `system#${g}`, label: `${g} (${sysCount})`, onClick: () => handleGroupChange(`system#${g}`) }];
                        } else {
                          return [{ key: `auto#${g}`, label: `${g} (${autoCount})`, onClick: () => handleGroupChange(`auto#${g}`) }];
                        }
                      })
                    ],
                    style: { maxHeight: 400, overflow: 'auto' }
                  }}
                  trigger={['click']}
                >
                  <div className="toolbar-chip group-selector">
                    <span className="group-name">{selectedGroup}</span>
                    <span className="group-count">
                      ({isSysGroup ? sysTotal : totalPages * pageSize > 0 ? filteredData.length : filteredData.length})
                    </span>
                    <Icon icon="mdi:chevron-down" width={14} color="var(--text-subtle)" />
                  </div>
                </Dropdown>
                <div className="toolbar-chip" style={{ cursor: 'pointer' }} onClick={() => setOnlyNotRunToday((v) => !v)}>
                  <Switch size="small" checked={onlyNotRunToday} onChange={setOnlyNotRunToday} />
                  <span className="toolbar-label">今日未运行</span>
                </div>
              </div>

              {/* 右侧：分页与操作 */}
              <div className="toolbar-right">
                <div className="toolbar-chip toolbar-pagination">
                  <span className="toolbar-label subtle">{currentPage + 1}/{Math.max(1, isSysGroup ? sysTotalPages : totalPages)}</span>
                  <Button size="small" className="btn-plain btn-char toolbar-icon-btn" disabled={currentPage <= 0} onClick={() => setCurrentPage(p => p - 1)} icon={<Icon icon="mdi:chevron-left" width={16} />} />
                  <Button size="small" className="btn-plain btn-char toolbar-icon-btn" disabled={currentPage >= (isSysGroup ? sysTotalPages : totalPages) - 1} onClick={() => setCurrentPage(p => p + 1)} icon={<Icon icon="mdi:chevron-right" width={16} />} />
                </div>
                <div className="toolbar-chip">
                  <Select
                    value={pageSize}
                    onChange={(value) => { setPageSize(value); setCurrentPage(0); setIsPageSizeCustomized(value !== computedDefaultPageSize); }}
                    style={{ width: 88 }}
                    size="small"
                    options={pageSizeOptions}
                    variant="borderless"
                    className="toolbar-select"
                  />
                </div>
                {isSysGroup && (
                  <div className="toolbar-chip" style={{ gap: 6 }}>
                    <Button size="small" onClick={async () => {
                      const dirs = Object.keys(sysSelected).filter(k => sysSelected[k]);
                      if (!dirs.length) return msg.warning('请先勾选账号');
                      try {
                        let urlMap: Record<string, string> | undefined = undefined;
                        if (selectedGroup && selectedGroup !== '全部' && selectedGroup !== '未分组') {
                          let defaultUrl = '';
                          const detailRaw = localStorage.getItem('__GROUP_TAGS_DETAIL__');
                          if (detailRaw) {
                            try {
                              const detail: Record<string, string> = JSON.parse(detailRaw);
                              defaultUrl = detail[selectedGroup] || '';
                            } catch { }
                          }
                          if (!defaultUrl) defaultUrl = localStorage.getItem(`group_default_url_${selectedGroup} `) || '';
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
                  </div>
                )}
                <div className="toolbar-chip">
                  <ColumnSettings
                    columnVisibility={columnVisibility}
                    toggleColumnVisibility={toggleColumnVisibility}
                    onReset={() => {
                      setColumnVisibility(DEFAULT_COLUMN_VISIBILITY);
                      localStorage.setItem('__COLUMN_VISIBILITY__', JSON.stringify(DEFAULT_COLUMN_VISIBILITY));
                      setForceUpdateCounter((c) => c + 1);
                    }}
                  />
                </div>
              </div>

              {/* 工具栏结束，下面开始列表区域 */}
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
                          height: rowHeight,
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
                              } catch { }
                            }}>打开</Button>
                            {/* 头像 */}
                            <Avatar size={Math.max(20, Math.floor(rowHeight * 0.8) - 4)} src={item.avatarUrl} style={{ backgroundColor: 'var(--text-subtle)' }}>{(item.name || item.directory || '?').slice(0, 1)}</Avatar>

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
                                openEditTagsForSystem(item.directory, m.tags || []);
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
                  <div key={`list-${JSON.stringify(columnVisibility)}`}>
                    {currentPageData.map((item, index) => renderRowItem({
                      item,
                      index,
                      columnVisibility,
                      selected: selectedRowKeys.includes(item.id),
                      tagColorsVersion,
                    }))}
                  </div>
                ) : (
                  <div style={{ textAlign: 'center', padding: 40 }} className={"text-subtle"}>
                    {searchText ? '没有找到匹配的数据' : '该分组暂无数据'}
                  </div>
                )
              )}
            </div>
          </div >

          {/* 系统用户：批量编辑标签弹窗 */}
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
                try {
                  const fresh = await IPC.send('getSystemProfileMeta', dirs) as Record<string, { tags: string[]; note: string }>;
                  setSysMeta((prev) => ({ ...prev, ...(fresh || {}) }));
                } catch { }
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
                      return list.length ? list.map(t => <Checkbox key={'rm_' + t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（当前选择无可删除标签）</span>;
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
                        {candidateBk.length ? candidateBk.map(t => <Checkbox key={'bk_' + t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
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
                        {candidateGrp.length ? candidateGrp.map(t => <Checkbox key={'grp_' + t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                      </Checkbox.Group>
                    </div>
                  </div>
                </div>
              )}
            </Space>
          </Modal>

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
            {
              groupModalType === 'defaultUrl' && (
                <div style={{ fontSize: '12px' }} className={"text-muted"}>
                  设置后，切换到该分组时会自动打开第一个账号的链接
                </div>
              )
            }
          </Modal>

          {/* 快速分组设置（与设置页体验一致的简化版）*/}
          <Modal
            open={quickGroupModalVisible}
            title={'分组标签设置'}
            onOk={async () => { setQuickGroupModalVisible(false); setQuickGroupModalOpen(false); }}
            onCancel={() => { setQuickGroupModalVisible(false); setQuickGroupModalOpen(false); setQuickGroupName(''); }}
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
                                    style={{ width: 220 }}
                                    placeholder={'默认链接（https://...）'}
                                    value={quickDetailMap[g] || ''}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setQuickDetailMap((prev) => ({ ...prev, [g]: val }));
                                    }}
                                    onBlur={() => {
                                      const detail = { ...(quickDetailMap || {}) };
                                      setGroupUrlMap(detail, { replace: true, sync: true });
                                    }}
                                  />
                                  <Button size="small" onClick={() => {
                                    let nextVal = g;
                                    Modal.confirm({
                                      title: '重命名分组',
                                      content: (
                                        <Input
                                          defaultValue={g}
                                          autoFocus
                                          placeholder="请输入新分组名称"
                                          onChange={(e) => { nextVal = e.target.value; }}
                                        />
                                      ),
                                      okText: '确定',
                                      cancelText: '取消',
                                      onOk: async () => {
                                        const clean = (nextVal || '').trim();
                                        if (!clean || ['全部', '未分组'].includes(clean)) {
                                          appMessage.warning('请输入有效分组名称');
                                          throw new Error('Invalid group name');
                                        }
                                        if (clean === g) return;
                                        if (quickGroups.includes(clean)) {
                                          appMessage.warning('分组名称已存在');
                                          throw new Error('Duplicate group name');
                                        }
                                        const res = await IPC.send('renameAccountGroup', g, clean);
                                        const nextArr = res?.groups || quickGroups.map((x) => (x === g ? clean : x));
                                        writeGroups(nextArr, { sync: false });
                                        setQuickGroups(nextArr);
                                        removeLegacyGroupUrlKeys(g);
                                        const nextUrls = res?.groupUrls || getGroupUrlMap();
                                        setGroupUrlMap(nextUrls, { sync: false });
                                        setQuickDetailMap(nextUrls);
                                        const replaceTags = (tags: string[] = []) => [...new Set(tags.map((t) => (t === g ? clean : t)))];
                                        setMetaMap((prev: any) => Object.fromEntries(Object.entries(prev).map(([id, m]: any) => [id, { ...m, tags: replaceTags(m?.tags) }])));
                                        setSysMeta((prev) => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: replaceTags(m?.tags) }])));
                                        setSysMetaView((prev) => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: replaceTags(m?.tags) }])));
                                        if (selectedGroup === g) setSelectedGroup(clean);
                                        setForceRefresh((v) => v + 1);
                                        appMessage.success(`分组已重命名，已更新 ${res?.count || 0} 个账号标签`);
                                      },
                                    });
                                  }}>改名</Button>
                                  <Button danger size="small" onClick={() => {
                                    Modal.confirm({
                                      title: '确认删除',
                                      content: `确定删除分组"${g}"？账号会移出该分组（不影响账号所在的其他分组）。`,
                                      onOk: async () => {
                                        const res = await IPC.send('deleteAccountGroup', g);
                                        const arr = res?.groups || quickGroups.filter(x => x !== g);
                                        writeGroups(arr, { sync: false });
                                        setQuickGroups(arr);
                                        removeLegacyGroupUrlKeys(g);
                                        const nextUrls = res?.groupUrls || (() => { const d = getGroupUrlMap(); delete d[g]; return d; })();
                                        setGroupUrlMap(nextUrls, { sync: false });
                                        setQuickDetailMap(nextUrls);
                                        const stripDeleted = (tags: string[] = []) => tags.filter(t => t !== g);
                                        setMetaMap((prev: any) => Object.fromEntries(Object.entries(prev).map(([id, m]: any) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                        setSysMeta(prev => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                        setSysMetaView(prev => Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, { ...m, tags: stripDeleted(m?.tags) }])));
                                        if (selectedGroup === g) setSelectedGroup('全部');
                                        setForceRefresh(v => v + 1);
                                        appMessage.success('分组已删除');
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
            title={sysEditing ? `编辑：${sysEditing.directory} ` : ''}
            onOk={async () => {
              if (!sysEditing) return;
              const tags = (sysEditing.tags || '').split(',').map(s => s.trim()).filter(Boolean);
              try {
                await IPC.send('setSystemProfileMeta', { directory: sysEditing.directory, tags, note: sysEditing.note || '' });
                const m = await IPC.send('getSystemProfileMeta', [sysEditing.directory]);
                setSysMeta((prev) => ({ ...prev, ...(m || {}) }));
              } catch { }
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 当前选中账号的可删除标签（去隐藏）
  const selectedRemovableTags = useMemo(() => {
    const set = new Set<string>();
    (selectedRowKeys as any[]).map(Number).forEach((id) => {
      stripOrdTags(metaMap[id]?.tags || []).forEach(t => set.add(t));
    });
    return Array.from(set).sort();
  }, [selectedRowKeys, metaMap]);

  const getCurrentCopyGroupName = useCallback(() => {
    if (layoutMode !== 'classic') {
      try {
        const raw = String(localStorage.getItem('__NV_SIDEBAR_GROUP__') || '全部').trim();
        if (!raw) return '全部';
        return raw.startsWith('group:') ? raw.slice('group:'.length).trim() || '全部' : raw;
      } catch {
        return '全部';
      }
    }

    if (viewMode === 'group') {
      return getSelectedGroup();
    }

    return '全部';
  }, [layoutMode, viewMode, getSelectedGroup]);

  // 复制选中 TSV
  function copySelectedTSV() {
    const ids = selectedRowKeys.map(Number);
    if (!ids.length) return msg.warning('请先勾选账号');
    const rows = (data || []).filter((a: any) => ids.includes(a.id));
    if (!rows.length) return;
    const currentGroupName = getCurrentCopyGroupName();
    const lines = rows.map((a: any) => [
      a.email || '',
      a.password || '',
      a.twoFactorCode || '',
      currentGroupName,
      getAccountStatusLabel(a.status || 'waiting', a.lastVerifiedTimestamp, a.logs),
    ].join('\t'));
    const text = lines.join('\n');
    IPC.send('writeToClipboard', text);
    msg.success(`已复制 ${rows.length} 条（邮箱 / 密码 / 二步验证密钥 / 当前分组 / 登录情况）`);
  }

  // 排序：基础排序、预览构建与保存（已移除，使用独立的 sortOrder 状态）
  function getDragIds(fromId: number) {
    const sel = selectedRef.current || [];
    return sel.includes(fromId) && sel.length ? sel.slice() : [fromId];
  }
  function buildPreview(fromId: number, toId: number, pos: 'top' | 'bottom') {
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
    const pageOffset = (classicListPage - 1) * CLASSIC_LIST_PAGE_SIZE;
    const draggedId = parseInt(draggableId);

    // 重新排序
    const newOrder = Array.from(currentData);
    const [draggedItem] = newOrder.splice(pageOffset + source.index, 1);
    newOrder.splice(pageOffset + destination.index, 0, draggedItem);

    // 应用新顺序
    const newIds = newOrder.map((item: any) => item.id);
    await applyNewOrder(newIds);
  }, [classicListPage, sortedData, metaMap]);

  // 样式注入：复选框样式 + 分组模式优化
  useEffect(() => {
    const css = `
            .ant - table - tbody.ant - checkbox - inner, .ant - table - thead.ant - checkbox - inner {width: 22px; height: 22px; }
            .ant - table - tbody.ant - checkbox - inner:: after, .ant - table - thead.ant - checkbox - inner::after {transform: rotate(45deg) scale(1.15) translate(-50 %, -50 %); }
            .group - header {background: #f8f9ff!important; }

    /* 分组模式：去除表格行间距 */
    .ant - table - tbody > tr > td {
              padding: 2px 8px!important;
            border - bottom: 1px solid #f0f0f0!important;
  }
    .ant - table - tbody > tr {
              margin: 0!important;
  }
    .ant - table - tbody > tr: hover > td {
              background - color: #f5f5f5!important;
  }

    /* 复选框选中状态高亮 */
    .ant - table - tbody > tr.ant - table - row - selected > td {
              background - color: #f6ffed!important;
            border - color: #52c41a!important;
  }
    .ant - table - tbody > tr.ant - table - row - selected: hover > td {
              background - color: #f6ffed!important;
  }

    /* 复选框选中时的行高亮 */
    .ant - table - tbody > tr: has(.ant - checkbox - checked) > td {
              background - color: #f6ffed!important;
            border - color: #52c41a!important;
  }
    .ant - table - tbody > tr: has(.ant - checkbox - checked): hover > td {
              background - color: #f6ffed!important;
  }

            /* 优化分组列表渲染性能 */
            .group - list {
              contain: layout style paint;
            transform: translateZ(0);
            backface - visibility: hidden;
  }
            .group - list.v - row {
              contain: layout style;
            transform: translateZ(0);
            will - change: auto;
  }
            .group - list.v - row:hover {
              background - color: #f5f5f5!important;
            transition: background - color 0.1s ease;
  }
            .group - header - click {
              contain: layout style;
            transform: translateZ(0);
  }
            .group - header - click:hover {
              background - color: #e6f0ff!important;
            transition: background - color 0.1s ease;
  }
            `;
    const id = 'drag-row-style';
    let st = document.getElementById(id) as HTMLStyleElement | null;
    if (!st) { st = document.createElement('style'); st.id = id; document.head.appendChild(st); }
    st.textContent = css;
  }, []);

  /* 编辑标签（父级状态控制，避免弹窗在父组件刷新时重置） */
  const [editTagsOpen, setEditTagsOpen] = useState(false);
  const [editTagsForId, setEditTagsForId] = useState<number | null>(null);
  const [editingTags, setEditingTags] = useState<string[]>([]);
  const [tagListBk, setTagListBk] = useState<string[]>([]);
  const [tagListGrp, setTagListGrp] = useState<string[]>([]);
  const [delMode, setDelMode] = useState(false);
  const [rmPick, setRmPick] = useState<string[]>([]);
  const [isSystemTagMode, setIsSystemTagMode] = useState(false);
  const [sysDirectoryForTagEdit, setSysDirectoryForTagEdit] = useState<string | null>(null);

  const openEditTagsForAccount = useCallback((id: number) => {
    setIsSystemTagMode(false);
    setSysDirectoryForTagEdit(null);
    setEditTagsForId(id);
    setEditingTags(metaMap[id]?.tags || []);
    setRmPick([]);
    setDelMode(false);
    setEditTagsOpen(true);
  }, [metaMap]);

  const openEditTagsForSystem = useCallback((directory: string, currentTags: string[] = []) => {
    setIsSystemTagMode(true);
    setSysDirectoryForTagEdit(directory || null);
    setEditTagsForId(null);
    setEditingTags((currentTags || []).slice());
    setRmPick([]);
    setDelMode(false);
    setEditTagsOpen(true);
  }, []);

  useEffect(() => {
    if (!editTagsOpen) return;
    let cancelled = false;

    (async () => {
      const bk = new Set<string>();
      try {
        const { data } = await IPC.send('getPresetBookmarks');
        let bookmarks = data?.roots?.bookmark_bar?.children;
        if (bookmarks?.length) bookmarks.forEach((item: any) => item?.name && bk.add(String(item.name)));
        bookmarks = data?.roots?.other?.children;
        if (bookmarks?.length) bookmarks.forEach((item: any) => item?.name && bk.add(String(item.name)));
        bookmarks = data?.roots?.synced?.children;
        if (bookmarks?.length) bookmarks.forEach((item: any) => item?.name && bk.add(String(item.name)));
      } catch { }

      if (cancelled) return;
      setTagListBk(Array.from(bk).sort());
      // 保持用户设置的自定义分组顺序，不再强制按字母打乱
      setTagListGrp(Array.from(new Set(groupList.length ? groupList : readGroups())));
    })();

    return () => { cancelled = true; };
  }, [editTagsOpen, groupList, readGroups]);

  // 当前编辑账号身上既不属于「书签标签」也不属于「分组标签」的其他可见标签（如 🚨异常账号 或悬浮窗自定义标签）
  const tagListOther = useMemo(() => {
    if (!editTagsOpen) return [] as string[];
    const bkSet = new Set(tagListBk);
    const grpSet = new Set(tagListGrp);
    const baseTags = isSystemTagMode
      ? (sysDirectoryForTagEdit ? (sysMetaView[sysDirectoryForTagEdit]?.tags || []) : [])
      : (editTagsForId != null ? (metaMap[editTagsForId]?.tags || []) : []);
    const all = stripOrdTags([...baseTags, ...editingTags]);
    return Array.from(new Set(all.filter((t) => t && !bkSet.has(t) && !grpSet.has(t))));
  }, [editTagsOpen, tagListBk, tagListGrp, isSystemTagMode, sysDirectoryForTagEdit, sysMetaView, editTagsForId, metaMap, editingTags]);

  const closeEditTags = useCallback(() => {
    setEditTagsForId(null);
    setEditingTags([]);
    setRmPick([]);
    setDelMode(false);
    setEditTagsOpen(false);
  }, []);

  const handleSaveTags = useCallback(async () => {
    try {
      const currentMeta = isSystemTagMode
        ? (sysDirectoryForTagEdit ? (sysMetaView[sysDirectoryForTagEdit] || { tags: [], note: '' }) : { tags: [], note: '' })
        : (metaMap[editTagsForId!] || { tags: [], note: '' });
      let nextTags: string[];
      if (delMode) {
        const old = Array.isArray(currentMeta.tags) ? currentMeta.tags.slice() : [];
        const keptHidden = old.filter(isHiddenOrdTag);
        const visible = stripOrdTags(old).filter((t) => !rmPick.includes(t));
        nextTags = visible.concat(keptHidden) as any;
      } else {
        // 勾选保存时自动保留隐藏排序标签（ord:xxx），防止手动拖拽排好的账号顺序丢失
        nextTags = ensureOrdTag(editingTags, currentMeta);
      }

      if (isSystemTagMode) {
        if (!sysDirectoryForTagEdit) return;
        await IPC.send('setSystemProfileMeta', { directory: sysDirectoryForTagEdit, tags: nextTags });
        try {
          window.dispatchEvent(new CustomEvent('SYS_META_UPDATED', { detail: { directory: sysDirectoryForTagEdit } }));
        } catch { }
        msg.success(delMode ? '已删除所选标签' : '标签已保存');
      } else {
        if (editTagsForId == null) return;
        const error = await IPC.send('setAccountMeta', { id: editTagsForId, tags: nextTags });
        if (!error) {
          setMetaMap((prev) => {
            const current = prev[editTagsForId] || { note: '' };
            return { ...prev, [editTagsForId]: { ...current, tags: nextTags } } as any;
          });
          msg.success(delMode ? '已删除所选标签' : '标签已保存');
        } else {
          msg.error(error);
        }
      }
    } catch (error: any) {
      msg.error(error?.message || String(error));
    } finally {
      closeEditTags();
    }
  }, [editingTags, delMode, isSystemTagMode, metaMap, editTagsForId, rmPick, sysDirectoryForTagEdit, IPC, msg, setMetaMap, closeEditTags]);


  const [museAutoClose, setMuseAutoClose] = useState<MuseAutoCloseConfig>(() =>
    readMuseAutoCloseConfig(),
  );
  const handleMuseAutoCloseChange = useCallback(
    (key: keyof MuseAutoCloseConfig, value: boolean) => {
      writeMuseAutoCloseItem(key, value);
      setMuseAutoClose((prev) => ({ ...prev, [key]: value }));
    },
    [],
  );
  const handleMuseAutoClosePreset = useCallback((mode: 'all_close' | 'all_keep' | 'default') => {
    const next: MuseAutoCloseConfig =
      mode === 'all_close'
        ? { signup: true, redeem: true, connect: true, disconnect: true, collect: true, privacy: true, reset: true }
        : mode === 'all_keep'
          ? { signup: false, redeem: false, connect: false, disconnect: false, collect: false, privacy: false, reset: false }
          : { signup: false, redeem: false, connect: false, disconnect: false, collect: true, privacy: true, reset: true };
    (Object.keys(next) as Array<keyof MuseAutoCloseConfig>).forEach((k) => {
      writeMuseAutoCloseItem(k, next[k]);
    });
    setMuseAutoClose(next);
  }, []);

  const effectiveRunConfig = useMemo(
    () => ({
      ...RUN_CONFIG,
      muse: {
        ...RUN_CONFIG.muse,
        tooltip: `使用谷歌浏览器（Chrome）批量注册 Muse（自动识别 Gmail / Outlook 账密+2FA 收验证码 + 随机年龄，当前：${museAutoClose.signup ? '运行完自动关窗' : '运行完不关闭'}）`,
      },
      muse_invite: {
        ...RUN_CONFIG.muse_invite,
        tooltip: `Muse 批量兑现邀请码（支持筛选与限次，当前：${museAutoClose.redeem ? '运行完自动关窗' : '运行完不关闭'}）`,
      },
      muse_connect: {
        ...RUN_CONFIG.muse_connect,
        tooltip: `Muse 批量关联 Google 云盘/表格/文档并开全权限（当前：${museAutoClose.connect ? '运行完自动关窗' : '运行完不关闭'}）`,
      },
      muse_disconnect: {
        ...RUN_CONFIG.muse_disconnect,
        tooltip: `批量断开 Muse 连接器并删除 Google「关联的应用 → Muse」全部授权（当前：${museAutoClose.disconnect ? '运行完自动关窗' : '运行完不关闭'}）`,
      },
      muse_collect: {
        ...RUN_CONFIG.muse_collect,
        tooltip: `Muse 自动刮开刮刮乐领取邀请码（当前：${museAutoClose.collect ? '运行完自动关窗' : '运行完不关闭'}）`,
      },
      muse_privacy: {
        ...RUN_CONFIG.muse_privacy,
        tooltip: `Muse 设置 → 数据控制 → 批量关闭「帮助改进我们的 AI 模型」开关（已关闭自动跳过，当前：${museAutoClose.privacy ? '运行完自动关窗' : '运行完不关闭'}）`,
      },
      muse_reset: {
        ...RUN_CONFIG.muse_reset,
        tooltip: `Muse 设置 → 数据控制 → 批量「重置Muse」（输入智能体名称 Muse 永久清空数据，支持 Chrome / Firefox，当前：${museAutoClose.reset ? '运行完自动关窗' : '运行完不关闭'}）`,
      },
    }),
    [museAutoClose],
  );

  const renderMuseAutoClosePopover = useCallback(
    (size: 'small' | 'middle' = 'small', round = false) => {
      const items: Array<{
        key: keyof MuseAutoCloseConfig;
        badge: string;
        badgeColor: string;
        title: string;
      }> = [
        { key: 'signup', badge: '注册', badgeColor: '#6366F1', title: 'Chrome注册 Muse' },
        { key: 'redeem', badge: '兑码', badgeColor: '#10B981', title: '兑邀请码' },
        { key: 'connect', badge: '关联', badgeColor: '#0EA5E9', title: '关联谷歌云端' },
        { key: 'disconnect', badge: '断开', badgeColor: '#EF4444', title: '断开谷歌云端' },
        { key: 'collect', badge: '刮码', badgeColor: '#A855F7', title: '刮邀请码' },
        { key: 'privacy', badge: '隐私', badgeColor: '#0F766E', title: '关AI训练（数据控制）' },
        { key: 'reset', badge: '重置', badgeColor: '#DC2626', title: '重置 Muse（数据控制）' },
      ];
      const enabledCount = items.filter((it) => museAutoClose[it.key]).length;
      return (
        <Popover
          trigger="click"
          placement="bottom"
          onOpenChange={(open) => {
            if (open) setMuseAutoClose(readMuseAutoCloseConfig());
          }}
          content={
            <div style={{ width: 286 }} onClick={(e) => e.stopPropagation()}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  paddingBottom: 8,
                  marginBottom: 8,
                  borderBottom: '1px solid rgba(0,0,0,0.06)',
                }}
              >
                <span style={{ fontWeight: 600, fontSize: 13 }}>Muse 运行完自动关闭设置</span>
                <Space size={4}>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: 'auto', fontSize: 12 }}
                    onClick={() => handleMuseAutoClosePreset('all_close')}
                  >
                    全自动关
                  </Button>
                  <span style={{ color: '#cbd5e1' }}>|</span>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: 'auto', fontSize: 12 }}
                    onClick={() => handleMuseAutoClosePreset('all_keep')}
                  >
                    全不关闭
                  </Button>
                </Space>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {items.map((it) => {
                  const checked = museAutoClose[it.key];
                  return (
                    <div
                      key={it.key}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '5px 8px',
                        borderRadius: 6,
                        background: checked ? 'rgba(22, 119, 255, 0.05)' : 'rgba(0, 0, 0, 0.02)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '1px 6px',
                            borderRadius: 4,
                            fontSize: 11,
                            fontWeight: 600,
                            color: '#fff',
                            background: it.badgeColor,
                          }}
                        >
                          {it.badge}
                        </span>
                        <span style={{ fontSize: 13 }}>{it.title}</span>
                      </div>
                      <Switch
                        size="small"
                        checked={checked}
                        checkedChildren="完后自动关"
                        unCheckedChildren="完后不关闭"
                        onChange={(val) => handleMuseAutoCloseChange(it.key, val)}
                      />
                    </div>
                  );
                })}
              </div>
              <div
                style={{
                  marginTop: 10,
                  paddingTop: 8,
                  borderTop: '1px solid rgba(0,0,0,0.06)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: 500 }}>同时运行窗口数（并发）</span>
                <InputNumber
                  size="small"
                  min={1}
                  max={20}
                  style={{ width: 72 }}
                  value={Math.max(1, Math.min(20, Math.floor(Number((settings as any)?.maxConcurrentTasks) || 2)))}
                  onChange={async (val) => {
                    const next = Math.max(1, Math.min(20, Math.floor(Number(val) || 2)));
                    try {
                      await window.db.Settings.updateSettings({ maxConcurrentTasks: next } as any);
                      await mutateSettings();
                      msg.success(`已调整同时并发窗口数为 ${next}（立即生效）`);
                    } catch (e: any) {
                      msg.error(`保存并发数失败：${e?.message || e}`);
                    }
                  }}
                />
              </div>
              <div style={{ marginTop: 8, fontSize: 11, color: '#64748b', lineHeight: 1.45 }}>
                注：仅在该步骤顺利成功完成时自动关窗；若遇到验证码或需人工处理，窗口始终保留且暂停继续开新窗。
              </div>
            </div>
          }
        >
          <Tooltip title="设置 Muse 各步骤运行完是否自动关窗，以及同时运行的最大并发窗口数">
            <Button
              size={size}
              shape={round ? 'round' : undefined}
              className="nv-muse-cfg-btn"
              icon={<Icon icon="mdi:cog-outline" width={size === 'middle' ? 15 : 14} />}
            >
              {`Muse设置 (${Math.max(1, Math.min(20, Math.floor(Number((settings as any)?.maxConcurrentTasks) || 2)))}并发·关${enabledCount}/${items.length})`}
            </Button>
          </Tooltip>
        </Popover>
      );
    },
    [museAutoClose, handleMuseAutoCloseChange, handleMuseAutoClosePreset, settings, mutateSettings, msg],
  );

  const [museInviteModalState, setMuseInviteModalState] = useState<{
    open: boolean;
    tab: MuseInviteModalTab;
    targetIds: number[];
  }>({
    open: false,
    tab: 'redeem',
    targetIds: [],
  });

  const [museResetModalState, setMuseResetModalState] = useState<{
    open: boolean;
    targetIds: number[];
    agentName: string;
    browserEngine: 'chrome' | 'firefox';
  }>({
    open: false,
    targetIds: [],
    agentName: 'Muse',
    browserEngine: 'chrome',
  });
  const [batchPasswordModalState, setBatchPasswordModalState] = useState<{
    open: boolean;
    initialTab: 'edit' | 'backups';
    initialActionMode: 'local' | 'google_auto';
    targetIds?: number[];
  }>({
    open: false,
    initialTab: 'edit',
    initialActionMode: 'local',
  });
  const batchPasswordSelectedAccounts = useMemo(() => {
    const rawIds = batchPasswordModalState.targetIds?.length
      ? batchPasswordModalState.targetIds
      : selectedRowKeys.map(Number);
    const idSet = new Set(rawIds.filter((id) => Number.isFinite(id)));
    if (!idSet.size) return [];
    return ((data || []) as AccountData[])
      .filter((a) => idSet.has(Number(a.id)))
      .map((a) => ({
        id: Number(a.id),
        email: a.email || '',
        password: a.password || '',
      }));
  }, [data, selectedRowKeys, batchPasswordModalState.targetIds]);
  const museInviteTargetAccounts = useMemo(() => {
    if (!museInviteModalState.targetIds.length) return [];
    const idSet = new Set(museInviteModalState.targetIds);
    return ((data || []) as AccountData[])
      .filter((a) => idSet.has(a.id))
      .map((a) => ({ id: a.id, email: a.email, status: a.status }));
  }, [museInviteModalState.targetIds, data]);

  const [enablingDevMode, setEnablingDevMode] = useState(false);
  const [batchInstallExtOpen, setBatchInstallExtOpen] = useState(false);
  const handleOpenBatchInstallExt = useCallback(() => {
    if (userType === 'system') return msg.warning('系统账号暂不支持此批量操作');
    const ids = selectedRowKeys.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return msg.warning('请先勾选要安装插件的账号');
    setBatchInstallExtOpen(true);
  }, [userType, selectedRowKeys, msg]);
  const handleEnableChromeDevMode = useCallback(async () => {
    if (userType === 'system') return msg.warning('系统账号暂不支持此批量操作');
    const ids = selectedRowKeys.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return msg.warning('请先勾选要开启开发者模式的账号');
    if (enablingDevMode) return msg.info('正在批量开启 Chrome 扩展开发者模式，请稍候…');
    setEnablingDevMode(true);
    const hide = msg.loading(`正在为 ${ids.length} 个账号批量开启 Chrome 扩展开发者模式…`, 0);
    try {
      const res = await IPC.send('enableChromeDevModeByIDs', ids, { concurrency: 5 });
      hide();
      if (res.failed > 0) {
        msg.warning(
          `开启开发者模式完成：新开启 ${res.enabled} 个，已开启跳过 ${res.alreadyEnabled} 个，失败 ${res.failed} 个`,
          6,
        );
      } else {
        msg.success(
          `开启开发者模式完成：新开启 ${res.enabled} 个，原本已开启跳过 ${res.alreadyEnabled} 个`,
          5,
        );
      }
      void silentRefreshOpenStates();
    } catch (err: any) {
      hide();
      msg.error(`开启开发者模式失败：${err?.message || err}`);
    } finally {
      setEnablingDevMode(false);
    }
  }, [userType, selectedRowKeys, enablingDevMode, msg, IPC, silentRefreshOpenStates]);

  const [firefoxModalOpen, setFirefoxModalOpen] = useState(false);
  const [firefoxModalTab, setFirefoxModalTab] = useState<'instances' | 'assign' | 'batch_signup'>('instances');
  const [firefoxModalSignupMode, setFirefoxModalSignupMode] = useState<'tempmail' | 'outlook'>('tempmail');
  const openFirefoxPoolModal = useCallback((tab: 'instances' | 'assign' | 'batch_signup' = 'instances', signupMode: 'tempmail' | 'outlook' = 'tempmail') => {
    setFirefoxModalTab(tab);
    setFirefoxModalSignupMode(signupMode);
    setFirefoxModalOpen(true);
  }, []);
  const [ffBindings, setFfBindings] = useState<Record<string, FirefoxAccountBinding>>({});
  const [firefoxInstanceNames, setFirefoxInstanceNames] = useState<Record<string, string>>({});
  const [ffStatusBindings, setFfStatusBindings] = useState<Record<string, FirefoxAccountBinding>>({});
  const refreshFirefoxBindings = useCallback(async () => {
    try {
      const st = await IPC.send('firefoxPoolGetState');
      const map: Record<string, FirefoxAccountBinding> = {};
      for (const b of Object.values(st?.bindings || {}) as FirefoxAccountBinding[]) {
        if (b && Number(b.accountId) > 0) {
          map[String(b.accountId)] = b;
        }
      }
      setFirefoxInstanceNames(Object.fromEntries((st?.instances || []).map((inst) => [inst.id, inst.name])));
      setFfStatusBindings(map);
      setFfBindings(st?.settings?.enabled ? map : {});
    } catch {
      // ignore initial load race
    }
  }, []);
  useEffect(() => {
    void refreshFirefoxBindings();
    const timer = setInterval(() => {
      if (!document.hidden) void refreshFirefoxBindings();
    }, 15000);
    return () => clearInterval(timer);
  }, [refreshFirefoxBindings]);
  useEffect(() => {
    if (!firefoxModalOpen) void refreshFirefoxBindings();
  }, [firefoxModalOpen, refreshFirefoxBindings]);
  const [museWorkerByAccount, setMuseWorkerByAccount] = useState<Record<string, MuseWorkerCard>>({});
  const refreshMuseWorkers = useCallback(async () => {
    try {
      const workers = (await IPC.send('musePoolListRememberedWorkers')) as MuseWorkerCard[];
      const map: Record<string, MuseWorkerCard> = {};
      for (const w of workers || []) {
        if (w.accountId) map[String(w.accountId)] = w;
      }
      setMuseWorkerByAccount(map);
    } catch { }
  }, []);
  useEffect(() => {
    void refreshMuseWorkers();
  }, [refreshMuseWorkers]);
  const silentRefreshOpenStatesRef = useRef(silentRefreshOpenStates);
  silentRefreshOpenStatesRef.current = silentRefreshOpenStates;

  const [checkingMuseQuota, setCheckingMuseQuota] = useState(false);
  const handleCheckMuseQuota = useCallback(async () => {
    if (userType === 'system') {
      msg.warning('系统配置账号暂不支持查询 Muse 额度');
      return;
    }
    if (checkingMuseQuota) return;
    setCheckingMuseQuota(true);
    const toastKey = 'accountsCheckMuseQuota';
    try {
      const selectedIds = Array.from(
        new Set(
          selectedRowKeys
            .map((k) => Number(k))
            .filter((id) => Number.isFinite(id) && id > 0),
        ),
      );

      if (selectedIds.length > 0) {
        const pickedIds = selectedIds.slice(0, 30);
        const keys = pickedIds.map((id) => `acc:${id}`);
        const suffix = selectedIds.length > 30 ? `（共选中 ${selectedIds.length} 个，本次先查前 30 个）` : '';
        const concurrency = Math.max(1, Math.min(5, Math.floor(Number((settings as any)?.maxConcurrentTasks) || 3)));
        msg.loading({
          content: `正在查询 ${keys.length} 个选中账号的 Muse 额度${suffix}（未打开的会自动打开、查完自动关窗）…`,
          key: toastKey,
          duration: 0,
        });
        const res = await IPC.send('musePoolCheckQuota', {
          keys,
          autoOpen: true,
          autoCloseOpened: true,
          concurrency,
        });
        await refreshMuseWorkers();
        void silentRefreshOpenStatesRef.current?.();
        if (res?.rateLimited) {
          msg.warning({ content: res.message || '遇到限流已提前停止', key: toastKey, duration: 6 });
        } else if (res?.results?.some((r) => r.ok)) {
          msg.success({ content: res.message || '查 Muse 额度完成', key: toastKey, duration: 5 });
        } else {
          msg.warning({ content: res?.message || '未能读取到 Muse 额度', key: toastKey, duration: 6 });
        }
        return;
      }

      msg.loading({ content: '正在扫描在线 Muse 窗口…', key: toastKey, duration: 0 });
      const poolState = await IPC.send('musePoolRefresh');
      const onlineWorkers = (poolState?.workers || []).filter((w) => !w.archiveKind && w.online);
      if (!onlineWorkers.length) {
        msg.info({
          content: '当前没有在线的 Muse 窗口；请先勾选要查的账号再点「查Muse额度」（会自动打开查完并关窗）',
          key: toastKey,
          duration: 5,
        });
        return;
      }

      const allKeys = Array.from(new Set(onlineWorkers.map((w) => w.key).filter(Boolean)));
      const keys = allKeys.slice(0, 30);
      const suffix = allKeys.length > 30 ? `（共 ${allKeys.length} 个在线，本次先查前 30 个）` : '';
      msg.loading({
        content: `正在依次查询 ${keys.length} 个在线账号的 Muse 额度${suffix}…`,
        key: toastKey,
        duration: 0,
      });

      const res = await IPC.send('musePoolCheckQuota', { keys });
      await refreshMuseWorkers();
      if (res?.rateLimited) {
        msg.warning({ content: res.message || '遇到限流已提前停止', key: toastKey, duration: 6 });
      } else if (res?.results?.some((r) => r.ok)) {
        msg.success({ content: res.message || '查 Muse 额度完成', key: toastKey, duration: 5 });
      } else {
        msg.warning({ content: res?.message || '未能读取到 Muse 额度', key: toastKey, duration: 6 });
      }
    } catch (err: any) {
      msg.error({ content: `查 Muse 额度失败：${err?.message || String(err)}`, key: toastKey, duration: 5 });
    } finally {
      setCheckingMuseQuota(false);
    }
  }, [checkingMuseQuota, userType, msg, refreshMuseWorkers, selectedRowKeys, settings]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const remover = IPC.on('musePoolStateChange', () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void silentRefreshOpenStatesRef.current?.();
        void refreshFirefoxBindings();
        void refreshMuseWorkers();
      }, 1000);
    });
    return () => {
      if (timer) clearTimeout(timer);
      remover?.();
    };
  }, [refreshFirefoxBindings, refreshMuseWorkers]);

  const firefoxGroupContext = useMemo(() => {
    const allRows = (data || []) as AccountData[];
    const ungroupedIds: number[] = [];
    const idsByGroup = new Map<string, number[]>();
    for (const g of groupList) {
      idsByGroup.set(g, []);
    }
    for (const a of allRows) {
      const id = Number(a.id);
      if (!Number.isFinite(id) || id <= 0) continue;
      const tags = getAccountTags(id).filter((t) => groupSet.has(t));
      if (tags.length === 0) {
        ungroupedIds.push(id);
      } else {
        for (const t of tags) {
          const arr = idsByGroup.get(t);
          if (arr) arr.push(id);
        }
      }
    }
    const accountGroups = [
      ...groupList.map((g) => ({
        key: g,
        name: g,
        accountIds: idsByGroup.get(g) || [],
      })),
      { key: '__ungrouped__', name: '未分组', accountIds: ungroupedIds },
    ];

    let activeGroupName: string | undefined;
    let activeGroupAccountIds: number[] = [];
    if (layoutMode !== 'classic') {
      let sg = '全部';
      try {
        sg = localStorage.getItem('__NV_SIDEBAR_GROUP__') || '全部';
      } catch {
        sg = '全部';
      }
      if (sg.startsWith('group:')) {
        const gName = sg.slice(6);
        activeGroupName = gName;
        activeGroupAccountIds = idsByGroup.get(gName) || [];
      } else if (sg === 'ungrouped') {
        activeGroupName = '未分组';
        activeGroupAccountIds = ungroupedIds;
      }
    } else {
      const cg = getSelectedGroup();
      if (cg && cg !== '全部') {
        activeGroupName = cg;
        activeGroupAccountIds = cg === '未分组' ? ungroupedIds : idsByGroup.get(cg) || [];
      }
    }

    return { accountGroups, activeGroupName, activeGroupAccountIds };
  }, [firefoxModalOpen, data, groupList, groupSet, layoutMode, getAccountTags]);

  // 实际下发运行任务
  async function dispatchRunAccounts(
    type: RunType,
    accountIDs: number[],
    runOptions?: {
      autoCloseAfterSignup?: boolean;
      forceReRedeem?: boolean;
      autoCloseAfterRedeem?: boolean;
      allowedCodes?: string[];
      perCodeRoundLimit?: number;
      tempMaxUses?: number;
      batchId?: string;
      autoCloseAfterConnect?: boolean;
      autoCloseAfterDisconnect?: boolean;
      forceReCollect?: boolean;
      autoCloseAfterCollect?: boolean;
      autoCloseAfterPrivacy?: boolean;
      autoCloseAfterReset?: boolean;
      resetAgentName?: string;
      resetBrowserEngine?: 'chrome' | 'firefox';
    },
  ) {
    if (!accountIDs.length) return;
    setIsWaitToRun(true);
    setTimeout(() => setIsWaitToRun(false), 3000);

    const selected = (data || []).filter((a: AccountData) => accountIDs.includes(a.id));
    const hasWaiting = selected.some((a) => a.status === AccountStatusEnum.WAITING_FOR_ACTION);

    const currentGroup = getOpenGroupByCurrentLayout();
    const groupUrlMap = getGroupUrlMap();
    const rawTargetUrl = String(groupUrlMap[currentGroup] || '').trim() || undefined;
    const targetUrl = (() => {
      // Gmail / Outlook 仅登录对应邮箱账号；Muse 注册/邀请码/关联连接器/收集邀约码/数据控制固定操作 muse.ai，不跳转分组自定义网址
      if (
        type === 'gmail' ||
        type === 'outlook' ||
        type === 'google_2fa' ||
        type === 'google_pwd' ||
        type === 'muse' ||
        type === 'muse_invite' ||
        type === 'muse_connect' ||
        type === 'muse_disconnect' ||
        type === 'muse_collect' ||
        type === 'muse_privacy' ||
        type === 'muse_reset'
      ) {
        return undefined;
      }
      if (!rawTargetUrl) return undefined;
      return rawTargetUrl;
    })();

    const finalRunOptions = (() => {
      if (type === 'muse') {
        return {
          ...runOptions,
          autoCloseAfterSignup: runOptions?.autoCloseAfterSignup ?? museAutoClose.signup,
        };
      }
      if (type === 'muse_invite') {
        return {
          ...runOptions,
          autoCloseAfterRedeem: runOptions?.autoCloseAfterRedeem ?? museAutoClose.redeem,
        };
      }
      if (type === 'muse_connect') {
        return {
          ...runOptions,
          autoCloseAfterConnect: runOptions?.autoCloseAfterConnect ?? museAutoClose.connect,
        };
      }
      if (type === 'muse_disconnect') {
        const latestDisconnectClose = readMuseAutoCloseConfig().disconnect;
        return {
          ...runOptions,
          autoCloseAfterDisconnect: runOptions?.autoCloseAfterDisconnect ?? latestDisconnectClose,
        };
      }
      if (type === 'muse_collect') {
        return {
          ...runOptions,
          autoCloseAfterCollect: runOptions?.autoCloseAfterCollect ?? museAutoClose.collect,
        };
      }
      if (type === 'muse_privacy') {
        return {
          ...runOptions,
          autoCloseAfterPrivacy: runOptions?.autoCloseAfterPrivacy ?? museAutoClose.privacy,
        };
      }
      if (type === 'muse_reset') {
        return {
          ...runOptions,
          autoCloseAfterReset: runOptions?.autoCloseAfterReset ?? museAutoClose.reset,
        };
      }
      return runOptions;
    })();

    if (hasWaiting) {
      modal.confirm({
        title: '有账号正在等待操作，重新执行将会接管当前步骤，是否继续？',
        onOk: () => IPC.send('runAccountsByIDs', accountIDs, type, targetUrl, finalRunOptions),
      });
    } else {
      await IPC.send('runAccountsByIDs', accountIDs, type, targetUrl, finalRunOptions);
    }
  }

  // 运行
  async function runAccountsByIDs(
    type: RunType,
    ids?: number[],
  ) {
    const accountIDs = ids && ids.length ? ids : selectedRowKeys.map(Number);
    if (!accountIDs.length) return;

    // Muse 批量兑现邀请码 / 刮刮乐收集邀约码：打开邀请码中心弹窗
    if (type === 'muse_invite') {
      setMuseInviteModalState({ open: true, tab: 'redeem', targetIds: accountIDs });
      return;
    }
    if (type === 'muse_collect') {
      setMuseInviteModalState({ open: true, tab: 'collect', targetIds: accountIDs });
      return;
    }
    if (type === 'muse_reset') {
      const boundFirefoxCount = accountIDs.filter((id) => Boolean(ffBindings[id])).length;
      setMuseResetModalState({
        open: true,
        targetIds: accountIDs,
        agentName: 'Muse',
        browserEngine: boundFirefoxCount === accountIDs.length && boundFirefoxCount > 0 ? 'firefox' : 'chrome',
      });
      return;
    }
    if (type === 'google_2fa') {
      modal.confirm({
        title: `确认为选中的 ${accountIDs.length} 个账号更换 Google 二步验证 (2FA)？`,
        content: (
          <div style={{ fontSize: 13, lineHeight: 1.7 }}>
            <div>• 将自动打开账号进入 Google 身份验证器设置页并更换为全新 2FA 密钥（原密钥将失效）。</div>
            <div>• <strong>安全保障</strong>：提交校验前会先把新旧密钥一起备份至 <code>google-2fa-backup.jsonl</code>，且仅在 Google 验证通过后才自动更新数据库中的 2FA 密钥。</div>
            <div>• 遇到人机/设备验证时会自动暂停等待人工通过，不会堆积窗口。</div>
          </div>
        ),
        okText: '确认更换',
        cancelText: '取消',
        onOk: () => dispatchRunAccounts(type, accountIDs),
      });
      return;
    }

    if (type === 'google_pwd') {
      setBatchPasswordModalState({
        open: true,
        initialTab: 'edit',
        initialActionMode: 'google_auto',
        targetIds: accountIDs,
      });
      return;
    }

    await dispatchRunAccounts(type, accountIDs);
  }
  const handleRunClick = useCallback(async (runType: RunType, idsOverride?: number[]) => {
    const targetIds = idsOverride && idsOverride.length ? idsOverride : undefined;
    if (!targetIds && !hasSelection) {
      msg.warning('请先勾选账号');
      return;
    }
    if (!settings?.runFlag) {
      msg.warning('请先开启运行开关');
      return;
    }
    await runAccountsByIDs(runType, targetIds);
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
          setTimeout(() => { refreshOpenStates(); refreshMetaSafe(true); }, 600);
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
      <Tooltip title={`点击复制${name} `}>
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

  const BaseInfo = function BaseInfo({ rec, columnVisibility }: { rec: AccountData; columnVisibility: ColumnVisibility }) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        flexShrink: 0
      }}>
        {columnVisibility.email && (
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
        )}
        {ffStatusBindings[String(rec.id)] && (
          <Tooltip title={`Firefox 容器：${ffStatusBindings[String(rec.id)].ffInstanceId} / ${ffStatusBindings[String(rec.id)].containerName}；Muse ${ffStatusBindings[String(rec.id)].museSyncedAt ? '已记录同步登录' : '尚无同步登录记录'}`}>
            <Tag color={ffStatusBindings[String(rec.id)].museSyncedAt ? 'green' : 'orange'} style={{ ...uniformTagStyle, fontSize: 10.5, paddingInline: 4 }}>
              🦊 {ffStatusBindings[String(rec.id)].ffInstanceId} · Muse{ffStatusBindings[String(rec.id)].museSyncedAt ? '已同步' : '未确认'}
            </Tag>
          </Tooltip>
        )}
        {(() => {
          const qd = formatQuotaDisplay(museWorkerByAccount[String(rec.id)]?.quota);
          if (!qd) return null;
          return (
            <Tooltip title={qd.tip}>
              <Tag color={qd.color} style={{ ...uniformTagStyle, fontSize: 10.5, paddingInline: 4 }}>
                📊 {qd.shortText}
              </Tag>
            </Tooltip>
          );
        })()}
        {columnVisibility.password && (
          <Tooltip title="点击复制密码">
            <Tag
              className={"tag--field"}
              style={uniformTagStyle}
              onClick={() => { IPC.send('writeToClipboard', rec.password || ''); msg.success('密码已复制'); }}
            >
              PWD
            </Tag>
          </Tooltip>
        )}
        {columnVisibility.twoFactor && rec.twoFactorCode ? (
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
        {/* 插件图标 */}
        <AccountExtensionIcons
          extensions={extensionMap[rec.email] || []}
          collapsed={extensionsCollapsed}
          loading={extensionLoading[rec.email]}
        />
        {/* 浏览历史 */}
        <AccountHistoryBadge
          email={rec.email}
          historyCount={historyMap[rec.email]?.count || 0}
          lastVisitTime={historyMap[rec.email]?.lastVisit}
          loading={historyLoading[rec.email]}
          onShowHistory={(email) => setHistoryModalEmail(email)}
        />
      </div>
    );
  };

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

  // 移除 React.memo 以确保颜色变化时能正确更新
  const EditTag = function EditTag({ id, tags, compact = false, columnVisibility, _colorVersion }: { id: number; tags: string[]; compact?: boolean; columnVisibility: ColumnVisibility; _colorVersion?: string }) {
    // 过滤掉ord标签，并根据设置过滤分组/书签标签
    const visibleTags = useMemo(() => {
      const allTags = stripOrdTags(tags || []);
      const filtered = allTags.filter(t => {
        const isGroup = groupTagsCache.includes(t);
        const isBookmark = candidateBk.includes(t);
        if (isGroup && !columnVisibility.groupTags) return false;
        if (isBookmark && !columnVisibility.bookmarkTags) return false;
        return true;
      });

      return filtered;
    }, [tags, columnVisibility.groupTags, columnVisibility.bookmarkTags, groupTagsCache, candidateBk, id]);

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

    // 为标签设置样式的函数（支持自定义颜色）
    const getTagStyle = useCallback((tagName: string) => {
      const baseStyle = groupTagsCache.includes(tagName) ? tagStyleCache.groupStyle : tagStyleCache.baseStyle;
      // 直接从 tagColors 获取颜色，确保实时更新
      const customColor = tagColors[tagName] || '';
      if (customColor) {
        return {
          ...baseStyle,
          backgroundColor: `${customColor}20`,
          color: customColor,
          borderColor: customColor,
        };
      }
      return baseStyle;
    }, [groupTagsCache, tagStyleCache, tagColors]);

    const more = extra > 0 ? (
      <Popover content={
        <Space wrap>
          {rest.map((t, i) => {
            const isGroup = groupTagsCache.includes(t);
            const cls = isGroup ? 'tag--group' : undefined;
            return (
              <ColorableTag
                key={i}
                tagName={t}
                isGroup={isGroup}
                className={cls}
                style={getTagStyle(t)}
                color={getTagColor(t)}
                onOpenColorModal={setColorModalTag}
              />
            );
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
                return (
                  <ColorableTag
                    key={i}
                    tagName={t}
                    isGroup={isGroup}
                    className={cls}
                    style={{ ...getTagStyle(t), marginRight: 4 }}
                    color={getTagColor(t)}
                    onOpenColorModal={setColorModalTag}
                  />
                );
              }) : null}
              {more}
            </>
          ) :
            visibleTags && visibleTags.length ?
              visibleTags.map((t, i) => {
                const isGroup = groupTagsCache.includes(t);
                const cls = isGroup ? 'tag--group' : undefined;
                return (
                  <ColorableTag
                    key={i}
                    tagName={t}
                    isGroup={isGroup}
                    className={cls}
                    style={{ ...getTagStyle(t), marginRight: 4, marginBottom: 4 }}
                    color={getTagColor(t)}
                    onOpenColorModal={setColorModalTag}
                  />
                );
              }) : null
        }
        <Tooltip title="编辑标签">
          <Button
            size="small"
            type="link"
            onClick={() => openEditTagsForAccount(id)}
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
    );
  };






  const OpenBrowserButton = useMemo(() => ({ id, groupName }: { id: number; groupName?: string }) => {
    return (
      <Tooltip title='打开（持久化 Profile）'>
        <Button size="small" className="btn-plain btn-char"
          style={{ flexShrink: 0, minWidth: 'fit-content' }}
          onClick={async () => {
            // 读取分组默认链接，按账号标签匹配（忽略大小写/前后空格，过滤隐藏排序标签；自动补协议）
            let urlMap: Record<number, string> | undefined;
            let currentGroup = '';
            try {
              const map = getGroupUrlMap();
              // 当前行分组优先，否则回退到当前选中的分组
              currentGroup = groupName || getSelectedGroup();
              const built = resolveOpeningUrls([id], currentGroup, map);
              urlMap = Object.keys(built).length ? built : undefined;
              // 未匹配到分组默认链接时，不再按标签回退，保持为空以打开默认空白页
            } catch { }
            const notRegistered = await IPC.send('openBrowsersByIds', [id], urlMap || undefined);
            if (notRegistered.length) {
              msg.error("打开失败");
            } else {
              // 记录打开的分组名称和时间
              const currentMeta = metaMap[id] || { tags: [], note: '' };
              const groupName = currentGroup || '全部';
              const now = Date.now();

              // 更新分组的打开时间
              const updatedTimeByGroup = {
                ...(currentMeta.lastOpenTimeByGroup || {}),
                [groupName]: now
              };

              // 更新运行中的分组列表
              // 如果当前浏览器未打开（openMap[id]为false），说明是新的一次运行，重置列表
              // 如果已打开，则追加当前分组
              // 修正：如果最近一次运行时间在15秒内，也视为"已打开"（避免快速点击多个分组时，因openMap延迟导致列表重置）
              const isBrowserOpen = !!openMap[id];
              const allTimes = currentMeta.lastOpenTimeByGroup ? Object.values(currentMeta.lastOpenTimeByGroup) : [];
              const maxPrevTime = allTimes.length ? Math.max(...allTimes) : 0;
              const isRecentRun = (Date.now() - maxPrevTime) < 15000;

              let newRunningGroups: string[] = [];

              if (!isBrowserOpen && !isRecentRun) {
                newRunningGroups = [groupName];
              } else {
                const oldGroups = currentMeta.runningGroups || [];
                newRunningGroups = Array.from(new Set([...oldGroups, groupName]));
              }

              const error = await IPC.send('setAccountMeta', {
                id,
                tags: currentMeta.tags || [],
                note: currentMeta.note || '',
                lastOpenTimeByGroup: updatedTimeByGroup,
                runningGroups: newRunningGroups
              });

              if (error) {
                // console.error('保存分组信息失败:', error);
              }
            }
            // 在分组模式下使用静默刷新，保持位置状态
            await silentRefreshOpenStates();
            setTimeout(silentRefreshOpenStates, 700);

            // 刷新完成后再更新本地状态，确保不被覆盖
            if (!notRegistered.length) {
              const updateLocalState = () => {
                // console.log('[DEBUG] 更新本地状态');
                const groupName = currentGroup || '全部';
                const now = Date.now();
                const isBrowserOpen = !!openMap[id];

                setMetaMap(prev => {
                  const currentMeta = prev[id] || { tags: [], note: '' };
                  const updatedTimeByGroup = {
                    ...(currentMeta.lastOpenTimeByGroup || {}),
                    [groupName]: now
                  };

                  const allTimes = currentMeta.lastOpenTimeByGroup ? Object.values(currentMeta.lastOpenTimeByGroup) : [];
                  const maxPrevTime = allTimes.length ? Math.max(...allTimes) : 0;
                  const isRecentRun = (Date.now() - maxPrevTime) < 15000;

                  let newRunningGroups: string[] = [];
                  if (!isBrowserOpen && !isRecentRun) {
                    newRunningGroups = [groupName];
                  } else {
                    const oldGroups = currentMeta.runningGroups || [];
                    newRunningGroups = Array.from(new Set([...oldGroups, groupName]));
                  }

                  return {
                    ...prev,
                    [id]: {
                      ...currentMeta,
                      lastOpenTimeByGroup: updatedTimeByGroup,
                      runningGroups: newRunningGroups
                    }
                  };
                });
                // console.log('[DEBUG] 本地状态更新完成');
              };

              // 立即更新一次
              updateLocalState();
              // 在所有刷新完成后再更新一次，确保不被覆盖
              setTimeout(updateLocalState, 1000);
              setTimeout(updateLocalState, 2000);
            }
          }}>开</Button>
      </Tooltip>
    )
  }, [metaMap, viewMode, openMap]);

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
            // 立即清空本地运行标记并更新打开状态，避免 UI 继续显示“运行中”
            setOpenMap((prev) => prev[id] ? { ...prev, [id]: false } : prev);
            setMetaMap((prev) => {
              const current = prev[id];
              if (!current) return prev;
              if (!current.runningGroups || !current.runningGroups.length) return prev;
              return { ...prev, [id]: { ...current, runningGroups: [] } };
            });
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
      <Space size={2}>
        {ROW_RUN_ORDER.map((type) => {
          const config = effectiveRunConfig[type];
          return (
            <Tooltip key={type} title={config.tooltip}>
              <Button
                size="small"
                type="text"
                className="btn-plain btn-char btn-compact"
                style={{ minWidth: 24, padding: '0 2px', fontSize: 12, fontWeight: 500 }}
                onClick={async (e) => {
                  e.stopPropagation();
                  await runAccountsByIDs(type, [id]);
                  await silentRefreshOpenStates();
                  setTimeout(silentRefreshOpenStates, 1200);
                }}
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
  function RenderRowCard(rec: AccountData, columnVisibility: ColumnVisibility, selectedGroup: string) {
    const meta = metaMap[rec.id] || { tags: [], note: '' };

    return (
      <div style={{ padding: 0, lineHeight: 1.0 }}>
        <Flex align="center" justify="space-between" wrap={false} style={{ minHeight: 34 }}>
          <Space size={1} wrap={false} style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
            <BaseInfo rec={rec} columnVisibility={columnVisibility} />
          </Space>
          <div style={{ flexShrink: 0, minWidth: 'fit-content' }}>
            <CombinedStatusTag
              status={rec.status}
              label={getAccountStatusLabel(rec.status, rec.lastVerifiedTimestamp, rec.logs)}
              logs={rec.logs}
              lastVerifiedTimestamp={rec.lastVerifiedTimestamp}
              opened={!!openMap[rec.id]}
              currentGroup={(rec as any).__rowKey ? String((rec as any).__rowKey).split('#')[1]?.trim() : selectedGroup}
              lastOpenTimeByGroup={meta.lastOpenTimeByGroup}
              runningGroups={meta.runningGroups}
              showRunStatus={columnVisibility.openStatus}
              showOpenStatus={columnVisibility.runStatus}
              showLastRunTime={columnVisibility.lastRunTime}
            />
          </div>
        </Flex>

        <Flex align="center" justify="space-between" wrap={false} style={{ marginTop: 0, minHeight: 24 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', display: 'flex', alignItems: 'center' }}>
            <Space size={0} wrap={false} style={{ overflow: 'hidden', flex: '1 1 auto', minWidth: 0, marginLeft: 8 }}>
              <EditTag id={rec.id} tags={meta.tags} columnVisibility={columnVisibility} _colorVersion={tagColorsVersion} />
            </Space>
            {columnVisibility.note && (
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
            )}
          </div>
          <Space size={0} wrap={false} style={{ flexShrink: 0, minWidth: 'fit-content', marginLeft: 8 }}>
            {columnVisibility.openButton && <OpenBrowserButton id={rec.id} groupName={(rec as any).__rowKey ? String((rec as any).__rowKey).split('#')[1]?.trim() : undefined} />}
            {columnVisibility.closeButton && <CloseBrowserButton id={rec.id} />}
            {columnVisibility.menu && <RowActions id={rec.id} />}
          </Space>
        </Flex>
      </div>
    );
  };

  // 精简一行
  function RenderRowCompact(rec: AccountData, columnVisibility: ColumnVisibility, selectedGroup: string) {
    const meta = metaMap[rec.id] || { tags: [], note: '' };

    return (
      <div style={{ padding: 0 }}>
        <Flex align="center" justify="space-between" wrap={false} style={{ minHeight: 32 }}>
          <Space size={1} wrap={false} style={{ flex: '1 1 auto', minWidth: 0, alignItems: 'center', overflow: 'hidden' }}>
            <BaseInfo rec={rec} columnVisibility={columnVisibility} />
            <Space size={0} wrap={false} style={{ overflow: 'hidden', flex: '1 1 auto', minWidth: 0, marginLeft: 8 }}>
              <EditTag id={rec.id} tags={meta.tags} compact={true} columnVisibility={columnVisibility} _colorVersion={tagColorsVersion} />
            </Space>
            {columnVisibility.note && (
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
            )}
          </Space>

          <Space size={0} style={{ flexShrink: 0, minWidth: 'fit-content' }}>
            <CombinedStatusTag
              status={rec.status}
              label={getAccountStatusLabel(rec.status, rec.lastVerifiedTimestamp, rec.logs)}
              logs={rec.logs}
              lastVerifiedTimestamp={rec.lastVerifiedTimestamp}
              opened={!!openMap[rec.id]}
              currentGroup={(rec as any).__rowKey ? String((rec as any).__rowKey).split('#')[1]?.trim() : selectedGroup}
              lastOpenTimeByGroup={meta.lastOpenTimeByGroup}
              runningGroups={meta.runningGroups}
              showRunStatus={columnVisibility.openStatus}
              showOpenStatus={columnVisibility.runStatus}
              showLastRunTime={columnVisibility.lastRunTime}
            />
            {columnVisibility.openButton && <OpenBrowserButton id={rec.id} groupName={(rec as any).__rowKey ? String((rec as any).__rowKey).split('#')[1]?.trim() : undefined} />}
            {columnVisibility.closeButton && <CloseBrowserButton id={rec.id} />}
            {columnVisibility.menu && <RowActions id={rec.id} />}
          </Space>
        </Flex>
      </div>
    );
  };

  // 使用函数的方式调用，识别为函数模板而不是组件，不然渲染的时候会识别为新组件造成图标重新挂载会闪烁
  const columns: ColumnsType<any> = [
    {
      title: '账号', key: '__card', render: (_v, rec) => {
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
        return (isCompact ? RenderRowCompact(rec as AccountData, columnVisibility, getSelectedGroup()) : RenderRowCard(rec as AccountData, columnVisibility, getSelectedGroup()));
      }
    },
  ];

  const rowSelection: TableRowSelection<any> = {
    selectedRowKeys: (viewMode === 'group')
      ? (function () {
        const rows = groupedRows;
        const map: Record<number, string[]> = {};
        rows.forEach((r: any) => { if (!r.__group) { (map[r.id] ||= []).push(r.__rowKey || String(r.id)); } });
        const out: Array<string | number> = [];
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

  const getOpenGroupByCurrentLayout = useCallback((): string => {
    // 新视图（table/detail）使用侧边栏分组；仅当选中的是 group:xxx 时才参与默认链接策略
    if (layoutMode !== 'classic') {
      try {
        const raw = String(localStorage.getItem('__NV_SIDEBAR_GROUP__') || '').trim();
        if (!raw.startsWith('group:')) return '';
        const g = raw.slice('group:'.length).trim();
        return g && g !== '全部' && g !== '未分组' && g !== '系统用户' ? g : '';
      } catch {
        return '';
      }
    }

    // 经典视图沿用原有分组选择
    return viewMode === 'group' ? getSelectedGroup() : '';
  }, [layoutMode, viewMode]);

  // NOTE: 不能在此处 early return，因为后续还有 useCallback hooks（React 规则：hooks 数量不能在渲染间变化）
  // isLoading 的处理移至 JSX return 中条件渲染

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
      a.download = `hedra - config - backup - ${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      msg.destroy();
      msg.success(`配置导出成功！包含 ${accountsData.length} 个账号`);

    } catch (error: any) {
      msg.destroy();
      msg.error(`导出失败: ${error?.message || String(error)} `);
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
              <p>即将导入以下数据，<strong style={{ color: 'var(--color-danger)' }}>当前数据将被覆盖</strong>：</p>
              <ul>
                <li>账号数据: {accounts?.length || 0} 个账号</li>
                <li>账号元数据: {Object.keys(accountMeta || {}).length} 个账号的标签和备注</li>
                <li>系统设置: {Object.keys(settings || {}).length} 项设置</li>
                <li>分组配置: {localStorageData?.__GROUP_TAGS__ ? JSON.parse(localStorageData.__GROUP_TAGS__).length : 0} 个分组</li>
                <li>书签数据: {bookmarks ? (() => {
                  try {
                    const count = bookmarks.roots?.bookmark_bar?.children?.filter((x: any) => x && x.type === 'url').length || 0;
                    return `${count} 个书签`;
                  } catch {
                    return '包含';
                  }
                })() : '不包含'}</li>
              </ul>
              <p style={{ color: 'var(--color-danger)', fontWeight: 'bold' }}>建议先备份当前配置！</p>
              <p className={"text-primary"} style={{ fontSize: '12px' }}>导入完成后，账号数据和对应的标签、备注都会自动恢复。</p>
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
            console.log(`导入本地存储: ${key} = ${value} `);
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
              console.warn(`账号${account.email} 元数据导入失败: `, error);
            }
          }
        }
      }

      // 8. 刷新数据
      await mutate(); // 刷新账号数据
      await mutateSettings(); // 刷新设置数据
      await refreshMetaSafe(); // 刷新元数据

      // 9. 刷新页面状态
      setViewMode(localStorageData?.__VIEW_MODE__ || 'list');
      if (localStorageData?.__GROUP_COLLAPSE__) {
        try {
          setCollapsed(JSON.parse(localStorageData.__GROUP_COLLAPSE__));
        } catch { }
      }

      // 10. 强制触发分组重新加载
      if (localStorageData?.__GROUP_TAGS__) {
        try {
          // 触发组件重新渲染以显示分组
          setMetaMap(prev => ({ ...prev }));
        } catch { }
      }

      msg.destroy();

      // 统计导入结果
      const importResults = [];
      if (accounts && Array.isArray(accounts) && accounts.length > 0) {
        const validCount = accounts.filter((acc: any) => acc && acc.email && acc.password && acc.email.includes('@')).length;
        if (validCount > 0) importResults.push(`${validCount} 个账号`);
      }
      if (localStorageData) {
        importResults.push('本地配置');
        // 检查分组数据
        if (localStorageData.__GROUP_TAGS__) {
          try {
            const groups = JSON.parse(localStorageData.__GROUP_TAGS__);
            if (Array.isArray(groups) && groups.length > 0) {
              importResults.push(`${groups.length} 个分组`);
            }
          } catch { }
        }
      }
      if (bookmarks) {
        let bookmarkCount = 0;
        try {
          if (bookmarks.roots && bookmarks.roots.bookmark_bar && bookmarks.roots.bookmark_bar.children) {
            bookmarkCount = bookmarks.roots.bookmark_bar.children.filter((x: any) => x && x.type === 'url').length;
          }
          importResults.push(`${bookmarkCount} 个书签`);
        } catch {
          importResults.push('书签数据');
        }
      }
      if (accountMeta && Object.keys(accountMeta).length > 0) {
        importResults.push(`${Object.keys(accountMeta).length} 个账号的元数据`);
      }

      const resultText = importResults.length > 0
        ? `已导入: ${importResults.join('、')} `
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
      msg.error(`导入失败: ${error?.message || String(error)} `);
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

  const isSystemView = userType === 'system';
  const newViewAllData = isSystemView ? systemAllData : (data || []);
  const newViewSortedData = isSystemView ? systemSortedData : sortedData;
  const newViewMetaMap = isSystemView ? (systemMetaMapForView as any) : metaMap;
  const newViewOpenMap = isSystemView ? (systemOpenMapForView as any) : openMap;
  const newViewExtensionMap = isSystemView ? sysExtensionMapView : extensionMap;
  const newViewExtensionLoading = isSystemView ? sysExtensionLoadingView : extensionLoading;
  const newViewHistoryMap = isSystemView ? {} : historyMap;
  const newViewHistoryLoading = isSystemView ? {} : historyLoading;



  const handleOpenByUserType = async (ids: any[], forceEngine?: 'chrome' | 'firefox') => {
    const currentGroup = getOpenGroupByCurrentLayout();
    const groupUrlMap = getGroupUrlMap();

    if (isSystemView) {
      const dirs = (ids || []).map((id) => String(id)).filter(Boolean);
      if (!dirs.length) return;
      let urlMap: Record<string, string> | undefined;
      
      const activePresetUrl = resolveActivePresetUrls();

      const rawUrl = activePresetUrl || String(groupUrlMap[currentGroup] || '').trim();
      const normalized = normalizeMultiUrls(rawUrl);
      if (normalized) {
        urlMap = {};
        dirs.forEach((d) => { urlMap![d] = normalized; });
      }
      await IPC.send('openSystemProfiles', dirs, urlMap);
      const st = await IPC.send('getSystemProfileOpenStates', dirs);
      setSysStatesView((prev) => ({ ...prev, ...(st || {}) }));
      return;
    }
    const accountIds = (ids || []).map((id) => Number(id)).filter((id) => Number.isFinite(id));
    if (!accountIds.length) return;
    const urlMap = resolveOpeningUrls(accountIds, currentGroup, groupUrlMap);
    const ffToastKey = forceEngine === 'firefox' ? 'open-firefox-container' : '';
    if (ffToastKey) {
      msg.loading({
        content: accountIds.length === 1 ? '正在打开火狐容器（若火狐未启动会自动拉起）…' : `正在批量打开 ${accountIds.length} 个火狐容器…`,
        key: ffToastKey,
        duration: 0,
      });
    }
    try {
      const notRegistered = await IPC.send('openBrowsersByIds', accountIds, urlMap, forceEngine);
      if (ffToastKey) {
        msg.destroy(ffToastKey);
      }
      if (notRegistered.length) {
        if (forceEngine !== 'firefox') {
          msg.warning(`有 ${notRegistered.length} 个账号已阻止打开`);
        }
      } else if (ffToastKey) {
        msg.success(`已打开 ${accountIds.length} 个火狐容器`);
      }
    } catch (e: any) {
      if (ffToastKey) msg.destroy(ffToastKey);
      msg.error(`打开失败：${e?.message || String(e)}`);
    }
    await silentRefreshOpenStates();
    setTimeout(silentRefreshOpenStates, 800);
  };

  const handleCloseByUserType = async (ids: any[]) => {
    if (isSystemView) {
      const dirs = (ids || []).map((id) => String(id)).filter(Boolean);
      if (!dirs.length) return;
      await IPC.send('closeSystemProfiles', dirs);
      const next: Record<string, boolean> = {};
      dirs.forEach((d) => { next[d] = false; });
      setSysStatesView((prev) => ({ ...prev, ...next }));
      return;
    }
    const accountIds = (ids || []).map((id) => Number(id)).filter((id) => Number.isFinite(id));
    if (!accountIds.length) return;
    await IPC.send('closeBrowsersByIds', accountIds);
    await silentRefreshOpenStates();
    setTimeout(silentRefreshOpenStates, 700);
    // 关闭浏览器后 Chrome 会把最新插件写入 Secure Preferences，延时自动重扫这些账号的插件
    const closedEmails = (data || [])
      .filter((a: any) => accountIds.includes(Number(a.id)))
      .map((a: any) => String(a.email || ''))
      .filter(Boolean);
    if (closedEmails.length) {
      setTimeout(() => { void refreshAccountExtensions(closedEmails); }, 1000);
    }
  };

  const handleBatchTagByUserType = async () => {
    if (isSystemView) {
      msg.info('系统账号批量标签编辑暂在经典分组面板里使用');
      return;
    }
    if (!selectedRowKeys.length) return msg.warning('请先勾选账号');
    await loadCandidateTags();
    setBatchOpen(true);
  };

  const handleQuickGroupTargetChange = useCallback((group: string) => {
    setQuickGroupTarget(group);
    try {
      if (group) localStorage.setItem(QUICK_GROUP_TARGET_STORAGE_KEY, group);
      else localStorage.removeItem(QUICK_GROUP_TARGET_STORAGE_KEY);
    } catch { }
  }, []);

  const getCurrentSidebarCustomGroup = useCallback(() => {
    try {
      const raw = String(localStorage.getItem('__NV_SIDEBAR_GROUP__') || '').trim();
      if (!raw.startsWith('group:')) return '';
      return raw.slice('group:'.length).trim();
    } catch {
      return '';
    }
  }, []);

  const handleQuickAssignGroupByUserType = useCallback(async (idsOverride?: React.Key[]) => {
    if (!quickGroupTarget) {
      msg.warning('请先选择快捷分组');
      return;
    }

    if (isSystemView) {
      const directories = (idsOverride || selectedRowKeys).map(String).filter(Boolean);
      if (!directories.length) {
        msg.warning('请先勾选账号');
        return;
      }

      for (const directory of directories) {
        const meta = sysMetaView[directory] || { tags: [], note: '' };
        const oldTags = Array.isArray(meta.tags) ? meta.tags : [];
        const hiddenTags = oldTags.filter(isHiddenOrdTag);
        const visibleTags = stripOrdTags(oldTags);
        const nextTags = Array.from(new Set([...visibleTags, quickGroupTarget, ...hiddenTags]));
        await IPC.send('setSystemProfileMeta', { directory, tags: nextTags, note: meta.note || '' });
      }

      setSysMetaView((prev) => {
        const next = { ...prev };
        directories.forEach((directory) => {
          const meta = next[directory] || { tags: [], note: '' };
          const oldTags = Array.isArray(meta.tags) ? meta.tags : [];
          const hiddenTags = oldTags.filter(isHiddenOrdTag);
          const visibleTags = stripOrdTags(oldTags);
          next[directory] = {
            ...meta,
            tags: Array.from(new Set([...visibleTags, quickGroupTarget, ...hiddenTags])),
          };
        });
        return next;
      });
      msg.success(`已将 ${directories.length} 个系统账号放入「${quickGroupTarget}」`);
      return;
    }

    const accountIds = (idsOverride || selectedRowKeys).map(Number).filter((id) => Number.isFinite(id));
    if (!accountIds.length) {
      msg.warning('请先勾选账号');
      return;
    }

    for (const id of accountIds) {
      const meta = metaMap[id] || { tags: [], note: '' };
      const oldTags = Array.isArray(meta.tags) ? meta.tags : [];
      const hiddenTags = oldTags.filter(isHiddenOrdTag);
      const visibleTags = stripOrdTags(oldTags);
      const nextTags = Array.from(new Set([...visibleTags, quickGroupTarget, ...hiddenTags]));
      const error = await IPC.send('setAccountMeta', { id, tags: nextTags, note: meta.note || '' });
      if (error) {
        msg.error(error);
        return;
      }
      setMetaMap((prev) => ({
        ...prev,
        [id]: {
          ...(prev[id] || { note: '' }),
          tags: nextTags,
        },
      }));
    }
    msg.success(`已将 ${accountIds.length} 个账号放入「${quickGroupTarget}」`);
  }, [quickGroupTarget, isSystemView, selectedRowKeys, sysMetaView, IPC, msg, metaMap, setMetaMap]);

  const handleRemoveFromCurrentGroupByUserType = useCallback(async (idsOverride?: React.Key[], keepOnlyCurrent = false) => {
    const currentGroup = getCurrentSidebarCustomGroup();
    if (!currentGroup) {
      msg.warning('请先在左侧分组区选中一个自定义分组');
      return;
    }

    if (isSystemView) {
      const directories = (idsOverride || selectedRowKeys).map(String).filter(Boolean);
      if (!directories.length) {
        msg.warning('请先勾选账号');
        return;
      }

      for (const directory of directories) {
        const meta = sysMetaView[directory] || { tags: [], note: '' };
        const oldTags = Array.isArray(meta.tags) ? meta.tags : [];
        const hiddenTags = oldTags.filter(isHiddenOrdTag);
        const visibleTags = stripOrdTags(oldTags).filter((tag) => keepOnlyCurrent ? tag === currentGroup : tag !== currentGroup);
        const nextTags = Array.from(new Set([...visibleTags, ...hiddenTags]));
        await IPC.send('setSystemProfileMeta', { directory, tags: nextTags, note: meta.note || '' });
      }

      setSysMetaView((prev) => {
        const next = { ...prev };
        directories.forEach((directory) => {
          const meta = next[directory] || { tags: [], note: '' };
          const oldTags = Array.isArray(meta.tags) ? meta.tags : [];
          const hiddenTags = oldTags.filter(isHiddenOrdTag);
          const visibleTags = stripOrdTags(oldTags).filter((tag) => keepOnlyCurrent ? tag === currentGroup : tag !== currentGroup);
          next[directory] = {
            ...meta,
            tags: Array.from(new Set([...visibleTags, ...hiddenTags])),
          };
        });
        return next;
      });
      msg.success(`已将 ${directories.length} 个系统账号${keepOnlyCurrent ? `保留「${currentGroup}」，移除其他分组` : `从「${currentGroup}」移除`}`);
      return;
    }

    const accountIds = (idsOverride || selectedRowKeys).map(Number).filter((id) => Number.isFinite(id));
    if (!accountIds.length) {
      msg.warning('请先勾选账号');
      return;
    }

    for (const id of accountIds) {
      const meta = metaMap[id] || { tags: [], note: '' };
      const oldTags = Array.isArray(meta.tags) ? meta.tags : [];
      const hiddenTags = oldTags.filter(isHiddenOrdTag);
      const visibleTags = stripOrdTags(oldTags).filter((tag) => keepOnlyCurrent ? tag === currentGroup : tag !== currentGroup);
      const nextTags = Array.from(new Set([...visibleTags, ...hiddenTags]));
      const error = await IPC.send('setAccountMeta', { id, tags: nextTags, note: meta.note || '' });
      if (error) {
        msg.error(error);
        return;
      }
      setMetaMap((prev) => ({
        ...prev,
        [id]: {
          ...(prev[id] || { note: '' }),
          tags: nextTags,
        },
      }));
    }
    msg.success(`已将 ${accountIds.length} 个账号${keepOnlyCurrent ? `保留「${currentGroup}」，移除其他分组` : `从「${currentGroup}」移除`}`);
  }, [getCurrentSidebarCustomGroup, isSystemView, selectedRowKeys, sysMetaView, IPC, msg, metaMap, setMetaMap]);

  const handleDeleteByUserType = () => {
    if (isSystemView) {
      msg.info('系统账号不支持此删除操作');
      return;
    }
    handleDeleteSelected();
  };

  const handleRunByUserType = (type: string, idsOverride?: number[]) => {
    if (isSystemView) {
      msg.info('系统账号不支持运行任务');
      return;
    }
    void handleRunClick(type as any, idsOverride);
  };

  const handleCheckLoginStatusByUserType = async (idsOverride?: number[]) => {
    if (isSystemView) {
      if (!idsOverride) msg.info('系统账号不支持离线状态检测');
      return;
    }
    const ids = idsOverride || selectedRowKeys.map(Number).filter(id => Number.isFinite(id));
    if (!ids.length) {
      if (!idsOverride) msg.warning('请先勾选账号');
      return;
    }
    if (!idsOverride) msg.loading({ content: '正在检测会话状态...', key: 'checkLogin' });
    try {
      const results = await IPC.send('checkLoginSessions', ids);
      const loggedInCount = results.filter((r: any) => r.status === 'logged_in').length;
      const expiredCount = results.filter((r: any) => r.status === 'expired').length;
      if (!idsOverride) {
        msg.success({
          content: `检测完成: 已登录 ${loggedInCount}, 已过期 ${expiredCount}, 无会话 ${results.length - loggedInCount - expiredCount}`,
          key: 'checkLogin',
          duration: 8
        });
      }
      
      // 更新内存中的状态
      setLoginStatusMap(prev => {
        const next = { ...prev };
        for (const res of results) {
          next[res.id] = { status: res.status, label: res.label };
        }
        return next;
      });
    } catch (e: any) {
      if (!idsOverride) msg.error({ content: '检测失败: ' + e.message, key: 'checkLogin' });
    }
  };



  const handleSaveNoteByUserType = async (id: any, note: string) => {
    if (isSystemView) {
      const directory = String(id);
      const tags = sysMetaView[directory]?.tags || [];
      await IPC.send('setSystemProfileMeta', { directory, tags, note });
      setSysMetaView((prev) => ({ ...prev, [directory]: { ...(prev[directory] || { tags: [] }), note } }));
      return;
    }
    const meta = metaMap[id] || { tags: [], note: '' };
    await IPC.send('setAccountMeta', { id, tags: meta.tags || [], note });
    setMetaMap((prev: any) => ({ ...prev, [id]: { ...prev[id], note } }));
  };

  const handleSaveBadgesByUserType = async (id: any, badges: string[]) => {
    if (isSystemView) {
      const directory = String(id);
      const prev = sysMetaView[directory] || { tags: [], note: '' };
      await IPC.send('setSystemProfileMeta', { directory, tags: prev.tags, note: prev.note, badges });
      setSysMetaView((p) => ({ ...p, [directory]: { ...p[directory], badges } }));
      return;
    }
    const meta = metaMap[id] || { tags: [], note: '' };
    await IPC.send('setAccountMeta', { id, tags: meta.tags || [], note: meta.note || '', badges });
    setMetaMap((prev: any) => ({ ...prev, [id]: { ...prev[id], badges } }));
  };

  const handleUpdateSidebarGroup = async (oldName: string, newName?: string) => {
    if (newName === oldName) return;
    const replaceTags = (tags: string[] = []) => Array.from(new Set(
      tags.flatMap(tag => tag === oldName ? (newName ? [newName] : []) : [tag])
    ));
    if (newName) {
      const res = await IPC.send('renameAccountGroup', oldName, newName);
      setMetaMap(prev => Object.fromEntries(Object.entries(prev).map(([id, meta]) => [id, { ...meta, tags: replaceTags(meta.tags) }])));
      setSysMetaView(prev => Object.fromEntries(Object.entries(prev).map(([id, meta]) => [id, { ...meta, tags: replaceTags(meta.tags) }])));
      writeGroups(res?.groups || groupList.map(group => group === oldName ? newName : group), { sync: false });
      removeLegacyGroupUrlKeys(oldName);
      if (res?.groupUrls) setGroupUrlMap(res.groupUrls, { sync: false });
      if (quickGroupTarget === oldName) handleQuickGroupTargetChange(newName);
      return;
    }
    const res = await IPC.send('deleteAccountGroup', oldName);
    setMetaMap(prev => Object.fromEntries(Object.entries(prev).map(([id, meta]) => [id, { ...meta, tags: replaceTags(meta.tags) }])));
    setSysMetaView(prev => Object.fromEntries(Object.entries(prev).map(([id, meta]) => [id, { ...meta, tags: replaceTags(meta.tags) }])));
    writeGroups(res?.groups || groupList.filter(group => group !== oldName), { sync: false });
    removeLegacyGroupUrlKeys(oldName);
    if (res?.groupUrls) setGroupUrlMap(res.groupUrls, { sync: false });
    if (quickGroupTarget === oldName) handleQuickGroupTargetChange('');
  };

  const handleSaveThumbnailsByUserType = async (id: any, thumbnails: Array<{ id: string; data: string; label?: string }>) => {
    if (isSystemView) {
      const directory = String(id);
      const prev = sysMetaView[directory] || { tags: [], note: '' };
      await IPC.send('setSystemProfileMeta', { directory, tags: prev.tags, note: prev.note, thumbnails });
      setSysMetaView((p) => ({ ...p, [directory]: { ...p[directory], thumbnails } }));
      return;
    }
    const meta = metaMap[id] || { tags: [], note: '' };
    await IPC.send('setAccountMeta', { id, tags: meta.tags || [], note: meta.note || '', thumbnails });
    setMetaMap((prev: any) => ({ ...prev, [id]: { ...prev[id], thumbnails } }));
  };

  const handleEditTagsByUserType = (id: React.Key) => {
    if (isSystemView) {
      const directory = String(id);
      const tags = sysMetaView[directory]?.tags || [];
      openEditTagsForSystem(directory, tags);
      return;
    }
    const accountId = Number(id);
    if (!Number.isFinite(accountId)) return;
    openEditTagsForAccount(accountId);
  };

  const handleSelectAllByUserType = () => {
    if (isSystemView) {
      setSelectedRowKeys(newViewSortedData.map((d: any) => String(d.id)));
      return;
    }
    onSelectAll();
  };

  const handleInvertByUserType = () => {
    if (isSystemView) {
      const all = newViewSortedData.map((d: any) => String(d.id));
      setSelectedRowKeys((prev: React.Key[]) => {
        const cur = new Set(prev.map(String));
        all.forEach((id) => {
          if (cur.has(id)) cur.delete(id);
          else cur.add(id);
        });
        return Array.from(cur);
      });
      return;
    }
    onInvert();
  };

  const handleClearByUserType = () => {
    if (isSystemView) {
      setSelectedRowKeys([]);
      return;
    }
    onClear();
  };

  const thumbSize = Math.max(16, Math.floor(rowHeight * 0.7) - 3);
  const avatarSize = Math.max(20, Math.floor(rowHeight * 0.8) - 4);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        padding: '6px',
        ['--row-height-compact' as any]: `${rowHeight}px`,
        ['--row-height-regular' as any]: `${rowHeight}px`,
        ['--thumb-size' as any]: `${thumbSize}px`,
        ['--avatar-size' as any]: `${avatarSize}px`
      }}
    >
      {isLoading && (
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: 400 }}><Spin size="large" /></div>
      )}
      <div style={{ display: isLoading ? 'none' : 'contents' }}>
      {msgHolder}
      {modalHolder}
      <CopyExtensionsModal
        open={copyExtensionsOpen}
        onCancel={() => setCopyExtensionsOpen(false)}
        targetIds={selectedRowKeys.map(Number)}
        data={data || []}
        onCopied={(emails) => { void refreshAccountExtensions(emails); }}
      />
      <BatchInstallExtensionModal
        open={batchInstallExtOpen}
        onClose={() => setBatchInstallExtOpen(false)}
        selectedIds={selectedRowKeys.map(Number).filter((n) => Number.isInteger(n) && n > 0)}
        IPC={IPC}
        msg={msg}
        onFinished={() => { void silentRefreshOpenStates(); }}
      />
      <FbBanCheckModal
        open={fbBanCheckOpen}
        onClose={() => setFbBanCheckOpen(false)}
        selectedIds={selectedRowKeys.map(Number).filter((id) => Number.isFinite(id))}
        accounts={(data || []).map((a) => ({ id: a.id, email: a.email }))}
        IPC={IPC}
        msg={msg}
        onAccountTagged={async (accountId) => {
          try {
            const updated = await IPC.send('getAccountMeta', [accountId]);
            if (updated?.[accountId]) {
              setMetaMap((prev) => ({ ...prev, [accountId]: updated[accountId] }));
            }
          } catch {}
        }}
      />

      {/* 全局浏览历史弹窗 */}
      <BrowserHistoryModal
        email={historyModalEmail}
        onClose={() => setHistoryModalEmail(null)}
      />
      {/* Muse 邀请码中心（批量兑现 & 刮刮乐收码） */}
      <MuseInviteModal
        open={museInviteModalState.open}
        initialTab={museInviteModalState.tab}
        targetAccounts={museInviteTargetAccounts}
        runFlag={!!settings?.runFlag}
        msg={msg}
        autoCloseConfig={museAutoClose}
        onAutoCloseChange={handleMuseAutoCloseChange}
        onClose={() => setMuseInviteModalState((prev) => ({ ...prev, open: false }))}
        onConfirmRun={async (finalIds, options) => {
          await dispatchRunAccounts('muse_invite', finalIds, options);
          await silentRefreshOpenStates();
          setTimeout(() => { silentRefreshOpenStates(); }, 1200);
        }}
        onConfirmCollect={async (finalIds, options) => {
          await dispatchRunAccounts('muse_collect', finalIds, options);
          await silentRefreshOpenStates();
          setTimeout(() => { silentRefreshOpenStates(); }, 1200);
        }}
      />
      <BatchPasswordModal
        open={batchPasswordModalState.open}
        initialTab={batchPasswordModalState.initialTab}
        initialActionMode={batchPasswordModalState.initialActionMode}
        accounts={batchPasswordSelectedAccounts}
        IPC={IPC}
        msg={msg}
        onClose={() => setBatchPasswordModalState((prev) => ({ ...prev, open: false }))}
        onSaved={() => { void mutate(); }}
        onConfirmAutoChange={async (updates) => {
          const ids = updates.map((u) => u.id);
          const newPasswordMap: Record<string, string> = {};
          updates.forEach((u) => { newPasswordMap[String(u.id)] = u.password; });
          await dispatchRunAccounts('google_pwd', ids, { newPasswordMap } as any);
        }}
      />
      <FirefoxPoolModal
        open={firefoxModalOpen}
        onClose={() => setFirefoxModalOpen(false)}
        initialTab={firefoxModalTab}
        initialSignupMode={firefoxModalSignupMode}
        activeGroupName={firefoxGroupContext.activeGroupName}
        activeGroupAccountIds={firefoxGroupContext.activeGroupAccountIds}
        accountGroups={firefoxGroupContext.accountGroups}
        initialSelectedAccountIds={selectedRowKeys.map(Number).filter((id) => id > 0)}
        onPoolChanged={async () => {
          await refreshFirefoxBindings();
          await silentRefreshOpenStates();
        }}
      />
      {/* 标签颜色设置弹窗 */}
      <TagColorModal
        tagName={colorModalTag}
        currentColor={colorModalTag ? getTagColor(colorModalTag) : ''}
        onClose={() => setColorModalTag(null)}
        onColorChange={saveTagColor}
      />
      <UsageHistoryPanel
        visible={usageHistoryOpen}
        onClose={() => setUsageHistoryOpen(false)}
        accounts={(data || []).map((a: any) => ({ id: a.id, email: a.email }))}
      />
      <PresetLinksModal
        open={presetModalOpen}
        onClose={() => setPresetModalOpen(false)}
        presetLinks={presetLinks}
        onPresetLinksChange={setPresetLinks}
        appMessage={appMessage}
      />

      <Modal
        open={museResetModalState.open}
        title={`确认批量重置 Muse（已选 ${museResetModalState.targetIds.length} 个账号）`}
        okText="确认批量重置"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        width={500}
        onCancel={() => setMuseResetModalState((prev) => ({ ...prev, open: false }))}
        onOk={async () => {
          const { targetIds, agentName, browserEngine } = museResetModalState;
          setMuseResetModalState((prev) => ({ ...prev, open: false }));
          await dispatchRunAccounts('muse_reset', targetIds, {
            autoCloseAfterReset: museAutoClose.reset,
            resetAgentName: agentName.trim() || undefined,
            resetBrowserEngine: browserEngine,
          });
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13, lineHeight: 1.65 }}>
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              background: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#991b1b',
            }}
          >
            <div>
              <strong>高风险操作警告：</strong>将为所选账号自动进入 Muse <strong>设置 → 数据控制 → 重置Muse</strong>，输入智能体名称并点击红色「重置」。
            </div>
            <div style={{ marginTop: 4 }}>
              这将<strong>永久删除</strong>这些账号的 Muse 数据（聊天记录、文件、空间和正在进行的任务），操作无法撤销。
            </div>
          </div>

          <div>
            <div style={{ fontWeight: 500, marginBottom: 6 }}>执行浏览器引擎</div>
            <Radio.Group
              value={museResetModalState.browserEngine}
              onChange={(e) =>
                setMuseResetModalState((prev) => ({ ...prev, browserEngine: e.target.value }))
              }
            >
              <Space direction="vertical" size={6}>
                <Radio value="chrome">
                  Chrome 浏览器（默认，使用账号独立 Chrome 环境）
                </Radio>
                <Radio value="firefox">
                  Firefox 多容器（使用已绑定的 Firefox 容器执行，当前已选中有{' '}
                  <strong>
                    {museResetModalState.targetIds.filter((id) => Boolean(ffBindings[id])).length}
                  </strong>{' '}
                  / {museResetModalState.targetIds.length} 个已绑定）
                </Radio>
              </Space>
            </Radio.Group>
          </div>

          <div>
            <div style={{ fontWeight: 500, marginBottom: 6 }}>
              智能体名称（留空自动识别弹窗标题，默认填入 <code>Muse</code>）
            </div>
            <Input
              value={museResetModalState.agentName}
              placeholder="默认 Muse（若改过智能体名可留空自动识别，或手动填写）"
              allowClear
              onChange={(e) =>
                setMuseResetModalState((prev) => ({ ...prev, agentName: e.target.value }))
              }
            />
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderRadius: 6,
              background: 'rgba(0,0,0,0.03)',
            }}
          >
            <span>单个账号重置完成后自动关闭窗口 / 标签页</span>
            <Switch
              size="small"
              checked={museAutoClose.reset}
              checkedChildren="自动关"
              unCheckedChildren="保留窗口"
              onChange={(val) => handleMuseAutoCloseChange('reset', val)}
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={editTagsOpen}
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
              {(isSystemTagMode
                ? (editingTags || [])
                : stripOrdTags(metaMap[editTagsForId || -1]?.tags || [])
              ).map((t: string) => <Checkbox key={'rm_' + t} value={t}>{t}</Checkbox>)}
            </Checkbox.Group>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ flex: 1, minWidth: 180 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>书签标签</div>
              <div style={{ maxHeight: 320, overflow: 'auto' }}>
                <Checkbox.Group
                  value={editingTags.filter(t => tagListBk.includes(t))}
                  onChange={(vals: any) => {
                    const fromBk = (vals || []) as string[];
                    const keepGrp = editingTags.filter(t => tagListGrp.includes(t) && !tagListBk.includes(t));
                    const keepOther = editingTags.filter(t => tagListOther.includes(t));
                    const keepHidden = editingTags.filter(isHiddenOrdTag);
                    setEditingTags(Array.from(new Set([...fromBk, ...keepGrp, ...keepOther, ...keepHidden])));
                  }}
                  style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                  {tagListBk.length ? tagListBk.map(tag => <Checkbox key={'bk_' + tag} value={tag}>{tag}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                </Checkbox.Group>
              </div>
            </div>
            <div style={{ flex: 1, minWidth: 180 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>分组标签</div>
              <div style={{ maxHeight: 320, overflow: 'auto' }}>
                <Checkbox.Group
                  value={editingTags.filter(t => tagListGrp.includes(t))}
                  onChange={(vals: any) => {
                    const fromGrp = (vals || []) as string[];
                    const keepBk = editingTags.filter(t => tagListBk.includes(t) && !tagListGrp.includes(t));
                    const keepOther = editingTags.filter(t => tagListOther.includes(t));
                    const keepHidden = editingTags.filter(isHiddenOrdTag);
                    setEditingTags(Array.from(new Set([...fromGrp, ...keepBk, ...keepOther, ...keepHidden])));
                  }}
                  style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                  {tagListGrp.length ? tagListGrp.map(tag => <Checkbox key={'grp_' + tag} value={tag}>{tag}</Checkbox>) : <span className={"text-primary"}>（空）</span>}
                </Checkbox.Group>
              </div>
            </div>
            {tagListOther.length > 0 && (
              <div style={{ flex: 1, minWidth: 160 }}>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>其他标签</div>
                <div style={{ maxHeight: 320, overflow: 'auto' }}>
                  <Checkbox.Group
                    value={editingTags.filter(t => tagListOther.includes(t))}
                    onChange={(vals: any) => {
                      const fromOther = (vals || []) as string[];
                      const keepBkOrGrp = editingTags.filter(t => tagListBk.includes(t) || tagListGrp.includes(t));
                      const keepHidden = editingTags.filter(isHiddenOrdTag);
                      setEditingTags(Array.from(new Set([...keepBkOrGrp, ...fromOther, ...keepHidden])));
                    }}
                    style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                  >
                    {tagListOther.map(tag => <Checkbox key={'oth_' + tag} value={tag}>{tag}</Checkbox>)}
                  </Checkbox.Group>
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>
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
                {selectedRemovableTags.length ? selectedRemovableTags.map(t => <Checkbox key={'rm_' + t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（当前选择无可删除标签）</span>}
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
                    {candidateBk.length ? candidateBk.map(t => <Checkbox key={'bk_' + t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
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
                    {candidateGrp.length ? candidateGrp.map(t => <Checkbox key={'grp_' + t} value={t}>{t}</Checkbox>) : <span className={"text-subtle"}>（空）</span>}
                  </Checkbox.Group>
                </div>
              </div>
            </div>
          )}
        </Space>
      </Modal>

      {/* 系统用户：批量编辑标签（已移至 GroupSplitLayoutInner 内部以使用其作用域变量） */}

      {/* ===== 顶级分组管理 Modal（table / detail 模式使用） ===== */}
      {layoutMode !== 'classic' && (
        <TopLevelGroupModal
          open={quickGroupModalOpen}
          onClose={() => setQuickGroupModalOpen(false)}
          groupList={groupList}
          writeGroups={writeGroups}
          readGroups={readGroups}
          onUpdateGroup={handleUpdateSidebarGroup}
          appMessage={appMessage}
        />
      )}

      {/* ===== 新UI视图（完整替换） ===== */}
      {layoutMode === 'table' && (
        <AccountTableView
          allData={newViewAllData}
          sortedData={newViewSortedData}
          metaMap={newViewMetaMap}
          setMetaMap={setMetaMap}
          openMap={newViewOpenMap}
          engineOpenMap={isSystemView ? undefined : engineOpenMap}
          selectedRowKeys={selectedRowKeys}
          setSelectedRowKeys={setSelectedRowKeys}
          groupList={groupList}
          rowHeight={rowHeight}
          onRowHeightChange={handleRowHeightChange}
          bookmarkTags={candidateBk}
          tagFilter={tagFilter}
          setTagFilter={setTagFilter}
          onCopy={(text, label) => { IPC.send('writeToClipboard', text); msg.success(`${label}已复制`); }}
          onOpenBrowser={handleOpenByUserType as any}
          onCloseBrowser={handleCloseByUserType as any}
          onRun={handleRunByUserType}
          onDelete={handleDeleteByUserType}
          onBatchPassword={() => {
            if (isSystemView) {
              msg.warning('系统配置账号不支持批量修改数据库密码');
              return;
            }
            if (!selectedRowKeys.length) {
              msg.warning('请先勾选要修改密码的账号');
              return;
            }
            setBatchPasswordModalState({ open: true, initialTab: 'edit', initialActionMode: 'local', targetIds: undefined });
          }}
          onOpenPasswordBackups={() => {
            if (isSystemView) {
              msg.warning('系统配置账号无数据库密码备份记录');
              return;
            }
            setBatchPasswordModalState({ open: true, initialTab: 'backups', initialActionMode: 'local', targetIds: undefined });
          }}
          onBatchTag={handleBatchTagByUserType}
          onSaveNote={handleSaveNoteByUserType as any}
          onEditTags={handleEditTagsByUserType}
          onSelectAll={handleSelectAllByUserType}
          onInvert={handleInvertByUserType}
          onClear={handleClearByUserType}
          handleNoteEditingChange={handleNoteEditingChange}
          runConfig={effectiveRunConfig}
          runOrder={ROW_RUN_ORDER}
          runFlag={isSystemView ? false : !!settings?.runFlag}
          onRunFlagChange={(checked) => {
            if (isSystemView) {
              msg.info('系统账号不支持运行开关');
              return;
            }
            window.db.Settings.updateRunFlag(checked).then(() => mutateSettings());
          }}
          searchText={searchText}
          onSearchTextChange={setSearchText}
          onSearch={handleSearch}
          layoutMode={layoutMode}
          onLayoutModeChange={(m) => setLayoutMode(m as any)}
          accountType={userType}
          onAccountTypeChange={setUserType}
          addAccountModal={<AddAccountsModal />}
          onManageGroups={() => setQuickGroupModalOpen(true)}
          onReorderGroups={writeGroups}
          onUpdateGroup={handleUpdateSidebarGroup}
          quickGroupTarget={quickGroupTarget}
          onQuickGroupTargetChange={handleQuickGroupTargetChange}
          onQuickAssignGroup={handleQuickAssignGroupByUserType}
          onRemoveFromCurrentGroup={handleRemoveFromCurrentGroupByUserType}
          columnVisibility={columnVisibility}
          toggleColumnVisibility={toggleColumnVisibility}
          tagColors={tagColors}
          onSetColorTag={setColorModalTag}
          extensionMap={newViewExtensionMap as any}
          extensionsCollapsed={extensionsCollapsed}
          extensionLoading={newViewExtensionLoading as any}
          historyMap={newViewHistoryMap as any}
          historyLoading={newViewHistoryLoading as any}
          onShowHistory={(email) => { if (!isSystemView) setHistoryModalEmail(email); }}
          IPC={IPC}
          msg={msg}
          onSaveBadges={handleSaveBadgesByUserType}
          onSaveThumbnails={handleSaveThumbnailsByUserType}

          onCopyExtensions={() => { if (!selectedRowKeys.length) return msg.warning('请先勾选账号'); setCopyExtensionsOpen(true); }}
          onBatchInstallExt={handleOpenBatchInstallExt}
          onEnableDevMode={handleEnableChromeDevMode}
          enablingDevMode={enablingDevMode}
          onUsageHistory={() => setUsageHistoryOpen(true)}
          onCopySelectedTSV={copySelectedTSV}
          onClearAllNotes={() => {
            modal.confirm({
              title: '确认清空所有备注？',
              content: '此操作将清空所有账号的备注信息，不可恢复！',
              okText: '确认清空',
              okType: 'danger',
              cancelText: '取消',
              onOk: async () => {
                try {
                  const allIds = Object.keys(metaMap).map(Number);
                  for (const id of allIds) {
                    const meta = metaMap[id];
                    if (meta?.note) {
                      await IPC.send('setAccountMeta', { id, tags: meta.tags, note: '' });
                    }
                  }
                  setMetaMap(prev => {
                    const newMap = { ...prev };
                    for (const id of allIds) {
                      if (newMap[id]) newMap[id] = { ...newMap[id], note: '' };
                    }
                    return newMap;
                  });
                  msg.success('已清空所有备注');
                } catch (e) {
                  msg.error('清空失败: ' + String(e));
                }
              }
            });
          }}
          onExportConfig={exportAllConfig}
          onImportConfig={handleImportFile}
          onCheckLoginStatus={handleCheckLoginStatusByUserType}
          onCheckFbBan={() => {
            if (isSystemView) return msg.warning('系统配置账号暂不支持检测 Gmail');
            setFbBanCheckOpen(true);
          }}
          loginStatusMap={loginStatusMap}
          onStopTasks={async () => {
            const ids = selectedRowKeys.map(Number).filter(id => Number.isFinite(id));
            if (!ids.length) { msg.warning('请先勾选账号'); return; }
            try {
              msg.loading({ content: '正在停止任务...', key: 'stopTasks' });
              await IPC.send('stopRunningTasks', ids);
              msg.success({ content: `已停止 ${ids.length} 个账号的运行任务`, key: 'stopTasks' });
              await mutate();
              setTimeout(() => { silentRefreshOpenStates(); }, 600);
            } catch (e: any) {
              msg.error({ content: '停止失败: ' + e.message, key: 'stopTasks' });
            }
          }}
          onResetStatus={async () => {
            const ids = selectedRowKeys.map(Number).filter(id => Number.isFinite(id));
            if (!ids.length) { msg.warning('请先勾选账号'); return; }
            try {
              msg.loading({ content: '正在重置状态...', key: 'resetStatus' });
              await IPC.send('resetAccountStatus', ids);
              msg.success({ content: `已重置 ${ids.length} 个账号的状态`, key: 'resetStatus' });
              await mutate();
            } catch (e: any) {
              msg.error({ content: '重置失败: ' + e.message, key: 'resetStatus' });
            }
          }}
          activePresetId={activePresetId}
          onActivePresetIdChange={(val) => {
            setActivePresetId(val);
            setActivePresetLinkId(val);
          }}
          presetLinks={presetLinks}
          setPresetModalOpen={setPresetModalOpen}
          sortField={colSortField}
          sortOrder={colSortOrder}
          onSortChange={handleSortChange}
          onVisibleAccountsChange={isSystemView ? loadVisibleSystemAccountData : loadVisibleAccountData}
          onLoadExtensionsFor={isSystemView ? loadExtensionsForSystem : loadExtensionsForAuto}
          onRefreshExtensions={() => { void refreshAccountExtensions(); }}
          onOpenMuseInvites={() =>
            setMuseInviteModalState({
              open: true,
              tab: 'collect',
              targetIds: selectedRowKeys.map(Number),
            })
          }
          onOpenFirefoxPool={() => openFirefoxPoolModal('instances', 'tempmail')}
          onOpenOutlookSignup={() => openFirefoxPoolModal('batch_signup', 'outlook')}
          onCheckMuseQuota={handleCheckMuseQuota}
          checkingMuseQuota={checkingMuseQuota}
          firefoxBindings={ffBindings}
          firefoxStatusBindings={ffStatusBindings}
          firefoxInstanceNames={firefoxInstanceNames}
          museAutoCloseControl={renderMuseAutoClosePopover('small')}
        />
      )}
      {layoutMode === 'detail' && (
        <AccountDetailView
          allData={newViewAllData}
          museWorkerByAccount={museWorkerByAccount}
          sortedData={newViewSortedData}
          metaMap={newViewMetaMap}
          setMetaMap={setMetaMap}
          openMap={newViewOpenMap}
          engineOpenMap={isSystemView ? undefined : engineOpenMap}
          selectedRowKeys={selectedRowKeys}
          setSelectedRowKeys={setSelectedRowKeys}
          groupList={groupList}
          bookmarkTags={candidateBk}
          tagFilter={tagFilter}
          setTagFilter={setTagFilter}
          onCopy={(text, label) => { IPC.send('writeToClipboard', text); msg.success(`${label}已复制`); }}
          onOpenBrowser={handleOpenByUserType as any}
          onCloseBrowser={handleCloseByUserType as any}
          onRun={handleRunByUserType}
          onDelete={handleDeleteByUserType}
          onBatchPassword={() => {
            if (isSystemView) {
              msg.warning('系统配置账号不支持批量修改数据库密码');
              return;
            }
            if (!selectedRowKeys.length) {
              msg.warning('请先勾选要修改密码的账号');
              return;
            }
            setBatchPasswordModalState({ open: true, initialTab: 'edit', initialActionMode: 'local', targetIds: undefined });
          }}
          onOpenPasswordBackups={() => {
            if (isSystemView) {
              msg.warning('系统配置账号无数据库密码备份记录');
              return;
            }
            setBatchPasswordModalState({ open: true, initialTab: 'backups', initialActionMode: 'local', targetIds: undefined });
          }}
          onBatchTag={handleBatchTagByUserType}
          onSaveNote={handleSaveNoteByUserType as any}
          onEditTags={handleEditTagsByUserType}
          onSaveBadges={handleSaveBadgesByUserType}
          onSaveThumbnails={handleSaveThumbnailsByUserType}
          runConfig={effectiveRunConfig}
          runOrder={ROW_RUN_ORDER}
          runFlag={isSystemView ? false : !!settings?.runFlag}
          onRunFlagChange={(checked) => {
            if (isSystemView) {
              msg.info('系统账号不支持运行开关');
              return;
            }
            window.db.Settings.updateRunFlag(checked).then(() => mutateSettings());
          }}
          searchText={searchText}
          onSearchTextChange={setSearchText}
          onSearch={handleSearch}
          layoutMode={layoutMode}
          onLayoutModeChange={(m) => setLayoutMode(m as any)}
          accountType={userType}
          onAccountTypeChange={setUserType}
          addAccountModal={<AddAccountsModal />}
          onManageGroups={() => setQuickGroupModalOpen(true)}
          onReorderGroups={writeGroups}
          onUpdateGroup={handleUpdateSidebarGroup}
          quickGroupTarget={quickGroupTarget}
          onQuickGroupTargetChange={handleQuickGroupTargetChange}
          onQuickAssignGroup={handleQuickAssignGroupByUserType}
          onRemoveFromCurrentGroup={handleRemoveFromCurrentGroupByUserType}
          historyMap={newViewHistoryMap as any}
          tagColors={tagColors}
          onSetColorTag={setColorModalTag}
           IPC={IPC}
          msg={msg}
          extensionMap={newViewExtensionMap as any}
          extensionsCollapsed={extensionsCollapsed}
          extensionLoading={newViewExtensionLoading as any}
          historyLoading={newViewHistoryLoading as any}
          onShowHistory={(email) => { if (!isSystemView) setHistoryModalEmail(email); }}
          onVisibleAccountsChange={isSystemView ? loadVisibleSystemAccountData : loadVisibleAccountData}

          onCopyExtensions={() => { if (!selectedRowKeys.length) return msg.warning('请先勾选账号'); setCopyExtensionsOpen(true); }}
          onBatchInstallExt={handleOpenBatchInstallExt}
          onEnableDevMode={handleEnableChromeDevMode}
          enablingDevMode={enablingDevMode}
          onUsageHistory={() => setUsageHistoryOpen(true)}
          onCopySelectedTSV={copySelectedTSV}
          onClearAllNotes={() => {
            modal.confirm({
              title: '确认清空所有备注？',
              content: '此操作将清空所有账号的备注信息，不可恢复！',
              okText: '确认清空',
              okType: 'danger',
              cancelText: '取消',
              onOk: async () => {
                try {
                  const allIds = Object.keys(metaMap).map(Number);
                  for (const id of allIds) {
                    const meta = metaMap[id];
                    if (meta?.note) {
                      await IPC.send('setAccountMeta', { id, tags: meta.tags, note: '' });
                    }
                  }
                  setMetaMap(prev => {
                    const newMap = { ...prev };
                    for (const id of allIds) {
                      if (newMap[id]) newMap[id] = { ...newMap[id], note: '' };
                    }
                    return newMap;
                  });
                  msg.success('已清空所有备注');
                } catch (e) {
                  msg.error('清空失败: ' + String(e));
                }
              }
            });
          }}
          onExportConfig={exportAllConfig}
          onImportConfig={handleImportFile}
          onCheckLoginStatus={handleCheckLoginStatusByUserType}
          onCheckFbBan={() => {
            if (isSystemView) return msg.warning('系统配置账号暂不支持检测 Gmail');
            setFbBanCheckOpen(true);
          }}
          loginStatusMap={loginStatusMap}
          activePresetId={activePresetId}
          onActivePresetIdChange={(val) => {
            setActivePresetId(val);
            setActivePresetLinkId(val);
          }}
          presetLinks={presetLinks}
          setPresetModalOpen={setPresetModalOpen}
          onOpenMuseInvites={() =>
            setMuseInviteModalState({
              open: true,
              tab: 'collect',
              targetIds: selectedRowKeys.map(Number),
            })
          }
          onOpenFirefoxPool={() => openFirefoxPoolModal('instances', 'tempmail')}
          onOpenOutlookSignup={() => openFirefoxPoolModal('batch_signup', 'outlook')}
          onCheckMuseQuota={handleCheckMuseQuota}
          checkingMuseQuota={checkingMuseQuota}
          firefoxBindings={ffBindings}
          museAutoCloseControl={renderMuseAutoClosePopover('small')}
        />
      )}

      {/* ===== 经典 UI（原有工具栏+内容） ===== */}
      {layoutMode === 'classic' && (<>
        {/* 顶部工具栏 */}
        <div style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-start', marginBottom: 0, height: 20, marginLeft: -18, marginTop: -18 }}>
            <Button
              type="text"
              size="small"
              className="text-subtle btn-transparent-force"
              icon={<Icon icon={isToolbarCollapsed ? "mdi:chevron-up" : "mdi:chevron-down"} width={22} />}
              onClick={() => setIsToolbarCollapsed(!isToolbarCollapsed)}
              title={isToolbarCollapsed ? '展开功能区' : '收起功能区'}
              style={{ minWidth: 10, height: 10, padding: 0 }}
            />
          </div>
          <div style={{ display: isToolbarCollapsed ? 'none' : 'block' }}>
            <Flex justify="space-between" align="center">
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
                        <Button icon={<Icon icon="mdi:filter" />}>筛选{tagFilter.length ? `（${tagFilter.length}）` : ''}</Button>
                      </Popover>
                      <Button type="link" icon={<Icon icon="mdi:filter-off" />} onClick={() => setTagFilter([])}>清空筛选</Button>
                      <Divider type="vertical" />
                      <Dropdown
                        menu={{
                          items: [
                            { key: 'export', label: '导出配置', icon: <Icon icon="mdi:export" />, onClick: exportAllConfig },
                            { key: 'import', label: '导入配置', icon: <Icon icon="mdi:import" />, onClick: handleImportFile },
                          ]
                        }}
                      >
                        <Button size="small" icon={<Icon icon="mdi:cog-outline" />}>
                          配置 <Icon icon="mdi:chevron-down" />
                        </Button>
                      </Dropdown>
                      <Tooltip title="查看使用历史与统计">
                        <Button
                          size="small"
                          icon={<Icon icon="mdi:chart-line" />}
                          onClick={() => setUsageHistoryOpen(true)}
                        >
                          统计
                        </Button>
                      </Tooltip>
                      <Tooltip title={extensionsCollapsed ? "展开插件图标" : "折叠插件图标"}>
                        <Button
                          size="small"
                          type={extensionsCollapsed ? "default" : "primary"}
                          icon={<Icon icon={extensionsCollapsed ? "mdi:puzzle-outline" : "mdi:puzzle"} />}
                          onClick={() => {
                            const newVal = !extensionsCollapsed;
                            setExtensionsCollapsed(newVal);
                            localStorage.setItem('__EXTENSIONS_COLLAPSED__', String(newVal));
                          }}
                        >
                          {extensionsCollapsed ? '展开' : '插件'}
                        </Button>
                      </Tooltip>
                      <Popover
                        trigger="click"
                        placement="bottomLeft"
                        content={
                          <div style={{ width: 240, padding: '8px 4px' }}>
                            <div style={{ fontWeight: 600, marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span>行高调整</span>
                              <span style={{ fontSize: 12, color: 'var(--text-subtle)', fontWeight: 'normal' }}>{rowHeight}px</span>
                            </div>
                            
                            <div style={{ marginBottom: 12 }}>
                              <div style={{ fontSize: 12, color: 'var(--text-subtle)', marginBottom: 6 }}>预设档位</div>
                              <div style={{ display: 'flex', gap: 4 }}>
                                {[
                                  { label: '紧凑', value: 34 },
                                  { label: '标准', value: 44 },
                                  { label: '宽松', value: 60 },
                                  { label: '超宽', value: 80 }
                                ].map(preset => (
                                  <Button
                                    key={preset.value}
                                    size="small"
                                    type={rowHeight === preset.value ? 'primary' : 'default'}
                                    onClick={() => handleRowHeightChange(preset.value)}
                                    style={{ flex: 1, padding: 0 }}
                                  >
                                    {preset.label}
                                  </Button>
                                ))}
                              </div>
                            </div>

                            <div>
                              <div style={{ fontSize: 12, color: 'var(--text-subtle)', marginBottom: 4 }}>自定义滑杆</div>
                              <Slider
                                min={30}
                                max={230}
                                value={rowHeight}
                                onChange={handleRowHeightChange}
                                tooltip={{ formatter: (val) => `${val}px` }}
                              />
                            </div>
                          </div>
                        }
                      >
                        <Button
                          size="small"
                          icon={<Icon icon="mdi:format-line-spacing" />}
                        >
                          行高 ({rowHeight}px)
                        </Button>
                      </Popover>
                    </Space >
                    <Space wrap align="center">
                      {/* 布局模式切换 */}
                      <div className="layout-mode-switch">
                        <Tooltip title="经典视图">
                          <button
                            className="layout-mode-btn layout-mode-btn--active"
                            onClick={() => setLayoutMode('classic')}
                          >
                            <Icon icon="mdi:view-list" width={16} />
                          </button>
                        </Tooltip>
                        <Tooltip title="全宽表格">
                          <button
                            className="layout-mode-btn"
                            onClick={() => setLayoutMode('table')}
                          >
                            <Icon icon="mdi:table" width={16} />
                          </button>
                        </Tooltip>
                        <Tooltip title="三栏详情">
                          <button
                            className="layout-mode-btn"
                            onClick={() => setLayoutMode('detail')}
                          >
                            <Icon icon="mdi:view-column" width={16} />
                          </button>
                        </Tooltip>
                      </div>
                      <Space>
                        <span>运行开关：</span>
                        <Switch checked={settings?.runFlag} onChange={(checked) => { window.db.Settings.updateRunFlag(checked).then(() => mutateSettings()); }} />
                      </Space>
                      <Space.Compact style={{ width: 200 }}>
                        <Input
                          placeholder="搜索邮箱/状态/信息/标签/备注"
                          allowClear
                          prefix={<SearchOutlined />}
                          value={searchText}
                          onChange={(e) => setSearchText(e.target.value)}
                          onPressEnter={(e) => handleSearch(e.currentTarget.value)}
                        />
                        <Button type="primary" onClick={() => handleSearch(searchText)}>
                          搜索
                        </Button>
                      </Space.Compact>
                    </Space>
                  </Space >

                  {/* 第2行 */}
                  <Space wrap size="small" align="center" >
                    <Space size="small">
                      <Dropdown
                        menu={{
                          items: [
                            { key: 'all', label: '全选', onClick: onSelectAll },
                            { key: 'invert', label: '反选', onClick: onInvert },
                            { key: 'clear', label: '清空选择', onClick: onClear },
                          ]
                        }}
                      >
                        <Button icon={<Icon icon="mdi:checkbox-multiple-marked-outline" />}>
                          全局选择 <Icon icon="mdi:chevron-down" />
                        </Button>
                      </Dropdown>

                      <div className="nv-preset-links-wrap">
                        <Select
                          mode="multiple"
                          allowClear
                          showSearch
                          optionFilterProp="label"
                          maxTagCount="responsive"
                          placeholder="🔗 跟随分组（默认）"
                          style={{ minWidth: 165, maxWidth: 260 }}
                          value={parseActivePresetLinkIds(activePresetId).filter((id) => presetLinks.some((p) => p.id === id))}
                          onChange={(vals) => {
                            const next = serializeActivePresetLinkIds(Array.isArray(vals) ? vals : []);
                            setActivePresetId(next);
                            setActivePresetLinkId(next);
                          }}
                          variant="borderless"
                          popupMatchSelectWidth={false}
                          options={presetLinks.map(p => ({ label: p.name, value: p.id }))}
                        />
                        <Tooltip title="配置预设链接">
                          <button
                            onClick={() => setPresetModalOpen(true)}
                          >
                            <Icon icon="mdi:link-plus" width={14} />
                          </button>
                        </Tooltip>
                      </div>
                      <Button
                        icon={<Icon icon="mdi:window-open" />}
                        disabled={!hasSelection}
                        onClick={async () => {
                          const ids = selectedRowKeys.map(Number);
                          if (!ids.length) return msg.warning('请先勾选账号');
                          const map = getGroupUrlMap();
                          const currentGroup = viewMode === 'group' ? getSelectedGroup() : '';
                          const urlMap = resolveOpeningUrls(ids, currentGroup, map);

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
                          icon={<Icon icon="mdi:close-circle-outline" />}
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
                      <Button
                        danger={miniSwitcher.open}
                        icon={<Icon icon={miniSwitcher.open ? 'mdi:close-circle-outline' : 'mdi:dock-window'} />}
                        onClick={() => miniSwitcher.toggleMini().catch(error => msg.error(String(error)))}
                      >
                        {miniSwitcher.open ? '关闭 Mini 悬浮窗' : '打开 Mini 悬浮窗'}
                      </Button>
                      <Tooltip title="管理 Muse 的 Firefox 多容器；账号列表普通打开使用 Chrome">
                        <Button
                          style={{ borderColor: '#fa8c16', color: '#d46b08' }}
                          onClick={() => openFirefoxPoolModal('instances', 'tempmail')}
                        >
                          🦊 火狐容器{Object.keys(ffBindings).length > 0 ? ` (${Object.keys(ffBindings).length})` : ''}
                        </Button>
                      </Tooltip>
                      <Tooltip title="火狐多容器 Outlook 账密+2FA 批量注册 Muse（先登 Outlook 再注 Muse 并自动收码入库）">
                        <Button
                          style={{ borderColor: '#0284c7', color: '#0369a1' }}
                          onClick={() => openFirefoxPoolModal('batch_signup', 'outlook')}
                        >
                          📧 Outlook 注册
                        </Button>
                      </Tooltip>
                      <Tooltip title="批量查询 Muse 使用额度并显示在列表中：勾选账号会自动分批打开未开窗口、查完自动关闭（已开着的保留）；未勾选则查全部在线账号（单次最多 30 个）">
                        <Button
                          loading={checkingMuseQuota}
                          onClick={() => void handleCheckMuseQuota()}
                        >
                          📊 查Muse额度
                        </Button>
                      </Tooltip>
                      <Button danger type="text" icon={<Icon icon="mdi:delete" />} onClick={handleDeleteSelected}>删除所选</Button>
                      <Button
                        icon={<Icon icon="mdi:tag-multiple-outline" />}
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
                      <Button
                        icon={<Icon icon="mdi:puzzle-plus-outline" style={{ color: '#7c3aed' }} />}
                        disabled={!hasSelection}
                        onClick={handleOpenBatchInstallExt}
                      >
                        批量装插件
                      </Button>
                      <Dropdown
                        menu={{
                          items: [
                            {
                              key: 'checkLogin',
                              label: '检测会话有效性(离线)',
                              onClick: () => handleCheckLoginStatusByUserType()
                            },
                            { type: 'divider' },
                            {
                              key: 'batchExt',
                              label: '批量安装插件',
                              onClick: handleOpenBatchInstallExt
                            },
                            {
                              key: 'enableDevMode',
                              label: '开启扩展开发者模式',
                              onClick: () => { void handleEnableChromeDevMode(); }
                            },
                            {
                              key: 'copyExt',
                              label: '批量复制插件',
                              onClick: () => {
                                if (!selectedRowKeys.length) return msg.warning('请先勾选账号');
                                setCopyExtensionsOpen(true);
                              }
                            },
                            {
                              key: 'usageHistory',
                              label: '📊 使用历史与统计',
                              onClick: () => {
                                setUsageHistoryOpen(true);
                              }
                            },
                            {
                              key: 'selected',
                              label: '复制选中邮箱数据',
                              onClick: copySelectedTSV
                            },
                            { type: 'divider' },
                            {
                              key: 'clearAllNotes',
                              label: '🗑️ 清空所有备注',
                              danger: true,
                              onClick: async () => {
                                Modal.confirm({
                                  title: '确认清空所有备注？',
                                  content: '此操作将清空所有账号的备注信息，不可恢复！',
                                  okText: '确认清空',
                                  okType: 'danger',
                                  cancelText: '取消',
                                  onOk: async () => {
                                    try {
                                      const allIds = Object.keys(metaMap).map(Number);
                                      for (const id of allIds) {
                                        const meta = metaMap[id];
                                        if (meta?.note) {
                                          await IPC.send('setAccountMeta', { id, tags: meta.tags, note: '' });
                                        }
                                      }
                                      setMetaMap(prev => {
                                        const newMap = { ...prev };
                                        for (const id of allIds) {
                                          if (newMap[id]) {
                                            newMap[id] = { ...newMap[id], note: '' };
                                          }
                                        }
                                        return newMap;
                                      });
                                      msg.success('已清空所有备注');
                                    } catch (e) {
                                      msg.error('清空失败: ' + String(e));
                                    }
                                  }
                                });
                              }
                            }
                          ]
                        }}
                        disabled={!hasSelection}
                      >
                        <Button type="primary" icon={<Icon icon="mdi:content-copy" />}>
                          复制数据 <Icon icon="mdi:chevron-down" />
                        </Button>
                      </Dropdown>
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
                      <Tooltip title="选择账号后点击对应任务">
                        <span style={{ fontWeight: 600, color: 'var(--color-primary)' }}>批量注册</span>
                      </Tooltip>
                      <Space size={8} wrap>
                        {ROW_RUN_ORDER.map((type) => {
                          const config = effectiveRunConfig[type];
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
                        <Tooltip title="随时查看、复制、导出已收集的 Muse 邀约码及管理待兑现邀请码池">
                          <Button
                            size="middle"
                            shape="round"
                            icon={<Icon icon="mdi:ticket-percent-outline" width={18} />}
                            onClick={() =>
                              setMuseInviteModalState({
                                open: true,
                                tab: 'collect',
                                targetIds: selectedRowKeys.map(Number),
                              })
                            }
                          >
                            邀约码库
                          </Button>
                        </Tooltip>
                        {renderMuseAutoClosePopover('middle', true)}
                      </Space>
                    </div>
                  </Space >
                </Space >
              </div >
            </Flex>
          </div>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          {viewMode === 'group' ? (
            <GroupSplitLayout
              candidateBk={candidateBk}
              candidateGrp={candidateGrp}
              defaultPageSize={settings?.defaultPageSize}
              columnVisibility={columnVisibility}
              toggleColumnVisibility={toggleColumnVisibility}
              onlyNotRunToday={onlyNotRunToday}
              setOnlyNotRunToday={setOnlyNotRunToday}
              setForceUpdateCounter={setForceUpdateCounter}
              sortedData={sortedData}
              groupedRows={groupedRows}
              metaMap={metaMap}
              setMetaMap={setMetaMap}
              selectedRowKeys={selectedRowKeys}
              setSelectedRowKeys={setSelectedRowKeys}
              userType={userType}
              setUserType={setUserType}
              groupList={groupList}
              writeGroups={writeGroups}
              groupSet={groupSet}
              getAccountTags={getAccountTags}
              isAccountInNamedGroup={isAccountInNamedGroup}
              getGroupMemberCount={getGroupMemberCount}
              updateSelectionByGroup={updateSelectionByGroup}
              saveCollapse={saveCollapse}
              collapsed={collapsed}
              RenderRowCard={RenderRowCard}
              RenderRowCompact={RenderRowCompact}
              isCompact={isCompact}
              onVisibleAccountsChange={loadVisibleAccountData}
            />
          ) : (
            // 列表模式：支持拖拽排序
            <div>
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
                      const renderData = classicListPageData;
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
                                {isCompact ? RenderRowCompact(rec, columnVisibility, getSelectedGroup()) : RenderRowCard(rec, columnVisibility, getSelectedGroup())}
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
            {sortedData.length > CLASSIC_LIST_PAGE_SIZE && (
              <div style={{ display: 'flex', justifyContent: 'center', padding: '10px 0' }}>
                <Pagination
                  size="small"
                  current={classicListPage}
                  pageSize={CLASSIC_LIST_PAGE_SIZE}
                  total={sortedData.length}
                  showSizeChanger={false}
                  onChange={setClassicListPage}
                />
              </div>
            )}
            </div>
          )}
        </div>
      </>)}
      </div>
    </div >
  );
}
