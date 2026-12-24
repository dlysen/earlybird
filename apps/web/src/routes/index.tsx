import { createBrowserRouter } from 'react-router';
import { RequireWallet } from './RequireWallet';
import { RequireAdmin } from './RequireAdmin';
import { Account } from '../pages/Account';
import { Shell } from '../components/Shell';
import { LaunchDetail } from '../pages/LaunchDetail';
import { LiveFeed } from '../pages/LiveFeed';
import { Positions } from '../pages/Positions';
import { PositionDetail } from '../pages/PositionDetail';
import { PnlPage } from '../pages/Pnl';
import { NotFound, Placeholder } from '../pages/Placeholder';
import { Settings } from '../pages/Settings';
import { RedFlags } from '../pages/RedFlags';
import { Builders } from '../pages/Builders';
import { Scout } from '../pages/Scout';
import { ScoutDetail } from '../pages/ScoutDetail';
import { Popular } from '../pages/Popular';
import { PopularDetail } from '../pages/PopularDetail';
import { NAV } from '../lib/nav';

export const router = createBrowserRouter([
  {
    element: <Shell />,
    children: [
      { index: true, element: <LiveFeed /> },
      { path: 'launch/:id', element: <LaunchDetail /> },
      { path: 'settings', element: <RequireAdmin><Settings /></RequireAdmin> },
      { path: 'account', element: <RequireWallet><Account /></RequireWallet> },
      { path: 'scout', element: <Scout /> },
      { path: 'scout/:token', element: <ScoutDetail /> },
      { path: 'popular', element: <Popular /> },
      { path: 'popular/:symbol', element: <PopularDetail /> },
      { path: 'positions', element: <RequireWallet><Positions /></RequireWallet> },
      { path: 'position/:id', element: <RequireWallet><PositionDetail /></RequireWallet> }, // members: read-only (controls are admin-only inside)
      { path: 'pnl', element: <RequireWallet><PnlPage /></RequireWallet> },
      { path: 'risk', element: <RequireWallet><RedFlags /></RequireWallet> },
      { path: 'builders', element: <RequireWallet><Builders /></RequireWallet> },
      ...NAV.filter((n) => !n.ready).map((n) => ({ path: n.path.slice(1), element: <Placeholder /> })),
      { path: '*', element: <NotFound /> },
    ],
  },
]);
