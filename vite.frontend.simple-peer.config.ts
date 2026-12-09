import { defineConfig } from 'vite'
import path from 'path'
import dts from 'vite-plugin-dts'

// https://vitejs.dev/config/
export default defineConfig({
  build: {
    lib: {
      entry: path.resolve(__dirname, 'src/frontend/simple-peer.ts'),
      name: 'SimplePeer',
      formats: ['es', 'cjs'],
      fileName: (format) => `simple-peer.${format === 'es' ? 'js' : 'cjs'}`
    },
    outDir: 'dist/frontend/simple-peer',
    sourcemap: true,
    rollupOptions: {
      external: [
        'deepmerge',
        'nanoid',
        '@gurupras/simple-signal-client',
        'simple-peer',
        '@gurupras/abstract-webrtc',
        'async-lock'
      ],
      output: {
        exports: 'named',
      }
    },
    minify: false
  },
  plugins: [
    dts({
      tsconfigPath: 'tsconfig.build.json',
      include: ['src/frontend/simple-peer.ts', 'src/frontend/types.ts']
    })
  ]
})
