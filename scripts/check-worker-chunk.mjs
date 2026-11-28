// Fails the build if Vite did not emit the render worker (production would silently run the main-thread fallback), or if the
// service worker is not one self-contained script (it would fail to register and the app would silently lose offline support).
import { readFileSync, readdirSync } from 'node:fs';

const files = readdirSync(new URL('../dist/assets/', import.meta.url));
if (!files.some((f) => /^worker-.*\.js$/.test(f))) {
  console.error('build check failed: no render worker chunk in dist/assets (keep `new Worker(new URL(...))` literal in src/app/editor.ts)');
  process.exit(1);
}

const sw = readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8');
try {
  new Function(sw); // parses as a classic script: any `import` or `export` statement is a syntax error here
} catch (err) {
  console.error(`build check failed: dist/sw.js is not a standalone classic script (${err.message})`);
  process.exit(1);
}
if (!files.every((f) => sw.includes(`/assets/${f}`))) {
  console.error('build check failed: dist/sw.js does not precache every built asset');
  process.exit(1);
}
