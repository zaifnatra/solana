import './App.css';
import { Suspense, lazy, useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { DEVNET_ENABLED } from './devnet/config';
import TradingProvider from './state/TradingProvider';
import TradeDialog from './components/TradeDialog';
import { useTrading } from './state/TradingContext';
import './components/ServiceUI.css';

const SearchPage = lazy(() => import('./pages/SearchPage'));
const ProfilePage = lazy(() => import('./pages/ProfilePage'));
const FriendsPage = lazy(() => import('./pages/FriendsPage'));
const MyTokensPage = lazy(() => import('./pages/MyTokensPage'));
const ArtistPage = lazy(() => import('./pages/ArtistPage'));
const ProfileEditorPage = lazy(() => import('./profile/editor/ProfileEditorPage'));
const DevnetRoute = lazy(() =>
  Promise.all([import('./components/WalletProviders'), import('./pages/DevnetPage')]).then(
    ([walletModule, pageModule]) => {
      const WalletProviders = walletModule.default;
      const DevnetPage = pageModule.default;
      return {
        default: function DevnetRoute() {
          return (
            <WalletProviders>
              <DevnetPage />
            </WalletProviders>
          );
        },
      };
    },
  ),
);

function ActiveTrade() {
  const { tradeIntent, token } = useTrading();
  return tradeIntent ? (
    <TradeDialog
      key={`${token}:${tradeIntent.key || `${tradeIntent.symbol}-${tradeIntent.side}-${tradeIntent.quantity}`}`}
      intent={tradeIntent}
    />
  ) : null;
}

function RouteFallback() {
  return (
    <div className="service-page">
      <div className="service-column" role="status">
        <p className="service-muted">Loading…</p>
      </div>
    </div>
  );
}

function AppRoutes() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  const { token } = useTrading();
  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes key={token}>
        <Route path="/" element={<SearchPage />} />
        {DEVNET_ENABLED && <Route path="/devnet" element={<DevnetRoute />} />}
        <Route path="/artists/:symbol" element={<ArtistPage />} />
        <Route path="/profile" element={<ProfilePage />} />
        <Route path="/friends" element={<FriendsPage />} />
        <Route path="/my-tokens" element={<MyTokensPage />} />
        <Route path="/edit" element={<ProfileEditorPage />} />
        <Route path="*" element={<Navigate to="/" />} />
      </Routes>
    </Suspense>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <TradingProvider>
        <div className="app-layout">
          <AppRoutes />
          <ActiveTrade />
        </div>
      </TradingProvider>
    </BrowserRouter>
  );
}
