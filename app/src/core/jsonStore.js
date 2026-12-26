/**
 * userData 配下の JSON 永続化ストア。
 *
 * - 読み込み: 無ければ初期値、壊れていれば .bak に退避して初期値
 * - 書き込み: 一時ファイルへ書いて rename（途中クラッシュで壊さない）
 * - 連続更新はデバウンスしてまとめる。flush() で即時書き込み
 *
 * fs は注入可能（テスト用）。必要なのは
 * readFile / writeFile / rename / mkdir の4つ。
 */
import * as fsPromises from "node:fs/promises";
import path from "node:path";

export function createJsonStore({
  filePath,
  defaultValue,
  fsImpl = fsPromises,
  debounceMs = 250,
  nowImpl = () => Date.now(),
} = {}) {
  if (!filePath) throw new TypeError("createJsonStore: filePath is required");

  let value = structuredClone(defaultValue);
  let loaded = false;
  let dirty = false;
  let timer = null;
  let writeChain = Promise.resolve();

  async function load() {
    try {
      const text = await fsImpl.readFile(filePath, "utf8");
      value = JSON.parse(text);
    } catch (err) {
      if (err?.code === "ENOENT") {
        value = structuredClone(defaultValue);
      } else if (err instanceof SyntaxError) {
        // 壊れたファイルは消さずに退避して、初期値で続行する
        const backupPath = `${filePath}.bak-${nowImpl()}`;
        await fsImpl.rename(filePath, backupPath).catch(() => {});
        value = structuredClone(defaultValue);
      } else {
        throw err;
      }
    }
    loaded = true;
    return value;
  }

  function get() {
    return value;
  }

  async function writeNow() {
    const dir = path.dirname(filePath);
    await fsImpl.mkdir(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    await fsImpl.writeFile(tmpPath, JSON.stringify(value, null, 2), "utf8");
    await fsImpl.rename(tmpPath, filePath);
    dirty = false;
  }

  function scheduleSave() {
    dirty = true;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      // 書き込み失敗でアプリを止めない（次回更新・flush で再試行される）
      writeChain = writeChain.then(writeNow).catch(() => {});
    }, debounceMs);
    timer.unref?.();
  }

  /** 値を差し替えて保存を予約する */
  function set(nextValue) {
    value = nextValue;
    scheduleSave();
    return value;
  }

  /** 現在値を変更して保存を予約する。fn は値を直接書き換えてよい */
  function update(fn) {
    fn(value);
    scheduleSave();
    return value;
  }

  /** 予約中の保存を即時実行して完了を待つ */
  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (dirty) {
      writeChain = writeChain.then(writeNow);
    }
    await writeChain;
  }

  return {
    load,
    get,
    set,
    update,
    flush,
    get loaded() {
      return loaded;
    },
    get filePath() {
      return filePath;
    },
  };
}
