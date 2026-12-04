// A reader for the protobuf wire format, enough to pick numbered fields out of
// a message without its schema. Nested messages are only decoded when asked for,
// so the rest of a record (prompts, replies, file contents) is stepped over.
const decoder = new TextDecoder('utf-8', { fatal: true });

function reader(bytes) {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      if (at >= bytes.length) throw new Error('Truncated protobuf.');
      const byte = bytes[at++];
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) return value;
    }
    throw new Error('Invalid protobuf number.');
  };
  const take = length => {
    if (!Number.isSafeInteger(length) || at + length > bytes.length) throw new Error('Truncated protobuf.');
    at += length;
    return bytes.subarray(at - length, at);
  };
  return { varint, take, more: () => at < bytes.length };
}

export function decode(bytes) {
  const fields = [];
  const { varint, take, more } = reader(bytes);
  while (more()) {
    const tag = varint();
    const number = Math.floor(tag / 8);
    if (number < 1) throw new Error('Invalid protobuf field.');
    const wire = tag % 8;
    if (wire === 0) fields.push({ number, value: varint() });
    else if (wire === 1) take(8);
    else if (wire === 2) fields.push({ number, bytes: take(varint()) });
    else if (wire === 5) take(4);
    else throw new Error('Unsupported protobuf field.');
  }
  return fields;
}

// A scalar written twice keeps its last value; a message keeps its first.
export const number = (fields, wanted) => fields.findLast(field => field.number === wanted && field.value !== undefined)?.value;
export const message = (fields, wanted) => fields.find(field => field.number === wanted && field.bytes)?.bytes;
export const messages = (fields, wanted) => fields.filter(field => field.number === wanted && field.bytes).map(field => field.bytes);

// Short labels only: identifiers and model names, never a body of text.
export function text(fields, wanted) {
  const bytes = fields.findLast(field => field.number === wanted && field.bytes)?.bytes;
  if (!bytes || bytes.length > 200) return undefined;
  try { return decoder.decode(bytes).trim() || undefined; }
  catch { return undefined; }
}

// Repeated numbers arrive either one per field or packed into a single field.
export function numbers(fields, wanted) {
  const values = [];
  for (const field of fields) {
    if (field.number !== wanted) continue;
    if (field.value !== undefined) { values.push(field.value); continue; }
    try {
      const { varint, more } = reader(field.bytes);
      while (more()) values.push(varint());
    } catch { /* not a packed list */ }
  }
  return values.filter(Number.isSafeInteger);
}
