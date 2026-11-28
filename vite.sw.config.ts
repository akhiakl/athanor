// Second build pass: the service worker (spec 8.7). It runs after the app build, so it can precache what is really in dist/, and it
// is built on its own into one classic script: sharing chunks with the app would leave `import` statements, which a classic worker
// cannot load.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';

const walk = (dir: string, base = ''): string[] =>
  readdirSync(join(dir, base)).flatMap((f) => {
    const rel = `${base}/${f}`;
    return statSync(join(dir, rel)).isDirectory() ? walk(dir, rel) : [rel];
  });

export default defineConfig(() => {
  // index.html is cached as '/', which is what a navigation asks for
  const files = walk('dist').filter((f) => f !== '/sw.js' && f !== '/index.html').sort();
  // the version covers contents, not just names: public files (manifest, icons) keep their names when edited
  const hash = createHash('sha256');
  for (const f of ['/index.html', ...files]) hash.update(f).update(readFileSync(`dist${f}`));
  return {
    publicDir: false,
    define: { __PRECACHE__: JSON.stringify(['/', ...files]), __VERSION__: JSON.stringify(hash.digest('hex').slice(0, 12)) },
    build: {
      outDir: 'dist',
      emptyOutDir: false,
      rollupOptions: { input: 'src/sw.ts', output: { format: 'iife', entryFileNames: 'sw.js' } },
    },
  };
});
