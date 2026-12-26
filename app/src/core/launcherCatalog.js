/**
 * 独自ランチャーゲーム（ブルアカ・NIKKE・HoYoverse系など）の
 * 既知タイトルカタログと検出判定。
 *
 * Steam / VNDB / DLsite のどれにも無いタイトルは既存の照合では
 * メタデータが埋まらないため、既知タイトルだけをカタログで持ち、
 * アンインストール情報（レジストリ）の DisplayName や既知の
 * インストール先フォルダと照合して自動登録する。
 *
 * 説明文は公式文のコピーではなく自分で書いた短い紹介。
 * 純データ＋純関数だけ（FS・ネットワーク・レジストリ読み取りは main 側）。
 */

/** 起動exeとして単独ではタイトル特定に使えない汎用名 */
const GENERIC_EXE_NAMES = new Set(["launcher.exe", "game.exe", "client.exe"]);

/**
 * カタログ本体。
 * - displayNames: レジストリ DisplayName / フォルダ名の照合パターン（日英両方）
 * - exeNames: 起動候補exe（優先順。launcher.exe は設置フォルダ内でのみ使う）
 * - knownPaths: レジストリで見つからない場合の既知インストール先候補
 *   （%環境変数% テンプレート。存在確認してから使う）
 * - steamAppIds: Steam版と重複登録しないための appid（確実なものだけ）
 * - coverUrl: 任意。直接指定のカバー画像URL。指定があれば公式サイトの
 *   og:image 等の抽出より優先する（og:image がダウンロード訴求バナーや
 *   低解像度のタイトル向け）。未指定は従来どおり公式サイトから抽出する
 * - wikiUrl: 任意。攻略サイトURL（詳細ドロワーの「攻略サイト」ボタン用）。
 *   攻略サイトが無いもの（XXMI Launcher）は未指定でボタンを出さない
 */
export const LAUNCHER_CATALOG = [
  {
    id: "blue-archive",
    title: "ブルーアーカイブ",
    publisher: "Yostar",
    genres: ["RPG", "学園", "育成"],
    description:
      "学園都市キヴォトスを舞台に、先生として生徒たちを導く学園RPG。部隊編成とスキル発動のタイミングが鍵になる戦闘と、生徒ごとの物語が中心。",
    officialUrl: "https://bluearchive.jp/",
    wikiUrl: "https://game8.jp/blue-archive",
    // 公式サイトの og:image は低解像度で荒いため、5周年記念特設サイトの
    // キービジュアル（1772x1005、約463KB）を直接指定する
    coverUrl:
      "https://webusstatic.yo-star.com/bluearchive_jp/5th-anniversary/prod/assets/kv-big2-9c5b4d36.png",
    displayNames: ["ブルーアーカイブ", "Blue Archive"],
    exeNames: ["BlueArchive.exe", "Blue Archive.exe", "launcher.exe"],
    folderNames: ["BlueArchive_JP", "BlueArchive", "Blue Archive"],
    knownPaths: [
      "%ProgramFiles%\\YostarGames\\BlueArchive_JP",
      "%ProgramFiles(x86)%\\YostarGames\\BlueArchive_JP",
    ],
    steamAppIds: [],
  },
  {
    id: "nikke",
    title: "勝利の女神：NIKKE",
    publisher: "Level Infinite",
    genres: ["シューティング", "RPG", "育成"],
    description:
      "人類の存亡を懸けて戦う少女型兵器ニケたちを指揮する、背後視点のガンシューティングRPG。遮蔽物を使った撃ち合いとキャラ育成が軸。",
    officialUrl: "https://nikke-jp.com/",
    wikiUrl: "https://gamewith.jp/nikke/",
    // 公式サイトの og:image は「ダウンロード！」訴求バナーのため、
    // 2.5周年記念キービジュアル（PR TIMES 配信画像の原寸）を直接指定する
    coverUrl:
      "https://prcdn.freetls.fastly.net/release_image/145037/45/145037-45-7efba29aff5cb5192b19dd150a7e7dfd-1920x1080.jpg",
    displayNames: ["勝利の女神：NIKKE", "勝利の女神:NIKKE", "GODDESS OF VICTORY: NIKKE", "NIKKE"],
    exeNames: ["nikke_launcher.exe", "NIKKE.exe", "launcher.exe"],
    folderNames: ["NIKKE"],
    knownPaths: ["%ProgramFiles%\\NIKKE", "%ProgramFiles(x86)%\\NIKKE"],
    steamAppIds: [],
  },
  {
    id: "genshin-impact",
    title: "原神",
    publisher: "HoYoverse",
    genres: ["オープンワールド", "アクションRPG", "冒険"],
    description:
      "七つの元素が交わる世界テイワットを旅するオープンワールドRPG。元素反応を組み合わせた戦闘と、広大なマップの探索が魅力。",
    officialUrl: "https://genshin.hoyoverse.com/ja/",
    wikiUrl: "https://game8.jp/genshin",
    // 公式サイトはJS描画で og:image が空のため、Ver.7.3キービジュアル
    // （PR TIMES 配信画像の原寸 1920x1080、約529KB）を直接指定する
    coverUrl:
      "https://prcdn.freetls.fastly.net/release_image/96124/479/96124-479-3ab9758de65f82c3218eca68900f9e65-1920x1080.jpg",
    displayNames: ["原神", "Genshin Impact"],
    exeNames: ["GenshinImpact.exe", "YuanShen.exe", "launcher.exe"],
    folderNames: ["Genshin Impact"],
    knownPaths: [
      "%ProgramFiles%\\Genshin Impact",
      "%ProgramFiles(x86)%\\Genshin Impact",
    ],
    steamAppIds: [],
  },
  {
    id: "honkai-star-rail",
    title: "崩壊：スターレイル",
    publisher: "HoYoverse",
    genres: ["RPG", "ターン制バトル", "SF"],
    description:
      "星穹列車に乗って銀河を巡るスペースファンタジーRPG。弱点撃破を狙うターン制バトルと、惑星ごとの物語が楽しめる。",
    officialUrl: "https://hsr.hoyoverse.com/ja-jp/",
    wikiUrl: "https://game8.jp/houkaistarrail",
    displayNames: ["崩壊：スターレイル", "崩壊:スターレイル", "Honkai: Star Rail"],
    exeNames: ["StarRail.exe", "launcher.exe"],
    folderNames: ["Star Rail", "Honkai Star Rail"],
    knownPaths: ["%ProgramFiles%\\Star Rail", "%ProgramFiles(x86)%\\Star Rail"],
    steamAppIds: [],
  },
  {
    id: "zenless-zone-zero",
    title: "ゼンレスゾーンゼロ",
    publisher: "HoYoverse",
    genres: ["アクションRPG", "都市", "育成"],
    description:
      "災害ホロウに侵食された都市ニューエリー都を舞台にしたアクションRPG。プロキシとしてエージェントたちを導き、スタイリッシュな連携バトルを繰り広げる。",
    officialUrl: "https://zenless.hoyoverse.com/ja-jp/",
    wikiUrl: "https://game8.jp/zenless",
    displayNames: ["ゼンレスゾーンゼロ", "Zenless Zone Zero"],
    exeNames: ["ZenlessZoneZero.exe", "launcher.exe"],
    folderNames: ["ZenlessZoneZero Game", "ZenlessZoneZero", "Zenless Zone Zero"],
    knownPaths: [
      "%ProgramFiles%\\ZenlessZoneZero Game",
      "%ProgramFiles%\\ZenlessZoneZero",
    ],
    steamAppIds: [],
  },
  {
    id: "honkai-impact-3rd",
    title: "崩壊3rd",
    publisher: "HoYoverse",
    genres: ["アクションRPG", "育成"],
    description:
      "ヴァルキリーと呼ばれる少女たちが崩壊に立ち向かうアクションRPG。回避と連携を駆使した高速バトルと、重厚なストーリーが特徴。",
    officialUrl: "https://honkaiimpact3.hoyoverse.com/ja-jp/",
    wikiUrl: "https://wikiwiki.jp/houkai/",
    // 公式サイトはJS描画で og:image が無いため、Ver.7.6キービジュアル
    // （PR TIMES 配信画像の原寸 1920x1080、約422KB）を直接指定する
    coverUrl:
      "https://prcdn.freetls.fastly.net/release_image/96124/232/96124-232-6a6021d556e8dcc98788f9eeed8fd7f1-1920x1080.jpg",
    displayNames: ["崩壊3rd", "Honkai Impact 3rd"],
    exeNames: ["BH3.exe", "launcher.exe"],
    folderNames: ["Honkai Impact 3rd"],
    knownPaths: ["%ProgramFiles%\\Honkai Impact 3rd"],
    steamAppIds: [],
  },
  {
    id: "wuthering-waves",
    title: "鳴潮",
    publisher: "Kuro Games",
    genres: ["オープンワールド", "アクションRPG"],
    description:
      "漂泊者として記憶を失った世界を旅するオープンワールドアクションRPG。パリィや回避を軸にした歯ごたえのある戦闘が売り。",
    officialUrl: "https://wutheringwaves.kurogames.com/jp/",
    wikiUrl: "https://game8.jp/meicho",
    // 公式サイトはJS描画で og:image が無いため、Steam版のライブラリヒーロー
    // （1920x620、約644KB、文字なし）を直接指定する
    coverUrl:
      "https://cdn.cloudflare.steamstatic.com/steam/apps/3513350/library_hero.jpg",
    displayNames: ["鳴潮", "Wuthering Waves"],
    exeNames: ["Wuthering Waves.exe", "Client-Win64-Shipping.exe", "launcher.exe"],
    folderNames: ["Wuthering Waves"],
    knownPaths: ["%ProgramFiles%\\Wuthering Waves"],
    // Steam版（appid 3513350）が登録済みなら二重登録しない
    steamAppIds: [3513350],
  },
  {
    id: "girls-frontline-2",
    title: "ドールズフロントライン2：エクシリウム",
    publisher: "Sunborn",
    genres: ["タクティクス", "RPG", "SF"],
    description:
      "戦術人形たちを率いて戦うターン制タクティカルRPG。高低差や遮蔽を活かした位置取りと、荒廃した世界での物語が軸。",
    officialUrl: "https://gf2exilium.sunborngame.com/jp/",
    wikiUrl: "https://gamerch.com/gf2wiki/",
    // 公式サイトはJS描画で og:image が無いため、Steam版（appid 3308670）の
    // ライブラリヒーロー（1920x620、約421KB、文字なし）を直接指定する
    coverUrl:
      "https://cdn.cloudflare.steamstatic.com/steam/apps/3308670/library_hero.jpg",
    displayNames: [
      "ドールズフロントライン2：エクシリウム",
      "ドールズフロントライン2",
      "Girls' Frontline 2: Exilium",
      "Girls' Frontline 2",
    ],
    exeNames: ["GF2_Exilium.exe", "GF2Exilium.exe", "launcher.exe"],
    folderNames: ["GF2 Exilium", "Girls Frontline 2"],
    knownPaths: ["%ProgramFiles%\\GF2 Exilium"],
    steamAppIds: [3308670],
  },
  {
    id: "stella-sora",
    title: "ステラソラ",
    publisher: "Yostar",
    genres: ["アクションRPG", "育成"],
    description:
      "魔王として目覚めた主人公が、巡遊者たちと塔を巡るアクションRPG。ビルド構築と周回育成が中心。",
    officialUrl: "https://stellasora.jp/",
    wikiUrl: "https://game8.jp/stellasora",
    displayNames: ["ステラソラ", "Stella Sora"],
    exeNames: ["StellaSora.exe", "launcher.exe"],
    folderNames: ["StellaSora_JP", "StellaSora", "Stella Sora"],
    knownPaths: ["%ProgramFiles%\\YostarGames\\StellaSora_JP"],
    steamAppIds: [],
  },
  {
    id: "neverness-to-everness",
    title: "NTE: Neverness to Everness",
    publisher: "Hotta Studio",
    genres: ["オープンワールド", "アクションRPG", "都市"],
    description:
      "超自然現象「異象」が日常に溶け込んだ都市ヘテロシティを舞台にしたオープンワールドRPG。異象ハンターとして街を駆け回り、車や住居のカスタマイズも楽しめる。",
    officialUrl: "https://nte.perfectworld.com/jp/",
    wikiUrl: "https://game8.jp/nte",
    displayNames: ["Neverness to Everness", "NTE", "異環"],
    exeNames: ["NTE.exe", "NevernessToEverness.exe", "HTGame.exe", "launcher.exe"],
    folderNames: ["Neverness to Everness", "NTE"],
    knownPaths: [
      "%ProgramFiles%\\Neverness to Everness",
      "%ProgramFiles(x86)%\\Neverness to Everness",
    ],
    steamAppIds: [],
  },
  {
    id: "xxmi-launcher",
    title: "XXMI Launcher",
    publisher: "SpectrumQT",
    genres: ["モッド管理", "ランチャー"],
    description:
      "原神・ゼンゼロ・鳴潮など複数のゲーム向けモッドをまとめて管理・起動できるランチャー。モッドの有効化やプロファイル切り替えを一箇所で行える。",
    officialUrl: "https://github.com/SpectrumQT/XXMI-Launcher",
    displayNames: ["XXMI Launcher", "XXMI"],
    exeNames: ["XXMI Launcher.exe", "XXMI.exe"],
    folderNames: ["XXMI Launcher", "XXMI"],
    knownPaths: [
      "%ProgramFiles%\\XXMI Launcher",
      "%LocalAppData%\\Programs\\XXMI Launcher",
    ],
    steamAppIds: [],
  },
];

/** カタログIDからエントリを引く */
export function catalogEntryById(id) {
  return LAUNCHER_CATALOG.find((entry) => entry.id === id) ?? null;
}

/** 照合用に名前を正規化する（全半角・大小・記号・空白の揺れを吸収） */
export function normalizeCatalogName(name) {
  return String(name ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * 正規化済みパターンが正規化済み名前と一致するか。
 * 完全一致・前方一致（バージョン等の接尾辞を許容）を基本とし、
 * 十分長いパターンだけ部分一致も許す（短い名前の誤爆防止）。
 */
function patternMatches(pattern, normalizedName) {
  if (!pattern || !normalizedName) return false;
  if (normalizedName === pattern) return true;
  if (normalizedName.startsWith(pattern)) return true;
  return pattern.length >= 6 && normalizedName.includes(pattern);
}

/** パターン群の中で最も長く一致したものの長さを返す（0なら不一致） */
function bestPatternLength(patterns, normalizedName) {
  let best = 0;
  for (const raw of patterns ?? []) {
    const pattern = normalizeCatalogName(raw);
    if (patternMatches(pattern, normalizedName)) {
      best = Math.max(best, pattern.length);
    }
  }
  return best;
}

/**
 * DisplayName（レジストリのアンインストール名）からカタログを引く。
 * 複数一致したら最も長いパターンで一致したものを正とする。
 */
export function matchCatalogByDisplayName(displayName) {
  const normalized = normalizeCatalogName(displayName);
  if (!normalized) return null;
  let best = null;
  let bestLength = 0;
  for (const entry of LAUNCHER_CATALOG) {
    const length = bestPatternLength(
      [...entry.displayNames, entry.title],
      normalized,
    );
    if (length > bestLength) {
      best = entry;
      bestLength = length;
    }
  }
  return best;
}

/** フォルダ名からカタログを引く（既知フォルダ名＋表示名パターン） */
export function matchCatalogByFolderName(folderName) {
  const normalized = normalizeCatalogName(folderName);
  if (!normalized) return null;
  let best = null;
  let bestLength = 0;
  for (const entry of LAUNCHER_CATALOG) {
    const length = bestPatternLength(
      [...(entry.folderNames ?? []), ...entry.displayNames],
      normalized,
    );
    if (length > bestLength) {
      best = entry;
      bestLength = length;
    }
  }
  return best;
}

/**
 * exe名からカタログを引く。
 * launcher.exe のような汎用名は単独では特定できないので対象外。
 */
export function matchCatalogByExeName(exeName) {
  const base = String(exeName ?? "").split(/[\\/]/).pop().toLowerCase();
  if (!base || GENERIC_EXE_NAMES.has(base)) return null;
  return (
    LAUNCHER_CATALOG.find((entry) =>
      entry.exeNames.some((name) => name.toLowerCase() === base),
    ) ?? null
  );
}

/** 既存ローカルレコードがカタログのどれに当たるか（遡及適用用） */
export function matchCatalogForRecord(record) {
  if (!record) return null;
  if (record.launcherId) return catalogEntryById(record.launcherId);
  const exeBase = String(record.exePath ?? "").split(/[\\/]/).pop();
  return (
    matchCatalogByExeName(exeBase) ??
    matchCatalogByDisplayName(record.name) ??
    matchCatalogByDisplayName(record.titleGuess) ??
    matchCatalogByFolderName(
      String(record.folderPath ?? "").split(/[\\/]/).filter(Boolean).pop(),
    )
  );
}

/** 自動検出の dismissed キー（削除したゲームを復活させない） */
export function launcherDismissKey(catalogId) {
  return `launcher:${catalogId}`;
}

/** DisplayIcon 値（"C:\\...\\game.exe,0" 形式）からパスを取り出す */
export function parseDisplayIconPath(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const withoutIndex = text
    .replace(/,-?\d+\s*$/, "")
    .trim()
    .replace(/^"+|"+$/g, "")
    .trim();
  return withoutIndex || null;
}

/**
 * PowerShell でアンインストール情報を ConvertTo-Json した出力をパースする。
 * 単体オブジェクト／配列の両方、キー大小文字の揺れに対応する。
 */
export function parseUninstallEntries(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText ?? ""));
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const entries = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const get = (key) => {
      const found = Object.keys(item).find(
        (k) => k.toLowerCase() === key.toLowerCase(),
      );
      const value = found ? item[found] : null;
      return typeof value === "string" ? value.trim() : "";
    };
    const displayName = get("DisplayName");
    if (!displayName) continue;
    entries.push({
      displayName,
      installLocation: get("InstallLocation").replace(/^"+|"+$/g, "") || null,
      displayIcon: parseDisplayIconPath(get("DisplayIcon")),
      publisher: get("Publisher") || null,
      uninstallString: get("UninstallString") || null,
    });
  }
  return entries;
}

/** %ProgramFiles% 等のテンプレートを環境変数で展開する（無ければ null） */
export function expandEnvPath(template, env = {}) {
  const lookup = new Map(
    Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]),
  );
  let missing = false;
  const expanded = String(template ?? "").replace(/%([^%]+)%/g, (_, name) => {
    const value = lookup.get(name.toLowerCase());
    if (!value) {
      missing = true;
      return "";
    }
    return value;
  });
  return missing || !expanded ? null : expanded;
}

function pathKeyOf(filePath) {
  return String(filePath ?? "")
    .trim()
    .replace(/\//g, "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
}

function isUnderPath(childPath, parentPath) {
  const child = pathKeyOf(childPath);
  const parent = pathKeyOf(parentPath);
  if (!child || !parent) return false;
  return child === parent || child.startsWith(parent + "\\");
}

/** Steam側に同じタイトルが既にあるか（appid またはタイトル一致） */
export function hasSteamDuplicate(entry, steamGames) {
  for (const game of steamGames ?? []) {
    if (!game) continue;
    if (game.appid && entry.steamAppIds?.includes(Number(game.appid))) {
      return true;
    }
    const normalized = normalizeCatalogName(game.name);
    if (
      normalized &&
      bestPatternLength([...entry.displayNames, entry.title], normalized) > 0 &&
      // Steam側の名前がパターンとほぼ一致する場合だけ（部分一致の誤爆防止）
      [...entry.displayNames, entry.title].some((raw) => {
        const pattern = normalizeCatalogName(raw);
        return normalized === pattern || normalized.startsWith(pattern);
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 検出結果を「登録するもの」と「見送るもの」に振り分ける（純関数）。
 *
 * @param {object} params
 * @param {object[]} [params.uninstallEntries] parseUninstallEntries の戻り値
 * @param {{catalogId:string, installLocation:string}[]} [params.knownPathHits]
 *   既知インストール先の存在確認で見つかったもの
 * @param {object[]} [params.existingRecords] 既存ローカルレコード
 * @param {string[]} [params.dismissedKeys] 自動検出の dismissed キー
 * @param {{appid?:number, name?:string}[]} [params.steamGames] Steam側ゲーム
 * @returns {{toRegister:object[], skipped:{catalogId:string, reason:string}[]}}
 */
export function planLauncherDetection({
  uninstallEntries = [],
  knownPathHits = [],
  existingRecords = [],
  dismissedKeys = [],
  steamGames = [],
} = {}) {
  const dismissed = new Set(dismissedKeys);
  const detections = new Map(); // catalogId -> detection（レジストリ優先）
  for (const item of uninstallEntries) {
    const entry = matchCatalogByDisplayName(item.displayName);
    if (!entry || detections.has(entry.id)) continue;
    detections.set(entry.id, {
      entry,
      catalogId: entry.id,
      title: entry.title,
      installLocation: item.installLocation ?? null,
      displayIcon: item.displayIcon ?? null,
      displayName: item.displayName,
      matchedBy: "registry",
    });
  }
  for (const hit of knownPathHits) {
    const entry = catalogEntryById(hit.catalogId);
    if (!entry || detections.has(entry.id)) continue;
    detections.set(entry.id, {
      entry,
      catalogId: entry.id,
      title: entry.title,
      installLocation: hit.installLocation ?? null,
      displayIcon: null,
      displayName: null,
      matchedBy: "known-path",
    });
  }

  const toRegister = [];
  const skipped = [];
  for (const detection of detections.values()) {
    const { entry } = detection;
    if (dismissed.has(launcherDismissKey(entry.id))) {
      skipped.push({ catalogId: entry.id, reason: "dismissed" });
      continue;
    }
    const already = (existingRecords ?? []).some(
      (record) =>
        record.launcherId === entry.id ||
        normalizeCatalogName(record.name) ===
          normalizeCatalogName(entry.title) ||
        normalizeCatalogName(record.titleGuess) ===
          normalizeCatalogName(entry.title) ||
        (detection.installLocation &&
          isUnderPath(record.exePath, detection.installLocation)),
    );
    if (already) {
      skipped.push({ catalogId: entry.id, reason: "already-registered" });
      continue;
    }
    if (hasSteamDuplicate(entry, steamGames)) {
      skipped.push({ catalogId: entry.id, reason: "steam-duplicate" });
      continue;
    }
    toRegister.push(detection);
  }
  return { toRegister, skipped };
}

/** カタログからメタデータ（既存メタデータ形式）を組み立てる */
export function metadataForCatalog(entry) {
  return {
    candidateId: `launcher:${entry.id}`,
    source: "launcher",
    sourceId: entry.id,
    title: entry.title,
    matchedTitle: entry.title,
    description: entry.description,
    descriptionLang: "ja",
    genres: [...entry.genres],
    developers: [entry.publisher],
    publishers: [entry.publisher],
    releaseDate: null,
    coverUrl: null,
    heroUrl: null,
    headerUrl: null,
    productUrl: entry.officialUrl,
    wikiUrl: entry.wikiUrl ?? null,
    score: 1,
  };
}

/**
 * 公式サイトHTMLからカバー画像URLを取り出す（相対URLは解決する）。
 * 優先順位: og:image > twitter:image > apple-touch-icon。
 * og:image が無い公式サイトでもカバーが付くようフォールバックする。
 */
export function extractCoverImageUrl(html, baseUrl) {
  const text = String(html ?? "");
  const found = new Map();
  const attr = (tag, name) =>
    tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i"))?.[1];
  const consider = (key, raw) => {
    if (!raw || found.has(key)) return;
    const decoded = raw
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .trim();
    try {
      const url = new URL(decoded, baseUrl);
      if (url.protocol === "https:" || url.protocol === "http:") {
        found.set(key, url.href);
      }
    } catch {
      // 次の候補へ
    }
  };
  for (const tag of text.match(/<meta\b[^>]*>/gi) ?? []) {
    const property = (attr(tag, "property") ?? attr(tag, "name"))?.toLowerCase();
    if (property === "og:image" || property === "og:image:url") {
      consider("og", attr(tag, "content"));
    } else if (
      property === "twitter:image" ||
      property === "twitter:image:src"
    ) {
      consider("twitter", attr(tag, "content"));
    }
  }
  for (const tag of text.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = attr(tag, "rel")?.toLowerCase() ?? "";
    if (rel.split(/\s+/).includes("apple-touch-icon") ||
        rel.split(/\s+/).includes("apple-touch-icon-precomposed")) {
      consider("icon", attr(tag, "href"));
    }
  }
  return found.get("og") ?? found.get("twitter") ?? found.get("icon") ?? null;
}

/** 旧名（og:image のみだった頃の呼び名）。extractCoverImageUrl と同じ */
export function extractOgImageUrl(html, baseUrl) {
  return extractCoverImageUrl(html, baseUrl);
}

/**
 * ランチャーカバーの取得元URLを決める。
 * カタログに coverUrl（直接指定）があればそれを優先し、公式サイトHTMLの
 * 抽出はしない。未指定・不正なURLの場合は従来どおりHTMLから抽出する。
 * html が null の場合（直接指定だけ確認したいとき）は抽出をスキップする。
 */
export function resolveLauncherCoverUrl(entry, html, baseUrl) {
  const direct = entry?.coverUrl;
  if (typeof direct === "string" && direct.trim()) {
    try {
      const url = new URL(direct.trim());
      if (url.protocol === "https:" || url.protocol === "http:") {
        return url.href;
      }
    } catch {
      // 不正な直接指定は無視して抽出へ落とす
    }
  }
  if (html == null) return null;
  return extractCoverImageUrl(html, baseUrl ?? entry?.officialUrl);
}

/** カバー画像として受け入れてよいか（Content-Type とサイズ上限） */
export const COVER_MAX_BYTES = 5 * 1024 * 1024;
const COVER_CONTENT_TYPES = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
]);

export function coverImageExtension(contentType) {
  const type = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  return COVER_CONTENT_TYPES.get(type) ?? null;
}

export function isAcceptableCoverImage({ contentType, byteLength } = {}) {
  return (
    Boolean(coverImageExtension(contentType)) &&
    Number.isFinite(byteLength) &&
    byteLength > 0 &&
    byteLength <= COVER_MAX_BYTES
  );
}
