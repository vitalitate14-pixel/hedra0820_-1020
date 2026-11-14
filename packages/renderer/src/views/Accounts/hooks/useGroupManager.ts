import { useCallback, useMemo, useState } from 'react';
import { stripOrdTags, isHiddenOrdTag } from '@renderer/utils/tags';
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
      return (JSON.parse(localStorage.getItem(storageKey) || '[]') || [])
        .filter(tag => tag && !isHiddenOrdTag(tag))
        .map(String);
    } catch {
      return [];
    }
  }, [storageKey]);

  const [groupsVersion, setGroupsVersion] = useState(0);

  const groupList = useMemo(() => readGroups(), [readGroups, groupsVersion]);
  const groupSet = useMemo(() => new Set(groupList), [groupList]);

  const writeGroups = useCallback(
    (arr: string[]) => {
      const clean = (arr || []).filter(tag => tag && !isHiddenOrdTag(tag)).map(String);
      try {
        localStorage.setItem(storageKey, JSON.stringify(clean));
        IPC.send('syncGroups', clean);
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
