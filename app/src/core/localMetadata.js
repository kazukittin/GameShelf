/**
 * ローカルゲームのメタデータ照合（Steam ストア検索 + VNDB）。
 *
 * - タイトル（フォルダ名・exe名・バージョン情報）を手がかりに両方を検索し、
 * 候補に信頼度スコアを付けて返す
 * - 確信度が高い候補が1つだけ突出したら自動適用、それ以外は要確認
 * - fetch は注入可能。片方が失敗してももう片方の候補は返す
 * - VNDB の説明は英語の場合があるため descriptionLang / source を付ける
 */
import {
  fetchAppMetadata,
  coverUrlForAppId,
  heroUrlForAppId,
  capsuleUrlForAppId,
} from "./steamMetadata.js";
import { cleanTitleGuess} from "./localScan.js";

/** 自動適用のしきい値 */
export const AUTO_APPLY_SCORE = 0.88;
/** 自動適用に必要な2位との差 */
export const AUTO_APPLY_MARGIN = 0.08;

const GENERIC_HINTS = new Set([
    "microsoft",
    "unity",
    "unreal engine",
    "unrealengine",
    "rpg maker",
    "rpgmaker",
    "game",
    "main",
    "launcher",
    "application",
    "windows application",
  ]);

/**
 * 照合用にタイトルを正規化する。
 * 全半角・大文字小文字・記号・バージョン表記・括弧書きの揺れを吸収する。
 */
export function normalizeTitle(title) {
  let text = String(title?? "").normalize("NFKC").toLowerCase();
  text = text.replace(/\[[^\]]*\]/g, " ");
  text = text.replace(/\([^)]*\)/g, " ");
  text = text.replace(/\u3010[^\u3011]*\u3011/g, " ");
  text = text.replace(/\b(?:ver\.?|version|v)\s*\d+(?:\.\d+)*\b/g, " ");
  text = text.replace(/\b(?:patch|build|update)\s*\d+(?:\.\d+)*\b/g, " ");
  text = text.replace(/[^\p{L}\p{N}]+/gu, "");
  return text;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        prev[j] + 1,
        current[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1]? 0: 1),
      );
    }
    prev = current;
  }
  return prev[b.length];
}

/**
 * タイトル同士の類似度 0..1。
 * 完全一致・包含・編集距離を組み合わせる。
 */
export function titleSimilarity(a, b) {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  if (!left ||!right) return 0;
  if (left === right) return 1;
  let score = 0;
  if (left.includes(right) || right.includes(left)) {
    const ratio = Math.min(left.length, right.length) / Math.max(left.length, right.length);
    // 片方がもう片方の大半を占める場合だけ高く評価する
    score = Math.max(score, 0.55 + ratio * 0.4);
  }
  const distance = levenshtein(left, right);
  const editRatio = 1 - distance / Math.max(left.length, right.length);
  score = Math.max(score, editRatio);
  return Math.round(Math.min(1, score) * 1000) / 1000;
}

function bestSimilarity(queryTitles, candidateTitles) {
  let best = 0;
  let matchedTitle = null;
  for (const query of queryTitles) {
    for (const candidate of candidateTitles) {
      if (!candidate) continue;
      const score = titleSimilarity(query, candidate);
      if (score > best) {
        best = score;
        matchedTitle = candidate;
      }
    }
  }
  return { score: best, matchedTitle};
}

/**
 * 候補リストから自動適用できるか判定する。
 * @returns {{status:"auto"|"check"|"none", selected:object|null, needsCheck:boolean}}
 */
const SOURCE_PREFERENCE = { steam: 0, vndb: 1 };

export function sortMetadataCandidates(candidates) {
  return [...(candidates ?? [])].sort(
    (a, b) =>
    b.score - a.score ||
    (SOURCE_PREFERENCE[a.source] ?? 9) - (SOURCE_PREFERENCE[b.source] ?? 9),
  );
}

export function decideMetadata(candidates) {
  const sorted = sortMetadataCandidates(candidates);
  if (!sorted.length) return { status: "none", selected: null, needsCheck: true };
  const [top, second] = sorted;
  const margin = top.score - (second?.score ?? 0);
  // Steam と VNDB の両方で同じ作品が完全一致した場合は競合ではなく裏付け。
  // 日本語説明のある Steam を優先して自動適用する。
  const sameWork =
  second &&
  second.source !== top.source &&
  normalizeTitle(top.matchedTitle || top.title) ===
  normalizeTitle(second.matchedTitle || second.title);
  if (
    top.score >= AUTO_APPLY_SCORE &&
    (sameWork || margin >= AUTO_APPLY_MARGIN || (second?.score ?? 0) < 0.75)
  ) {
    return { status: "auto", selected: top, needsCheck: false };
  }
  return { status: "check", selected: null, needsCheck: true };
}

function cleanHint(value) {
  const text = cleanTitleGuess(String(value?? ""));
  if (!text || GENERIC_HINTS.has(text.toLowerCase())) return null;
  return text;
}

/** 検索に使うタイトル候補（重複・汎用名を除く） */
export function searchTitlesFromHints({ title, exeName, productName, fileDescription} = {}) {
  const titles = [];
  const add = (value) => {
    const cleaned = cleanHint(value);
    if (cleaned &&!titles.some((t) => normalizeTitle(t) === normalizeTitle(cleaned))) {
      titles.push(cleaned);
    }
  };
  add(title);
  add(productName);
  add(fileDescription);
  if (exeName) add(String(exeName).replace(/\.exe$/i, ""));
  return titles.slice(0, 3);
}

/* ---------- Steam ストア検索 ---------- */

export function buildSteamSearchUrl(term) {
  const url = new URL("https://store.steampowered.com/api/storesearch/");
  url.searchParams.set("term", term);
  url.searchParams.set("l", "japanese");
  url.searchParams.set("cc", "JP");
  return url.toString();
}

async function searchSteam(term, queryTitles, fetchImpl) {
  const res = await fetchImpl(buildSteamSearchUrl(term), {
      headers: { Accept: "application/json"},
    });
  if (!res.ok) throw new Error(`Steam検索に失敗しました (HTTP ${res.status})`);
  const payload = await res.json();
  const items = Array.isArray(payload?.items)? payload.items: [];
  return items
  .filter((item) => item && Number.isInteger(item.id) && item.name)
  .slice(0, 10)
  .map((item) => {
      const { score, matchedTitle} = bestSimilarity(queryTitles, [item.name]);
      return {
        candidateId: `steam:${item.id}`,
        source: "steam",
        sourceId: item.id,
        title: item.name,
        altTitles: [],
        matchedTitle,
        score,
        description: "",
        descriptionLang: "ja",
        genres: [],
        coverUrl: coverUrlForAppId(item.id),
        heroUrl: heroUrlForAppId(item.id),
        headerUrl: item.tiny_image?? null,
        capsuleUrl: capsuleUrlForAppId(item.id),
        releaseDate: null,
        developers: [],
        publishers: [],
      };
    });
}

/** スコアの高い Steam 候補は appdetails で説明・ジャンルを補う */
async function enrichSteamCandidates(candidates, fetchImpl) {
  const targets = candidates
  .filter((c) => c.source === "steam" && c.score >= 0.7)
  .sort((a, b) => b.score - a.score)
  .slice(0, 3);
  for (const candidate of targets) {
    const metadata = await fetchAppMetadata(candidate.sourceId, { fetchImpl});
    if (!metadata) continue;
    candidate.description = metadata.description?? "";
    candidate.genres = metadata.genres?? [];
    candidate.releaseDate = metadata.releaseDate?? null;
    candidate.developers = metadata.developers?? [];
    candidate.publishers = metadata.publishers?? [];
    candidate.coverUrl = metadata.coverUrl?? candidate.coverUrl;
    candidate.heroUrl = metadata.heroUrl?? candidate.heroUrl;
    candidate.headerUrl = metadata.headerUrl?? candidate.headerUrl;
    candidate.capsuleUrl = metadata.capsuleUrl?? candidate.capsuleUrl;
  }
}

/* ---------- VNDB ---------- */

export const VNDB_API_URL = "https://api.vndb.org/kana/vn";

export function buildVndbRequestBody(term) {
  return {
    filters: ["search", "=", term],
    fields:
    "title, alttitle, titles{lang,title,main}, image{url}, description, " +
    "tags{name,rating,category}, released, developers{name}",
    sort: "searchrank",
    results: 10,
  };
}

/** VNDB の説明文（BBCode 風記法）をプレーンテキストにする */
export function stripVndbDescription(text) {
  if (!text) return "";
  return String(text)
  .replace(/\[spoiler\][\s\S]*?\[\/spoiler\]/gi, "")
  .replace(/\[url=[^\]]*\]([\s\S]*?)\[\/url\]/gi, "$1")
  .replace(/\[\/?[a-z][^\]]*\]/gi, "")
  .replace(/\n{3,}/g, "\n\n")
  .trim();
}

function looksJapanese(text) {
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(String(text?? ""));
}

async function searchVndb(term, queryTitles, fetchImpl) {
  const res = await fetchImpl(VNDB_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json"},
      body: JSON.stringify(buildVndbRequestBody(term)),
    });
  if (!res.ok) throw new Error(`VNDB検索に失敗しました (HTTP ${res.status})`);
  const payload = await res.json();
  const results = Array.isArray(payload?.results)? payload.results: [];
  return results
  .filter((item) => item?.id && item?.title)
  .map((item) => {
      const titles = Array.isArray(item.titles)? item.titles: [];
      const jaTitle = titles.find((t) => t.lang === "ja")?.title?? null;
      const altTitles = [
        item.alttitle,
        jaTitle,
        ...titles.map((t) => t.title),
      ].filter(Boolean);
      const { score, matchedTitle} = bestSimilarity(queryTitles, [
          item.title,
          ...altTitles,
        ]);
      const description = stripVndbDescription(item.description);
      const genres = (Array.isArray(item.tags)? item.tags: [])
      .filter((tag) => tag.category === "cont" && (tag.rating?? 0) >= 1.5)
      .sort((a, b) => (b.rating?? 0) - (a.rating?? 0))
      .slice(0, 6)
      .map((tag) => tag.name)
      .filter(Boolean);
      return {
        candidateId: `vndb:${item.id}`,
        source: "vndb",
        sourceId: item.id,
        // 日本語タイトルがあればそちらを優先表示する
        title: jaTitle || item.alttitle || item.title,
        altTitles: [...new Set(altTitles)],
        matchedTitle,
        score,
        description,
        descriptionLang: description? (looksJapanese(description)? "ja": "en"): null,
        genres,
        coverUrl: item.image?.url?? null,
        heroUrl: item.image?.url?? null,
        headerUrl: item.image?.url?? null,
        releaseDate: item.released?? null,
        developers: (Array.isArray(item.developers)? item.developers: [])
        .map((d) => d?.name)
        .filter(Boolean),
        publishers: [],
      };
    });
}

/**
 * ローカルゲームのメタデータ候補を取得する。
 *
 * @param {object} hints {title, exeName, productName, fileDescription}
 * @param {object} [options]
 * @param {Function} [options.fetchImpl]
 * @returns {Promise<{candidates:object[], decision:object, errors:object[]}>}
 */
function withTimeout(fetchImpl, timeoutMs = 10000) {
  return (url, options = {}) =>
  fetchImpl(url, {
      ...options,
      signal: options.signal ?? AbortSignal.timeout?.(timeoutMs),
    });
}

export async function fetchLocalMetadataCandidates(hints = {}, { fetchImpl } = {}) {
  const baseFetch = fetchImpl ?? globalThis.fetch;
  const doFetch = typeof baseFetch === "function" ? withTimeout(baseFetch) : baseFetch;
  const queryTitles = searchTitlesFromHints(hints);
  const errors = [];
  if (!queryTitles.length || typeof doFetch!== "function") {
    return { candidates: [], decision: decideMetadata([]), errors};
  }

  // 検索語は先頭2つまで（フォルダ名＋バージョン情報など）
  const terms = queryTitles.slice(0, 2);
  const byCandidateId = new Map();
  const addCandidates = (list) => {
    for (const candidate of list) {
      const existing = byCandidateId.get(candidate.candidateId);
      if (!existing || candidate.score > existing.score) {
        byCandidateId.set(candidate.candidateId, candidate);
      }
    }
  };

  const jobs = [];
  for (const term of terms) {
    jobs.push(
      searchSteam(term, queryTitles, doFetch).catch((err) => {
          errors.push({ source: "steam", message: String(err?.message?? err)});
          return [];
        }),
    );
    jobs.push(
      searchVndb(term, queryTitles, doFetch).catch((err) => {
          errors.push({ source: "vndb", message: String(err?.message?? err)});
          return [];
        }),
    );
  }
  for (const list of await Promise.all(jobs)) addCandidates(list);

  const candidates = sortMetadataCandidates(
    [...byCandidateId.values()].filter((c) => c.score >= 0.45),
  ).slice(0, 10);

  await enrichSteamCandidates(candidates, doFetch).catch(() => {});

  return { candidates, decision: decideMetadata(candidates), errors};
}
