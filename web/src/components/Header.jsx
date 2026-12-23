import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import GlassDialog from './GlassDialog';
import { DEVNET_ENABLED } from '../devnet/config';
import './Header.css';
import Navbar from './Navbar';

const LazyWalletPromptButton = lazy(() =>
  import('./WalletProviders').then((module) => ({ default: module.WalletPromptButton })),
);

let walletPromptActivated = false;

function HeaderWalletTrigger() {
  const [loaded, setLoaded] = useState(() => walletPromptActivated);
  const [autoOpen, setAutoOpen] = useState(false);

  if (!loaded) {
    return (
      <button
        type="button"
        className="wallet-adapter-button wallet-adapter-button-trigger"
        onClick={() => {
          walletPromptActivated = true;
          setAutoOpen(true);
          setLoaded(true);
        }}
      >
        Select Wallet
      </button>
    );
  }

  return (
    <Suspense
      fallback={
        <button
          type="button"
          className="wallet-adapter-button wallet-adapter-button-trigger"
          disabled
        >
          Loading…
        </button>
      }
    >
      <LazyWalletPromptButton autoOpen={autoOpen} />
    </Suspense>
  );
}

export default function Header({ title, devnet = false }) {
  const [showDropdown, setShowDropdown] = useState(false);
  const [help, setHelp] = useState(false);
  const button = useRef(null);
  useEffect(() => {
    if (!showDropdown) return;
    const onKey = (event) => {
      if (event.key === 'Escape') {
        setShowDropdown(false);
        button.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [showDropdown]);
  const discover = title === 'Discover';
  return (
    <>
      <header className="app-header">
        <Link className="brand" to="/" aria-label="MTL Minted home">
          <svg className="brand-symbol" viewBox="0 0 40 40" fill="none" aria-hidden="true">
            <path
              d="M5 30V10l10 12 5-12 5 12 10-12v20M5 30l10-8 5 8 5-8 10 8"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
          </svg>
          <span className="brand-type">
            mtl<span>minted</span>
          </span>
        </Link>
        <Navbar desktop />
        <div className="header-actions">
          {!devnet && <HeaderWalletTrigger />}
          <div className="profile-menu-container">
            <button
              ref={button}
              className="profile-icon-btn"
              aria-label="Open profile menu"
              aria-expanded={showDropdown}
              aria-controls="profile-dropdown"
              onClick={() => setShowDropdown((value) => !value)}
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
                <circle cx="12" cy="10" r="4" stroke="currentColor" strokeWidth="2" />
                <path
                  d="M6 19.5S7.5 16 12 16s6 3.5 6 3.5"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            </button>
            {showDropdown && (
              <div className="profile-dropdown" id="profile-dropdown">
                {DEVNET_ENABLED && (
                  <Link
                    to="/devnet"
                    className="dropdown-item"
                    onClick={() => setShowDropdown(false)}
                  >
                    Devnet trading
                  </Link>
                )}
                <Link
                  to="/profile"
                  className="dropdown-item"
                  onClick={() => setShowDropdown(false)}
                >
                  Profile
                </Link>
                <button
                  className="dropdown-item"
                  onClick={() => {
                    setShowDropdown(false);
                    setHelp(true);
                  }}
                >
                  Help
                </button>
              </div>
            )}
          </div>
        </div>
        {showDropdown && (
          <div className="dropdown-backdrop" onClick={() => setShowDropdown(false)} />
        )}
      </header>
      <section
        className={`page-heading ${discover ? 'discovery-hero' : ''}`}
        aria-label={discover ? 'Discover artists' : undefined}
      >
        <div className="heading-copy">
          {discover && <span className="header-eyebrow">MTL MINTED / ARTIST DIRECTORY</span>}
          <h1 className="header-title">
            {discover ? (
              <>
                Discover
                <br />
                <em>artists.</em>
              </>
            ) : (
              title || 'Social Hub'
            )}
          </h1>
          {discover && (
            <p className="hero-description">
              Follow artists and collect their tokens.
              <br />
              Start with 100 practice SOL.
            </p>
          )}
          <span className="paper-indicator">
            {devnet ? 'SOLANA DEVNET · TEST FUNDS' : 'PAPER MODE · PRACTICE FUNDS'}
          </span>
        </div>
      </section>
      {help && (
        <GlassDialog title="How MTL works" onClose={() => setHelp(false)}>
          <p>
            {devnet
              ? 'Buy and sell registered artist tokens with your wallet on Solana devnet.'
              : 'Discover artists, follow their releases, and build a paper collection.'}
          </p>
          {devnet ? (
            <p className="service-muted">
              Only test funds are used. Preview the exact trade limit, network fee and token-account
              rent, then approve in your wallet. A saved transaction can be checked after a reload.
              Paper accounts are separate.
            </p>
          ) : (
            <>
              <p className="service-muted">
                Paper accounts start with 100 practice SOL. Prices follow a bonding curve: buying
                increases supply and price; selling reverses it. Every quote includes the 5% fee and
                an exact price limit.
              </p>
              <p className="service-muted">
                All paper trades use simulated funds. The wallet picker does not fund this paper
                account or send transactions. Devnet trading, when enabled, is separate.
              </p>
              <p className="service-muted">
                Your paper account access is stored in this browser. Clearing site data loses
                access. An interrupted trade can be checked again without submitting a duplicate.
              </p>
            </>
          )}
          <button className="service-button" onClick={() => setHelp(false)}>
            Got it
          </button>
        </GlassDialog>
      )}
    </>
  );
}
