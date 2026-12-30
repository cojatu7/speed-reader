import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// base './' means the built site works under any GitHub Pages repo name.
export default defineConfig({
  plugins: [react()],
  base: './',
  build: { target: 'esnext' },
  optimizeDeps: { esbuildOptions: { target: 'esnext' } },
})
