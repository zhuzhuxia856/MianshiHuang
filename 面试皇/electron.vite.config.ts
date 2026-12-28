import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

const releaseBackendUrl = process.env.COACH_RELEASE_BACKEND_URL?.trim() ?? ''
if (releaseBackendUrl) {
  let url: URL
  try { url = new URL(releaseBackendUrl) }
  catch { throw new Error('COACH_RELEASE_BACKEND_URL 不是有效的 HTTPS 地址') }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('COACH_RELEASE_BACKEND_URL 必须是没有路径和参数的 HTTPS 域名')
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: { __COACH_RELEASE_BACKEND_URL__: JSON.stringify(releaseBackendUrl) },
    build: { rollupOptions: { input: { index: resolve('electron/main.ts') } } }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: { index: resolve('electron/preload/index.ts') } } }
  },
  renderer: {
    plugins: [react()],
    root: resolve('.'),
    build: { rollupOptions: { input: resolve('index.html') } },
    resolve: { alias: { '@': resolve('src') } }
  }
})
