import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSteamGames } from "../src/core/merge.js";

const owned = [
  { appid: 730, name: "Counter-Strike 2", playtimeMinutes: 100, lastPlayedAt: "2025-01-01T00:00:00.000Z" },
  { appid: 570, name: "Dota 2", playtimeMinutes: 0, lastPlayedAt: null },
];
const installed = [
  { appid: 730, name: "Counter-Strike 2", installdir: "CS2", installPath: "C:\\Steam\\steamapps\\common\\CS2", libraryPath: "C:\\Steam" },
  // 所有リストに無いインストール済み（家族共有など）
  { appid: 440, name: "Team Fortress 2", installdir: "TF2", installPath: "C:\\Steam\\steamapps\\common\\TF2", libraryPath: "C:\\Steam" },
];

test("mergeSteamGames: appid で統合し installed フラグを付ける", () => {
  const merged = mergeSteamGames({ owned, installed });
  assert.equal(merged.length, 3);

  const cs2 = merged.find((g) => g.appid === 730);
  assert.equal(cs2.id, "steam:730");
  assert.equal(cs2.source, "steam");
  assert.equal(cs2.owned, true);
  assert.equal(cs2.installed, true);
  assert.equal(cs2.installDir, "CS2");
  assert.equal(cs2.playtimeMinutes, 100);

  const dota = merged.find((g) => g.appid === 570);
  assert.equal(dota.installed, false);
  assert.equal(dota.installPath, null);
});

test("mergeSteamGames: 所有に無いインストール済みも残す", () => {
  const merged = mergeSteamGames({ owned, installed });
  const tf2 = merged[merged.length - 1];
  assert.equal(tf2.appid, 440);
  assert.equal(tf2.owned, false);
  assert.equal(tf2.installed, true);
});

test("mergeSteamGames: メタデータを重ね、無くてもカバーURLは組み立てる", () => {
  const metadataByAppId = {
    730: {
      name: "Counter-Strike 2",
      description: "説明",
      genres: ["アクション"],
      coverUrl: "https://example.com/cover.jpg",
      releaseDate: "2023年9月27日",
    },
  };
  const merged = mergeSteamGames({ owned, installed, metadataByAppId });
  const cs2 = merged.find((g) => g.appid === 730);
  assert.equal(cs2.description, "説明");
  assert.deepEqual(cs2.genres, ["アクション"]);
  assert.equal(cs2.metadataLoaded, true);

  const dota = merged.find((g) => g.appid === 570);
  assert.equal(dota.metadataLoaded, false);
  assert.match(dota.coverUrl, /\/apps\/570\/library_600x900_2x\.jpg$/);
  // メタデータ未取得でも代替画像（ヒーロー/ヘッダー/カプセル）が候補に入る
  assert.match(dota.heroUrl, /\/apps\/570\/library_hero\.jpg$/);
  assert.match(dota.headerUrl, /\/apps\/570\/header\.jpg$/);
  assert.match(dota.capsuleUrl, /\/apps\/570\/capsule_616x353\.jpg$/);
});

test("mergeSteamGames: 空入力でも落ちない", () => {
  assert.deepEqual(mergeSteamGames(), []);
  assert.deepEqual(mergeSteamGames({ owned: [], installed: [] }), []);
});
