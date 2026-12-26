/**
 * appdetails メタデータのキャッシュ判定（純粋ロジック）。
 *
 * キャッシュ形式:
 *   { version: 1, entries: {
 *       [appid]: { fetchedAt: ISO, metadata: {...} }   // 成功
 *              | { failedAt: ISO }                     // 失敗（一定時間後に再試行）
 *   } }
 *
 * 成功分は再取得しない。失敗分は retryAfterMs 経過後に再試行できる。
 */

export const METADATA_RETRY_AFTER_MS = 60 * 60 * 1000; // 1時間

export function emptyMetadataCache() {
  return { version: 1, entries: {} };
}

function entriesOf(cache) {
  if (!cache || typeof cache !== "object") return {};
  if (!cache.entries || typeof cache.entries !== "object") cache.entries = {};
  return cache.entries;
}

export function getCachedMetadata(cache, appid) {
  return entriesOf(cache)[appid]?.metadata ?? null;
}

/** この appid を今取得すべきか（未取得、または失敗から時間が経った） */
export function shouldFetchMetadata(
  cache,
  appid,
  now = Date.now(),
  retryAfterMs = METADATA_RETRY_AFTER_MS,
) {
  const entry = entriesOf(cache)[appid];
  if (!entry) return true;
  if (entry.metadata) return false;
  if (entry.failedAt) {
    const failedMs = Date.parse(entry.failedAt);
    return !Number.isFinite(failedMs) || now - failedMs >= retryAfterMs;
  }
  return true;
}

/** appids のうち今取得すべきものだけを返す（重複除去・順序維持） */
export function appidsToFetch(cache, appids, now = Date.now()) {
  return [...new Set(appids)].filter((appid) =>
    shouldFetchMetadata(cache, appid, now),
  );
}

export function recordMetadataSuccess(cache, appid, metadata, now = Date.now()) {
  entriesOf(cache)[appid] = {
    fetchedAt: new Date(now).toISOString(),
    metadata,
  };
  return cache;
}

export function recordMetadataFailure(cache, appid, now = Date.now()) {
  const entries = entriesOf(cache);
  // 成功済みを失敗で上書きしない
  if (entries[appid]?.metadata) return cache;
  entries[appid] = { failedAt: new Date(now).toISOString() };
  return cache;
}

/** mergeSteamGames の metadataByAppId に渡せる形へ */
export function metadataByAppId(cache) {
  const result = {};
  for (const [appid, entry] of Object.entries(entriesOf(cache))) {
    if (entry?.metadata) result[appid] = entry.metadata;
  }
  return result;
}
