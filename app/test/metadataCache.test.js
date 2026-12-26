import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptyMetadataCache,
  shouldFetchMetadata,
  appidsToFetch,
  recordMetadataSuccess,
  recordMetadataFailure,
  getCachedMetadata,
  metadataByAppId,
  METADATA_RETRY_AFTER_MS,
} from "../src/core/metadataCache.js";

const NOW = Date.parse("2026-12-15T12:00:00Z");

test("未取得は取得対象、成功済みは再取得しない", () => {
  const cache = emptyMetadataCache();
  assert.equal(shouldFetchMetadata(cache, 10, NOW), true);
  recordMetadataSuccess(cache, 10, { appid: 10, genres: ["RPG"] }, NOW);
  assert.equal(shouldFetchMetadata(cache, 10, NOW + 365 * 86400000), false);
  assert.deepEqual(getCachedMetadata(cache, 10), { appid: 10, genres: ["RPG"] });
});

test("失敗分は一定時間後に再試行できる", () => {
  const cache = emptyMetadataCache();
  recordMetadataFailure(cache, 20, NOW);
  assert.equal(shouldFetchMetadata(cache, 20, NOW + 1000), false);
  assert.equal(
    shouldFetchMetadata(cache, 20, NOW + METADATA_RETRY_AFTER_MS),
    true,
  );
  assert.equal(getCachedMetadata(cache, 20), null);
});

test("成功済みを失敗で上書きしない", () => {
  const cache = emptyMetadataCache();
  recordMetadataSuccess(cache, 30, { appid: 30 }, NOW);
  recordMetadataFailure(cache, 30, NOW + 1000);
  assert.deepEqual(getCachedMetadata(cache, 30), { appid: 30 });
});

test("appidsToFetch: 重複除去と対象の絞り込み", () => {
  const cache = emptyMetadataCache();
  recordMetadataSuccess(cache, 1, { appid: 1 }, NOW);
  recordMetadataFailure(cache, 2, NOW);
  assert.deepEqual(appidsToFetch(cache, [1, 2, 3, 3, 4], NOW), [3, 4]);
});

test("metadataByAppId: 成功分だけを merge 用に返す", () => {
  const cache = emptyMetadataCache();
  recordMetadataSuccess(cache, 1, { appid: 1, description: "a" }, NOW);
  recordMetadataFailure(cache, 2, NOW);
  assert.deepEqual(metadataByAppId(cache), {
    1: { appid: 1, description: "a" },
  });
});
