// Run by the artifact's bundled Node: loads one relocated CommonJS module and
// reports success. argv: <absolute module path>
import { createRequire } from 'node:module';
const file = process.argv[2];
if (file === undefined) throw Error('module path required');
createRequire(import.meta.url)(file);
console.log('desktop-import-ready');
