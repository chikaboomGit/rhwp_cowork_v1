// Vite config for the co-editing editor. It is loaded by rhwp-studio's own Vite
// (vendor/rhwp/rhwp-studio/node_modules), so it imports nothing from 'vite'.
// The studio sources are used unmodified; only index.html's entry is swapped.

import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const here = import.meta.dirname;
const repo = resolve(here, '..', '..');
const studio = resolve(repo, 'vendor', 'rhwp', 'rhwp-studio');
const pkg = resolve(repo, 'vendor', 'rhwp', 'pkg');
const entry = resolve(here, 'src', 'main.ts');
const studioPkg = JSON.parse(readFileSync(resolve(studio, 'package.json'), 'utf-8')) as { version: string };

export default {
  root: studio,
  base: '/edit/',
  // public/ holds fonts and icons used at runtime (offline: nothing comes from a CDN)
  publicDir: resolve(studio, 'public'),
  define: {
    __APP_VERSION__: JSON.stringify(studioPkg.version),
    __RHWP_DISABLE_EXTERNAL_WEBFONTS__: 'true',
    __RHWP_HWPCTRL__: 'false',
    __RHWP_AI__: 'false',
  },
  resolve: {
    alias: {
      '@': resolve(studio, 'src'),
      '@wasm/rhwp.js': resolve(pkg, 'rhwp.js'),
      '@wasm': pkg,
    },
  },
  server: {
    host: '127.0.0.1',
    port: 7701,
    fs: { allow: [repo] },
  },
  build: {
    outDir: resolve(here, 'dist'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
    target: 'es2022',
  },
  plugins: [
    {
      name: 'rhwp-cowork-entry',
      // 'pre' so the swap happens before Vite resolves the entry (the hook runs again later on built HTML)
      transformIndexHtml: {
        order: 'pre',
        handler(html: string): string {
          const src = '/' + relative(studio, entry).split('\\').join('/');
          if (!html.includes('src="/src/main.ts"')) throw new Error('rhwp-studio index.html: entry script not found');
          return html.replace('src="/src/main.ts"', `src="${src}"`).replace(/<link rel="manifest"[^>]*>/g, '');
        },
      },
    },
  ],
};
