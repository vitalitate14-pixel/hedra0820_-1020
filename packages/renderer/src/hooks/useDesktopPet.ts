import { useCallback, useEffect, useState } from 'react';
import { IPC } from '@renderer/IPC';
import type { DesktopPetSettings, DesktopPetState } from '@mainTypes';

export function useDesktopPet() {
  const [petState, setPetState] = useState<DesktopPetState | null>(null);

  const sync = useCallback(async () => {
    try {
      const st = await IPC.sendWithoutErrorPopup('petGetState');
      setPetState(st);
    } catch {}
  }, []);

  useEffect(() => {
    void sync();
    const off = IPC.on('petStateChange', (nextState: DesktopPetState) => {
      setPetState(nextState);
    });
    return () => {
      off?.();
    };
  }, [sync]);

  const openPet = useCallback(async () => {
    const st = await IPC.send('petOpen');
    setPetState(st);
    return st;
  }, []);

  const closePet = useCallback(async () => {
    const st = await IPC.send('petClose');
    setPetState(st);
    return st;
  }, []);

  const togglePet = useCallback(async () => {
    const st = await IPC.send('petToggle');
    setPetState(st);
    return st;
  }, []);

  const dismissBubble = useCallback(async () => {
    const st = await IPC.send('petDismissBubble');
    setPetState(st);
    return st;
  }, []);

  const showBubble = useCallback(async () => {
    const st = await IPC.send('petShowBubble');
    setPetState(st);
    return st;
  }, []);

  const updatePetSettings = useCallback(async (patch: Partial<DesktopPetSettings>) => {
    const st = await IPC.send('petUpdateSettings', patch);
    setPetState(st);
    return st;
  }, []);

  const testPetAlert = useCallback(async () => {
    const st = await IPC.send('petTestAlert');
    setPetState(st);
    return st;
  }, []);

  return {
    petState,
    openPet,
    closePet,
    togglePet,
    dismissBubble,
    showBubble,
    updatePetSettings,
    testPetAlert,
    sync,
  };
}
