import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAppDetailsUrl,
  coverUrlForAppId,
  normalizeAppDetails,
  fetchAppMetadata,
  fetchMetadataBatch,
} from "../src/core/steamMetadata.js";

const payload = {
  730: {
    success: true,
    data: {
      name: "Counter-Strike 2",
      type: "game",
      short_description: "説明文です。",
      genres: [{ id: "1", description: "アクション" }],
      categories: [{ id: 2, description: "マルチプレイヤー" }],
      developers: ["Valve"],
      publishers: ["Valve"],
      release_date: { coming_soon: false, date: "2023年9月27日" },
      header_image: "https://example.com/header.jpg",
      capsule_image: "https://example.com/capsule.jpg",
      is_free: true,
    },
  },
};

test("buildAppDetailsUrl: cc=jp / l=japanese", () => {
  const url = new URL(buildAppDetailsUrl(730));
  assert.equal(url.searchParams.get("appids"), "730");
  assert.equal(url.searchParams.get("cc"), "jp");
  assert.equal(url.searchParams.get("l"), "japanese");
  assert.throws(() => buildAppDetailsUrl(0), TypeError);
});

test("normalizeAppDetails: 説明・ジャンル・カバーを正規化", () => {
  const meta = normalizeAppDetails(730, payload);
  assert.equal(meta.description, "説明文です。");
  assert.deepEqual(meta.genres, ["アクション"]);
  assert.equal(meta.coverUrl, coverUrlForAppId(730));
  assert.match(meta.coverUrl, /library_600x900_2x\.jpg$/);
  assert.equal(meta.releaseDate, "2023年9月27日");
});

test("normalizeAppDetails: success=false は null", () => {
  assert.equal(normalizeAppDetails(999, { 999: { success: false } }), null);
  assert.equal(normalizeAppDetails(999, {}), null);
});

test("fetchAppMetadata: 失敗時は例外でなく null", async () => {
  const httpError = async () => ({ ok: false, status: 429, json: async () => ({}) });
  assert.equal(await fetchAppMetadata(730, { fetchImpl: httpError }), null);

  const networkError = async () => {
    throw new Error("offline");
  };
  assert.equal(await fetchAppMetadata(730, { fetchImpl: networkError }), null);
});

test("fetchMetadataBatch: 逐次取得し失敗分は結果に含めない", async () => {
  const fetchImpl = async (url) => {
    const appid = new URL(url).searchParams.get("appids");
    if (appid === "730") return { ok: true, status: 200, json: async () => payload };
    return { ok: true, status: 200, json: async () => ({ [appid]: { success: false } }) };
  };
  const sleeps = [];
  const result = await fetchMetadataBatch([730, 999, 730], {
    fetchImpl,
    delayMs: 10,
    sleepImpl: async (ms) => sleeps.push(ms),
  });
  assert.deepEqual(Object.keys(result), ["730"]);
  assert.equal(sleeps.length, 1); // 重複除去後の2件の間だけ待つ
});
