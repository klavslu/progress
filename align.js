// Body detection + alignment. Runs entirely on the device: the detection
// library and model are downloaded once (then cached), photos never leave the phone.

const VER = '1.4.0';
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}`;
const MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';

// Every photo is shown inside a 3:4 frame. Its placement is stored as
// { w, l, t }: image width and left offset as fractions of frame width,
// top offset as a fraction of frame height.
export const FRAME = 3 / 4;
const TORSO = 0.27; // shoulder-to-hip distance, as a share of frame height
const CY = 0.43;    // vertical position of the torso centre in the frame

export function defaultAlign(w, h) {
  const aspect = w / h;
  if (aspect <= FRAME) {
    const fw = aspect / FRAME;
    return { w: fw, l: (1 - fw) / 2, t: 0 };
  }
  const fh = (h / w) * FRAME;
  return { w: 1, l: 0, t: (1 - fh) / 2 };
}

// sm = shoulder midpoint, hm = hip midpoint, in image pixels.
export function computeAlign(sm, hm, w, h) {
  const T = Math.hypot(sm.x - hm.x, sm.y - hm.y);
  if (!(T > 4)) return null;
  const cx = (sm.x + hm.x) / 2, cy = (sm.y + hm.y) / 2;
  const k = (TORSO / FRAME) / T; // frame-width units per pixel
  return { w: w * k, l: 0.5 - cx * k, t: CY - cy * k * FRAME };
}

let landmarkerP = null;
function getLandmarker() {
  if (!landmarkerP) {
    landmarkerP = (async () => {
      const { FilesetResolver, PoseLandmarker } = await import(`${CDN}/vision_bundle.mjs`);
      const files = await FilesetResolver.forVisionTasks(`${CDN}/wasm`);
      return PoseLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: MODEL, delegate: 'CPU' },
        runningMode: 'IMAGE',
        numPoses: 1,
      });
    })();
    landmarkerP.catch(() => { landmarkerP = null; });
  }
  return landmarkerP;
}

export function preload() { getLandmarker().catch(() => {}); }

const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function guessPose(P, sm, T) {
  const ls = P(11), rs = P(12), le = P(13), re = P(14), lw = P(15), rw = P(16);
  const sw = Math.abs(ls.x - rs.x);
  if (sw / T < 0.45) return 'side';
  const wristY = (lw.y + rw.y) / 2;
  const elbowW = Math.abs(le.x - re.x);
  if (wristY < sm.y + 0.25 * T || elbowW > sw * 1.35) return 'flexed';
  return 'front';
}

// source: canvas or image element. Returns { align, pose } or null if no body found.
export async function autoAlign(source, w, h) {
  const lm = await getLandmarker();
  const res = lm.detect(source);
  const p = res && res.landmarks && res.landmarks[0];
  if (!p) return null;
  const P = (i) => ({ x: p[i].x * w, y: p[i].y * h });
  const sm = mid(P(11), P(12)), hm = mid(P(23), P(24));
  const align = computeAlign(sm, hm, w, h);
  if (!align) return null;
  return { align, pose: guessPose(P, sm, dist(sm, hm)) };
}
