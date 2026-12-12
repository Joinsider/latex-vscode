import * as esbuild from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

function copyAssets() {
  mkdirSync('dist/katex', { recursive: true });
  cpSync('node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'dist/pdf.worker.min.mjs');
  cpSync('node_modules/katex/dist/katex.min.css', 'dist/katex/katex.min.css');
  cpSync('node_modules/katex/dist/fonts', 'dist/katex/fonts', { recursive: true });
}

const common = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
};

const configs = [
  {
    ...common,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode'],
  },
  {
    ...common,
    entryPoints: ['src/webview/preview.ts'],
    outfile: 'dist/preview.js',
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
  },
  {
    ...common,
    entryPoints: ['src/webview/symbols.ts'],
    outfile: 'dist/symbols.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  },
];

copyAssets();
if (watch) {
  for (const c of configs) {
    const ctx = await esbuild.context(c);
    await ctx.watch();
  }
} else {
  await Promise.all(configs.map((c) => esbuild.build(c)));
}
