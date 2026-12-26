import { test } from "node:test";
import assert from "node:assert/strict";

import {
  normalizeWatchFolders,
  addWatchFolder,
  removeWatchFolder,
  isPathUnder,
  candidateKey,
  partitionWatchCandidates,
  mergePendingCandidates,
  isExcludedSearchDirName,
  candidateDriveLetters,
  driveRootsFromLetters,
  searchRjFolders,
  scanWatchFolders,
  selectionForAutoCandidate,
} from "../src/core/autoDetect.js";

/**
 * パス集合からフェイクFSを作る。
 * files: {path: size}、dirs: 追加の空フォルダ、symlinks: リンク扱いのパス
 * 区切りは "/" 前提（joinLocalPath がベースに合わせて選ぶ）。
 */
function fakeFs({ files = {}, dirs = [], symlinks = [] } = {}) {
  const sizes = new Map(Object.entries(files));
  const children = new Map(); // dir -> Map(name -> {isDir, isSymlink})
  const knownDirs = new Set(["/"]);
  const addEntry = (dir, name, isDir, isSymlink = false) => {
    if (!children.has(dir)) children.set(dir, new Map());
    const existing = children.get(dir).get(name);
    children.get(dir).set(name, {
      isDir: isDir || existing?.isDir || false,
      isSymlink: isSymlink || existing?.isSymlink || false,
    });
  };
  const registerPath = (filePath, isDirLeaf, isSymlinkLeaf = false) => {
    const parts = filePath.split("/").filter(Boolean);
    let dir = "/";
    parts.forEach((part, index) => {
      const isLeaf = index === parts.length - 1;
      const isDir = isLeaf ? isDirLeaf : true;
      addEntry(dir, part, isDir, isLeaf && isSymlinkLeaf);
      dir = dir === "/" ? `/${part}` : `${dir}/${part}`;
      if (isDir) knownDirs.add(dir);
    });
  };
  for (const filePath of Object.keys(files)) registerPath(filePath, false);
  for (const dirPath of dirs) registerPath(dirPath, true);
  for (const linkPath of symlinks) registerPath(linkPath, true, true);

  const normalize = (p) => {
    const text = String(p).replace(/\\/g, "/").replace(/\/+$/, "");
    return text === "" ? "/" : text;
  };
  return {
    async readdir(dirPath) {
      const dir = normalize(dirPath);
      const entries = children.get(dir);
      if (!entries && !knownDirs.has(dir)) {
        const err = new Error(`ENOENT: ${dirPath}`);
        err.code = "ENOENT";
        throw err;
      }
      return [...(entries?.entries() ?? [])].map(([name, info]) => ({
        name,
        isDirectory: () => info.isDir,
        isFile: () => !info.isDir,
        isSymbolicLink: () => info.isSymlink,
      }));
    },
    async stat(filePath) {
      const target = normalize(filePath);
      if (sizes.has(target)) {
        return { size: sizes.get(target), isFile: () => true, isDirectory: () => false };
      }
      if (knownDirs.has(target)) {
        return { size: 0, isFile: () => false, isDirectory: () => true };
      }
      const err = new Error(`ENOENT: ${filePath}`);
      err.code = "ENOENT";
      throw err;
    },
  };
}

function candidate(overrides = {}) {
  return {
    folderPath: "D:\\Games\\SomeGame",
    folderName: "SomeGame",
    titleGuess: "SomeGame",
    rjCode: null,
    exeCandidates: [{ path: "D:\\Games\\SomeGame\\game.exe" }],
    selectedExePath: "D:\\Games\\SomeGame\\game.exe",
    recommendedExePath: "D:\\Games\\SomeGame\\game.exe",
    needsExeSelection: false,
    localImagePath: null,
    alreadyRegistered: false,
    ...overrides,
  };
}

test("監視フォルダ: 正規化・重複除去・追加・削除", () => {
  assert.deepEqual(
    normalizeWatchFolders(["D:\\Games\\", "d:\\games", "", "  ", "E:\\DLsite"]),
    ["D:\\Games", "E:\\DLsite"],
  );
  assert.deepEqual(normalizeWatchFolders(["D:"]), ["D:\\"]);
  assert.deepEqual(normalizeWatchFolders(null), []);

  const added = addWatchFolder(["D:\\Games"], "E:\\DLsite\\");
  assert.equal(added.added, true);
  assert.deepEqual(added.folders, ["D:\\Games", "E:\\DLsite"]);
  const dup = addWatchFolder(added.folders, "e:\\dlsite");
  assert.equal(dup.added, false);
  assert.deepEqual(dup.folders, added.folders);

  const removed = removeWatchFolder(added.folders, "D:\\GAMES\\");
  assert.equal(removed.removed, true);
  assert.deepEqual(removed.folders, ["E:\\DLsite"]);
  assert.equal(removeWatchFolder(added.folders, "F:\\Nope").removed, false);
});

test("isPathUnder: 配下判定（大文字小文字・区切り無視）", () => {
  assert.equal(isPathUnder("D:\\Games\\RJ123456", "d:\\games"), true);
  assert.equal(isPathUnder("D:\\Games", "D:\\Games\\"), true);
  assert.equal(isPathUnder("D:\\Games2\\x", "D:\\Games"), false);
  assert.equal(isPathUnder("E:\\Games\\x", "D:\\Games"), false);
  assert.equal(isPathUnder("D:\\Games\\x", "D:\\"), true);
});

test("partitionWatchCandidates: RJ自動・新規pending・既知pending・dismissed・登録済み", () => {
  const rj = candidate({
    folderPath: "D:\\Games\\RJ111111",
    rjCode: "RJ111111",
    recommendedExePath: "D:\\Games\\RJ111111\\game.exe",
  });
  const rjDup = candidate({
    folderPath: "E:\\Backup\\RJ111111",
    rjCode: "RJ111111",
    recommendedExePath: "E:\\Backup\\RJ111111\\game.exe",
  });
  const fresh = candidate({ folderPath: "D:\\Games\\Fresh" });
  const known = candidate({
    folderPath: "D:\\Games\\Known",
    recommendedExePath: "D:\\Games\\Known\\game.exe",
  });
  const dismissed = candidate({
    folderPath: "D:\\Games\\Dismissed",
    recommendedExePath: "D:\\Games\\Dismissed\\game.exe",
  });
  const registered = candidate({
    folderPath: "D:\\Games\\Old",
    alreadyRegistered: true,
  });

  const result = partitionWatchCandidates(
    [rj, rjDup, fresh, known, dismissed, registered, fresh],
    {
      pendingKeys: [candidateKey(known)],
      dismissedKeys: [candidateKey(dismissed)],
    },
  );
  assert.deepEqual(result.auto, [rj]);
  assert.deepEqual(result.pendingNew, [fresh]);
  assert.deepEqual(result.pendingKnown, [known]);
  assert.deepEqual(result.dismissed, [dismissed]);
  assert.deepEqual(result.alreadyRegistered, [rjDup, registered]);
});

test("mergePendingCandidates: 読めたフォルダ配下は置き換え、読めない分は残す", () => {
  const oldInOk = candidate({ folderPath: "D:\\Games\\Old" });
  const oldInBroken = candidate({
    folderPath: "E:\\DLsite\\Keep",
    recommendedExePath: "E:\\DLsite\\Keep\\game.exe",
  });
  const fresh = candidate({
    folderPath: "D:\\Games\\New",
    recommendedExePath: "D:\\Games\\New\\game.exe",
  });
  const merged = mergePendingCandidates([oldInOk, oldInBroken], {
    scannedOkFolders: ["D:\\Games"],
    freshPending: [fresh, fresh],
  });
  assert.deepEqual(
    merged.map((c) => c.folderPath),
    ["E:\\DLsite\\Keep", "D:\\Games\\New"],
  );
});

test("isExcludedSearchDirName: システム系・隠しフォルダを除外", () => {
  for (const name of [
    "Windows",
    "Program Files",
    "Program Files (x86)",
    "ProgramData",
    "$Recycle.Bin",
    "System Volume Information",
    "AppData",
    ".git",
    ".cache",
    "node_modules",
  ]) {
    assert.equal(isExcludedSearchDirName(name), true, name);
  }
  for (const name of ["Games", "DLsite", "Downloads", "RJ123456", "Users"]) {
    assert.equal(isExcludedSearchDirName(name), false, name);
  }
});

test("ドライブ列挙の整形", () => {
  const letters = candidateDriveLetters();
  assert.equal(letters[0], "C");
  assert.equal(letters[letters.length - 1], "Z");
  assert.equal(letters.length, 24);
  assert.deepEqual(driveRootsFromLetters(["d", "C", "D", "", "1", "e:"]), [
    "C:\\",
    "D:\\",
    "E:\\",
  ]);
});

test("searchRjFolders: RJフォルダを検出して候補化、システム系・隠し・リンクは入らない", async () => {
  const fs = fakeFs({
    files: {
      "/Games/RJ111111/game.exe": 1000,
      "/Games/RJ111111/cover.jpg": 50000,
      "/Games/PlainGame/plain.exe": 1000,
      "/Downloads/[Circle] RJ222222 Title/start.exe": 1000,
      "/Windows/RJ333333/game.exe": 1000,
      "/Users/me/AppData/RJ444444/game.exe": 1000,
      "/.hidden/RJ555555/game.exe": 1000,
      "/Games/RJ666666/readme.txt": 100, // exeなし（zip展開前など）
      "/Games/RJ666666/inner/RJ777777/game.exe": 1000,
    },
    symlinks: ["/Games/link-to-rj"],
  });
  // リンク先にRJがあっても辿らないことの確認用に実体も置く
  const progress = [];
  const batches = [];
  const result = await searchRjFolders({
    roots: ["/"],
    fs,
    onProgress: (p) => progress.push(p),
    onCandidates: async (found) => batches.push(found),
  });
  const codes = result.candidates.map((c) => c.rjCode).sort();
  assert.deepEqual(codes, ["RJ111111", "RJ222222", "RJ777777"]);
  assert.equal(result.canceled, false);
  assert.ok(result.scannedDirs > 0);
  assert.equal(batches.flat().length, 3);
  assert.ok(progress.length > 0);
  const first = result.candidates.find((c) => c.rjCode === "RJ111111");
  assert.equal(first.recommendedExePath, "/Games/RJ111111/game.exe");
  assert.equal(selectionForAutoCandidate(first).rjCode, "RJ111111");
});

test("searchRjFolders: 同じRJの重複・skipPaths・深さ上限・キャンセル", async () => {
  const fs = fakeFs({
    files: {
      "/a/RJ111111/game.exe": 1000,
      "/b/RJ111111/game.exe": 1000,
      "/c/RJ222222/game.exe": 1000,
      "/deep/1/2/3/RJ333333/game.exe": 1000,
    },
  });
  const dedup = await searchRjFolders({ roots: ["/"], fs });
  assert.deepEqual(
    dedup.candidates.map((c) => c.rjCode).sort(),
    ["RJ111111", "RJ222222", "RJ333333"],
  );

  const skipped = await searchRjFolders({
    roots: ["/"],
    fs,
    skipPaths: ["/c"],
  });
  assert.ok(!skipped.candidates.some((c) => c.rjCode === "RJ222222"));

  const shallow = await searchRjFolders({ roots: ["/"], fs, maxDepth: 3 });
  assert.ok(!shallow.candidates.some((c) => c.rjCode === "RJ333333"));

  let checks = 0;
  const canceled = await searchRjFolders({
    roots: ["/"],
    fs,
    shouldCancel: () => {
      checks += 1;
      return checks > 2;
    },
  });
  assert.equal(canceled.canceled, true);
});

test("searchRjFolders: 読めないルートがあっても止まらない", async () => {
  const fs = fakeFs({ files: { "/Games/RJ111111/game.exe": 1000 } });
  const result = await searchRjFolders({ roots: ["/nope", "/"], fs });
  assert.deepEqual(result.candidates.map((c) => c.rjCode), ["RJ111111"]);
  assert.equal(result.warnings.length, 1);
});

test("scanWatchFolders: 読めないフォルダはステータスに残して続行", async () => {
  const fs = fakeFs({
    files: {
      "/Games/RJ111111/game.exe": 1000,
      "/Games/Plain/plain.exe": 1000,
    },
  });
  const result = await scanWatchFolders({
    folders: ["/Games", "/missing"],
    fs,
  });
  assert.equal(result.folders.length, 2);
  assert.equal(result.folders[0].ok, true);
  assert.equal(result.folders[0].candidateCount, 2);
  assert.equal(result.folders[1].ok, false);
  assert.ok(result.folders[1].error);
  assert.equal(result.candidates.length, 2);
});
