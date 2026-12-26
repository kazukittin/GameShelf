/**
 * 所有ゲーム（Steam Web API）とインストール済みゲーム（ローカル走査）を
 * appid で統合し、統一モデルにする。
 *
 * - 所有ゲームの順序を保ち、installed フラグを付ける
 * - 所有に無いインストール済み（家族共有・無料配布等）も末尾に残す
 * - メタデータ（説明・ジャンル・カバー）があれば重ねる
 */
import {
  coverUrlForAppId,
  heroUrlForAppId,
  headerUrlForAppId,
  capsuleUrlForAppId,
} from "./steamMetadata.js";

/**
 * @param {object} params
 * @param {object[]} [params.owned] fetchOwnedGames の games
 * @param {object[]} [params.installed] scanSteamLocal の games
 * @param {Record<number,object>|Map<number,object>} [params.metadataByAppId]
 * @returns {object[]} 統一モデルの配列
 */
export function mergeSteamGames({
  owned = [],
  installed = [],
  metadataByAppId = {},
} = {}) {
  const installedByAppid = new Map(installed.map((g) => [g.appid, g]));
  const getMetadata = (appid) =>
    metadataByAppId instanceof Map
      ? metadataByAppId.get(appid)
      : metadataByAppId[appid];

  const merged = [];
  const seen = new Set();

  for (const game of owned) {
    seen.add(game.appid);
    merged.push(
      buildUnified({
        ownedGame: game,
        installedGame: installedByAppid.get(game.appid) ?? null,
        metadata: getMetadata(game.appid),
      }),
    );
  }

  // 所有リストに無いインストール済みも落とさない
  const installedOnly = installed
    .filter((g) => !seen.has(g.appid))
    .sort((a, b) => a.name.localeCompare(b.name, "ja"));
  for (const game of installedOnly) {
    merged.push(
      buildUnified({
        ownedGame: null,
        installedGame: game,
        metadata: getMetadata(game.appid),
      }),
    );
  }

  return merged;
}

function buildUnified({ ownedGame, installedGame, metadata }) {
  const appid = (ownedGame ?? installedGame).appid;
  return {
    id: `steam:${appid}`,
    source: "steam",
    appid,
    name: ownedGame?.name || metadata?.name || installedGame?.name || "",
    owned: Boolean(ownedGame),
    installed: Boolean(installedGame),
    installDir: installedGame?.installdir ?? null,
    installPath: installedGame?.installPath ?? null,
    libraryPath: installedGame?.libraryPath ?? null,
    playtimeMinutes: ownedGame?.playtimeMinutes ?? 0,
    playtime2WeeksMinutes: ownedGame?.playtime2WeeksMinutes ?? 0,
    lastPlayedAt: ownedGame?.lastPlayedAt ?? null,
    iconUrl: ownedGame?.iconUrl ?? null,
    description: metadata?.description ?? "",
    genres: metadata?.genres ?? [],
    categories: metadata?.categories ?? [],
    developers: metadata?.developers ?? [],
    publishers: metadata?.publishers ?? [],
    releaseDate: metadata?.releaseDate ?? null,
    // メタデータ未取得でもカバーURLは appid から組み立てられる
    coverUrl: metadata?.coverUrl ?? coverUrlForAppId(appid),
    heroUrl: metadata?.heroUrl ?? heroUrlForAppId(appid),
    // 縦カバーが無いゲーム（鳴潮など）でも画像が出るよう、メタデータ未取得でも
    // appid から組み立てられる代替画像を候補に入れる
    headerUrl: metadata?.headerUrl ?? headerUrlForAppId(appid),
    capsuleUrl: metadata?.capsuleUrl ?? capsuleUrlForAppId(appid),
    metadataLoaded: Boolean(metadata),
  };
}
