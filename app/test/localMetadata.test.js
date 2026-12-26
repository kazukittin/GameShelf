import { test} from "node:test";
import assert from "node:assert/strict";

import {
normalizeTitle,
titleSimilarity,
decideMetadata,
searchTitlesFromHints,
stripVndbDescription,
fetchLocalMetadataCandidates,
} from "../src/core/localMetadata.js";

test("normalizeTitle: 全半角・記号・バージョン表記の揺れを吸収", () => {
assert.equal(normalizeTitle("Ｓｕｐｅｒ　Ｇａｍｅ！ v1.2"), "supergame");
assert.equal(normalizeTitle("[サークル] すごい・ゲーム\u3010完全版\u3011"), "すごいゲーム");
});

test("titleSimilarity: 一致・包含・別物", () => {
assert.equal(titleSimilarity("すごいゲーム", "すごいゲーム"), 1);
assert.ok(titleSimilarity("すごいゲーム", "すごいゲーム 完全版") > 0.8);
assert.ok(titleSimilarity("すごいゲーム", "まったく別の作品") < 0.45);
});

test("decideMetadata: 高スコア単独なら自動適用、競合したら要確認", () => {
const auto = decideMetadata([
{ candidateId: "steam:1", score: 1},
{ candidateId: "vndb:v1", score: 0.6},
]);
assert.equal(auto.status, "auto");
assert.equal(auto.selected.candidateId, "steam:1");
assert.equal(auto.needsCheck, false);

const check = decideMetadata([
{ candidateId: "steam:1", score: 0.95},
{ candidateId: "vndb:v1", score: 0.93},
]);
assert.equal(check.status, "check");
assert.equal(check.needsCheck, true);

const low = decideMetadata([{ candidateId: "steam:1", score: 0.7}]);
assert.equal(low.status, "check");

assert.equal(decideMetadata([]).status, "none");
});

test("searchTitlesFromHints: 汎用名と重複を除く", () => {
assert.deepEqual(
searchTitlesFromHints({
title: "すごいゲーム",
productName: "Unity",
fileDescription: "すごいゲーム",
exeName: "sugoi.exe",
}),
["すごいゲーム", "sugoi"],
);
});

test("stripVndbDescription: BBCode記法とネタバレを除去", () => {
assert.equal(
stripVndbDescription("[b]Hello[/b] [url=https://example.com]world[/url]. [spoiler]secret[/spoiler]"),
"Hello world.",
);
});

function mockFetch(routes) {
return async (url, options = {}) => {
for (const [match, payload] of routes) {
if (String(url).includes(match)) {
return { ok: true, status: 200, json: async () => payload};
}
}
return { ok: false, status: 404, json: async () => ({})};
};
}

test("fetchLocalMetadataCandidates: Steam検索＋appdetails補完で自動適用", async () => {
const fetchImpl = mockFetch([
[
"storesearch",
{
total: 1,
items: [{ id: 12345, name: "すごいゲーム", tiny_image: "https://example.com/tiny.jpg"}],
},
],
[
"appdetails",
{
12345: {
success: true,
data: {
name: "すごいゲーム",
short_description: "説明文",
genres: [{ description: "アドベンチャー"}],
categories: [],
developers: ["Dev"],
publishers: ["Pub"],
release_date: { date: "2024年1月15日", coming_soon: false},
header_image: "https://example.com/header.jpg",
},
},
},
],
["api.vndb.org", { results: []}],
]);
const { candidates, decision} = await fetchLocalMetadataCandidates(
{ title: "すごいゲーム"},
{ fetchImpl},
);
assert.equal(candidates.length, 1);
assert.equal(candidates[0].source, "steam");
assert.equal(candidates[0].description, "説明文");
assert.deepEqual(candidates[0].genres, ["アドベンチャー"]);
assert.equal(decision.status, "auto");
});

test("fetchLocalMetadataCandidates: VNDB候補（日本語タイトル優先・説明言語つき）", async () => {
let vndbBody = null;
const fetchImpl = async (url, options = {}) => {
if (String(url).includes("api.vndb.org")) {
vndbBody = JSON.parse(options.body);
return {
ok: true,
status: 200,
json: async () => ({
results: [
{
id: "v123",
title: "Sugoi Game",
alttitle: "すごいゲーム",
titles: [
{ lang: "en", title: "Sugoi Game", main: true},
{ lang: "ja", title: "すごいゲーム", main: false},
],
image: { url: "https://t.vndb.org/cv/12/123.jpg"},
description: "An [b]amazing[/b] story.",
tags: [
{ name: "Romance", rating: 2.5, category: "cont"},
{ name: "ADV", rating: 3.0, category: "tech"},
],
released: "2023-05-01",
developers: [{ name: "Circle"}],
},
],
}),
};
}
return { ok: true, status: 200, json: async () => ({ total: 0, items: []})};
};
const { candidates, decision} = await fetchLocalMetadataCandidates(
{ title: "すごいゲーム"},
{ fetchImpl},
);
assert.deepEqual(vndbBody.filters, ["search", "=", "すごいゲーム"]);
assert.equal(candidates.length, 1);
assert.equal(candidates[0].source, "vndb");
assert.equal(candidates[0].title, "すごいゲーム");
assert.equal(candidates[0].description, "An amazing story.");
assert.equal(candidates[0].descriptionLang, "en");
assert.deepEqual(candidates[0].genres, ["Romance"]);
assert.equal(decision.status, "auto");
});

test("fetchLocalMetadataCandidates: 片方が失敗しても全体は止まらない", async () => {
const fetchImpl = async (url) => {
if (String(url).includes("storesearch")) throw new Error("network down");
return { ok: true, status: 200, json: async () => ({ results: []})};
};
const { candidates, errors} = await fetchLocalMetadataCandidates(
{ title: "なにかのゲーム"},
{ fetchImpl},
);
assert.deepEqual(candidates, []);
assert.equal(errors.length, 1);
assert.equal(errors[0].source, "steam");
});

test("fetchLocalMetadataCandidates: 似た候補が競合したら要確認", async () => {
const fetchImpl = mockFetch([
[
"storesearch",
{
total: 2,
items: [
{ id: 1, name: "すごいゲーム"},
{ id: 2, name: "すごいゲーム"},
],
},
],
["appdetails", {}],
["api.vndb.org", { results: []}],
]);
const { candidates, decision} = await fetchLocalMetadataCandidates(
{ title: "すごいゲーム"},
{ fetchImpl},
);
assert.equal(candidates.length, 2);
assert.equal(decision.status, "check");
assert.equal(decision.needsCheck, true);
});

test("decideMetadata: Steam/VNDB両方で同じ作品が完全一致したら自動適用", () => {
  const decision = decideMetadata([
    { candidateId: "vndb:v1", source: "vndb", title: "CLANNAD", matchedTitle: "CLANNAD", score: 1 },
    { candidateId: "steam:1", source: "steam", title: "CLANNAD", matchedTitle: "CLANNAD", score: 1 },
  ]);
  assert.equal(decision.status, "auto");
  assert.equal(decision.selected.source, "steam");
});
