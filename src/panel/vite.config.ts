import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  base: './',
  plugins: [svelte()],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    target: 'es2022',
    emptyOutDir: true,
    rollupOptions: {
      // The panel shares the Svelte runtime with opted-in Svelte plugins via
      // the generated import map (PLUGIN_SYSTEM.md §9.3.2). Leave every Svelte
      // runtime import bare so it resolves through that single import map.
      external: (id: string) => id === 'svelte' || id.startsWith('svelte/'),
    },
  },
});
