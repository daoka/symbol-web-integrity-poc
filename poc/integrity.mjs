import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import * as core from 'symbol-sdk';
import * as symbol from 'symbol-sdk/symbol';
import { FILES, MAX_MESSAGE_BYTES, hexBytes, origin, releasePath, verifySite as verifyPublishedSite } from './verification.mjs';

const facade = new symbol.SymbolFacade('testnet');

async function sha256(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function prepare({ directory, site, files, privateKey, feeMultiplier }) {
  const siteOrigin = origin(site);
  if (!Number.isSafeInteger(feeMultiplier) || feeMultiplier < 1 || feeMultiplier > 0xFFFFFFFF) {
    throw new Error('expected a positive 32-bit fee multiplier');
  }
  const manifest = {
    origin: siteOrigin,
    files: files.map(([path, filename]) => {
      if (typeof filename !== 'string' || !filename) throw new Error('expected a local filename');
      return { path: releasePath(siteOrigin, path), sha256: '0'.repeat(64) };
    }),
  };
  // Use the fixed digest length to check the serialized size before reading any files.
  if (1 + Buffer.byteLength(JSON.stringify(manifest)) > MAX_MESSAGE_BYTES) {
    throw new Error(`release record exceeds the ${MAX_MESSAGE_BYTES}-byte Transfer message limit`);
  }
  const publisher = facade.createAccount(new core.PrivateKey(hexBytes(privateKey, 'private key', 32)));
  await Promise.all(files.map(async ([, filename], index) => {
    manifest.files[index].sha256 = await sha256(createReadStream(resolve(directory, filename)));
  }));
  const message = Buffer.from(`\0${JSON.stringify(manifest)}`, 'utf8');

  const transaction = facade.createTransactionFromTypedDescriptor(
    new symbol.descriptors.TransferTransactionV1Descriptor(publisher.address, [], message),
    publisher.publicKey,
    feeMultiplier,
    2 * 60 * 60,
  );
  const payload = facade.transactionFactory.static.attachSignature(transaction, publisher.signTransaction(transaction));
  return {
    signerPublicKey: publisher.publicKey.toString(),
    hash: facade.hashTransaction(transaction).toString(),
    payload,
  };
}

export function prepareAnchor(options) {
  return prepare({ ...options, files: FILES });
}

export function prepareSiteAnchor({ site, files, ...options }) {
  const entries = files && typeof files === 'object' && !Array.isArray(files) ? Object.entries(files) : [];
  if (!entries.length) throw new Error('expected a non-empty files map from URL paths to local filenames');
  return prepare({ ...options, site, files: entries });
}

export function verifySite(options) {
  return verifyPublishedSite(options, { core, symbol, sha256 });
}
