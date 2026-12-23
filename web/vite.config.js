import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import process from 'node:process';
import { profilesPlugin } from './vite.profiles.ts';

const apiTarget = process.env.MTL_API_PROXY || 'http://127.0.0.1:8080';
export default defineConfig({
  plugins: [profilesPlugin(), react()],
  server: { proxy: { '/api': apiTarget, '/healthz': apiTarget, '/readyz': apiTarget } },
});
