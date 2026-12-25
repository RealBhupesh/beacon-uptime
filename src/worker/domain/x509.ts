interface DerElement {
  tag: number;
  start: number;
  end: number;
}

function readElement(bytes: Uint8Array, offset: number): DerElement {
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const size = length & 0x7f;
    if (size === 0 || size > 4) throw new Error("Unsupported certificate encoding");
    length = 0;
    for (let index = 0; index < size; index += 1) length = length * 256 + bytes[start + index];
    start += size;
  }
  const end = start + length;
  if (!Number.isFinite(end) || end > bytes.length) throw new Error("Truncated certificate");
  return { tag, start, end };
}

function parseTime(bytes: Uint8Array, element: DerElement): Date {
  const text = new TextDecoder().decode(bytes.subarray(element.start, element.end));
  const match = text.match(/^(\d{2}|\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
  if (!match || ![0x17, 0x18].includes(element.tag)) throw new Error("Unsupported certificate date");
  let year = Number(match[1]);
  // RFC 5280: two-digit UTCTime years below 50 are 20xx.
  if (match[1].length === 2) year += year < 50 ? 2000 : 1900;
  const [month, day, hour, minute, second] = match.slice(2).map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}

/** Extracts notAfter from a DER-encoded X.509 certificate. */
export function certificateExpiry(der: Uint8Array): Date {
  const certificate = readElement(der, 0);
  const tbs = readElement(der, certificate.start);
  let cursor = tbs.start;
  const next = () => {
    const element = readElement(der, cursor);
    cursor = element.end;
    return element;
  };
  let element = next();
  if (element.tag === 0xa0) element = next(); // explicit version, then serialNumber
  next(); // signature algorithm
  next(); // issuer
  const validity = next();
  if (element.tag !== 0x02 || validity.tag !== 0x30) throw new Error("Malformed certificate");
  const notBefore = readElement(der, validity.start);
  return parseTime(der, readElement(der, notBefore.end));
}
