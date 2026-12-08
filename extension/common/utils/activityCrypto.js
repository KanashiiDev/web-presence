// Deterministic obfuscation of activity identifiers. The key ships with the extension, so this hides names in exported files but is not a security boundary.
const WP_MAGIC = "wp1";
const WP_SECRET = "WebPresenceActivityObfuscationV1";
const WP_TAGS = Object.freeze({ id: "i", domain: "d", title: "t", description: "c", homepage: "h", fileName: "f", literal: "l", locale: "u" });
const WP_ENCODED_RE = /^([a-z0-9])_wp1([a-z])([0-9a-f]+)$/;
const WP_TOKEN_MIN_LENGTH = 4;

function wpNormalize(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function wpDomainInitial(domain) {
  const first = Array.isArray(domain) ? domain[0] : domain;
  const match = /[a-z0-9]/i.exec(String(first ?? ""));
  return match ? match[0].toLowerCase() : "x";
}

function wpEncodedInitial(value) {
  const match = typeof value === "string" ? WP_ENCODED_RE.exec(value) : null;
  return match ? match[1] : "";
}

function wpIsEncoded(value) {
  return typeof value === "string" && WP_ENCODED_RE.test(value);
}

function wpKeyBytes(tag) {
  return new TextEncoder().encode(WP_SECRET + "|" + tag);
}

function wpEncodeText(text, tag, initial) {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  const key = wpKeyBytes(tag);
  const offset = tag.charCodeAt(0);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] ^ key[(i + offset) % key.length]).toString(16).padStart(2, "0");
  return `${initial}_${WP_MAGIC}${tag}${hex}`;
}

function wpDecodeText(value) {
  const match = typeof value === "string" ? WP_ENCODED_RE.exec(value) : null;
  if (!match) return null;
  const tag = match[2];
  const hex = match[3];
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const key = wpKeyBytes(tag);
  const offset = tag.charCodeAt(0);
  const plain = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) plain[i] = bytes[i] ^ key[(i + offset) % key.length];
  return new TextDecoder().decode(plain);
}

function wpEncodeField(value, domain, tag) {
  if (value === undefined || value === null || value === "") return value;
  if (wpIsEncoded(value)) return value;
  return wpEncodeText(value, tag, wpDomainInitial(domain));
}

function wpDecodeField(value) {
  if (!wpIsEncoded(value)) return value;
  return wpDecodeText(value);
}

function wpNameTokens(domain, title) {
  const tokens = new Set();
  const add = (value, force = false) => {
    const normalized = wpNormalize(value);
    if (normalized.length < 2) return;
    if (force || normalized.length >= WP_TOKEN_MIN_LENGTH || /[^\x00-\x7F]/.test(normalized)) tokens.add(normalized);
  };
  const domains = (Array.isArray(domain) ? domain : [domain]).filter(Boolean);
  for (const entry of domains) {
    add(entry, true);
    const parts = String(entry)
      .replace(/^www\./i, "")
      .split(".")
      .filter(Boolean);
    if (parts.length >= 2) add(parts.slice(-2).join("."));
  }
  add(title, true);
  for (const part of String(title ?? "").split(/[^\p{L}\p{N}]+/u)) add(part);
  return Array.from(tokens);
}

function wpIsNameBearing(raw, tokens) {
  const normalized = wpNormalize(raw);
  return tokens.some((token) => normalized.includes(token));
}

function wpMatchBrace(code, openIndex) {
  let depth = 1;
  for (let i = openIndex + 1; i < code.length; i++) {
    const ch = code[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "`") break;
        i++;
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function wpIsRegexStart(code, index) {
  let j = index - 1;
  while (j >= 0 && /\s/.test(code[j])) j--;
  if (j < 0) return true;
  const previous = code[j];
  if (previous === "+" && code[j - 1] === "+") return false;
  if (previous === "-" && code[j - 1] === "-") return false;
  if ("=(,:[!&|?{};+-*%~^<>".includes(previous)) return true;
  let k = j;
  while (k >= 0 && /[\w$]/.test(code[k])) k--;
  const word = code.slice(k + 1, j + 1);
  return ["return", "case", "throw", "typeof", "instanceof", "in", "of", "yield", "await"].includes(word);
}

function wpScanRange(source, from, to, found, depth) {
  let i = from;
  while (i < to) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      while (i < to && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < to && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "/" && wpIsRegexStart(source, i)) {
      const start = i++;
      let end = -1;
      let inClass = false;
      while (i < to) {
        const current = source[i];
        if (current === "\\") {
          i += 2;
          continue;
        }
        if (current === "[") {
          inClass = true;
          i++;
          continue;
        }
        if (current === "]") {
          inClass = false;
          i++;
          continue;
        }
        if (current === "/" && !inClass) {
          end = i;
          i++;
          while (i < to && /[a-z]/i.test(source[i])) i++;
          break;
        }
        if (current === "\n") break;
        i++;
      }
      if (end > start + 1) found.push({ contentStart: start + 1, contentEnd: end });
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i++;
      while (i < to) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      found.push({ contentStart: start + 1, contentEnd: Math.max(start + 1, i - 1) });
      continue;
    }
    if (ch === "`") {
      i++;
      let segmentStart = i;
      while (i < to) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === "`") {
          if (i > segmentStart) found.push({ contentStart: segmentStart, contentEnd: i });
          i++;
          break;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          if (i > segmentStart) found.push({ contentStart: segmentStart, contentEnd: i });
          const close = wpMatchBrace(source, i + 1);
          if (close > i + 1 && close <= to && depth < 32) wpScanRange(source, i + 2, close, found, depth + 1);
          i = close < 0 ? to : close + 1;
          segmentStart = i;
          continue;
        }
        i++;
      }
      continue;
    }
    i++;
  }
}

function wpScanLiterals(code) {
  const source = String(code ?? "");
  const found = [];
  wpScanRange(source, 0, source.length, found, 0);
  return found.sort((a, b) => a.contentStart - b.contentStart);
}

function wpFindEncryptedLiterals(code) {
  const source = String(code ?? "");
  return wpScanLiterals(source)
    .map((item) => source.slice(item.contentStart, item.contentEnd))
    .filter((raw) => wpIsEncoded(raw));
}

function wpFindResidualNames(code, domain, title) {
  const source = String(code ?? "");
  const tokens = wpNameTokens(domain, title);
  const findings = [];
  for (const item of wpScanLiterals(source)) {
    const raw = source.slice(item.contentStart, item.contentEnd);
    if (wpIsEncoded(raw) || !wpIsNameBearing(raw, tokens)) continue;
    const line = source.slice(0, item.contentStart).split("\n").length;
    findings.push({ line, value: raw });
  }
  return findings;
}

function wpEncodeLiterals(code, domain, title, previous = []) {
  const source = String(code ?? "");
  const tokens = wpNameTokens(domain, title);
  const initial = wpDomainInitial(domain);
  const encoded = [];
  let result = source;
  const items = wpScanLiterals(source).filter((item) => wpIsNameBearing(source.slice(item.contentStart, item.contentEnd), tokens));
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    const raw = source.slice(item.contentStart, item.contentEnd);
    const stored = previous[index];
    const value = stored && wpDecodeText(stored) === raw && wpEncodedInitial(stored) === initial ? stored : wpEncodeText(raw, WP_TAGS.literal, initial);
    encoded[index] = value;
    result = result.slice(0, item.contentStart) + value + result.slice(item.contentEnd);
  }
  return { code: result, literals: encoded };
}

function wpDecodeLiterals(code) {
  const source = String(code ?? "");
  let result = source;
  const items = wpScanLiterals(source).filter((item) => wpIsEncoded(source.slice(item.contentStart, item.contentEnd)));
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    const value = wpDecodeText(source.slice(item.contentStart, item.contentEnd));
    result = result.slice(0, item.contentStart) + value + result.slice(item.contentEnd);
  }
  return result;
}

function wpTransformLocaleValues(locales, transform) {
  if (!locales || typeof locales !== "object") return { value: locales, changed: false };
  let changed = false;
  const result = Array.isArray(locales) ? [] : {};
  for (const [key, entry] of Object.entries(locales)) {
    if (typeof entry === "string") {
      const next = transform(entry);
      if (next !== entry) changed = true;
      result[key] = next;
    } else if (entry && typeof entry === "object") {
      const nested = wpTransformLocaleValues(entry, transform);
      result[key] = nested.value;
      if (nested.changed) changed = true;
    } else {
      result[key] = entry;
    }
  }
  return { value: result, changed };
}

function wpEncodeLocales(locales, domain, title, previous = []) {
  if (!locales || typeof locales !== "object") return { locales, values: [] };
  const tokens = wpNameTokens(domain, title);
  const initial = wpDomainInitial(domain);
  const values = [];
  const encoded = wpTransformLocaleValues(locales, (text) => {
    if (!wpIsNameBearing(text, tokens)) return text;
    const stored = previous[values.length];
    const value = stored && wpDecodeText(stored) === text && wpEncodedInitial(stored) === initial ? stored : wpEncodeText(text, WP_TAGS.locale, initial);
    values.push(value);
    return value;
  });
  return { locales: encoded.value, values };
}

function wpDecodeLocales(locales) {
  if (!locales || typeof locales !== "object") return locales;
  return wpTransformLocaleValues(locales, (text) => (wpIsEncoded(text) ? wpDecodeText(text) : text)).value;
}

function wpFindEncryptedLocaleValues(locales) {
  const values = [];
  wpTransformLocaleValues(locales, (text) => {
    if (wpIsEncoded(text)) values.push(text);
    return text;
  });
  return values;
}
