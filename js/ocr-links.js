/**
 * 文字認識の結果から、電話番号・URL・メールアドレスを拾う。
 * 認識の結果は全角や似た記号が混ざるので、先に半角へそろえてから探す。
 */

const MAX_ITEMS = 12;

// 数字の間に入るハイフンのような記号（認識の結果では長音符や全角のダッシュになりやすい）
const DASHES = /[‐‑‒–—―−ー－ｰ一]/g;

// 末尾に付いても URL の一部とみなさない記号（文の句読点や閉じかっこ）
const URL_TRAIL = /[.,;:!?。、，．）)」』】\]'"]+$/;

// 「www.」も「http」も付いていない書き方で、URL とみなすドメインの末尾
const BARE_TLDS = 'com|net|org|jp|co\\.jp|or\\.jp|ne\\.jp|ac\\.jp|go\\.jp|lg\\.jp|ed\\.jp|io|dev|app|info|biz|me|tv|shop|tokyo';

function normalize(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

/** 電話番号の数字の並びが、日本の番号としてありえる形か */
function plausiblePhone(digits) {
  if (/^0(120|800)\d{6,7}$/.test(digits)) return true; // フリーダイヤル
  if (/^0[5789]0\d{8}$/.test(digits)) return true; // 携帯・IP 電話
  if (/^0[1-9]\d{8}$/.test(digits)) return true; // 固定電話（市外局番から10桁）
  return false;
}

function findPhones(text, out) {
  const src = text.replace(DASHES, (m, i) => {
    // 数字に挟まれたときだけハイフンとみなす
    const prev = text[i - 1];
    const next = text[i + 1];
    return /[\d)]/.test(prev || '') && /[\d(]/.test(next || '') ? '-' : m;
  });
  // +81 で始まる国際表記も拾う
  const re = /(?:\+81[\s-]?|(?<![\d+]))\(?0?\d{1,4}\)?[\s-]?\d{1,4}[\s-]?\d{3,4}(?!\d)/g;
  for (const m of src.matchAll(re)) {
    const raw = m[0].trim();
    let digits = raw.replace(/\D/g, '');
    if (raw.startsWith('+81')) digits = `0${digits.slice(2).replace(/^0/, '')}`;
    // 区切りの無い数字の並び（金額や番号）は、桁がそろっていても拾わない
    const separated = /[-\s()]/.test(raw.replace(/^\+81/, '')) || raw.startsWith('+81');
    if (!separated && !/^0(120|800|[5789]0)/.test(digits)) continue;
    if (!plausiblePhone(digits)) continue;
    out.push({ type: 'tel', label: raw.replace(/\s+/g, ' '), href: `tel:${digits}`, key: `tel:${digits}`, index: m.index });
  }
}

function findEmails(text, out) {
  const re = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
  for (const m of text.matchAll(re)) {
    const addr = m[0].replace(/^[._%+-]+/, '').replace(/[.-]+$/, '');
    out.push({ type: 'mail', label: addr, href: `mailto:${addr}`, key: `mail:${addr.toLowerCase()}`, index: m.index });
  }
}

function findUrls(text, out) {
  const re = new RegExp(
    `https?://[^\\s<>"'、。「」]+|(?<![@\\w.-])(?:www\\.)[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+[^\\s<>"'、。「」]*|(?<![@\\w.-])[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.(?:${BARE_TLDS})(?![A-Za-z0-9-])(?:/[^\\s<>"'、。「」]*)?`,
    'gi'
  );
  for (const m of text.matchAll(re)) {
    let raw = m[0].replace(URL_TRAIL, '');
    // メールアドレスのドメイン部分は URL として拾わない
    if (text[m.index - 1] === '@') continue;
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let url;
    try {
      url = new URL(withScheme);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (!url.hostname.includes('.')) continue;
    raw = raw.replace(/^https?:\/\//i, '').replace(/\/$/, '');
    out.push({ type: 'url', label: raw, href: url.href, key: `url:${url.href.replace(/\/$/, '').toLowerCase()}`, index: m.index });
  }
}

/**
 * @param {string} text 文字認識の結果
 * @returns {{type: 'tel'|'url'|'mail', label: string, href: string}[]} 本文に出てきた順。重複は1つにまとめる
 */
export function extractOcrActions(text) {
  const src = normalize(text);
  const found = [];
  findEmails(src, found);
  findUrls(src, found);
  findPhones(src, found);
  found.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const result = [];
  for (const item of found) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    result.push({ type: item.type, label: item.label, href: item.href });
    if (result.length >= MAX_ITEMS) break;
  }
  return result;
}
