import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseLibraryFolders,
  parseAppManifest,
  isToolApp,
  joinPath,
  scanSteamLocal,
} from "../src/core/steamLocal.js";

test("parseLibraryFolders: 新形式", () => {
  const libs = parseLibraryFolders(`
    "libraryfolders"
    {
      "0" { "path" "C:\\\\Steam" "label" "" }
      "1" { "path" "D:\\\\SteamLibrary" "label" "games" }
    }
  `);
  assert.deepEqual(libs, [
    { path: String.raw`C:\Steam`, label: null },
    { path: String.raw`D:\SteamLibrary`, label: "games" },
  ]);
});

test("parseLibraryFolders: 旧形式と重複除去", () => {
  const libs = parseLibraryFolders(`
    "LibraryFolders"
    {
      "1" "D:\\\\SteamLibrary"
      "2" "d:\\\\steamlibrary"
      "TimeNextStatsReport" "12345"
    }
  `);
  assert.equal(libs.length, 1);
  assert.equal(libs[0].path, String.raw`D:\SteamLibrary`);
});

test("parseAppManifest: 基本項目と StateFlags", () => {
  const parsed = parseAppManifest(`
    "AppState"
    {
      "appid" "730"
      "name" "Counter-Strike 2"
      "installdir" "Counter-Strike Global Offensive"
      "StateFlags" "4"
    }
  `);
  assert.deepEqual(parsed, {
    appid: 730,
    name: "Counter-Strike 2",
    installdir: "Counter-Strike Global Offensive",
    stateFlags: 4,
    fullyInstalled: true,
  });
});

test("parseAppManifest: ダウンロード途中は fullyInstalled=false、appid無しは null", () => {
  const downloading = parseAppManifest(
    `"AppState" { "appid" "10" "name" "X" "StateFlags" "1026" }`,
  );
  assert.equal(downloading.fullyInstalled, false);
  assert.equal(parseAppManifest(`"AppState" { "name" "X" }`), null);
});

test("isToolApp: ツール類を除外判定する", () => {
  assert.equal(isToolApp(228980, "Steamworks Common Redistributables"), true);
  assert.equal(isToolApp(999999, "Proton 9.0"), true);
  assert.equal(isToolApp(730, "Counter-Strike 2"), false);
});

test("joinPath: Windows / POSIX の区切りを保つ", () => {
  assert.equal(
    joinPath(String.raw`D:\SteamLibrary`, "steamapps", "common", "Game"),
    String.raw`D:\SteamLibrary\steamapps\common\Game`,
  );
  assert.equal(joinPath("/home/u/Steam", "steamapps"), "/home/u/Steam/steamapps");
});

/** フェイクFS: パス -> 内容（文字列）/ ディレクトリ名配列 */
function fakeFs(files) {
  return {
    async readFile(path) {
      if (path in files && typeof files[path] === "string") return files[path];
      const err = new Error(`ENOENT: ${path}`);
      err.code = "ENOENT";
      throw err;
    },
    async readdir(path) {
      if (path in files && Array.isArray(files[path])) return files[path];
      const err = new Error(`ENOENT: ${path}`);
      err.code = "ENOENT";
      throw err;
    },
  };
}

test("scanSteamLocal: 複数ライブラリを走査しツール・途中・壊れたものを除く", async () => {
  const steam = String.raw`C:\Steam`;
  const lib2 = String.raw`D:\SteamLibrary`;
  const fs = fakeFs({
    [`${steam}\\steamapps\\libraryfolders.vdf`]: `
      "libraryfolders" {
        "0" { "path" "C:\\\\Steam" }
        "1" { "path" "D:\\\\SteamLibrary" }
      }`,
    [`${steam}\\steamapps`]: [
      "appmanifest_730.acf",
      "appmanifest_228980.acf",
      "libraryfolders.vdf",
      "common",
    ],
    [`${steam}\\steamapps\\appmanifest_730.acf`]:
      `"AppState" { "appid" "730" "name" "Counter-Strike 2" "installdir" "CS2" "StateFlags" "4" }`,
    [`${steam}\\steamapps\\appmanifest_228980.acf`]:
      `"AppState" { "appid" "228980" "name" "Steamworks Common Redistributables" "installdir" "Steamworks Shared" "StateFlags" "4" }`,
    [`${lib2}\\steamapps`]: [
      "appmanifest_570.acf",
      "appmanifest_999.acf",
      "appmanifest_888.acf",
    ],
    [`${lib2}\\steamapps\\appmanifest_570.acf`]:
      `"AppState" { "appid" "570" "name" "Dota 2" "installdir" "dota 2 beta" "StateFlags" "4" }`,
    // ダウンロード途中（StateFlags に 4 が無い）
    [`${lib2}\\steamapps\\appmanifest_999.acf`]:
      `"AppState" { "appid" "999" "name" "Downloading" "installdir" "dl" "StateFlags" "1026" }`,
    // 壊れたマニフェスト
    [`${lib2}\\steamapps\\appmanifest_888.acf`]: `"AppState" { "appid" `,
  });

  const result = await scanSteamLocal({ steamPath: steam, fs });

  assert.equal(result.libraries.length, 2);
  assert.deepEqual(
    result.games.map((g) => g.appid),
    [730, 570], // 名前順
  );
  const cs2 = result.games.find((g) => g.appid === 730);
  assert.equal(cs2.installPath, String.raw`C:\Steam\steamapps\common\CS2`);
  assert.equal(result.warnings.length, 1); // 壊れた 888 のみ
});

test("scanSteamLocal: libraryfolders.vdf が無くても Steam フォルダ自体は走査する", async () => {
  const steam = "/home/u/.steam/steam";
  const fs = fakeFs({
    [`${steam}/steamapps`]: ["appmanifest_440.acf"],
    [`${steam}/steamapps/appmanifest_440.acf`]:
      `"AppState" { "appid" "440" "name" "Team Fortress 2" "installdir" "TF2" "StateFlags" "4" }`,
  });
  const result = await scanSteamLocal({ steamPath: steam, fs });
  assert.equal(result.games.length, 1);
  assert.equal(result.games[0].name, "Team Fortress 2");
  assert.ok(result.warnings.some((w) => w.message.includes("libraryfolders")));
});
