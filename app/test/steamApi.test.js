import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildOwnedGamesUrl,
  normalizeOwnedGames,
  fetchOwnedGames,
  SteamApiError,
} from "../src/core/steamApi.js";

const DUMMY_KEY = "DUMMYKEY0000000000000000000000";
const DUMMY_ID = "76561198000000000";

test("buildOwnedGamesUrl: 必須パラメータを含む", () => {
  const url = new URL(buildOwnedGamesUrl({ apiKey: DUMMY_KEY, steamId: DUMMY_ID }));
  assert.equal(url.hostname, "api.steampowered.com");
  assert.equal(url.pathname, "/IPlayerService/GetOwnedGames/v1/");
  assert.equal(url.searchParams.get("key"), DUMMY_KEY);
  assert.equal(url.searchParams.get("steamid"), DUMMY_ID);
  assert.equal(url.searchParams.get("include_appinfo"), "1");
  assert.equal(url.searchParams.get("include_played_free_games"), "1");
});

test("buildOwnedGamesUrl: キー無し・ID形式不正は invalid-argument", () => {
  for (const params of [
    { apiKey: "", steamId: DUMMY_ID },
    { apiKey: DUMMY_KEY, steamId: "abc" },
    {},
  ]) {
    assert.throws(
      () => buildOwnedGamesUrl(params),
      (err) => err instanceof SteamApiError && err.code === "invalid-argument",
    );
  }
});

test("normalizeOwnedGames: プレイ時間・最終起動・アイコンを正規化", () => {
  const { gameCount, games } = normalizeOwnedGames({
    response: {
      game_count: 2,
      games: [
        {
          appid: 730,
          name: "Counter-Strike 2",
          playtime_forever: 1234,
          playtime_2weeks: 56,
          rtime_last_played: 1735689600,
          img_icon_url: "abc123",
          has_community_visible_stats: true,
        },
        { appid: 570, name: "Dota 2", playtime_forever: 0 },
      ],
    },
  });
  assert.equal(gameCount, 2);
  assert.equal(games[0].playtimeMinutes, 1234);
  assert.equal(games[0].lastPlayedAt, "2025-01-01T00:00:00.000Z");
  assert.match(games[0].iconUrl, /\/apps\/730\/abc123\.jpg$/);
  assert.equal(games[1].lastPlayedAt, null);
  assert.equal(games[1].iconUrl, null);
});

test("normalizeOwnedGames: 非公開（games無し）は private-or-empty", () => {
  assert.throws(
    () => normalizeOwnedGames({ response: {} }),
    (err) => err.code === "private-or-empty",
  );
  assert.throws(
    () => normalizeOwnedGames({}),
    (err) => err.code === "invalid-response",
  );
});

function fakeFetch(response) {
  return async () => response;
}
const jsonResponse = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});

test("fetchOwnedGames: 正常系", async () => {
  const result = await fetchOwnedGames({
    apiKey: DUMMY_KEY,
    steamId: DUMMY_ID,
    fetchImpl: fakeFetch(
      jsonResponse(200, {
        response: { game_count: 1, games: [{ appid: 440, name: "TF2" }] },
      }),
    ),
  });
  assert.equal(result.games[0].appid, 440);
});

test("fetchOwnedGames: 401 は unauthorized、キー文字列を漏らさない", async () => {
  await assert.rejects(
    fetchOwnedGames({
      apiKey: DUMMY_KEY,
      steamId: DUMMY_ID,
      fetchImpl: fakeFetch(jsonResponse(401, {})),
    }),
    (err) =>
      err.code === "unauthorized" &&
      err.status === 401 &&
      !err.message.includes(DUMMY_KEY),
  );
});

test("fetchOwnedGames: ネットワークエラーと HTTP エラーを区別", async () => {
  await assert.rejects(
    fetchOwnedGames({
      apiKey: DUMMY_KEY,
      steamId: DUMMY_ID,
      fetchImpl: async () => {
        throw new Error("socket hang up");
      },
    }),
    (err) => err.code === "network-error",
  );
  await assert.rejects(
    fetchOwnedGames({
      apiKey: DUMMY_KEY,
      steamId: DUMMY_ID,
      fetchImpl: fakeFetch(jsonResponse(500, {})),
    }),
    (err) => err.code === "http-error" && err.status === 500,
  );
});
