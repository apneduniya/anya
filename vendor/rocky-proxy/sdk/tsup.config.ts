import { defineConfig } from 'tsup';
import path from 'node:path';

const pkgs = (name: string) => path.resolve(__dirname, `../${name}/src/index.ts`);

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: {
    compilerOptions: {
      // Point workspace packages to their TS source so the DTS build doesn't
      // race against the dependencies' own DTS compilation in watch mode.
      rootDir: path.resolve(__dirname, '..'),
      paths: {
        '@rocky-proxy/core': [pkgs('core')],
        '@rocky-proxy/claude': [pkgs('claude')],
        '@rocky-proxy/claude-cli': [pkgs('claude-cli')],
        '@rocky-proxy/codex': [pkgs('codex')],
      },
    },
  },
  clean: true,
  sourcemap: true,
  target: 'node20',
  external: [
    '@rocky-proxy/core',
    '@rocky-proxy/claude',
    '@rocky-proxy/claude-cli',
    '@rocky-proxy/codex',
  ],
});
