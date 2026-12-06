import { loadVerifier } from './load-verifier.mjs';
import { DEMO, getProfile, NODE } from './profiles.mjs';

const status = document.querySelector('#status');
const error = document.querySelector('#error');
const button = document.querySelector('#verify');
const resultsList = document.querySelector('#results');
const target = document.querySelector('#target');
const transactionLink = document.querySelector('#transaction');

function setStatus(state, text) {
  status.dataset.state = state;
  status.textContent = text;
}

function renderResults(results) {
  for (const { path, matches } of results) {
    const row = document.createElement('div');
    const label = document.createElement('dt');
    const value = document.createElement('dd');
    label.textContent = path;
    value.dataset.state = matches ? 'match' : 'mismatch';
    value.textContent = matches ? '一致' : '不一致';
    row.append(label, value);
    resultsList.append(row);
  }
  resultsList.hidden = false;
}

async function check() {
  button.disabled = true;
  error.hidden = true;
  transactionLink.hidden = true;
  resultsList.hidden = true;
  resultsList.replaceChildren();
  target.href = `${DEMO.site}/`;
  target.textContent = target.href;
  setStatus('loading', 'サイトの検証設定を確認中…');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const page = tab?.url ? new URL(tab.url) : undefined;
    const profile = await getProfile(page);
    if (!profile) {
      setStatus('unsupported', '設定済みのサイトを開くか、検証設定を追加してください');
      return;
    }
    target.href = `${profile.site}/`;
    target.textContent = target.href;
    transactionLink.href = `https://testnet.symbol.fyi/transactions/${profile.hash}`;
    transactionLink.hidden = false;

    setStatus('loading', '検証モジュールを読み込み中…');
    const { core, symbol, parseRelease, readRelease, verifyFiles, readBytes } = await loadVerifier();
    setStatus('loading', 'Testnetの検証基準と照合中…');
    const release = parseRelease(profile);
    const { site } = release.profile;
    const entries = await readRelease(NODE, release, { core, symbol });
    const results = await verifyFiles(site, entries, async body => {
      const bytes = await readBytes(body, 4 * 1024 * 1024, 'ファイルがデモの上限（4 MiB）を超えています。');
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return core.utils.uint8ToHex(new Uint8Array(digest)).toLowerCase();
    });
    renderResults(results);
    if (results.some(result => !result.matches)) {
      setStatus('mismatch', '検証基準と異なるファイルあり');
    } else {
      setStatus('match', '登録済みファイルはすべて一致');
    }
  } catch (cause) {
    setStatus('error', '検証不能');
    error.textContent = [cause.message, cause.cause?.message].filter(Boolean).join(' ');
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
}

button.addEventListener('click', check);
void check();
