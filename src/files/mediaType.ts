// file-type reports video/webm even for audio-only recordings. Look for WebM
// track codec IDs in the header when the caller has no reliable MIME type.
export function isAudioOnlyWebm(bytes: Uint8Array): boolean {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 64 * 1024));
  return (header.includes("A_OPUS") || header.includes("A_VORBIS"))
    && !header.includes("V_VP8") && !header.includes("V_VP9") && !header.includes("V_AV1");
}

// A recorder may place moov before or after the media data. Skip the payload
// by box length so track detection never depends on bytes inside a sample.
export function isAudioOnlyMp4(bytes: Buffer): boolean {
  const path = ["moov", "trak", "mdia", "hdlr"];
  let audio = false;
  function visit(start: number, end: number, depth: number): boolean {
    for (let offset = start; offset < end;) {
      if (end - offset < 8) return false;
      const length = bytes.readUInt32BE(offset);
      const header = length === 1 ? 16 : 8;
      if (end - offset < header) return false;
      const size = length === 1 ? Number(bytes.readBigUInt64BE(offset + 8)) : length || end - offset;
      if (size < header || size > end - offset) return false;
      if (bytes.toString("latin1", offset + 4, offset + 8) === path[depth]) {
        if (depth === path.length - 1) {
          // The handler type follows version/flags and pre_defined.
          if (size < header + 12 || bytes.toString("latin1", offset + header + 8, offset + header + 12) !== "soun") return false;
          audio = true;
        } else if (!visit(offset + header, offset + size, depth + 1)) return false;
      }
      offset += size;
    }
    return true;
  }
  return visit(0, bytes.length, 0) && audio;
}

export function isVideoFile(name: string, mime?: string | null, bytes?: Uint8Array): boolean {
  const mediaType = mime?.toLowerCase().trim();
  if (mediaType?.startsWith("audio/")) return false;
  if (bytes && /\.webm$/i.test(name) && isAudioOnlyWebm(bytes)) return false;
  return Boolean(mediaType?.startsWith("video/") || /\.(mp4|m4v|mov|mkv|avi|webm|mpeg|mpg|3gp)$/i.test(name));
}

export function imageMediaTypeFromName(name: string): "image/jpeg" | "image/png" | "image/webp" | undefined {
  if (/\.jpe?g$/i.test(name)) return "image/jpeg";
  if (/\.png$/i.test(name)) return "image/png";
  if (/\.webp$/i.test(name)) return "image/webp";
  return undefined;
}

export function detectImageMediaType(bytes: Buffer): "image/png" | "image/jpeg" | "image/webp" | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return undefined;
}
