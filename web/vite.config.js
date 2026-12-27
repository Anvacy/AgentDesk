import { defineConfig } from 'vite';

export default defineConfig({
  // JSX through esbuild's automatic runtime: no extra plugin needed.
  esbuild: { jsx: 'automatic' },
  server: {
    proxy: { '/api': 'http://localhost:3000' },
  },
});
