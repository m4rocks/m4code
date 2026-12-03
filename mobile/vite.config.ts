import { defineConfig } from 'vitest/config'
import preact from '@preact/preset-vite'
import { VitePWA } from 'vite-plugin-pwa'
export default defineConfig({
  plugins: [preact(), VitePWA({
    strategies: 'injectManifest', srcDir: 'src', filename: 'sw.ts', injectRegister: false,
    manifest: {
      id: '/', name: 'm4code', short_name: 'm4code', description: 'Your coding sessions, on your phone',
      start_url: '/', scope: '/', display: 'standalone',
      background_color: '#181818', theme_color: '#181818',
      icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }],
    },
    injectManifest: { globPatterns: ['**/*.{js,css,html,png,svg,webmanifest}'] },
  })],
  server: { host: '127.0.0.1', proxy: { '/api': 'http://127.0.0.1:8734', '/theme.css': 'http://127.0.0.1:8734' } },
  test: { include: ['src/**/*.test.ts'] },
})
