import { build } from 'esbuild'

await build({
  entryPoints: ['apps/desktop/main/index.ts', 'apps/desktop/main/preload.ts'],
  bundle: true,
  platform: 'node',
  target: 'node24',
  external: ['electron', 'playwright-core'],
  format: 'cjs',
  outExtension: { '.js': '.cjs' },
  outdir: 'dist/main',
  logLevel: 'info',
})
