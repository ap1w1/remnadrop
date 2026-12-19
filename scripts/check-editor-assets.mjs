#!/usr/bin/env node
// Check the same Go/WASM interface that the profile editor uses, without network access.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const assets = resolve(process.argv[2] || 'frontend/public/assets');
for (const name of ['xray.schema.json', 'xray.schema.cn.json']) {
    const schema = JSON.parse(await readFile(resolve(assets, name), 'utf8'));
    const root = schema.$ref?.match(/^#\/definitions\/(.+)$/)?.[1];
    assert.ok(root && schema.definitions?.[root], `${name} has no root definition`);
}

await import(pathToFileURL(resolve(assets, 'wasm_exec.js')).href);
const go = new globalThis.Go();
const ready = new Promise((done) => { globalThis.onWasmInitialized = done; });
const bytes = await readFile(resolve(assets, 'main.wasm'));
const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
const timeout = setTimeout(() => { throw new Error('Xray validator did not initialize'); }, 15_000);
await Promise.race([
    ready,
    go.run(instance).then(() => { throw new Error('Xray validator exited during startup'); }),
]);
clearTimeout(timeout);

assert.equal(globalThis.XrayParseConfig('{"outbounds":[{"protocol":"freedom"}]}'), null);
assert.ok(globalThis.XrayParseConfig('{"outbounds":[{"protocol":"invalid"}]}'));
console.log('Xray editor validator and schemas verified');
// The Go runtime keeps background timers alive.
process.exit(0);
