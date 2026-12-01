import { build } from 'esbuild'

await build({
  entryPoints: ['electron/main.ts', 'electron/preload.ts'],
  outdir: 'build',
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['electron'],
})
