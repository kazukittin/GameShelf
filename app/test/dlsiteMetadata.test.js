import { test } from "node:test";
import assert from "node:assert/strict";

import {
  extractRjCode,
  extractRjCodeFromParts,
  extractRjCodeFromPath,
  isRjCode,
  buildDlsiteApiUrl,
  dlsiteProductUrl,
  normalizeDlsiteProduct,
  parseDlsiteHtml,
  fetchDlsiteMetadata,
} from "../src/core/dlsiteMetadata.js";

test("extractRjCode: フォルダ名・ファイル名から6桁/8桁を抽出", () => {
  assert.equal(extractRjCode("[サークル] すごいゲーム [RJ123456]"), "RJ123456");
  assert.equal(extractRjCode("RJ01234567_すごいゲーム"), "RJ01234567");
  assert.equal(extractRjCode("rj123456.zip"), "RJ123456");
  assert.equal(extractRjCode("(RJ123456)タイトル"), "RJ123456");
  assert.equal(extractRjCode("タイトル RJ123456 v1.2"), "RJ123456");
});

test("extractRjCode: 桁数違い・英数字にくっつくものは誤検出しない", () => {
  assert.equal(extractRjCode("RJ12345"), null); // 5桁
  assert.equal(extractRjCode("RJ1234567"), null); // 7桁
  assert.equal(extractRjCode("RJ123456789"), null); // 9桁
  assert.equal(extractRjCode("XRJ123456"), null); // 前に英字
  assert.equal(extractRjCode("1RJ123456"), null); // 前に数字
  assert.equal(extractRjCode("すごいゲーム"), null);
  assert.equal(extractRjCode(""), null);
  assert.equal(extractRjCode(null), null);
});

test("extractRjCodeFromParts / FromPath: 優先順と階層遡り", () => {
  assert.equal(
    extractRjCodeFromParts(["ゲーム", "RJ111111.exe", "RJ222222"]),
    "RJ111111",
  );
  assert.equal(extractRjCodeFromParts(["ゲーム", null, ""]), null);
  assert.equal(
    extractRjCodeFromPath("D:\\DLsite\\RJ123456\\game\\game.exe"),
    "RJ123456",
  );
  // 深い階層を優先する
  assert.equal(
    extractRjCodeFromPath("D:\\RJ111111\\[RJ222222] ゲーム\\game.exe"),
    "RJ222222",
  );
  assert.equal(extractRjCodeFromPath("D:\\Games\\Foo\\foo.exe"), null);
});

test("isRjCode / URL組み立て", () => {
  assert.equal(isRjCode("RJ123456"), true);
  assert.equal(isRjCode("RJ01234567"), true);
  assert.equal(isRjCode("rj123456"), false);
  assert.equal(isRjCode("RJ123"), false);
  assert.equal(
    dlsiteProductUrl("RJ123456"),
    "https://www.dlsite.com/home/work/=/product_id/RJ123456.html",
  );
  assert.match(buildDlsiteApiUrl("RJ123456"), /workno=RJ123456/);
  assert.match(buildDlsiteApiUrl("RJ123456"), /locale=ja_JP/);
});

const apiPayload = [
  {
    workno: "RJ123456",
    work_name: "すごいゲーム",
    maker_name: "すごいサークル",
    circle_id: "RG12345",
    intro_s: "短い紹介文",
    intro: "長い<br>紹介文です。",
    genres: [
      { name: "RPG", id: 1 },
      { name: "ファンタジー", id: 2 },
    ],
    regist_date: "2024-03-15 00:00:00",
    product_dir: "RJ124000",
    image_main: { file_name: "RJ123456_img_main.jpg" },
    image_thumb: "//img.dlsite.jp/resize/images2/work/doujin/RJ124000/RJ123456_img_main_240x240.jpg",
  },
];

test("normalizeDlsiteProduct: APIレスポンスを既存形式に正規化", () => {
  const metadata = normalizeDlsiteProduct(apiPayload, "RJ123456");
  assert.equal(metadata.source, "dlsite");
  assert.equal(metadata.candidateId, "dlsite:RJ123456");
  assert.equal(metadata.rjCode, "RJ123456");
  assert.equal(metadata.title, "すごいゲーム");
  assert.equal(metadata.circleName, "すごいサークル");
  assert.deepEqual(metadata.developers, ["すごいサークル"]);
  assert.equal(metadata.description, "長い\n紹介文です。");
  assert.deepEqual(metadata.genres, ["RPG", "ファンタジー"]);
  assert.equal(metadata.releaseDate, "2024-03-15");
  assert.equal(
    metadata.coverUrl,
    "https://img.dlsite.jp/modpub/images2/work/doujin/RJ124000/RJ123456_img_main.jpg",
  );
  assert.match(metadata.headerUrl, /^https:\/\/img\.dlsite\.jp\//);
  assert.equal(metadata.score, 1);
  assert.match(metadata.productUrl, /RJ123456\.html$/);
});

test("normalizeDlsiteProduct: 作品なし・コード不一致は null", () => {
  assert.equal(normalizeDlsiteProduct([], "RJ123456"), null);
  assert.equal(normalizeDlsiteProduct(null, "RJ123456"), null);
  assert.equal(normalizeDlsiteProduct(apiPayload, "RJ999999"), null);
  assert.equal(normalizeDlsiteProduct([{ workno: "RJ123456" }], "RJ123456"), null);
});

const sampleHtml = `<!doctype html><html><head>
<meta property="og:title" content="すごいゲーム [すごいサークル] | DLsite">
<meta property="og:description" content="HTMLからの紹介文 &amp; 補足">
<meta property="og:image" content="https://img.dlsite.jp/modpub/images2/work/doujin/RJ124000/RJ123456_img_main.jpg">
</head><body>
<table>
<tr><th>サークル名</th><td>すごいサークル</td></tr>
<tr><th>販売日</th><td>2024年03月15日</td></tr>
<tr><th>ジャンル</th><td>RPG ファンタジー</td></tr>
</table>
</body></html>`;

test("parseDlsiteHtml: ogタグと作品概要表から正規化", () => {
  const metadata = parseDlsiteHtml(sampleHtml, "RJ123456");
  assert.equal(metadata.title, "すごいゲーム");
  assert.equal(metadata.circleName, "すごいサークル");
  assert.equal(metadata.description, "HTMLからの紹介文 & 補足");
  assert.deepEqual(metadata.genres, ["RPG", "ファンタジー"]);
  assert.equal(metadata.releaseDate, "2024-03-15");
  assert.match(metadata.coverUrl, /^https:\/\/img\.dlsite\.jp\//);
  assert.equal(parseDlsiteHtml("<html></html>", "RJ123456"), null);
  assert.equal(parseDlsiteHtml("", "RJ123456"), null);
});

function mockResponse({ ok = true, status = 200, json, text }) {
  return {
    ok,
    status,
    async json() {
      return json;
    },
    async text() {
      return text ?? "";
    },
  };
}

test("fetchDlsiteMetadata: API成功時はHTMLを引かない", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return mockResponse({ json: apiPayload });
  };
  const { metadata, errors } = await fetchDlsiteMetadata("RJ123456", { fetchImpl });
  assert.equal(metadata.title, "すごいゲーム");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /product\.json/);
  assert.deepEqual(errors, []);
});

test("fetchDlsiteMetadata: API失敗時はHTMLにフォールバック", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("product.json")) return mockResponse({ ok: false, status: 500 });
    return mockResponse({ text: sampleHtml });
  };
  const { metadata, errors } = await fetchDlsiteMetadata("RJ123456", { fetchImpl });
  assert.equal(metadata.title, "すごいゲーム");
  assert.equal(calls.length, 2);
  assert.equal(errors.length, 1);
});

test("fetchDlsiteMetadata: 両方失敗・不正コードは null＋errors", async () => {
  const fetchImpl = async () => {
    throw new Error("network down");
  };
  const failed = await fetchDlsiteMetadata("RJ123456", { fetchImpl });
  assert.equal(failed.metadata, null);
  assert.equal(failed.errors.length, 2);

  const invalid = await fetchDlsiteMetadata("XX123", { fetchImpl });
  assert.equal(invalid.metadata, null);
  assert.equal(invalid.errors.length, 1);
});
