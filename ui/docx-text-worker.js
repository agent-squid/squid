const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;

async function checkArchiveSize(buffer) {
  const zip = new DataView(buffer);
  // Find the end of the central directory, allowing for the optional ZIP comment.
  const first = Math.max(0, zip.byteLength - 22 - 65535);
  let end = zip.byteLength - 22;
  for (; end >= first; end--) {
    if (zip.getUint32(end, true) === 0x06054b50) break;
  }
  if (end < first || end + 22 + zip.getUint16(end + 20, true) !== zip.byteLength) {
    throw new Error('Invalid ZIP directory');
  }

  const count = zip.getUint16(end + 10, true);
  const directorySize = zip.getUint32(end + 12, true);
  let offset = zip.getUint32(end + 16, true);
  if (count === 0xffff || offset + directorySize !== end ||
      zip.getUint32(end + 4, true) !== 0 || zip.getUint16(end + 8, true) !== count) {
    throw new Error('Unsupported ZIP directory');
  }

  const directoryStart = offset;
  const entries = [];
  let declaredBytes = 0;
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > end || zip.getUint32(offset, true) !== 0x02014b50) {
      throw new Error('Invalid ZIP entry');
    }
    const size = zip.getUint32(offset + 24, true);
    declaredBytes += size;
    if (declaredBytes > MAX_EXPANDED_BYTES) return false;

    const method = zip.getUint16(offset + 10, true);
    const compressedSize = zip.getUint32(offset + 20, true);
    const header = zip.getUint32(offset + 42, true);
    if (header + 30 > directoryStart || zip.getUint32(header, true) !== 0x04034b50) {
      throw new Error('Invalid ZIP local header');
    }
    const start = header + 30 + zip.getUint16(header + 26, true) + zip.getUint16(header + 28, true);
    if (start + compressedSize > directoryStart || (method !== 0 && method !== 8)) {
      throw new Error('Unsupported ZIP entry');
    }
    entries.push({ header, start, compressedSize, size, method });
    offset += 46 + zip.getUint16(offset + 28, true) +
      zip.getUint16(offset + 30, true) + zip.getUint16(offset + 32, true);
  }
  if (offset !== end) throw new Error('Invalid ZIP directory size');

  entries.sort((a, b) => a.header - b.header);
  let previousEnd = 0;
  let expandedBytes = 0;
  for (const { header, start, compressedSize, size, method } of entries) {
    if (header < previousEnd) throw new Error('Overlapping ZIP entries');
    previousEnd = start + compressedSize;
    let actualSize = compressedSize;
    if (method === 8) {
      actualSize = 0;
      const compressed = new Blob([new Uint8Array(buffer, start, compressedSize)]);
      const reader = compressed.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          actualSize += chunk.value.byteLength;
          if (expandedBytes + actualSize > MAX_EXPANDED_BYTES) return false;
          if (actualSize > size) throw new Error('Invalid expanded ZIP size');
        }
      } finally {
        await reader.cancel();
      }
    }
    if (actualSize !== size) throw new Error('Invalid expanded ZIP size');
    expandedBytes += actualSize;
  }
  return true;
}

self.onmessage = async ({ data: arrayBuffer }) => {
  try {
    if (!await checkArchiveSize(arrayBuffer)) {
      self.postMessage({ tooLarge: true });
      return;
    }
    importScripts('/vendor/mammoth.browser.min.js');
    const { value } = await self.mammoth.extractRawText({ arrayBuffer });
    self.postMessage({ value });
  } catch {
    self.postMessage({});
  }
};
