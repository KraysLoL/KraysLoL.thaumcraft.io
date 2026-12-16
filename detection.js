// Ultralytics YOLOv8 exports [batch, xywh + class probabilities, boxes].
export function decodeCandidates({ data, dims }, classes) {
  const [batch, channels, count] = dims ?? [];
  if (batch !== 1 || channels !== classes + 4 || !Number.isInteger(count) ||
      count < 0 || data.length !== channels * count) {
    throw new Error("Выход модели не соответствует списку классов");
  }
  const candidates = [];
  for (let i = 0; i < count; i++) {
    let score = -Infinity, cls = -1;
    for (let c = 0; c < classes; c++) {
      const probability = data[(c + 4) * count + i];
      if (Number.isFinite(probability) && probability > score) {
        score = probability;
        cls = c;
      }
    }
    if (cls < 0 || !(score > 0)) continue;
    const w = data[2 * count + i], h = data[3 * count + i];
    const cx = data[i], cy = data[count + i];
    if (![cx, cy, w, h, score].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    candidates.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, cls });
  }
  // Sorting once means threshold changes only filter and run NMS.
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

export function decodeBoxes(output, classes, threshold) {
  return decodeCandidates(output, classes).filter(box => box.score >= threshold);
}

export const INPUT = 640;
export const IOU = 0.45;
export const MAX_DETECTIONS = 300;
export const PREVIEW_MAX_SIDE = 2048;
export const PREVIEW_MAX_PIXELS = 4_000_000;
export const MODEL_INFO = Object.freeze({
  name: "field_object_detection.onnx",
  version: "yolov8-ultralytics-8.2.0-2024-08-28",
  inputSize: INPUT,
  // ONNX metadata records imgsz=[640,640], task=detect, batch=1, stride=32.
  // Letterbox fill colour is not recorded in metadata, so the existing black
  // fill is intentionally preserved until it can be verified on real data.
  preprocessing: Object.freeze({ layout: "letterbox", fill: "#000000", channels: "RGB", scale: "1/255", mean: "none" }),
});
export const RECOGNITION_CONFIG = Object.freeze({ iouThreshold: IOU, maxDetections: MAX_DETECTIONS });

let ortSession;
let classNames;
let initPromise;
let scriptPromise;
let inputCanvas, inputContext;

function loadOrtScript() {
  if (window.ort) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/ort.min.js";
    script.crossOrigin = "anonymous";
    script.integrity = "sha384-61k9ikq77C7O/r49eqY0GLZKj5nlqD2OZ2g4Q3sk/wFuPY67SrKsqC2qMc1uuz4N";
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      scriptPromise = null;
      reject(new Error("Не удалось загрузить ONNX Runtime. Проверьте доступ к cdn.jsdelivr.net."));
    };
    document.head.append(script);
  });
  return scriptPromise;
}

async function createSession(recogLog) {
  recogLog("Загрузка модели…");
  await loadOrtScript();
  const resp = await fetch(new URL("./models/models/field_class_names.txt", import.meta.url));
  if (!resp.ok) throw new Error("Список классов недоступен: " + resp.status);
  const names = (await resp.text()).trim().split(/\r?\n/);
  window.ort.env.wasm.proxy = true;
  const session = await window.ort.InferenceSession.create(
    new URL("./models/models/field_object_detection.onnx", import.meta.url).href
  );
  classNames = names;
  ortSession = session;
  recogLog("YOLO готова");
}

export function initYOLO(recogLog = () => {}) {
  if (ortSession) return Promise.resolve();
  if (!initPromise) {
    initPromise = createSession(recogLog).catch(error => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

export function getClassNames() {
  return classNames ? [...classNames] : [];
}

export function computeLetterbox(imageWidth, imageHeight, size = INPUT) {
  const scale = Math.min(size / imageWidth, size / imageHeight);
  const width = imageWidth * scale, height = imageHeight * scale;
  return { scale, width, height, dx: (size - width) / 2, dy: (size - height) / 2 };
}

function preprocess(img) {
  if (!inputCanvas) {
    inputCanvas = document.createElement("canvas");
    inputCanvas.width = INPUT;
    inputCanvas.height = INPUT;
    inputContext = inputCanvas.getContext("2d", { willReadFrequently: true });
  }
  inputContext.fillStyle = "black";
  inputContext.fillRect(0, 0, INPUT, INPUT);
  const { scale, width: w, height: h, dx, dy } = computeLetterbox(img.width, img.height);
  inputContext.drawImage(img, dx, dy, w, h);

  const pixels = inputContext.getImageData(0, 0, INPUT, INPUT).data;
  const size = INPUT * INPUT;
  const data = new Float32Array(3 * size);
  for (let i = 0; i < size; i++) {
    data[i] = pixels[i * 4] / 255;
    data[size + i] = pixels[i * 4 + 1] / 255;
    data[2 * size + i] = pixels[i * 4 + 2] / 255;
  }
  return { tensor: new window.ort.Tensor("float32", data, [1, 3, INPUT, INPUT]), scale, dx, dy };
}

export async function infer(img) {
  if (!ortSession) throw new Error("Модель распознавания не инициализирована");
  if (!(img.width > 0 && img.height > 0)) throw new Error("Изображение имеет нулевой размер");
  const { tensor, ...prep } = preprocess(img);
  const result = await ortSession.run({ images: tensor });
  const output = result.output0;
  const dims = Array.from(output.dims);
  const candidates = decodeCandidates(output, classNames.length);
  return { img, prep, dims, candidates };
}

function passesNms(detections) {
  const final = [];
  for (const detection of detections) {
    if (!final.some(kept => kept.cls === detection.cls && iou(kept, detection) > IOU)) final.push(detection);
    if (final.length >= MAX_DETECTIONS) break;
  }
  return final;
}

export function selectBoxes(candidates, threshold) {
  const limit = Number.isFinite(threshold) ? threshold : 0;
  const sorted = candidates.length && candidates.every((c, i) => i === 0 || candidates[i - 1].score >= c.score)
    ? candidates : [...candidates].sort((a, b) => b.score - a.score);
  return passesNms(sorted.filter(box => box.score >= limit));
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union <= 0 ? 0 : inter / union;
}

// Convert model boxes (letterboxed 640 space) into clipped image-pixel boxes.
export function boxesToImage(result, boxes) {
  const { img, prep } = result;
  const items = [];
  for (const d of boxes) {
    if (![d.x, d.y, d.w, d.h, d.score].every(Number.isFinite) || !(d.w > 0 && d.h > 0)) continue;
    if (!Number.isInteger(d.cls) || d.cls < 0 || d.cls >= classNames.length) continue;
    const x = (d.x - prep.dx) / prep.scale, y = (d.y - prep.dy) / prep.scale;
    const w = d.w / prep.scale, h = d.h / prep.scale;
    const cx = x + w / 2, cy = y + h / 2;
    if (![cx, cy, w, h].every(Number.isFinite)) continue;
    if (cx < 0 || cy < 0 || cx > img.width || cy > img.height) continue;
    const x1 = Math.max(0, x), y1 = Math.max(0, y);
    const x2 = Math.min(img.width, x + w), y2 = Math.min(img.height, y + h);
    if (x2 - x1 < 1 || y2 - y1 < 1) continue;
    const box = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    items.push({
      cls: d.cls, name: classNames[d.cls], score: d.score, box,
      center: { x: box.x + box.w / 2, y: box.y + box.h / 2 },
      clipped: x1 !== x || y1 !== y || x2 !== x + w || y2 !== y + h,
    });
  }
  return items;
}

export function preparePreview(result, baseCanvas, overlayCanvas) {
  const { img } = result;
  const scale = Math.min(
    1,
    PREVIEW_MAX_SIDE / Math.max(img.width, img.height),
    Math.sqrt(PREVIEW_MAX_PIXELS / (img.width * img.height))
  );
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));
  if (baseCanvas.width !== width || baseCanvas.height !== height ||
      baseCanvas._renderedSource !== result) {
    baseCanvas.width = width;
    baseCanvas.height = height;
    baseCanvas.getContext("2d").drawImage(img, 0, 0, width, height);
    baseCanvas._renderedSource = result;
  }
  if (overlayCanvas.width !== width || overlayCanvas.height !== height) {
    overlayCanvas.width = width;
    overlayCanvas.height = height;
  }
  result.preview = { width, height, scale };
  return result.preview;
}

function drawImageBox(context, box, scale, color = "#ffaa00") {
  context.strokeStyle = color;
  context.lineWidth = 2;
  context.strokeRect(box.x * scale, box.y * scale, box.w * scale, box.h * scale);
}

export function drawRecognition(result, overlayCanvas, threshold) {
  const context = overlayCanvas.getContext("2d");
  const preview = result.preview ?? { scale: 1, width: overlayCanvas.width, height: overlayCanvas.height };
  context.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  const boxes = selectBoxes(result.candidates, threshold);
  const items = boxesToImage(result, boxes);
  context.font = "14px monospace";
  context.textBaseline = "alphabetic";
  for (const item of items) {
    drawImageBox(context, item.box, preview.scale);
    context.fillStyle = "#ffcc00";
    const label = `${item.name} ${(item.score * 100).toFixed(1)}%`;
    context.fillText(label, item.box.x * preview.scale, Math.max(12, item.box.y * preview.scale - 4));
  }
  const cells = items.filter(item => item.name !== "script").map(item => ({
    x: item.center.x, y: item.center.y, w: item.box.w, h: item.box.h,
    cls: item.name, score: item.score,
  }));
  return { cells, detections: items, boxes, count: items.length, threshold };
}
