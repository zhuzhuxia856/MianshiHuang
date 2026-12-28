import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  root: resolve(__dirname, 'admin'),
  base: '/admin/',
  css: { postcss: { plugins: [] } },
  build: { outDir: resolve(__dirname, 'dist/admin'), emptyOutDir: true },
});
