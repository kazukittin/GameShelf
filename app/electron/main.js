/**
 * Electron メインプロセス。
 *
 * - BrowserWindow（nodeIntegration 無効 / contextIsolation 有効 / sandbox）
 * - IPC:
 *   app:bootstrap            UI状態・ユーザー状態・設定有無を返す
 *   steam:scan-local         ローカル走査＋所有キャッシュ＋メタデータキャッシュを統合
 *   steam:import             所有ゲーム取得（保存済みキー可）→ 統合
 *   steam:fetch-metadata     appdetails 1件（キャッシュ優先）
 *   steam:fetch-metadata-batch  未取得分を逐次取得し、進捗をイベントで流す
 *   game:launch / game:install  steam:// 導線＋最終起動・状態更新
 *   state:set-status         プレイ状態の保存
 *   state:set-daily-done     デイリー完了チェックの保存（完了日を記録）
 *   state:save-ui            フィルター・並び替え・サイドバー開閉の保存
 *   settings:save / settings:clear  APIキー（safeStorage 暗号化）と SteamID の保存/削除
 *   local:*                ローカルゲームのスキャン・登録・起動・削除・メタデータ照合
 *   auto-detect:*          監視フォルダ・PC内RJ探索（進捗は auto-detect:event）
 * - 永続化は userData 配下の JSON（state / metadata-cache / library-cache / credentials / local-games）
 * - Steam パス検出: Windows レジストリ（win32 のみ、execFile で安全に実行）
 *   環境変数 STEAM_PATH があればそれを優先（開発・検証用）
 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  safeStorage,
  shell,
} from "electron";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { scanSteamLocal } from "../src/core/steamLocal.js";
import { fetchOwnedGames, SteamApiError } from "../src/core/steamApi.js";
import {
  fetchAppMetadata,
  fetchMetadataBatch,
} from "../src/core/steamMetadata.js";
import { mergeSteamGames } from "../src/core/merge.js";
import { createJsonStore } from "../src/core/jsonStore.js";
import {
  emptyMetadataCache,
  appidsToFetch,
  getCachedMetadata,
  metadataByAppId,
  recordMetadataFailure,
  recordMetadataSuccess,
} from "../src/core/metadataCache.js";
import {
  scanLocalFolder,
  candidateFromExePath,
  localGameIdForPath,
  baseNameOf,
  dirNameOf,
} from "../src/core/localScan.js";
import { fetchLocalMetadataCandidates } from "../src/core/localMetadata.js";
import {
  fetchDlsiteMetadata,
  extractRjCode,
  extractRjCodeFromPath,
  isRjCode,
  dlsiteProductUrl,
} from "../src/core/dlsiteMetadata.js";
import {
  normalizeWatchFolders,
  addWatchFolder,
  removeWatchFolder,
  candidateKey,
  partitionWatchCandidates,
  mergePendingCandidates,
  candidateDriveLetters,
  driveRootsFromLetters,
  searchRjFolders,
  scanWatchFolders,
  selectionForAutoCandidate,
  pathKeyOf,
} from "../src/core/autoDetect.js";
import {
  LAUNCHER_CATALOG,
  catalogEntryById,
  matchCatalogForRecord,
  launcherDismissKey,
  parseUninstallEntries,
  expandEnvPath,
  planLauncherDetection,
  metadataForCatalog,
  resolveLauncherCoverUrl,
  coverImageExtension,
  isAcceptableCoverImage,
  COVER_MAX_BYTES,
} from "../src/core/launcherCatalog.js";
import {
  coverCacheBaseName,
  metadataCoverCacheState,
  launcherCoverCacheState,
} from "../src/core/coverCache.js";
import {
  ELEVATED_LAUNCH_SCRIPT,
  shouldRunAsAdmin,
  elevatedLaunchErrorMessage,
} from "../src/core/elevatedLaunch.js";
// library.js は classic script 形式（globalThis 公開）。デイリー完了日の
// 日付キー計算を renderer / テストと共通化するため副作用 import で読む
import "../src/core/library.js";

const { localDateKey } = globalThis.GameShelfLibrary;

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/*
 * userData の保存先を固定する。
 * 開発時（npm start）は package.json の name "game-shelf" 由来で
 * %APPDATA%\game-shelf になるが、パッケージ後（exe）は productName
 * "Game Shelf" 由来で %APPDATA%\Game Shelf に変わり、設定・ライブラリ・
 * 監視フォルダが消えたように見えてしまう。どちらでも同じ場所を使う。
 * （表示名・ウィンドウタイトルは "Game Shelf" のまま）
 */
app.setPath("userData", path.join(app.getPath("appData"), "game-shelf"));

/**
 * ウィンドウアイコンのパス。electron/icon.png はアプリに同梱される。
 * パッケージ時は asarUnpack で展開されるため、asar 内パスを
 * app.asar.unpacked 側へ読み替える（ネイティブAPIは asar 内を読めない）。
 */
function windowIconPath() {
  const iconPath = path.join(__dirname, "icon.png");
  const unpacked = iconPath.replace(
    `app.asar${path.sep}`,
    `app.asar.unpacked${path.sep}`,
  );
  return existsSync(unpacked) ? unpacked : iconPath;
}

/* ---------- 永続化ストア ---------- */

let stateStore; // {version, games:{[id]:{status,lastLaunchedAt,firstSeenAt,hidden,runAsAdmin,dailyDoneDate}}, ui:{}}
let metadataStore; // metadataCache 形式
let libraryStore; // {version, owned:{fetchedAt, steamId, games} | null}
let credentialsStore; // {steamId, encryptedApiKey(base64) | null}
let localStore; // {version, games:[ローカルゲームレコード]}
let autoDetectStore; // {version, watchFolders, pendingCandidates, dismissedKeys, lastWatchScanAt, lastPcSearchAt}

function initStores() {
  const userData = app.getPath("userData");
  stateStore = createJsonStore({
    filePath: path.join(userData, "state.json"),
    defaultValue: { version: 1, games: {}, ui: {} },
  });
  metadataStore = createJsonStore({
    filePath: path.join(userData, "metadata-cache.json"),
    defaultValue: emptyMetadataCache(),
  });
  libraryStore = createJsonStore({
    filePath: path.join(userData, "library-cache.json"),
    defaultValue: { version: 1, owned: null },
  });
  credentialsStore = createJsonStore({
    filePath: path.join(userData, "credentials.json"),
    defaultValue: { steamId: "", encryptedApiKey: null },
  });
  localStore = createJsonStore({
    filePath: path.join(userData, "local-games.json"),
    defaultValue: { version: 1, games: [] },
  });
  autoDetectStore = createJsonStore({
    filePath: path.join(userData, "auto-detect.json"),
    defaultValue: {
      version: 1,
      watchFolders: [],
      pendingCandidates: [],
      dismissedKeys: [],
      lastWatchScanAt: null,
      lastPcSearchAt: null,
    },
  });
  return Promise.all([
    stateStore.load(),
    metadataStore.load(),
    libraryStore.load(),
    credentialsStore.load(),
    localStore.load(),
    autoDetectStore.load(),
  ]);
}

/** ゲームごとのユーザー状態エントリを取得（無ければ作る） */
function userEntry(id) {
  const state = stateStore.get();
  if (!state.games || typeof state.games !== "object") state.games = {};
  if (!state.games[id]) state.games[id] = {};
  return state.games[id];
}

/**
 * 統合済みゲームに addedAt（初回確認日時）を付け、初見分を state に記録する。
 * 並び替え「追加日順」の材料になる。
 */
function annotateAddedAt(games) {
  const now = new Date().toISOString();
  let changed = false;
  for (const game of games) {
    const entry = userEntry(game.id);
    if (!entry.firstSeenAt) {
      entry.firstSeenAt = now;
      changed = true;
    }
    game.addedAt = game.addedAt || entry.firstSeenAt;
  }
  if (changed) stateStore.update(() => {});
  return games;
}

/* ---------- 資格情報 ---------- */

function settingsSummary() {
  const cred = credentialsStore.get();
  return {
    steamId: cred.steamId || "",
    hasApiKey: Boolean(cred.encryptedApiKey),
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
  };
}

function saveCredentials({ apiKey, steamId }) {
  const cred = credentialsStore.get();
  if (typeof steamId === "string" && steamId.trim()) {
    cred.steamId = steamId.trim();
  }
  let keySaved = Boolean(cred.encryptedApiKey);
  if (typeof apiKey === "string" && apiKey.trim()) {
    if (safeStorage.isEncryptionAvailable()) {
      cred.encryptedApiKey = safeStorage
        .encryptString(apiKey.trim())
        .toString("base64");
      keySaved = true;
    } else {
      // 暗号化できない環境では平文保存しない
      cred.encryptedApiKey = null;
      keySaved = false;
    }
  }
  credentialsStore.update(() => {});
  return keySaved;
}

function loadSavedApiKey() {
  const cred = credentialsStore.get();
  if (!cred.encryptedApiKey) return "";
  try {
    return safeStorage.decryptString(
      Buffer.from(cred.encryptedApiKey, "base64"),
    );
  } catch {
    throw new SteamApiError(
      "credentials-unreadable",
      "保存済みのAPIキーを読み取れませんでした。設定から入力し直してください。",
    );
  }
}

/* ---------- IPC 共通 ---------- */

/** IPC の戻り値を {ok, data|error} に統一する（エラーコードを落とさない） */
async function handle(fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: err instanceof SteamApiError ? err.code : "internal-error",
        message: String(err?.message ?? err),
        status: err?.status ?? null,
      },
    };
  }
}

function assertString(value, name, maxLength = 512) {
  if (typeof value !== "string" || value.length > maxLength) {
    throw new SteamApiError("invalid-argument", `${name} の形式が正しくありません。`);
  }
  return value;
}

function assertAppid(value) {
  const appid = Number(value);
  if (!Number.isInteger(appid) || appid <= 0 || appid > 2 ** 31) {
    throw new SteamApiError("invalid-argument", "appid が正しくありません。");
  }
  return appid;
}

/* ---------- Steam ローカル走査 ---------- */

/**
 * Windows レジストリから Steam のインストールフォルダを検出する。
 * win32 以外では null。reg.exe は execFile で引数配列渡し（シェル不使用）。
 */
async function detectSteamPathFromRegistry() {
  if (process.platform !== "win32") return null;
  const queries = [
    ["HKCU\\Software\\Valve\\Steam", "SteamPath"],
    ["HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam", "InstallPath"],
    ["HKLM\\SOFTWARE\\Valve\\Steam", "InstallPath"],
  ];
  for (const [key, valueName] of queries) {
    try {
      const { stdout } = await execFileAsync("reg.exe", [
        "query",
        key,
        "/v",
        valueName,
      ]);
      // 例: "    SteamPath    REG_SZ    c:/program files (x86)/steam"
      const match = stdout.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)\s*$/m);
      if (match) return match[1].trim().replace(/\//g, "\\");
    } catch {
      // 次の候補へ
    }
  }
  return null;
}

async function resolveSteamPath(explicitPath) {
  if (explicitPath) return assertString(explicitPath, "steamPath", 1024);
  if (process.env.STEAM_PATH) return process.env.STEAM_PATH;
  return detectSteamPathFromRegistry();
}

async function scanLocal(explicitPath) {
  const steamPath = await resolveSteamPath(explicitPath);
  if (!steamPath) {
    throw new SteamApiError(
      "steam-not-found",
      "Steam のインストールフォルダを検出できませんでした。",
    );
  }
  return scanSteamLocal({ steamPath });
}

/* 直近スキャンのSteamゲーム（独自ランチャー検出の重複判定用） */
let lastSteamGames = [];

/** ローカル走査結果と所有キャッシュ・メタデータキャッシュを統合する */
function buildLibrary(local) {
  const ownedCache = libraryStore.get().owned;
  const games = mergeSteamGames({
    owned: ownedCache?.games ?? [],
    installed: local.games,
    metadataByAppId: metadataByAppId(metadataStore.get()),
  });
  lastSteamGames = games;
  return {
    games: annotateAddedAt([...games, ...localUnifiedGames()]),
    userGames: stateStore.get().games ?? {},
    libraries: local.libraries,
    warnings: local.warnings,
    ownedFromCache: Boolean(ownedCache),
    ownedFetchedAt: ownedCache?.fetchedAt ?? null,
    scannedAt: new Date().toISOString(),
  };
}

/* ---------- メタデータ一括取得 ---------- */

let metadataQueue = Promise.resolve();

function fetchMetadataBatchQueued(sender, appids) {
  const run = async () => {
    const cache = metadataStore.get();
    const targets = appidsToFetch(cache, appids);
    let fetched = 0;
    let failed = 0;
    await fetchMetadataBatch(targets, {
      // appdetails のレート制限（目安 200件/5分）を超えない間隔
      delayMs: 1000,
      onProgress: (done, total, appid, metadata) => {
        if (metadata) {
          recordMetadataSuccess(cache, appid, metadata);
          fetched += 1;
        } else {
          recordMetadataFailure(cache, appid);
          failed += 1;
        }
        metadataStore.update(() => {});
        if (!sender.isDestroyed()) {
          sender.send("steam:metadata-progress", {
            done,
            total,
            appid,
            metadata,
          });
        }
      },
    });
    await metadataStore.flush().catch(() => {});
    return {
      requested: appids.length,
      targeted: targets.length,
      fetched,
      failed,
      skipped: appids.length - targets.length,
    };
  };
  // 同時実行を避けて直列化する（レート制限対策）
  const result = metadataQueue.then(run, run);
  metadataQueue = result.catch(() => {});
  return result;
}


/* ---------- ローカルゲーム ---------- */

function sanitizeLocalStore() {
  const store = localStore.get();
  if (!Array.isArray(store.games)) store.games = [];
  store.games = store.games.filter(
    (record) =>
      record &&
      typeof record.id === "string" &&
      typeof record.exePath === "string",
  );
}

function localRecords() {
  const store = localStore.get();
  if (!Array.isArray(store.games)) store.games = [];
  return store.games;
}

function findLocalRecord(id) {
  return localRecords().find((record) => record.id === id) ?? null;
}

function pathKey(filePath) {
  return String(filePath).replace(/\//g, "\\").toLowerCase();
}

/** ローカルレコードを統一モデルにする */
function localUnified(record) {
  const metadata = record.metadata ?? null;
  const exeExists = Boolean(record.exePath && existsSync(record.exePath));
  // 旧レコード（rjCode未保存）でもパスから拾って遡及適用の対象にする
  const rjCode =
    record.rjCode ??
    metadata?.rjCode ??
    extractRjCodeFromPath(record.exePath) ??
    extractRjCode(record.folderPath) ??
    extractRjCode(record.titleGuess) ??
    null;
  return {
    id: record.id,
    source: "local",
    appid: null,
    name: record.name || record.titleGuess || baseNameOf(record.exePath ?? ""),
    owned: false,
    installed: exeExists,
    installDir: null,
    installPath: record.folderPath ?? null,
    libraryPath: null,
    exePath: record.exePath,
    workDir: record.workDir,
    folderPath: record.folderPath ?? null,
    localImagePath: record.localImagePath ?? null,
    localImageUrl: record.localImagePath
      ? `gameshelf-local://image/${encodeURIComponent(record.id)}`
      : null,
    localIconUrl: `gameshelf-local://icon/${encodeURIComponent(record.id)}`,
    playtimeMinutes: 0,
    playtime2WeeksMinutes: 0,
    lastPlayedAt: null,
    iconUrl: null,
    description: metadata?.description ?? "",
    descriptionLang: metadata?.descriptionLang ?? null,
    genres: metadata?.genres ?? [],
    categories: [],
    developers: metadata?.developers ?? [],
    publishers: metadata?.publishers ?? [],
    releaseDate: metadata?.releaseDate ?? null,
    // カバーは userData にキャッシュしてプロトコル経由で出す。
    // 未キャッシュの間はメタデータのリモートURLを直接表示する（フォールバック）
    coverUrl: record.coverCachePath
      ? `gameshelf-local://cover/${encodeURIComponent(record.id)}`
      : metadata?.coverUrl ?? null,
    coverCached: Boolean(record.coverCachePath),
    coverRemoteUrl: metadata?.coverUrl ?? null,
    heroUrl: metadata?.heroUrl ?? null,
    headerUrl: metadata?.headerUrl ?? null,
    capsuleUrl: metadata?.capsuleUrl ?? null,
    metadataLoaded: Boolean(metadata),
    metadataSource: metadata?.source ?? null,
    launcherId: record.launcherId ?? null,
    launcherPublisher:
      metadata?.source === "launcher" ? metadata.developers?.[0] ?? null : null,
    rjCode,
    circleName:
      metadata?.circleName ??
      (metadata?.source === "dlsite" ? metadata.developers?.[0] ?? null : null),
    productUrl:
      metadata?.productUrl ?? (rjCode ? dlsiteProductUrl(rjCode) : null),
    // 攻略サイトURLはカタログの現在値を優先する（保存済みメタデータより新しい）
    wikiUrl:
      (record.launcherId
        ? catalogEntryById(record.launcherId)?.wikiUrl
        : null) ??
      metadata?.wikiUrl ??
      null,
    metadataStatus: record.metadataStatus ?? "pending",
    metadataCandidates: record.metadataCandidates ?? [],
    needsCheck: Boolean(record.needsCheck),
    addedAt: record.addedAt ?? null,
  };
}

function localUnifiedGames() {
  return localRecords().map(localUnified);
}

/** スキャン候補に登録済みフラグを付ける（exeパス or RJコード一致） */
function annotateRegistered(candidates) {
  const registered = new Map(
    localRecords().map((record) => [pathKey(record.exePath), record.id]),
  );
  const registeredRj = new Map(
    localRecords()
      .filter((record) => record.rjCode)
      .map((record) => [record.rjCode, record.id]),
  );
  for (const candidate of candidates) {
    for (const exe of candidate.exeCandidates) {
      exe.registeredId = registered.get(pathKey(exe.path)) ?? null;
    }
    candidate.registeredRjId = candidate.rjCode
      ? registeredRj.get(candidate.rjCode) ?? null
      : null;
    candidate.alreadyRegistered =
      Boolean(candidate.registeredRjId) ||
      (candidate.exeCandidates.length > 0 &&
        candidate.exeCandidates.every((exe) => exe.registeredId));
  }
  return candidates;
}

async function assertExePath(value) {
  const exePath = assertString(value ?? "", "exePath", 1024);
  if (!/\.exe$/i.test(exePath)) {
    throw new SteamApiError("invalid-argument", "実行ファイル（.exe）を指定してください。");
  }
  let stat;
  try {
    stat = await fsPromises.stat(exePath);
  } catch {
    throw new SteamApiError("not-found", `実行ファイルが見つかりません: ${exePath}`);
  }
  if (!stat.isFile()) {
    throw new SteamApiError("invalid-argument", "実行ファイル（.exe）を指定してください。");
  }
  return exePath;
}

async function assertDirPath(value) {
  const dirPath = assertString(value ?? "", "folderPath", 1024);
  let stat;
  try {
    stat = await fsPromises.stat(dirPath);
  } catch {
    throw new SteamApiError("not-found", `フォルダが見つかりません: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new SteamApiError("invalid-argument", "フォルダを指定してください。");
  }
  return dirPath;
}

async function validLocalImagePath(value) {
  if (!value) return null;
  const imagePath = assertString(value, "localImagePath", 1024);
  if (!/\.(jpe?g|png|webp|bmp|gif)$/i.test(imagePath)) return null;
  try {
    const stat = await fsPromises.stat(imagePath);
    return stat.isFile() ? imagePath : null;
  } catch {
    return null;
  }
}

/**
 * Windows の実行ファイルのバージョン情報（ProductName / FileDescription）を読む。
 * パスは環境変数で渡し、コマンド文字列へ埋め込まない。失敗時は空。
 */
async function readExeVersionInfo(exePath) {
  if (process.platform !== "win32") return {};
  const script =
    "$item = Get-Item -LiteralPath $env:GAME_SHELF_EXE_PATH; " +
    "$v = $item.VersionInfo; " +
    "[pscustomobject]@{ productName = $v.ProductName; " +
    "fileDescription = $v.FileDescription; companyName = $v.CompanyName } | " +
    "ConvertTo-Json -Compress";
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        timeout: 5000,
        windowsHide: true,
        env: { ...process.env, GAME_SHELF_EXE_PATH: exePath },
      },
    );
    const parsed = JSON.parse(stdout.trim() || "{}");
    return {
      productName: parsed.productName || null,
      fileDescription: parsed.fileDescription || null,
      companyName: parsed.companyName || null,
    };
  } catch {
    return {};
  }
}

/** 登録済みになった候補を要確認（pending）から外す */
function prunePendingForAdded(addedRecords) {
  if (!addedRecords.length || !autoDetectStore) return;
  const store = autoDetectStore.get();
  if (!Array.isArray(store.pendingCandidates) || !store.pendingCandidates.length) return;
  const addedExe = new Set(addedRecords.map((r) => pathKey(r.exePath)));
  const addedFolder = new Set(
    addedRecords.map((r) => pathKey(r.folderPath ?? "")),
  );
  const addedRj = new Set(addedRecords.map((r) => r.rjCode).filter(Boolean));
  const before = store.pendingCandidates.length;
  store.pendingCandidates = store.pendingCandidates.filter((candidate) => {
    if (candidate.rjCode && addedRj.has(candidate.rjCode)) return false;
    if (addedFolder.has(pathKey(candidate.folderPath ?? ""))) return false;
    return !(candidate.exeCandidates ?? []).some((exe) =>
      addedExe.has(pathKey(exe.path)),
    );
  });
  if (store.pendingCandidates.length !== before) autoDetectStore.update(() => {});
}

/** 確定した候補をローカルゲームとして登録する */
async function registerLocalSelections(selections, { skipVersionInfo = false } = {}) {
  if (!Array.isArray(selections) || selections.length > 500) {
    throw new SteamApiError("invalid-argument", "登録候補の形式が正しくありません。");
  }
  const records = localRecords();
  const existing = new Map(records.map((r) => [pathKey(r.exePath), r]));
  const existingRj = new Map(
    records.filter((r) => r.rjCode).map((r) => [r.rjCode, r]),
  );
  const added = [];
  const skipped = [];
  const validated = [];
  for (const selection of selections) {
    validated.push({
      selection,
      exePath: await assertExePath(selection?.exePath),
    });
  }
  for (const { selection, exePath } of validated) {
    // RJコードは selection 優先、無ければパス・タイトル推定から抽出する
    const rjCode =
      (isRjCode(selection?.rjCode) ? selection.rjCode : null) ??
      extractRjCodeFromPath(exePath) ??
      extractRjCode(selection?.folderPath) ??
      extractRjCode(selection?.titleGuess);
    if (existing.has(pathKey(exePath)) || (rjCode && existingRj.has(rjCode))) {
      skipped.push({ exePath, rjCode, reason: "already-registered" });
      continue;
    }
    const folderPath = selection?.folderPath
      ? assertString(selection.folderPath, "folderPath", 1024)
      : dirNameOf(exePath);
    const titleGuess =
      assertString(selection?.titleGuess ?? "", "titleGuess", 256).trim() ||
      baseNameOf(folderPath);
    // 自動検出（RJ確定）ではバージョン情報は不要なので PowerShell 起動を省く
    const hints = skipVersionInfo ? {} : await readExeVersionInfo(exePath);
    const record = {
      id: localGameIdForPath(exePath),
      name: titleGuess,
      titleGuess,
      rjCode,
      exePath,
      workDir: dirNameOf(exePath),
      folderPath,
      localImagePath: await validLocalImagePath(selection?.localImagePath),
      addedAt: new Date().toISOString(),
      hints,
      metadata: null,
      metadataCandidates: [],
      metadataStatus: "pending",
      metadataCheckedAt: null,
      needsCheck: false,
    };
    records.push(record);
    existing.set(pathKey(exePath), record);
    if (rjCode) existingRj.set(rjCode, record);
    added.push(record);
  }
  if (added.length) localStore.update(() => {});
  prunePendingForAdded(added);
  return {
    added: added.map(localUnified),
    skipped,
    userGames: stateStore.get().games ?? {},
  };
}

/** ドロップ・選択されたパス（フォルダ／exe）を候補に変換する */
async function prepareLocalPaths(paths) {
  if (!Array.isArray(paths) || paths.length > 100) {
    throw new SteamApiError("invalid-argument", "パスの形式が正しくありません。");
  }
  const candidates = [];
  const warnings = [];
  for (const rawPath of paths) {
    const targetPath = assertString(rawPath ?? "", "path", 1024);
    let stat;
    try {
      stat = await fsPromises.stat(targetPath);
    } catch {
      warnings.push({ path: targetPath, message: "見つかりませんでした" });
      continue;
    }
    if (stat.isDirectory()) {
      const scanned = await scanLocalFolder({ rootPath: targetPath });
      candidates.push(...scanned.candidates);
      warnings.push(...scanned.warnings);
    } else if (/\.exe$/i.test(targetPath)) {
      candidates.push(await candidateFromExePath({ exePath: targetPath }));
    } else {
      warnings.push({ path: targetPath, message: ".exe かフォルダをドロップしてね" });
    }
  }
  return { candidates: annotateRegistered(candidates), warnings };
}

/* ローカルメタデータ取得（直列化してレート制限を避ける） */
let localMetadataQueue = Promise.resolve();

/** レコードのRJコードを解決する（保存値 → exeパス → フォルダ → タイトル） */
function resolveRecordRjCode(record) {
  return (
    (isRjCode(record.rjCode) ? record.rjCode : null) ??
    extractRjCodeFromPath(record.exePath) ??
    extractRjCode(record.folderPath) ??
    extractRjCode(record.titleGuess) ??
    extractRjCode(record.name)
  );
}

const COVER_FETCH_HEADERS = { "User-Agent": "GameShelf/0.1 (personal library app)" };

/**
 * カバー画像をダウンロードして userData/covers/ にキャッシュする。
 * CSPを緩めず gameshelf-local: で出す。失敗時は例外を投げる。
 * @returns {Promise<string>} 保存先パス
 */
async function downloadCoverImage(imageUrl, baseName) {
  const imageRes = await fetch(imageUrl, {
    headers: COVER_FETCH_HEADERS,
    signal: AbortSignal.timeout(15000),
    redirect: "follow",
  });
  if (!imageRes.ok) throw new Error(`HTTP ${imageRes.status}`);
  const contentType = imageRes.headers.get("content-type") ?? "";
  const declaredLength = Number(imageRes.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > COVER_MAX_BYTES) {
    throw new Error("カバー画像が大きすぎます");
  }
  const body = Buffer.from(await imageRes.arrayBuffer());
  if (!isAcceptableCoverImage({ contentType, byteLength: body.length })) {
    throw new Error("カバー画像の形式・サイズが不正です");
  }
  const coversDir = path.join(app.getPath("userData"), "covers");
  await fsPromises.mkdir(coversDir, { recursive: true });
  const filePath = path.join(
    coversDir,
    `${baseName}${coverImageExtension(contentType)}`,
  );
  await fsPromises.writeFile(filePath, body);
  return filePath;
}

/** 古いキャッシュファイルが残っていれば消す（拡張子が変わった場合の掃除） */
async function removeStaleCoverFile(record, keepPath) {
  const oldPath = record.coverCachePath;
  if (!oldPath || oldPath === keepPath) return;
  const coversDir = path.resolve(path.join(app.getPath("userData"), "covers"));
  const resolved = path.resolve(oldPath);
  if (!resolved.startsWith(coversDir + path.sep)) return;
  await fsPromises.unlink(resolved).catch(() => {});
}

/**
 * 独自ランチャーのカバーを取得してキャッシュする。
 * カタログに coverUrl（直接指定）があればそれを優先し、無ければ
 * 公式サイトの og:image 等から抽出する。直接指定が記録済み
 * coverSourceUrl と違う場合は、キャッシュがあっても再取得する
 * （カバー差し替え）。失敗時は既存カバーを消さず残し、coverFailedAt を
 * 記録して1時間は再試行しない（force 時を除く）。
 */
async function fetchLauncherCover(record, entry, { force = false } = {}) {
  const state = launcherCoverCacheState(record, entry, {
    force,
    cacheExists: Boolean(
      record.coverCachePath && existsSync(record.coverCachePath),
    ),
  });
  if (state !== "fetch") return state === "cached";
  const directUrl = resolveLauncherCoverUrl(entry, null);
  try {
    let imageUrl = directUrl;
    if (!imageUrl) {
      const pageRes = await fetch(entry.officialUrl, {
        headers: COVER_FETCH_HEADERS,
        signal: AbortSignal.timeout(10000),
        redirect: "follow",
      });
      if (!pageRes.ok) throw new Error(`HTTP ${pageRes.status}`);
      const html = (await pageRes.text()).slice(0, 2 * 1024 * 1024);
      imageUrl = resolveLauncherCoverUrl(
        entry,
        html,
        pageRes.url || entry.officialUrl,
      );
    }
    if (!imageUrl) throw new Error("カバー画像URLが見つかりません");
    const filePath = await downloadCoverImage(imageUrl, entry.id);
    await removeStaleCoverFile(record, filePath);
    record.coverCachePath = filePath;
    record.coverSourceUrl = imageUrl;
    record.coverFailedAt = null;
    record.coverFailedSourceUrl = null;
    return true;
  } catch {
    // 既存カバー（coverCachePath / coverSourceUrl）は消さずに残す
    record.coverFailedAt = new Date().toISOString();
    record.coverFailedSourceUrl = directUrl ?? entry.officialUrl;
    return false;
  }
}

/**
 * メタデータ確定済みローカルゲーム（Steam照合/VNDB/DLsite）のカバーを
 * coverUrl からダウンロードしてキャッシュする。要確認の候補は対象外。
 * 失敗時はリモートURL表示のまま、1時間後に再試行する。
 */
async function fetchMetadataCover(record, { force = false } = {}) {
  const state = metadataCoverCacheState(record, {
    force,
    cacheExists: Boolean(
      record.coverCachePath && existsSync(record.coverCachePath),
    ),
  });
  if (state !== "fetch") return state === "cached";
  const coverUrl = record.metadata.coverUrl;
  try {
    const filePath = await downloadCoverImage(
      coverUrl,
      coverCacheBaseName(record.id),
    );
    await removeStaleCoverFile(record, filePath);
    record.coverCachePath = filePath;
    record.coverSourceUrl = coverUrl;
    record.coverFailedAt = null;
    record.coverFailedSourceUrl = null;
    return true;
  } catch {
    // 取得元が変わっているのに失敗したら、古い（別作品の）カバーは出さない
    if (record.coverSourceUrl && record.coverSourceUrl !== coverUrl) {
      await removeStaleCoverFile(record, null);
      record.coverCachePath = null;
      record.coverSourceUrl = null;
    }
    record.coverFailedAt = new Date().toISOString();
    record.coverFailedSourceUrl = coverUrl;
    return false;
  }
}

async function fetchLocalMetadataForRecord(record, { force = false, sender } = {}) {
  const status = record.metadataStatus ?? "pending";
  // 既登録分への遡及適用: RJコードがあってDLsite未取得なら、状態によらず引く
  // （手動適用・要確認解除済みのものは本人の判断を尊重して上書きしない）
  const rjCode = resolveRecordRjCode(record);
  if (rjCode && record.rjCode !== rjCode) {
    record.rjCode = rjCode;
    localStore.update(() => {});
  }
  // 独自ランチャー（ブルアカ・NIKKE等）はカタログのメタデータを確定適用する。
  // Steam/VNDB照合では埋まらないため、照合より優先する（RJ品はDLsite優先）。
  const launcherEntry = rjCode ? null : matchCatalogForRecord(record);
  if (
    launcherEntry &&
    status !== "dismissed" &&
    (record.launcherId || status !== "manual")
  ) {
    const alreadyApplied =
      record.metadata?.source === "launcher" &&
      record.launcherId === launcherEntry.id;
    // カバー未キャッシュ、またはカタログ coverUrl と取得元が違う
    // （カバー差し替え）場合は取得対象にする
    const coverNeedsFetch =
      launcherCoverCacheState(record, launcherEntry, {
        cacheExists: Boolean(
          record.coverCachePath && existsSync(record.coverCachePath),
        ),
      }) === "fetch";
    if (force || !alreadyApplied || coverNeedsFetch) {
      record.launcherId = launcherEntry.id;
      record.metadata = metadataForCatalog(launcherEntry);
      record.metadataCandidates = [record.metadata];
      record.name = launcherEntry.title;
      record.needsCheck = false;
      record.metadataStatus = "launcher";
      record.metadataCheckedAt = new Date().toISOString();
      await fetchLauncherCover(record, launcherEntry, { force });
      if (!localRecords().includes(record)) return localUnified(record);
      localStore.update(() => {});
      const game = localUnified(record);
      if (sender && !sender.isDestroyed()) {
        sender.send("local:metadata-progress", { id: record.id, game });
      }
      return game;
    }
    return localUnified(record);
  }
  const needsDlsite =
    Boolean(rjCode) &&
    record.metadata?.source !== "dlsite" &&
    status !== "manual" &&
    status !== "dismissed";
  if (!force && !needsDlsite && status !== "pending" && status !== "failed") {
    // メタデータ確定済みでもカバーだけ欠けていれば取得する（既登録分の遡及）
    const coverState = metadataCoverCacheState(record, {
      cacheExists: Boolean(
        record.coverCachePath && existsSync(record.coverCachePath),
      ),
    });
    if (coverState === "fetch") {
      await fetchMetadataCover(record);
      if (!localRecords().includes(record)) return localUnified(record);
      localStore.update(() => {});
      const game = localUnified(record);
      if (sender && !sender.isDestroyed()) {
        sender.send("local:metadata-progress", { id: record.id, game });
      }
      return game;
    }
    return localUnified(record);
  }
  if (!force && status === "failed" && record.metadataCheckedAt && !needsDlsite) {
    const elapsed = Date.now() - Date.parse(record.metadataCheckedAt);
    if (elapsed < 60 * 60 * 1000) return localUnified(record);
  }
  if (force || !record.hints?.productName) {
    record.hints = { ...(record.hints ?? {}), ...(await readExeVersionInfo(record.exePath)) };
  }

  const finish = async () => {
    // 確定したメタデータのカバーをキャッシュする（要確認の候補は対象外）。
    // force（情報再取得）では再ダウンロードする
    await fetchMetadataCover(record, { force });
    if (!localRecords().includes(record)) return localUnified(record);
    localStore.update(() => {});
    const game = localUnified(record);
    if (sender && !sender.isDestroyed()) {
      sender.send("local:metadata-progress", { id: record.id, game });
    }
    return game;
  };

  // RJコードがある場合は Steam/VNDB 照合より優先して DLsite から取得する。
  // コード一致なので信頼度は確定扱い（要確認にしない）。
  let dlsiteErrors = [];
  if (rjCode && (force || needsDlsite)) {
    const failedRecently =
      !force &&
      record.dlsiteFailedAt &&
      Date.now() - Date.parse(record.dlsiteFailedAt) < 60 * 60 * 1000;
    if (!failedRecently) {
      const { metadata, errors } = await fetchDlsiteMetadata(rjCode);
      dlsiteErrors = errors;
      if (!localRecords().includes(record)) return localUnified(record);
      if (metadata) {
        record.metadata = metadata;
        record.metadataCandidates = [metadata];
        record.name = metadata.title || record.name;
        record.needsCheck = false;
        record.metadataStatus = "dlsite";
        record.metadataCheckedAt = new Date().toISOString();
        record.dlsiteFailedAt = null;
        return await finish();
      }
      record.dlsiteFailedAt = new Date().toISOString();
      localStore.update(() => {});
      // 既に Steam/VNDB の情報が入っている場合は上書きせず、次回また DLsite を試す
      if (record.metadata) return await finish();
    } else if (record.metadata) {
      return localUnified(record);
    }
  }

  const { candidates, decision, errors } = await fetchLocalMetadataCandidates({
    title: record.titleGuess || record.name,
    exeName: baseNameOf(record.exePath),
    productName: record.hints?.productName,
    fileDescription: record.hints?.fileDescription,
  });
  if (!localRecords().includes(record)) return localUnified(record);
  record.metadataCandidates = candidates;
  record.metadataCheckedAt = new Date().toISOString();
  if (decision.status === "auto" && decision.selected) {
    record.metadata = decision.selected;
    record.name = decision.selected.title || record.name;
    record.needsCheck = false;
    record.metadataStatus = "auto";
  } else if (candidates.length) {
    record.needsCheck = true;
    record.metadataStatus = "check";
  } else if (errors.length + dlsiteErrors.length >= 2) {
    record.needsCheck = true;
    record.metadataStatus = "failed";
  } else {
    record.needsCheck = true;
    record.metadataStatus = "none";
  }
  return await finish();
}

function fetchLocalMetadataBatchQueued(sender, ids, force) {
  const run = async () => {
    const games = [];
    for (const id of ids) {
      const record = findLocalRecord(id);
      if (!record) continue;
      games.push(await fetchLocalMetadataForRecord(record, { force, sender }));
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await localStore.flush().catch(() => {});
    return { games };
  };
  const result = localMetadataQueue.then(run, run);
  localMetadataQueue = result.catch(() => {});
  return result;
}

/**
 * ローカル画像・exeアイコン配信用プロトコル。
 * 登録済みローカルゲームの画像だけを返す（任意パスは読めない）。
 */
function registerLocalProtocol() {
  protocol.handle("gameshelf-local", async (request) => {
    try {
      const url = new URL(request.url);
      // standard スキームでは gameshelf-local://cover/<id> の cover がホストになる。
      // 旧形式 gameshelf-local:///cover/<id> も念のため受ける。
      const segments = url.pathname.split("/").filter(Boolean);
      const kind = url.host || segments[0] || "";
      const rawId = url.host ? segments[0] : segments[1];
      const id = decodeURIComponent(rawId ?? "");
      const record = findLocalRecord(id);
      if (!record) return new Response("not found", { status: 404 });
      if (kind === "image") {
        if (!record.localImagePath) return new Response("not found", { status: 404 });
        const stat = await fsPromises.stat(record.localImagePath);
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024) {
          return new Response("not found", { status: 404 });
        }
        const mime = {
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".png": "image/png",
          ".webp": "image/webp",
          ".bmp": "image/bmp",
          ".gif": "image/gif",
        }[path.extname(record.localImagePath).toLowerCase()];
        if (!mime) return new Response("not found", { status: 404 });
        const body = await fsPromises.readFile(record.localImagePath);
        return new Response(body, {
          headers: { "Content-Type": mime, "Cache-Control": "no-cache" },
        });
      }
      if (kind === "cover") {
        // 独自ランチャーの公式カバーキャッシュ（userData 配下のみ）
        if (!record.coverCachePath) return new Response("not found", { status: 404 });
        const coversDir = path.join(app.getPath("userData"), "covers");
        const resolved = path.resolve(record.coverCachePath);
        if (!resolved.startsWith(path.resolve(coversDir) + path.sep)) {
          return new Response("not found", { status: 404 });
        }
        const stat = await fsPromises.stat(resolved);
        if (!stat.isFile() || stat.size > COVER_MAX_BYTES) {
          return new Response("not found", { status: 404 });
        }
        const mime = {
          ".jpg": "image/jpeg",
          ".png": "image/png",
          ".webp": "image/webp",
          ".gif": "image/gif",
        }[path.extname(resolved).toLowerCase()];
        if (!mime) return new Response("not found", { status: 404 });
        const body = await fsPromises.readFile(resolved);
        return new Response(body, {
          headers: { "Content-Type": mime, "Cache-Control": "no-cache" },
        });
      }
      if (kind === "icon") {
        if (!existsSync(record.exePath)) return new Response("not found", { status: 404 });
        const icon = await app.getFileIcon(record.exePath, { size: "large" });
        return new Response(icon.toPNG(), {
          headers: { "Content-Type": "image/png", "Cache-Control": "no-cache" },
        });
      }
      return new Response("not found", { status: 404 });
    } catch {
      return new Response("not found", { status: 404 });
    }
  });
}


/* ---------- 自動検出（監視フォルダ＋PC内RJ探索） ---------- */

function sanitizeAutoDetectStore() {
  const store = autoDetectStore.get();
  store.watchFolders = normalizeWatchFolders(store.watchFolders);
  store.pendingCandidates = (
    Array.isArray(store.pendingCandidates) ? store.pendingCandidates : []
  ).filter(
    (candidate) =>
      candidate &&
      typeof candidate.folderPath === "string" &&
      Array.isArray(candidate.exeCandidates),
  );
  store.dismissedKeys = (
    Array.isArray(store.dismissedKeys) ? store.dismissedKeys : []
  )
    .filter((key) => typeof key === "string")
    .slice(-1000);
}

function autoDetectSummary() {
  const store = autoDetectStore.get();
  return {
    watchFolders: normalizeWatchFolders(store.watchFolders),
    pendingCount: (store.pendingCandidates ?? []).length,
    lastWatchScanAt: store.lastWatchScanAt ?? null,
    lastPcSearchAt: store.lastPcSearchAt ?? null,
    pcSearchRunning: Boolean(pcSearchState?.running),
  };
}

/** 監視フォルダ一覧に存在確認を付けた状態（設定画面表示用） */
async function watchFolderStatuses() {
  const folders = normalizeWatchFolders(autoDetectStore.get().watchFolders);
  const statuses = [];
  for (const folder of folders) {
    try {
      const stat = await fsPromises.stat(folder);
      statuses.push({
        path: folder,
        exists: stat.isDirectory(),
        error: stat.isDirectory() ? null : "フォルダではありません",
      });
    } catch (err) {
      statuses.push({
        path: folder,
        exists: false,
        error:
          err?.code === "ENOENT"
            ? "見つかりません（移動・削除・ドライブ未接続）"
            : String(err?.message ?? err),
      });
    }
  }
  return statuses;
}

function sendAutoDetectEvent(sender, payload) {
  if (sender && !sender.isDestroyed()) {
    sender.send("auto-detect:event", payload);
  }
}

/* 監視スキャンとPC内探索は同時に走らせない（登録の競合防止） */
let autoDetectQueue = Promise.resolve();
function queueAutoDetect(fn) {
  const result = autoDetectQueue.then(fn, fn);
  autoDetectQueue = result.catch(() => {});
  return result;
}

/**
 * 監視フォルダをスキャンし、RJ検出分を自動登録＋メタデータ取得、
 * RJでない新規候補を要確認（pending）として保存する。
 * UI表示はブロックせず、結果はイベントでも流す。
 */

/**
 * 自動検出分の登録。1件の失敗（exeが消えた等）で全体を落とさず、
 * バッチが失敗したら1件ずつ試して成功分だけ登録する。
 */
async function registerAutoSelections(selections) {
  try {
    const data = await registerLocalSelections(selections, {
      skipVersionInfo: true,
    });
    return { added: data.added, skippedCount: data.skipped.length, failedCount: 0 };
  } catch {
    const added = [];
    let skippedCount = 0;
    let failedCount = 0;
    for (const selection of selections) {
      try {
        const data = await registerLocalSelections([selection], {
          skipVersionInfo: true,
        });
        added.push(...data.added);
        skippedCount += data.skipped.length;
      } catch {
        failedCount += 1;
      }
    }
    return { added, skippedCount, failedCount };
  }
}

/* ---------- 独自ランチャーゲームの自動検出 ---------- */

/**
 * Windowsのアンインストール情報（HKLM/HKCU、WOW6432Node含む）を読む。
 * 固定スクリプトのみでユーザー入力を埋め込まない。失敗時は空配列。
 */
async function readUninstallEntries() {
  if (process.platform !== "win32") return [];
  const script =
    "$paths = @(" +
    "'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
    "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
    "'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); " +
    "Get-ItemProperty $paths -ErrorAction SilentlyContinue | " +
    "Where-Object { $_.DisplayName } | " +
    "Select-Object DisplayName, InstallLocation, DisplayIcon, Publisher, UninstallString | " +
    "ConvertTo-Json -Compress -Depth 2";
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 20000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
    );
    return parseUninstallEntries(stdout);
  } catch {
    return [];
  }
}

/** 既知インストール先候補の存在確認（レジストリで見つからない場合の補完） */
async function findKnownPathHits() {
  const hits = [];
  if (process.platform !== "win32") return hits;
  for (const entry of LAUNCHER_CATALOG) {
    for (const template of entry.knownPaths ?? []) {
      const installLocation = expandEnvPath(template, process.env);
      if (!installLocation) continue;
      try {
        const stat = await fsPromises.stat(installLocation);
        if (stat.isDirectory()) {
          hits.push({ catalogId: entry.id, installLocation });
          break;
        }
      } catch {
        // 無ければ次へ
      }
    }
  }
  return hits;
}

/**
 * インストールフォルダ内（深さ2まで）から起動exeを探す。
 * カタログの exeNames 優先順＞浅い階層、の順で選ぶ。
 * 見つからなければ DisplayIcon のexe（フォルダ配下の場合のみ）。
 */
async function findLauncherExe(entry, installLocation, displayIcon) {
  const exeOrder = new Map(
    entry.exeNames.map((name, index) => [name.toLowerCase(), index]),
  );
  const found = [];
  if (installLocation) {
    let queue = [{ dir: installLocation, depth: 0 }];
    let visited = 0;
    while (queue.length && visited < 200) {
      const next = [];
      for (const { dir, depth } of queue) {
        visited += 1;
        let entries;
        try {
          entries = await fsPromises.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const item of entries) {
          const fullPath = path.join(dir, item.name);
          if (item.isFile() && exeOrder.has(item.name.toLowerCase())) {
            found.push({
              exePath: fullPath,
              order: exeOrder.get(item.name.toLowerCase()),
              depth,
            });
          } else if (item.isDirectory() && depth < 2) {
            next.push({ dir: fullPath, depth: depth + 1 });
          }
        }
      }
      queue = next;
    }
  }
  found.sort((a, b) => a.order - b.order || a.depth - b.depth);
  if (found.length) {
    return { exePath: found[0].exePath, folderPath: installLocation };
  }
  if (
    displayIcon &&
    /\.exe$/i.test(displayIcon) &&
    existsSync(displayIcon) &&
    (!installLocation ||
      pathKey(displayIcon).startsWith(pathKey(installLocation) + "\\"))
  ) {
    return {
      exePath: displayIcon,
      folderPath: installLocation ?? dirNameOf(displayIcon),
    };
  }
  return null;
}

/**
 * 独自ランチャーゲームを検出して自動登録する。
 * 既登録・削除済み（dismissed）・Steam版登録済みは見送る。
 * メタデータはカタログから確定適用し、カバーはバックグラウンド取得。
 */
async function detectLauncherGamesAndRegister(sender) {
  if (process.platform !== "win32") {
    return { added: [], addedCount: 0, skipped: [], skippedNoExeCount: 0 };
  }
  const [uninstallEntries, knownPathHits] = await Promise.all([
    readUninstallEntries(),
    findKnownPathHits(),
  ]);
  const ownedGames = libraryStore.get().owned?.games ?? [];
  const plan = planLauncherDetection({
    uninstallEntries,
    knownPathHits,
    existingRecords: localRecords(),
    dismissedKeys: autoDetectStore.get().dismissedKeys ?? [],
    steamGames: [...lastSteamGames, ...ownedGames],
  });

  const records = localRecords();
  const added = [];
  let skippedNoExeCount = 0;
  for (const detection of plan.toRegister) {
    const entry = detection.entry;
    const located = await findLauncherExe(
      entry,
      detection.installLocation,
      detection.displayIcon,
    );
    if (!located) {
      // exeが特定できないものは登録せず、次回また試す（dismissedにはしない）
      skippedNoExeCount += 1;
      continue;
    }
    if (records.some((r) => pathKey(r.exePath) === pathKey(located.exePath))) {
      continue;
    }
    const metadata = metadataForCatalog(entry);
    const record = {
      id: localGameIdForPath(located.exePath),
      name: entry.title,
      titleGuess: entry.title,
      rjCode: null,
      launcherId: entry.id,
      exePath: located.exePath,
      workDir: dirNameOf(located.exePath),
      folderPath: located.folderPath,
      localImagePath: null,
      coverCachePath: null,
      coverFailedAt: null,
      addedAt: new Date().toISOString(),
      hints: {},
      metadata,
      metadataCandidates: [metadata],
      metadataStatus: "launcher",
      metadataCheckedAt: new Date().toISOString(),
      needsCheck: false,
    };
    records.push(record);
    added.push(record);
  }
  if (added.length) {
    localStore.update(() => {});
    prunePendingForAdded(added);
    // カバー取得はバックグラウンドで（進捗は local:metadata-progress）
    fetchLocalMetadataBatchQueued(
      sender,
      added.map((record) => record.id),
      false,
    ).catch(() => {});
  }
  const store = autoDetectStore.get();
  store.lastLauncherScanAt = new Date().toISOString();
  autoDetectStore.update(() => {});
  return {
    added: added.map(localUnified),
    addedCount: added.length,
    skipped: plan.skipped,
    skippedNoExeCount,
  };
}

function scanWatchFoldersAndRegister(sender, reason = "manual") {
  return queueAutoDetect(async () => {
    const store = autoDetectStore.get();
    const folders = normalizeWatchFolders(store.watchFolders);
    sendAutoDetectEvent(sender, { kind: "watch-start", reason });
    // 独自ランチャーゲームの検出は監視フォルダの有無によらず毎回行う
    const launcher = await detectLauncherGamesAndRegister(sender).catch(
      () => ({ added: [], addedCount: 0 }),
    );
    if (!folders.length) {
      const result = {
        added: launcher.added,
        addedCount: launcher.addedCount,
        launcherAddedCount: launcher.addedCount,
        skippedCount: 0,
        pendingCount: (store.pendingCandidates ?? []).length,
        pendingNewCount: 0,
        folders: [],
        warnings: [],
        reason,
      };
      sendAutoDetectEvent(sender, { kind: "watch-result", ...result });
      return result;
    }
    const scanned = await scanWatchFolders({ folders });
    const candidates = annotateRegistered(scanned.candidates);
    const partitioned = partitionWatchCandidates(candidates, {
      pendingKeys: (store.pendingCandidates ?? []).map(candidateKey),
      dismissedKeys: store.dismissedKeys ?? [],
    });

    let added = [];
    let skippedCount = 0;
    if (partitioned.auto.length) {
      const data = await registerAutoSelections(
        partitioned.auto.map(selectionForAutoCandidate),
      );
      added = data.added;
      skippedCount = data.skippedCount + data.failedCount;
    }

    store.watchFolders = folders;
    store.pendingCandidates = mergePendingCandidates(store.pendingCandidates, {
      scannedOkFolders: scanned.folders.filter((f) => f.ok).map((f) => f.path),
      freshPending: [...partitioned.pendingNew, ...partitioned.pendingKnown],
    });
    store.lastWatchScanAt = new Date().toISOString();
    autoDetectStore.update(() => {});

    if (added.length) {
      // メタデータ取得はバックグラウンドで（進捗は local:metadata-progress）
      fetchLocalMetadataBatchQueued(
        sender,
        added.map((game) => game.id),
        false,
      ).catch(() => {});
    }

    const result = {
      added: [...launcher.added, ...added],
      addedCount: launcher.addedCount + added.length,
      launcherAddedCount: launcher.addedCount,
      skippedCount,
      pendingCount: store.pendingCandidates.length,
      pendingNewCount: partitioned.pendingNew.length,
      folders: scanned.folders,
      warnings: scanned.warnings,
      reason,
    };
    sendAutoDetectEvent(sender, { kind: "watch-result", ...result });
    return result;
  });
}

/** アクセスできるドライブ（C:〜Z:）のルート一覧。win32 以外は空 */
async function enumerateDriveRoots() {
  if (process.platform !== "win32") return [];
  const letters = [];
  for (const letter of candidateDriveLetters()) {
    try {
      const stat = await Promise.race([
        fsPromises.stat(`${letter}:\\`),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), 1500),
        ),
      ]);
      if (stat.isDirectory()) letters.push(letter);
    } catch {
      // 存在しない／応答しないドライブは飛ばす
    }
  }
  return driveRootsFromLetters(letters);
}

let pcSearchState = null; // {running, cancelRequested}

/**
 * PC内RJ探索。全ドライブを走査し、見つけたRJゲームを逐次登録する。
 * キャンセルしても見つけた分は登録済みのまま残る。
 */
function runPcRjSearch(sender) {
  if (pcSearchState?.running) {
    throw new SteamApiError("busy", "PC内探索はすでに実行中だよ。");
  }
  pcSearchState = { running: true, cancelRequested: false };
  return queueAutoDetect(async () => {
    const added = [];
    let skippedCount = 0;
    let buffer = [];
    let lastProgressAt = 0;
    let lastFound = -1;

    const flushBuffer = async () => {
      if (!buffer.length) return;
      const batch = buffer;
      buffer = [];
      const { auto, alreadyRegistered } = partitionWatchCandidates(batch);
      skippedCount += alreadyRegistered.length;
      if (!auto.length) return;
      const data = await registerAutoSelections(
        auto.map(selectionForAutoCandidate),
      );
      skippedCount += data.skippedCount + data.failedCount;
      if (data.added.length) {
        added.push(...data.added);
        sendAutoDetectEvent(sender, {
          kind: "pc-added",
          added: data.added,
          addedCount: added.length,
        });
        fetchLocalMetadataBatchQueued(
          sender,
          data.added.map((game) => game.id),
          false,
        ).catch(() => {});
      }
    };

    try {
      if (pcSearchState.cancelRequested) {
        const summary = {
          canceled: true,
          truncated: false,
          scannedDirs: 0,
          foundFolders: 0,
          foundCandidates: 0,
          added,
          addedCount: 0,
          skippedCount,
          roots: [],
          warnings: [],
          pendingCount: (autoDetectStore.get().pendingCandidates ?? []).length,
        };
        sendAutoDetectEvent(sender, { kind: "pc-result", ...summary });
        return summary;
      }
      const roots = await enumerateDriveRoots();
      if (!roots.length) {
        throw new SteamApiError(
          "not-supported",
          "探索できるドライブが見つからなかったよ（Windows専用機能）。",
        );
      }
      sendAutoDetectEvent(sender, { kind: "pc-start", roots });
      const result = await searchRjFolders({
        roots,
        // 登録済みゲームのフォルダ配下は降りない
        skipPaths: localRecords()
          .flatMap((record) => [record.folderPath, dirNameOf(record.exePath)])
          .filter(Boolean),
        shouldCancel: () => pcSearchState.cancelRequested,
        onProgress: (progress) => {
          const now = Date.now();
          if (
            progress.foundCandidates === lastFound &&
            now - lastProgressAt < 250
          ) {
            return;
          }
          lastProgressAt = now;
          lastFound = progress.foundCandidates;
          sendAutoDetectEvent(sender, {
            kind: "pc-progress",
            ...progress,
            addedCount: added.length,
          });
        },
        onCandidates: async (found) => {
          buffer.push(...annotateRegistered(found));
          if (buffer.length >= 10) await flushBuffer();
        },
      });
      await flushBuffer();

      const store = autoDetectStore.get();
      store.lastPcSearchAt = new Date().toISOString();
      autoDetectStore.update(() => {});

      const summary = {
        canceled: result.canceled,
        truncated: result.truncated,
        scannedDirs: result.scannedDirs,
        foundFolders: result.foundFolders,
        foundCandidates: result.candidates.length,
        added,
        addedCount: added.length,
        skippedCount,
        roots,
        warnings: result.warnings.slice(0, 20),
        pendingCount: (store.pendingCandidates ?? []).length,
      };
      sendAutoDetectEvent(sender, { kind: "pc-result", ...summary });
      return summary;
    } finally {
      pcSearchState.running = false;
    }
  });
}

/* ---------- IPC 登録 ---------- */

const VALID_STATUSES = new Set(["playing", "unplayed", "cleared", "paused"]);

/**
 * ローカルゲームを起動する。実際に起動が始まったら解決し、失敗したら投げる。
 * runAsAdmin（win32 のみ）では PowerShell Start-Process -Verb RunAs で UAC 昇格する。
 * パスは環境変数渡しでコマンド文字列に埋め込まない。昇格した子プロセスは
 * 直接監視できないため、PowerShell の終了コードで成否を判定する
 * （UAC で「いいえ」を選ぶと Start-Process が失敗して非ゼロ終了になる）。
 * win32 以外では通常起動にフォールバックする。
 */
async function launchLocalExe(exePath, workDir, entry) {
  if (shouldRunAsAdmin(entry, process.platform)) {
    try {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", ELEVATED_LAUNCH_SCRIPT],
        {
          // UAC 確認を待つため長め。プロンプト放置時はここで打ち切る
          timeout: 180000,
          windowsHide: true,
          env: {
            ...process.env,
            GAME_SHELF_EXE_PATH: exePath,
            GAME_SHELF_WORK_DIR: workDir,
          },
        },
      );
    } catch (err) {
      throw new SteamApiError(
        "launch-failed",
        elevatedLaunchErrorMessage(err?.stderr ?? err?.message),
      );
    }
    return;
  }
  const child = spawn(exePath, [], {
    cwd: workDir,
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.on("error", () => {});
  child.unref();
}

function registerIpc() {
  ipcMain.handle("app:bootstrap", () =>
    handle(async () => ({
      ui: stateStore.get().ui ?? {},
      userGames: stateStore.get().games ?? {},
      settings: settingsSummary(),
      hasOwnedCache: Boolean(libraryStore.get().owned),
      autoDetect: autoDetectSummary(),
    })),
  );

  ipcMain.handle("steam:scan-local", (_event, args = {}) =>
    handle(async () => {
      try {
        return buildLibrary(await scanLocal(args?.steamPath));
      } catch (err) {
        // Steam が見つからなくてもローカルゲームは表示する
        return {
          ...buildLibrary({ games: [], libraries: [], warnings: [] }),
          scanError: String(err?.message ?? err),
        };
      }
    }),
  );

  ipcMain.handle("steam:import", (_event, args = {}) =>
    handle(async () => {
      const apiKeyInput = assertString(args?.apiKey ?? "", "apiKey", 128).trim();
      const steamIdInput = assertString(args?.steamId ?? "", "steamId", 32).trim();
      const apiKey = apiKeyInput || loadSavedApiKey();
      const steamId = steamIdInput || credentialsStore.get().steamId || "";

      const [owned, local] = await Promise.all([
        fetchOwnedGames({ apiKey, steamId }),
        scanLocal(args?.steamPath).catch((err) => ({
          games: [],
          libraries: [],
          warnings: [{ path: "", message: String(err?.message ?? err) }],
        })),
      ]);

      // 成功したら所有リストと資格情報を保存し、次回起動時も未インストール分を出す
      libraryStore.set({
        version: 1,
        owned: {
          fetchedAt: new Date().toISOString(),
          steamId,
          games: owned.games,
        },
      });
      const keySaved = saveCredentials({ apiKey: apiKeyInput, steamId });

      return {
        ...buildLibrary(local),
        gameCount: owned.gameCount,
        settings: settingsSummary(),
        keySaved,
      };
    }),
  );

  ipcMain.handle("steam:fetch-metadata", (_event, args = {}) =>
    handle(async () => {
      const appid = assertAppid(args?.appid);
      const cached = getCachedMetadata(metadataStore.get(), appid);
      if (cached) return cached;
      const metadata = await fetchAppMetadata(appid);
      const cache = metadataStore.get();
      if (metadata) recordMetadataSuccess(cache, appid, metadata);
      else recordMetadataFailure(cache, appid);
      metadataStore.update(() => {});
      return metadata;
    }),
  );

  ipcMain.handle("steam:fetch-metadata-batch", (event, args = {}) =>
    handle(async () => {
      const raw = Array.isArray(args?.appids) ? args.appids : [];
      const appids = [...new Set(raw.map((v) => Number(v)))]
        .filter((appid) => Number.isInteger(appid) && appid > 0)
        .slice(0, 5000);
      return fetchMetadataBatchQueued(event.sender, appids);
    }),
  );

  ipcMain.handle("game:launch", (_event, args = {}) =>
    handle(async () => {
      const appid = assertAppid(args?.appid);
      await shell.openExternal(`steam://rungameid/${appid}`);
      const entry = userEntry(`steam:${appid}`);
      entry.lastLaunchedAt = new Date().toISOString();
      if (!entry.status || entry.status === "unplayed") {
        entry.status = "playing";
      }
      stateStore.update(() => {});
      return { id: `steam:${appid}`, entry: { ...entry } };
    }),
  );

  ipcMain.handle("game:install", (_event, args = {}) =>
    handle(async () => {
      const appid = assertAppid(args?.appid);
      await shell.openExternal(`steam://install/${appid}`);
      return { id: `steam:${appid}` };
    }),
  );

  ipcMain.handle("state:set-status", (_event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      const status = assertString(args?.status ?? "", "status", 32);
      if (!VALID_STATUSES.has(status)) {
        throw new SteamApiError("invalid-argument", "プレイ状態が正しくありません。");
      }
      const entry = userEntry(id);
      entry.status = status;
      stateStore.update(() => {});
      return { id, entry: { ...entry } };
    }),
  );

  ipcMain.handle("state:set-hidden", (_event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      const entry = userEntry(id);
      entry.hidden = Boolean(args?.hidden);
      stateStore.update(() => {});
      return { id, entry: { ...entry } };
    }),
  );

  ipcMain.handle("state:set-run-as-admin", (_event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      // 対象はローカル／独自ランチャー系のみ（Steam 経由起動は対象外）
      if (!findLocalRecord(id)) {
        throw new SteamApiError("not-found", "ローカルゲームが見つかりません。");
      }
      const entry = userEntry(id);
      entry.runAsAdmin = Boolean(args?.runAsAdmin);
      stateStore.update(() => {});
      return { id, entry: { ...entry } };
    }),
  );

  ipcMain.handle("state:set-daily-done", (_event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      // 対象は全ゲーム（Steam 含む）。完了日（ローカル日付）を記録し、
      // 日付が変われば表示側の判定で自動的に未完了へ戻る
      const entry = userEntry(id);
      entry.dailyDoneDate = args?.done ? localDateKey(new Date()) : null;
      stateStore.update(() => {});
      return { id, entry: { ...entry } };
    }),
  );

  ipcMain.handle("state:save-ui", (_event, args = {}) =>
    handle(async () => {
      const ui = args?.ui;
      if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
        throw new SteamApiError("invalid-argument", "UI状態が正しくありません。");
      }
      // 巨大な値を保存させない
      if (JSON.stringify(ui).length > 8192) {
        throw new SteamApiError("invalid-argument", "UI状態が大きすぎます。");
      }
      stateStore.get().ui = ui;
      stateStore.update(() => {});
      return { saved: true };
    }),
  );

  ipcMain.handle("settings:save", (_event, args = {}) =>
    handle(async () => {
      const apiKey = assertString(args?.apiKey ?? "", "apiKey", 128);
      const steamId = assertString(args?.steamId ?? "", "steamId", 32);
      const keySaved = saveCredentials({ apiKey, steamId });
      return { settings: settingsSummary(), keySaved };
    }),
  );

  ipcMain.handle("settings:clear", () =>
    handle(async () => {
      credentialsStore.set({ steamId: "", encryptedApiKey: null });
      return { settings: settingsSummary() };
    }),
  );

  /* ---------- ローカルゲーム IPC ---------- */

  ipcMain.handle("local:choose-folder", (event) =>
    handle(async () => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const options = {
        title: "ゲームが入っているフォルダを選ぶ",
        properties: ["openDirectory"],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths.length) {
        return { canceled: true, candidates: [], warnings: [] };
      }
      const rootPath = await assertDirPath(result.filePaths[0]);
      const scanned = await scanLocalFolder({ rootPath });
      return {
        canceled: false,
        rootPath,
        candidates: annotateRegistered(scanned.candidates),
        warnings: scanned.warnings,
      };
    }),
  );

  ipcMain.handle("local:choose-exe", (event) =>
    handle(async () => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const options = {
        title: "ゲームの実行ファイルを選ぶ",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "実行ファイル", extensions: ["exe"] }],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths.length) {
        return { canceled: true, candidates: [], warnings: [] };
      }
      const prepared = await prepareLocalPaths(result.filePaths);
      return { canceled: false, ...prepared };
    }),
  );

  ipcMain.handle("local:prepare-paths", (_event, args = {}) =>
    handle(async () => prepareLocalPaths(args?.paths)),
  );

  ipcMain.handle("local:register", (_event, args = {}) =>
    handle(async () => registerLocalSelections(args?.selections)),
  );

  ipcMain.handle("local:fetch-metadata", (event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      const record = findLocalRecord(id);
      if (!record) throw new SteamApiError("not-found", "ローカルゲームが見つかりません。");
      const game = await fetchLocalMetadataForRecord(record, {
        force: Boolean(args?.force),
        sender: event.sender,
      });
      return { game };
    }),
  );

  ipcMain.handle("local:fetch-metadata-batch", (event, args = {}) =>
    handle(async () => {
      const ids = (Array.isArray(args?.ids) ? args.ids : [])
        .filter((id) => typeof id === "string" && id.length <= 128)
        .slice(0, 500);
      return fetchLocalMetadataBatchQueued(event.sender, ids, Boolean(args?.force));
    }),
  );

  ipcMain.handle("local:apply-candidate", (event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      const candidateId = assertString(args?.candidateId ?? "", "candidateId", 128);
      const record = findLocalRecord(id);
      if (!record) throw new SteamApiError("not-found", "ローカルゲームが見つかりません。");
      const candidate = (record.metadataCandidates ?? []).find(
        (c) => c.candidateId === candidateId,
      );
      if (!candidate) {
        throw new SteamApiError("not-found", "候補が見つかりません。再取得してみてください。");
      }
      const previousCoverUrl = record.metadata?.coverUrl ?? null;
      record.metadata = candidate;
      record.name = candidate.title || record.name;
      record.needsCheck = false;
      record.metadataStatus = "manual";
      record.metadataCheckedAt = new Date().toISOString();
      if ((candidate.coverUrl ?? null) !== previousCoverUrl) {
        // 別作品のカバーが残らないようキャッシュを捨てて取り直す
        record.coverCachePath = null;
        record.coverSourceUrl = null;
        record.coverFailedAt = null;
        record.coverFailedSourceUrl = null;
      }
      localStore.update(() => {});
      // カバーキャッシュは直列化キューでバックグラウンド取得（進捗イベントで反映）
      fetchLocalMetadataBatchQueued(event.sender, [record.id], false).catch(
        () => {},
      );
      return { game: localUnified(record) };
    }),
  );

  ipcMain.handle("local:dismiss-check", (_event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      const record = findLocalRecord(id);
      if (!record) throw new SteamApiError("not-found", "ローカルゲームが見つかりません。");
      record.needsCheck = false;
      record.metadataStatus = "dismissed";
      localStore.update(() => {});
      return { game: localUnified(record) };
    }),
  );

  ipcMain.handle("local:remove", (_event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      const store = localStore.get();
      const target = findLocalRecord(id);
      const before = localRecords().length;
      store.games = localRecords().filter((record) => record.id !== id);
      if (store.games.length === before) {
        throw new SteamApiError("not-found", "ローカルゲームが見つかりません。");
      }
      localStore.update(() => {});
      // 独自ランチャーの自動検出で復活しないよう dismissed に記録する
      const launcherEntry = target ? matchCatalogForRecord(target) : null;
      if (launcherEntry) {
        const autoStore = autoDetectStore.get();
        const dismissed = new Set(autoStore.dismissedKeys ?? []);
        dismissed.add(launcherDismissKey(launcherEntry.id));
        autoStore.dismissedKeys = [...dismissed].slice(-1000);
        autoDetectStore.update(() => {});
      }
      // 状態・非表示も一緒に消す（ファイル自体は消さない）
      const state = stateStore.get();
      if (state.games) delete state.games[id];
      stateStore.update(() => {});
      return { id };
    }),
  );

  ipcMain.handle("local:launch", (_event, args = {}) =>
    handle(async () => {
      const id = assertString(args?.id ?? "", "id", 128);
      const record = findLocalRecord(id);
      if (!record) throw new SteamApiError("not-found", "ローカルゲームが見つかりません。");
      const exePath = await assertExePath(record.exePath);
      const workDir =
        record.workDir && existsSync(record.workDir) ? record.workDir : dirNameOf(exePath);
      const entry = userEntry(id);
      // 起動が実際に始まった場合だけ最終起動・プレイ中を更新する
      // （UAC キャンセル等の失敗時はここで投げて更新しない）
      await launchLocalExe(exePath, workDir, entry);
      entry.lastLaunchedAt = new Date().toISOString();
      if (!entry.status || entry.status === "unplayed") entry.status = "playing";
      stateStore.update(() => {});
      return { id, entry: { ...entry } };
    }),
  );

  /* ---------- 自動検出 IPC ---------- */

  ipcMain.handle("auto-detect:get-state", () =>
    handle(async () => ({
      ...autoDetectSummary(),
      watchFolderStatuses: await watchFolderStatuses(),
    })),
  );

  ipcMain.handle("auto-detect:add-watch-folder", (event) =>
    handle(async () => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const options = {
        title: "監視するフォルダを選ぶ（ゲームの置き場所）",
        properties: ["openDirectory"],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths.length) {
        return {
          canceled: true,
          added: false,
          ...autoDetectSummary(),
          watchFolderStatuses: await watchFolderStatuses(),
        };
      }
      const folder = await assertDirPath(result.filePaths[0]);
      const store = autoDetectStore.get();
      const { folders, added } = addWatchFolder(store.watchFolders, folder);
      store.watchFolders = folders;
      autoDetectStore.update(() => {});
      return {
        canceled: false,
        added,
        folder,
        ...autoDetectSummary(),
        watchFolderStatuses: await watchFolderStatuses(),
      };
    }),
  );

  ipcMain.handle("auto-detect:remove-watch-folder", (_event, args = {}) =>
    handle(async () => {
      const folder = assertString(args?.path ?? "", "path", 1024);
      const store = autoDetectStore.get();
      const { folders, removed } = removeWatchFolder(store.watchFolders, folder);
      store.watchFolders = folders;
      // 外した監視フォルダ配下の要確認は残さない
      store.pendingCandidates = (store.pendingCandidates ?? []).filter(
        (candidate) =>
          !pathKeyOf(candidate.folderPath).startsWith(
            pathKeyOf(folder).replace(/\\$/, "") + "\\",
          ) && pathKeyOf(candidate.folderPath) !== pathKeyOf(folder),
      );
      autoDetectStore.update(() => {});
      return {
        removed,
        ...autoDetectSummary(),
        watchFolderStatuses: await watchFolderStatuses(),
      };
    }),
  );

  ipcMain.handle("auto-detect:scan-watch", (event, args = {}) =>
    handle(async () =>
      scanWatchFoldersAndRegister(
        event.sender,
        assertString(args?.reason ?? "manual", "reason", 32),
      ),
    ),
  );

  ipcMain.handle("auto-detect:get-pending", () =>
    handle(async () => {
      const store = autoDetectStore.get();
      const candidates = annotateRegistered(store.pendingCandidates ?? []);
      // 登録済みになっていた分は要確認から落とす
      const fresh = candidates.filter((c) => !c.alreadyRegistered);
      if (fresh.length !== candidates.length) {
        store.pendingCandidates = fresh;
        autoDetectStore.update(() => {});
      }
      return { candidates: fresh, pendingCount: fresh.length };
    }),
  );

  ipcMain.handle("auto-detect:dismiss-pending", (_event, args = {}) =>
    handle(async () => {
      const store = autoDetectStore.get();
      const keys = Array.isArray(args?.keys)
        ? args.keys.filter((k) => typeof k === "string" && k.length <= 2048)
        : null;
      const target = (store.pendingCandidates ?? []).filter(
        (candidate) => !keys || keys.includes(candidateKey(candidate)),
      );
      const dismissed = new Set(store.dismissedKeys ?? []);
      for (const candidate of target) dismissed.add(candidateKey(candidate));
      store.dismissedKeys = [...dismissed].slice(-1000);
      const targetKeys = new Set(target.map(candidateKey));
      store.pendingCandidates = (store.pendingCandidates ?? []).filter(
        (candidate) => !targetKeys.has(candidateKey(candidate)),
      );
      autoDetectStore.update(() => {});
      return { dismissedCount: target.length, ...autoDetectSummary() };
    }),
  );

  ipcMain.handle("auto-detect:search-pc", (event) =>
    handle(async () => runPcRjSearch(event.sender)),
  );

  ipcMain.handle("auto-detect:cancel-pc-search", () =>
    handle(async () => {
      if (pcSearchState?.running) pcSearchState.cancelRequested = true;
      return { cancelRequested: Boolean(pcSearchState?.running) };
    }),
  );
}

/* ---------- ウィンドウ ---------- */

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: "Game Shelf",
    icon: windowIconPath(),
    autoHideMenuBar: true, // File/Edit/View… のメニューバーは出さない（2026-12-15 本人希望）
    backgroundColor: "#0e1016",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // 外部リンクは既定ブラウザへ、アプリ内遷移は禁止
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) event.preventDefault();
  });

  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  return win;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "gameshelf-local",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

app.whenReady().then(async () => {
  await initStores();
  sanitizeLocalStore();
  sanitizeAutoDetectStore();
  registerLocalProtocol();
  registerIpc();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// 終了前にデバウンス中の保存を書き切る
app.on("before-quit", (event) => {
  const stores = [
    stateStore,
    metadataStore,
    libraryStore,
    credentialsStore,
    localStore,
    autoDetectStore,
  ];
  if (stores.some((s) => !s)) return;
  event.preventDefault();
  Promise.allSettled(stores.map((s) => s.flush())).finally(() => {
    app.exit(0);
  });
});
