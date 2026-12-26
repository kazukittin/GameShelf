import { test } from "node:test";
import assert from "node:assert/strict";
import {
  coverCacheBaseName,
  metadataCoverCacheState,
  launcherCoverCacheState,
  COVER_RETRY_INTERVAL_MS,
} from "../src/core/coverCache.js";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const base = {
  id: "local:abc123",
  needsCheck: false,
  metadata: { coverUrl: "https://img.dlsite.jp/cover.jpg" },
};

test("coverCacheBaseName は id をファイル名に使える形にする", () => {
  assert.equal(coverCacheBaseName("local:abc123"), "local_abc123");
  assert.equal(coverCacheBaseName(""), "cover");
  assert.equal(coverCacheBaseName(null), "cover");
});

test("確定メタデータの coverUrl が未キャッシュなら fetch", () => {
  assert.equal(metadataCoverCacheState(base, { now: NOW }), "fetch");
});

test("要確認・coverUrlなし・非httpは対象外", () => {
  assert.equal(
    metadataCoverCacheState({ ...base, needsCheck: true }, { now: NOW }),
    "none",
  );
  assert.equal(
    metadataCoverCacheState({ ...base, metadata: {} }, { now: NOW }),
    "none",
  );
  assert.equal(
    metadataCoverCacheState(
      { ...base, metadata: { coverUrl: "file:///x.jpg" } },
      { now: NOW },
    ),
    "none",
  );
  assert.equal(metadataCoverCacheState(null, { now: NOW }), "none");
});

test("同じ coverUrl のキャッシュが実在すれば cached、force では fetch", () => {
  const record = {
    ...base,
    coverCachePath: "/covers/local_abc123.jpg",
    coverSourceUrl: base.metadata.coverUrl,
  };
  assert.equal(metadataCoverCacheState(record, { now: NOW }), "cached");
  assert.equal(
    metadataCoverCacheState(record, { now: NOW, force: true }),
    "fetch",
  );
  assert.equal(
    metadataCoverCacheState(record, { now: NOW, cacheExists: false }),
    "fetch",
  );
});

test("メタデータが変わって coverUrl が変われば再取得する", () => {
  const record = {
    ...base,
    coverCachePath: "/covers/local_abc123.jpg",
    coverSourceUrl: "https://example.com/old.jpg",
  };
  assert.equal(metadataCoverCacheState(record, { now: NOW }), "fetch");
});

test("取得失敗から1時間は wait、過ぎれば fetch、URLが変われば即 fetch", () => {
  const record = {
    ...base,
    coverFailedAt: new Date(NOW - 1000).toISOString(),
    coverFailedSourceUrl: base.metadata.coverUrl,
  };
  assert.equal(metadataCoverCacheState(record, { now: NOW }), "wait");
  assert.equal(
    metadataCoverCacheState(record, {
      now: NOW + COVER_RETRY_INTERVAL_MS,
    }),
    "fetch",
  );
  assert.equal(
    metadataCoverCacheState(
      { ...record, coverFailedSourceUrl: "https://example.com/old.jpg" },
      { now: NOW },
    ),
    "fetch",
  );
  assert.equal(
    metadataCoverCacheState(record, { now: NOW, force: true }),
    "fetch",
  );
});

const launcherEntry = {
  id: "nikke",
  officialUrl: "https://nikke-jp.com/",
  coverUrl: "https://cdn.example.com/keyvisual.jpg",
};
const launcherRecord = {
  id: "local:nikke",
  coverCachePath: "/covers/nikke.jpg",
  coverSourceUrl: "https://nikke-jp.com/assets/og-download.jpg",
};

test("ランチャーカバー: coverUrl と取得元が違えばキャッシュがあっても再取得", () => {
  assert.equal(
    launcherCoverCacheState(launcherRecord, launcherEntry, { now: NOW }),
    "fetch",
  );
  // 取得元が一致すればキャッシュ済み、force では再取得
  const upToDate = {
    ...launcherRecord,
    coverSourceUrl: launcherEntry.coverUrl,
  };
  assert.equal(
    launcherCoverCacheState(upToDate, launcherEntry, { now: NOW }),
    "cached",
  );
  assert.equal(
    launcherCoverCacheState(upToDate, launcherEntry, { now: NOW, force: true }),
    "fetch",
  );
  assert.equal(
    launcherCoverCacheState(upToDate, launcherEntry, {
      now: NOW,
      cacheExists: false,
    }),
    "fetch",
  );
});

test("ランチャーカバー: coverUrl 未指定は従来どおりキャッシュ実在で済み", () => {
  const entry = { id: "blue-archive", officialUrl: "https://e.com/" };
  assert.equal(
    launcherCoverCacheState(launcherRecord, entry, { now: NOW }),
    "cached",
  );
  assert.equal(
    launcherCoverCacheState({ id: "local:x" }, entry, { now: NOW }),
    "fetch",
  );
});

test("ランチャーカバー: 失敗直後は wait、取得元が変われば即 fetch", () => {
  const failed = {
    ...launcherRecord,
    coverFailedAt: new Date(NOW - 1000).toISOString(),
    coverFailedSourceUrl: launcherEntry.coverUrl,
  };
  assert.equal(
    launcherCoverCacheState(failed, launcherEntry, { now: NOW }),
    "wait",
  );
  assert.equal(
    launcherCoverCacheState(failed, launcherEntry, {
      now: NOW + COVER_RETRY_INTERVAL_MS,
    }),
    "fetch",
  );
  // 旧 og:image 取得の失敗記録は、新しい直接指定ですぐ試す
  const oldFailure = {
    ...failed,
    coverFailedSourceUrl: launcherEntry.officialUrl,
  };
  assert.equal(
    launcherCoverCacheState(oldFailure, launcherEntry, { now: NOW }),
    "fetch",
  );
});
