export async function loadVerifier() {
  let timer;
  try {
    const [sdk, verifier] = await Promise.race([
      Promise.all([import('./vendor/bundle.web.js'), import('./verification.mjs')]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('8秒でタイムアウトしました。')), 8_000);
      }),
    ]);
    return { ...sdk, ...verifier };
  } catch (cause) {
    throw new Error('検証モジュールを読み込めません。拡張機能を再読み込みしてください。', { cause });
  } finally {
    clearTimeout(timer);
  }
}
