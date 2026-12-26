/**
 * preload: renderer へ最小限の API だけを公開する。
 * nodeIntegration 無効 / contextIsolation 有効が前提。
 * 戻り値はすべて {ok, data|error{code,message,status}} 形式。
 */
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("gameShelf", {
  /** 起動時: UI状態・ユーザー状態・設定有無 */
  bootstrap: () => ipcRenderer.invoke("app:bootstrap"),
  /** ローカル走査＋所有キャッシュ＋メタデータキャッシュを統合して返す */
  scanLocalSteam: (steamPath) =>
    ipcRenderer.invoke("steam:scan-local", { steamPath }),
  /**
   * 所有ゲーム全部を取り込む。apiKey / steamId が空なら保存済みの値を使う。
   * 成功時は所有リストと資格情報（暗号化）が保存される。
   */
  importSteam: (apiKey, steamId, steamPath) =>
    ipcRenderer.invoke("steam:import", { apiKey, steamId, steamPath }),
  /** 1件分のメタデータ（キャッシュ優先）。失敗時 data は null */
  fetchMetadata: (appid) => ipcRenderer.invoke("steam:fetch-metadata", { appid }),
  /**
   * 未取得分のメタデータを逐次取得する。
   * 1件ごとの結果は onMetadataProgress で流れてくる。
   */
  fetchMetadataBatch: (appids) =>
    ipcRenderer.invoke("steam:fetch-metadata-batch", { appids }),
  /** メタデータ取得の進捗購読。戻り値は購読解除関数 */
  onMetadataProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("steam:metadata-progress", listener);
    return () => ipcRenderer.removeListener("steam:metadata-progress", listener);
  },
  /** ゲーム起動（steam://rungameid）。最終起動と状態も更新される */
  launchGame: (appid) => ipcRenderer.invoke("game:launch", { appid }),
  /** インストール導線（steam://install） */
  installGame: (appid) => ipcRenderer.invoke("game:install", { appid }),
  /** プレイ状態を保存する */
  setStatus: (id, status) => ipcRenderer.invoke("state:set-status", { id, status }),
  setHidden: (id, hidden) => ipcRenderer.invoke("state:set-hidden", { id, hidden }),
  /** 管理者として実行の ON/OFF を保存する（ローカル／ランチャー系のみ） */
  setRunAsAdmin: (id, runAsAdmin) =>
    ipcRenderer.invoke("state:set-run-as-admin", { id, runAsAdmin }),
  /** デイリー完了チェックの ON/OFF を保存する（全ゲーム対象） */
  setDailyDone: (id, done) =>
    ipcRenderer.invoke("state:set-daily-done", { id, done }),
  /** フィルター・並び替え・サイドバー開閉などのUI状態を保存する */
  saveUiState: (ui) => ipcRenderer.invoke("state:save-ui", { ui }),
  /** APIキー（暗号化）と SteamID を保存する */
  saveSettings: (apiKey, steamId) =>
    ipcRenderer.invoke("settings:save", { apiKey, steamId }),
  /** 保存済みのAPIキーと SteamID を削除する */
  clearSettings: () => ipcRenderer.invoke("settings:clear"),

  /* ---------- ローカルゲーム ---------- */
  /** フォルダ選択ダイアログ→スキャン候補 */
  chooseLocalFolder: () => ipcRenderer.invoke("local:choose-folder"),
  /** 実行ファイル選択ダイアログ→候補 */
  chooseLocalExe: () => ipcRenderer.invoke("local:choose-exe"),
  /** ドロップされたパス（フォルダ／exe）を候補に変換 */
  prepareLocalPaths: (paths) => ipcRenderer.invoke("local:prepare-paths", { paths }),
  /** 確定した候補を登録する */
  registerLocalGames: (selections) =>
    ipcRenderer.invoke("local:register", { selections }),
  /** ローカルゲーム1件のメタデータ照合（force で再取得） */
  fetchLocalMetadata: (id, force) =>
    ipcRenderer.invoke("local:fetch-metadata", { id, force }),
  /** 複数件のメタデータ照合。進捗は onLocalMetadataProgress */
  fetchLocalMetadataBatch: (ids, force) =>
    ipcRenderer.invoke("local:fetch-metadata-batch", { ids, force }),
  onLocalMetadataProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("local:metadata-progress", listener);
    return () => ipcRenderer.removeListener("local:metadata-progress", listener);
  },
  /** 要確認候補を適用する */
  applyLocalCandidate: (id, candidateId) =>
    ipcRenderer.invoke("local:apply-candidate", { id, candidateId }),
  /** 要確認だけ外す（どれでもない） */
  dismissLocalCheck: (id) => ipcRenderer.invoke("local:dismiss-check", { id }),
  /** ライブラリから外す（ファイルは消さない） */
  removeLocalGame: (id) => ipcRenderer.invoke("local:remove", { id }),
  /** ローカルゲームを起動する（作業フォルダ指定） */
  launchLocalGame: (id) => ipcRenderer.invoke("local:launch", { id }),
  /* ---------- 自動検出（監視フォルダ＋PC内RJ探索） ---------- */
  /** 監視フォルダ・要確認件数などの状態 */
  getAutoDetectState: () => ipcRenderer.invoke("auto-detect:get-state"),
  /** フォルダ選択ダイアログ→監視フォルダに追加 */
  addWatchFolder: () => ipcRenderer.invoke("auto-detect:add-watch-folder"),
  removeWatchFolder: (path) =>
    ipcRenderer.invoke("auto-detect:remove-watch-folder", { path }),
  /** 監視フォルダを今すぐスキャン（RJは自動登録、他は要確認へ） */
  scanWatchFolders: (reason) =>
    ipcRenderer.invoke("auto-detect:scan-watch", { reason }),
  /** 要確認（自動登録しなかった新規候補）の一覧 */
  getPendingCandidates: () => ipcRenderer.invoke("auto-detect:get-pending"),
  /** 要確認を通知から外す（keys 省略で全部。以後その候補は通知しない） */
  dismissPendingCandidates: (keys) =>
    ipcRenderer.invoke("auto-detect:dismiss-pending", { keys }),
  /** PC内RJ探索を開始する。進捗は onAutoDetectEvent、完了で解決 */
  searchPcForRjGames: () => ipcRenderer.invoke("auto-detect:search-pc"),
  cancelPcSearch: () => ipcRenderer.invoke("auto-detect:cancel-pc-search"),
  /** 自動検出イベント購読（watch-result / pc-progress / pc-added / pc-result 等） */
  onAutoDetectEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("auto-detect:event", listener);
    return () => ipcRenderer.removeListener("auto-detect:event", listener);
  },
  /** ドロップされた File から実パスを得る（Electron 33 の webUtils） */
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
});
