import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // GitHub Actions bundles are committed to the repo; minify keeps git diffs smaller.
    // For local debugging, set to false or use npm run dev.
    minify: true,
    ssr: true,
    target: 'node20',
    rollupOptions: {
      input: 'src/index.ts',
      output: {
        format: 'cjs',
        entryFileNames: 'index.js',
      },
    },
  },
  ssr: {
    noExternal: true,
  },
});
