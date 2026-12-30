import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// After each build, write the list of built files into dist/sw.js so the service
// worker can save the whole app for offline use. The version changes whenever any
// file does, which is how browsers notice an update.
function offline() {
  let outDir
  return {
    name: 'offline',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir)
    },
    closeBundle() {
      const swPath = join(outDir, 'sw.js')
      const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => relative(outDir, join(f.parentPath ?? f.path, f.name)).replaceAll('\\', '/'))
        .filter((f) => f !== 'sw.js')
        .sort()
      const template = readFileSync(swPath, 'utf8')
      const hash = createHash('sha256').update(template)
      files.forEach((f) => hash.update(f).update(readFileSync(join(outDir, f))))
      const urls = files.map((f) => (f === 'index.html' ? './' : `./${f}`))
      writeFileSync(
        swPath,
        template
          .replace("'__VERSION__'", JSON.stringify(hash.digest('hex').slice(0, 12)))
          .replace("['__FILES__']", JSON.stringify(urls))
      )
    },
  }
}

// base './' means the built site works under any GitHub Pages repo name.
export default defineConfig({
  plugins: [react(), offline()],
  base: './',
  build: { target: 'esnext' },
  optimizeDeps: { esbuildOptions: { target: 'esnext' } },
})
