/**
 * ローカル／独自ランチャー系ゲームの「管理者として実行」（純関数＋固定スクリプト）。
 *
 * 昇格起動は PowerShell の Start-Process -Verb RunAs で行う。
 * exe パス・作業フォルダはコマンド文字列に埋め込まず、環境変数
 * （GAME_SHELF_EXE_PATH / GAME_SHELF_WORK_DIR）で渡す前提の固定スクリプト。
 * 実際のプロセス実行は main 側が行う。
 */

/** 昇格起動用 PowerShell スクリプト（固定。パスは環境変数渡し） */
export const ELEVATED_LAUNCH_SCRIPT =
  "try { " +
  "Start-Process -FilePath $env:GAME_SHELF_EXE_PATH " +
  "-WorkingDirectory $env:GAME_SHELF_WORK_DIR " +
  "-Verb RunAs -ErrorAction Stop" +
  " } catch { " +
  "[Console]::Error.WriteLine($_.Exception.Message); exit 1 }";

/**
 * このゲームを管理者権限で起動すべきか。
 * 設定は userGames エントリの runAsAdmin（初期値 false）。
 * 昇格できるのは Windows のみで、それ以外は通常起動にフォールバックする。
 */
export function shouldRunAsAdmin(userEntry, platform) {
  return Boolean(userEntry?.runAsAdmin) && platform === "win32";
}

/**
 * 昇格起動の失敗理由を分類する。
 * UAC で「いいえ」を選ぶと Start-Process は
 * "The operation was canceled by the user"（日本語環境ではキャンセル文言）で失敗する。
 *
 * @returns {"cancelled"|"failed"}
 */
export function classifyElevatedLaunchFailure(stderr) {
  const text = String(stderr ?? "");
  if (/cancel/i.test(text) || text.includes("キャンセル")) return "cancelled";
  return "failed";
}

/** 昇格起動失敗時に画面へ出すメッセージ */
export function elevatedLaunchErrorMessage(stderr) {
  return classifyElevatedLaunchFailure(stderr) === "cancelled"
    ? "管理者権限での起動がキャンセルされたよ"
    : "管理者権限で起動できなかったよ";
}
