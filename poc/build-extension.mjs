import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = new URL('./extension/', import.meta.url);
const output = new URL('./dist/extension/', import.meta.url);
const vendor = new URL('vendor/', output);
const sdk = new URL('../dist/', import.meta.resolve('symbol-sdk'));
const wasm = (await readdir(sdk)).filter(name => /^[0-9a-f]+\.module\.wasm$/.test(name));
if (!wasm.length) throw new Error('Symbol SDK browser WebAssembly files were not found');

await mkdir(vendor, { recursive: true });
await Promise.all([
  copyFile(new URL('manifest.template.json', source), new URL('manifest.json', output)),
  ...['popup.html', 'popup.css', 'popup.mjs', 'profiles.mjs', 'load-verifier.mjs', 'options.html', 'options.mjs'].map(name =>
    copyFile(new URL(name, source), new URL(name, output))),
  copyFile(new URL('./verification.mjs', import.meta.url), new URL('verification.mjs', output)),
  ...['bundle.web.js', ...wasm].map(name => copyFile(new URL(name, sdk), new URL(name, vendor))),
]);
console.log(`Select this folder in Chrome's “Load unpacked” dialog: ${fileURLToPath(output)}`);
