import { OperatorsType, DBArgs, DBReturn } from '@mainTypes';
import useSWR from 'swr';

export function useDBSWR<
  Entity extends keyof OperatorsType,
  Method extends keyof OperatorsType[Entity],
>(resource: [string, ...DBArgs<Entity, Method>], ...args) {
  // 默认关闭自动 revalidate，避免界面闪烁；调用方可覆盖
  const defaultArgs = [undefined, { revalidate: false, revalidateOnFocus: false, revalidateOnReconnect: false }];

  return useSWR<DBReturn<Entity, Method>, undefined, [string, ...DBArgs<Entity, Method>]>(
    resource,
    //  @ts-ignore
    ...(args.length === 0 ? defaultArgs : args),
  );
}
