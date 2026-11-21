import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The app's source imports with the `@/` tsconfig alias; vitest does not
// read tsconfig paths, so mirror the alias here for route-level tests.
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url))
    }
  }
});
