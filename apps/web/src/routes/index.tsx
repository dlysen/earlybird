import { createBrowserRouter } from 'react-router';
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
import { NAV } from '../lib/nav';

export const router = createBrowserRouter([
  {
    element: <Shell />,
    children: [
      { index: true, element: <LiveFeed /> },
      { path: 'launch/:id', element: <LaunchDetail /> },
      { path: 'settings', element: <Settings /> },
      { path: 'scout', element: <Scout /> },
      { path: 'scout/:token', element: <ScoutDetail /> },
      { path: 'positions', element: <Positions /> },
      { path: 'position/:id', element: <PositionDetail /> },
      { path: 'pnl', element: <PnlPage /> },
      { path: 'risk', element: <RedFlags /> },
      { path: 'builders', element: <Builders /> },
      ...NAV.filter((n) => !n.ready).map((n) => ({ path: n.path.slice(1), element: <Placeholder /> })),
      { path: '*', element: <NotFound /> },
    ],
  },
]);
