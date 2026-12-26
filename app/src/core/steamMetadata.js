/**
 * Steam ストアの appdetails から説明・ジャンル・カバー等を取得する。
 *
 * 非公式エンドポイントのため、失敗しても全体を止めない:
 * fetchAppMetadata は失敗時に null を返す（例外を投げない）。
 * レート制限があるので、大量取得は呼び出し側で間隔を空けること
 * （fetchMetadataBatch は逐次＋遅延で取得する）。
 */

function validateAppid(appid) {
  if (!Number.isInteger(appid) || appid <= 0) {
    throw new TypeError(`appid must be a positive integer, got: ${appid}`);
  }
}

/** ライブラリ用カバー（縦長 600x900）の CDN URL */
export function coverUrlForAppId(appid) {
  validateAppid(appid);
  return `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900_2x.jpg`;
}

/** ライブラリ用ヒーロー画像の CDN URL */
export function heroUrlForAppId(appid) {
  validateAppid(appid);
  return `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_hero.jpg`;
}

/** ストア用ヘッダー画像（460x215）の CDN URL。縦カバーが無いゲームの代替 */
export function headerUrlForAppId(appid) {
  validateAppid(appid);
  return `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`;
}

/** ストア用カプセル画像（616x353）の CDN URL。縦カバーが無いゲームの代替 */
export function capsuleUrlForAppId(appid) {
  validateAppid(appid);
  return `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/capsule_616x353.jpg`;
}

/**
 * appdetails の URL を構築する（日本語・日本リージョン）。
 * @param {number} appid
 * @returns {string}
 */
export function buildAppDetailsUrl(appid) {
  validateAppid(appid);
  const url = new URL("https://store.steampowered.com/api/appdetails");
  url.searchParams.set("appids", String(appid));
  url.searchParams.set("cc", "jp");
  url.searchParams.set("l", "japanese");
  return url.toString();
}

/**
 * appdetails レスポンスを正規化する（純粋関数）。
 * @param {number} appid
 * @param {any} payload
 * @returns {object|null} success:false や形式不正なら null
 */
export function normalizeAppDetails(appid, payload) {
  validateAppid(appid);
  const entry = payload?.[String(appid)];
  if (!entry?.success || !entry.data) return null;
  const data = entry.data;
  return {
    appid,
    name: data.name ?? "",
    type: data.type ?? null,
    description: data.short_description ?? "",
    genres: Array.isArray(data.genres)
      ? data.genres.map((g) => g.description).filter(Boolean)
      : [],
    categories: Array.isArray(data.categories)
      ? data.categories.map((c) => c.description).filter(Boolean)
      : [],
    developers: data.developers ?? [],
    publishers: data.publishers ?? [],
    releaseDate: data.release_date?.date || null,
    comingSoon: Boolean(data.release_date?.coming_soon),
    coverUrl: coverUrlForAppId(appid),
    heroUrl: heroUrlForAppId(appid),
    headerUrl: data.header_image ?? null,
    capsuleUrl: data.capsule_image ?? null,
    isFree: Boolean(data.is_free),
  };
}

/**
 * 1件分のメタデータを取得する。失敗時は null（例外を投げない）。
 *
 * @param {number} appid
 * @param {{fetchImpl?: Function}} [options]
 * @returns {Promise<object|null>}
 */
export async function fetchAppMetadata(appid, { fetchImpl } = {}) {
  validateAppid(appid);
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") return null;
  try {
    const res = await doFetch(buildAppDetailsUrl(appid), {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    return normalizeAppDetails(appid, await res.json());
  } catch {
    return null;
  }
}

/**
 * 複数件を逐次取得する。レート制限対策として件ごとに遅延を入れる。
 * 失敗した appid は結果に含まれない。
 *
 * @param {number[]} appids
 * @param {object} [options]
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.delayMs] 件ごとの待ち時間（既定 300ms）
 * @param {Function} [options.sleepImpl] テスト用の差し替え
 * @param {(done:number,total:number,appid:number,metadata:object|null)=>void} [options.onProgress]
 *   1件終わるごとに呼ばれる。metadata は失敗時 null（逐次反映・キャッシュ用）
 * @returns {Promise<Record<number, object>>} appid -> メタデータ
 */
export async function fetchMetadataBatch(appids, options = {}) {
  const {
    fetchImpl,
    delayMs = 300,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    onProgress,
  } = options;
  const result = {};
  const unique = [...new Set(appids)];
  for (let i = 0; i < unique.length; i += 1) {
    const appid = unique[i];
    const metadata = await fetchAppMetadata(appid, { fetchImpl });
    if (metadata) result[appid] = metadata;
    onProgress?.(i + 1, unique.length, appid, metadata);
    if (i < unique.length - 1 && delayMs > 0) await sleepImpl(delayMs);
  }
  return result;
}
