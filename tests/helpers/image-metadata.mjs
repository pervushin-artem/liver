// Скрытые данные в картинках: EXIF (модель телефона, место съёмки), XMP и IPTC (автор, программа, пути),
// текстовые блоки PNG, комментарии JPEG и GIF. Рисунку они не нужны, а на экране их не видно.
// Читается только строение файла: сами значения не разбираются и наружу не отдаются.
//
// hiddenData(содержимое) → виды найденного; null — формат незнакомый.

const ascii = (bytes, from, length) => bytes.toString("latin1", from, from + length);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HIDDEN = { tEXt: "текст PNG", zTXt: "текст PNG", iTXt: "текст PNG (в нём же XMP)", eXIf: "EXIF", tIME: "время правки PNG" };

function pngHidden(bytes) {
  const found = [];
  let at = PNG_SIGNATURE.length;
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = ascii(bytes, at + 4, 4);
    if (PNG_HIDDEN[type]) found.push(PNG_HIDDEN[type]);
    at += 12 + length;
    if (type === "IEND") break;
  }
  if (at !== bytes.length) found.push("данные после конца картинки");
  return found;
}

function jpegHidden(bytes) {
  const found = [];
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; } // заполнение между блоками
    if (marker === 0xda) break; // дальше — сама картинка
    const body = at + 4;
    if (marker === 0xfe) found.push("комментарий JPEG");
    else if (marker === 0xe1) found.push(ascii(bytes, body, 4) === "Exif" ? "EXIF" : "XMP");
    else if (marker === 0xed) found.push("IPTC");
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return found;
}

function webpHidden(bytes) {
  const found = [];
  for (let at = 12; at + 8 <= bytes.length;) {
    const type = ascii(bytes, at, 4);
    if (type === "EXIF") found.push("EXIF");
    if (type === "XMP ") found.push("XMP");
    const length = bytes.readUInt32LE(at + 4);
    at += 8 + length + (length % 2);
  }
  return found;
}

function gifHidden(bytes) {
  const found = [];
  const tableSize = (flags) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const skipBlocks = (from) => { let at = from; while (bytes[at]) at += bytes[at] + 1; return at + 1; };
  let at = 13 + tableSize(bytes[10]);
  while (at < bytes.length && bytes[at] !== 0x3b) {
    if (bytes[at] === 0x21) {
      if (bytes[at + 1] === 0xfe) found.push("комментарий GIF");
      if (bytes[at + 1] === 0xff && ascii(bytes, at + 3, 8) === "XMP Data") found.push("XMP");
      at = skipBlocks(at + 2);
    } else at = skipBlocks(at + 10 + tableSize(bytes[at + 9]) + 1);
  }
  return found;
}

function icoHidden(bytes) {
  const found = [];
  for (let i = 0; i < bytes.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const from = bytes.readUInt32LE(entry + 12);
    const image = bytes.subarray(from, from + bytes.readUInt32LE(entry + 8));
    if (image.subarray(0, 8).equals(PNG_SIGNATURE)) found.push(...pngHidden(image)); // иначе точки без заголовков
  }
  return found;
}

const FORMATS = [
  [(b) => b.subarray(0, 8).equals(PNG_SIGNATURE), pngHidden],
  [(b) => b[0] === 0xff && b[1] === 0xd8, jpegHidden],
  [(b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP", webpHidden],
  [(b) => /^GIF8[79]a$/.test(ascii(b, 0, 6)), gifHidden],
  [(b) => b.length > 6 && b.readUInt32LE(0) === 0x00010000, icoHidden],
];

export function hiddenData(bytes) {
  const format = FORMATS.find(([is]) => is(bytes));
  return format ? [...new Set(format[1](bytes))] : null;
}
