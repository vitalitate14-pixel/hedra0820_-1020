import { useCallback, useEffect, useMemo, useState } from 'react';
import { stripOrdTags, isHiddenOrdTag } from '@renderer/utils/tags';
import { GROUP_LIST_LOCAL_UPDATED_EVENT } from '@renderer/utils/storage';
import { IPC } from '@renderer/IPC';
import type { AccountMeta } from '@main/helpers/metaStore';

export interface GroupManagerOptions {
  storageKey: string;
}

export function useGroupManager(
  metaMap: Record<number, AccountMeta>,
  options: GroupManagerOptions,
) {
  const { storageKey } = options;

  const readGroups = useCallback((): string[] => {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey) || '[]') || [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of raw) {
        if (item == null) continue;
        const clean = String(item).trim();
        if (!clean || ['全部', '未分组'].includes(clean) || isHiddenOrdTag(clean)) continue;
        if (!seen.has(clean)) {
          seen.add(clean);
          out.push(clean);
        }
      }
      return out;
    } catch {
      return [];
    }
  }, [storageKey]);

  const [groupsVersion, setGroupsVersion] = useState(0);

  useEffect(() => {
    const bump = () => setGroupsVersion((v) => v + 1);
    window.addEventListener(GROUP_LIST_LOCAL_UPDATED_EVENT, bump);
    return () => {
      window.removeEventListener(GROUP_LIST_LOCAL_UPDATED_EVENT, bump);
    };
  }, []);

  const groupList = useMemo(() => readGroups(), [readGroups, groupsVersion]);
  const groupSet = useMemo(() => new Set(groupList), [groupList]);

  const writeGroups = useCallback(
    (arr: string[], writeOptions?: { sync?: boolean; allowEmpty?: boolean }) => {
      const seen = new Set<string>();
      const clean: string[] = [];
      for (const item of arr || []) {
        if (item == null) continue;
        const s = String(item).trim();
        if (!s || ['全部', '未分组'].includes(s) || isHiddenOrdTag(s)) continue;
        if (!seen.has(s)) {
          seen.add(s);
          clean.push(s);
        }
      }
      try {
        localStorage.setItem(storageKey, JSON.stringify(clean));
        if (writeOptions?.sync !== false) {
          IPC.send('syncGroups', clean, writeOptions?.allowEmpty ? { allowEmpty: true } : undefined);
        }
      } catch {}
      setGroupsVersion((v) => v + 1);
    },
    [storageKey],
  );

  const getAccountTags = useCallback(
    (id: number) => stripOrdTags(metaMap[id]?.tags || []),
    [metaMap],
  );

  const isAccountInNamedGroup = useCallback(
    (id: number, groupName: string) => {
      if (groupName === '全部') return true;

      const tags = getAccountTags(id);
      if (!Array.isArray(tags)) return false;

      if (groupName === '未分组') {
        return !tags.some((tag) => groupSet.has(tag));
      }

      return tags.includes(groupName);
    },
    [getAccountTags, groupSet],
  );

  return {
    readGroups,
    writeGroups,
    groupList,
    groupSet,
    getAccountTags,
    isAccountInNamedGroup,
  };
}
