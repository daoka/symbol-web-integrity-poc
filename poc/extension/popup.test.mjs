import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

async function openPopup(t, activeUrl, { profile, verifiedFiles, fetchAsset } = {}) {
  const finished = Promise.withResolvers();
  const status = { dataset: {} };
  const detail = { hidden: false };
  const rows = [];
  const elements = {
    '#status': status,
    '#error': detail,
    '#transaction': {},
    '#target': {},
    '#results': {
      replaceChildren() { rows.length = 0; },
      append(row) { rows.push(row.children); },
    },
    '#verify': {
      addEventListener() {},
      set disabled(disabled) {
        if (!disabled) finished.resolve();
      },
    },
  };

  const globals = {
    document: {
      querySelector: selector => elements[selector],
      createElement: () => ({ dataset: {}, children: [], append(...children) { this.children.push(...children); } }),
    },
    chrome: {
      tabs: { query: async () => [{ url: activeUrl }] },
      storage: { local: { get: async () => profile ? { [`site:${profile.site}`]: profile } : {} } },
    },
  };
  if (fetchAsset) globals.fetch = fetchAsset;
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }

  let popup = new URL('./popup.mjs', import.meta.url);
  if (verifiedFiles) {
    // Test the display with deterministic file results, independent of the REST node and SDK build.
    const directory = await mkdtemp(join(tmpdir(), 'symbol-popup-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const files = JSON.stringify(verifiedFiles);
    const verifier = new URL('../verification.mjs', import.meta.url);
    const loader = `
      import { parseRelease, verifyFiles } from ${JSON.stringify(verifier.href)};
      const files = ${files};
      export async function loadVerifier() {
        return {
          parseRelease,
          readRelease: async () => files.map(({ path, expected }) => [path, expected]),
          verifyFiles: ${fetchAsset ? 'verifyFiles' : 'async () => files'},
          readBytes: async (_body, limit, message) => {
            if (limit !== 4 * 1024 * 1024) throw new Error('unexpected asset size limit');
            throw new Error(message);
          },
        };
      }
    `;
    await Promise.all([
      copyFile(popup, join(directory, 'popup.mjs')),
      copyFile(new URL('./profiles.mjs', import.meta.url), join(directory, 'profiles.mjs')),
      writeFile(join(directory, 'load-verifier.mjs'), loader),
    ]);
    popup = pathToFileURL(join(directory, 'popup.mjs'));
  } else {
    popup.searchParams.set('test', t.name);
  }
  await import(popup);
  await finished.promise;
  return {
    status, detail, resultsHidden: elements['#results'].hidden,
    rows: rows.map(row => row.map(cell => cell.textContent)),
  };
}

test('localhostを開いた場合はSDKの読み込み前に対象URLを案内する', { timeout: 2_000 }, async t => {
  const { status, detail } = await openPopup(t, 'http://localhost:8000/');

  assert.equal(status.dataset.state, 'unsupported');
  assert.equal(status.textContent, '設定済みのサイトを開くか、検証設定を追加してください');
  assert.equal(detail.hidden, true);
});

test('対象URLで検証モジュールを取得できない場合は読み込みエラーを表示する', { timeout: 2_000 }, async t => {
  // 検証モジュールはビルド時に配置されるため、ソースディレクトリには存在しない。
  const { status, detail } = await openPopup(t, 'http://127.0.0.1:8000/');

  assert.equal(status.dataset.state, 'error');
  assert.equal(status.textContent, '検証不能');
  assert.equal(detail.hidden, false);
  assert.match(detail.textContent, /検証モジュールを読み込めません。拡張機能を再読み込みしてください。/);
});

const site = 'https://example.test';
const savedRelease = {
  profile: { site, hash: 'AB'.repeat(32), signerPublicKey: 'CD'.repeat(32) },
  verifiedFiles: [{ path: '/checkout?locale=ja', matches: true }],
};

test('同じオリジンなら開いているページのクエリによらず登録済みファイルの結果を表示する', { timeout: 2_000 }, async t => {
  const { status, rows } = await openPopup(t, `${site}/checkout?locale=en`, savedRelease);

  assert.equal(status.dataset.state, 'match');
  assert.equal(status.textContent, '登録済みファイルはすべて一致');
  assert.deepEqual(rows, [['/checkout?locale=ja', '一致']]);
});

test('差し替えられたファイルだけを不一致と表示する', { timeout: 2_000 }, async t => {
  const { status, rows } = await openPopup(t, `${site}/checkout?locale=ja`, {
    profile: savedRelease.profile,
    verifiedFiles: [...savedRelease.verifiedFiles, { path: '/app.js', matches: false }],
  });

  assert.equal(status.dataset.state, 'mismatch');
  assert.equal(status.textContent, '検証基準と異なるファイルあり');
  assert.deepEqual(rows, [['/checkout?locale=ja', '一致'], ['/app.js', '不一致']]);
});

test('デモのオリジンでも開いているページのパスによらず登録済みファイルの結果を表示する', { timeout: 2_000 }, async t => {
  const { status, rows } = await openPopup(t, 'http://127.0.0.1:8000/other', {
    verifiedFiles: [{ path: '/', matches: true }, { path: '/app.js', matches: true }],
  });

  assert.equal(status.dataset.state, 'match');
  assert.equal(status.textContent, '登録済みファイルはすべて一致');
  assert.deepEqual(rows, [['/', '一致'], ['/app.js', '一致']]);
});

test('配信ファイルを取得できなければ検証不能と理由を表示する', { timeout: 2_000 }, async t => {
  const { status, detail, resultsHidden, rows } = await openPopup(t, `${site}/checkout?locale=ja`, {
    ...savedRelease,
    fetchAsset: async () => new Response(null, { status: 404 }),
  });

  assert.equal(status.dataset.state, 'error');
  assert.equal(status.textContent, '検証不能');
  assert.equal(detail.hidden, false);
  assert.equal(detail.textContent, `${site}/checkout?locale=ja returned HTTP 404`);
  assert.equal(resultsHidden, true);
  assert.deepEqual(rows, []);
});

test('配信ファイルの4 MiB上限超過は検証不能と理由を表示する', { timeout: 2_000 }, async t => {
  const { status, detail, resultsHidden } = await openPopup(t, `${site}/checkout?locale=ja`, {
    ...savedRelease,
    fetchAsset: async () => new Response('fixture asset'),
  });

  assert.equal(status.dataset.state, 'error');
  assert.equal(detail.hidden, false);
  assert.equal(detail.textContent, 'ファイルがデモの上限（4 MiB）を超えています。');
  assert.equal(resultsHidden, true);
});
