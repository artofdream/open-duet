const formats = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const avatarAccept = formats.join(",");
const maxBytes = 512 * 1024;
const presets = [[512, 0.88], [448, 0.82], [384, 0.76], [320, 0.70]] as const;

async function squareWebp(image: CanvasImageSource, width: number, height: number, size: number, quality: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Photo processing is unavailable.");
  const side = Math.min(width, height);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, size, size);
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(
    blob => blob?.type === "image/webp" ? resolve(blob) : reject(new Error("Could not encode this photo.")),
    "image/webp", quality,
  ));
}

// WebP animation uses RIFF chunks. Each frame contains its own encoded image chunks.
function littleEndian(value: number, bytes: number) {
  return Uint8Array.from({ length: bytes }, (_, index) => (value >>> (8 * index)) & 255);
}

function chunk(tag: string, payload: Blob) {
  return new Blob([tag, littleEndian(payload.size, 4), payload, new Uint8Array(payload.size % 2)]);
}

async function animatedWebp(decoder: ImageDecoder, count: number, size: number, quality: number) {
  const extent = littleEndian(size - 1, 3);
  const chunks = [
    chunk("VP8X", new Blob([new Uint8Array([0x12, 0, 0, 0]), extent, extent])),
    chunk("ANIM", new Blob([new Uint8Array(6)])),
  ];
  let length = 12 + chunks[0].size + chunks[1].size;
  for (let frameIndex = 0; frameIndex < count; frameIndex++) {
    const { image } = await decoder.decode({ frameIndex });
    try {
      const encoded = await squareWebp(image, image.displayWidth, image.displayHeight, size, quality);
      const buffer = await encoded.arrayBuffer();
      const view = new DataView(buffer);
      const parts: BlobPart[] = [new Uint8Array(6), extent, extent,
        littleEndian(Math.round((image.duration ?? 0) / 1000), 3), new Uint8Array([2])];
      for (let offset = 12; offset + 8 <= buffer.byteLength;) {
        const tag = String.fromCharCode(...new Uint8Array(buffer, offset, 4));
        const bytes = view.getUint32(offset + 4, true);
        const end = offset + 8 + bytes + bytes % 2;
        if (["ALPH", "VP8 ", "VP8L"].includes(tag)) parts.push(encoded.slice(offset, end));
        offset = end;
      }
      const frame = chunk("ANMF", new Blob(parts));
      length += frame.size;
      if (length > maxBytes) return null;
      chunks.push(frame);
    } finally {
      image.close();
    }
  }
  return new Blob(["RIFF", littleEndian(length - 8, 4), "WEBP", ...chunks], { type: "image/webp" });
}

async function compress(file: File) {
  let decoder: ImageDecoder | undefined;
  let bitmap: ImageBitmap | undefined;
  try {
    if (typeof ImageDecoder !== "undefined" && ["image/gif", "image/webp"].includes(file.type)
        && await ImageDecoder.isTypeSupported(file.type)) {
      decoder = new ImageDecoder({ data: await file.arrayBuffer(), type: file.type });
      await decoder.tracks.ready;
    }
    const frames = decoder?.tracks.selectedTrack?.frameCount ?? 1;
    if (frames <= 1) bitmap = await createImageBitmap(file);
    for (const [size, quality] of presets) {
      const output = bitmap
        ? await squareWebp(bitmap, bitmap.width, bitmap.height, size, quality)
        : await animatedWebp(decoder!, frames, size, quality);
      if (output && output.size <= maxBytes) return output;
    }
  } finally {
    bitmap?.close();
    decoder?.close();
  }
  throw new Error("This photo is still too large after resizing. Choose a smaller photo.");
}

export async function prepareAvatar(file: File): Promise<string> {
  if (!formats.includes(file.type)) throw new Error("Choose a JPEG, PNG, WebP, or GIF photo.");
  if (file.size > 10 * 1024 * 1024) throw new Error("Choose a photo of 10 MiB or less.");
  const blob = await compress(file);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read the resized photo."));
    reader.readAsDataURL(blob);
  });
}
