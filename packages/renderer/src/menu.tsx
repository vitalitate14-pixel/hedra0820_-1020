import { HomeOutlined, SettingOutlined, BookOutlined } from '@ant-design/icons';
import { RouterNameEnum } from '@renderer/enums';
import { MenuProps } from 'antd';

type MenuItem = Required<MenuProps>['items'][number];

export default [
  {
    key: RouterNameEnum.ACCOUNTS,
    icon: <HomeOutlined />,
    label: '账号管理',
  },
  {
    key: RouterNameEnum.BOOKMARKS,
    icon: <BookOutlined />,
    label: '书签管理',
  },
  {
    key: RouterNameEnum.SETTINGS,
    icon: <SettingOutlined />,
    label: '设置',
  },
] as MenuItem[];
