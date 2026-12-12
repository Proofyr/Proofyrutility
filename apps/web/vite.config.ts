import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Local dev talks to the live API through a proxy (same origin, so the API's CSRF check passes).
const API = process.env.PROOFYR_API_ORIGIN ?? 'https://proofyr.com';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: API, changeOrigin: true, secure: true, headers: { origin: API } },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
    // never inline assets as data: URIs; the production CSP only allows fonts from 'self'
    assetsInlineLimit: 0,
  },
});
