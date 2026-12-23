import { useEffect, useRef, useState } from 'react';
import './BackgroundVideo.css';

const poster = '/images/background-poster.webp';

export default function BackgroundVideo() {
  const video = useRef(null);
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const still = reducedMotion || navigator.connection?.saveData;
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    let visible = false;
    const update = () => {
      if (visible && !document.hidden) {
        // Playback may be blocked by the browser. The poster stays visible.
        element.play().catch(() => {});
      } else {
        element.pause();
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      element.pause();
    };
  }, [still]);

  return (
    <div className="video-background-container" aria-hidden="true">
      {still ? (
        <img className="app-bg-video" src={poster} alt="" />
      ) : (
        <video
          ref={video}
          className="app-bg-video"
          loop
          muted
          playsInline
          preload="none"
          poster={poster}
          src="/images/sky.mp4"
        />
      )}
      <div className="video-gradient-overlay" />
    </div>
  );
}
