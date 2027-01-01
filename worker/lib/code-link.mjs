// A project's code and task list can live on one of the person's own computers instead of on GitHub. Its address is then
// `fleet://<store>/<owner>/<name>.git`. Git never sees more than this computer's own console (`/git/<store>/...`), which
// passes everything on to that computer; so the address stays the same whichever way leads there.
const NAME = '[A-Za-z0-9._-]+';
const URL_RE = new RegExp(`^fleet://(${NAME})/(${NAME}/${NAME})\\.git$`);
let link = { port: 4310, stores: [] };

export const storeUrl = (id, repo) => `fleet://${id}/${repo}.git`;

export function parseStoreUrl(url) {
  const m = URL_RE.exec(String(url ?? ''));
  return m && !m[2].split('/').some(s => /^\.+$/.test(s)) ? { id: m[1], repo: m[2] } : null;
}

export function useStores(stores, port = null) {
  link = { port: port ?? link.port, stores: (stores ?? []).filter(s => s?.id && s.key) };
}

export const storeName = id => link.stores.find(s => s.id === id)?.name || '那台电脑';

// Where a project's code really is, in words.
export const placeName = url => (parseStoreUrl(url) ? storeName(parseStoreUrl(url).id) : 'GitHub');

// What every git command on this computer needs to reach such a project. The key goes along in the environment: neither the
// command line nor the project's own settings show it, so an AI working in the project cannot push past the checks.
export function storeGitEnv() {
  if (!link.stores.length) return {};
  const base = `http://127.0.0.1:${link.port}/git/`;
  const cfg = [
    [`url.${base}.insteadOf`, 'fleet://'],
    [`http.${base}.proxy`, ''],
    [`credential.${base}.helper`, ''],
    ...link.stores.map(s => [`http.${base}${s.id}/.extraHeader`, `Authorization: Bearer ${s.key}`]),
  ];
  const env = { GIT_CONFIG_COUNT: String(cfg.length) };
  cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  // Git LFS has its own idea of proxies.
  const skip = [process.env.NO_PROXY || process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
  return { ...env, NO_PROXY: skip, no_proxy: skip };
}
