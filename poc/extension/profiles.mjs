export const NODE = 'https://401-sai-dual.symboltest.net:3001';
export const DEMO = {
  site: 'http://127.0.0.1:8000',
  hash: '773F2D90B066581CC24EB94561784C610064884F7B25EC09C6E3BB89FC31FCC4',
  signerPublicKey: '3B6A27BCCEB6A42D62A3A8D02A6F0D73653215771DE243A63AC048A18B59DA29',
};

const prefix = 'site:';

export async function getProfile(url) {
  if (!url || !['http:', 'https:'].includes(url.protocol)) return undefined;
  const key = `${prefix}${url.origin}`;
  const stored = (await chrome.storage.local.get(key))[key];
  if (stored) return stored;
  if (url.origin === DEMO.site) return DEMO;
  return undefined;
}

export async function listProfiles() {
  const items = await chrome.storage.local.get(null);
  return Object.entries(items)
    .filter(([key]) => key.startsWith(prefix))
    .map(([, profile]) => profile)
    .sort((a, b) => a.site.localeCompare(b.site));
}

export function storeProfile(profile) {
  return chrome.storage.local.set({ [`${prefix}${profile.site}`]: profile });
}

export function removeProfile(site) {
  return chrome.storage.local.remove(`${prefix}${site}`);
}
