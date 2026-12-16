import { readFile, writeFile } from 'node:fs/promises';

const adapter = await readFile(new URL('lambda.mjs', import.meta.url), 'utf8');
await writeFile(new URL('dist/lambda.mjs', import.meta.url), adapter.replace(/(from '\.\/[^']+)\.ts'/g, "$1.js'"));
await writeFile(new URL('dist/package.json', import.meta.url), '{"type":"module"}\n');
