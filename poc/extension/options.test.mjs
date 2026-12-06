import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const profile = { site: 'https://example.test', hash: 'AB'.repeat(32), signerPublicKey: 'CD'.repeat(32) };
const profileKey = `site:${profile.site}`;

async function openOptions(t, { site = profile.site, hash = profile.hash.toLowerCase(), saved = {} } = {}) {
  const handlers = {};
  const status = { dataset: {} };
  const list = {
    rows: [],
    replaceChildren() { this.rows.length = 0; },
    append(row) { this.rows.push(row); },
  };
  const form = {
    addEventListener(event, handler) { handlers[event] = handler; },
    reset() {},
  };
  const elements = { '#profile': form, '#save': {}, '#status': status, '#sites': list, '#empty': {} };
  const records = { ...saved };
  const permissions = { request: t.mock.fn(async () => true), remove: t.mock.fn(async () => true) };
  const globals = {
    document: {
      querySelector: selector => elements[selector],
      createElement: tag => ({
        tag,
        append(...children) { this.children = children; },
        addEventListener(event, handler) { this[event] = handler; },
      }),
    },
    chrome: {
      permissions,
      storage: { local: {
        get: async () => ({ ...records }),
        set: async items => { Object.assign(records, items); },
        remove: async key => { delete records[key]; },
      } },
    },
    FormData: function FormData() {
      return new Map([['site', site], ['hash', hash], ['signer', profile.signerPublicKey.toLowerCase()]]);
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }

  // Keep the real options and storage code, and supply a signed-record result at the SDK boundary.
  const directory = await mkdtemp(join(tmpdir(), 'symbol-options-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([
    copyFile(new URL('./options.mjs', import.meta.url), join(directory, 'options.mjs')),
    copyFile(new URL('./profiles.mjs', import.meta.url), join(directory, 'profiles.mjs')),
    copyFile(new URL('../verification.mjs', import.meta.url), join(directory, 'verification.mjs')),
    writeFile(join(directory, 'load-verifier.mjs'), `export async function loadVerifier() {
      return { readRelease: async () => [['/', 'AA'.repeat(32)]] };
    }`),
  ]);
  await import(pathToFileURL(join(directory, 'options.mjs')));
  return { submit: () => handlers.submit({ preventDefault() {} }), status, list, records, permissions };
}

test('検証設定の保存時にサイトへのアクセス権を要求しない', async t => {
  const { submit, status, records, permissions } = await openOptions(t);

  await submit();

  assert.deepEqual(records, { [profileKey]: profile });
  assert.equal(status.dataset.state, 'match');
  assert.equal(permissions.request.mock.callCount(), 0);
});

test('IPv6ループバックのHTTPサイトを検証設定に保存できない', async t => {
  const { submit, status, records } = await openOptions(t, { site: 'http://[::1]:8000' });

  await submit();

  assert.deepEqual(records, {});
  assert.equal(status.dataset.state, 'error');
  assert.equal(status.textContent, 'Chrome拡張で使用できるHTTPサイトは localhost と 127.0.0.1 です。');
});

test('形式が不正な取引ハッシュを検証設定に保存できない', async t => {
  const { submit, status, records } = await openOptions(t, { hash: 'AB' });

  await submit();

  assert.deepEqual(records, {});
  assert.deepEqual(status.dataset, { state: 'error' });
  assert.equal(status.textContent, 'invalid transaction hash');
});

test('検証設定の削除時にサイトへのアクセス権を解除しない', async t => {
  const { list, status, records, permissions } = await openOptions(t, { saved: { [profileKey]: profile } });
  const removeButton = list.rows[0].children.find(element => element.tag === 'button');

  await removeButton.click();

  assert.deepEqual(records, {});
  assert.deepEqual(list.rows, []);
  assert.equal(status.dataset.state, 'match');
  assert.equal(permissions.remove.mock.callCount(), 0);
});
