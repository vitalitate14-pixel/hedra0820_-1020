import { useCallback, useEffect, useState } from 'react';
import { invoke } from '#preload';
import { IPC } from '@renderer/IPC';

export interface MiniSwitcherState {
  open: boolean;
  autoOpen: boolean;
}

export function useMiniSwitcher() {
  const [open, setOpen] = useState(false);
  const [autoOpen, setAutoOpenState] = useState(false);

  const sync = useCallback(async () => {
    try {
      const st = await invoke('browsers:status');
      if (st && typeof st.open === 'boolean') setOpen(st.open);
      if (st && typeof st.autoOpen === 'boolean') setAutoOpenState(st.autoOpen);
    } catch { }
  }, []);

  useEffect(() => {
    void sync();
    const off = (IPC as any).on('miniSwitcherStateChange', (st: MiniSwitcherState) => {
      if (st && typeof st.open === 'boolean') setOpen(st.open);
      if (st && typeof st.autoOpen === 'boolean') setAutoOpenState(st.autoOpen);
    });
    return () => {
      if (typeof off === 'function') off();
    };
  }, [sync]);

  const openMini = useCallback(async () => {
    const st = await invoke('browsers:open');
    if (st && typeof st.open === 'boolean') setOpen(st.open);
    else setOpen(true);
    return st;
  }, []);

  const closeMini = useCallback(async () => {
    const st = await invoke('browsers:close-all');
    if (st && typeof st.open === 'boolean') setOpen(st.open);
    else setOpen(false);
    return st;
  }, []);

  const toggleMini = useCallback(async () => {
    const st = await invoke('browsers:toggle');
    if (st && typeof st.open === 'boolean') setOpen(st.open);
    return st;
  }, []);

  const setAutoOpen = useCallback(async (enabled: boolean) => {
    setAutoOpenState(enabled);
    const st = await invoke('browsers:set-auto-open', enabled);
    if (st && typeof st.autoOpen === 'boolean') setAutoOpenState(st.autoOpen);
    return st;
  }, []);

  return { open, autoOpen, openMini, closeMini, toggleMini, setAutoOpen, sync };
}
