import { App, InputNumber, Space, ColorPicker, Drawer, Divider, Button as AntdButton, Select } from 'antd';
import React, { useEffect, useMemo, useState } from 'react';
import useThemeStore from '@renderer/store/theme';
import Router from '@renderer/router';
import { RouterNameEnum } from '@renderer/enums';

type StyleConfig = Partial<{
  fontSize: number; borderWidth: number; contentMaxWidth: number; radiusBase: number; spacingBase: number; primaryColor: string;
  tagBg: string; tagText: string; tagBorder: string; highlightBg: string; highlightText: string;
  groupTagBg: string; groupTagText: string; groupTagBorder: string;
  rowHeight: number; cellPaddingY: number; btnHeight: number; btnRadius: number; btnShadow: string; menuSelectedBg: string; menuHoverBg: string; menuSelectedColor: string; avatarSize: number; badgeSize: number;
}>;

export default function StyleCenter() {
  const { message } = App.useApp();
  
  const { setFontSize: setGlobalFontSize, setPrimaryColor, setBorderWidth, setContentMaxWidth, setRadiusBase, setSpacingBase, setTagColors, setHighlightColors, setGroupTagColors, setTableDensity, setButtonStyle, setMenuColors, setAvatarBadge } = useThemeStore();

  const [open, setOpen] = useState<boolean>(false);

  const [fontSize, setFontSize] = useState<number | undefined>(undefined);
  const [rowHeight, setRowHeight] = useState<number | undefined>(undefined);
  const [defaultPageSize, setDefaultPageSize] = useState<number | undefined>(undefined);
  const [primaryColor, setPrimaryColorState] = useState<string | undefined>(undefined);
  const [borderWidth, setBorderWidthState] = useState<number | undefined>(undefined);
  const [contentMaxWidth, setContentMaxWidthState] = useState<number | undefined>(undefined);
  const [radiusBase, setRadiusBaseState] = useState<number | undefined>(undefined);
  const [spacingBase, setSpacingBaseState] = useState<number | undefined>(undefined);
  const [tagBg, setTagBg] = useState<string | undefined>(undefined);
  const [tagText, setTagText] = useState<string | undefined>(undefined);
  const [tagBorder, setTagBorder] = useState<string | undefined>(undefined);
  const [hlBg, setHlBg] = useState<string | undefined>(undefined);
  const [hlText, setHlText] = useState<string | undefined>(undefined);
  const [groupTagBg, setGroupTagBg] = useState<string | undefined>(undefined);
  const [groupTagText, setGroupTagText] = useState<string | undefined>(undefined);
  const [groupTagBorder, setGroupTagBorder] = useState<string | undefined>(undefined);
  const [fieldTagBg, setFieldTagBg] = useState<string | undefined>(undefined);
  const [fieldTagText, setFieldTagText] = useState<string | undefined>(undefined);
  const [fieldTagBorder, setFieldTagBorder] = useState<string | undefined>(undefined);
  const [cellPaddingY, setCellPaddingY] = useState<number | undefined>(undefined);
  const [rowHeightCompact, setRowHeightCompact] = useState<number | undefined>(undefined);
  const [btnHeight, setBtnHeight] = useState<number | undefined>(undefined);
  const [btnRadius, setBtnRadius] = useState<number | undefined>(undefined);
  const [btnShadow, setBtnShadow] = useState<string | undefined>(undefined);
  const [menuSelectedBg, setMenuSelectedBg] = useState<string | undefined>(undefined);
  const [menuHoverBg, setMenuHoverBg] = useState<string | undefined>(undefined);
  const [menuSelectedColor, setMenuSelectedColor] = useState<string | undefined>(undefined);
  const [avatarSize, setAvatarSize] = useState<number | undefined>(undefined);
  const [badgeSize, setBadgeSize] = useState<number | undefined>(undefined);

  const [presetName, setPresetName] = useState('');
  const [presets, setPresets] = useState<Record<string, StyleConfig>>({});
  const [selectedPreset, setSelectedPreset] = useState<string | undefined>(undefined);

  function readPresets() {
    try { const raw = localStorage.getItem('__STYLE_PRESETS__') || '{}'; return JSON.parse(raw) || {}; } catch { return {}; }
  }
  function writePresets(obj: Record<string, StyleConfig>) {
    try { localStorage.setItem('__STYLE_PRESETS__', JSON.stringify(obj)); } catch {}
  }

  useEffect(() => { setPresets(readPresets()); }, []);
  useEffect(() => {
    (async () => {
      try {
        const s = await window.db.Settings.getSettings();
        if (s?.stylePreset) setSelectedPreset(s.stylePreset);
      } catch {}
    })();
  }, []);

  useEffect(() => {
    (window as any).openStyleCenter = () => setOpen(true);
    (window as any).closeStyleCenter = () => setOpen(false);
    return () => {
      try {
        if ((window as any).openStyleCenter) delete (window as any).openStyleCenter;
        if ((window as any).closeStyleCenter) delete (window as any).closeStyleCenter;
      } catch {}
    };
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const s = await window.db.Settings.getSettings();
        setFontSize(s?.fontSize ?? 14);
        if (s?.fontSize) setGlobalFontSize(s.fontSize);
        setRowHeight(s?.rowHeight ?? 34);
        setRowHeightCompact((s as any)?.rowHeightCompact ?? 32);
        setDefaultPageSize(s?.defaultPageSize ?? 45);
        setPrimaryColorState(s?.primaryColor ?? '#1890ff');
        setBorderWidthState(s?.borderWidth ?? 1);
        setContentMaxWidthState(s?.contentMaxWidth ?? 1300);
        if (s?.primaryColor) setPrimaryColor(s.primaryColor);
        if (s?.borderWidth) setBorderWidth(s.borderWidth);
        if (s?.contentMaxWidth) setContentMaxWidth(s.contentMaxWidth);
        setRadiusBaseState(s?.radiusBase ?? 8);
        setSpacingBaseState(s?.spacingBase ?? 8);
        if (s?.radiusBase) setRadiusBase(s.radiusBase);
        if (s?.spacingBase) setSpacingBase(s.spacingBase);
        const ext = s as any;
        setTagBg(ext?.tagBg ?? undefined);
        setGroupTagBg(ext?.groupTagBg ?? undefined);
        setGroupTagText(ext?.groupTagText ?? undefined);
        setGroupTagBorder(ext?.groupTagBorder ?? undefined);
        if (ext?.groupTagBg || ext?.groupTagText || ext?.groupTagBorder) {
          setGroupTagColors({ bg: ext?.groupTagBg, text: ext?.groupTagText, border: ext?.groupTagBorder });
        }
        try {
          const g = getComputedStyle(document.body);
          setCellPaddingY(parseInt(g.getPropertyValue('--table-cell-padding-y') || '6'));
          setBtnHeight(parseInt(g.getPropertyValue('--btn-height') || '32'));
          setBtnRadius(parseInt(g.getPropertyValue('--btn-radius') || '8'));
          setBtnShadow(g.getPropertyValue('--btn-shadow') || '');
          setMenuSelectedBg(g.getPropertyValue('--menu-selected-bg') || '');
          setMenuHoverBg(g.getPropertyValue('--menu-hover-bg') || '');
          setMenuSelectedColor(g.getPropertyValue('--menu-selected-color') || '');
          setAvatarSize(parseInt(g.getPropertyValue('--avatar-size') || '32'));
          setBadgeSize(parseInt(g.getPropertyValue('--badge-size') || '18'));
          const rhReg = parseInt(g.getPropertyValue('--row-height-regular') || `${s?.rowHeight || 40}`);
          const rhCmp = parseInt(g.getPropertyValue('--row-height-compact') || `${(s as any)?.rowHeightCompact || 32}`);
          if (!Number.isNaN(rhReg)) setRowHeight(rhReg);
          if (!Number.isNaN(rhCmp)) setRowHeightCompact(rhCmp);
          const fbg = g.getPropertyValue('--field-tag-bg').trim();
          const ftx = g.getPropertyValue('--field-tag-text').trim();
          const fbd = g.getPropertyValue('--field-tag-border').trim();
          setFieldTagBg(fbg || undefined);
          setFieldTagText(ftx || undefined);
          setFieldTagBorder(fbd || undefined);
        } catch {}
        setTagText(ext?.tagText ?? undefined);
        setTagBorder(ext?.tagBorder ?? undefined);
        setHlBg(ext?.highlightBg ?? undefined);
        setHlText(ext?.highlightText ?? undefined);
        if (ext?.tagBg || ext?.tagText || ext?.tagBorder) setTagColors({ bg: ext?.tagBg, text: ext?.tagText, border: ext?.tagBorder });
        if (ext?.highlightBg || ext?.highlightText) setHighlightColors({ bg: ext?.highlightBg, text: ext?.highlightText });
      } catch {}
    })();
  }, []);

  function collectCurrentConfig(): StyleConfig {
    const g = getComputedStyle(document.body);
    const readPx = (name: string, fallbackNum?: number) => {
      const v = g.getPropertyValue(name).trim();
      if (!v) return fallbackNum;
      const n = parseInt(v.replace('px', '').trim());
      return Number.isFinite(n) ? n : fallbackNum;
    };
    const readStr = (name: string, fallbackStr?: string) => {
      const v = g.getPropertyValue(name).trim();
      return v || fallbackStr;
    };

    const cfg: StyleConfig = {
      fontSize: fontSize ?? readPx('--fs-base'),
      borderWidth: borderWidth ?? readPx('--border-width'),
      contentMaxWidth: contentMaxWidth ?? readPx('--content-max-width'),
      radiusBase: radiusBase ?? readPx('--radius-base'),
      spacingBase: spacingBase ?? readPx('--spacing-base'),
      primaryColor: primaryColor ?? readStr('--color-primary'),

      tagBg: tagBg ?? readStr('--tag-bg'),
      tagText: tagText ?? readStr('--tag-text'),
      tagBorder: tagBorder ?? readStr('--tag-border'),
      highlightBg: hlBg ?? readStr('--highlight-bg'),
      highlightText: hlText ?? readStr('--highlight-text'),

      groupTagBg: groupTagBg ?? readStr('--group-tag-bg'),
      groupTagText: groupTagText ?? readStr('--group-tag-text'),
      groupTagBorder: groupTagBorder ?? readStr('--group-tag-border'),

      rowHeight: rowHeight ?? readPx('--table-row-height'),
      cellPaddingY: cellPaddingY ?? readPx('--table-cell-padding-y'),
      btnHeight: btnHeight ?? readPx('--btn-height'),
      btnRadius: btnRadius ?? readPx('--btn-radius'),
      btnShadow: btnShadow ?? readStr('--btn-shadow'),
      menuSelectedBg: menuSelectedBg ?? readStr('--menu-selected-bg'),
      menuHoverBg: menuHoverBg ?? readStr('--menu-hover-bg'),
      menuSelectedColor: menuSelectedColor ?? readStr('--menu-selected-color'),
      avatarSize: avatarSize ?? readPx('--avatar-size'),
      badgeSize: badgeSize ?? readPx('--badge-size'),
    };
    return cfg;
  }

  function applyConfig(cfg: StyleConfig) {
    if (cfg.fontSize != null) { setFontSize(cfg.fontSize); setGlobalFontSize(cfg.fontSize); }
    if (cfg.borderWidth != null) { setBorderWidthState(cfg.borderWidth); setBorderWidth(cfg.borderWidth); }
    if (cfg.contentMaxWidth != null) { setContentMaxWidthState(cfg.contentMaxWidth); setContentMaxWidth(cfg.contentMaxWidth); }
    if (cfg.radiusBase != null) { setRadiusBaseState(cfg.radiusBase); setRadiusBase(cfg.radiusBase); }
    if (cfg.spacingBase != null) { setSpacingBaseState(cfg.spacingBase); setSpacingBase(cfg.spacingBase); }
    if (cfg.primaryColor) { setPrimaryColorState(cfg.primaryColor); setPrimaryColor(cfg.primaryColor); }

    if (cfg.tagBg || cfg.tagText || cfg.tagBorder) { setTagColors({ bg: cfg.tagBg, text: cfg.tagText, border: cfg.tagBorder }); setTagBg(cfg.tagBg); setTagText(cfg.tagText); setTagBorder(cfg.tagBorder); }
    if (cfg.highlightBg || cfg.highlightText) { setHighlightColors({ bg: cfg.highlightBg, text: cfg.highlightText }); setHlBg(cfg.highlightBg); setHlText(cfg.highlightText); }
    if (cfg.groupTagBg || cfg.groupTagText || cfg.groupTagBorder) { setGroupTagColors({ bg: cfg.groupTagBg, text: cfg.groupTagText, border: cfg.groupTagBorder }); setGroupTagBg(cfg.groupTagBg); setGroupTagText(cfg.groupTagText); setGroupTagBorder(cfg.groupTagBorder); }
    if (fieldTagBg) document.body.style.setProperty('--field-tag-bg', fieldTagBg);
    if (fieldTagText) document.body.style.setProperty('--field-tag-text', fieldTagText);
    if (fieldTagBorder) document.body.style.setProperty('--field-tag-border', fieldTagBorder);

    if (cfg.rowHeight != null) { setRowHeight(cfg.rowHeight); document.body.style.setProperty('--row-height-regular', `${cfg.rowHeight}px`); }
    if (cfg.cellPaddingY != null) { setCellPaddingY(cfg.cellPaddingY); setTableDensity({ cellPaddingY: cfg.cellPaddingY }); }
    if (cfg.btnHeight != null) { setBtnHeight(cfg.btnHeight); setButtonStyle({ height: cfg.btnHeight }); }
    if (cfg.btnRadius != null) { setBtnRadius(cfg.btnRadius); setButtonStyle({ radius: cfg.btnRadius }); }
    if (cfg.btnShadow != null) { setBtnShadow(cfg.btnShadow); setButtonStyle({ shadow: cfg.btnShadow }); }
    if (cfg.menuSelectedBg || cfg.menuHoverBg || cfg.menuSelectedColor) { setMenuColors({ selectedBg: cfg.menuSelectedBg, hoverBg: cfg.menuHoverBg, selectedColor: cfg.menuSelectedColor }); setMenuSelectedBg(cfg.menuSelectedBg); setMenuHoverBg(cfg.menuHoverBg); setMenuSelectedColor(cfg.menuSelectedColor); }
    if (cfg.avatarSize != null) { setAvatarSize(cfg.avatarSize); setAvatarBadge({ avatar: cfg.avatarSize }); }
    if (cfg.badgeSize != null) { setBadgeSize(cfg.badgeSize); setAvatarBadge({ badge: cfg.badgeSize }); }
  }

  function restoreDefaults() {
    const keys = [
      '--fs-base','--color-primary','--border-width','--content-max-width','--radius-base','--spacing-base',
      '--tag-bg','--tag-text','--tag-border','--highlight-bg','--highlight-text',
      '--group-tag-bg','--group-tag-text','--group-tag-border',
      '--table-row-height','--table-cell-padding-y','--btn-height','--btn-radius','--btn-shadow',
      '--menu-selected-bg','--menu-hover-bg','--menu-selected-color','--avatar-size','--badge-size',
      '--field-tag-bg','--field-tag-text','--field-tag-border'
    ];
    keys.forEach((k) => document.body.style.removeProperty(k));
    const defaults = { fontSize: 12, primaryColor: '#1890ff', borderWidth: 1, contentMaxWidth: 1400, radiusBase: 8, spacingBase: 8, rowHeight: 34 };
    try {
      window.db.Settings.updateSettings({
        ...defaults,
        tagBg: null, tagText: null, tagBorder: null,
        highlightBg: null, highlightText: null,
        groupTagBg: null, groupTagText: null, groupTagBorder: null,
        fieldTagBg: null, fieldTagText: null, fieldTagBorder: null,
      } as any);
    } catch {}
    setFontSize(defaults.fontSize); setGlobalFontSize(defaults.fontSize);
    setPrimaryColorState(defaults.primaryColor); setPrimaryColor(defaults.primaryColor);
    setBorderWidthState(defaults.borderWidth); setBorderWidth(defaults.borderWidth);
    setContentMaxWidthState(defaults.contentMaxWidth); setContentMaxWidth(defaults.contentMaxWidth);
    setRadiusBaseState(defaults.radiusBase); setRadiusBase(defaults.radiusBase);
    setSpacingBaseState(defaults.spacingBase); setSpacingBase(defaults.spacingBase);
    setRowHeight(defaults.rowHeight); setTableDensity({ rowHeight: defaults.rowHeight, cellPaddingY: 6 }); setCellPaddingY(6);
    setTagColors({}); setTagBg(undefined); setTagText(undefined); setTagBorder(undefined);
    setHighlightColors({}); setHlBg(undefined); setHlText(undefined);
    setGroupTagColors({}); setGroupTagBg(undefined); setGroupTagText(undefined); setGroupTagBorder(undefined);
    setButtonStyle({}); setBtnHeight(32); setBtnRadius(8); setBtnShadow('');
    setMenuColors({}); setMenuSelectedBg(undefined); setMenuHoverBg(undefined); setMenuSelectedColor(undefined);
    setAvatarBadge({}); setAvatarSize(32); setBadgeSize(18);
    message.success('已恢复默认样式');
  }

  async function saveDisplaySettings(patch: Partial<{ fontSize: number; rowHeight: number; defaultPageSize: number; primaryColor: string; borderWidth: number; contentMaxWidth: number; radiusBase: number; spacingBase: number; tagBg: string; tagText: string; tagBorder: string; highlightBg: string; highlightText: string; groupTagBg: string; groupTagText: string; groupTagBorder: string }>) {
    try {
      await window.db.Settings.updateSettings(patch as any);
      message.success('显示设置已保存');
    } catch (e) {
      message.error(String(e));
    }
  }

  const footerNode = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-end' }}>
      <span>预设名：</span>
      <input value={presetName} onChange={(e) => setPresetName(e.target.value)} placeholder="输入名称后保存为预设" style={{ width: 220 }} />
      <AntdButton type="primary" onClick={() => {
        const name = (presetName || '').trim(); if (!name) return message.warning('请输入预设名');
        const next = { ...presets, [name]: collectCurrentConfig() };
        setPresets(next); writePresets(next);
        setSelectedPreset(name);
        try { window.db.Settings.updateSettings({ stylePreset: name, stylePresetConfig: next[name] } as any); } catch {}
        message.success('样式预设已保存');
      }}>保存为预设</AntdButton>
      {selectedPreset && presets[selectedPreset] && (
        <AntdButton onClick={() => {
          const name = String(selectedPreset);
          const next = { ...presets, [name]: collectCurrentConfig() };
          setPresets(next); writePresets(next);
          try { window.db.Settings.updateSettings({ stylePreset: name, stylePresetConfig: next[name] } as any); } catch {}
          message.success('当前设置已覆盖到预设');
        }}>覆盖当前预设</AntdButton>
      )}
    </div>
  );

  return (
    <Drawer width={720} title="样式中心" open={open} onClose={() => { setOpen(false); }} destroyOnClose={false} footer={footerNode}>
      <Space direction="vertical" style={{ width: '100%' }}>
        {(() => {
          const ControlItem = (props: { label: string; children: React.ReactNode }) => (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginRight: 12 }}>
              <span>{props.label}</span>
              {props.children}
            </span>
          );
          // @ts-ignore
          (window as any).__SC_ControlItem = ControlItem;
          return null;
        })()}
        <Space>
          <AntdButton onClick={restoreDefaults}>恢复默认</AntdButton>
          <Divider type="vertical" />
          <AntdButton type="link" onClick={() => { setOpen(true); Router.navigate(`/${RouterNameEnum.ACCOUNTS}`); }}>切换到账号管理</AntdButton>
          <Divider type="vertical" />
          <span>预设：</span>
          <Select
            style={{ width: 200 }}
            placeholder="选择样式预设"
            value={selectedPreset}
            onChange={async (val) => {
              setSelectedPreset(val);
              const cfg = presets[val];
              if (cfg) {
                applyConfig(cfg);
                try { await window.db.Settings.updateSettings({ stylePreset: val, stylePresetConfig: cfg } as any); } catch {}
              } else {
                try { await window.db.Settings.updateSettings({ stylePreset: val ?? null } as any); } catch {}
              }
            }}
            options={Object.keys(presets).map((k) => ({ label: k, value: k }))}
            allowClear
            onClear={async () => {
              setSelectedPreset(undefined);
              try { await window.db.Settings.updateSettings({ stylePreset: null } as any); } catch {}
            }}
          />
          <Divider type="vertical" />
        </Space>
        <Space wrap>
          {Object.keys(presets).length ? Object.keys(presets).map((k) => (
            <Space key={k}>
              <AntdButton onClick={() => applyConfig(presets[k])}>应用「{k}」</AntdButton>
              <AntdButton danger onClick={() => { const copy = { ...presets }; delete copy[k]; setPresets(copy); writePresets(copy); }}>删除</AntdButton>
            </Space>
          )) : <span className={"text-subtle"}>暂无预设，设置好样式后输入名称并点击“保存为预设”</span>}
        </Space>

        <Divider>常用</Divider>
        <Space wrap>
          {(window as any).__SC_ControlItem({ label: '主色：', children: (
            <ColorPicker value={primaryColor} onChangeComplete={(c) => { const hex = c.toHexString(); setPrimaryColorState(hex); setPrimaryColor(hex); saveDisplaySettings({ primaryColor: hex }); }} />
          ) })}
          {(window as any).__SC_ControlItem({ label: '界面宽度：', children: (
            <InputNumber min={800} max={2400} value={contentMaxWidth} onChange={(v) => { const n = Number(v); setContentMaxWidthState(n); setContentMaxWidth(n); saveDisplaySettings({ contentMaxWidth: n }); }} />
          ) })}
          {(window as any).__SC_ControlItem({ label: '行高：', children: (
            <InputNumber min={20} max={80} value={rowHeightCompact} onChange={(v) => {
              const n = Number(v);
              setRowHeightCompact(n);
              document.body.style.setProperty('--row-height-compact', `${n}px`);
              try { window.db.Settings.updateSettings({ rowHeightCompact: n } as any); } catch {}
            }} />
          ) })}
          
      
          {(window as any).__SC_ControlItem({ label: '菜单选中背景：', children: (
            <ColorPicker value={menuSelectedBg} onChangeComplete={(c) => { const hex = c.toHexString(); setMenuSelectedBg(hex); setMenuColors({ selectedBg: hex }); }} />
          ) })}
          {(window as any).__SC_ControlItem({ label: '菜单悬停背景：', children: (
            <ColorPicker value={menuHoverBg} onChangeComplete={(c) => { const hex = c.toHexString(); setMenuHoverBg(hex); setMenuColors({ hoverBg: hex }); }} />
          ) })}
          {(window as any).__SC_ControlItem({ label: '菜单选中文字：', children: (
            <ColorPicker value={menuSelectedColor} onChangeComplete={(c) => { const hex = c.toHexString(); setMenuSelectedColor(hex); setMenuColors({ selectedColor: hex }); }} />
          ) })}
          {(window as any).__SC_ControlItem({ label: '头像尺寸：', children: (
            <InputNumber min={16} max={64} value={avatarSize} onChange={(v) => { const n = Number(v); setAvatarSize(n); setAvatarBadge({ avatar: n }); }} />
          ) })}
        </Space>

        <Divider>标签</Divider>
        <Space direction="vertical" style={{ width: '100%' }} size={8}>
          <Space wrap>
            {(window as any).__SC_ControlItem({ label: '书签标签 背景色：', children: (
              <ColorPicker value={tagBg} onChangeComplete={(c) => { const hex = c.toHexString(); setTagBg(hex); setTagColors({ bg: hex }); saveDisplaySettings({ tagBg: hex }); }} />
            ) })}
            {(window as any).__SC_ControlItem({ label: '书签标签 文字色：', children: (
              <ColorPicker value={tagText} onChangeComplete={(c) => { const hex = c.toHexString(); setTagText(hex); setTagColors({ text: hex }); saveDisplaySettings({ tagText: hex }); }} />
            ) })}
            {(window as any).__SC_ControlItem({ label: '书签标签 边框色：', children: (
              <ColorPicker value={tagBorder} onChangeComplete={(c) => { const hex = c.toHexString(); setTagBorder(hex); setTagColors({ border: hex }); saveDisplaySettings({ tagBorder: hex }); }} />
            ) })}
          </Space>
          <Space wrap>
            {(window as any).__SC_ControlItem({ label: '分组标签 背景色：', children: (
              <ColorPicker value={groupTagBg} onChangeComplete={(c) => { const hex = c.toHexString(); setGroupTagBg(hex); setGroupTagColors({ bg: hex }); saveDisplaySettings({ groupTagBg: hex }); }} />
            ) })}
            {(window as any).__SC_ControlItem({ label: '分组标签 文字色：', children: (
              <ColorPicker value={groupTagText} onChangeComplete={(c) => { const hex = c.toHexString(); setGroupTagText(hex); setGroupTagColors({ text: hex }); saveDisplaySettings({ groupTagText: hex }); }} />
            ) })}
            {(window as any).__SC_ControlItem({ label: '分组标签 边框色：', children: (
              <ColorPicker value={groupTagBorder} onChangeComplete={(c) => { const hex = c.toHexString(); setGroupTagBorder(hex); setGroupTagColors({ border: hex }); saveDisplaySettings({ groupTagBorder: hex }); }} />
            ) })}
          </Space>
          <Space>
            <span className={'text-subtle'}>字段标签（邮箱/密码/2FA）颜色：</span>
          </Space>
          <Space wrap>
            {(window as any).__SC_ControlItem({ label: '字段标签 背景色：', children: (
              <ColorPicker value={fieldTagBg} onChangeComplete={(c) => { const hex = c.toHexString(); setFieldTagBg(hex); document.body.style.setProperty('--field-tag-bg', hex); }} />
            ) })}
            {(window as any).__SC_ControlItem({ label: '字段标签 文字色：', children: (
              <ColorPicker value={fieldTagText} onChangeComplete={(c) => { const hex = c.toHexString(); setFieldTagText(hex); document.body.style.setProperty('--field-tag-text', hex); }} />
            ) })}
            {(window as any).__SC_ControlItem({ label: '字段标签 边框色：', children: (
              <ColorPicker value={fieldTagBorder} onChangeComplete={(c) => { const hex = c.toHexString(); setFieldTagBorder(hex); document.body.style.setProperty('--field-tag-border', hex); }} />
            ) })}
          </Space>
        </Space>

      </Space>
    </Drawer>
  );
}


