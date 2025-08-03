import { defineConfig } from 'vite'
import path from 'path'
import dts from 'vite-plugin-dts'

// https://vitejs.dev/config/
export default defineConfig({
  build: {
    lib: {
      entry: path.resolve(__dirname, 'src/frontend/volume-meter-module.ts'),
      name: 'VolumeMeterModule',
      formats: ['es'],
      fileName: (format) => `volume-meter-module.${format === 'es' ? 'js' : 'cjs'}`
    },
    outDir: 'dist/frontend/volume-meter-module',
    sourcemap: true,
    rollupOptions: {
      external: [],
      output: {
        exports: 'named',
      }
    },
    minify: false
  },
  plugins: [
    dts({
      tsconfigPath: 'tsconfig.build.json',
      include: ['src/frontend/volume-meter-module.ts']
    })
  ]
})
