// Body detection + alignment. Runs entirely on the device: the detection
// library and model are downloaded once (then cached), photos never leave the phone.

const VER = '1.4.0';
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}`;
const MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';

// Each photo stores where the torso is: c = torso centre and T = shoulder-to-hip
// length, both in that photo's pixels. Photos are lined up by matching these to
// a reference photo (the Before photo in Compare, the first one in Timelapse).

export function defaultBody(w, h) {
  return { c: { x: w / 2, y: h / 2 }, T: h * 0.3 };
}

export function bodyFromPoints(sm, hm) {
  const T = Math.hypot(sm.x - hm.x, sm.y - hm.y);
  if (!(T > 4)) return null;
  return { c: { x: (sm.x + hm.x) / 2, y: (sm.y + hm.y) / 2 }, T };
}

// Converts the old fixed-template alignment ({w,l,t} in a 3:4 frame) to c/T.
export function bodyFromLegacy(a, w, h) {
  const hf = a.w * (h / w) * 0.75;
  return { c: { x: ((0.5 - a.l) / a.w) * w, y: ((0.43 - a.t) / hf) * h }, T: (0.27 / hf) * h };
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

// source: canvas or image element. Returns { body, pose } or null if no body found.
export async function autoAlign(source, w, h) {
  const lm = await getLandmarker();
  const res = lm.detect(source);
  const p = res && res.landmarks && res.landmarks[0];
  if (!p) return null;
  const P = (i) => ({ x: p[i].x * w, y: p[i].y * h });
  const sm = mid(P(11), P(12)), hm = mid(P(23), P(24));
  const body = bodyFromPoints(sm, hm);
  if (!body) return null;
  return { body, pose: guessPose(P, sm, dist(sm, hm)) };
}
