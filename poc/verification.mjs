export const MAX_MESSAGE_BYTES = 1024;
export const FILES = [
  ['/', 'index.html'],
  ['/app.js', 'app.js'],
];
const MAX_ANCHOR_RESPONSE_BYTES = 16 * 1024;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

export function hexBytes(value, name, min, max = min) {
  if (typeof value !== 'string' || value.length < 2 * min
      || value.length > 2 * max || value.length % 2 !== 0 || /[^a-f0-9]/i.test(value)) {
    throw new Error(`invalid ${name}`);
  }
  return Uint8Array.from(value.match(/../g), byte => Number.parseInt(byte, 16));
}

export function origin(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
      || url.href !== `${url.origin}/` || url.hostname.includes('*') || url.username || url.password) {
    throw new Error('expected an HTTPS origin or an HTTP loopback origin');
  }
  return url.origin;
}

export function parseRelease({ site, hash, signerPublicKey }) {
  const siteOrigin = origin(site);
  hexBytes(hash, 'transaction hash', 32);
  const signerBytes = hexBytes(signerPublicKey, 'signer public key', 32);
  return {
    profile: { site: siteOrigin, hash: hash.toUpperCase(), signerPublicKey: signerPublicKey.toUpperCase() },
    signerBytes,
  };
}

export function releasePath(site, path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')
      || /[#\x00-\x20\x7F]/.test(path) || new URL(path, site).href !== `${site}${path}`) {
    throw new Error(`invalid same-origin path: ${path}`);
  }
  return path;
}

function uint64(value, name) {
  if (typeof value !== 'string' || !value.length || value.length > 20 || /[^0-9]/.test(value)) {
    throw new Error(`invalid ${name}`);
  }
  const number = BigInt(value);
  if (number > 0xFFFFFFFFFFFFFFFFn) throw new Error(`invalid ${name}`);
  return number;
}

function fetchError(url, signal, cause) {
  const timedOut = cause.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError';
  const reason = timedOut ? 'request timed out' : 'network error';
  return new Error(`${url} could not be fetched: ${reason}`, { cause });
}

// Catch errors in the stream iterator so errors thrown by the body processor pass through unchanged.
async function* responseChunks(body, url, signal) {
  try {
    yield* body;
  } catch (cause) {
    throw fetchError(url, signal, cause);
  }
}

async function fetchOk(url, readBody) {
  const signal = AbortSignal.timeout(10_000);
  let response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal,
    });
  } catch (cause) {
    throw fetchError(url, signal, cause);
  }

  if (response.status === 200) return readBody(responseChunks(response.body, url, signal));

  await response.body?.cancel().catch(() => {});
  // Chrome hides the redirect status. Node exposes it.
  if (response.type === 'opaqueredirect' || REDIRECT_STATUSES.includes(response.status)) {
    throw new Error(`${url} could not be fetched: redirects are not followed`);
  }
  throw new Error(`${url} returned HTTP ${response.status}`);
}

export async function readBytes(body, maxBytes, errorMessage) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(errorMessage);
    chunks.push(chunk);
  }
  return new Blob(chunks).arrayBuffer();
}

function readFiles(text, site) {
  if (text.trimStart().startsWith('{')) {
    const manifest = JSON.parse(text);
    if (manifest.origin !== site || !Array.isArray(manifest.files) || !manifest.files.length) {
      throw new Error('unexpected anchor format or site');
    }
    return manifest.files.map(file => [file?.path, file?.sha256]);
  }

  // Older PoC transactions already published their digests as lines of text.
  const [format, target, ...entries] = text.split('\n');
  if (target !== site || !['web-integrity/v1', 'web-integrity/v2'].includes(format) || !entries.length
      || (format === 'web-integrity/v1' && entries.length !== FILES.length)) {
    throw new Error('unexpected anchor format or site');
  }
  return entries.map((entry, index) => {
    const [path, digest, ...extra] = entry.split(' ');
    if (extra.length || (format === 'web-integrity/v1' && path !== FILES[index][0])) {
      throw new Error('unexpected anchor path');
    }
    return [path, digest];
  });
}

function readAnchor({ meta, transaction: dto }, { profile, signerBytes }, { core, symbol }) {
  const { hash, site } = profile;
  const facade = new symbol.SymbolFacade('testnet');
  const publisher = facade.createPublicAccount(new core.PublicKey(signerBytes));
  if (meta?.hash?.toUpperCase() !== hash || !dto
      || dto.network !== facade.network.identifier || dto.version !== 1
      || dto.type !== symbol.models.TransactionType.TRANSFER.value
      || dto.signerPublicKey?.toUpperCase() !== publisher.publicKey.toString()
      || dto.recipientAddress?.toUpperCase() !== core.utils.uint8ToHex(publisher.address.bytes)
      || !Array.isArray(dto.mosaics) || dto.mosaics.length !== 0) {
    throw new Error('unexpected anchor transaction');
  }

  const message = hexBytes(dto.message, 'anchor message', 2, MAX_MESSAGE_BYTES);
  const transaction = facade.transactionFactory.create({
    type: 'transfer_transaction_v1',
    signerPublicKey: publisher.publicKey,
    recipientAddress: publisher.address,
    fee: uint64(dto.maxFee, 'maxFee'),
    deadline: uint64(dto.deadline, 'deadline'),
    mosaics: [],
    message,
  });
  const signature = new core.Signature(hexBytes(dto.signature, 'signature', 64));
  if (!facade.verifyTransaction(transaction, signature)) throw new Error('invalid anchor signature');
  facade.transactionFactory.static.attachSignature(transaction, signature);
  if (facade.hashTransaction(transaction).toString() !== hash) throw new Error('unexpected anchor hash');

  if (message[0] !== 0) throw new Error('expected a plain message');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(message.subarray(1));
  const seen = new Set();
  return readFiles(text, site).map(([path, digest]) => {
    releasePath(site, path);
    if (seen.has(path)) throw new Error('unexpected anchor path');
    seen.add(path);
    hexBytes(digest, 'SHA-256', 32);
    return [path, digest.toLowerCase()];
  });
}

export async function readRelease(node, release, { core, symbol }) {
  const nodeOrigin = origin(node);
  const { hash } = release.profile;
  // A single Transfer DTO contains the 1,024-byte message as hex plus fixed-size fields and metadata.
  const bytes = await fetchOk(`${nodeOrigin}/transactions/confirmed/${hash}`,
    body => readBytes(body, MAX_ANCHOR_RESPONSE_BYTES, 'anchor response exceeds 16 KiB'));
  return readAnchor(JSON.parse(new TextDecoder().decode(bytes)), release, { core, symbol });
}

export async function verifySite({ node, ...profile }, { core, symbol, sha256 }) {
  const release = parseRelease(profile);
  const entries = await readRelease(node, release, { core, symbol });
  return verifyFiles(release.profile.site, entries, sha256);
}

export function verifyFiles(site, entries, sha256) {
  return Promise.all(entries.map(async ([path, expected]) => {
    const actual = await fetchOk(`${site}${path}`, sha256);
    return { path, expected, actual, matches: expected === actual };
  }));
}
