/**
 * DLsite（RJコード）メタデータ取得。
 *
 * - RJコードはフォルダ名・ファイル名に含まれることが多い（RJ+6桁 or 8桁）
 * - 取得は product JSON API を優先し、取れなければ作品ページHTML
 *   （og:title / og:description / og:image / 作品概要表）にフォールバックする
 * - コード一致で引くため信頼度は確定扱い（score: 1）
 * - fetch は注入可能。失敗しても例外で全体を止めず {metadata:null, errors} を返す
 */

/** RJコード（RJ+6桁 or 8桁）。前後に英数字がくっつく場合は誤検出として弾く */
const RJ_CODE_PATTERN = /(?<![A-Za-z0-9])RJ(\d{6}|\d{8})(?!\d)/i;

/** 文字列からRJコードを抽出する（大文字に正規化）。無ければ null */
export function extractRjCode(text) {
  if (!text) return null;
  const match = String(text).match(RJ_CODE_PATTERN);
  return match ? `RJ${match[1]}` : null;
}

/** 候補文字列を優先順に探して最初のRJコードを返す */
export function extractRjCodeFromParts(parts) {
  for (const part of parts ?? []) {
    const code = extractRjCode(part);
    if (code) return code;
  }
  return null;
}

/**
 * パスの各階層からRJコードを探す。
 * 深い階層（exe名・ゲームフォルダ名）を優先し、親へ遡る。
 */
export function extractRjCodeFromPath(filePath) {
  if (!filePath) return null;
  const segments = String(filePath).split(/[\\/]/).filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const code = extractRjCode(segments[i]);
    if (code) return code;
  }
  return null;
}

/** RJコード形式かどうか（登録時の検証用） */
export function isRjCode(value) {
  return typeof value === "string" && /^RJ(\d{6}|\d{8})$/.test(value);
}

/** 作品ページURL */
export function dlsiteProductUrl(rjCode) {
  return `https://www.dlsite.com/home/work/=/product_id/${rjCode}.html`;
}

/** product JSON API のURL */
export function buildDlsiteApiUrl(rjCode) {
  const url = new URL("https://www.dlsite.com/maniax/api/=/product.json");
  url.searchParams.set("workno", rjCode);
  url.searchParams.set("locale", "ja_JP");
  return url.toString();
}

function decodeEntities(text) {
  return String(text ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

/** HTML断片をプレーンテキストにする */
export function stripHtml(text) {
  if (!text) return "";
  return decodeEntities(
    String(text)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<[^>]*>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function absoluteUrl(url) {
  if (!url) return null;
  const text = String(url).trim();
  if (!text) return null;
  if (text.startsWith("//")) return `https:${text}`;
  if (/^https?:\/\//i.test(text)) return text;
  return null;
}

function dateOnly(value) {
  if (!value) return null;
  const match = String(value).match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (!match) return null;
  const [, y, m, d] = match;
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

function baseMetadata(rjCode) {
  return {
    candidateId: `dlsite:${rjCode}`,
    source: "dlsite",
    sourceId: rjCode,
    rjCode,
    title: "",
    altTitles: [],
    matchedTitle: null,
    // コード一致で引いているため確定扱い
    score: 1,
    description: "",
    descriptionLang: "ja",
    genres: [],
    coverUrl: null,
    heroUrl: null,
    headerUrl: null,
    releaseDate: null,
    developers: [],
    publishers: [],
    circleName: null,
    circleId: null,
    productUrl: dlsiteProductUrl(rjCode),
  };
}

/**
 * product JSON API のレスポンスを既存メタデータ形式に正規化する。
 * 作品が見つからない・コード不一致なら null。
 */
export function normalizeDlsiteProduct(payload, rjCode) {
  const product = Array.isArray(payload) ? payload[0] : payload;
  if (!product || typeof product !== "object") return null;
  const workno = String(product.workno ?? product.product_id ?? "").toUpperCase();
  if (workno && workno !== rjCode) return null;
  const title = String(product.work_name ?? product.product_name ?? "").trim();
  if (!title) return null;

  const metadata = baseMetadata(rjCode);
  metadata.title = title;
  metadata.matchedTitle = title;
  metadata.description = stripHtml(
    product.intro || product.introductions || product.intro_s || "",
  );
  metadata.genres = (Array.isArray(product.genres) ? product.genres : [])
    .map((genre) => (typeof genre === "string" ? genre : genre?.name))
    .filter(Boolean);
  metadata.releaseDate = dateOnly(product.regist_date);
  metadata.circleName = product.maker_name?.trim() || null;
  metadata.circleId = product.circle_id ?? product.maker_id ?? null;
  if (metadata.circleName) {
    metadata.developers = [metadata.circleName];
    metadata.publishers = [metadata.circleName];
  }
  // メイン画像は product_dir + file_name から組み立てる。無ければサムネイル
  const mainFile = product.image_main?.file_name;
  const productDir = product.product_dir;
  metadata.coverUrl =
    mainFile && productDir
      ? `https://img.dlsite.jp/modpub/images2/work/doujin/${productDir}/${mainFile}`
      : absoluteUrl(product.image_thumb_touch || product.image_thumb);
  metadata.heroUrl = metadata.coverUrl;
  metadata.headerUrl =
    absoluteUrl(product.image_thumb_touch || product.image_thumb) ?? metadata.coverUrl;
  return metadata;
}

function metaContent(html, property) {
  const patterns = [
    new RegExp(
      `<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']*)["']`,
      "i",
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${property}["']`,
      "i",
    ),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return decodeEntities(match[1]).trim();
  }
  return "";
}

/** 作品概要表（th/td）から項目を拾う */
function tableValue(html, labels) {
  const rows = html.matchAll(/<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/gi);
  for (const [, th, td] of rows) {
    const key = stripHtml(th).replace(/\s+/g, "");
    if (labels.some((label) => key.includes(label))) {
      return stripHtml(td);
    }
  }
  return "";
}

/**
 * 作品ページHTMLからメタデータを正規化する（APIが取れない場合のフォールバック）。
 * タイトルが取れなければ null。
 */
export function parseDlsiteHtml(html, rjCode) {
  if (!html || typeof html !== "string") return null;
  let title = metaContent(html, "og:title");
  // og:title は「タイトル [サークル名] | DLsite」形式のことがある
  let circleFromTitle = null;
  const bracket = title.match(/^(.*?)\s*\[([^\]]+)\]\s*(?:\|.*)?$/);
  if (bracket) {
    title = bracket[1].trim();
    circleFromTitle = bracket[2].trim();
  }
  title = title.replace(/\s*\|\s*DLsite.*$/i, "").trim();
  if (!title) return null;

  const metadata = baseMetadata(rjCode);
  metadata.title = title;
  metadata.matchedTitle = title;
  metadata.description = stripHtml(metaContent(html, "og:description"));
  metadata.coverUrl = absoluteUrl(metaContent(html, "og:image"));
  metadata.heroUrl = metadata.coverUrl;
  metadata.headerUrl = metadata.coverUrl;
  metadata.circleName =
    tableValue(html, ["サークル名", "ブランド名", "メーカー名"]) ||
    circleFromTitle ||
    null;
  if (metadata.circleName) {
    metadata.developers = [metadata.circleName];
    metadata.publishers = [metadata.circleName];
  }
  const genreText = tableValue(html, ["ジャンル"]);
  metadata.genres = genreText
    ? genreText.split(/[\s、,／/]+/).map((g) => g.trim()).filter(Boolean)
    : [];
  metadata.releaseDate = dateOnly(tableValue(html, ["販売日", "発売日"]));
  return metadata;
}

function withTimeout(fetchImpl, timeoutMs = 10000) {
  return (url, options = {}) =>
    fetchImpl(url, {
      ...options,
      signal: options.signal ?? AbortSignal.timeout?.(timeoutMs),
    });
}

/**
 * RJコードからDLsiteメタデータを取得する。
 * product JSON API → 作品ページHTML の順に試す。
 *
 * @returns {Promise<{metadata:object|null, errors:object[]}>}
 */
export async function fetchDlsiteMetadata(rjCode, { fetchImpl } = {}) {
  const code = extractRjCode(rjCode) ?? (isRjCode(rjCode) ? rjCode : null);
  const errors = [];
  if (!code) {
    return { metadata: null, errors: [{ source: "dlsite", message: "RJコードが正しくありません" }] };
  }
  const baseFetch = fetchImpl ?? globalThis.fetch;
  if (typeof baseFetch !== "function") {
    return { metadata: null, errors: [{ source: "dlsite", message: "fetch が使えません" }] };
  }
  const doFetch = withTimeout(baseFetch);
  const headers = {
    Accept: "application/json, text/html",
    "Accept-Language": "ja",
    // 年齢確認ゲートを避ける（DLsite公式の確認Cookie）
    Cookie: "adultchecked=1",
  };

  try {
    const res = await doFetch(buildDlsiteApiUrl(code), { headers });
    if (!res.ok) throw new Error(`DLsite API に失敗しました (HTTP ${res.status})`);
    const metadata = normalizeDlsiteProduct(await res.json(), code);
    if (metadata) return { metadata, errors };
    errors.push({ source: "dlsite", message: "DLsite API に作品がありませんでした" });
  } catch (err) {
    errors.push({ source: "dlsite", message: String(err?.message ?? err) });
  }

  try {
    const res = await doFetch(dlsiteProductUrl(code), { headers });
    if (!res.ok) throw new Error(`DLsite 作品ページに失敗しました (HTTP ${res.status})`);
    const metadata = parseDlsiteHtml(await res.text(), code);
    if (metadata) return { metadata, errors };
    errors.push({ source: "dlsite", message: "DLsite 作品ページから情報を取れませんでした" });
  } catch (err) {
    errors.push({ source: "dlsite", message: String(err?.message ?? err) });
  }

  return { metadata: null, errors };
}
