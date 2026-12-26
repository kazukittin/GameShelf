/**
 * Steam KeyValues (VDF / ACF) パーサー。
 *
 * 対応するもの:
 * - クォート文字列（\" \\ \n \t などのエスケープ）
 * - クォートなしトークン
 * - ネストした { ... } ブロック
 * - // 行コメント（クォート外）
 * - [$WIN32] のような条件式トークン（読み飛ばす）
 *
 * 同じキーが複数回出た場合は、最後の値で上書きする。
 * 値はすべて文字列として返す（数値化は呼び出し側で行う）。
 */

/**
 * @param {string} text VDF / ACF のテキスト
 * @returns {Record<string, any>} パース結果
 * @throws {SyntaxError} 構文が壊れている場合
 */
export function parseVdf(text) {
  if (typeof text !== "string") {
    throw new TypeError("parseVdf: text must be a string");
  }
  const tokens = tokenize(text);
  let pos = 0;

  function peek() {
    return tokens[pos];
  }

  function parseBlock(isRoot) {
    const obj = {};
    while (pos < tokens.length) {
      const token = peek();
      if (token.type === "close") {
        if (isRoot) {
          throw new SyntaxError(`parseVdf: unexpected "}" at token ${pos}`);
        }
        pos += 1;
        return obj;
      }
      if (token.type !== "string") {
        throw new SyntaxError(
          `parseVdf: expected a key at token ${pos}, got "${token.value}"`,
        );
      }
      const key = token.value;
      pos += 1;

      // キーの直後に条件式が付く形式は読み飛ばす
      skipConditionals();

      const next = peek();
      if (!next) {
        throw new SyntaxError(`parseVdf: missing value for key "${key}"`);
      }
      if (next.type === "open") {
        pos += 1;
        obj[key] = parseBlock(false);
      } else if (next.type === "string") {
        obj[key] = next.value;
        pos += 1;
      } else {
        throw new SyntaxError(
          `parseVdf: unexpected "${next.value}" after key "${key}"`,
        );
      }
      // 値の直後の条件式も読み飛ばす
      skipConditionals();
    }
    if (!isRoot) {
      throw new SyntaxError('parseVdf: missing closing "}"');
    }
    return obj;
  }

  function skipConditionals() {
    while (peek()?.type === "conditional") {
      pos += 1;
    }
  }

  return parseBlock(true);
}

/**
 * @param {string} text
 * @returns {{type: "string"|"open"|"close"|"conditional", value: string}[]}
 */
function tokenize(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];

    // 空白
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    // コメント
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "{") {
      tokens.push({ type: "open", value: "{" });
      i += 1;
      continue;
    }
    if (ch === "}") {
      tokens.push({ type: "close", value: "}" });
      i += 1;
      continue;
    }
    // 条件式 [$WIN32] など
    if (ch === "[") {
      const end = text.indexOf("]", i);
      if (end === -1) {
        throw new SyntaxError(`parseVdf: unterminated conditional at ${i}`);
      }
      tokens.push({ type: "conditional", value: text.slice(i, end + 1) });
      i = end + 1;
      continue;
    }
    // クォート文字列
    if (ch === '"') {
      i += 1;
      let value = "";
      let closed = false;
      while (i < n) {
        const c = text[i];
        if (c === "\\" && i + 1 < n) {
          const esc = text[i + 1];
          value +=
            esc === "n" ? "\n"
            : esc === "t" ? "\t"
            : esc === "r" ? "\r"
            : esc; // \" \\ などはその文字自体
          i += 2;
          continue;
        }
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError("parseVdf: unterminated quoted string");
      }
      tokens.push({ type: "string", value });
      continue;
    }
    // クォートなしトークン
    let value = "";
    while (i < n && !" \t\r\n{}".includes(text[i])) {
      if (text[i] === "/" && text[i + 1] === "/") break;
      value += text[i];
      i += 1;
    }
    if (value) tokens.push({ type: "string", value });
  }
  return tokens;
}

/**
 * キーの大文字小文字を区別せずに値を取り出す。
 * Steam のファイルは "AppState" / "appid" のように表記が揺れるため。
 *
 * @param {Record<string, any>} obj
 * @param {string} key
 * @returns {any}
 */
export function getCaseInsensitive(obj, key) {
  if (!obj || typeof obj !== "object") return undefined;
  if (key in obj) return obj[key];
  const lower = key.toLowerCase();
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === lower) return obj[k];
  }
  return undefined;
}
