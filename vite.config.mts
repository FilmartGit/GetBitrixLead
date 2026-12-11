import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const resolve = createRequire(import.meta.url).resolve;

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), {
    name: 'renderer-licenses',
    generateBundle() {
      const packages = ['lucide-react', 'react', 'react-dom', 'scheduler'];
      const notices = packages.map((name) => {
        const manifest = resolve(name + '/package.json');
        return name + '\n\n' + readFileSync(join(dirname(manifest), 'LICENSE'), 'utf8').trim();
      });
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-LICENSES.txt', source: notices.join('\n\n---\n\n') + '\n' });
    },
  }],
  build: { outDir: 'dist/renderer' },
});
