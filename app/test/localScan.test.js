import { test } from "node:test";
import assert from "node:assert/strict";

import {
  scanLocalFolder,
  candidateFromExePath,
  isExcludedExeName,
  cleanTitleGuess,
  localGameIdForPath,
} from "../src/core/localScan.js";

/** パス文字列の集合からフェイクFSを作る。値はサイズ（省略時 1MB） */
function fakeFs(files) {
  const sizes = new Map();
  const dirs = new Map(); // dirPath -> Map(name -> isDir)
  const addEntry = (dir, name, isDir) => {
    if (!dirs.has(dir)) dirs.set(dir, new Map());
    dirs.get(dir).set(name, isDir);
  };
  for (const [filePath, size] of Object.entries(files)) {
    sizes.set(filePath, size ?? 1024 * 1024);
    const parts = filePath.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join("/") || "/";
      const isDir = i < parts.length - 1;
      addEntry(dir === "" ? "/" : dir, parts[i], isDir);
    }
  }
  return {
    async readdir(dirPath) {
      const entries = dirs.get(dirPath.replace(/\/+$/, "") || "/");
      if (!entries) {
        const err = new Error(`ENOENT: ${dirPath}`);
        err.code = "ENOENT";
        throw err;
      }
      return [...entries.entries()].map(([name, isDir]) => ({
        name,
        isDirectory: () => isDir,
        isFile: () => !isDir,
      }));
    },
    async stat(filePath) {
      if (!sizes.has(filePath)) {
        const err = new Error(`ENOENT: ${filePath}`);
        err.code = "ENOENT";
        throw err;
      }
      return { size: sizes.get(filePath), isFile: () => true, isDirectory: () => false };
    },
  };
}

test("isExcludedExeName: アンインストーラー・セットアップ・再配布物を除外", () => {
  for (const name of [
    "unins000.exe",
    "uninstall.exe",
    "setup.exe",
    "GameSetup.exe",
    "install.exe",
    "vcredist_x64.exe",
    "VC_redist.x64.exe",
    "dxsetup.exe",
    "UnityCrashHandler64.exe",
    "crashpad_handler.exe",
    "notification_helper.exe",
    "updater.exe",
  ]) {
    assert.equal(isExcludedExeName(name), true, name);
  }
  for (const name of ["Game.exe", "mygame.exe", "start.exe", "RPG_RT.exe"]) {
    assert.equal(isExcludedExeName(name), false, name);
  }
});

test("cleanTitleGuess: サークル名・バージョン表記を落とす", () => {
  assert.equal(cleanTitleGuess("[サークル] すごいゲーム v1.20"), "すごいゲーム");
  assert.equal(cleanTitleGuess("すごいゲーム (完全版)"), "すごいゲーム");
  assert.equal(cleanTitleGuess("My_Game"), "My Game");
});

test("localGameIdForPath: 安定していてパス表記揺れを吸収", () => {
  assert.equal(
    localGameIdForPath("D:\\Games\\Foo\\foo.exe"),
    localGameIdForPath("d:/games/foo/foo.exe"),
  );
  assert.match(localGameIdForPath("D:\\Games\\Foo\\foo.exe"), /^local:[0-9a-f]{16}$/);
});

test("scanLocalFolder: ゲームフォルダが並ぶ親フォルダ", async () => {
  const fs = fakeFs({
    "/games/Alpha Game/alpha.exe": 50_000_000,
    "/games/Alpha Game/unins000.exe": 1_000_000,
    "/games/Alpha Game/cover.jpg": 200_000,
    "/games/Beta Game/beta.exe": 30_000_000,
    "/games/Beta Game/setup.exe": 2_000_000,
    "/games/Beta Game/_redist/vcredist_x64.exe": 20_000_000,
    "/games/readme.txt": 100,
  });
  const { candidates } = await scanLocalFolder({ rootPath: "/games", fs });
  assert.equal(candidates.length, 2);
  const alpha = candidates.find((c) => c.titleGuess === "Alpha Game");
  assert.equal(alpha.exeCandidates.length, 1);
  assert.equal(alpha.selectedExePath, "/games/Alpha Game/alpha.exe");
  assert.equal(alpha.needsExeSelection, false);
  assert.equal(alpha.localImagePath, "/games/Alpha Game/cover.jpg");
  const beta = candidates.find((c) => c.titleGuess === "Beta Game");
  assert.deepEqual(beta.exeCandidates.map((e) => e.name), ["beta.exe"]);
});

test("scanLocalFolder: 指定フォルダ自体がゲーム", async () => {
  const fs = fakeFs({
    "/games/Solo Game/solo.exe": 10_000_000,
    "/games/Solo Game/data/data.pak": 500_000_000,
    "/games/Solo Game/package.png": 300_000,
  });
  const { candidates } = await scanLocalFolder({ rootPath: "/games/Solo Game", fs });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].titleGuess, "Solo Game");
  assert.equal(candidates[0].localImagePath, "/games/Solo Game/package.png");
});

test("scanLocalFolder: カテゴリフォルダを挟んでも各ゲームを候補にする", async () => {
  const fs = fakeFs({
    "/games/VN/Game A/a.exe": 1_000_000,
    "/games/VN/Game B/b.exe": 1_000_000,
    "/games/General/Game C/c.exe": 1_000_000,
  });
  const { candidates } = await scanLocalFolder({ rootPath: "/games", fs });
  assert.deepEqual(
    candidates.map((c) => c.titleGuess).sort(),
    ["Game A", "Game B", "Game C"],
  );
});

test("scanLocalFolder: exe候補が複数なら全部返して要選択", async () => {
  const fs = fakeFs({
    "/games/Multi/multi.exe": 80_000_000,
    "/games/Multi/multi_config.exe": 1_000_000,
    "/games/Multi/bin/sub_tool.exe": 500_000,
  });
  const { candidates } = await scanLocalFolder({ rootPath: "/games", fs });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].needsExeSelection, true);
  assert.equal(candidates[0].selectedExePath, null);
  assert.equal(candidates[0].exeCandidates.length, 3);
  // フォルダ名と一致する exe が推奨（先頭）
  assert.equal(candidates[0].recommendedExePath, "/games/Multi/multi.exe");
});

test("scanLocalFolder: bin配下にだけexeがある場合は親をゲームフォルダにする", async () => {
  const fs = fakeFs({
    "/games/Deep Game/bin/win64/deep.exe": 10_000_000,
    "/games/Deep Game/cover.jpg": 100_000,
  });
  const { candidates } = await scanLocalFolder({ rootPath: "/games", fs });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].titleGuess, "Deep Game");
  assert.equal(candidates[0].exeCandidates[0].path, "/games/Deep Game/bin/win64/deep.exe");
  assert.equal(candidates[0].localImagePath, "/games/Deep Game/cover.jpg");
});

test("scanLocalFolder: 画像は cover 系を優先し、小さい画像は除く", async () => {
  const fs = fakeFs({
    "/games/Img Game/img.exe": 1_000_000,
    "/games/Img Game/screenshot1.jpg": 2_000_000,
    "/games/Img Game/cover.jpg": 50_000,
    "/games/Img Game/icon.png": 2_000,
  });
  const { candidates } = await scanLocalFolder({ rootPath: "/games", fs });
  assert.equal(candidates[0].localImagePath, "/games/Img Game/cover.jpg");
  assert.ok(!candidates[0].imageCandidates.some((i) => i.name === "icon.png"));
});

test("candidateFromExePath: 個別追加の候補（親フォルダ名がタイトル推定）", async () => {
  const fs = fakeFs({
    "/games/[Circle] Solo Title v2/solo.exe": 1_000_000,
    "/games/[Circle] Solo Title v2/front.jpg": 100_000,
  });
  const candidate = await candidateFromExePath({
    exePath: "/games/[Circle] Solo Title v2/solo.exe",
    fs,
  });
  assert.equal(candidate.titleGuess, "Solo Title");
  assert.equal(candidate.selectedExePath, "/games/[Circle] Solo Title v2/solo.exe");
  assert.equal(candidate.localImagePath, "/games/[Circle] Solo Title v2/front.jpg");
});

test("scanLocalFolder: RJコードを候補に付け、タイトル推定から外す", async () => {
  const fs = fakeFs({
    "/dl/[RJ123456] すごいゲーム/game.exe": 10_000_000,
    "/dl/ふつうのゲーム/normal.exe": 10_000_000,
    "/dl/RJ01234567/title.exe": 10_000_000,
    "/dl/RJ01234567/sub_tool.exe": 1_000_000,
  });
  const { candidates } = await scanLocalFolder({ rootPath: "/dl", fs });
  const rj = candidates.find((c) => c.rjCode === "RJ123456");
  assert.equal(rj.titleGuess, "すごいゲーム");
  const rj8 = candidates.find((c) => c.rjCode === "RJ01234567");
  assert.equal(rj8.needsExeSelection, true);
  assert.equal(rj8.recommendedExePath, "/dl/RJ01234567/title.exe");
  const normal = candidates.find((c) => c.titleGuess === "ふつうのゲーム");
  assert.equal(normal.rjCode, null);
  assert.equal(cleanTitleGuess("RJ123456 すごいゲーム"), "すごいゲーム");
});

test("candidateFromExePath: 祖先フォルダのRJコードも検出する", async () => {
  const fs = fakeFs({
    "/dl/RJ123456/すごいゲーム/game.exe": 10_000_000,
  });
  const candidate = await candidateFromExePath({
    exePath: "/dl/RJ123456/すごいゲーム/game.exe",
    fs,
  });
  assert.equal(candidate.rjCode, "RJ123456");
});
