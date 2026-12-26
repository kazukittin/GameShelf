import { test } from "node:test";
import assert from "node:assert/strict";
import { createJsonStore } from "../src/core/jsonStore.js";

/** メモリ上のフェイクFS */
function fakeFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const calls = [];
  return {
    files,
    calls,
    async readFile(path) {
      calls.push(["readFile", path]);
      if (!files.has(path)) {
        const err = new Error("not found");
        err.code = "ENOENT";
        throw err;
      }
      return files.get(path);
    },
    async writeFile(path, text) {
      calls.push(["writeFile", path]);
      files.set(path, text);
    },
    async rename(from, to) {
      calls.push(["rename", from, to]);
      if (!files.has(from)) {
        const err = new Error("not found");
        err.code = "ENOENT";
        throw err;
      }
      files.set(to, files.get(from));
      files.delete(from);
    },
    async mkdir() {},
  };
}

test("load: ファイルが無ければ初期値", async () => {
  const store = createJsonStore({
    filePath: "/data/state.json",
    defaultValue: { version: 1, games: {} },
    fsImpl: fakeFs(),
  });
  assert.deepEqual(await store.load(), { version: 1, games: {} });
});

test("load: 既存JSONを読む", async () => {
  const store = createJsonStore({
    filePath: "/data/state.json",
    defaultValue: {},
    fsImpl: fakeFs({ "/data/state.json": '{"ui":{"sort":"name"}}' }),
  });
  assert.deepEqual(await store.load(), { ui: { sort: "name" } });
});

test("load: 壊れたJSONは .bak に退避して初期値で続行", async () => {
  const fs = fakeFs({ "/data/state.json": "{broken" });
  const store = createJsonStore({
    filePath: "/data/state.json",
    defaultValue: { ok: true },
    fsImpl: fs,
    nowImpl: () => 123,
  });
  assert.deepEqual(await store.load(), { ok: true });
  assert.equal(fs.files.get("/data/state.json.bak-123"), "{broken");
  assert.equal(fs.files.has("/data/state.json"), false);
});

test("update + flush: 一時ファイル経由で原子的に書く", async () => {
  const fs = fakeFs();
  const store = createJsonStore({
    filePath: "/data/state.json",
    defaultValue: { games: {} },
    fsImpl: fs,
    debounceMs: 5,
  });
  await store.load();
  store.update((value) => {
    value.games["steam:1"] = { status: "playing" };
  });
  await store.flush();
  assert.deepEqual(JSON.parse(fs.files.get("/data/state.json")), {
    games: { "steam:1": { status: "playing" } },
  });
  // tmp に書いてから rename している
  const writeIdx = fs.calls.findIndex(
    ([op, path]) => op === "writeFile" && path.endsWith(".tmp"),
  );
  const renameIdx = fs.calls.findIndex(([op]) => op === "rename");
  assert.ok(writeIdx !== -1 && renameIdx > writeIdx);
  assert.equal(fs.files.has("/data/state.json.tmp"), false);
});

test("set: 値の差し替えが保存される", async () => {
  const fs = fakeFs();
  const store = createJsonStore({
    filePath: "/data/credentials.json",
    defaultValue: { steamId: "" },
    fsImpl: fs,
    debounceMs: 5,
  });
  await store.load();
  store.set({ steamId: "76561190000000000", encryptedApiKey: "abc" });
  await store.flush();
  assert.equal(JSON.parse(fs.files.get("/data/credentials.json")).steamId, "76561190000000000");
});

test("デバウンス: 連続更新は1回の書き込みにまとまる", async () => {
  const fs = fakeFs();
  const store = createJsonStore({
    filePath: "/data/state.json",
    defaultValue: { n: 0 },
    fsImpl: fs,
    debounceMs: 20,
  });
  await store.load();
  store.update((v) => { v.n = 1; });
  store.update((v) => { v.n = 2; });
  store.update((v) => { v.n = 3; });
  await new Promise((r) => setTimeout(r, 60));
  const writes = fs.calls.filter(([op]) => op === "writeFile");
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(fs.files.get("/data/state.json")).n, 3);
});
