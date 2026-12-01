import { execFileSync } from 'node:child_process';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

function resolveBuildCommit(): string {
  const fromEnv = process.env.GITHUB_SHA?.trim();
  if (fromEnv) return fromEnv.slice(0, 7);
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  // A production build must never contain the test-only mock data source.
  if (command === 'build' && mode === 'production' && env.VITE_DATA_SOURCE === 'mock') {
    throw new Error('VITE_DATA_SOURCE=mock is only allowed in the test build mode');
  }
  const buildCommit = resolveBuildCommit();
  return {
    base: env.VITE_BASE_PATH || '/',
    define: { __BUILD_COMMIT__: JSON.stringify(buildCommit) },
    plugins: [
      react(),
      {
        name: 'inject-build-commit-meta',
        transformIndexHtml(html) {
          return html.replace('</head>', `  <meta name="build-commit" content="${buildCommit}" />\n  </head>`);
        },
      },
    ],
    build: {
      outDir: 'dist',
      sourcemap: false,
    },
    preview: {
      port: 4173,
      strictPort: true,
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      exclude: ['e2e/**', '**/node_modules/**', '**/dist/**'],
      css: false,
    },
  };
});
