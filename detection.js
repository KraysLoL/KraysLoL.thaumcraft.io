// Ultralytics YOLOv8 exports [batch, xywh + class probabilities, boxes].
export function decodeBoxes({ data, dims }, classes, threshold) {
  const [batch, channels, count] = dims;
  if (batch !== 1 || channels !== classes + 4 || data.length !== channels * count)
    throw new Error("Выход модели не соответствует списку классов");

  const boxes = [];
  for (let i = 0; i < count; i++) {
    let score = 0, cls = -1;
    for (let c = 0; c < classes; c++) {
      const probability = data[(c + 4) * count + i];
      if (probability > score) {
        score = probability;
        cls = c;
      }
    }
    if (cls < 0 || score < threshold) continue;
    const w = data[2 * count + i], h = data[3 * count + i];
    boxes.push({ x: data[i] - w / 2, y: data[count + i] - h / 2, w, h, score, cls });
  }
  return boxes;
}

const INPUT = 640;
const IOU = 0.45;
const MAX_DETECTIONS = 300;
let ortSession;
let classNames;

function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);

  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union <= 0 ? 0 : inter / union;
}

export async function initYOLO(recogLog) {
  if (ortSession) return;
  recogLog("Загрузка модели…");
  if (!window.ort) {
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.1/dist/ort.min.js";
      script.crossOrigin = "anonymous";
      script.integrity = "sha384-61k9ikq77C7O/r49eqY0GLZKj5nlqD2OZ2g4Q3sk/wFuPY67SrKsqC2qMc1uuz4N";
      script.onload = resolve;
      script.onerror = () => reject(new Error("Не удалось загрузить ONNX Runtime. Проверьте доступ к cdn.jsdelivr.net."));
      document.head.append(script);
    });
  }
  const resp = await fetch(new URL("./models/models/field_class_names.txt", import.meta.url));
  if (!resp.ok) throw new Error("Список классов недоступен: " + resp.status);
  classNames = (await resp.text()).trim().split(/\r?\n/);
  window.ort.env.wasm.proxy = true;
  ortSession = await window.ort.InferenceSession.create(new URL("./models/models/field_object_detection.onnx", import.meta.url).href);
  recogLog("YOLO готова");
}

function preprocess(img) {
  const c = document.createElement("canvas");
  c.width = INPUT;
  c.height = INPUT;

  const cx = c.getContext("2d");
  cx.fillStyle = "black";
  cx.fillRect(0, 0, INPUT, INPUT);

  const scale = Math.min(INPUT / img.width, INPUT / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  const dx = (INPUT - w) / 2;
  const dy = (INPUT - h) / 2;

  cx.drawImage(img, dx, dy, w, h);

  const pixels = cx.getImageData(0, 0, INPUT, INPUT).data;
  const size = INPUT * INPUT;
  const data = new Float32Array(3 * size);

  for (let i = 0; i < size; i++) {
    data[i] = pixels[i * 4] / 255;
    data[size + i] = pixels[i * 4 + 1] / 255;
    data[2 * size + i] = pixels[i * 4 + 2] / 255;
  }

  return {
    tensor: new window.ort.Tensor("float32", data, [1, 3, INPUT, INPUT]),
    scale,
    dx,
    dy,
  };
}

export async function infer(img) {
  const { tensor, ...prep } = preprocess(img);
  const result = await ortSession.run({ images: tensor });
  return { img, prep, output: result.output0 };
}

export function renderRecognition({ img, prep, output }, recognitionCanvas, conf) {
  const rctx = recognitionCanvas.getContext("2d");
  const det = decodeBoxes(output, classNames.length, conf);
  det.sort((a, b) => b.score - a.score);

  let final = [];
  for (const d of det) {
    let keep = true;
    for (const f of final) {
      if (d.cls === f.cls && iou(d, f) > IOU) {
        keep = false;
        break;
      }
    }
    if (keep) final.push(d);
    if (final.length >= MAX_DETECTIONS) break;
  }

  recognitionCanvas.hidden = false;
  recognitionCanvas.width = img.width;
  recognitionCanvas.height = img.height;

  rctx.drawImage(img, 0, 0);

  const recognizedHexes = [];

  for (const d of final) {
    const x = (d.x - prep.dx) / prep.scale;
    const y = (d.y - prep.dy) / prep.scale;
    const w = d.w / prep.scale;
    const h = d.h / prep.scale;

    const name = classNames[d.cls];

    rctx.strokeStyle = "#ffaa00";
    rctx.lineWidth = 2;
    rctx.strokeRect(x, y, w, h);

    rctx.fillStyle = "#ffcc00";
    rctx.font = "14px monospace";
    rctx.fillText(name + " " + (d.score * 100).toFixed(1) + "%", x, y - 4);

    if (name === "script") continue;

    recognizedHexes.push({
      x: x + w / 2,
      y: y + h / 2,
      cls: name,
    });
  }

  return { cells: recognizedHexes, count: final.length };
}
