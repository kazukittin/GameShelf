/**
 * ローカルゲームのフォルダ走査。
 *
 * 基本は「1ゲーム1フォルダ」。指定フォルダ自体がゲームの場合と、
 * その下にゲームフォルダが並ぶ場合（さらにカテゴリフォルダを挟む場合）の
 * 両方に対応する。アンインストーラー・セットアップ・再配布パッケージ等の
 * 実行ファイルは候補から除外し、候補が複数ある場合は全部返して
 * 確認画面で選ばせる（勝手に誤登録しない）。
 *
 * ファイルシステムは注入可能（テスト用）。必要なのは
 * readdir(path, {withFileTypes:true}) => Promise<Dirent-like[]>
 * stat(path) => Promise<{size, isFile(), isDirectory()}>（任意）
 */
import { createHash} from "node:crypto";
import * as fsPromises from "node:fs/promises";

import { extractRjCode, extractRjCodeFromParts, extractRjCodeFromPath } from "./dlsiteMetadata.js";

export { extractRjCode, extractRjCodeFromPath };

/** ゲーム本体ではない実行ファイル（アンインストーラー等） */
const EXCLUDED_EXE_PATTERNS = [
  /^unins/i,
  /^uninstall/i,
  /^setup/i,
  /^install/i,
  /installer/i,
  /setup$/i,
  /install$/i,
  /redist/i,
  /^vcredist/i,
  /^vc_redist/i,
  /^dxsetup/i,
  /^directx/i,
  /^crashpad/i,
  /^unitycrashhandler/i,
  /crashhandler/i,
  /crashreport/i,
  /^notification_helper/i,
  /^(elevate|updater|update|helper|service|support|config|settings|options|launcher_helper)/i,
  /^(dotnet|oalinst|physx|prereq|prerequisites)/i,
  /^steam_api/i,
  /^unrealcefsubprocess/i,
  /^cefsubprocess/i,
  /^nwjc/i,
  /^notification/i,
];

/** 走査に入らないフォルダ（再配布物・サポート類） */
const EXCLUDED_DIR_NAMES = new Set([
    "_redist",
    "redist",
    "directx",
    "dotnet",
    "vcredist",
    "__installer",
    "support",
    "$recycle.bin",
    "system volume information",
    ".git",
    "node_modules",
  ]);

/** ゲームフォルダ名として意味を持たない汎用フォルダ名 */
const GENERIC_DIR_NAMES = new Set([
    "bin",
    "binaries",
    "game",
    "games",
    "data",
    "content",
    "win64",
    "win32",
    "windows",
    "x64",
    "x86",
    "release",
    "build",
    "app",
  ]);

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"]);

/** Windows パスかどうかで区切り文字を選んで結合する */
export function joinLocalPath(base,...parts) {
  const isWindows = /^[a-zA-Z]:[\\/]/.test(base) || base.includes("\\");
  const sep = isWindows? "\\": "/";
  const baseText = String(base);
  const cleaned = [
    /^[\\/]+$/.test(baseText) ? "" : baseText.replace(/[\\/]+$/, ""),
  ];
  for (const part of parts) {
    cleaned.push(String(part).replace(/^[\\/]+|[\\/]+$/g, ""));
  }
  const joined = cleaned.filter(Boolean).join(sep);
  return /^[\\/]+$/.test(baseText) ? sep + joined : joined;
}

export function baseNameOf(filePath) {
  const parts = String(filePath).replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1]?? "";
}

export function dirNameOf(filePath) {
  const text = String(filePath).replace(/[\\/]+$/, "");
  const idx = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"));
  return idx > 0? text.slice(0, idx): text;
}

function extensionOf(name) {
  const idx = name.lastIndexOf(".");
  return idx >= 0? name.slice(idx).toLowerCase(): "";
}

/** アンインストーラー等の除外対象かどうか */
export function isExcludedExeName(name) {
  const base = baseNameOf(name).replace(/\.exe$/i, "");
  return EXCLUDED_EXE_PATTERNS.some((pattern) => pattern.test(base));
}

/**
 * フォルダ名からタイトル推定を作る。
 * [サークル名] や (v1.2) のような付随表記を落とす。
 */
export function cleanTitleGuess(folderName) {
  let title = String(folderName?? "").normalize("NFKC");
  title = title.replace(/\[[^\]]*\]/g, " ");
  title = title.replace(/\([^)]*\)/g, " ");
  title = title.replace(/\u3010[^\u3011]*\u3011/g, " ");
  title = title.replace(/\b(?:ver\.?|version|v)\s*\d+(?:\.\d+)*\b/gi, " ");
  // DLsite の RJコードはタイトル推定から外す（メタデータ取得で正式タイトルになる）
  title = title.replace(/(?<![A-Za-z0-9])RJ(?:\d{6}|\d{8})(?!\d)/gi, " ");
  title = title.replace(/[_]+/g, " ");
  title = title.replace(/\s+/g, " ").trim();
  return title || String(folderName?? "").trim();
}

/** 実行ファイルパスから安定したローカルゲーム id を作る */
export function localGameIdForPath(exePath) {
  const normalized = String(exePath).replace(/\//g, "\\").toLowerCase();
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `local:${hash}`;
}

function normalizeForCompare(text) {
  return String(text?? "")
  .normalize("NFKC")
  .toLowerCase()
  .replace(/[\s\-_・:：!！?？'’"“”.,。~〜]/g, "");
}

/**
 * 実行ファイル候補のスコア（高いほど本体らしい）。
 * フォルダ名との一致・浅さ・サイズを材料にする。
 */
export function scoreExeCandidate({ exeName, folderName, depth = 0, size = 0}) {
  const exeBase = normalizeForCompare(String(exeName).replace(/\.exe$/i, ""));
  const folder = normalizeForCompare(cleanTitleGuess(folderName));
  let score = 0;
  if (exeBase && folder) {
    if (exeBase === folder) score += 100;
    else if (folder.includes(exeBase) || exeBase.includes(folder)) score += 60;
  }
  if (/^(game|main|start|play|launch|launcher)$/i.test(exeBase)) score += 15;
  score -= depth * 10;
  if (size > 0) score += Math.min(20, Math.log10(size));
  return Math.round(score * 10) / 10;
}

function imageScore(name, size = 0) {
  const base = name.toLowerCase();
  let score = 0;
  if (/(cover|package|front|box|keyart|poster|jacket)/.test(base)) score += 100;
  else if (/(main|title|thumbnail|thumb|icon|logo)/.test(base)) score += 50;
  if (size > 0) score += Math.min(30, Math.log10(size));
  return score;
}

async function listEntries(io, dirPath, warnings) {
  try {
    const entries = await io.readdir(dirPath, { withFileTypes: true});
    return entries
    .map((entry) =>
      typeof entry === "string"
      ? { name: entry, isDirectory: () => false, isFile: () => true}
      : entry,
    )
    .filter((entry) => entry?.name)
    .sort((a, b) => a.name.localeCompare(b.name, "ja"));
  } catch (err) {
    warnings.push({ path: dirPath, message: String(err?.message?? err)});
    return [];
  }
}

function isDirEntry(entry) {
  try {
    return typeof entry.isDirectory === "function" && entry.isDirectory();
  } catch {
    return false;
  }
}

function isFileEntry(entry) {
  try {
    if (typeof entry.isFile === "function") return entry.isFile();
  } catch {
    return false;
  }
  return!isDirEntry(entry);
}

async function statSize(io, filePath) {
  if (typeof io.stat!== "function") return 0;
  try {
    const stat = await io.stat(filePath);
    return Number(stat?.size) || 0;
  } catch {
    return 0;
  }
}

/**
 * フォルダ配下（深さ制限つき）の実行ファイル候補と画像候補を集める。
 */
async function collectFromFolder(io, folderPath, { maxDepth = 3, warnings, budget}) {
  const exes = [];
  const images = [];

  async function walk(dirPath, depth, relativeDir) {
    if (budget.remaining <= 0) return;
    const entries = await listEntries(io, dirPath, warnings);
    for (const entry of entries) {
      if (budget.remaining <= 0) return;
      budget.remaining -= 1;
      const entryPath = joinLocalPath(dirPath, entry.name);
      const relativePath = relativeDir? `${relativeDir}/${entry.name}`: entry.name;
      if (isDirEntry(entry)) {
        const lower = entry.name.toLowerCase();
        if (EXCLUDED_DIR_NAMES.has(lower) || entry.name.startsWith(".")) continue;
        if (depth < maxDepth) await walk(entryPath, depth + 1, relativePath);
        continue;
      }
      if (!isFileEntry(entry)) continue;
      const ext = extensionOf(entry.name);
      if (ext === ".exe") {
        if (isExcludedExeName(entry.name)) continue;
        exes.push({
            path: entryPath,
            name: entry.name,
            relativePath,
            depth,
            size: await statSize(io, entryPath),
          });
      } else if (IMAGE_EXTENSIONS.has(ext)) {
        const size = await statSize(io, entryPath);
        // 小さすぎる画像（アイコン素材等）はカバー候補にしない
        if (size === 0 || size >= 10 * 1024) {
          images.push({
              path: entryPath,
              name: entry.name,
              relativePath,
              size,
              score: imageScore(entry.name, size),
            });
        }
      }
    }
  }

  await walk(folderPath, 0, "");
  return { exes, images};
}

function buildCandidate(folderPath, collected) {
  const folderName = baseNameOf(folderPath);
  const titleGuess = cleanTitleGuess(folderName);
  const exeCandidates = collected.exes
  .map((exe) => ({
        ...exe,
        score: scoreExeCandidate({
            exeName: exe.name,
            folderName,
            depth: exe.depth,
            size: exe.size,
          }),
      }))
  .sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath, "ja"));
  const imageCandidates = collected.images
  .sort((a, b) => b.score - a.score || b.size - a.size)
  .slice(0, 5)
  .map(({ path, name, relativePath, size}) => ({ path, name, relativePath, size}));

  // RJコードはフォルダ名 → exe名 → 親フォルダ名の順に探す
  const rjCode = extractRjCodeFromParts([
    folderName,
    ...exeCandidates.map((exe) => exe.name),
    baseNameOf(dirNameOf(folderPath)),
  ]);

  return {
    folderPath,
    folderName,
    titleGuess,
    rjCode,
    exeCandidates,
    // 候補が1つなら確定。複数なら確認画面で選ばせる（推奨は先頭）
    selectedExePath: exeCandidates.length === 1? exeCandidates[0].path: null,
    recommendedExePath: exeCandidates[0]?.path?? null,
    needsExeSelection: exeCandidates.length > 1,
    imageCandidates,
    localImagePath: imageCandidates[0]?.path?? null,
  };
}

/**
 * ゲームフォルダ候補のディレクトリを探す。
 * 直接 exe があるフォルダがゲームフォルダ。無ければ子を辿り、
 * 複数の子に分かれる場合はカテゴリフォルダとして各子を候補にする。
 */
async function findGameDirs(io, dirPath, depth, maxDepth, warnings, budget) {
  const entries = await listEntries(io, dirPath, warnings);
  const directExes = entries.filter(
    (entry) =>
    isFileEntry(entry) &&
    extensionOf(entry.name) === ".exe" &&
    !isExcludedExeName(entry.name),
  );
  if (directExes.length) return [dirPath];
  if (depth >= maxDepth) return [];

  const childDirs = entries.filter(
    (entry) =>
    isDirEntry(entry) &&
    !EXCLUDED_DIR_NAMES.has(entry.name.toLowerCase()) &&
    !entry.name.startsWith("."),
  );
  const groups = [];
  for (const child of childDirs) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    const found = await findGameDirs(
      io,
      joinLocalPath(dirPath, child.name),
      depth + 1,
      maxDepth,
      warnings,
      budget,
    );
    groups.push(...found);
  }
  if (groups.length === 1) {
    const only = groups[0];
    // bin/ 等の汎用フォルダや深い階層の場合は親をゲームフォルダとして扱う
    if (GENERIC_DIR_NAMES.has(baseNameOf(only).toLowerCase())) {
      return [dirPath];
    }
    return groups;
  }
  return groups;
}

/**
 * フォルダを走査してローカルゲーム候補を返す。
 *
 * @param {object} options
 * @param {string} options.rootPath 指定フォルダ
 * @param {object} [options.fs] 注入用ファイルシステム
 * @param {number} [options.maxDepth] ゲームフォルダ探索の深さ（既定3）
 * @returns {Promise<{rootPath:string, candidates:object[], warnings:object[]}>}
 */
export async function scanLocalFolder({ rootPath, fs, maxDepth = 3} = {}) {
  if (!rootPath || typeof rootPath!== "string") {
    throw new TypeError("scanLocalFolder: rootPath is required");
  }
  const io = fs?? fsPromises;
  const warnings = [];
  const budget = { remaining: 20000};

  const rootEntries = await listEntries(io, rootPath, warnings);
  const rootDirectExes = rootEntries.filter(
    (entry) =>
    isFileEntry(entry) &&
    extensionOf(entry.name) === ".exe" &&
    !isExcludedExeName(entry.name),
  );
  const childDirs = rootEntries.filter(
    (entry) =>
    isDirEntry(entry) &&
    !EXCLUDED_DIR_NAMES.has(entry.name.toLowerCase()) &&
    !entry.name.startsWith("."),
  );

  let gameDirs = [];
  if (rootDirectExes.length) {
    // ルート直下に exe がある場合: ルート自体がゲームか、
    // 子フォルダにゲームが並ぶコレクションかを見分ける。
    const childGameDirs = [];
    for (const child of childDirs) {
      const found = await findGameDirs(
        io,
        joinLocalPath(rootPath, child.name),
        1,
        maxDepth,
        warnings,
        budget,
      );
      childGameDirs.push(...found);
    }
    const rootName = normalizeForCompare(cleanTitleGuess(baseNameOf(rootPath)));
    const rootExeMatches = rootDirectExes.some((entry) => {
        const exeBase = normalizeForCompare(entry.name.replace(/\.exe$/i, ""));
        return exeBase && rootName && (exeBase === rootName || rootName.includes(exeBase));
      });
    if (childGameDirs.length >= 2 &&!rootExeMatches) {
      gameDirs = childGameDirs;
      warnings.push({
          path: rootPath,
          message: "ルート直下の実行ファイルはコレクション側のものとして候補から外しました。",
        });
    } else {
      gameDirs = [rootPath];
    }
  } else {
    for (const child of childDirs) {
      const found = await findGameDirs(
        io,
        joinLocalPath(rootPath, child.name),
        1,
        maxDepth,
        warnings,
        budget,
      );
      gameDirs.push(...found);
    }
  }

  const seen = new Set();
  const candidates = [];
  for (const gameDir of gameDirs) {
    const key = gameDir.replace(/[\\/]+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const collected = await collectFromFolder(io, gameDir, {
        maxDepth: 3,
        warnings,
        budget,
      });
    if (!collected.exes.length) continue;
    candidates.push(buildCandidate(gameDir, collected));
    if (candidates.length >= 500) {
      warnings.push({ path: rootPath, message: "候補が多すぎるため500件で打ち切りました。"});
      break;
    }
  }
  candidates.sort((a, b) => a.titleGuess.localeCompare(b.titleGuess, "ja"));
  return { rootPath, candidates, warnings};
}

/**
 * 個別追加（ファイル選択・ドラッグ＆ドロップ）用の候補を1件作る。
 * タイトル推定は親フォルダ名（汎用名なら exe 名）。
 */
export async function candidateFromExePath({ exePath, fs} = {}) {
  if (!exePath || typeof exePath!== "string") {
    throw new TypeError("candidateFromExePath: exePath is required");
  }
  const io = fs?? fsPromises;
  const warnings = [];
  const folderPath = dirNameOf(exePath);
  const folderName = baseNameOf(folderPath);
  const exeName = baseNameOf(exePath);
  const collected = await collectFromFolder(io, folderPath, {
      maxDepth: 1,
      warnings,
      budget: { remaining: 2000},
    });
  const candidate = buildCandidate(folderPath, {
      exes: [
        {
          path: exePath,
          name: exeName,
          relativePath: exeName,
          depth: 0,
          size: await statSize(io, exePath),
        },
      ],
      images: collected.images,
    });
  if (GENERIC_DIR_NAMES.has(folderName.toLowerCase())) {
    candidate.titleGuess = cleanTitleGuess(exeName.replace(/\.exe$/i, ""));
  }
  // 個別追加は exe パスの各階層（祖先フォルダ含む）からも探す
  candidate.rjCode = candidate.rjCode ?? extractRjCodeFromPath(exePath);
  return candidate;
}
