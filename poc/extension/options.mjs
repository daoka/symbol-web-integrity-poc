import { parseRelease } from './verification.mjs';
import { loadVerifier } from './load-verifier.mjs';
import { NODE, listProfiles, removeProfile, storeProfile } from './profiles.mjs';

const form = document.querySelector('#profile');
const save = document.querySelector('#save');
const status = document.querySelector('#status');
const list = document.querySelector('#sites');
const empty = document.querySelector('#empty');

function showStatus(state, text) {
  status.dataset.state = state;
  status.textContent = text;
  status.hidden = false;
}

async function render() {
  const profiles = await listProfiles();
  empty.hidden = profiles.length > 0;
  list.replaceChildren();
  for (const profile of profiles) {
    const row = document.createElement('li');
    const site = document.createElement('a');
    site.href = profile.site;
    site.textContent = profile.site;
    site.target = '_blank';
    site.rel = 'noopener noreferrer';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '設定を削除';
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await removeProfile(profile.site);
        await render();
        showStatus('match', `${profile.site} の検証設定を削除しました`);
      } catch (cause) {
        showStatus('error', cause.message);
      } finally {
        remove.disabled = false;
      }
    });
    row.append(site, remove);
    list.append(row);
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  save.disabled = true;
  try {
    const fields = new FormData(form);
    const release = parseRelease({
      site: fields.get('site'),
      hash: fields.get('hash'),
      signerPublicKey: fields.get('signer'),
    });
    const { profile } = release;
    if (profile.site.startsWith('http://[::1]')) {
      throw new Error('Chrome拡張で使用できるHTTPサイトは localhost と 127.0.0.1 です。');
    }
    showStatus('loading', '検証基準の取引を確認中…');
    const { core, symbol, readRelease } = await loadVerifier();
    const entries = await readRelease(NODE, release, { core, symbol });
    await storeProfile(profile);
    form.reset();
    await render();
    showStatus('match', `${profile.site} の検証設定をChromeに保存しました（${entries.length}ファイル）。サイトを開いて拡張ボタンで照合できます。`);
  } catch (cause) {
    showStatus('error', [cause.message, cause.cause?.message].filter(Boolean).join(' '));
  } finally {
    save.disabled = false;
  }
});

render().catch(cause => showStatus('error', cause.message));
