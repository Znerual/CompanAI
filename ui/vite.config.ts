import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
// Served by the harness web server under /companai/ — relative base so the same build works from any prefix.
export default defineConfig({ plugins: [react()], base: './', build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 1500 }, server: { proxy: { '/companai/api': 'http://127.0.0.1:3080' } } })
