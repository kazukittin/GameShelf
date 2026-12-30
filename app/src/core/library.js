/**
 * ライブラリ表示ロジック（絞り込み・並び替え・続きから・状態判定）。
 *
 * renderer（classic script）と Node テスト（ESM の副作用 import）の
 * 両方から使えるよう、globalThis.GameShelfLibrary に公開する形にしている。
 * Electron の file:// では ES module の相対 import が CORS で止まるため。
 */
(function (root) {
  "use strict";

  var STATUS_LABELS = {
    playing: "プレイ中",
    unplayed: "未プレイ",
    cleared: "クリア",
    paused: "中断",
  };
  var STATUS_KEYS = Object.keys(STATUS_LABELS);
  var SORT_KEYS = ["last", "daily", "playtime", "name", "added", "release"];

  function isValidStatus(status) {
    return STATUS_KEYS.indexOf(status) !== -1;
  }

  /**
   * プレイ状態を決める。ユーザーが明示設定していればそれを優先し、
   * 未設定ならプレイ時間・最終起動から推定する。
   */
  function deriveStatus(game, userEntry) {
    if (userEntry && isValidStatus(userEntry.status)) return userEntry.status;
    if ((game.playtimeMinutes || 0) > 0 || game.lastPlayedAt) return "playing";
    return "unplayed";
  }

  /** 起動時の状態遷移: 未プレイならプレイ中へ、それ以外は維持 */
  function statusOnLaunch(currentStatus) {
    return currentStatus === "unplayed" ? "playing" : currentStatus;
  }

  function toMs(value) {
    if (!value) return 0;
    var ms = typeof value === "number" ? value : Date.parse(value);
    return Number.isFinite(ms) ? ms : 0;
  }

  /** 最終起動（アプリからの起動と Steam 側の最終プレイの新しい方） */
  function effectiveLastMs(game, userEntry) {
    return Math.max(toMs(userEntry && userEntry.lastLaunchedAt), toMs(game.lastPlayedAt));
  }

  /**
   * 発売日文字列を epoch ms にする。読めなければ 0。
   * 対応: ISO / "2024年1月15日" / "15 Jan, 2024" / "Jan 15, 2024" / "2024" のみ
   */
  function parseReleaseDate(value) {
    if (!value) return 0;
    var text = String(value).trim();
    var jp = text.match(/^(\d{4})年(?:(\d{1,2})月)?(?:(\d{1,2})日)?/);
    if (jp) {
      return Date.UTC(Number(jp[1]), Number(jp[2] || 1) - 1, Number(jp[3] || 1));
    }
    var parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
    var yearOnly = text.match(/^(\d{4})$/);
    if (yearOnly) return Date.UTC(Number(yearOnly[1]), 0, 1);
    return 0;
  }

  function releaseYear(value) {
    var ms = parseReleaseDate(value);
    return ms ? new Date(ms).getUTCFullYear() : null;
  }

  /**
   * デイリー日付キー "YYYY-MM-DD"（デイリー完了日の記録・比較用）。
   * リセットは午前3時: 0:00〜2:59 は前日のキーになる。
   */
  function localDateKey(date) {
    var raw = date instanceof Date ? date : new Date(date);
    if (!Number.isFinite(raw.getTime())) return null;
    var d = new Date(raw.getTime() - 3 * 60 * 60 * 1000);
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  }

  /**
   * デイリー完了済みか。完了日（デイリー日付キー）が今日と一致するときだけ
   * true。午前3時を過ぎれば自動で未完了に戻る。
   * 未設定・不正な値・未来の日付は false。
   */
  function isDailyDone(dailyDoneDate, now) {
    if (typeof dailyDoneDate !== "string") return false;
    return dailyDoneDate === localDateKey(now || new Date());
  }

  var P5X_GUIDE_URL = "https://gamewith.jp/p5x/";
  var P5X_STEAM_APPID = 3061570;
  // 正規化済みタイトル（NFKC・小文字化・記号/空白除去後に完全一致で判定する。
  // "P5X" のような短い名前は部分一致では誤爆するため完全一致のみ）
  var P5X_NORMALIZED_TITLES = new Set([
    "p5x",
    "persona5thephantomx",
    "persona5x",
    "ペルソナ5thephantomx",
    "ペルソナ5x",
  ]);

  function normalizeGuideTitle(name) {
    return String(name || "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  }

  /** P5X（ペルソナ5: The Phantom X）かどうか。appid を最優先し、タイトルは完全一致のみ */
  function isP5X(game) {
    if (!game) return false;
    if (game.appid != null && Number(game.appid) === P5X_STEAM_APPID) return true;
    // Steam の id 表記（"steam:3061570"）しか無い場合の保険
    if (typeof game.id === "string" && game.id === "steam:" + P5X_STEAM_APPID) return true;
    var normalized = normalizeGuideTitle(game.name);
    return normalized !== "" && P5X_NORMALIZED_TITLES.has(normalized);
  }

  /**
   * 攻略サイトURLを決める。カタログの wikiUrl があればそれ、
   * カタログ品で wikiUrl が無いもの（XXMI Launcher 等）は null（ボタン非表示）、
   * それ以外（Steam・ローカル）は「<タイトル> 攻略 game8」の Google 検索URL。
   * 例外: P5X はカタログ外（Steam版）でも GameWith の専用攻略ページへ直接飛ぶ。
   */
  function guideUrlForGame(game) {
    if (!game) return null;
    if (typeof game.wikiUrl === "string" && game.wikiUrl.startsWith("https://")) {
      return game.wikiUrl;
    }
    if (isP5X(game)) return P5X_GUIDE_URL;
    if (game.launcherId) return null;
    var name = String(game.name || "").trim();
    if (!name) return null;
    return "https://www.google.com/search?q=" + encodeURIComponent(name + " 攻略 game8");
  }

  /**
   * 統一モデル＋ユーザー状態から表示用モデルを作る。
   * 以降の filter / sort はこの形を前提にする。
   * now はデイリー判定用（省略時は現在時刻）。
   */
  function annotateGame(game, userEntry, now) {
    var annotated = {};
    for (var key in game) annotated[key] = game[key];
    annotated.status = deriveStatus(game, userEntry);
    annotated.lastMs = effectiveLastMs(game, userEntry);
    annotated.addedMs = toMs(game.addedAt || (userEntry && userEntry.firstSeenAt));
    annotated.releaseMs = parseReleaseDate(game.releaseDate);
    annotated.genres = Array.isArray(game.genres) ? game.genres : [];
    annotated.needsCheck = Boolean(game.needsCheck);
    annotated.hidden = Boolean(userEntry && userEntry.hidden);
    // 管理者として実行（ローカル／ランチャー系のみ意味を持つ。初期値 false）
    annotated.runAsAdmin = Boolean(userEntry && userEntry.runAsAdmin);
    // デイリー完了チェック（全ゲーム対象。完了日が今日なら完了済み）
    annotated.dailyDoneDate =
      userEntry && typeof userEntry.dailyDoneDate === "string"
        ? userEntry.dailyDoneDate
        : null;
    annotated.dailyDone = isDailyDone(annotated.dailyDoneDate, now);
    return annotated;
  }

  function toSet(value) {
    if (!value) return new Set();
    return value instanceof Set ? value : new Set(value);
  }

  /**
   * チップ式フィルター。ジャンルは選択した全部を持つものだけ（AND）。
   * filters: {source, installedOnly, status, genre, query, checkOnly, hiddenOnly, includeHidden}
   * 非表示ゲームは通常は除外。hiddenOnly なら非表示だけ、
   * includeHidden（「すべて」棚）なら非表示も含めて全件が対象になる。
   */
  function filterGames(games, filters) {
    var f = filters || {};
    var source = toSet(f.source);
    var status = toSet(f.status);
    var genre = toSet(f.genre);
    var query = (f.query || "").trim().toLowerCase();
    return games.filter(function (g) {
      if (f.hiddenOnly ? !g.hidden : g.hidden && !f.includeHidden) return false;
      if (f.checkOnly && !g.needsCheck) return false;
      if (source.size && !source.has(g.source)) return false;
      if (f.installedOnly && !g.installed) return false;
      if (status.size && !status.has(g.status)) return false;
      if (genre.size) {
        for (var x of genre) {
          if (g.genres.indexOf(x) === -1) return false;
        }
      }
      if (query) {
        var haystack = (g.name + " " + g.genres.join(" ")).toLowerCase();
        if (haystack.indexOf(query) === -1) return false;
      }
      return true;
    });
  }

  function byName(a, b) {
    return String(a.name).localeCompare(String(b.name), "ja");
  }

  /** 並び替え（元配列は壊さない）。同値は名前順で安定させる */
  function sortGames(games, sortKey) {
    var list = games.slice();
    var comparators = {
      last: function (a, b) { return b.lastMs - a.lastMs || byName(a, b); },
      // 未デイリー順: 未完了が先、完了が後。同グループ内は最終起動の新しい順
      daily: function (a, b) {
        return (
          (a.dailyDone ? 1 : 0) - (b.dailyDone ? 1 : 0) ||
          (b.lastMs || 0) - (a.lastMs || 0) ||
          byName(a, b)
        );
      },
      playtime: function (a, b) {
        return (b.playtimeMinutes || 0) - (a.playtimeMinutes || 0) || byName(a, b);
      },
      name: byName,
      added: function (a, b) { return b.addedMs - a.addedMs || byName(a, b); },
      release: function (a, b) { return b.releaseMs - a.releaseMs || byName(a, b); },
    };
    return list.sort(comparators[sortKey] || comparators.last);
  }

  /** 続きから: インストール済みで最終起動があるものを新しい順に */
  function continueGames(games, limit) {
    return games
      .filter(function (g) { return g.installed && !g.hidden && g.lastMs > 0; })
      .sort(function (a, b) { return b.lastMs - a.lastMs || byName(a, b); })
      .slice(0, limit || 3);
  }

  function countShelves(games) {
    // total は非表示を除く全件（ライブラリ）、all は非表示含む全件（すべて棚）
    var counts = { total: 0, all: 0, playing: 0, unplayed: 0, cleared: 0, paused: 0, check: 0, hidden: 0 };
    games.forEach(function (g) {
      counts.all += 1;
      if (g.hidden) { counts.hidden += 1; return; }
      counts.total += 1;
      if (counts[g.status] !== undefined) counts[g.status] += 1;
      if (g.needsCheck) counts.check += 1;
    });
    return counts;
  }

  /** 全ジャンルを件数の多い順（同数は名前順）に */
  function allGenres(games) {
    var counts = new Map();
    games.forEach(function (g) {
      if (g.hidden) return;
      g.genres.forEach(function (genre) {
        counts.set(genre, (counts.get(genre) || 0) + 1);
      });
    });
    return [...counts.entries()]
      .sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0], "ja"); })
      .map(function (entry) { return entry[0]; });
  }

  /** プレイ時間の表示: 0分→"未プレイ" / 45分 / 18.5時間 */
  function formatPlaytime(minutes) {
    var m = Math.round(minutes || 0);
    if (m <= 0) return "未プレイ";
    if (m < 60) return m + "分";
    var hours = Math.round((m / 60) * 10) / 10;
    return (Number.isInteger(hours) ? hours : hours.toFixed(1)) + "時間";
  }

  /** 最終起動の相対表示 */
  function formatLastPlayed(ms, now) {
    if (!ms) return "—";
    var current = now || Date.now();
    var date = new Date(ms);
    var startOfDay = function (d) {
      return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    };
    var dayDiff = Math.round((startOfDay(new Date(current)) - startOfDay(date)) / 86400000);
    var hhmm =
      String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
    if (dayDiff <= 0) return "今日 " + hhmm;
    if (dayDiff === 1) return "昨日 " + hhmm;
    if (dayDiff < 7) return dayDiff + "日前";
    if (dayDiff < 30) return Math.floor(dayDiff / 7) + "週間前";
    var y = date.getFullYear();
    var base = date.getMonth() + 1 + "/" + date.getDate();
    return y === new Date(current).getFullYear() ? base : y + "/" + base;
  }

  /** カバー画像が無いときのグラデーション色相（id から決定的に） */
  function hueForGame(game) {
    var seed = String(game.appid || game.id || game.name || "");
    var hash = 0;
    for (var i = 0; i < seed.length; i += 1) {
      hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    }
    return hash % 360;
  }

  /**
   * スキャン候補を自動登録分（RJコード検出・未登録）と確認画面分に分ける。
   * 登録済みはどちらにも入れず alreadyRegistered に寄せる。
   * 同じRJコードが複数ある場合は先頭だけ自動登録し、残りは登録済み扱いにする。
   */
  function partitionLocalCandidates(candidates) {
    var auto = [];
    var manual = [];
    var alreadyRegistered = [];
    var seenRj = new Set();
    (candidates || []).forEach(function (candidate) {
      if (candidate.alreadyRegistered) {
        alreadyRegistered.push(candidate);
      } else if (candidate.rjCode && !seenRj.has(candidate.rjCode)) {
        seenRj.add(candidate.rjCode);
        auto.push(candidate);
      } else if (candidate.rjCode) {
        alreadyRegistered.push(candidate);
      } else {
        manual.push(candidate);
      }
    });
    return { auto: auto, manual: manual, alreadyRegistered: alreadyRegistered };
  }

  /** 候補から登録用 selection を作る（exe は指定が無ければ確定／推奨を使う） */
  function selectionForCandidate(candidate, exePath) {
    return {
      exePath:
        exePath || candidate.selectedExePath || candidate.recommendedExePath,
      titleGuess: candidate.titleGuess,
      folderPath: candidate.folderPath,
      localImagePath: candidate.localImagePath,
      rjCode: candidate.rjCode || null,
    };
  }

  root.GameShelfLibrary = {
    STATUS_LABELS: STATUS_LABELS,
    STATUS_KEYS: STATUS_KEYS,
    SORT_KEYS: SORT_KEYS,
    isValidStatus: isValidStatus,
    deriveStatus: deriveStatus,
    statusOnLaunch: statusOnLaunch,
    effectiveLastMs: effectiveLastMs,
    parseReleaseDate: parseReleaseDate,
    releaseYear: releaseYear,
    localDateKey: localDateKey,
    isDailyDone: isDailyDone,
    guideUrlForGame: guideUrlForGame,
    annotateGame: annotateGame,
    filterGames: filterGames,
    sortGames: sortGames,
    continueGames: continueGames,
    countShelves: countShelves,
    allGenres: allGenres,
    formatPlaytime: formatPlaytime,
    formatLastPlayed: formatLastPlayed,
    hueForGame: hueForGame,
    partitionLocalCandidates: partitionLocalCandidates,
    selectionForCandidate: selectionForCandidate,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
