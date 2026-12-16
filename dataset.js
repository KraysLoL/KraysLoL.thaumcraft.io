export const DATASET_FORMAT = "thaumcraft-research-dataset-v1";

export function clampPixelBox(x, y, w, h, imageWidth, imageHeight) {
  if (![x, y, w, h, imageWidth, imageHeight].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const x1 = Math.max(0, x), y1 = Math.max(0, y);
  const x2 = Math.min(imageWidth, x + w), y2 = Math.min(imageHeight, y + h);
  if (x2 - x1 < 1 || y2 - y1 < 1) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function normalizeYoloBox(box, imageWidth, imageHeight) {
  return {
    cx: (box.x + box.w / 2) / imageWidth,
    cy: (box.y + box.h / 2) / imageHeight,
    w: box.w / imageWidth,
    h: box.h / imageHeight,
  };
}

function median(values, fallback) {
  if (!values.length) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function formatNumber(value) {
  return Number(value.toFixed(6)).toString();
}

// Build a self-contained, local-only record. The original image is embedded as
// base64 so one file can later be converted to YOLO images/labels without a server.
export function buildDatasetRecord({
  image, classes, model, recognition, initialDetections = [],
  layout, finalCells, manualActivations = new Set(), notes = "",
}) {
  const classIds = new Map(classes.map((name, index) => [name, index]));
  const { width, height } = image;
  const initial = [];
  const boxesByClass = new Map();
  for (const detection of initialDetections) {
    if (!detection) continue;
    let className = null;
    if (typeof detection.cls === "number") {
      if (Number.isInteger(detection.cls) && detection.cls >= 0 && detection.cls < classes.length) {
        className = classes[detection.cls];
      }
    } else if (typeof detection.cls === "string" && classIds.has(detection.cls)) {
      className = detection.cls;
    } else if (detection.cls == null && typeof detection.name === "string" && classIds.has(detection.name)) {
      className = detection.name;
    }
    if (!className) continue;
    const box = clampPixelBox(detection.box?.x, detection.box?.y, detection.box?.w, detection.box?.h, width, height);
    if (!box) continue;
    const yolo = normalizeYoloBox(box, width, height);
    initial.push({
      classId: classIds.get(className), className, score: detection.score,
      pixelBox: box, yolo,
    });
    if (!boxesByClass.has(className)) boxesByClass.set(className, []);
    boxesByClass.get(className).push({ w: box.w, h: box.h });
  }

  const detectedByKey = new Map(
    (layout?.cells ?? []).filter(cell => cell.detected).map(cell => [cell.key, cell])
  );
  const cellsByKey = new Map(layout?.cells?.map(cell => [cell.key, cell]) ?? []);
  const allSizes = initial.map(item => ({ w: item.pixelBox.w, h: item.pixelBox.h }));
  const fallbackSize = Math.max(2, (layout?.step ?? 20) * 0.8);

  const labels = [];
  const correctedKeys = new Set();
  for (const [key, cell] of finalCells) {
    const geometry = cellsByKey.get(key);
    if (!geometry || cell.unknown || cell.recovered) continue;
    const detected = detectedByKey.get(key);
    let className = null, source = "manual";
    if (cell.active && !cell.unsupported) {
      // Neither an active flag nor a solver result proves a cell existed.
      if (!detected && !manualActivations.has(key)) continue;
      // Generated aspects describe the solution, not the source image.
      const aspect = cell.generated ? null : cell.aspect;
      className = aspect ?? "free_hex";
    } else if (!cell.aspect && cell.unsupported) {
      className = cell.unsupported;
    }
    if (!className || !classIds.has(className)) continue;
    if (detected?.cls === className) source = "model";

    let pixelBox = null;
    if (source === "model" && detected) {
      pixelBox = clampPixelBox(detected.cx - detected.w / 2, detected.cy - detected.h / 2, detected.w, detected.h, width, height);
    }
    if (!pixelBox) {
      const sizes = boxesByClass.get(className) ?? allSizes;
      const w = median(sizes.map(s => s.w), fallbackSize);
      const h = median(sizes.map(s => s.h), fallbackSize);
      pixelBox = clampPixelBox(geometry.cx - w / 2, geometry.cy - h / 2, w, h, width, height);
    }
    if (!pixelBox) continue;
    const yolo = normalizeYoloBox(pixelBox, width, height);
    labels.push({
      key, axial: { x: geometry.x, y: geometry.y }, classId: classIds.get(className),
      className, source, pixelCenter: { x: pixelBox.x + pixelBox.w / 2, y: pixelBox.y + pixelBox.h / 2 },
      pixelBox, yolo,
    });
    correctedKeys.add(key);
  }
  labels.sort((a, b) => a.classId - b.classId || a.key.localeCompare(b.key));

  const removed = [...detectedByKey.values()]
    .filter(cell => !correctedKeys.has(cell.key))
    .map(cell => ({ key: cell.key, className: cell.cls, score: cell.score ?? null }));

  return {
    format: DATASET_FORMAT,
    createdAt: new Date().toISOString(),
    image: {
      fileName: image.fileName, mimeType: image.mimeType, width, height,
      dataBase64: image.dataBase64,
    },
    model: { ...model, classes: [...classes] },
    recognition: { ...recognition },
    initialDetections: initial,
    corrections: { labels, removed, notes },
  };
}

export function toYoloLabels(record) {
  return record.corrections.labels.map(label => {
    const { classId, yolo } = label;
    return `${classId} ${formatNumber(yolo.cx)} ${formatNumber(yolo.cy)} ${formatNumber(yolo.w)} ${formatNumber(yolo.h)}`;
  }).join("\n") + (record.corrections.labels.length ? "\n" : "");
}
