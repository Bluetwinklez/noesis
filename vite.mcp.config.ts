import { defineConfig } from 'vite';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * Bundles the Node MCP sidecar (`src/mcp/node/main.ts`) into one self-contained ES module,
 * `dist-mcp/noesis-mcp.mjs`. Everything except Node built-ins (including `node:sqlite`) and
 * jsdom is inlined. Running it needs Node.js >= 22.13 and the repository's `node_modules` (jsdom).
 */
export default defineConfig(({ mode }) => {
  // `--mode cli` builds the command line tool next to the sidecar without touching noesis-mcp.mjs.
  const cli = mode === 'cli';
  return {
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify(pkg.version) },
  ssr: { noExternal: true },
  build: {
    ssr: cli ? 'src/mcp/node/cli.ts' : 'src/mcp/node/main.ts',
    outDir: 'dist-mcp',
    emptyOutDir: !cli,
    copyPublicDir: false,
    target: 'node22',
    minify: false,
    sourcemap: false,
    // jsdom reads its own data files relative to __dirname, so it cannot be inlined; it is loaded
    // from the repository's node_modules (run `npm ci` once, then start the sidecar from the repo).
    rollupOptions: { external: ['jsdom'], output: { entryFileNames: cli ? 'noesis-cli.mjs' : 'noesis-mcp.mjs', format: 'es', inlineDynamicImports: true } },
  },
};
});
