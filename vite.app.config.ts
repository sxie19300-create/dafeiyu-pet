import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// 只构建本地静态资源：无开发服务器、无 HMR、无外部请求。
export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer/', import.meta.url)),
  base: './',
  publicDir: false,
  envDir: false,
  build: {
    outDir: fileURLToPath(new URL('./dist/app/renderer/', import.meta.url)),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    modulePreload: false,
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./src/renderer/index.html', import.meta.url)),
        settings: fileURLToPath(new URL('./src/renderer/settings.html', import.meta.url)),
      },
    },
  },
})
