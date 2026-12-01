import { Icon } from '@iconify/react';
import { RouterNameEnum } from '@renderer/enums';
import { MenuProps } from 'antd';

type MenuItem = Required<MenuProps>['items'][number];

export default [
  {
    key: RouterNameEnum.ACCOUNTS,
    icon: <Icon icon="mdi:account-box-multiple-outline" width={18} />,
    label: '账号管理',
  },
  {
    key: RouterNameEnum.BOOKMARKS,
    icon: <Icon icon="mdi:bookmark-multiple-outline" width={18} />,
    label: '书签管理',
  },
  {
    key: RouterNameEnum.FLOW_POOL,
    icon: <Icon icon="mdi:creation-outline" width={18} />,
    label: '批量生成',
  },
  {
    key: RouterNameEnum.MUSE_POOL,
    icon: <Icon icon="mdi:message-processing-outline" width={18} />,
    label: 'Muse 群控',
  },
  {
    key: RouterNameEnum.SETTINGS,
    icon: <Icon icon="mdi:cog-outline" width={18} />,
    label: '设置',
  },
] as MenuItem[];
