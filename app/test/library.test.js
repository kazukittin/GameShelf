import { test } from "node:test";
import assert from "node:assert/strict";

// library.js は classic script 形式（globalThis 公開）。副作用 import で読む。
await import("../src/core/library.js");
const Lib = globalThis.GameShelfLibrary;

function game(overrides = {}) {
  return Lib.annotateGame(
    {
      id: "steam:1",
      source: "steam",
      appid: 1,
      name: "Game",
      installed: true,
      playtimeMinutes: 0,
      lastPlayedAt: null,
      genres: [],
      releaseDate: null,
      addedAt: null,
      ...overrides,
    },
    overrides._user,
  );
}

test("deriveStatus: 明示設定が最優先、未設定ならプレイ時間で推定", () => {
  assert.equal(Lib.deriveStatus({ playtimeMinutes: 100 }, { status: "cleared" }), "cleared");
  assert.equal(Lib.deriveStatus({ playtimeMinutes: 100 }, null), "playing");
  assert.equal(Lib.deriveStatus({ playtimeMinutes: 0, lastPlayedAt: "2026-01-01" }, null), "playing");
  assert.equal(Lib.deriveStatus({ playtimeMinutes: 0 }, {}), "unplayed");
  assert.equal(Lib.deriveStatus({ playtimeMinutes: 0 }, { status: "bogus" }), "unplayed");
});

test("statusOnLaunch: 未プレイだけプレイ中へ", () => {
  assert.equal(Lib.statusOnLaunch("unplayed"), "playing");
  assert.equal(Lib.statusOnLaunch("cleared"), "cleared");
  assert.equal(Lib.statusOnLaunch("paused"), "paused");
});

test("filterGames: 入手元・インストール・状態・ジャンルAND・検索の組み合わせ", () => {
  const games = [
    game({ id: "steam:1", appid: 1, name: "Alpha", genres: ["RPG", "物語"], playtimeMinutes: 60 }),
    game({ id: "steam:2", appid: 2, name: "Beta", genres: ["RPG"], installed: false }),
    game({ id: "local:1", source: "local", appid: null, name: "Gamma", genres: ["物語"] }),
  ];
  assert.equal(Lib.filterGames(games, {}).length, 3);
  assert.deepEqual(
    Lib.filterGames(games, { source: ["steam"] }).map((g) => g.name),
    ["Alpha", "Beta"],
  );
  assert.deepEqual(
    Lib.filterGames(games, { installedOnly: true }).map((g) => g.name),
    ["Alpha", "Gamma"],
  );
  assert.deepEqual(
    Lib.filterGames(games, { status: ["playing"] }).map((g) => g.name),
    ["Alpha"],
  );
  // ジャンルは AND（両方持つものだけ）
  assert.deepEqual(
    Lib.filterGames(games, { genre: ["RPG", "物語"] }).map((g) => g.name),
    ["Alpha"],
  );
  assert.deepEqual(
    Lib.filterGames(games, { query: "beta" }).map((g) => g.name),
    ["Beta"],
  );
  assert.deepEqual(
    Lib.filterGames(games, { query: "物語" }).map((g) => g.name),
    ["Alpha", "Gamma"],
  );
});

test("filterGames: checkOnly は要確認だけ", () => {
  const games = [
    game({ id: "local:1", source: "local", needsCheck: true }),
    game({ id: "steam:1" }),
  ];
  assert.equal(Lib.filterGames(games, { checkOnly: true }).length, 1);
});

test("sortGames: 6種の並び替えと同値の名前順", () => {
  const games = [
    game({
      id: "steam:1", appid: 1, name: "Bravo", playtimeMinutes: 120,
      lastPlayedAt: "2026-12-10T00:00:00Z", addedAt: "2026-12-01T00:00:00Z",
      releaseDate: "2020年5月1日",
    }),
    game({
      id: "steam:2", appid: 2, name: "Alpha", playtimeMinutes: 600,
      lastPlayedAt: "2026-12-14T00:00:00Z", addedAt: "2026-12-14T00:00:00Z",
      releaseDate: "2024年1月15日",
    }),
    game({ id: "steam:3", appid: 3, name: "Charlie" }),
  ];
  const names = (key) => Lib.sortGames(games, key).map((g) => g.name);
  assert.deepEqual(names("last"), ["Alpha", "Bravo", "Charlie"]);
  assert.deepEqual(names("playtime"), ["Alpha", "Bravo", "Charlie"]);
  assert.deepEqual(names("name"), ["Alpha", "Bravo", "Charlie"]);
  assert.deepEqual(names("added"), ["Alpha", "Bravo", "Charlie"]);
  assert.deepEqual(names("release"), ["Alpha", "Bravo", "Charlie"]);
  // 元配列は壊さない
  assert.equal(games[0].name, "Bravo");
});

test("sortGames daily: 未デイリーが先、完了が後、同グループ内は最終起動順", () => {
  const games = [
    { name: "DoneNew", dailyDone: true, lastMs: 400 },
    { name: "UndoneOld", dailyDone: false, lastMs: 100 },
    { name: "DoneOld", dailyDone: true, lastMs: 200 },
    { name: "UndoneNew", dailyDone: false, lastMs: 300 },
    { name: "UndoneNever", dailyDone: false, lastMs: 0 },
    { name: "DoneNever", dailyDone: true, lastMs: 0 },
  ];
  assert.deepEqual(
    Lib.sortGames(games, "daily").map((g) => g.name),
    ["UndoneNew", "UndoneOld", "UndoneNever", "DoneNew", "DoneOld", "DoneNever"],
  );
  assert.ok(Lib.SORT_KEYS.includes("daily"));
});

test("continueGames: インストール済み＋最終起動ありを新しい順に3件", () => {
  const games = [
    game({ id: "steam:1", appid: 1, name: "Old", lastPlayedAt: "2026-12-01T00:00:00Z" }),
    game({ id: "steam:2", appid: 2, name: "New", lastPlayedAt: "2026-12-14T00:00:00Z" }),
    game({ id: "steam:3", appid: 3, name: "NotInstalled", installed: false, lastPlayedAt: "2026-12-15T00:00:00Z" }),
    game({ id: "steam:4", appid: 4, name: "Never" }),
    game({
      id: "steam:5", appid: 5, name: "LaunchedHere",
      _user: { lastLaunchedAt: "2026-12-15T10:00:00Z" },
    }),
  ];
  assert.deepEqual(
    Lib.continueGames(games, 3).map((g) => g.name),
    ["LaunchedHere", "New", "Old"],
  );
});

test("parseReleaseDate: 日本語・英語・年のみ・不正", () => {
  assert.equal(Lib.releaseYear("2024年1月15日"), 2024);
  assert.equal(Lib.releaseYear("15 Jan, 2024"), 2024);
  assert.equal(Lib.releaseYear("2023"), 2023);
  assert.equal(Lib.releaseYear("近日公開"), null);
  assert.equal(Lib.releaseYear(null), null);
  assert.ok(Lib.parseReleaseDate("2024年6月1日") > Lib.parseReleaseDate("2024年1月1日"));
});

test("formatPlaytime / formatLastPlayed", () => {
  assert.equal(Lib.formatPlaytime(0), "未プレイ");
  assert.equal(Lib.formatPlaytime(45), "45分");
  assert.equal(Lib.formatPlaytime(1110), "18.5時間");
  assert.equal(Lib.formatPlaytime(2520), "42時間");

  const now = new Date(2026, 11, 15, 12, 0).getTime();
  assert.equal(Lib.formatLastPlayed(0, now), "—");
  assert.equal(Lib.formatLastPlayed(new Date(2026, 11, 15, 9, 12).getTime(), now), "今日 09:12");
  assert.equal(Lib.formatLastPlayed(new Date(2026, 11, 14, 22, 40).getTime(), now), "昨日 22:40");
  assert.equal(Lib.formatLastPlayed(new Date(2026, 11, 12, 10, 0).getTime(), now), "3日前");
});

test("allGenres: 件数の多い順", () => {
  const games = [
    game({ genres: ["RPG", "物語"] }),
    game({ id: "steam:2", genres: ["RPG"] }),
    game({ id: "steam:3", genres: ["アクション"] }),
  ];
  assert.deepEqual(Lib.allGenres(games), ["RPG", "アクション", "物語"]);
});

test("hueForGame: 決定的で範囲内", () => {
  const hue = Lib.hueForGame({ appid: 12345 });
  assert.equal(hue, Lib.hueForGame({ appid: 12345 }));
  assert.ok(hue >= 0 && hue < 360);
});

test("hidden: 通常は除外、hiddenOnly で非表示だけ、件数も分離", () => {
  const games = [
    game({ id: "steam:1", name: "Visible", genres: ["RPG"] }),
    game({ id: "steam:2", name: "Hidden", genres: ["非表示ジャンル"], _user: { hidden: true } }),
  ];
  assert.deepEqual(Lib.filterGames(games, {}).map((g) => g.name), ["Visible"]);
  assert.deepEqual(
    Lib.filterGames(games, { hiddenOnly: true }).map((g) => g.name),
    ["Hidden"],
  );
  // 「すべて」棚: 非表示も含めて全件（他のフィルターは従来どおり効く）
  assert.deepEqual(
    Lib.filterGames(games, { includeHidden: true }).map((g) => g.name),
    ["Visible", "Hidden"],
  );
  assert.deepEqual(
    Lib.filterGames(games, { includeHidden: true, query: "hidden" }).map((g) => g.name),
    ["Hidden"],
  );
  const counts = Lib.countShelves(games);
  assert.equal(counts.total, 1);
  assert.equal(counts.all, 2);
  assert.equal(counts.hidden, 1);
  assert.deepEqual(Lib.allGenres(games), ["RPG"]);
  assert.deepEqual(Lib.continueGames(games, 3), []);
});

test("runAsAdmin: userEntry の設定が annotate に乗り、未設定は false", () => {
  const on = game({ id: "local:1", source: "local", _user: { runAsAdmin: true } });
  const off = game({ id: "local:2", source: "local" });
  assert.equal(on.runAsAdmin, true);
  assert.equal(off.runAsAdmin, false);
});

test("partitionLocalCandidates: RJ検出分は自動登録、残りは確認画面、重複RJは1件だけ", () => {
  const candidates = [
    { titleGuess: "A", rjCode: "RJ111111", alreadyRegistered: false },
    { titleGuess: "B", rjCode: null, alreadyRegistered: false },
    { titleGuess: "C", rjCode: "RJ222222", alreadyRegistered: true },
    { titleGuess: "D", rjCode: "RJ111111", alreadyRegistered: false },
  ];
  const { auto, manual, alreadyRegistered } =
    Lib.partitionLocalCandidates(candidates);
  assert.deepEqual(auto.map((c) => c.titleGuess), ["A"]);
  assert.deepEqual(manual.map((c) => c.titleGuess), ["B"]);
  assert.deepEqual(alreadyRegistered.map((c) => c.titleGuess), ["C", "D"]);
});

test("selectionForCandidate: 推奨exeとRJコードを含む", () => {
  const candidate = {
    titleGuess: "A",
    folderPath: "/dl/A",
    localImagePath: null,
    rjCode: "RJ111111",
    selectedExePath: null,
    recommendedExePath: "/dl/A/a.exe",
  };
  assert.deepEqual(Lib.selectionForCandidate(candidate), {
    exePath: "/dl/A/a.exe",
    titleGuess: "A",
    folderPath: "/dl/A",
    localImagePath: null,
    rjCode: "RJ111111",
  });
  assert.equal(
    Lib.selectionForCandidate(candidate, "/dl/A/other.exe").exePath,
    "/dl/A/other.exe",
  );
});

test("localDateKey / isDailyDone: 午前3時リセット、未設定・未来は未完了", () => {
  const now = new Date(2026, 11, 20, 23, 59); // 2026-12-20 ローカル
  assert.equal(Lib.localDateKey(now), "2026-12-20");
  // 0:00〜2:59 は前日のキー（リセットは午前3時）
  assert.equal(Lib.localDateKey(new Date(2027, 0, 5, 0, 1)), "2027-01-04");
  assert.equal(Lib.localDateKey(new Date(2027, 0, 5, 2, 59)), "2027-01-04");
  assert.equal(Lib.localDateKey(new Date(2027, 0, 5, 3, 0)), "2027-01-05");
  assert.equal(Lib.isDailyDone("2026-12-20", now), true);
  // 深夜0時を過ぎても午前3時までは完了のまま、3時で未完了に戻る
  assert.equal(Lib.isDailyDone("2026-12-20", new Date(2026, 11, 21, 2, 59)), true);
  assert.equal(Lib.isDailyDone("2026-12-20", new Date(2026, 11, 21, 3, 0)), false);
  assert.equal(Lib.isDailyDone("2026-12-19", now), false);
  assert.equal(Lib.isDailyDone("2026-12-21", now), false);
  assert.equal(Lib.isDailyDone(null, now), false);
  assert.equal(Lib.isDailyDone(undefined, now), false);
  assert.equal(Lib.isDailyDone("", now), false);
  assert.equal(Lib.isDailyDone(20261220, now), false);
});

test("dailyDone: userEntry の完了日が annotate に乗り、今日以外は false", () => {
  const now = new Date(2026, 11, 20, 12, 0);
  const done = Lib.annotateGame(
    { id: "steam:1", source: "steam", name: "A", genres: [] },
    { dailyDoneDate: "2026-12-20" },
    now,
  );
  assert.equal(done.dailyDone, true);
  assert.equal(done.dailyDoneDate, "2026-12-20");
  const yesterday = Lib.annotateGame(
    { id: "local:1", source: "local", name: "B", genres: [] },
    { dailyDoneDate: "2026-12-19" },
    now,
  );
  assert.equal(yesterday.dailyDone, false);
  const unset = game({ id: "local:2", source: "local" });
  assert.equal(unset.dailyDone, false);
  assert.equal(unset.dailyDoneDate, null);
});

test("guideUrlForGame: wikiUrl優先、カタログ品で無ければ非表示、それ以外は検索", () => {
  assert.equal(
    Lib.guideUrlForGame({ name: "ブルーアーカイブ", launcherId: "blue-archive", wikiUrl: "https://appmedia.jp/blue_archive" }),
    "https://appmedia.jp/blue_archive",
  );
  // XXMI Launcher のように攻略サイトが無いカタログ品はボタン自体を出さない
  assert.equal(
    Lib.guideUrlForGame({ name: "XXMI Launcher", launcherId: "xxmi-launcher", wikiUrl: null }),
    null,
  );
  assert.equal(
    Lib.guideUrlForGame({ name: "Some Game", source: "steam" }),
    "https://www.google.com/search?q=" + encodeURIComponent("Some Game 攻略 game8"),
  );
  assert.equal(
    Lib.guideUrlForGame({ name: "ローカルゲーム", source: "local", launcherId: null, wikiUrl: null }),
    "https://www.google.com/search?q=" + encodeURIComponent("ローカルゲーム 攻略 game8"),
  );
  assert.equal(Lib.guideUrlForGame({ name: "  ", source: "steam" }), null);
  assert.equal(Lib.guideUrlForGame(null), null);
});

test("guideUrlForGame: P5XはGameWithへ（appid優先・タイトル完全一致、他は従来通り）", () => {
  const gamewith = "https://gamewith.jp/p5x/";
  // appid 一致（タイトルが何でも最優先で効く）
  assert.equal(
    Lib.guideUrlForGame({ name: "Persona5: The Phantom X", source: "steam", appid: 3061570 }),
    gamewith,
  );
  assert.equal(
    Lib.guideUrlForGame({ name: "Some Other Name", source: "steam", appid: "3061570" }),
    gamewith,
  );
  // タイトル一致の代表例（表記揺れを吸収）
  assert.equal(
    Lib.guideUrlForGame({ name: "Persona 5: The Phantom X", source: "steam" }),
    gamewith,
  );
  assert.equal(
    Lib.guideUrlForGame({ name: "ペルソナ5: The Phantom X", source: "steam" }),
    gamewith,
  );
  assert.equal(
    Lib.guideUrlForGame({ name: "ペルソナ５： The Phantom X", source: "steam" }),
    gamewith,
  );
  assert.equal(Lib.guideUrlForGame({ name: "P5X", source: "steam" }), gamewith);
  // 無関係タイトルは従来通り Game8 検索（"P5X" の部分一致で誤爆しない）
  assert.equal(
    Lib.guideUrlForGame({ name: "P5X Fan Game", source: "steam" }),
    "https://www.google.com/search?q=" + encodeURIComponent("P5X Fan Game 攻略 game8"),
  );
  assert.equal(
    Lib.guideUrlForGame({ name: "Persona 5 Royal", source: "steam", appid: 1687950 }),
    "https://www.google.com/search?q=" + encodeURIComponent("Persona 5 Royal 攻略 game8"),
  );
});
