import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { PrivateKey } from 'symbol-sdk';
import { SymbolFacade } from 'symbol-sdk/symbol';
import { prepareAnchor, prepareSiteAnchor, verifySite } from './integrity.mjs';

const [command, ...args] = process.argv.slice(2);

async function writeAnchor(output, anchor) {
  await writeFile(output, `${anchor.payload}\n`, { flag: 'wx' });
  console.log(`SIGNER_PUBLIC_KEY=${anchor.signerPublicKey}`);
  console.log(`TX_HASH=${anchor.hash}`);
}

try {
  if (command === 'keygen' && args.length === 1) {
    const bytes = randomBytes(32);
    const account = new SymbolFacade('testnet').createAccount(new PrivateKey(bytes));
    await writeFile(args[0], `${bytes.toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
    console.log(`TESTNET_ADDRESS=${account.address}`);
    console.log(`SIGNER_PUBLIC_KEY=${account.publicKey}`);
  } else if (command === 'prepare' && args.length === 5) {
    const [directory, site, keyFile, multiplier, output] = args;
    const privateKey = (await readFile(keyFile, 'utf8')).trim();
    const anchor = await prepareAnchor({ directory, site, privateKey, feeMultiplier: Number(multiplier) });
    await writeAnchor(output, anchor);
  } else if (command === 'prepare-site' && args.length === 4) {
    const [configPath, keyFile, multiplier, output] = args;
    const { site, files } = JSON.parse(await readFile(configPath, 'utf8'));
    const privateKey = (await readFile(keyFile, 'utf8')).trim();
    const anchor = await prepareSiteAnchor({
      directory: dirname(resolve(configPath)), site, files, privateKey, feeMultiplier: Number(multiplier),
    });
    await writeAnchor(output, anchor);
  } else if (command === 'verify' && args.length === 4) {
    const [node, hash, signerPublicKey, site] = args;
    const results = await verifySite({ node, hash, signerPublicKey, site });
    let exitCode = 0;
    for (const { path, expected, actual, matches } of results) {
      if (matches) {
        console.log(`MATCH ${path} ${actual}`);
      } else {
        console.log(`MISMATCH ${path} expected=${expected} actual=${actual}`);
        exitCode = 1;
      }
    }
    process.exitCode = exitCode;
  } else {
    throw new Error([
      'Usage:',
      '  node cli.mjs keygen KEY_FILE',
      '  node cli.mjs prepare DIRECTORY SITE_ORIGIN KEY_FILE FEE_MULTIPLIER OUTPUT',
      '  node cli.mjs prepare-site CONFIG_JSON KEY_FILE FEE_MULTIPLIER OUTPUT',
      '  node cli.mjs verify NODE_ORIGIN TX_HASH SIGNER_PUBLIC_KEY SITE_ORIGIN',
    ].join('\n'));
  }
} catch (error) {
  console.error(`UNVERIFIED ${error.message}`);
  process.exitCode = 2;
}
