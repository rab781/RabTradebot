// F8-10: Vite build for the web dashboard. Served by webServer.ts at /dashboard/.
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

export default defineConfig({
    root: here,
    base: '/dashboard/',
    // The dashboard reuses public/dashboard.css from the operator view.
    server: {
        port: 3001,
        fs: { allow: [repoRoot] },
        proxy: {
            '/api': `http://localhost:${process.env.WEB_PORT || 3000}`,
            '/ws': { target: `ws://localhost:${process.env.WEB_PORT || 3000}`, ws: true },
        },
    },
    build: {
        outDir: resolve(repoRoot, 'dist', 'web'),
        emptyOutDir: true,
        target: 'es2020',
    },
});
