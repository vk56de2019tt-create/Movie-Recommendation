import {cloudflare} from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

const SERVER_SECRET_KEYS = [
  'NVIDIA_NIM_API_KEY',
  'NVIDIA_NIM_BASE_URL',
  'NVIDIA_NIM_MODEL',
  'SERPER_API_KEY',
  'TMDB_API_KEY',
  'YOUTUBE_API_KEY',
  'BRAVE_SEARCH_API_KEY',
  'TAVILY_API_KEY',
  'SEARXNG_BASE_URL',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
];

function removeLocalEnvironmentFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const removed: string[] = [];

  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, {withFileTypes: true})) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }

      const name = entry.name.toLowerCase();
      const isEnvironmentFile =
        name === '.dev.vars' ||
        name.startsWith('.dev.vars.') ||
        name === '.env' ||
        name.startsWith('.env.');
      if (isEnvironmentFile) {
        // Fail the build if removal fails; do not silently ship a local secret file.
        fs.unlinkSync(fullPath);
        removed.push(path.relative(directory, fullPath));
      }
    }
  };

  walk(directory);
  return removed;
}

export default defineConfig(({command}) => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      cloudflare(
        command === 'serve'
          ? {
              config(workerConfig) {
                // Bridge host server-side environment secrets into local Miniflare dev Worker env
                // (never executed on build, never exposed to client bundles).
                const devVars = {...(workerConfig.vars || {})};
                for (const key of SERVER_SECRET_KEYS) {
                  const val = (process.env[key] || '').trim();
                  if (val && !(key in devVars)) {
                    devVars[key] = val;
                  }
                }
                return {vars: devVars};
              },
            }
          : undefined,
      ),
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build' as const,
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const srcAssets = path.resolve(__dirname, 'src/assets');
          if (fs.existsSync(srcAssets)) {
            const targets = [
              path.resolve(__dirname, 'dist/src/assets'),
              path.resolve(__dirname, 'dist/client/src/assets'),
            ];
            for (const target of targets) {
              const parent = path.dirname(target);
              if (fs.existsSync(parent)) {
                fs.cpSync(srcAssets, target, {recursive: true, force: true});
              }
            }
          }
          // Scan every build target recursively, not only the known Worker output path.
          const distDir = path.resolve(__dirname, 'dist');
          const removedSecretFiles = removeLocalEnvironmentFiles(distDir);
          if (removedSecretFiles.length > 0) {
            console.info(`[build-security] Removed ${removedSecretFiles.length} local environment file(s) from dist output.`);
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      allowedHosts: true as const,
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
