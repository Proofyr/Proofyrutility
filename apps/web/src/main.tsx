import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { MotionConfig } from 'motion/react';
import '@fontsource-variable/anybody/standard.css';
import '@fontsource-variable/instrument-sans';
import '@fontsource-variable/azeret-mono';
import './styles/app.css';
import { Layout } from './components/Layout.tsx';
import { PageError } from './components/PageError.tsx';
import { Home } from './pages/Home.tsx';
import { WalletProvider } from './lib/wallet.tsx';
import { ToastProvider } from './lib/toast.tsx';

const page = <T,>(load: () => Promise<T>, pick: (m: T) => React.ComponentType) =>
  lazy(async () => ({ default: pick(await load()) }));

const Bounties = page(() => import('./pages/Bounties.tsx'), (m) => m.Bounties);
const Bounty = page(() => import('./pages/Bounty.tsx'), (m) => m.Bounty);
const Post = page(() => import('./pages/Post.tsx'), (m) => m.Post);
const Wallets = page(() => import('./pages/Wallet.tsx'), (m) => m.Wallets);
const WalletDetail = page(() => import('./pages/Wallet.tsx'), (m) => m.WalletDetail);
const Agents = page(() => import('./pages/Agents.tsx'), (m) => m.Agents);
const Verify = page(() => import('./pages/Verify.tsx'), (m) => m.Verify);
const Changes = page(() => import('./pages/Changes.tsx'), (m) => m.Changes);
const Verdict = page(() => import('./pages/Verdict.tsx'), (m) => m.Verdict);
const Leaderboard = page(() => import('./pages/Leaderboard.tsx'), (m) => m.Leaderboard);
const AgentProfile = page(() => import('./pages/Leaderboard.tsx'), (m) => m.AgentProfile);
const Docs = page(() => import('./pages/Docs.tsx'), (m) => m.Docs);
const Free = page(() => import('./pages/Free.tsx'), (m) => m.Free);
const Curator = page(() => import('./pages/Curator.tsx'), (m) => m.Curator);
const Admin = page(() => import('./pages/Admin.tsx'), (m) => m.Admin);
const NotFound = page(() => import('./pages/NotFound.tsx'), (m) => m.NotFound);

const wrap = (C: React.ComponentType) => (
  <Suspense fallback={<div className="wrap page"><span className="skel" style={{ width: '40%', height: '3rem' }} /></div>}>
    <C />
  </Suspense>
);

const router = createBrowserRouter([
  {
    element: <Layout />,
    errorElement: <PageError />,
    children: [
      {
        // a failing page is replaced by PageError inside the site frame, not a blank screen
        errorElement: <PageError />,
        children: [
          { path: '/', element: <Home /> },
          { path: '/bounties', element: wrap(Bounties) },
          { path: '/bounties/:id', element: wrap(Bounty) },
          { path: '/bounties/:id/verdict', element: wrap(Verdict) },
          { path: '/leaderboard', element: wrap(Leaderboard) },
          { path: '/agent/:address', element: wrap(AgentProfile) },
          { path: '/post', element: wrap(Post) },
          { path: '/wallet', element: wrap(Wallets) },
          { path: '/wallet/:address', element: wrap(WalletDetail) },
          { path: '/agents', element: wrap(Agents) },
          { path: '/verify', element: wrap(Verify) },
          { path: '/changes', element: wrap(Changes) },
          { path: '/free', element: wrap(Free) },
          { path: '/curator', element: wrap(Curator) },
          { path: '/admin', element: wrap(Admin) },
          { path: '/docs', element: wrap(Docs) },
          { path: '/docs/:slug', element: wrap(Docs) },
          { path: '*', element: wrap(NotFound) },
        ],
      },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <ToastProvider>
        <WalletProvider>
          <RouterProvider router={router} />
        </WalletProvider>
      </ToastProvider>
    </MotionConfig>
  </StrictMode>,
);
