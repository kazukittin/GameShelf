/**
 * ローカルゲームのカバー画像キャッシュ判定（純関数）。
 *
 * メタデータ確定済み（要確認でない）ローカルゲームの coverUrl を
 * userData/covers/ にキャッシュするかどうかを決める。
 * 実際のダウンロード・ファイル存在確認は main 側が行う。
 */

export const COVER_RETRY_INTERVAL_MS = 60 * 60 * 1000;

/** キャッシュファイル名のベース（拡張子なし）。record.id を安全な文字列にする */
export function coverCacheBaseName(id) {
  const base = String(id ?? "").replace(/[^a-zA-Z0-9_-]/g, "_");
  return base || "cover";
}

function isHttpUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * メタデータ coverUrl のキャッシュ状態を返す。
 *
 * @param {object} record ローカルゲームレコード
 * @param {object} [options]
 * @param {number} [options.now] 現在時刻（ms）
 * @param {boolean} [options.force] 情報再取得（再ダウンロードする）
 * @param {boolean} [options.cacheExists] coverCachePath のファイルが実在するか
 * @returns {"none"|"cached"|"fetch"|"wait"}
 *   none: 対象外（要確認・coverUrlなし等）/ cached: キャッシュ済み /
 *   fetch: 取得すべき / wait: 失敗直後で再試行待ち
 */
export function metadataCoverCacheState(
  record,
  { now = Date.now(), force = false, cacheExists = true } = {},
) {
  if (!record || record.needsCheck) return "none";
  const coverUrl = record.metadata?.coverUrl;
  if (!isHttpUrl(coverUrl)) return "none";
  if (
    !force &&
    record.coverCachePath &&
    cacheExists &&
    record.coverSourceUrl === coverUrl
  ) {
    return "cached";
  }
  if (
    !force &&
    record.coverFailedAt &&
    record.coverFailedSourceUrl === coverUrl &&
    now - Date.parse(record.coverFailedAt) < COVER_RETRY_INTERVAL_MS
  ) {
    return "wait";
  }
  return "fetch";
}

/**
 * 独自ランチャーカバーのキャッシュ状態を返す。
 *
 * カタログに coverUrl（直接指定）がある場合は、それが記録済み
 * coverSourceUrl と一致するときだけキャッシュ済みとみなす。不一致なら
 * キャッシュファイルがあっても再取得対象にする（カバー差し替え用）。
 * coverUrl 未指定のタイトルは従来どおり、キャッシュが実在すれば済み。
 *
 * @param {object} record ローカルゲームレコード
 * @param {object} entry カタログエントリ
 * @param {object} [options]
 * @param {number} [options.now] 現在時刻（ms）
 * @param {boolean} [options.force] 情報再取得（再ダウンロードする）
 * @param {boolean} [options.cacheExists] coverCachePath のファイルが実在するか
 * @returns {"cached"|"fetch"|"wait"}
 */
export function launcherCoverCacheState(
  record,
  entry,
  { now = Date.now(), force = false, cacheExists = true } = {},
) {
  const directUrl = isHttpUrl(entry?.coverUrl) ? entry.coverUrl : null;
  if (
    !force &&
    record?.coverCachePath &&
    cacheExists &&
    (!directUrl || record.coverSourceUrl === directUrl)
  ) {
    return "cached";
  }
  // 失敗直後は再試行待ち。ただし取得元が変わった場合（旧 og:image の
  // 失敗記録など）は新しい取得元ですぐ試す
  const failedSource = directUrl ?? entry?.officialUrl ?? null;
  if (
    !force &&
    record?.coverFailedAt &&
    (record.coverFailedSourceUrl === failedSource ||
      // 取得元未記録の旧レコードは従来どおり再試行待ちにする
      (!directUrl && !record.coverFailedSourceUrl)) &&
    now - Date.parse(record.coverFailedAt) < COVER_RETRY_INTERVAL_MS
  ) {
    return "wait";
  }
  return "fetch";
}
