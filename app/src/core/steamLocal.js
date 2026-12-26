/**
 * Steam のローカルファイルを読み、インストール済みゲームを検出する。
 *
 * - <Steam>/steamapps/libraryfolders.vdf（旧: config/libraryfolders.vdf）
 *   からライブラリフォルダ一覧を取得
 * - 各ライブラリの steamapps/appmanifest_<appid>.acf を読み、
 *   appid / name / installdir / StateFlags を抽出
 * - Steamworks Common Redistributables や Proton 等のツール類は除外
 *
 * ファイルシステムは注入可能（テストではフェイクを渡す）。
 * 既定は node:fs/promises。注入する場合は
 *   readFile(path, "utf8") => Promise<string>
 *   readdir(path) => Promise<string[]>（名前の配列）
 * の2つを持つオブジェクトを渡すこと。
 */
import { parseVdf, getCaseInsensitive } from "./vdf.js";

/** ゲームではないツール類の appid */
export const TOOL_APPIDS = new Set([
  228980, // Steamworks Common Redistributables
  1070560, // Steam Linux Runtime 1.0 (scout)
  1391110, // Steam Linux Runtime 2.0 (soldier)
  1628350, // Steam Linux Runtime 3.0 (sniper)
  1493710, // Proton Experimental
]);

const TOOL_NAME_PATTERN =
  /^(Proton\b|Steam Linux Runtime\b|Steamworks Common Redistributables$)/i;

/** StateFlags のビット: 4 = FullyInstalled */
export const STATE_FULLY_INSTALLED = 4;

/**
 * @param {number} appid
 * @param {string} [name]
 * @returns {boolean} ツール類なら true
 */
export function isToolApp(appid, name = "") {
  return TOOL_APPIDS.has(appid) || TOOL_NAME_PATTERN.test(name ?? "");
}

/**
 * libraryfolders.vdf のテキストからライブラリパス一覧を取り出す。
 * 新形式（"0" { "path" "..." }）と旧形式（"1" "D:\\SteamLibrary"）の両対応。
 *
 * @param {string} text
 * @returns {{path: string, label: string|null}[]}
 */
export function parseLibraryFolders(text) {
  const root = parseVdf(text);
  const container = getCaseInsensitive(root, "libraryfolders") ?? root;
  const libraries = [];
  const seen = new Set();

  for (const [key, value] of Object.entries(container)) {
    if (!/^\d+$/.test(key)) continue;
    let path = null;
    let label = null;
    if (typeof value === "string") {
      path = value;
    } else if (value && typeof value === "object") {
      path = getCaseInsensitive(value, "path") ?? null;
      label = getCaseInsensitive(value, "label") || null;
    }
    if (!path) continue;
    const normalized = path.replace(/[\\/]+$/, "");
    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    libraries.push({ path: normalized, label });
  }
  return libraries;
}

/**
 * appmanifest_*.acf のテキストを1件分パースする。
 *
 * @param {string} text
 * @returns {{appid:number, name:string, installdir:string,
 *            stateFlags:number|null, fullyInstalled:boolean}|null}
 *          appid が取れない場合は null
 */
export function parseAppManifest(text) {
  const root = parseVdf(text);
  const state = getCaseInsensitive(root, "AppState") ?? root;
  const appid = Number.parseInt(getCaseInsensitive(state, "appid"), 10);
  if (!Number.isInteger(appid) || appid <= 0) return null;

  const rawFlags = getCaseInsensitive(state, "StateFlags");
  const stateFlags =
    rawFlags === undefined ? null : Number.parseInt(rawFlags, 10);

  return {
    appid,
    name: getCaseInsensitive(state, "name") ?? "",
    installdir: getCaseInsensitive(state, "installdir") ?? "",
    stateFlags: Number.isNaN(stateFlags) ? null : stateFlags,
    // StateFlags が無い古い形式はインストール済みとみなす
    fullyInstalled:
      stateFlags === null || (stateFlags & STATE_FULLY_INSTALLED) !== 0,
  };
}

/** Windows パスかどうかで区切り文字を選んで結合する（Linux 上のテストでも壊れない） */
export function joinPath(base, ...parts) {
  const isWindows = /^[a-zA-Z]:[\\/]/.test(base) || base.includes("\\");
  const sep = isWindows ? "\\" : "/";
  const cleaned = [base.replace(/[\\/]+$/, "")];
  for (const part of parts) {
    cleaned.push(String(part).replace(/^[\\/]+|[\\/]+$/g, ""));
  }
  return cleaned.filter(Boolean).join(sep);
}

async function defaultFs() {
  const fs = await import("node:fs/promises");
  return {
    readFile: (path, encoding) => fs.readFile(path, encoding),
    readdir: (path) => fs.readdir(path),
  };
}

/**
 * Steam フォルダを走査して、ライブラリとインストール済みゲームを返す。
 * 読めないファイル・壊れたマニフェストは warnings に集めて全体は止めない。
 *
 * @param {object} options
 * @param {string} options.steamPath Steam のインストールフォルダ
 * @param {{readFile:Function, readdir:Function}} [options.fs] 注入用ファイルシステム
 * @returns {Promise<{steamPath:string,
 *   libraries:{path:string,label:string|null}[],
 *   games:object[], warnings:{path:string,message:string}[]}>}
 */
export async function scanSteamLocal({ steamPath, fs } = {}) {
  if (!steamPath || typeof steamPath !== "string") {
    throw new TypeError("scanSteamLocal: steamPath is required");
  }
  const io = fs ?? (await defaultFs());
  const warnings = [];

  // libraryfolders.vdf は新旧2か所にある。両方読んで統合する。
  const candidates = [
    joinPath(steamPath, "steamapps", "libraryfolders.vdf"),
    joinPath(steamPath, "config", "libraryfolders.vdf"),
  ];
  const libraryMap = new Map();
  const addLibrary = (path, label = null) => {
    const key = path.replace(/[\\/]+$/, "").toLowerCase();
    if (!libraryMap.has(key)) {
      libraryMap.set(key, { path: path.replace(/[\\/]+$/, ""), label });
    }
  };
  addLibrary(steamPath);

  let foundAny = false;
  for (const candidate of candidates) {
    try {
      const text = await io.readFile(candidate, "utf8");
      foundAny = true;
      for (const lib of parseLibraryFolders(text)) {
        addLibrary(lib.path, lib.label);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        warnings.push({ path: candidate, message: String(err?.message ?? err) });
      }
    }
  }
  if (!foundAny) {
    warnings.push({
      path: steamPath,
      message: "libraryfolders.vdf が見つかりませんでした。Steam フォルダ自体だけを走査します。",
    });
  }

  const libraries = [...libraryMap.values()];
  const games = [];
  const seenAppids = new Set();

  for (const library of libraries) {
    const steamappsDir = joinPath(library.path, "steamapps");
    let entries;
    try {
      entries = await io.readdir(steamappsDir);
    } catch (err) {
      warnings.push({ path: steamappsDir, message: String(err?.message ?? err) });
      continue;
    }
    const manifestNames = entries
      .map((entry) => (typeof entry === "string" ? entry : entry?.name))
      .filter((name) => name && /^appmanifest_\d+\.acf$/i.test(name))
      .sort();

    for (const name of manifestNames) {
      const manifestPath = joinPath(steamappsDir, name);
      let parsed;
      try {
        parsed = parseAppManifest(await io.readFile(manifestPath, "utf8"));
      } catch (err) {
        warnings.push({ path: manifestPath, message: String(err?.message ?? err) });
        continue;
      }
      if (!parsed) {
        warnings.push({ path: manifestPath, message: "appid を読み取れませんでした" });
        continue;
      }
      if (!parsed.fullyInstalled) continue; // ダウンロード途中など
      if (isToolApp(parsed.appid, parsed.name)) continue;
      if (seenAppids.has(parsed.appid)) continue;
      seenAppids.add(parsed.appid);
      games.push({
        ...parsed,
        libraryPath: library.path,
        manifestPath,
        installPath: parsed.installdir
          ? joinPath(steamappsDir, "common", parsed.installdir)
          : null,
      });
    }
  }

  games.sort((a, b) => a.name.localeCompare(b.name, "ja"));
  return { steamPath, libraries, games, warnings };
}
