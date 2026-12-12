import { crc32, deflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FRAME_WIDTH = 320;
const FRAME_HEIGHT = 240;
const BYTES_PER_PIXEL = 3;
const MAX_FRAME_BYTES = 1048576;

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, checksum]);
}

function headerChunk() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(FRAME_WIDTH, 0);
  header.writeUInt32BE(FRAME_HEIGHT, 4);
  header[8] = 8;
  header[9] = 2;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return pngChunk('IHDR', header);
}

function drawScanlines(frameNumber, random) {
  const rowBytes = 1 + FRAME_WIDTH * BYTES_PER_PIXEL;
  const pixels = Buffer.alloc(rowBytes * FRAME_HEIGHT);
  const sunX = (frameNumber * 37) % FRAME_WIDTH;
  const sunY = 40 + ((frameNumber * 13) % 80);
  for (let y = 0; y < FRAME_HEIGHT; y += 1) {
    const rowStart = y * rowBytes;
    pixels[rowStart] = 0;
    for (let x = 0; x < FRAME_WIDTH; x += 1) {
      const offset = rowStart + 1 + x * BYTES_PER_PIXEL;
      const distanceToSun = Math.hypot(x - sunX, y - sunY);
      const glow = Math.max(0, 255 - distanceToSun * 4);
      const noise = Math.floor(random() * 24);
      const isGround = y > FRAME_HEIGHT * 0.7;
      pixels[offset] = Math.min(255, (isGround ? 40 : 90) + glow + noise);
      pixels[offset + 1] = Math.min(255, (isGround ? 110 : 140) + glow * 0.8 + noise);
      pixels[offset + 2] = Math.min(255, (isGround ? 50 : 200) + glow * 0.3 + noise);
    }
  }
  return pixels;
}

export function renderCameraFrame(frameNumber, random = Math.random) {
  const png = Buffer.concat([
    PNG_SIGNATURE,
    headerChunk(),
    pngChunk('IDAT', deflateSync(drawScanlines(frameNumber, random))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  if (png.length > MAX_FRAME_BYTES) {
    throw new Error(`camera frame is ${png.length} bytes, above the ${MAX_FRAME_BYTES} byte limit`);
  }
  return png;
}
