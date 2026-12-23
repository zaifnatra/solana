import { Link } from 'react-router-dom';
import Navbar from '../components/Navbar';
import Header from '../components/Header';
import BackgroundVideo from '../components/BackgroundVideo';
import AccountStart from '../components/AccountStart';
import ServiceNotice from '../components/ServiceNotice';
import ProfileEditor from '../components/ProfileEditor';
import CreatorRegistration from '../components/CreatorRegistration';
import ReleaseEditor from '../components/ReleaseEditor';
import { useTrading } from '../state/TradingContext';
import './ProfilePage.css';

export default function ProfilePage() {
  const { token, profile, ownArtist, loading } = useTrading();
  return (
    <div className="service-page">
      <BackgroundVideo />
      <div className="service-content">
        <Header title="My Collection" />
        <ServiceNotice />
        <main className="service-column">
          <section className="profile-intro">
            <img src="/images/user_profile.webp" width="80" height="80" alt="Profile" />
            <h2>{profile?.display_name || 'Your collection, your community.'}</h2>
            <p className="service-muted">
              {ownArtist ? `Artist · ${ownArtist.symbol}` : 'Back the artists you believe in.'}
            </p>
          </section>
          {!token ? (
            <AccountStart />
          ) : !profile ? (
            <p role="status" className="service-muted">
              {loading
                ? 'Loading profile…'
                : 'Waiting for your profile. Reconnect if the service is unavailable.'}
            </p>
          ) : (
            <>
              <ProfileEditor key={token} profile={profile} />
              {ownArtist ? (
                <>
                  <Link to={`/artists/${encodeURIComponent(ownArtist.symbol)}`}>
                    Edit artist page & featured release →
                  </Link>
                  <ReleaseEditor key={ownArtist.symbol} artist={ownArtist} />
                </>
              ) : (
                <CreatorRegistration />
              )}
            </>
          )}
        </main>
        <Navbar />
      </div>
    </div>
  );
}
