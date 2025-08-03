import { defineConfig } from 'vite'
import path from 'path'
import dts from 'vite-plugin-dts'

// https://vitejs.dev/config/
export default defineConfig({
  build: {
    lib: {
      entry: path.resolve(__dirname, 'src/backend/simple-signal-server.ts'),
      name: 'SimpleSignalServer',
      formats: ['es', 'cjs'],
      fileName: (format) => `simple-signal-server.${format === 'es' ? 'js' : 'cjs'}`
    },
    outDir: 'dist/backend',
    sourcemap: true,
    rollupOptions: {
      external: [
        '@gurupras/simple-signal-server',
        'debug-logger',
        'socket.io'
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
      include: ['src/backend']
    })
  ]
})
