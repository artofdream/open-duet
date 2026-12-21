// How a gesture is drawn on the picture, live and in the file that is sent. The trail is red where it started and turns
// amber toward where it was let go (the backend's description of the picture says so), a ring marks where it ended or
// where a click landed, and a white outline under both keeps them visible on any colour (a blue mark on a blue button
// vanished in the first check).
import { POINT } from "./point.ts";

export type Pixel = [number, number];

const START: readonly [number, number, number] = [229, 50, 45];
const END: readonly [number, number, number] = [235, 170, 45];
const HALO = "rgba(255,255,255,0.9)";

/** The colour a trail has `fraction` (0 to 1) of the way along. */
export function trailColor(fraction: number): string {
  const f = Math.min(1, Math.max(0, fraction));
  const channel = (i: number) => Math.round(START[i] + (END[i] - START[i]) * f);
  return `rgb(${channel(0)},${channel(1)},${channel(2)})`;
}

/** Line thickness and ring size for a picture `width` pixels wide: 1x at the 1600 px maximum, never thinner than 3. */
export function strokeFor(width: number): { line: number; ring: number } {
  const scale = Math.max(0.5, width / POINT.maxFrameWidth);
  return { line: Math.max(3, Math.round(4 * scale)), ring: Math.max(10, Math.round(16 * scale)) };
}

type Context = Pick<
  CanvasRenderingContext2D,
  "save" | "restore" | "beginPath" | "moveTo" | "lineTo" | "stroke" | "arc" | "fill" | "lineCap" | "lineJoin" | "lineWidth" | "strokeStyle" | "fillStyle"
>;

function ring(ctx: Context, at: Pixel, radius: number, line: number, color: string): void {
  ctx.beginPath();
  ctx.arc(at[0], at[1], radius, 0, Math.PI * 2);
  ctx.lineWidth = line + 4;
  ctx.strokeStyle = HALO;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(at[0], at[1], radius, 0, Math.PI * 2);
  ctx.lineWidth = line;
  ctx.strokeStyle = color;
  ctx.stroke();
}

/** Draws one gesture over a picture `width` pixels wide: a ring at a click, or a trail with a ring at its end. */
export function paintGesture(ctx: Context, what: "spot" | "trail", points: readonly Pixel[], width: number): void {
  if (points.length === 0) return;
  const { line, ring: radius } = strokeFor(width);
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const last = points[points.length - 1];
  if (what === "trail" && points.length > 1) {
    // The outline first, as one stroke under every segment.
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (const point of points.slice(1)) ctx.lineTo(point[0], point[1]);
    ctx.lineWidth = line + 5;
    ctx.strokeStyle = HALO;
    ctx.stroke();
    for (let i = 1; i < points.length; i += 1) {
      ctx.beginPath();
      ctx.moveTo(points[i - 1][0], points[i - 1][1]);
      ctx.lineTo(points[i][0], points[i][1]);
      ctx.lineWidth = line;
      ctx.strokeStyle = trailColor(i / (points.length - 1));
      ctx.stroke();
    }
    ring(ctx, last, radius, line, trailColor(1));
  } else {
    ring(ctx, last, radius, line, trailColor(0));
    ctx.beginPath();
    ctx.arc(last[0], last[1], Math.max(2, line / 2), 0, Math.PI * 2);
    ctx.fillStyle = trailColor(0);
    ctx.fill();
  }
  ctx.restore();
}

/** The picture to send: the frame with the gesture drawn on it, as a JPEG. */
export function renderPicture(
  frame: CanvasImageSource,
  size: { width: number; height: number },
  what: "spot" | "trail",
  points: readonly Pixel[],
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.reject(new Error("The picture could not be made."));
  ctx.drawImage(frame, 0, 0, size.width, size.height);
  paintGesture(ctx, what, points, size.width);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture could not be made."))), "image/jpeg", POINT.jpegQuality);
  });
}
