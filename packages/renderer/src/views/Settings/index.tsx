import { memo, ReactNode } from 'react';
import { Card } from 'antd';
import { THEME_PRESETS, useThemePresetStore } from '@renderer/store/theme';
import ChromeExecutablePath from './ChromeExecutablePath';
import BaseDataPath from './BaseDataPath';
import PresetBookmarks from './PresetBookmarks';
import GroupTags from './GroupTags';
import ExtensionSettings from './ExtensionSettings';
import BatchLoginSettings from './BatchLoginSettings';

export default function Settings() {
  const presetId = useThemePresetStore((s) => s.presetId);
  const setPresetId = useThemePresetStore((s) => s.setPresetId);

  return (
    <div className="settings-page">
      <div className="settings-page-header" style={{ flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h2 className="settings-page-title">系统设置</h2>
          <div className="settings-page-sub">浏览器路径、数据目录、书签模板、分组标签与全局扩展配置</div>
        </div>
        <div className="settings-theme-strip">
          {THEME_PRESETS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`settings-theme-pill ${item.id === presetId ? 'is-active' : ''}`}
              onClick={() => setPresetId(item.id)}
              title={item.desc}
            >
              <span
                className="settings-theme-pill-dot"
                style={{
                  background: item.darkRail
                    ? `linear-gradient(135deg, ${item.swatchSecondary} 50%, ${item.swatch} 50%)`
                    : item.swatch,
                }}
              />
              <span>{item.name}</span>
            </button>
          ))}
        </div>
      </div>

      <SettingItem title="Chrome 浏览器可执行路径">
        <ChromeExecutablePath />
      </SettingItem>

      <SettingItem title="基础数据存储路径">
        <BaseDataPath />
      </SettingItem>

      <SettingItem title="预设书签（模板）">
        <PresetBookmarks />
      </SettingItem>

      <SettingItem title="分组标签管理（全局同步）">
        <GroupTags />
      </SettingItem>

      <SettingItem title="批量登录">
        <BatchLoginSettings />
      </SettingItem>

      <SettingItem title="浏览器扩展插件（全局）">
        <ExtensionSettings />
      </SettingItem>
    </div>
  );
}

const SettingItem = memo((props: { title: string; children: ReactNode }) => {
  return (
    <Card size="small" title={props.title} className="settings-card">
      {props.children}
    </Card>
  );
});
