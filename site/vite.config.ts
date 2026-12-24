import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Static build, deployed to Vercel / Cloudflare Pages and mirrored under
// `/home/` on the OCI host (embedded as an iframe by Sub2API).
// `base: './'` keeps asset URLs relative so the same dist works both at the
// domain root (Pages) and under a subpath (`/home/`); query params on the
// embedding URL (?theme=, ?lang=) do not affect relative resolution.
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    target: 'es2020',
  },
})
