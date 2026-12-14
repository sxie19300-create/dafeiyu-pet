import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer/', import.meta.url)),
  base: './',
  publicDir: false,
  envDir: false,
  build: {
    outDir: fileURLToPath(new URL('./dist/probe/renderer/', import.meta.url)),
    emptyOutDir: false,
    assetsInlineLimit: 0,
    modulePreload: false,
    target: 'es2022'
  }
})
