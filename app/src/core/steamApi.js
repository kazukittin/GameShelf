/**
 * Steam Web API: IPlayerService/GetOwnedGames
 *
 * 所有ゲーム全部（未インストール含む）の取得。
 * API キーと SteamID64 が必須。キーはこのモジュールに埋め込まず、
 * 呼び出し側が渡す。エラーメッセージにもキーを含めない。
 *
 * 注意: プロフィールの「ゲーム詳細」が非公開だと、
 * API は { "response": {} } を返し、所有ゲームは取得できない。
 * その場合は code: "private-or-empty" の SteamApiError を投げて区別する。
 */

export class SteamApiError extends Error {
  /**
   * @param {string} code
   *   "invalid-argument" | "unauthorized" | "http-error" |
   *   "network-error" | "invalid-response" | "private-or-empty"
   * @param {string} message
   * @param {{status?: number}} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = "SteamApiError";
    this.code = code;
    this.status = options.status ?? null;
  }
}

function validateCredentials(apiKey, steamId) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    throw new SteamApiError(
      "invalid-argument",
      "Steam Web API キーが入力されていません。",
    );
  }
  if (!steamId || !/^\d{5,20}$/.test(String(steamId).trim())) {
    throw new SteamApiError(
      "invalid-argument",
      "SteamID64（数字）の形式が正しくありません。",
    );
  }
}

/**
 * GetOwnedGames の URL を構築する。
 * @param {{apiKey:string, steamId:string|number}} params
 * @returns {string}
 */
export function buildOwnedGamesUrl({ apiKey, steamId } = {}) {
  validateCredentials(apiKey, steamId);
  const url = new URL(
    "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/",
  );
  url.searchParams.set("key", apiKey.trim());
  url.searchParams.set("steamid", String(steamId).trim());
  url.searchParams.set("include_appinfo", "1");
  url.searchParams.set("include_played_free_games", "1");
  url.searchParams.set("format", "json");
  return url.toString();
}

/**
 * GetOwnedGames のレスポンス JSON を正規化する（純粋関数）。
 * @param {any} payload
 * @returns {{gameCount:number, games:object[]}}
 * @throws {SteamApiError} 非公開・空、または形式不正の場合
 */
export function normalizeOwnedGames(payload) {
  const response = payload?.response;
  if (!response || typeof response !== "object") {
    throw new SteamApiError(
      "invalid-response",
      "Steam API のレスポンス形式が想定と違います。",
    );
  }
  if (!Array.isArray(response.games)) {
    // ゲーム詳細が非公開だと games 自体が返ってこない
    throw new SteamApiError(
      "private-or-empty",
      "所有ゲームを取得できませんでした。Steam プロフィールの「ゲーム詳細」が公開になっているか確認してください。",
    );
  }
  const games = response.games
    .filter((g) => Number.isInteger(g?.appid))
    .map((g) => ({
      appid: g.appid,
      name: g.name ?? "",
      playtimeMinutes: g.playtime_forever ?? 0,
      playtime2WeeksMinutes: g.playtime_2weeks ?? 0,
      lastPlayedAt: g.rtime_last_played
        ? new Date(g.rtime_last_played * 1000).toISOString()
        : null,
      iconUrl: g.img_icon_url
        ? `https://media.steampowered.com/steamcommunity/public/images/apps/${g.appid}/${g.img_icon_url}.jpg`
        : null,
      hasCommunityVisibleStats: Boolean(g.has_community_visible_stats),
    }));
  return { gameCount: response.game_count ?? games.length, games };
}

/**
 * 所有ゲームを取得する。fetch は注入可能（テスト用）。
 *
 * @param {object} options
 * @param {string} options.apiKey Steam Web API キー
 * @param {string|number} options.steamId SteamID64
 * @param {Function} [options.fetchImpl] fetch 互換関数
 * @returns {Promise<{gameCount:number, games:object[]}>}
 * @throws {SteamApiError}
 */
export async function fetchOwnedGames({ apiKey, steamId, fetchImpl } = {}) {
  const url = buildOwnedGamesUrl({ apiKey, steamId });
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new SteamApiError("network-error", "fetch が利用できません。");
  }

  let res;
  try {
    res = await doFetch(url, { headers: { Accept: "application/json" } });
  } catch (err) {
    throw new SteamApiError(
      "network-error",
      `Steam API への接続に失敗しました: ${err?.message ?? err}`,
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new SteamApiError(
      "unauthorized",
      "Steam Web API キーが無効か、権限がありません。キーを確認してください。",
      { status: res.status },
    );
  }
  if (!res.ok) {
    throw new SteamApiError(
      "http-error",
      `Steam API がエラーを返しました (HTTP ${res.status})。`,
      { status: res.status },
    );
  }

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new SteamApiError(
      "invalid-response",
      "Steam API のレスポンスを JSON として読めませんでした。",
    );
  }
  return normalizeOwnedGames(payload);
}
