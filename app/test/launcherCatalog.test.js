import { test } from "node:test";
import assert from "node:assert/strict";

import {
  LAUNCHER_CATALOG,
  matchCatalogByDisplayName,
  matchCatalogByFolderName,
  matchCatalogByExeName,
  matchCatalogForRecord,
  parseUninstallEntries,
  parseDisplayIconPath,
  expandEnvPath,
  planLauncherDetection,
  metadataForCatalog,
  extractOgImageUrl,
  extractCoverImageUrl,
  resolveLauncherCoverUrl,
  isAcceptableCoverImage,
  coverImageExtension,
  launcherDismissKey,
} from "../src/core/launcherCatalog.js";

test("カタログ: ブルアカ・NIKKE・HoYoverse系・NTE・XXMIを含む", () => {
  const ids = LAUNCHER_CATALOG.map((e) => e.id);
  for (const id of [
    "blue-archive",
    "nikke",
    "genshin-impact",
    "honkai-star-rail",
    "zenless-zone-zero",
    "wuthering-waves",
    "girls-frontline-2",
    "neverness-to-everness",
    "xxmi-launcher",
  ]) {
    assert.ok(ids.includes(id), id);
  }
  for (const entry of LAUNCHER_CATALOG) {
    assert.ok(entry.title && entry.description && entry.genres.length);
    assert.match(entry.officialUrl, /^https:\/\//);
    assert.ok(entry.exeNames.length);
  }
});

test("DisplayName照合: 日本語・英語・接尾辞付き", () => {
  assert.equal(matchCatalogByDisplayName("ブルーアーカイブ")?.id, "blue-archive");
  assert.equal(matchCatalogByDisplayName("Blue Archive")?.id, "blue-archive");
  assert.equal(matchCatalogByDisplayName("勝利の女神：NIKKE")?.id, "nikke");
  assert.equal(
    matchCatalogByDisplayName("GODDESS OF VICTORY: NIKKE")?.id,
    "nikke",
  );
  assert.equal(matchCatalogByDisplayName("原神")?.id, "genshin-impact");
  assert.equal(matchCatalogByDisplayName("Genshin Impact")?.id, "genshin-impact");
  assert.equal(matchCatalogByDisplayName("崩壊：スターレイル")?.id, "honkai-star-rail");
  assert.equal(matchCatalogByDisplayName("崩壊3rd")?.id, "honkai-impact-3rd");
  assert.equal(matchCatalogByDisplayName("鳴潮")?.id, "wuthering-waves");
  // カタログから外したタイトルは拾わない
  assert.equal(matchCatalogByDisplayName("ウマ娘 プリティーダービー"), null);
  // バージョン等の接尾辞
  assert.equal(matchCatalogByDisplayName("Blue Archive 1.0")?.id, "blue-archive");
  // 無関係なものは拾わない
  assert.equal(matchCatalogByDisplayName("Microsoft Edge"), null);
  assert.equal(matchCatalogByDisplayName("Steam"), null);
  assert.equal(matchCatalogByDisplayName(""), null);
});

test("フォルダ名・exe名照合: 汎用launcher.exeは単独で特定しない", () => {
  assert.equal(matchCatalogByFolderName("BlueArchive_JP")?.id, "blue-archive");
  assert.equal(matchCatalogByFolderName("Genshin Impact")?.id, "genshin-impact");
  assert.equal(matchCatalogByExeName("BlueArchive.exe")?.id, "blue-archive");
  assert.equal(matchCatalogByExeName("StarRail.exe")?.id, "honkai-star-rail");
  assert.equal(matchCatalogByExeName("C:\\Games\\NIKKE\\nikke_launcher.exe")?.id, "nikke");
  assert.equal(matchCatalogByExeName("launcher.exe"), null);
  assert.equal(matchCatalogByExeName("notepad.exe"), null);
});

test("既存レコード照合: launcherId・exe名・タイトル", () => {
  assert.equal(
    matchCatalogForRecord({ launcherId: "nikke", exePath: "C:\\x\\a.exe" })?.id,
    "nikke",
  );
  assert.equal(
    matchCatalogForRecord({ exePath: "D:\\Games\\ZenlessZoneZero.exe" })?.id,
    "zenless-zone-zero",
  );
  assert.equal(
    matchCatalogForRecord({ exePath: "D:\\a\\game.exe", name: "ブルーアーカイブ" })?.id,
    "blue-archive",
  );
  assert.equal(
    matchCatalogForRecord({ exePath: "D:\\a\\game.exe", name: "無関係" }),
    null,
  );
});

test("アンインストール情報のパース: 配列・単体・壊れたJSON", () => {
  const json = JSON.stringify([
    {
      DisplayName: "ブルーアーカイブ",
      InstallLocation: "C:\\Program Files\\YostarGames\\BlueArchive_JP",
      DisplayIcon: "C:\\Program Files\\YostarGames\\BlueArchive_JP\\BlueArchive.exe,0",
      Publisher: "Yostar",
      UninstallString: "C:\\...\\uninstall.exe",
    },
    { DisplayName: "", InstallLocation: "C:\\x" },
    { displayname: "原神", installlocation: '"C:\\Program Files\\Genshin Impact"' },
  ]);
  const entries = parseUninstallEntries(json);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].displayName, "ブルーアーカイブ");
  assert.equal(
    entries[0].displayIcon,
    "C:\\Program Files\\YostarGames\\BlueArchive_JP\\BlueArchive.exe",
  );
  assert.equal(entries[1].installLocation, "C:\\Program Files\\Genshin Impact");

  const single = parseUninstallEntries(
    JSON.stringify({ DisplayName: "勝利の女神：NIKKE" }),
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].installLocation, null);

  assert.deepEqual(parseUninstallEntries("not json"), []);
  assert.deepEqual(parseUninstallEntries(""), []);
  assert.equal(parseDisplayIconPath('"C:\\a\\b.exe",-1'), "C:\\a\\b.exe");
  assert.equal(parseDisplayIconPath(""), null);
});

test("既知パスの環境変数展開", () => {
  const env = { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" };
  assert.equal(
    expandEnvPath("%ProgramFiles%\\NIKKE", env),
    "C:\\Program Files\\NIKKE",
  );
  assert.equal(expandEnvPath("%programfiles%\\NIKKE", env), "C:\\Program Files\\NIKKE");
  assert.equal(expandEnvPath("%UNKNOWN%\\NIKKE", env), null);
});

test("検出計画: 新規は登録、既登録・dismissed・Steam重複は見送る", () => {
  const plan = planLauncherDetection({
    uninstallEntries: [
      {
        displayName: "ブルーアーカイブ",
        installLocation: "C:\\Program Files\\YostarGames\\BlueArchive_JP",
        displayIcon: null,
      },
      { displayName: "勝利の女神：NIKKE", installLocation: "C:\\Program Files\\NIKKE" },
      { displayName: "原神", installLocation: "C:\\Program Files\\Genshin Impact" },
      { displayName: "鳴潮", installLocation: "C:\\Program Files\\Wuthering Waves" },
      { displayName: "Microsoft Edge", installLocation: "C:\\Program Files\\Edge" },
    ],
    existingRecords: [
      {
        launcherId: "nikke",
        name: "勝利の女神：NIKKE",
        exePath: "C:\\Program Files\\NIKKE\\nikke_launcher.exe",
      },
    ],
    dismissedKeys: [launcherDismissKey("genshin-impact")],
    steamGames: [{ appid: 3513350, name: "鳴潮" }],
  });
  assert.deepEqual(
    plan.toRegister.map((d) => d.catalogId),
    ["blue-archive"],
  );
  assert.equal(plan.toRegister[0].matchedBy, "registry");
  const reasons = Object.fromEntries(plan.skipped.map((s) => [s.catalogId, s.reason]));
  assert.equal(reasons["nikke"], "already-registered");
  assert.equal(reasons["genshin-impact"], "dismissed");
  assert.equal(reasons["wuthering-waves"], "steam-duplicate");
});

test("検出計画: 既知パス補完と、タイトル一致の既登録判定", () => {
  const plan = planLauncherDetection({
    uninstallEntries: [],
    knownPathHits: [
      { catalogId: "zenless-zone-zero", installLocation: "C:\\Program Files\\ZenlessZoneZero Game" },
      { catalogId: "stella-sora", installLocation: "C:\\Program Files\\YostarGames\\StellaSora_JP" },
    ],
    existingRecords: [
      { name: "ステラソラ", exePath: "D:\\games\\StellaSora.exe" },
    ],
  });
  assert.deepEqual(
    plan.toRegister.map((d) => [d.catalogId, d.matchedBy]),
    [["zenless-zone-zero", "known-path"]],
  );
  assert.deepEqual(plan.skipped, [
    { catalogId: "stella-sora", reason: "already-registered" },
  ]);
});

test("検出計画: Steamタイトル一致でも二重登録しない（鳴潮）", () => {
  const plan = planLauncherDetection({
    uninstallEntries: [
      { displayName: "Wuthering Waves", installLocation: "D:\\Wuthering Waves" },
    ],
    steamGames: [{ appid: 9999999, name: "鳴潮" }],
  });
  assert.equal(plan.toRegister.length, 0);
  assert.equal(plan.skipped[0].reason, "steam-duplicate");
});

test("メタデータ組み立て: source=launcher・公式URL・要確認なし相当", () => {
  const entry = LAUNCHER_CATALOG.find((e) => e.id === "blue-archive");
  const metadata = metadataForCatalog(entry);
  assert.equal(metadata.source, "launcher");
  assert.equal(metadata.title, "ブルーアーカイブ");
  assert.equal(metadata.productUrl, "https://bluearchive.jp/");
  assert.equal(metadata.score, 1);
  assert.ok(metadata.genres.length);
  assert.ok(metadata.description.length > 10);
});

test("og:image抽出: 属性順・相対URL・&amp;", () => {
  assert.equal(
    extractOgImageUrl(
      '<meta property="og:image" content="https://example.com/cover.jpg">',
      "https://example.com/",
    ),
    "https://example.com/cover.jpg",
  );
  assert.equal(
    extractOgImageUrl(
      '<meta content="/img/og.png?a=1&amp;b=2" property="og:image">',
      "https://example.com/page/",
    ),
    "https://example.com/img/og.png?a=1&b=2",
  );
  assert.equal(
    extractOgImageUrl('<meta property="og:title" content="x">', "https://e.com/"),
    null,
  );
  assert.equal(extractOgImageUrl("", "https://e.com/"), null);
});

test("カバー画像の受け入れ判定: Content-Typeとサイズ上限", () => {
  assert.equal(coverImageExtension("image/jpeg; charset=binary"), ".jpg");
  assert.equal(coverImageExtension("image/svg+xml"), null);
  assert.ok(isAcceptableCoverImage({ contentType: "image/png", byteLength: 1000 }));
  assert.ok(!isAcceptableCoverImage({ contentType: "text/html", byteLength: 1000 }));
  assert.ok(
    !isAcceptableCoverImage({ contentType: "image/png", byteLength: 6 * 1024 * 1024 }),
  );
  assert.ok(!isAcceptableCoverImage({ contentType: "image/png", byteLength: 0 }));
});

test("カバー画像抽出: og:image > twitter:image > apple-touch-icon", () => {
  const all =
    '<link rel="apple-touch-icon" href="/icon.png">' +
    '<meta name="twitter:image" content="/tw.png">' +
    '<meta property="og:image" content="/og.jpg">';
  assert.equal(extractCoverImageUrl(all, "https://e.com/"), "https://e.com/og.jpg");
  const noOg =
    '<link rel="apple-touch-icon-precomposed" href="/icon.png">' +
    '<meta name="twitter:image:src" content="/tw.png">';
  assert.equal(extractCoverImageUrl(noOg, "https://e.com/"), "https://e.com/tw.png");
  assert.equal(
    extractCoverImageUrl('<link href="/icon.png" rel="apple-touch-icon">', "https://e.com/p/"),
    "https://e.com/icon.png",
  );
  assert.equal(
    extractCoverImageUrl('<link rel="icon" href="/favicon.ico">', "https://e.com/"),
    null,
  );
});

test("カバー取得元: カタログ coverUrl（直接指定）が og:image より優先される", () => {
  const html = '<meta property="og:image" content="/og.jpg">';
  const entry = {
    officialUrl: "https://e.com/",
    coverUrl: "https://cdn.example.com/keyvisual.jpg",
  };
  assert.equal(
    resolveLauncherCoverUrl(entry, html, "https://e.com/"),
    "https://cdn.example.com/keyvisual.jpg",
  );
  // html なしでも直接指定だけ返る（公式サイト取得をスキップできる）
  assert.equal(
    resolveLauncherCoverUrl(entry, null),
    "https://cdn.example.com/keyvisual.jpg",
  );
  // 未指定は従来どおり抽出、不正な直接指定も抽出へ落とす
  assert.equal(
    resolveLauncherCoverUrl({ officialUrl: "https://e.com/" }, html, "https://e.com/"),
    "https://e.com/og.jpg",
  );
  assert.equal(
    resolveLauncherCoverUrl(
      { officialUrl: "https://e.com/", coverUrl: "not a url" },
      html,
      "https://e.com/",
    ),
    "https://e.com/og.jpg",
  );
  assert.equal(
    resolveLauncherCoverUrl({ officialUrl: "https://e.com/" }, null),
    null,
  );
});

test("NIKKE は og:image（ダウンロード訴求バナー）ではなくキービジュアルを直接指定", () => {
  const nikke = LAUNCHER_CATALOG.find((e) => e.id === "nikke");
  assert.ok(nikke.coverUrl?.startsWith("https://"));
  assert.notEqual(new URL(nikke.coverUrl).hostname, "nikke-jp.com");
});

test("カタログ: XXMI以外は攻略サイト wikiUrl（https）を持つ", () => {
  for (const entry of LAUNCHER_CATALOG) {
    if (entry.id === "xxmi-launcher") {
      assert.equal(entry.wikiUrl, undefined);
    } else {
      assert.match(entry.wikiUrl, /^https:\/\//, entry.id);
    }
  }
  const blueArchive = LAUNCHER_CATALOG.find((e) => e.id === "blue-archive");
  assert.equal(metadataForCatalog(blueArchive).wikiUrl, blueArchive.wikiUrl);
  const xxmi = LAUNCHER_CATALOG.find((e) => e.id === "xxmi-launcher");
  assert.equal(metadataForCatalog(xxmi).wikiUrl, null);
});

test("ブルアカ: 高解像度キービジュアルを coverUrl 直接指定している", () => {
  const blueArchive = LAUNCHER_CATALOG.find((e) => e.id === "blue-archive");
  assert.ok(blueArchive.coverUrl?.startsWith("https://"));
  // 公式サイトHTMLの抽出より直接指定が優先される
  assert.equal(
    resolveLauncherCoverUrl(blueArchive, '<meta property="og:image" content="https://example.com/small.jpg">'),
    blueArchive.coverUrl,
  );
});
