/**
 * Estimate decoded byte length of a data:// URL *without* allocating large buffers.
 * - For base64: compute exact decoded size using length and padding;
 *               handle %XX at the character-count level (no string allocation).
 * - For non-base64: use UTF-8 byteLength of the encoded body as a safe upper bound.
 *
 * @param {string} url
 * @returns {number}
 */
export default function estimateDataURLDecodedBytes(url) {
  if (!url || typeof url !== 'string') return 0;
  if (!url.startsWith('data:')) return 0;

  const comma = url.indexOf(',');
  if (comma < 0) return 0;

  const meta = url.slice(5, comma);
  const body = url.slice(comma + 1);
  const isBase64 = /;base64/i.test(meta);

  if (isBase64) {
    return estimateBase64DecodedBytes(body);
  }

  return estimateUTF8Bytes(body);
}

/**
 * Helper: Check if character code is a hex digit (0-9, A-F, a-f)
 */
function isHexChar(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/**
 * Helper: Check if position j ends with %3D (URL-encoded '=')
 */
function tailIsPct3D(body, j) {
  return j >= 2 &&
    body.charCodeAt(j - 2) === 37 && // '%'
    body.charCodeAt(j - 1) === 51 && // '3'
    (body.charCodeAt(j) === 68 || body.charCodeAt(j) === 100); // 'D' or 'd'
}

/**
 * Helper: Count padding characters at the end of base64 string
 */
function countBase64Padding(body, len) {
  let pad = 0;
  let idx = len - 1;

  if (idx >= 0) {
    if (body.charCodeAt(idx) === 61 /* '=' */) {
      pad++;
      idx--;
    } else if (tailIsPct3D(body, idx)) {
      pad++;
      idx -= 3;
    }
  }

  if (pad === 1 && idx >= 0) {
    if (body.charCodeAt(idx) === 61 /* '=' */) {
      pad++;
    } else if (tailIsPct3D(body, idx)) {
      pad++;
    }
  }

  return pad;
}

/**
 * Helper: Estimate decoded bytes for base64-encoded data
 */
function estimateBase64DecodedBytes(body) {
  let effectiveLen = body.length;
  const len = body.length;

  for (let i = 0; i < len; ) {
    if (body.charCodeAt(i) === 37 /* '%' */ && i + 2 < len) {
      const a = body.charCodeAt(i + 1);
      const b = body.charCodeAt(i + 2);
      const isHex = isHexChar(a) && isHexChar(b);

      if (isHex) {
        effectiveLen -= 2;
        i += 3;
      } else {
        i++;
      }
    } else {
      i++;
    }
  }

  const pad = countBase64Padding(body, len);
  const groups = Math.floor(effectiveLen / 4);
  const bytes = groups * 3 - (pad || 0);
  return bytes > 0 ? bytes : 0;
}

/**
 * Helper: Estimate UTF-8 byte length from UTF-16 string
 */
function estimateUTF8Bytes(body) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(body, 'utf8');
  }

  let bytes = 0;
  for (let i = 0, len = body.length; i < len; ) {
    const c = body.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
      i++;
    } else if (c < 0x800) {
      bytes += 2;
      i++;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = body.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 2;
      } else {
        bytes += 3;
        i++;
      }
    } else {
      bytes += 3;
      i++;
    }
  }
  return bytes;
}