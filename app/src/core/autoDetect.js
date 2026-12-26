/**
 * 自動検出（監視フォルダ＋PC内RJ探索）のコアロジック。
 *
 * - 監視フォルダ: 一度登録した置き場所を起動時／再スキャン時に走査し、
 *   RJコード検出分は自動登録、RJでない新規候補は「要確認（pending）」に寄せる
 * - PC内RJ探索: 全ドライブをフォルダ名のRJ判定を主軸に走査し、
 *   RJフォルダを見つけたらその中だけ実行ファイル候補を探す（全exeを舐めない）
 *
 * ファイルシステムは注入可能（テスト用）。必要なのは
 * readdir(path, {withFileTypes:true}) => Promise<Dirent-like[]>
 * （stat は scanLocalFolder 側で任意に使う）
 */
import { extractRjCode } from "./dlsiteMetadata.js";
import { scanLocalFolder, joinLocalPath } from "./localScan.js";

/* ---------- パス・監視フォルダの正規化 ---------- */

/** 比較用キー（区切り統一・小文字化・末尾区切り除去。ドライブ直下は残す） */
export function pathKeyOf(filePath) {
  const text = String(filePath ?? "").trim().replace(/\//g, "\\");
  if (/^[a-zA-Z]:\\?$/.test(text)) return text.slice(0, 2).toLowerCase() + "\\";
  return text.replace(/\\+$/, "").toLowerCase();
}

/** 表示・保存用に末尾の区切りを落とす（ドライブ直下は "D:\" のまま） */
export function normalizeFolderPath(filePath) {
  const text = String(filePath ?? "").trim();
  if (!text) return "";
  if (/^[\\/]+$/.test(text)) return text[0];
  if (/^[a-zA-Z]:[\\/]?$/.test(text)) return text.slice(0, 2).toUpperCase() + "\\";
  return text.replace(/[\\/]+$/, "");
}

/** 監視フォルダ一覧を正規化する（空・重複を落とし、上限で切る） */
export function normalizeWatchFolders(list, limit = 50) {
  const seen = new Set();
  const folders = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const folder = normalizeFolderPath(raw);
    if (!folder) continue;
    const key = pathKeyOf(folder);
    if (seen.has(key)) continue;
    seen.add(key);
    folders.push(folder);
    if (folders.length >= limit) break;
  }
  return folders;
}

/** 監視フォルダを追加する。既にあれば added:false で元のまま返す */
export function addWatchFolder(list, folderPath) {
  const folders = normalizeWatchFolders(list);
  const folder = normalizeFolderPath(folderPath);
  if (!folder) return { folders, added: false };
  if (folders.some((f) => pathKeyOf(f) === pathKeyOf(folder))) {
    return { folders, added: false };
  }
  return { folders: normalizeWatchFolders([...folders, folder]), added: true };
}

/** 監視フォルダを外す */
export function removeWatchFolder(list, folderPath) {
  const key = pathKeyOf(folderPath);
  const folders = normalizeWatchFolders(list).filter(
    (f) => pathKeyOf(f) !== key,
  );
  return { folders, removed: folders.length !== normalizeWatchFolders(list).length };
}

/** childPath が parentPath 配下（自身含む）かどうか */
export function isPathUnder(childPath, parentPath) {
  const child = pathKeyOf(childPath);
  const parent = pathKeyOf(parentPath);
  if (!child || !parent) return false;
  if (child === parent) return true;
  const prefix = parent.endsWith("\\") ? parent : parent + "\\";
  return child.startsWith(prefix);
}

/* ---------- 候補の差分判定 ---------- */

/** 候補の同一性キー（フォルダ＋推奨exe）。pending / dismissed の照合に使う */
export function candidateKey(candidate) {
  const exe =
    candidate?.recommendedExePath ??
    candidate?.selectedExePath ??
    candidate?.exeCandidates?.[0]?.path ??
    "";
  return `${pathKeyOf(candidate?.folderPath)}|${pathKeyOf(exe)}`;
}

/**
 * 監視フォルダのスキャン候補を振り分ける。
 * - auto: RJ検出・未登録（自動登録する。同じRJは先頭だけ）
 * - pendingNew: RJでない新規候補（初めて見つけた＝通知する）
 * - pendingKnown: 既に要確認として知らせ済みの候補（再通知しない）
 * - dismissed: 本人が「通知しない」とした候補
 * - alreadyRegistered: 登録済み（exeパス or RJコード一致、重複RJ含む）
 *
 * candidates には annotateRegistered 相当で alreadyRegistered が付いている前提。
 */
export function partitionWatchCandidates(
  candidates,
  { pendingKeys = [], dismissedKeys = [] } = {},
) {
  const pending = new Set(pendingKeys);
  const dismissed = new Set(dismissedKeys);
  const result = {
    auto: [],
    pendingNew: [],
    pendingKnown: [],
    dismissed: [],
    alreadyRegistered: [],
  };
  const seenRj = new Set();
  const seenKeys = new Set();
  for (const candidate of candidates ?? []) {
    const key = candidateKey(candidate);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (candidate.alreadyRegistered) {
      result.alreadyRegistered.push(candidate);
    } else if (candidate.rjCode && !seenRj.has(candidate.rjCode)) {
      seenRj.add(candidate.rjCode);
      result.auto.push(candidate);
    } else if (candidate.rjCode) {
      result.alreadyRegistered.push(candidate);
    } else if (dismissed.has(key)) {
      result.dismissed.push(candidate);
    } else if (pending.has(key)) {
      result.pendingKnown.push(candidate);
    } else {
      result.pendingNew.push(candidate);
    }
  }
  return result;
}

/**
 * 要確認（pending）候補の一覧を更新する。
 * 正常にスキャンできた監視フォルダ配下の旧pendingは今回の結果で置き換え、
 * 読めなかったフォルダ配下の旧pendingは残す（消えたと誤判定しない）。
 */
export function mergePendingCandidates(
  previous,
  { scannedOkFolders = [], freshPending = [] } = {},
) {
  const kept = (previous ?? []).filter(
    (candidate) =>
      !scannedOkFolders.some((folder) =>
        isPathUnder(candidate.folderPath, folder),
      ),
  );
  const seen = new Set(kept.map(candidateKey));
  const merged = [...kept];
  for (const candidate of freshPending) {
    const key = candidateKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(candidate);
  }
  return merged.slice(0, 500);
}

/* ---------- PC内RJ探索 ---------- */

/** 探索に入らないシステム系フォルダ名（小文字） */
const SYSTEM_DIR_NAMES = new Set([
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "$recycle.bin",
  "system volume information",
  "appdata",
  "recovery",
  "config.msi",
  "$winreagent",
  "msocache",
  "windowsapps",
  "perflogs",
  "intel",
  "amd",
  "nvidia",
  "node_modules",
  ".git",
  "__pycache__",
]);

/**
 * PC内探索で入らないフォルダかどうか。
 * システム系・隠しフォルダ（ドット始まり）・再配布物置き場を除外する。
 */
export function isExcludedSearchDirName(name) {
  const text = String(name ?? "");
  if (!text) return true;
  if (text.startsWith(".")) return true; // 隠しフォルダ
  return SYSTEM_DIR_NAMES.has(text.toLowerCase());
}

/** ドライブ文字の候補（C〜Z） */
export function candidateDriveLetters() {
  const letters = [];
  for (let code = "C".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
    letters.push(String.fromCharCode(code));
  }
  return letters;
}

/** アクセスできたドライブ文字をルートパス（"D:\\"）に整形する */
export function driveRootsFromLetters(letters) {
  const seen = new Set();
  const roots = [];
  for (const raw of letters ?? []) {
    const letter = String(raw ?? "").trim().toUpperCase().replace(/[^A-Z]/g, "");
    if (letter.length !== 1 || seen.has(letter)) continue;
    seen.add(letter);
    roots.push(`${letter}:\\`);
  }
  return roots.sort();
}

function entryIsDirectory(entry) {
  try {
    return typeof entry?.isDirectory === "function" && entry.isDirectory();
  } catch {
    return false;
  }
}

function entryIsSymlink(entry) {
  try {
    return (
      typeof entry?.isSymbolicLink === "function" && entry.isSymbolicLink()
    );
  } catch {
    return false;
  }
}

/**
 * RJフォルダの中だけ実行ファイル候補を探して候補化する。
 * exe が無ければ空配列（zip のまま等は登録しない）。
 */
async function collectRjCandidates(io, folderPath, rjCode, scanFolder) {
  const scanned = await scanFolder({ rootPath: folderPath, fs: io });
  const candidates = scanned.candidates ?? [];
  if (!candidates.length) return [];
  // フォルダ名のRJコードを正とする。複数候補に分かれた場合は
  // コードが一致するもの（無ければ先頭）だけに付け、重複登録を防ぐ。
  const primary =
    candidates.find((c) => c.rjCode === rjCode) ??
    candidates.find((c) => !c.rjCode) ??
    null;
  if (primary) {
    for (const candidate of candidates) {
      if (candidate !== primary && candidate.rjCode === rjCode) {
        candidate.rjCode = null;
      }
    }
    primary.rjCode = rjCode;
  }
  // 候補が別のRJコードを持つ場合（入れ子のRJフォルダ等）はそちらを正とする
  return candidates;
}

/**
 * 全ドライブ（roots）からRJコード入りフォルダを探す。
 *
 * - フォルダ名のRJ判定を主軸に走査し、RJフォルダを見つけたらその中だけ
 *   exe候補を探す。候補が取れたらその配下には降りない
 * - システム系・隠しフォルダ、ジャンクション／シンボリックリンクは入らない
 * - 深さ・走査フォルダ数・発見件数の上限で暴走を防ぐ
 * - shouldCancel() が true になったら打ち切る（見つけた分は返す）
 *
 * @param {object} options
 * @param {string[]} options.roots ドライブルート等（例 ["C:\\","D:\\"]）
 * @param {object} [options.fs] 注入用ファイルシステム
 * @param {number} [options.maxDepth] ルートからの深さ上限（既定8）
 * @param {number} [options.maxDirs] 走査フォルダ数の上限（既定300000）
 * @param {number} [options.maxFound] 発見候補の上限（既定500）
 * @param {string[]} [options.skipPaths] 降りないパス（登録済みゲームフォルダ等）
 * @param {() => boolean} [options.shouldCancel]
 * @param {(progress:object) => void} [options.onProgress]
 * @param {(candidates:object[]) => Promise<void>|void} [options.onCandidates]
 *   候補が見つかるたびに呼ばれる（逐次登録用）。await してから走査を続ける
 * @param {Function} [options.scanFolder] RJフォルダ内の候補化（差し替え用）
 */
export async function searchRjFolders({
  roots,
  fs,
  maxDepth = 8,
  maxDirs = 300000,
  maxFound = 500,
  skipPaths = [],
  shouldCancel,
  onProgress,
  onCandidates,
  scanFolder = scanLocalFolder,
} = {}) {
  const io = fs ?? (await import("node:fs/promises"));
  const skipKeys = new Set((skipPaths ?? []).map(pathKeyOf));
  const candidates = [];
  const seenRj = new Set();
  const warnings = [];
  let scannedDirs = 0;
  let foundFolders = 0;
  let canceled = false;
  let truncated = false;
  let currentRoot = null;

  const report = (force = false) => {
    if (!onProgress) return;
    if (!force && scannedDirs % 200 !== 0) return;
    onProgress({
      root: currentRoot,
      scannedDirs,
      foundFolders,
      foundCandidates: candidates.length,
      canceled,
    });
  };

  // 深さ優先の明示スタック（再帰の深さに依存しない）
  const stack = (roots ?? [])
    .map((root) => normalizeFolderPath(root))
    .filter(Boolean)
    .reverse()
    .map((root) => ({ dirPath: root, depth: 0, root }));

  while (stack.length) {
    if (shouldCancel?.()) {
      canceled = true;
      break;
    }
    if (scannedDirs >= maxDirs || candidates.length >= maxFound) {
      truncated = true;
      break;
    }
    const { dirPath, depth, root } = stack.pop();
    currentRoot = root;
    if (depth > 0 && skipKeys.has(pathKeyOf(dirPath))) continue;

    let entries;
    try {
      entries = await io.readdir(dirPath, { withFileTypes: true });
    } catch (err) {
      // 読めないフォルダは飛ばす（権限・切断ドライブ等で全体を止めない）
      if (depth === 0) {
        warnings.push({ path: dirPath, message: String(err?.message ?? err) });
      }
      continue;
    }
    scannedDirs += 1;
    report();

    const childDirs = [];
    for (const entry of entries ?? []) {
      if (!entry?.name) continue;
      // ジャンクション／シンボリックリンクはループ回避のため入らない
      if (entryIsSymlink(entry)) continue;
      if (!entryIsDirectory(entry)) continue;
      if (isExcludedSearchDirName(entry.name)) continue;
      childDirs.push(entry.name);
    }
    // 名前順に辿る（スタックなので逆順に積む）
    childDirs.sort((a, b) => a.localeCompare(b, "ja"));

    const toDescend = [];
    for (const name of childDirs) {
      const childPath = joinLocalPath(dirPath, name);
      const childDepth = depth + 1;
      const rjCode = extractRjCode(name);
      if (rjCode) {
        if (seenRj.has(rjCode) || skipKeys.has(pathKeyOf(childPath))) continue;
        seenRj.add(rjCode);
        foundFolders += 1;
        let found = [];
        try {
          found = await collectRjCandidates(io, childPath, rjCode, scanFolder);
        } catch (err) {
          warnings.push({ path: childPath, message: String(err?.message ?? err) });
        }
        if (found.length) {
          candidates.push(...found);
          report(true);
          if (onCandidates) await onCandidates(found);
          // 候補が取れたRJフォルダの配下には降りない
          continue;
        }
        // exe が無いRJフォルダは、配下に本体がある可能性だけ残して降りる
      }
      if (childDepth < maxDepth) {
        toDescend.push({ dirPath: childPath, depth: childDepth, root });
      }
    }
    // 名前順に辿れるよう逆順に積む
    for (let i = toDescend.length - 1; i >= 0; i -= 1) {
      stack.push(toDescend[i]);
    }
    if (scannedDirs % 1000 === 0) {
      // メインプロセスのイベントループに息継ぎさせる（キャンセル受付用）
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  report(true);
  return {
    candidates,
    scannedDirs,
    foundFolders,
    canceled,
    truncated,
    warnings,
  };
}

/**
 * 監視フォルダ群をスキャンする。読めないフォルダがあっても全体は止めない。
 *
 * @returns {Promise<{folders:{path:string,ok:boolean,error:string|null,
 *   candidateCount:number}[], candidates:object[], warnings:object[]}>}
 */
export async function scanWatchFolders({
  folders,
  fs,
  scanFolder = scanLocalFolder,
} = {}) {
  const io = fs ?? (await import("node:fs/promises"));
  const statuses = [];
  const candidates = [];
  const warnings = [];
  for (const folder of normalizeWatchFolders(folders)) {
    try {
      // 存在確認を兼ねる（無い場合は分かりやすいエラーにする）
      if (typeof io.stat === "function") {
        const stat = await io.stat(folder);
        if (typeof stat?.isDirectory === "function" && !stat.isDirectory()) {
          throw new Error("フォルダではありません");
        }
      }
      const scanned = await scanFolder({ rootPath: folder, fs: io });
      statuses.push({
        path: folder,
        ok: true,
        error: null,
        candidateCount: scanned.candidates.length,
      });
      candidates.push(...scanned.candidates);
      warnings.push(...(scanned.warnings ?? []));
    } catch (err) {
      statuses.push({
        path: folder,
        ok: false,
        error: String(err?.message ?? err),
        candidateCount: 0,
      });
    }
  }
  return { folders: statuses, candidates, warnings };
}

/** 候補から登録用 selection を作る（library.js の selectionForCandidate と同形） */
export function selectionForAutoCandidate(candidate) {
  return {
    exePath:
      candidate.selectedExePath ?? candidate.recommendedExePath ?? null,
    titleGuess: candidate.titleGuess,
    folderPath: candidate.folderPath,
    localImagePath: candidate.localImagePath ?? null,
    rjCode: candidate.rjCode ?? null,
  };
}

