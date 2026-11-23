import Home from '@renderer/views/Home';
import { createMemoryRouter, redirect } from 'react-router-dom';
import { RouterNameEnum } from '../enums';
import Settings from '@renderer/views/Settings';
import Accounts from '@renderer/views/Accounts';
import BookmarkManager from '@renderer/views/BookmarkManager';
import FlowPool from '@renderer/views/FlowPool';
import MusePool from '@renderer/views/MusePool';

function resolveInitialRouteEntry(): string {
  try {
    const raw = (new URLSearchParams(window.location.search).get('initialRoute') || '').trim();
    const valid = Object.values(RouterNameEnum) as string[];
    if (valid.includes(raw)) {
      return `/${raw}`;
    }
  } catch {}
  return `/${RouterNameEnum.ACCOUNTS}`;
}

const router = createMemoryRouter([
  {
    path: '/',
    element: <Home />,
    loader: () => redirect(`/${RouterNameEnum.ACCOUNTS}`),
  },
  {
    path: `/${RouterNameEnum.ACCOUNTS}`,
    element: <Accounts />,
  },
  {
    path: `/${RouterNameEnum.SETTINGS}`,
    element: <Settings />,
  },
  {
    path: `/${RouterNameEnum.BOOKMARKS}`,
    element: <BookmarkManager />,
  },
  {
    path: `/${RouterNameEnum.FLOW_POOL}`,
    element: <FlowPool />,
  },
  {
    path: `/${RouterNameEnum.MUSE_POOL}`,
    element: <MusePool />,
  },
] as any, {
  initialEntries: [resolveInitialRouteEntry()],
  future: {
    v7_startTransition: true,
    v7_relativeSplatPath: true,
    v7_fetcherPersist: true,
    v7_normalizeFormMethod: true,
    v7_partialHydration: true,
    v7_skipActionErrorRevalidation: true,
  }
} as any);

export default router;
