import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import process from 'node:process';
import { profilesPlugin } from './vite.profiles.ts';

const apiTarget = process.env.MTL_API_PROXY || 'http://127.0.0.1:8080';
export default defineConfig({
  plugins: [profilesPlugin(), react(), nodePolyfills()],
  // The wallet code is lazy-loaded, so the dev server would only discover these
  // polyfill shims on first use and reload the page mid-session. Pre-bundle them.
  optimizeDeps: {
    include: [
      'vite-plugin-node-polyfills/shims/buffer',
      'vite-plugin-node-polyfills/shims/global',
      'vite-plugin-node-polyfills/shims/process',
    ],
  },
  server: { proxy: { '/api': apiTarget, '/healthz': apiTarget, '/readyz': apiTarget } },
});
