import { memo, ReactNode } from 'react';
import { Card, Col, Row } from 'antd';
import ChromeExecutablePath from './ChromeExecutablePath';
import BaseDataPath from './BaseDataPath';
import PresetBookmarks from './PresetBookmarks';
import GroupTags from './GroupTags';
import ExtensionSettings from './ExtensionSettings';
import BatchLoginSettings from './BatchLoginSettings';
import { Space, Button as AntdButton } from 'antd';

export default function Settings() {
  return (
    <Row
      className={'w-full'}
      gutter={12}
    >
      <Col span={14}>
        <SettingItem title={'样式中心（推荐）'}>
          <Space>
            <AntdButton type="primary" className="btn-compact" onClick={() => { try { (window as any).openStyleCenter?.(); } catch { } }}>打开样式中心</AntdButton>
            <span className={'text-subtle'}>统一管理所有样式</span>
          </Space>
        </SettingItem>
      </Col>






      <Col span={14}>
        <SettingItem title={'Chrome 浏览器可执行路径'}>
          <ChromeExecutablePath />
        </SettingItem>
      </Col>
      <Col span={14}>
        <SettingItem title={'基础数据存储路径'}>
          <BaseDataPath />
        </SettingItem>
      </Col>
      <Col span={14}>
        <SettingItem title={'预设书签（模板）'}>
          <PresetBookmarks />
        </SettingItem>
      </Col>

      <Col span={14}>
        <SettingItem title={'分组标签管理（全局同步）'}>
          <GroupTags />
        </SettingItem>
      </Col>

      <Col span={14}>
        <SettingItem title={'批量登录'}>
          <BatchLoginSettings />
        </SettingItem>
      </Col>

      <Col span={14}>
        <SettingItem title={'浏览器扩展插件（全局）'}>
          <ExtensionSettings />
        </SettingItem>
      </Col>



    </Row>
  );
}

const SettingItem = memo((props: { title: string; children: ReactNode }) => {
  return (
    <Card
      size="small"
      title={props.title}
      style={{ marginBottom: 12, overflow: 'hidden', width: '100%' }}
    >
      {props.children}
    </Card>
  );
});
