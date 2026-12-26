import test from "node:test";
import assert from "node:assert/strict";
import {
  ELEVATED_LAUNCH_SCRIPT,
  shouldRunAsAdmin,
  classifyElevatedLaunchFailure,
  elevatedLaunchErrorMessage,
} from "../src/core/elevatedLaunch.js";

test("shouldRunAsAdmin: ON かつ win32 のときだけ昇格する", () => {
  assert.equal(shouldRunAsAdmin({ runAsAdmin: true }, "win32"), true);
  assert.equal(shouldRunAsAdmin({ runAsAdmin: false }, "win32"), false);
  assert.equal(shouldRunAsAdmin({}, "win32"), false);
  assert.equal(shouldRunAsAdmin(null, "win32"), false);
  assert.equal(shouldRunAsAdmin(undefined, "win32"), false);
  // win32 以外は通常起動にフォールバック
  assert.equal(shouldRunAsAdmin({ runAsAdmin: true }, "linux"), false);
  assert.equal(shouldRunAsAdmin({ runAsAdmin: true }, "darwin"), false);
});

test("ELEVATED_LAUNCH_SCRIPT: パスは環境変数渡しで作業フォルダ指定あり", () => {
  assert.ok(ELEVATED_LAUNCH_SCRIPT.includes("Start-Process"));
  assert.ok(ELEVATED_LAUNCH_SCRIPT.includes("-Verb RunAs"));
  assert.ok(ELEVATED_LAUNCH_SCRIPT.includes("$env:GAME_SHELF_EXE_PATH"));
  assert.ok(ELEVATED_LAUNCH_SCRIPT.includes("-WorkingDirectory $env:GAME_SHELF_WORK_DIR"));
  // 失敗時は非ゼロ終了で main 側が検知できる
  assert.ok(ELEVATED_LAUNCH_SCRIPT.includes("exit 1"));
});

test("classifyElevatedLaunchFailure: UACキャンセルを判別する", () => {
  assert.equal(
    classifyElevatedLaunchFailure("The operation was canceled by the user"),
    "cancelled",
  );
  assert.equal(
    classifyElevatedLaunchFailure("操作はユーザーによってキャンセルされました"),
    "cancelled",
  );
  assert.equal(classifyElevatedLaunchFailure("Access is denied"), "failed");
  assert.equal(classifyElevatedLaunchFailure(""), "failed");
  assert.equal(classifyElevatedLaunchFailure(null), "failed");
});

test("elevatedLaunchErrorMessage: キャンセルと失敗で文言が変わる", () => {
  assert.match(elevatedLaunchErrorMessage("canceled by the user"), /キャンセル/);
  assert.match(elevatedLaunchErrorMessage("Access is denied"), /起動できなかった/);
});
