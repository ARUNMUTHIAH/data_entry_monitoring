// Item ID lives in ISO15693 / HF user memory. Layouts match 2CQR Tagging data models:
//  - 2APL / 2APL_e: every 4-byte block byte-reversed; 0x7B header + item ID + country/library
//  - Danish / CDanish / DDanish / ISO28560: ISO 28560-3 style primary item identifier
//  - ASCII: plain NUL-terminated text from block 0
//  - Auto: try 2APL → ISO 28560 → ASCII → ExtractAscii (Tagging-style scan)
//
// Tagging ISO15693 reads typically pull 40 bytes before DMRead.

export const ITEM_ID_BLOCKS = 8;
/** Tagging "Bytes Read = 40" for ISO15693 item decode. */
export const TAGGING_READ_BYTES = 40;
const APL_BLOCKS = 16;
const APL_ID_START = 3;
const APL_ID_LENGTH = 16;
const ASCII_MAX_LENGTH = ITEM_ID_BLOCKS * 4 - 1;

const isPrintable = (b) => b >= 0x20 && b < 0x7f;
const ascii = (buf) => String.fromCharCode(...buf);

function reverseBlocks(data, blockSize = 4) {
  const out = Buffer.from(data);
  for (let i = 0; i + blockSize <= out.length; i += blockSize) out.subarray(i, i + blockSize).reverse();
  return out;
}

function cString(buf) {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end);
}

/**
 * Tagging ExtractAscii — longest printable run (stops at NUL), min length 1.
 * Used when structured DMRead layouts fail but Tagging still shows an ItemNo.
 */
export function extractAscii(data, { minLen = 2, maxLen = 32 } = {}) {
  if (!data?.length) return null;
  let best = null;
  let cur = [];
  const flush = () => {
    if (cur.length >= minLen) {
      const s = ascii(Buffer.from(cur)).trim();
      if (s && (!best || s.length > best.length)) best = s;
    }
    cur = [];
  };
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if (b === 0) {
      flush();
      break;
    }
    if (isPrintable(b)) {
      cur.push(b);
      if (cur.length >= maxLen) flush();
    } else {
      flush();
    }
  }
  flush();
  return best ? { itemId: best, format: "ASCII" } : null;
}

function decode2APL(data) {
  if (!data || data.length < 32) return null;

  // Prefer first 32 bytes (Tagging core); allow longer buffers (40/64).
  const candidates = [data.subarray(0, 32)];
  if (data.length >= 40) candidates.push(data.subarray(0, 40).subarray(0, 32));

  for (const slice of candidates) {
    const s = reverseBlocks(slice);
    // Tagging 2APL: 0x7B header; byte1 is usually 0x00 (2APL_e may differ slightly).
    if (s[0] !== 0x7b) continue;
    if (!(s[1] === 0x00 || s[1] === 0x01)) continue;

    const id = cString(s.subarray(APL_ID_START, APL_ID_START + APL_ID_LENGTH));
    if (!id.length || !id.every(isPrintable)) continue;

    return {
      itemId: ascii(id).trim(),
      format: s[1] === 0x00 ? "2APL" : "2APL_e",
      country: ascii(cString(s.subarray(26, 28))),
      library: ascii(cString(s.subarray(28, 32))),
    };
  }

  // Some readers deliver already-logical (non-reversed) 2APL images.
  if (data[0] === 0x7b && (data[1] === 0x00 || data[1] === 0x01)) {
    const id = cString(data.subarray(APL_ID_START, APL_ID_START + APL_ID_LENGTH));
    if (id.length && id.every(isPrintable)) {
      return {
        itemId: ascii(id).trim(),
        format: "2APL",
        country: ascii(cString(data.subarray(26, 28))),
        library: ascii(cString(data.subarray(28, 32))),
      };
    }
  }

  return null;
}

function decodeIso28560(data, label = "ISO 28560-3") {
  if (data.length < 19) return null;
  const [b0, parts, partNo] = data;
  // Strict ISO 28560-3 header only — do not treat plain Tagging Card ASCII as Danish.
  if (b0 >> 4 >= 1 && b0 >> 4 <= 2 && parts >= 1 && parts < 0x20 && partNo >= 1 && partNo <= parts) {
    const id = cString(data.subarray(3, 19));
    if (id.length && id.every(isPrintable)) return { itemId: ascii(id).trim(), format: label };
  }
  return null;
}

function decodeAscii(data) {
  const lead = cString(data.subarray(0, 64));
  if (lead.length && lead.every(isPrintable)) return { itemId: ascii(lead).trim(), format: "ASCII" };
  return null;
}

const DANISH_FAMILY = new Set(["Danish", "CDanish", "DDanish", "ISO28560"]);

/**
 * @param {Buffer} data
 * @param {string} [preferred="Auto"] 2CQR data model name
 */
export function decodeItemId(data, preferred = "Auto") {
  if (!data?.length) return { itemId: null, format: "unread" };
  const head = data.subarray(0, Math.min(32, data.length));
  if (head.length && (head.every((b) => b === 0) || head.every((b) => b === 0xff))) {
    // Still try ExtractAscii on the full buffer in case ID starts later.
    const late = extractAscii(data);
    if (late) return late;
    return { itemId: null, format: "blank" };
  }

  const model = preferred || "Auto";
  const try2 = () => decode2APL(data);
  const tryDk = () => decodeIso28560(data, DANISH_FAMILY.has(model) ? model : "ISO 28560-3");
  const tryAsc = () => decodeAscii(data);
  const tryExtract = () => {
    // Tagging ExtractAscii on raw + block-reversed views
    return extractAscii(data) || extractAscii(reverseBlocks(data.subarray(0, Math.min(data.length, 64))));
  };

  if (model === "2APL" || model === "2APL_e") {
    return try2() || tryExtract() || { itemId: null, format: "binary" };
  }
  if (DANISH_FAMILY.has(model)) {
    return tryDk() || try2() || tryExtract() || { itemId: null, format: "binary" };
  }
  if (model === "ASCII") {
    return tryAsc() || tryExtract() || { itemId: null, format: "binary" };
  }

  // Auto — same order Tagging tries structured models, then ExtractAscii
  return try2() || tryDk() || tryAsc() || tryExtract() || { itemId: null, format: "binary" };
}

/** Tagging DMWrite uses 64 bytes for 2APL / library models. */
export const TAGGING_WRITE_BYTES = APL_BLOCKS * 4; // 64

function padToTaggingSize(buf, size = TAGGING_WRITE_BYTES) {
  const out = Buffer.alloc(size);
  if (buf?.length) buf.subarray(0, size).copy(out);
  return out;
}

/**
 * Builds the memory image for itemId.
 * Returns { data, blocks }.
 * Tagging DMWrite Bytes=64 for 2APL — always emit a full 64-byte image when updating HF tags.
 */
export function encodeItemId(itemId, { format = "2APL", current, country = "IN", library = "2CQR" } = {}) {
  if (typeof itemId !== "string" || !itemId.length) throw new Error("Item ID is required");
  if (![...itemId].every((c) => isPrintable(c.charCodeAt(0)))) throw new Error("Item ID must be plain ASCII (letters, digits, symbols)");

  const fmt = format === "2APL_e" ? "2APL" : format;
  const currentPad = current?.length ? padToTaggingSize(current, TAGGING_WRITE_BYTES) : null;

  if (fmt === "ascii" || fmt === "ASCII") {
    if (itemId.length > ASCII_MAX_LENGTH) throw new Error(`Item ID can be at most ${ASCII_MAX_LENGTH} characters`);
    // Tagging Card = plain NUL-terminated ASCII at the start of user memory.
    // Do not keep a previous 2APL image underneath — that confuses Card vs Book apps.
    const data = Buffer.alloc(TAGGING_WRITE_BYTES);
    data.write(itemId, 0, "ascii");
    return { data, blocks: data.length / 4 };
  }

  if (DANISH_FAMILY.has(fmt)) {
    if (itemId.length > 16) throw new Error("Item ID can be at most 16 characters (Danish / ISO 28560)");
    const data = currentPad ? Buffer.from(currentPad) : Buffer.alloc(TAGGING_WRITE_BYTES);
    data[0] = 0x11; // version 1, usage
    data[1] = 1;
    data[2] = 1;
    data.fill(0, 3, 19);
    data.write(itemId, 3, "ascii");
    return { data, blocks: data.length / 4 };
  }

  // Default 2APL — match Tagging DMWrite Bytes=64
  if (itemId.length > APL_ID_LENGTH) throw new Error(`Item ID can be at most ${APL_ID_LENGTH} characters (2APL)`);
  const existing = currentPad && decode2APL(currentPad);
  // Always work on a full 64-byte logical image (pad short OMNIKEY reads before reverse).
  const physicalBase = currentPad || Buffer.alloc(TAGGING_WRITE_BYTES);
  const s = existing
    ? reverseBlocks(physicalBase)
    : Buffer.alloc(TAGGING_WRITE_BYTES);
  if (!existing) {
    s[0] = 0x7b;
    s[1] = 0x00;
    s[2] = 0x01;
    s[23] = 0x7c;
    s.write(country.slice(0, 2), 26, "ascii");
    s.write(library.slice(0, 4), 28, "ascii");
  }
  s.fill(0, APL_ID_START, APL_ID_START + APL_ID_LENGTH);
  s.write(itemId, APL_ID_START, "ascii");
  const data = reverseBlocks(s);
  if (data.length !== TAGGING_WRITE_BYTES) {
    return { data: padToTaggingSize(data, TAGGING_WRITE_BYTES), blocks: TAGGING_WRITE_BYTES / 4 };
  }
  return { data, blocks: data.length / 4 };
}

/** Map a decoded on-card format to an encode format name. */
export function taggingWriteFormatFromDecoded(decoded, fallback = "2APL") {
  const f = String(decoded?.format || "");
  if (f === "2APL" || f === "2APL_e") return f === "2APL_e" ? "2APL_e" : "2APL";
  if (DANISH_FAMILY.has(f) || f.includes("ISO 28560") || f.includes("ISO28560")) {
    if (DANISH_FAMILY.has(f)) return f;
    return "ISO28560";
  }
  if (f === "ASCII") return "ASCII";
  return fallback;
}
