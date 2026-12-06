import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { PrivateKey } from 'symbol-sdk';
import { SymbolFacade } from 'symbol-sdk/symbol';
import { prepareAnchor, prepareSiteAnchor } from './integrity.mjs';
import { readBytes, verifyFiles } from './verification.mjs';

const exec = promisify(execFile);
const directory = fileURLToPath(new URL('./site/', import.meta.url));
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const changedScript = Buffer.from('document.querySelector("#status").textContent = "changed fixture";\n');
// この固定鍵はテスト専用。ネットワークに送信しない。
const testPrivateKey = '12'.repeat(32);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('readBytesは上限ちょうどの本文を返す', async () => {
  const chunks = [Uint8Array.of(1, 2), Uint8Array.of(3)];

  const bytes = await readBytes(chunks, 3, 'response too large');

  assert.deepEqual(new Uint8Array(bytes), Uint8Array.of(1, 2, 3));
});

test('readBytesは上限を1バイト超えた時点で残りのチャンクの読み取りを止める', async () => {
  const reads = [];
  async function* body() {
    for (const chunk of [Uint8Array.of(1, 2, 3), Uint8Array.of(4), Uint8Array.of(5)]) {
      reads.push(chunk);
      yield chunk;
    }
  }

  await assert.rejects(readBytes(body(), 3, 'response too large'), { message: 'response too large' });

  assert.deepEqual(reads, [Uint8Array.of(1, 2, 3), Uint8Array.of(4)]);
});

test('ハッシュ計算のTypeErrorは元の例外を返す', async t => {
  const site = await listen(t, (_request, response) => response.end('fixture asset'));
  const path = '/app.js';
  const expected = digest('fixture asset');
  const failure = new TypeError('hash calculation failed');

  await assert.rejects(verifyFiles(site, [[path, expected]], async body => {
    await readBytes(body, 64, 'fixture too large');
    throw failure;
  }), error => error === failure);
});

test('外部CLIが配信差分を検知し、検証不能を区別する', async t => {
  const original = {
    '/': await readFile(new URL('./site/index.html', import.meta.url)),
    '/app.js': await readFile(new URL('./site/app.js', import.meta.url)),
  };
  const sriHash = createHash('sha256').update(original['/app.js']).digest('base64');
  assert.ok(original['/'].includes(`integrity="sha256-${sriHash}"`));
  const served = { ...original };
  let assetRequests = 0;
  let rootStatus = 200;
  let stalledPath;
  let stalledBodyPath;
  let stalledBodySocket;
  let disconnectedPath;
  let truncatedPath;
  let redirectTo;
  let redirectFollowed = false;
  const site = await listen(t, (request, response) => {
    assetRequests++;
    if (request.url === stalledPath) return;
    if (request.url === disconnectedPath) {
      request.socket.destroy();
      return;
    }
    if (request.url === truncatedPath || request.url === stalledBodyPath) {
      response.writeHead(200, { 'Content-Length': 64 });
      response.write('partial body');
      if (request.url === truncatedPath) response.socket.end();
      else stalledBodySocket = response.socket;
      return;
    }
    if (request.url === '/' && rootStatus !== 200) {
      response.writeHead(rootStatus).end();
      return;
    }
    if (request.url === '/app.js' && redirectTo) {
      response.writeHead(302, { Location: redirectTo }).end();
      return;
    }
    if (request.url === '/copy.js') {
      redirectFollowed = true;
      response.end(original['/app.js']);
      return;
    }
    response.end(served[request.url]);
  });

  const anchor = await prepareAnchor({
    directory,
    site,
    privateKey: testPrivateKey,
    feeMultiplier: 100,
  });
  const facade = new SymbolFacade('testnet');
  const transaction = facade.transactionFactory.static.deserialize(Buffer.from(JSON.parse(anchor.payload).payload, 'hex'));
  const { fee, ...fields } = transaction.toJson();
  const dto = { ...fields, maxFee: fee };
  assert.equal(transaction.message[0], 0);
  assert.deepEqual(JSON.parse(Buffer.from(transaction.message.subarray(1)).toString()), {
    origin: site,
    files: Object.entries(original).map(([path, bytes]) => ({ path, sha256: digest(bytes) })),
  });
  assert.equal(dto.mosaics.length, 0);

  let returnedAnchor = dto;
  let returnedHash = anchor.hash;
  let responsePadding = '';
  let respondToAnchor;
  let nodeRequests = 0;
  const nodeRedirectPath = '/confirmed-copy';
  let nodeRedirectRequests = 0;
  const node = await listen(t, (request, response) => {
    nodeRequests++;
    if (request.url === nodeRedirectPath) nodeRedirectRequests++;
    if (request.url === `/transactions/confirmed/${returnedHash}` && returnedAnchor) {
      if (respondToAnchor) {
        respondToAnchor(request, response);
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      response.write(JSON.stringify({ meta: { hash: returnedHash, height: '123' }, transaction: returnedAnchor }));
      response.end(responsePadding);
    } else {
      response.writeHead(404).end();
    }
  });
  const verify = (key = anchor.signerPublicKey, origin = site, hash = anchor.hash) =>
    exec(process.execPath, [cli, 'verify', node, hash, key, origin]);

  function verifyWithPreload(preload) {
    const specifier = `data:text/javascript,${encodeURIComponent(preload)}`;
    return exec(process.execPath, ['--import', specifier, cli, 'verify', node, anchor.hash, anchor.signerPublicKey, site]);
  }

  function verifyWithShortTimeout(url, { afterHeaders = false } = {}) {
    // 本文用のタイマーはヘッダー受信後に開始し、fetch() 自体のタイムアウトでテストが通るのを防ぐ。
    // ヘッダー未受信は AbortError で中断し、network error として本文タイムアウトと区別する。
    return verifyWithPreload(`
      const fetch = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        if (url !== ${JSON.stringify(url)}) return fetch(url, options);
        if (!${afterHeaders}) return fetch(url, { ...options, signal: AbortSignal.timeout(25) });
        const controller = new AbortController();
        const headerGuard = new AbortController();
        const signal = AbortSignal.any([options.signal, controller.signal, headerGuard.signal]);
        const headerTimer = setTimeout(() => headerGuard.abort(new DOMException('headers not received', 'AbortError')), 1_000);
        const response = await fetch(url, { ...options, signal }).finally(() => clearTimeout(headerTimer));
        setTimeout(() => controller.abort(new DOMException('body read timed out', 'TimeoutError')), 25).unref();
        return response;
      };
    `);
  }

  function serveSignedMessage(text) {
    const publisher = facade.createAccount(new PrivateKey(testPrivateKey));
    const signed = facade.transactionFactory.create({
      type: 'transfer_transaction_v1',
      signerPublicKey: publisher.publicKey,
      recipientAddress: publisher.address,
      fee: transaction.fee.value,
      deadline: transaction.deadline.value,
      message: Buffer.from(`\0${text}`),
      mosaics: [],
    });
    facade.transactionFactory.static.attachSignature(signed, publisher.signTransaction(signed));
    const { fee: maxFee, ...fields } = signed.toJson();
    returnedAnchor = { ...fields, maxFee };
    returnedHash = facade.hashTransaction(signed).toString();
  }

  await t.test('未変更のHTMLとJavaScriptは一致する', async () => {
    const result = await verify();
    assert.equal(result.stdout, `MATCH / ${digest(original['/'])}\nMATCH /app.js ${digest(original['/app.js'])}\n`);
    assert.equal(result.stderr, '');
  });

  await t.test('JavaScriptだけを差し替えるとJavaScriptの不一致を返す', async () => {
    served['/app.js'] = changedScript;
    try {
      await assert.rejects(verify(), error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, `MATCH / ${digest(original['/'])}\n`
          + `MISMATCH /app.js expected=${digest(original['/app.js'])} actual=${digest(served['/app.js'])}\n`);
        assert.equal(error.stderr, '');
        return true;
      });
    } finally {
      served['/app.js'] = original['/app.js'];
    }
  });

  await t.test('HTMLだけを差し替えるとHTMLの不一致を返す', async () => {
    served['/'] = Buffer.from('<!doctype html><title>changed fixture</title>\n');
    try {
      await assert.rejects(verify(), error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, `MISMATCH / expected=${digest(original['/'])} actual=${digest(served['/'])}\n`
          + `MATCH /app.js ${digest(original['/app.js'])}\n`);
        assert.equal(error.stderr, '');
        return true;
      });
    } finally {
      served['/'] = original['/'];
    }
  });

  await t.test('SRI指定ごと差し替えられたHTMLとJavaScriptの両方の不一致を返す', async () => {
    served['/'] = Buffer.from(original['/'].toString().replace(/ integrity="[^"]+"/, ''));
    served['/app.js'] = changedScript;
    try {
      await assert.rejects(verify(), error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, `MISMATCH / expected=${digest(original['/'])} actual=${digest(served['/'])}\n`
          + `MISMATCH /app.js expected=${digest(original['/app.js'])} actual=${digest(served['/app.js'])}\n`);
        assert.equal(error.stderr, '');
        return true;
      });
    } finally {
      Object.assign(served, original);
    }
  });

  await t.test('署名の対象となるメッセージを変えたREST応答を拒否する', async () => {
    const message = Buffer.from(dto.message, 'hex');
    message[message.length - 1] ^= 1;
    returnedAnchor = { ...dto, message: message.toString('hex') };
    const before = assetRequests;
    try {
      await assert.rejects(verify(), { code: 2, stdout: '', stderr: 'UNVERIFIED invalid anchor signature\n' });
      assert.equal(assetRequests, before);
    } finally {
      returnedAnchor = dto;
    }
  });

  await t.test('登録した署名者とオリジンを固定する', async () => {
    const before = assetRequests;
    await assert.rejects(verify('34'.repeat(32)), { code: 2, stdout: '', stderr: 'UNVERIFIED unexpected anchor transaction\n' });
    await assert.rejects(verify(anchor.signerPublicKey, node), { code: 2, stdout: '', stderr: 'UNVERIFIED unexpected anchor format or site\n' });
    assert.equal(assetRequests, before);
  });

  await t.test('不正な形式の署名者公開鍵では取引も配信ファイルも取得しない', async () => {
    const nodeRequestsBefore = nodeRequests;
    const assetRequestsBefore = assetRequests;

    await assert.rejects(verify('34'), { code: 2, stdout: '', stderr: 'UNVERIFIED invalid signer public key\n' });

    assert.equal(nodeRequests, nodeRequestsBefore);
    assert.equal(assetRequests, assetRequestsBefore);
  });

  await t.test('同じ発行者の署名でも、固定したハッシュと異なる取引を拒否する', async () => {
    const different = await prepareAnchor({
      directory,
      site,
      privateKey: testPrivateKey,
      feeMultiplier: 101,
    });
    const bytes = Buffer.from(JSON.parse(different.payload).payload, 'hex');
    const { fee: differentFee, ...differentFields } = facade.transactionFactory.static.deserialize(bytes).toJson();
    returnedAnchor = { ...differentFields, maxFee: differentFee };
    const before = assetRequests;
    try {
      await assert.rejects(verify(), { code: 2, stdout: '', stderr: 'UNVERIFIED unexpected anchor hash\n' });
      assert.equal(assetRequests, before);
    } finally {
      returnedAnchor = dto;
    }
  });

  await t.test('ノードから記録を取得できなければ検証不能を返す', async () => {
    returnedAnchor = undefined;
    const before = assetRequests;
    try {
      await assert.rejects(verify(), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${node}/transactions/confirmed/${anchor.hash} returned HTTP 404\n`,
      });
      assert.equal(assetRequests, before);
    } finally {
      returnedAnchor = dto;
    }
  });

  await t.test('ノードのリダイレクトを追わずに検証不能を返す', async () => {
    const before = assetRequests;
    const url = `${node}/transactions/confirmed/${anchor.hash}`;
    respondToAnchor = (_request, response) => response.writeHead(302, { Location: nodeRedirectPath }).end();
    try {
      await assert.rejects(verify(), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${url} could not be fetched: redirects are not followed\n`,
      });
      assert.equal(nodeRedirectRequests, 0);
      assert.equal(assetRequests, before);
    } finally {
      respondToAnchor = undefined;
    }
  });

  await t.test('ノードが接続を切断するとURL付きの通信エラーを返す', async () => {
    const before = assetRequests;
    const url = `${node}/transactions/confirmed/${anchor.hash}`;
    respondToAnchor = request => request.socket.destroy();
    try {
      await assert.rejects(verify(), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${url} could not be fetched: network error\n`,
      });
      assert.equal(assetRequests, before);
    } finally {
      respondToAnchor = undefined;
    }
  });

  await t.test('サイズ上限を超えた取引応答は配信ファイルを取得せずに検証不能を返す', async () => {
    const before = assetRequests;
    responsePadding = ' '.repeat(16 * 1024);
    try {
      await assert.rejects(verify(), { code: 2, stdout: '', stderr: 'UNVERIFIED anchor response exceeds 16 KiB\n' });
      assert.equal(assetRequests, before);
    } finally {
      responsePadding = '';
    }
  });

  await t.test('配信ファイルを取得できなければ標準エラーに検証不能を出力する', async () => {
    rootStatus = 503;
    served['/app.js'] = changedScript;
    try {
      await assert.rejects(verify(), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${site}/ returned HTTP 503\n`,
      });
    } finally {
      rootStatus = 200;
      served['/app.js'] = original['/app.js'];
    }
  });

  await t.test('たとえ同じバイト列が得られる場合でも配信ファイルのリダイレクトは追わない', async () => {
    redirectTo = '/copy.js';
    try {
      await assert.rejects(verify(), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${site}/app.js could not be fetched: redirects are not followed\n`,
      });
      assert.equal(redirectFollowed, false);
    } finally {
      redirectTo = undefined;
    }
  });

  await t.test('配信ファイルのタイムアウトは対象URLを標準エラーに出力する', async () => {
    stalledPath = '/app.js';
    const url = `${site}${stalledPath}`;
    try {
      await assert.rejects(verifyWithShortTimeout(url), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${url} could not be fetched: request timed out\n`,
      });
    } finally {
      stalledPath = undefined;
    }
  });

  await t.test('配信ファイルの本文が途中で止まるとURL付きのタイムアウトを返す', async () => {
    stalledBodyPath = '/app.js';
    const url = `${site}${stalledBodyPath}`;
    try {
      await assert.rejects(verifyWithShortTimeout(url, { afterHeaders: true }), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${url} could not be fetched: request timed out\n`,
      });
    } finally {
      stalledBodyPath = undefined;
      stalledBodySocket?.destroy();
      stalledBodySocket = undefined;
    }
  });

  await t.test('ノードのタイムアウトは対象URLを標準エラーに出し配信ファイルを取得しない', async () => {
    const before = assetRequests;
    const url = `${node}/transactions/confirmed/${anchor.hash}`;
    respondToAnchor = () => {};
    try {
      await assert.rejects(verifyWithShortTimeout(url), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${url} could not be fetched: request timed out\n`,
      });
      assert.equal(assetRequests, before);
    } finally {
      respondToAnchor = undefined;
    }
  });

  await t.test('配信ファイルの通信エラーは対象URLを標準エラーに出力する', async () => {
    disconnectedPath = '/app.js';
    try {
      await assert.rejects(verify(), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${site}/app.js could not be fetched: network error\n`,
      });
    } finally {
      disconnectedPath = undefined;
    }
  });

  await t.test('配信ファイルの本文が途中で切断されるとURL付きの通信エラーを返す', async () => {
    truncatedPath = '/app.js';
    try {
      await assert.rejects(verify(), {
        code: 2,
        stdout: '',
        stderr: `UNVERIFIED ${site}/app.js could not be fetched: network error\n`,
      });
    } finally {
      truncatedPath = undefined;
    }
  });

  await t.test('ノードと配信ファイルの取得に10秒のタイムアウトを設定する', async () => {
    const result = await verifyWithPreload(`
      import assert from 'node:assert/strict';
      const timeout = AbortSignal.timeout;
      const delays = [];
      AbortSignal.timeout = delay => {
        delays.push(delay);
        return timeout(delay);
      };
      process.once('beforeExit', () => assert.deepEqual(delays, [10_000, 10_000, 10_000]));
    `);

    assert.equal(result.stdout, `MATCH / ${digest(original['/'])}\nMATCH /app.js ${digest(original['/app.js'])}\n`);
    assert.equal(result.stderr, '');
  });

  await t.test('prepare-siteで指定した独自のパスだけを照合し、変更を検知する', async t => {
    const work = await mkdtemp(join(tmpdir(), 'symbol-release-test-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    const config = join(work, 'release.json');
    const keyFile = join(work, 'test.key');
    const output = join(work, 'anchor.json');
    const htmlRoute = '/checkout/';
    const scriptRoute = '/assets/app.js?version=2';
    await Promise.all([
      writeFile(config, JSON.stringify({ site, files: { [htmlRoute]: 'page.html', [scriptRoute]: 'script.js' } })),
      writeFile(keyFile, testPrivateKey),
      writeFile(join(work, 'page.html'), original['/']),
      writeFile(join(work, 'script.js'), original['/app.js']),
    ]);
    const prepared = await exec(process.execPath, [cli, 'prepare-site', config, keyFile, '100', output]);
    const hash = /^TX_HASH=([0-9A-F]{64})$/m.exec(prepared.stdout)[1];
    const bytes = Buffer.from(JSON.parse(await readFile(output, 'utf8')).payload, 'hex');
    const release = facade.transactionFactory.static.deserialize(bytes);
    const { fee, ...fields } = release.toJson();
    assert.equal(release.message[0], 0);
    assert.deepEqual(JSON.parse(Buffer.from(release.message.subarray(1)).toString()), {
      origin: site,
      files: [
        { path: htmlRoute, sha256: digest(original['/']) },
        { path: scriptRoute, sha256: digest(original['/app.js']) },
      ],
    });
    served[htmlRoute] = original['/'];
    served[scriptRoute] = original['/app.js'];
    returnedAnchor = { ...fields, maxFee: fee };
    returnedHash = hash;
    const verifySite = () => exec(process.execPath, [cli, 'verify', node, hash, anchor.signerPublicKey, site]);

    const htmlMatches = `MATCH ${htmlRoute} ${digest(original['/'])}\n`;
    const expectedScript = digest(original['/app.js']);
    try {
      assert.equal((await verifySite()).stdout, `${htmlMatches}MATCH ${scriptRoute} ${expectedScript}\n`);
      served[scriptRoute] = changedScript;
      await assert.rejects(verifySite(), {
        code: 1,
        stdout: `${htmlMatches}MISMATCH ${scriptRoute} expected=${expectedScript} actual=${digest(changedScript)}\n`,
        stderr: '',
      });
    } finally {
      delete served[htmlRoute];
      delete served[scriptRoute];
      returnedAnchor = dto;
      returnedHash = anchor.hash;
    }
  });

  await t.test('prepare-siteは別オリジンや正規化で変わるパスを拒否する', async t => {
    const work = await mkdtemp(join(tmpdir(), 'symbol-release-path-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    const config = join(work, 'release.json');
    const keyFile = join(work, 'test.key');
    await writeFile(keyFile, testPrivateKey);
    for (const path of ['//example.test/app.js', '/\\example.test/app.js', '/docs/../app.js', '/app.js#other']) {
      await writeFile(config, JSON.stringify({ site, files: { [path]: 'app.js' } }));
      await assert.rejects(exec(process.execPath, [cli, 'prepare-site', config, keyFile, '100', join(work, 'anchor.json')]), {
        code: 2, stdout: '', stderr: /^UNVERIFIED invalid same-origin path:/,
      });
    }
  });

  await t.test('公開済みの改行区切り形式も引き続き照合できる', async () => {
    const expected = Object.entries(original).map(([path, bytes]) => `${path} ${digest(bytes)}`);
    try {
      for (const header of ['web-integrity/v1', 'web-integrity/v2']) {
        serveSignedMessage([header, site, ...expected].join('\n'));
        const result = await verify(anchor.signerPublicKey, site, returnedHash);
        assert.equal(result.stdout, expected.map(entry => `MATCH ${entry}\n`).join(''));
      }
    } finally {
      returnedAnchor = dto;
      returnedHash = anchor.hash;
    }
  });

  await t.test('署名されたJSONでも不正な照合パスや重複パスを拒否する', async () => {
    const entry = { path: '/', sha256: digest(original['/']) };
    const before = assetRequests;
    try {
      for (const files of [[{ ...entry, path: '//example.test/' }], [entry, entry]]) {
        serveSignedMessage(JSON.stringify({ origin: site, files }));
        await assert.rejects(verify(anchor.signerPublicKey, site, returnedHash), {
          code: 2, stdout: '', stderr: /^UNVERIFIED /,
        });
      }
      assert.equal(assetRequests, before);
    } finally {
      returnedAnchor = dto;
      returnedHash = anchor.hash;
    }
  });

  await t.test('JSONのメッセージサイズ上限は平文マーカーを含む1024バイト', async () => {
    const manifest = { origin: site, files: [{ path: '/', sha256: digest(original['/']) }] };
    const baseSize = 1 + Buffer.byteLength(JSON.stringify(manifest));
    const path = '/' + 'x'.repeat(1024 - baseSize);
    const options = { directory, site, privateKey: testPrivateKey, feeMultiplier: 100 };

    const boundary = await prepareSiteAnchor({ ...options, files: { [path]: 'index.html' } });
    const signed = facade.transactionFactory.static.deserialize(Buffer.from(JSON.parse(boundary.payload).payload, 'hex'));
    assert.equal(signed.message.length, 1024);
    await assert.rejects(prepareSiteAnchor({ ...options, files: { [path + 'x']: 'index.html' } }),
      /release record exceeds the 1024-byte Transfer message limit/);
  });
});
