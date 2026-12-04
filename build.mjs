import { build } from 'esbuild'

await build({
  entryPoints: ['src/live-editor.js'],
  outfile: 'public/live-editor.js',
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  bundle: true,
  minify: true,
  legalComments: 'inline'
})
