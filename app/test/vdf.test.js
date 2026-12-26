import { test } from "node:test";
import assert from "node:assert/strict";
import { parseVdf, getCaseInsensitive } from "../src/core/vdf.js";

test("parseVdf: ネストしたブロックとクォート文字列", () => {
  const result = parseVdf(`
    "AppState"
    {
      "appid"     "730"
      "name"      "Counter-Strike 2"
      "UserConfig"
      {
        "language"  "japanese"
      }
    }
  `);
  assert.equal(result.AppState.appid, "730");
  assert.equal(result.AppState.name, "Counter-Strike 2");
  assert.equal(result.AppState.UserConfig.language, "japanese");
});

test("parseVdf: エスケープされたパスとクォート", () => {
  const result = parseVdf(
    String.raw`"libraryfolders" { "0" { "path" "C:\\Program Files (x86)\\Steam" "label" "a \"quoted\" label" } }`,
  );
  assert.equal(
    result.libraryfolders["0"].path,
    String.raw`C:\Program Files (x86)\Steam`,
  );
  assert.equal(result.libraryfolders["0"].label, 'a "quoted" label');
});

test("parseVdf: コメントとクォートなしトークン", () => {
  const result = parseVdf(`
    // 先頭コメント
    root {
      key value // 行末コメント
      url "https://example.com/a//b"
    }
  `);
  assert.equal(result.root.key, "value");
  // クォート内の // はコメント扱いしない
  assert.equal(result.root.url, "https://example.com/a//b");
});

test("parseVdf: 条件式トークンを読み飛ばす", () => {
  const result = parseVdf(`
    "root"
    {
      "key" "value" [$WIN32]
      "other" [$LINUX] "x"
    }
  `);
  assert.equal(result.root.key, "value");
  assert.equal(result.root.other, "x");
});

test("parseVdf: 壊れた入力は SyntaxError", () => {
  assert.throws(() => parseVdf('"root" { "key" '), SyntaxError);
  assert.throws(() => parseVdf('"root" { "key" "unterminated }'), SyntaxError);
  assert.throws(() => parseVdf("}"), SyntaxError);
});

test("getCaseInsensitive: 表記揺れを吸収する", () => {
  const obj = { AppState: { appid: "10" } };
  assert.equal(getCaseInsensitive(obj, "appstate").appid, "10");
  assert.equal(getCaseInsensitive(obj, "missing"), undefined);
});
