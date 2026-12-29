import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// GitHub Pages project sites are served from https://<user>.github.io/<repo>/.
// BASE_PATH lets CI/locals override it (e.g. BASE_PATH=/ for a user/organisation site).
const base = process.env.BASE_PATH ?? '/xecution/';

export default defineConfig({
  base,
  plugins: [react()],
  build: {
    target: 'es2022',
    sourcemap: false,
    // Keep the hot path small; the node worker is split out automatically.
    rollupOptions: {
      output: {
        manualChunks: { react: ['react', 'react-dom'] },
      },
    },
  },
  worker: { format: 'es' },
  server: { port: 5173, strictPort: true },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
});
