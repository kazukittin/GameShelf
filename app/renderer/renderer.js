/**
 * Game Shelf 本UI（プロトタイプ準拠・実データ）。
 *
 * - 起動時に自動でローカル Steam をスキャンして表示する
 * - メタデータ（説明・ジャンル）はバックグラウンドで少しずつ取得し逐次反映
 * - ゲーム名・説明など外部由来の文字列はすべて textContent で出す（XSS対策）
 * - 絞り込み・並び替え等の純ロジックは src/core/library.js（GameShelfLibrary）
 */
"use strict";

const Lib = window.GameShelfLibrary;
const $ = (selector) => document.querySelector(selector);
const api = window.gameShelf;

/* ---------- 状態 ---------- */

const state = {
  games: [], // 統一モデル（main から）
  annotated: [], // annotateGame 済み
  userGames: {}, // id -> {status,lastLaunchedAt,firstSeenAt}
  settings: { steamId: "", hasApiKey: false, encryptionAvailable: false },
  filters: {
    source: new Set(),
    installedOnly: false,
    status: new Set(),
    genre: new Set(),
    query: "",
    checkOnly: false,
    hiddenOnly: false,
    includeHidden: false, // 「すべて」棚: 非表示も含めて全表示
  },
  sort: "last",
  view: { type: "home", shelf: null }, // home | library | shelf
  collapsed: false,
  scanning: false,
  metadataPending: new Set(), // 取得待ち appid
  localMetadataPending: new Set(), // ローカルメタデータ取得待ち id
  scanCandidates: [], // ローカル追加の確認画面に出ている候補
  openGameId: null,
  autoDetect: { watchFolders: [], pendingCount: 0 },
  watchFolderStatuses: [],
  pendingMode: false, // 確認画面が監視フォルダの要確認候補かどうか
  pcSearching: false,
};

/* ---------- 小物 ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toast(message) {
  const t = $("#toast");
  t.textContent = message;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 2600);
}

function unwrap(result) {
  if (!result?.ok) {
    const err = new Error(result?.error?.message ?? "不明なエラーが発生しました。");
    err.code = result?.error?.code;
    throw err;
  }
  return result.data;
}

function setSync() {
  // 同期状態の表示は廃止（2026-12-15 本人希望）。失敗時はバナーで知らせる。
}

function showBanner(message) {
  $("#bannerText").textContent = message;
  $("#banner").classList.add("show");
}
function hideBanner() {
  $("#banner").classList.remove("show");
}

/* UI状態の保存（デバウンス） */
let saveUiTimer = null;
function saveUiState() {
  if (!api) return;
  clearTimeout(saveUiTimer);
  saveUiTimer = setTimeout(() => {
    api
      .saveUiState({
        collapsed: state.collapsed,
        sort: state.sort,
        view: state.view,
        filters: {
          source: [...state.filters.source],
          status: [...state.filters.status],
          genre: [...state.filters.genre],
          installedOnly: state.filters.installedOnly,
        },
      })
      .catch(() => {});
  }, 400);
}

function applyUiState(ui) {
  if (!ui || typeof ui !== "object") return;
  state.collapsed = Boolean(ui.collapsed);
  if (Lib.SORT_KEYS.includes(ui.sort)) state.sort = ui.sort;
  if (ui.view && ["home", "library", "shelf"].includes(ui.view.type)) {
    state.view = { type: ui.view.type, shelf: ui.view.shelf ?? null };
  }
  const f = ui.filters ?? {};
  state.filters.source = new Set(
    (f.source ?? []).filter((v) => v === "steam" || v === "local"),
  );
  state.filters.status = new Set(
    (f.status ?? []).filter((v) => Lib.isValidStatus(v)),
  );
  state.filters.genre = new Set(
    (f.genre ?? []).filter((v) => typeof v === "string"),
  );
  state.filters.installedOnly = Boolean(f.installedOnly);
  state.filters.checkOnly = state.view.type === "shelf" && state.view.shelf === "check";
  state.filters.hiddenOnly = state.view.type === "shelf" && state.view.shelf === "hidden";
  state.filters.includeHidden = state.view.type === "shelf" && state.view.shelf === "all";
}

/* ---------- カバー ---------- */

/* カード上のワンクリック起動ボタン。ローカルでファイルが無いものは出さない */
function quickPlayButton(game) {
  if (game.source === "local" && !game.installed) return null;
  const install = !game.installed;
  const btn = el("button", `quick-play${install ? " install" : ""}`, install ? "⬇" : "▶");
  btn.dataset.play = game.id;
  btn.title = install ? "インストール" : "起動";
  btn.setAttribute("aria-label", `${game.name || "ゲーム"}を${install ? "インストール" : "起動"}`);
  return btn;
}

/* カード上のデイリー完了チェック（クリックで今日の完了をトグルする） */
function dailyChip(game) {
  const chip = el(
    "button",
    `st daily-chip${game.dailyDone ? " done" : ""}`,
    game.dailyDone ? "✓ デイリー済" : "☐ デイリー",
  );
  chip.dataset.daily = game.id;
  chip.title = game.dailyDone
    ? "今日のデイリー完了済み（クリックで取り消し）"
    : "今日のデイリー完了にチェック";
  chip.setAttribute(
    "aria-label",
    `${game.name || "ゲーム"}の今日のデイリーを${game.dailyDone ? "未完了に戻す" : "完了にする"}`,
  );
  chip.setAttribute("aria-pressed", game.dailyDone ? "true" : "false");
  return chip;
}

function coverElement(game, { hero = false, quickPlay = false } = {}) {
  const hue = Lib.hueForGame(game);
  const cover = el("div", `cover${hero ? " hero" : ""}${game.installed ? "" : " not-installed"}`);
  cover.style.background = `linear-gradient(160deg,hsl(${hue},55%,42%),hsl(${(hue + 50) % 360},60%,20%))`;

  const isDlsite = game.source === "local" && (game.rjCode || game.metadataSource === "dlsite");
  const isLauncher =
    game.source === "local" && (game.launcherId || game.metadataSource === "launcher");
  const badge = el(
    "span",
    `badge ${isDlsite ? "dlsite" : isLauncher ? "launcher" : game.source}`,
    game.source === "steam"
      ? "Steam"
      : isDlsite
        ? "DLsite"
        : isLauncher
          ? "ランチャー"
          : "ローカル",
  );
  cover.append(badge);
  if (game.needsCheck) cover.append(el("span", "badge check", hero ? "情報 要確認" : "要確認"));
  if (game.hidden) cover.append(el("span", "badge hidden-game", "⊘ 非表示"));
  if (game.source === "local" && game.runAsAdmin) {
    cover.append(el("span", "badge admin", "🛡 管理者"));
  }

  // 画像が読めたらタイトル文字フォールバックを隠す。読めなければグラデーション＋タイトル
  const title = el("span", "ct", game.name || (game.appid ? `(appid ${game.appid})` : "ローカルゲーム"));
  cover.append(title);

  // 縦カバーが無いゲーム（鳴潮など）はヒーロー→ヘッダー→カプセルの順に落とす
  const candidates = [
    ...(hero
      ? [game.heroUrl, game.headerUrl, game.capsuleUrl, game.coverUrl, game.localImageUrl, game.localIconUrl]
      : [game.coverUrl, game.localImageUrl, game.heroUrl, game.headerUrl, game.capsuleUrl, game.localIconUrl]),
  ].filter((u, i, a) => u && a.indexOf(u) === i);
  if (candidates.length) {
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    let idx = 0;
    img.addEventListener("load", () => cover.classList.add("has-img"));
    img.addEventListener("error", () => {
      idx += 1;
      if (idx < candidates.length) img.src = candidates[idx];
      else img.remove();
    });
    img.src = candidates[0];
    cover.prepend(img);
  }
  if (quickPlay && !hero) {
    const btn = quickPlayButton(game);
    if (btn) cover.append(btn);
  }
  return cover;
}

/* ---------- 描画 ---------- */

function reannotate() {
  state.annotated = state.games.map((g) => Lib.annotateGame(g, state.userGames[g.id]));
}

function renderCounts() {
  const counts = Lib.countShelves(state.annotated);
  $("#libCount").textContent = counts.total || "";
  document.querySelectorAll("[data-count]").forEach((node) => {
    node.textContent = counts[node.dataset.count] || "";
  });
  const isAll = state.view.type === "shelf" && state.view.shelf === "all";
  // 「すべて」は非表示含む全件、ライブラリは非表示を除く全件で内訳を出す
  const target = isAll ? state.annotated : state.annotated.filter((g) => !g.hidden);
  const steamCount = target.filter((g) => g.source === "steam").length;
  const localCount = target.filter((g) => g.source === "local").length;
  const dlsiteCount = target.filter(
    (g) => g.source === "local" && (g.rjCode || g.metadataSource === "dlsite"),
  ).length;
  const launcherCount = target.filter(
    (g) => g.source === "local" && (g.launcherId || g.metadataSource === "launcher"),
  ).length;
  const breakdown = [
    dlsiteCount ? `DLsite ${dlsiteCount}` : "",
    launcherCount ? `ランチャー ${launcherCount}` : "",
  ]
    .filter(Boolean)
    .join(" / ");
  $("#gridTitle").textContent = isAll ? "すべて" : "ライブラリ";
  $("#libSub").textContent = target.length
    ? `${isAll ? `全 ${counts.all} 件（非表示 ${counts.hidden} 件含む）· ` : ""}Steam ${steamCount} · ローカル ${localCount}${breakdown ? `（${breakdown}）` : ""}`
    : "";
}

function renderContinue() {
  const section = $("#continueSection");
  const row = $("#continueRow");
  section.style.display = state.view.type === "home" ? "" : "none";
  if (state.view.type !== "home") return;

  const list = Lib.continueGames(state.annotated, 3);
  if (!list.length) {
    row.replaceChildren(
      el(
        "div",
        "continue-empty",
        state.scanning
          ? "Steamをスキャン中…"
          : "まだ起動記録がないよ。ライブラリからゲームを起動すると、ここに「続きから」が出る。",
      ),
    );
    return;
  }
  row.replaceChildren(
    ...list.map((g) => {
      const card = el("div", "cont-card");
      card.dataset.open = g.id;
      card.append(coverElement(g, { quickPlay: true }));
      const body = el("div", "cont-body");
      body.append(el("div", "cont-title", g.name));
      const meta = el("div", "cont-meta");
      meta.append(
        document.createTextNode(`最終起動 ${Lib.formatLastPlayed(g.lastMs)}`),
        document.createElement("br"),
        document.createTextNode(
          `プレイ時間 ${Lib.formatPlaytime(g.playtimeMinutes)} · ${Lib.STATUS_LABELS[g.status]}`,
        ),
      );
      body.append(meta);
      const dailyRow = el("div", "card-meta");
      dailyRow.append(dailyChip(g));
      body.append(dailyRow);
      const playBtn = el("button", "play-btn", "▶ 続きから");
      playBtn.dataset.play = g.id;
      body.append(playBtn);
      card.append(body);
      return card;
    }),
  );
}

function renderGenreChips() {
  const genres = Lib.allGenres(state.annotated);
  // 取得済みジャンルに無い選択は残す（メタデータ取得中に消えないように）
  for (const selected of state.filters.genre) {
    if (!genres.includes(selected)) genres.push(selected);
  }
  const container = $("#genreChips");
  container.replaceChildren(
    ...genres.map((genre) => {
      const chip = el("button", "chip", genre);
      chip.dataset.f = "genre";
      chip.dataset.v = genre;
      return chip;
    }),
  );
  updateGenreUI();
}

function updateGenreUI() {
  const selected = state.filters.genre;
  const panelOpen = $("#genrePanel").classList.contains("open");
  const toggle = $("#genreToggle");
  toggle.textContent = `ジャンル ${panelOpen ? "▴" : "▾"}${selected.size ? `（${selected.size}）` : ""}`;
  toggle.classList.toggle("on", selected.size > 0);

  // 選択中のジャンルだけは折りたたみ時もバー上に残し、×で解除できる
  $("#genreSelected").replaceChildren(
    ...[...selected].map((genre) => {
      const chip = el("button", "chip on");
      chip.dataset.f = "genre";
      chip.dataset.v = genre;
      chip.append(document.createTextNode(genre), el("span", "x", "✕"));
      return chip;
    }),
  );
  document
    .querySelectorAll('#genrePanel .chip[data-f="genre"]')
    .forEach((chip) => chip.classList.toggle("on", selected.has(chip.dataset.v)));
}

function syncFilterChips() {
  document.querySelectorAll('.chip[data-f="source"]').forEach((chip) =>
    chip.classList.toggle("on", state.filters.source.has(chip.dataset.v)),
  );
  document.querySelectorAll('.chip[data-f="status"]').forEach((chip) =>
    chip.classList.toggle("on", state.filters.status.has(chip.dataset.v)),
  );
  document
    .querySelector('.chip[data-f="installed"]')
    ?.classList.toggle("on", state.filters.installedOnly);
  $("#sortSel").value = state.sort;
  updateGenreUI();
}

function renderGrid() {
  const list = Lib.sortGames(
    Lib.filterGames(state.annotated, state.filters),
    state.sort,
  );
  const grid = $("#grid");
  grid.replaceChildren(
    ...list.map((g) => {
      const card = el("div", `card${g.hidden ? " is-hidden" : ""}`);
      card.dataset.open = g.id;
      card.append(coverElement(g, { quickPlay: true }));
      const title = el("div", "card-title", g.name || (g.appid ? `(appid ${g.appid})` : "ローカルゲーム"));
      title.title = g.name;
      card.append(title);
      const meta = el("div", "card-meta");
      meta.append(el("span", `st ${g.status}`, Lib.STATUS_LABELS[g.status]));
      meta.append(dailyChip(g));
      if (g.hidden) meta.append(el("span", "st hidden-st", "⊘ 非表示"));
      meta.append(
        el(
          "span",
          "",
          g.installed
            ? g.playtimeMinutes
              ? Lib.formatPlaytime(g.playtimeMinutes)
              : "未起動"
            : g.source === "local"
              ? "ファイルなし"
              : "未インストール",
        ),
      );
      card.append(meta);
      return card;
    }),
  );

  const empty = $("#empty");
  if (list.length) {
    empty.hidden = true;
  } else {
    empty.hidden = false;
    empty.textContent = state.scanning
      ? "Steamをスキャン中…"
      : state.annotated.length
        ? "条件に合うゲームがないよ。チップを外してみて。"
        : "ゲームが見つからなかったよ。Steamがインストールされているか確認してね。";
  }
  $("#resultCount").textContent = state.annotated.length
    ? `${list.length} 件表示中（全 ${state.annotated.length} 件）`
    : "";
}

function renderAll() {
  reannotate();
  renderCounts();
  renderContinue();
  renderGrid();
}

/* ---------- 詳細ドロワー ---------- */

function findGame(id) {
  return state.annotated.find((g) => g.id === id);
}

function metadataSourceLabel(source) {
  return source === "dlsite"
    ? "DLsite"
    : source === "launcher"
      ? "公式カタログ"
      : source === "vndb"
      ? "VNDB"
      : source === "steam"
        ? "Steam"
        : "未取得";
}

function openDetail(id) {
  const g = findGame(id);
  if (!g) return;
  state.openGameId = id;
  const drawer = $("#drawer");
  drawer.replaceChildren();

  const closeBtn = el("button", "close-x", "✕");
  closeBtn.addEventListener("click", closeDetail);
  drawer.append(closeBtn, coverElement(g, { hero: true }));

  const body = el("div", "drawer-body");
  body.append(el("h3", "", g.name || (g.appid ? `(appid ${g.appid})` : "ローカルゲーム")));

  if (g.genres.length) {
    const genres = el("div", "genres");
    genres.append(...g.genres.map((genre) => el("span", "genre", genre)));
    body.append(genres);
  }

  if (g.description) {
    body.append(el("p", "desc", g.description));
    if (g.source === "local" && g.metadataSource) {
      body.append(
        el(
          "p",
          "desc-source",
          `情報の取得元: ${metadataSourceLabel(g.metadataSource)}${g.descriptionLang === "en" ? "（説明は英語）" : ""}`,
        ),
      );
    }
  } else if (
    state.metadataPending.has(g.appid) ||
    state.localMetadataPending.has(g.id)
  ) {
    body.append(el("p", "desc muted", "説明を取得中…"));
  } else if (!g.metadataLoaded) {
    body.append(
      el(
        "p",
        "desc muted",
        g.source === "local"
          ? "説明はまだ取得できていないよ。下の候補か再取得を試してみて。"
          : "説明はまだ取得できていないよ（次回起動時に再試行する）。",
      ),
    );
  }
  if (g.needsCheck) {
    const warn = el(
      "p",
      "desc",
      g.metadataCandidates?.length
        ? "自動取得した情報の確信度が低め。下の候補から正しいものを選んでね。"
        : "情報の候補が見つからなかったよ。再取得するか、このまま使ってね。",
    );
    warn.style.color = "var(--amber)";
    body.append(warn);
    if (g.metadataCandidates?.length) {
      const list = el("div", "cand-list");
      for (const candidate of g.metadataCandidates) {
        const btn = el("button", "cand");
        btn.dataset.applyCandidate = candidate.candidateId;
        btn.dataset.id = g.id;
        if (candidate.coverUrl) {
          const img = document.createElement("img");
          img.alt = "";
          img.loading = "lazy";
          img.addEventListener("error", () => img.remove());
          img.src = candidate.coverUrl;
          btn.append(img);
        }
        const text = el("span");
        text.append(el("span", "cand-title", candidate.title));
        text.append(
          el(
            "div",
            "cand-meta",
            `${metadataSourceLabel(candidate.source)} · 一致度 ${Math.round((candidate.score ?? 0) * 100)}%${candidate.descriptionLang === "en" ? " · 説明は英語" : ""}`,
          ),
        );
        btn.append(text);
        list.append(btn);
      }
      body.append(list);
    }
    const dismissBtn = el("button", "hide-btn", "どれでもない（要確認だけ外す）");
    dismissBtn.dataset.dismissCheck = g.id;
    body.append(dismissBtn);
  }

  const facts = el("div", "facts");
  const year = Lib.releaseYear(g.releaseDate);
  const factData =
    g.source === "local"
      ? [
          [
            "状態",
            g.installed
              ? g.launcherId || g.metadataSource === "launcher"
                ? "ランチャー"
                : "ローカル"
              : "ファイルなし",
          ],
          ["情報の取得元", metadataSourceLabel(g.metadataSource)],
          ...(g.launcherPublisher ? [["配信元", g.launcherPublisher]] : []),
          ...(g.rjCode ? [["RJコード", g.rjCode]] : []),
          ...(g.circleName ? [["サークル", g.circleName]] : []),
          ["最終起動", Lib.formatLastPlayed(g.lastMs)],
          ["発売", year ? `${year}年` : "—"],
        ]
      : [
          ["状態", g.installed ? "インストール済み" : "未インストール"],
          ["プレイ時間", Lib.formatPlaytime(g.playtimeMinutes)],
          ["最終起動", Lib.formatLastPlayed(g.lastMs)],
          ["発売", year ? `${year}年` : "—"],
        ];
  for (const [k, v] of factData) {
    const fact = el("div", "fact");
    fact.append(el("div", "k", k), el("div", "v", v));
    facts.append(fact);
  }
  body.append(facts);

  body.append(el("div", "f-label", "プレイ状態（ワンタップで変更）"));
  const statusRow = el("div", "status-row");
  for (const key of Lib.STATUS_KEYS) {
    const chip = el("button", `chip${g.status === key ? " on" : ""}`, Lib.STATUS_LABELS[key]);
    chip.dataset.setstatus = key;
    chip.dataset.id = g.id;
    statusRow.append(chip);
  }
  body.append(statusRow);

  // デイリー完了チェック（全ゲーム対象。日付が変われば自動で未完了に戻る）
  const dailyLabel = el("label", `admin-toggle daily-toggle${g.dailyDone ? " done" : ""}`);
  const dailyCheck = document.createElement("input");
  dailyCheck.type = "checkbox";
  dailyCheck.checked = Boolean(g.dailyDone);
  dailyCheck.addEventListener("change", () => {
    setDailyDone(g.id, dailyCheck.checked);
  });
  dailyLabel.append(
    dailyCheck,
    el("span", "", g.dailyDone ? "✓ 今日のデイリー完了" : "今日のデイリー完了"),
  );
  body.append(dailyLabel);

  if (g.source === "local") {
    const pathBox = el("div", "path-box");
    pathBox.append(
      document.createTextNode(`実行ファイル: ${g.exePath ?? "—"}`),
      document.createElement("br"),
      document.createTextNode(`作業フォルダ: ${g.workDir ?? "—"}`),
    );
    body.append(pathBox);
    if (g.productUrl) {
      const linkBtn = el(
        "button",
        "hide-btn",
        g.metadataSource === "launcher"
          ? "公式サイトを開く ↗"
          : "DLsite商品ページを開く ↗",
      );
      linkBtn.dataset.openUrl = g.productUrl;
      body.append(linkBtn);
    }
    // 管理者として実行（ローカル／ランチャー系のみ。Steam には出さない）
    const adminLabel = el("label", "admin-toggle");
    const adminCheck = document.createElement("input");
    adminCheck.type = "checkbox";
    adminCheck.checked = Boolean(g.runAsAdmin);
    adminCheck.addEventListener("change", () => {
      setRunAsAdmin(g.id, adminCheck.checked);
    });
    adminLabel.append(
      adminCheck,
      el("span", "", "🛡 管理者として実行（起動時にUAC確認が出る）"),
    );
    body.append(adminLabel);
  }

  const playBtn = el(
    "button",
    `play-btn big-play${g.installed ? "" : " install"}`,
    g.installed
      ? "▶ プレイ"
      : g.source === "local"
        ? "ファイルが見つからない"
        : "⬇ インストール",
  );
  playBtn.dataset.play = g.id;
  if (g.source === "local" && !g.installed) playBtn.disabled = true;
  body.append(playBtn);

  // 攻略サイト（カタログ品は wikiUrl、それ以外はタイトルで検索。
  // XXMI Launcher のように攻略サイトが無いカタログ品は出さない）
  const guideUrl = Lib.guideUrlForGame(g);
  if (guideUrl) {
    const guideBtn = el("button", "hide-btn", "📖 攻略サイトを開く ↗");
    guideBtn.dataset.openUrl = guideUrl;
    body.append(guideBtn);
  }

  if (g.source === "local") {
    const refreshBtn = el(
      "button",
      "hide-btn",
      state.localMetadataPending.has(g.id)
        ? "情報を取得中…"
        : "↻ 情報（カバー・説明・ジャンル）を再取得",
    );
    refreshBtn.dataset.refreshLocal = g.id;
    refreshBtn.disabled = state.localMetadataPending.has(g.id);
    body.append(refreshBtn);
    const removeBtn = el("button", "hide-btn", "ライブラリから削除（ファイルは消えない）");
    removeBtn.style.color = "var(--red)";
    removeBtn.dataset.removeLocal = g.id;
    body.append(removeBtn);
  }

  const hideBtn = el(
    "button",
    "hide-btn",
    g.hidden ? "⊘ 非表示を解除する" : "⊘ このゲームを非表示にする",
  );
  hideBtn.dataset.sethidden = g.hidden ? "0" : "1";
  hideBtn.dataset.id = g.id;
  body.append(hideBtn);

  drawer.append(body);
  drawer.classList.add("open");
  $("#overlay").classList.add("open");
}

function closeDetail() {
  state.openGameId = null;
  $("#drawer").classList.remove("open");
  $("#overlay").classList.remove("open");
}

/* ---------- アクション ---------- */

async function playGame(game) {
  if (!game) return;
  try {
    if (game.source === "local") {
      const data = unwrap(await api.launchLocalGame(game.id));
      state.userGames[data.id] = data.entry;
      toast(`「${game.name}」を起動するよ`);
    } else if (game.installed) {
      const data = unwrap(await api.launchGame(game.appid));
      state.userGames[data.id] = data.entry;
      toast(`「${game.name}」を起動するよ`);
    } else {
      unwrap(await api.installGame(game.appid));
      toast(`「${game.name}」のインストールをSteamで開始するよ`);
    }
    renderAll();
    if (state.openGameId === game.id) openDetail(game.id);
  } catch (err) {
    toast(`うまくいかなかった: ${err.message}`);
  }
}

async function setStatus(id, status) {
  const game = findGame(id);
  try {
    const data = unwrap(await api.setStatus(id, status));
    state.userGames[data.id] = data.entry;
    toast(`「${game?.name ?? id}」を${Lib.STATUS_LABELS[status]}にしたよ`);
    renderAll();
    if (state.openGameId === id) openDetail(id);
  } catch (err) {
    toast(`状態を変更できなかった: ${err.message}`);
  }
}

async function setHidden(id, hidden) {
  const game = findGame(id);
  try {
    const data = unwrap(await api.setHidden(id, hidden));
    state.userGames[data.id] = data.entry;
    toast(hidden ? `「${game?.name ?? id}」を非表示にしたよ` : `「${game?.name ?? id}」を表示に戻したよ`);
    closeDetail();
    renderAll();
  } catch (err) {
    toast(`非表示を変更できなかった: ${err.message}`);
  }
}

async function setRunAsAdmin(id, runAsAdmin) {
  const game = findGame(id);
  try {
    const data = unwrap(await api.setRunAsAdmin(id, runAsAdmin));
    state.userGames[data.id] = data.entry;
    toast(
      runAsAdmin
        ? `「${game?.name ?? id}」を管理者として実行するようにしたよ`
        : `「${game?.name ?? id}」の管理者実行をOFFにしたよ`,
    );
    renderAll();
    if (state.openGameId === id) openDetail(id);
  } catch (err) {
    toast(`設定を変更できなかった: ${err.message}`);
    // チェック状態を保存済みの値に戻す
    if (state.openGameId === id) openDetail(id);
  }
}

async function setDailyDone(id, done) {
  const game = findGame(id);
  try {
    const data = unwrap(await api.setDailyDone(id, done));
    state.userGames[data.id] = data.entry;
    toast(
      done
        ? `「${game?.name ?? id}」の今日のデイリーを完了にしたよ`
        : `「${game?.name ?? id}」のデイリーを未完了に戻したよ`,
    );
    renderAll();
    if (state.openGameId === id) openDetail(id);
  } catch (err) {
    toast(`デイリーを変更できなかった: ${err.message}`);
    // チェック状態を保存済みの値に戻す
    if (state.openGameId === id) openDetail(id);
  }
}

/* メタデータのバックグラウンド取得 */
let metadataRefreshTimer = null;
function scheduleMetadataRefresh() {
  clearTimeout(metadataRefreshTimer);
  metadataRefreshTimer = setTimeout(() => {
    renderGenreChips();
    renderCounts();
    if (state.filters.genre.size) renderGrid();
    // ドロワーは開いているゲーム自身のメタデータが来たときだけ更新する
    // （ここで毎回開き直すとスクロール位置が飛ぶ）
  }, 700);
}

function mergeLocalGame(game) {
  const idx = state.games.findIndex((g) => g.id === game.id);
  if (idx >= 0) state.games[idx] = game;
  else state.games.push(game);
  renderAll();
  renderGenreChips();
  if (state.openGameId === game.id) openDetail(game.id);
}

function requestLocalMetadata(ids) {
  const targets = [...new Set(ids)].filter(
    (id) => id && !state.localMetadataPending.has(id),
  );
  if (!targets.length) return;
  for (const id of targets) state.localMetadataPending.add(id);
  api
    .fetchLocalMetadataBatch(targets, false)
    .then((result) => unwrap(result))
    .catch(() => {})
    .finally(() => {
      for (const id of targets) state.localMetadataPending.delete(id);
      renderAll();
      if (state.openGameId && targets.includes(state.openGameId)) {
        openDetail(state.openGameId);
      }
    });
}

function requestMetadata() {
  const localPending = state.games
    .filter(
      (g) =>
        g.source === "local" &&
        (["pending", "failed"].includes(g.metadataStatus ?? "pending") ||
          // 既登録分への遡及適用: RJコードがあってDLsite未取得なら引く
          (g.rjCode &&
            g.metadataSource !== "dlsite" &&
            !["manual", "dismissed"].includes(g.metadataStatus)) ||
          // 独自ランチャーはカバー取得・カタログ適用を main 側で判定する
          (g.launcherId && g.metadataStatus !== "dismissed") ||
          // メタデータ確定済みでもカバー未キャッシュなら取得対象（再試行間隔は main 側）
          (g.coverRemoteUrl && !g.coverCached && !g.needsCheck)),
    )
    .map((g) => g.id);
  requestLocalMetadata(localPending);
  const missing = state.games
    .filter((g) => g.source === "steam" && !g.metadataLoaded)
    .map((g) => g.appid);
  if (!missing.length) return;
  for (const appid of missing) state.metadataPending.add(appid);
  api
    .fetchMetadataBatch(missing)
    .then((result) => {
      const data = unwrap(result);
      for (const appid of missing) state.metadataPending.delete(appid);
      if (data.fetched > 0) {
        setSync("ok", `Steam 同期済み · 説明・ジャンル取得 ${data.fetched}件`);
      }
      scheduleMetadataRefresh();
    })
    .catch(() => {
      for (const appid of missing) state.metadataPending.delete(appid);
    });
}

function applyLibraryData(data, syncMessage) {
  state.games = data.games;
  if (data.userGames) state.userGames = data.userGames;
  renderAll();
  renderGenreChips();
  const time = new Date(data.scannedAt).toLocaleTimeString("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
  });
  setSync("ok", syncMessage ?? `Steam 同期済み · ${time}`);
  if (data.warnings?.length) {
    toast(`警告: ${data.warnings.map((w) => w.message).join(" / ")}`);
  }
  if (data.scanError) {
    showBanner(`Steamのスキャンに失敗したよ: ${data.scanError}（ローカルゲームは表示中）`);
  }
  requestMetadata();
}

async function scan() {
  if (state.scanning) return;
  state.scanning = true;
  $("#rescanBtn").disabled = true;
  $("#rescanBtn").innerHTML = "↻<span class=\"add-label\"> スキャン中…</span>";
  setSync("busy", "Steamをスキャン中…");
  hideBanner();
  renderContinue();
  renderGrid();
  try {
    const data = unwrap(await api.scanLocalSteam());
    applyLibraryData(data);
    // 監視フォルダの自動検出はUIをブロックせずバックグラウンドで
    void runWatchScan("startup-or-rescan");
  } catch (err) {
    setSync("error", "スキャンに失敗");
    showBanner(`Steamのスキャンに失敗したよ: ${err.message}`);
    renderAll();
  } finally {
    state.scanning = false;
    $("#rescanBtn").disabled = false;
    $("#rescanBtn").innerHTML = "↻<span class=\"add-label\"> 再スキャン</span>";
    renderContinue();
    renderGrid();
  }
}


/* ---------- ローカルゲーム追加 ---------- */

function setLocalStatus(message, isError = false) {
  const node = $("#localStatus");
  node.textContent = message;
  node.classList.toggle("error", isError);
}

function openLocalModal() {
  setLocalStatus("");
  $("#localModal").classList.add("open");
}
function closeLocalModal() {
  state.pendingMode = false;
  $("#dismissPendingBtn").hidden = true;
  $("#localModal").classList.remove("open");
}

function updateRegisterButton() {
  const checked = document.querySelectorAll(
    "#scanList input[type=checkbox]:checked",
  ).length;
  const btn = $("#registerLocalBtn");
  btn.hidden = state.scanCandidates.length === 0;
  btn.disabled = checked === 0;
  btn.textContent = checked
    ? `選択した ${checked} 件を登録`
    : "選択した候補を登録";
}

function renderScanCandidates(candidates, warnings = [], prefixMessage = "", { pending = false } = {}) {
  state.scanCandidates = candidates;
  state.pendingMode = pending;
  $("#dismissPendingBtn").hidden = !pending;
  const list = $("#scanList");
  list.replaceChildren(
    ...candidates.map((candidate, index) => {
      const item = el(
        "div",
        `scan-item${candidate.alreadyRegistered ? " registered" : ""}`,
      );
      const head = el("label", "scan-head");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.scanIndex = String(index);
      checkbox.checked = !candidate.alreadyRegistered;
      checkbox.disabled = Boolean(candidate.alreadyRegistered);
      head.append(checkbox, document.createTextNode(candidate.titleGuess));
      if (candidate.rjCode) {
        head.append(el("span", "scan-badge dlsite", `DLsite ${candidate.rjCode}`));
      }
      if (candidate.alreadyRegistered) {
        head.append(el("span", "scan-badge", "登録済み"));
      } else if (candidate.needsExeSelection) {
        head.append(el("span", "scan-badge", "実行ファイルを選択"));
      }
      item.append(head);
      item.append(el("div", "scan-path", candidate.folderPath));
      if (candidate.localImagePath) {
        item.append(
          el("div", "scan-path", `フォルダ内画像: ${candidate.localImagePath}`),
        );
      }
      const exes = el("div", "scan-exes");
      for (const exe of candidate.exeCandidates) {
        const label = el("label");
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = `scan-exe-${index}`;
        radio.value = exe.path;
        radio.checked =
          exe.path ===
          (candidate.selectedExePath ?? candidate.recommendedExePath);
        radio.disabled = Boolean(exe.registeredId);
        label.append(
          radio,
          document.createTextNode(
            exe.relativePath + (exe.registeredId ? "（登録済み）" : ""),
          ),
        );
        exes.append(label);
      }
      item.append(exes);
      return item;
    }),
  );
  const warningText = warnings.length
    ? `\n${warnings.map((w) => w.message).join("\n")}`
    : "";
  setLocalStatus(
    prefixMessage +
      (candidates.length
        ? `${candidates.length} 件の候補が見つかったよ。登録するものにチェックしてね。${warningText}`
        : `ゲーム候補が見つからなかったよ。${warningText}`),
  );
  updateRegisterButton();
}

async function registerSelections(selections, { autoRjCount = 0, autoExeChoiceCount = 0 } = {}) {
  const data = unwrap(await api.registerLocalGames(selections));
  if (data.userGames) state.userGames = data.userGames;
  for (const game of data.added) {
    const idx = state.games.findIndex((g) => g.id === game.id);
    if (idx >= 0) state.games[idx] = game;
    else state.games.push(game);
  }
  renderAll();
  renderGenreChips();
  if (data.added.length) {
    toast(
      autoRjCount
        ? `RJ検出 ${autoRjCount} 件を自動追加したよ${autoExeChoiceCount ? `（うち ${autoExeChoiceCount} 件は推奨exeで登録）` : ""}。DLsiteから情報を取得中…`
        : `ローカルゲームを ${data.added.length} 件追加したよ。情報を照合中…`,
    );
    requestLocalMetadata(data.added.map((g) => g.id));
  }
  if (data.skipped?.length) {
    toast(`${data.skipped.length} 件は登録済みだったよ`);
  }
  return data;
}

/**
 * RJコード検出分を自動登録し、残りの候補を返す。
 * exe候補が複数ある場合は推奨候補で登録する（件数を結果表示に残す）。
 */
async function autoRegisterRjCandidates(autoCandidates) {
  if (!autoCandidates.length) return { added: 0, exeChoice: 0, skipped: 0 };
  const exeChoice = autoCandidates.filter((c) => c.needsExeSelection).length;
  const data = await registerSelections(
    autoCandidates.map((candidate) => Lib.selectionForCandidate(candidate)),
    { autoRjCount: autoCandidates.length, autoExeChoiceCount: exeChoice },
  );
  return {
    added: data.added.length,
    exeChoice,
    skipped: data.skipped?.length ?? 0,
  };
}

function autoRegisterMessage(result) {
  if (!result.added && !result.skipped) return "";
  const parts = [];
  if (result.added) {
    parts.push(
      `RJ検出 ${result.added} 件を自動追加したよ${result.exeChoice ? `（うち ${result.exeChoice} 件は実行ファイル候補が複数あったので推奨exeで登録）` : ""}。`,
    );
  }
  if (result.skipped) parts.push(`${result.skipped} 件は登録済みだったよ。`);
  return parts.join("") + "\n";
}

/**
 * 候補を受け取って、RJ検出分は自動登録、単独の確定候補は直接登録、
 * それ以外は確認画面へ。
 */
async function handlePreparedCandidates(data) {
  const candidates = data.candidates ?? [];
  const warnings = data.warnings ?? [];
  const { auto, manual, alreadyRegistered } =
    Lib.partitionLocalCandidates(candidates);
  const autoResult = await autoRegisterRjCandidates(auto);
  const rest = [...manual, ...alreadyRegistered];
  if (
    rest.length === 1 &&
    rest[0].exeCandidates.length === 1 &&
    !rest[0].alreadyRegistered
  ) {
    await registerSelections([Lib.selectionForCandidate(rest[0])]);
    closeLocalModal();
    return;
  }
  if (!rest.length) {
    closeLocalModal();
    return;
  }
  openLocalModal();
  renderScanCandidates(rest, warnings, autoRegisterMessage(autoResult));
  if (rest.every((c) => c.alreadyRegistered)) {
    setLocalStatus(
      autoRegisterMessage(autoResult) + "見つかった候補は全部登録済みだったよ。",
    );
  }
}

async function chooseLocalFolder() {
  const btn = $("#chooseFolderBtn");
  btn.disabled = true;
  setLocalStatus("フォルダをスキャン中…");
  try {
    const data = unwrap(await api.chooseLocalFolder());
    if (data.canceled) {
      setLocalStatus("");
      return;
    }
    // フォルダ一括スキャンでもRJ検出分は確認画面を挟まず自動登録する
    const { auto, manual, alreadyRegistered } = Lib.partitionLocalCandidates(
      data.candidates ?? [],
    );
    const autoResult = await autoRegisterRjCandidates(auto);
    renderScanCandidates(
      [...manual, ...alreadyRegistered],
      data.warnings ?? [],
      autoRegisterMessage(autoResult),
    );
  } catch (err) {
    setLocalStatus(`スキャンできなかった: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

async function chooseLocalExe() {
  const btn = $("#chooseExeBtn");
  btn.disabled = true;
  setLocalStatus("実行ファイルを確認中…");
  try {
    const data = unwrap(await api.chooseLocalExe());
    if (data.canceled) {
      setLocalStatus("");
      return;
    }
    await handlePreparedCandidates(data);
  } catch (err) {
    setLocalStatus(`追加できなかった: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

async function registerSelectedLocal() {
  const selections = [];
  document
    .querySelectorAll("#scanList input[type=checkbox]:checked")
    .forEach((checkbox) => {
      const index = Number(checkbox.dataset.scanIndex);
      const candidate = state.scanCandidates[index];
      if (!candidate) return;
      const radio = document.querySelector(
        `input[name="scan-exe-${index}"]:checked`,
      );
      const exePath =
        radio?.value ??
        candidate.selectedExePath ??
        candidate.recommendedExePath;
      if (!exePath) return;
      selections.push(Lib.selectionForCandidate(candidate, exePath));
    });
  if (!selections.length) return;
  const btn = $("#registerLocalBtn");
  btn.disabled = true;
  try {
    await registerSelections(selections);
    state.scanCandidates = [];
    void refreshAutoDetectState();
    $("#scanList").replaceChildren();
    updateRegisterButton();
    closeLocalModal();
  } catch (err) {
    setLocalStatus(`登録できなかった: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    updateRegisterButton();
  }
}


/* ---------- 自動検出（監視フォルダ＋PC内RJ探索） ---------- */

function updatePendingBanner() {
  const count = state.autoDetect.pendingCount ?? 0;
  const banner = $("#pendingBanner");
  if (count > 0) {
    $("#pendingBannerText").textContent =
      `監視フォルダで新しいゲーム候補を ${count} 件見つけたよ。RJコードが無いので自動登録はしてない。確認してね。`;
    banner.classList.add("show");
  } else {
    banner.classList.remove("show");
  }
}

function setAutoStatus(message, isError = false) {
  const node = $("#autoStatus");
  node.textContent = message;
  node.classList.toggle("error", isError);
}

function setPcStatus(message, isError = false) {
  const node = $("#pcStatus");
  node.textContent = message;
  node.classList.toggle("error", isError);
}

function renderWatchList() {
  const list = $("#watchList");
  if (!list) return;
  const statuses = state.watchFolderStatuses;
  if (!statuses.length) {
    list.replaceChildren(
      el("div", "watch-empty", "まだ監視フォルダが無いよ。DLsiteのダウンロード先などを追加してね。"),
    );
    return;
  }
  list.replaceChildren(
    ...statuses.map((status) => {
      const item = el("div", "watch-item");
      const pathBox = el("div", "watch-path", status.path);
      if (!status.exists) {
        pathBox.append(
          el("span", "watch-error", `⚠ ${status.error ?? "読めません"}`),
        );
      }
      const removeBtn = el("button", "watch-remove", "外す");
      removeBtn.dataset.removeWatch = status.path;
      item.append(pathBox, removeBtn);
      return item;
    }),
  );
}

function applyAutoDetectState(data) {
  if (!data) return;
  if (Array.isArray(data.watchFolders)) {
    state.autoDetect.watchFolders = data.watchFolders;
  }
  if (typeof data.pendingCount === "number") {
    state.autoDetect.pendingCount = data.pendingCount;
  }
  if (Array.isArray(data.watchFolderStatuses)) {
    state.watchFolderStatuses = data.watchFolderStatuses;
    renderWatchList();
  }
  updatePendingBanner();
}

async function refreshAutoDetectState() {
  try {
    applyAutoDetectState(unwrap(await api.getAutoDetectState()));
  } catch {
    // 状態が読めなくても本体は止めない
  }
}

function mergeAddedGames(games) {
  for (const game of games ?? []) {
    const idx = state.games.findIndex((g) => g.id === game.id);
    if (idx >= 0) state.games[idx] = game;
    else state.games.push(game);
  }
  if (games?.length) {
    renderAll();
    renderGenreChips();
  }
}

/** 監視フォルダをバックグラウンドで確認する（結果はイベントで届く） */
async function runWatchScan(reason) {
  // 独自ランチャー検出は監視フォルダが無くても走る
  try {
    const result = unwrap(await api.scanWatchFolders(reason));
    // イベント側で通知済み。ここでは件数の同期だけする
    state.autoDetect.pendingCount = result.pendingCount;
    updatePendingBanner();
  } catch (err) {
    toast(`監視フォルダの確認に失敗したよ: ${err.message}`);
  }
}

async function openPendingCandidates() {
  try {
    const data = unwrap(await api.getPendingCandidates());
    state.autoDetect.pendingCount = data.pendingCount;
    updatePendingBanner();
    if (!data.candidates.length) {
      toast("要確認の候補はもう無いよ");
      return;
    }
    openLocalModal();
    renderScanCandidates(
      data.candidates,
      [],
      "監視フォルダで見つけた新しい候補だよ。登録するものにチェックしてね。\n",
      { pending: true },
    );
  } catch (err) {
    toast(`候補を取得できなかった: ${err.message}`);
  }
}

async function dismissPendingCandidates() {
  try {
    const data = unwrap(await api.dismissPendingCandidates());
    applyAutoDetectState(data);
    state.scanCandidates = [];
    $("#scanList").replaceChildren();
    updateRegisterButton();
    closeLocalModal();
    toast("通知を消したよ。同じ候補は次から知らせないね");
  } catch (err) {
    setLocalStatus(`通知を消せなかった: ${err.message}`, true);
  }
}

async function addWatchFolder() {
  const btn = $("#addWatchBtn");
  btn.disabled = true;
  try {
    const data = unwrap(await api.addWatchFolder());
    applyAutoDetectState(data);
    if (data.canceled) return;
    if (!data.added) {
      setAutoStatus("そのフォルダはもう監視中だよ。");
      return;
    }
    setAutoStatus(`「${data.folder}」を監視フォルダに追加したよ。今すぐ確認するね。`);
    void runWatchScan("watch-added");
  } catch (err) {
    setAutoStatus(`追加できなかった: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

async function removeWatchFolder(folderPath) {
  try {
    const data = unwrap(await api.removeWatchFolder(folderPath));
    applyAutoDetectState(data);
    setAutoStatus(`「${folderPath}」を監視から外したよ。`);
  } catch (err) {
    setAutoStatus(`外せなかった: ${err.message}`, true);
  }
}

function setPcSearchingUi(searching) {
  state.pcSearching = searching;
  $("#pcSearchBtn").disabled = searching;
  $("#pcSearchBtn").textContent = searching
    ? "探索中…"
    : "PC内からRJゲームを探す";
  $("#pcCancelBtn").hidden = !searching;
}

async function searchPcForRjGames() {
  if (state.pcSearching) return;
  setPcSearchingUi(true);
  setPcStatus("ドライブを確認中…");
  try {
    const result = unwrap(await api.searchPcForRjGames());
    // 完了通知は pc-result イベント側。ここでは最終表示だけ整える
    setPcStatus(
      result.canceled
        ? `探索を止めたよ。${result.addedCount} 件を自動追加済み（${result.scannedDirs} フォルダ確認）。`
        : `探索完了: ${result.addedCount} 件のゲームを自動追加したよ` +
            `（登録済み ${result.skippedCount} 件 / ${result.scannedDirs} フォルダ確認）` +
            (result.truncated ? "\n※ 件数が多いため上限で打ち切ったよ。" : ""),
    );
  } catch (err) {
    setPcStatus(`探索できなかった: ${err.message}`, true);
  } finally {
    setPcSearchingUi(false);
  }
}

function handleAutoDetectEvent(payload) {
  if (!payload?.kind) return;
  if (payload.kind === "watch-result") {
    mergeAddedGames(payload.added);
    state.autoDetect.pendingCount = payload.pendingCount;
    updatePendingBanner();
    const messages = [];
    const launcherAdded = payload.launcherAddedCount ?? 0;
    const watchAdded = (payload.addedCount ?? 0) - launcherAdded;
    if (launcherAdded) {
      messages.push(`独自ランチャーのゲームを ${launcherAdded} 件自動追加したよ`);
    }
    if (watchAdded) {
      messages.push(`${watchAdded} 件のゲームを自動追加したよ`);
    }
    if (payload.pendingNewCount) {
      messages.push(`新しい候補を ${payload.pendingNewCount} 件見つけたよ`);
    }
    if (messages.length) toast(`自動検出: ${messages.join("、")}`);
    const broken = (payload.folders ?? []).filter((f) => !f.ok);
    if (broken.length) {
      setAutoStatus(
        `読めない監視フォルダがあるよ:\n${broken.map((f) => `${f.path}（${f.error}）`).join("\n")}`,
        true,
      );
      void refreshAutoDetectState();
    } else if (payload.reason === "manual") {
      setAutoStatus(
        payload.addedCount || payload.pendingNewCount
          ? `確認完了: 自動追加 ${payload.addedCount} 件（うち独自ランチャー ${payload.launcherAddedCount ?? 0} 件）/ 新しい候補 ${payload.pendingNewCount} 件`
          : "確認完了: 新しいゲームは無かったよ。",
      );
    }
  } else if (payload.kind === "pc-start") {
    setPcStatus(`探索中… 対象ドライブ: ${(payload.roots ?? []).join(" ")}`);
  } else if (payload.kind === "pc-progress") {
    setPcStatus(
      `探索中… ${payload.root ?? ""} / ${payload.scannedDirs} フォルダ確認 / ` +
        `RJ候補 ${payload.foundCandidates} 件 / 自動追加 ${payload.addedCount ?? 0} 件`,
    );
  } else if (payload.kind === "pc-added") {
    mergeAddedGames(payload.added);
  } else if (payload.kind === "pc-result") {
    state.autoDetect.pendingCount = payload.pendingCount;
    updatePendingBanner();
    toast(
      payload.canceled
        ? `PC内探索を止めたよ。${payload.addedCount} 件を自動追加済み`
        : `PC内探索完了: ${payload.addedCount} 件のゲームを自動追加したよ`,
    );
    setPcSearchingUi(false);
  }
}

async function applyLocalCandidate(id, candidateId) {
  try {
    const data = unwrap(await api.applyLocalCandidate(id, candidateId));
    mergeLocalGame(data.game);
    toast(`「${data.game.name}」の情報を適用したよ`);
  } catch (err) {
    toast(`候補を適用できなかった: ${err.message}`);
  }
}

async function dismissLocalCheck(id) {
  try {
    const data = unwrap(await api.dismissLocalCheck(id));
    mergeLocalGame(data.game);
    toast("要確認を外したよ");
  } catch (err) {
    toast(`要確認を外せなかった: ${err.message}`);
  }
}

async function refreshLocalMetadata(id) {
  if (state.localMetadataPending.has(id)) return;
  state.localMetadataPending.add(id);
  if (state.openGameId === id) openDetail(id);
  try {
    const data = unwrap(await api.fetchLocalMetadata(id, true));
    mergeLocalGame(data.game);
    toast(
      data.game.needsCheck
        ? "候補を更新したよ。要確認から選んでね"
        : `「${data.game.name}」の情報を取得したよ`,
    );
  } catch (err) {
    toast(`情報を再取得できなかった: ${err.message}`);
  } finally {
    state.localMetadataPending.delete(id);
    if (state.openGameId === id) openDetail(id);
  }
}

async function removeLocalGame(id) {
  const game = findGame(id);
  if (!window.confirm(`「${game?.name ?? id}」をライブラリから削除する？\nファイル自体は消えないよ。`)) {
    return;
  }
  try {
    unwrap(await api.removeLocalGame(id));
    state.games = state.games.filter((g) => g.id !== id);
    delete state.userGames[id];
    closeDetail();
    renderAll();
    renderGenreChips();
    toast("ライブラリから削除したよ");
  } catch (err) {
    toast(`削除できなかった: ${err.message}`);
  }
}

/* ---------- 設定モーダル ---------- */

function refreshSettingsUi() {
  const { settings } = state;
  $("#steamId").value = settings.steamId || "";
  $("#apiKey").value = "";
  $("#apiKey").placeholder = settings.hasApiKey
    ? "保存済み（変更する場合だけ入力）"
    : "steamcommunity.com/dev/apikey で取得";
  $("#clearSettings").hidden = !settings.hasApiKey && !settings.steamId;
  $("#settingsNote").textContent = settings.encryptionAvailable
    ? settings.hasApiKey
      ? "APIキーは暗号化して保存済み。空欄のまま取り込めるよ。"
      : "入力したキーはこのPC内に暗号化して保存されるよ。"
    : "この環境では暗号化保存が使えないため、キーは保存されず取り込み時だけ使われるよ。";
}

function setSettingsStatus(message, isError = false) {
  const node = $("#settingsStatus");
  node.textContent = message;
  node.classList.toggle("error", isError);
}

function openSettings() {
  refreshSettingsUi();
  setSettingsStatus("");
  setAutoStatus("");
  renderWatchList();
  void refreshAutoDetectState();
  $("#settingsModal").classList.add("open");
}
function closeSettings() {
  $("#settingsModal").classList.remove("open");
}

async function importOwned() {
  const btn = $("#importBtn");
  btn.disabled = true;
  setSettingsStatus("Steamから所有ゲームを取り込み中…");
  try {
    const data = unwrap(
      await api.importSteam($("#apiKey").value.trim(), $("#steamId").value.trim()),
    );
    state.settings = data.settings ?? state.settings;
    const steamGames = data.games.filter((g) => g.source === "steam");
    const installedCount = steamGames.filter((g) => g.installed).length;
    applyLibraryData(
      data,
      `Steam 同期済み · 所有 ${steamGames.length}件（インストール済み ${installedCount}件）`,
    );
    setSettingsStatus(
      `取り込み完了: 全${steamGames.length}件（インストール済み ${installedCount}件）` +
        (data.keySaved ? "" : "\n※ キーは保存されなかったよ（暗号化が使えない環境）。"),
    );
    toast("所有ゲームを取り込んだよ");
    setTimeout(closeSettings, 900);
  } catch (err) {
    setSettingsStatus(`取り込めなかった: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    refreshSettingsUi();
  }
}

/* ---------- サイドバー・フィルター ---------- */

function applyCollapsed() {
  $("#app").classList.toggle("collapsed", state.collapsed);
  const btn = $("#collapseBtn");
  btn.textContent = state.collapsed ? "»" : "«";
  btn.title = state.collapsed ? "サイドバーを開く" : "サイドバーを折りたたむ";
}

function applyView() {
  document.querySelectorAll(".nav").forEach((nav) => {
    const isActive =
      (state.view.type === "home" && nav.dataset.view === "home") ||
      (state.view.type === "library" && nav.dataset.view === "library") ||
      (state.view.type === "shelf" && nav.dataset.shelf === state.view.shelf);
    nav.classList.toggle("active", isActive);
    if (isActive) {
      $("#pageTitle").textContent = nav.querySelector(".label").textContent;
    }
  });
  state.filters.checkOnly =
    state.view.type === "shelf" && state.view.shelf === "check";
  state.filters.hiddenOnly =
    state.view.type === "shelf" && state.view.shelf === "hidden";
  state.filters.includeHidden =
    state.view.type === "shelf" && state.view.shelf === "all";
}

function selectNav(nav) {
  if (nav.dataset.view) {
    state.view = { type: nav.dataset.view, shelf: null };
  } else if (
    nav.dataset.shelf === "check" ||
    nav.dataset.shelf === "hidden" ||
    nav.dataset.shelf === "all"
  ) {
    state.view = { type: "shelf", shelf: nav.dataset.shelf };
    state.filters.status.clear();
  } else if (nav.dataset.shelf) {
    state.view = { type: "shelf", shelf: nav.dataset.shelf };
    state.filters.status = new Set([nav.dataset.shelf]);
  }
  applyView();
  syncFilterChips();
  renderCounts();
  renderContinue();
  renderGrid();
  saveUiState();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/* ---------- イベント ---------- */

function bindEvents() {
  document.addEventListener("click", (event) => {
    const playBtn = event.target.closest("[data-play]");
    if (playBtn) {
      event.stopPropagation();
      playGame(findGame(playBtn.dataset.play));
      return;
    }
    const dailyBtn = event.target.closest("[data-daily]");
    if (dailyBtn) {
      event.stopPropagation();
      const game = findGame(dailyBtn.dataset.daily);
      if (game) setDailyDone(game.id, !game.dailyDone);
      return;
    }
    const applyCand = event.target.closest("[data-apply-candidate]");
    if (applyCand) {
      applyLocalCandidate(applyCand.dataset.id, applyCand.dataset.applyCandidate);
      return;
    }
    const dismissBtn = event.target.closest("[data-dismiss-check]");
    if (dismissBtn) {
      dismissLocalCheck(dismissBtn.dataset.dismissCheck);
      return;
    }
    const refreshBtn = event.target.closest("[data-refresh-local]");
    if (refreshBtn) {
      refreshLocalMetadata(refreshBtn.dataset.refreshLocal);
      return;
    }
    const removeBtn = event.target.closest("[data-remove-local]");
    if (removeBtn) {
      removeLocalGame(removeBtn.dataset.removeLocal);
      return;
    }
    const removeWatchBtn = event.target.closest("[data-remove-watch]");
    if (removeWatchBtn) {
      removeWatchFolder(removeWatchBtn.dataset.removeWatch);
      return;
    }
    const openUrlBtn = event.target.closest("[data-open-url]");
    if (openUrlBtn) {
      const url = openUrlBtn.dataset.openUrl;
      if (url.startsWith("https://")) window.open(url, "_blank");
      return;
    }
    const setHiddenBtn = event.target.closest("[data-sethidden]");
    if (setHiddenBtn) {
      setHidden(setHiddenBtn.dataset.id, setHiddenBtn.dataset.sethidden === "1");
      return;
    }
    const setSt = event.target.closest("[data-setstatus]");
    if (setSt) {
      setStatus(setSt.dataset.id, setSt.dataset.setstatus);
      return;
    }
    const chip = event.target.closest(".chip[data-f]");
    if (chip) {
      const f = chip.dataset.f;
      const v = chip.dataset.v;
      if (f === "installed") {
        state.filters.installedOnly = !state.filters.installedOnly;
      } else {
        const set = state.filters[f];
        if (set.has(v)) set.delete(v);
        else set.add(v);
        // 状態チップを手で変えたら棚表示とは切り離す
        if (f === "status" && state.view.type === "shelf") {
          state.view = { type: "library", shelf: null };
          applyView();
          renderCounts();
        }
      }
      syncFilterChips();
      renderGrid();
      saveUiState();
      return;
    }
    const opener = event.target.closest("[data-open]");
    if (opener) openDetail(opener.dataset.open);
  });

  /* カードのダブルクリックで即起動（シングルクリックは詳細）。
     1回目のクリックで開いた詳細は閉じてから起動する */
  document.addEventListener("dblclick", (event) => {
    if (event.target.closest("[data-play]")) return;
    if (event.target.closest("[data-daily]")) return;
    const opener = event.target.closest("[data-open]");
    if (!opener) return;
    const game = findGame(opener.dataset.open);
    if (!game) return;
    if (game.source === "local" && !game.installed) {
      toast(`「${game.name}」のファイルが見つからないよ`);
      return;
    }
    closeDetail();
    playGame(game);
  });

  $("#q").addEventListener("input", (event) => {
    state.filters.query = event.target.value.trim();
    renderGrid();
  });
  $("#sortSel").addEventListener("change", (event) => {
    state.sort = event.target.value;
    renderGrid();
    saveUiState();
  });

  $("#genreToggle").addEventListener("click", () => {
    $("#genrePanel").classList.toggle("open");
    updateGenreUI();
  });
  $("#genreClear").addEventListener("click", () => {
    state.filters.genre.clear();
    updateGenreUI();
    renderGrid();
    saveUiState();
  });

  document.querySelectorAll(".nav").forEach((nav) => {
    nav.addEventListener("click", () => selectNav(nav));
  });

  $("#collapseBtn").addEventListener("click", () => {
    state.collapsed = !state.collapsed;
    applyCollapsed();
    saveUiState();
  });

  $("#addLocal").addEventListener("click", openLocalModal);
  $("#closeLocal").addEventListener("click", closeLocalModal);
  $("#localModal").addEventListener("click", (event) => {
    if (event.target === event.currentTarget) closeLocalModal();
  });
  $("#chooseFolderBtn").addEventListener("click", chooseLocalFolder);
  $("#chooseExeBtn").addEventListener("click", chooseLocalExe);
  $("#registerLocalBtn").addEventListener("click", registerSelectedLocal);
  $("#dismissPendingBtn").addEventListener("click", dismissPendingCandidates);
  $("#pendingBannerOpen").addEventListener("click", openPendingCandidates);
  $("#addWatchBtn").addEventListener("click", addWatchFolder);
  $("#scanWatchBtn").addEventListener("click", () => {
    setAutoStatus("監視フォルダを確認中…");
    void runWatchScan("manual");
  });
  $("#pcSearchBtn").addEventListener("click", searchPcForRjGames);
  $("#pcCancelBtn").addEventListener("click", async () => {
    setPcStatus("探索を止めているよ…");
    try {
      await api.cancelPcSearch();
    } catch {
      // 止められなくても完了イベントで状態は戻る
    }
  });
  $("#scanList").addEventListener("change", updateRegisterButton);

  /* ドラッグ＆ドロップで追加 */
  let dragDepth = 0;
  const hasFiles = (event) =>
    [...(event.dataTransfer?.types ?? [])].includes("Files");
  window.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    $("#dropOverlay").classList.add("show");
  });
  window.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  window.addEventListener("dragleave", (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $("#dropOverlay").classList.remove("show");
  });
  window.addEventListener("drop", async (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    $("#dropOverlay").classList.remove("show");
    const paths = [...(event.dataTransfer?.files ?? [])]
      .map((file) => api.getPathForFile(file))
      .filter(Boolean);
    if (!paths.length) {
      toast("ドロップされたファイルのパスを取得できなかったよ");
      return;
    }
    try {
      const data = unwrap(await api.prepareLocalPaths(paths));
      await handlePreparedCandidates(data);
    } catch (err) {
      toast(`追加できなかった: ${err.message}`);
    }
  });
  $("#rescanBtn").addEventListener("click", scan);
  $("#bannerRetry").addEventListener("click", scan);
  $("#overlay").addEventListener("click", closeDetail);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeDetail();
      closeSettings();
      closeLocalModal();
    }
  });

  $("#openSettings").addEventListener("click", openSettings);
  $("#closeSettings").addEventListener("click", closeSettings);
  $("#settingsModal").addEventListener("click", (event) => {
    if (event.target === event.currentTarget) closeSettings();
  });
  $("#importBtn").addEventListener("click", importOwned);
  $("#clearSettings").addEventListener("click", async () => {
    try {
      const data = unwrap(await api.clearSettings());
      state.settings = data.settings;
      refreshSettingsUi();
      setSettingsStatus("保存済みのキーとSteamIDを削除したよ。");
    } catch (err) {
      setSettingsStatus(`削除できなかった: ${err.message}`, true);
    }
  });

  api.onAutoDetectEvent(handleAutoDetectEvent);

  api.onLocalMetadataProgress(({ game }) => {
    if (game) mergeLocalGame(game);
  });

  api.onMetadataProgress(({ appid, metadata }) => {
    state.metadataPending.delete(appid);
    const game = state.games.find((g) => g.appid === appid);
    if (game && metadata) {
      game.description = metadata.description ?? game.description;
      game.genres = metadata.genres ?? game.genres;
      game.categories = metadata.categories ?? game.categories;
      game.releaseDate = metadata.releaseDate ?? game.releaseDate;
      game.coverUrl = metadata.coverUrl ?? game.coverUrl;
      game.heroUrl = metadata.heroUrl ?? game.heroUrl;
      game.headerUrl = metadata.headerUrl ?? game.headerUrl;
      game.capsuleUrl = metadata.capsuleUrl ?? game.capsuleUrl;
      game.metadataLoaded = true;
      reannotate();
    }
    if (game && state.openGameId === game.id) openDetail(game.id);
    scheduleMetadataRefresh();
  });
}

/* ---------- 起動 ---------- */

async function init() {
  if (!api) {
    setSync("error", "Electron外で開かれている");
    showBanner(
      "Electron 経由で起動してね（npm start）。ブラウザで直接開くとスキャンは動かないよ。",
    );
    renderAll();
    return;
  }
  bindEvents();
  try {
    const boot = unwrap(await api.bootstrap());
    state.userGames = boot.userGames ?? {};
    state.settings = boot.settings ?? state.settings;
    applyAutoDetectState(boot.autoDetect);
    applyUiState(boot.ui);
  } catch {
    // 保存状態が読めなくても初期値で続行する
  }
  applyCollapsed();
  applyView();
  syncFilterChips();
  renderAll();
  renderGenreChips();
  await scan();
}

init();
