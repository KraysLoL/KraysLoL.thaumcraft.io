import test from "node:test";
import assert from "node:assert/strict";
import {
  mergeDetections, reconstructLayout, toFieldState, latticeToPixel, axialDistance, fitLattice,
} from "../lattice.js";
import {
  parseFieldState, createFieldState, recipeOverrides, STATE_VERSION, sameRecipe,
} from "../state.js";
import {
  buildDatasetRecord, toYoloLabels, clampPixelBox, normalizeYoloBox,
} from "../dataset.js";
import {
  decodeCandidates, selectBoxes, computeLetterbox, MODEL_INFO,
} from "../detection.js";
import { ALL_ASPECTS, FULL_ASPECT_RECIPES } from "../aspectRecipes.js";
import { validRecipe } from "../recipes.js";
import {
  createPreviewTimer, isRecognitionStale, previewNeedsRefresh, resolvePreviewForApply,
  RECOGNITION_PREVIEW_DELAY,
} from "../recognitionPreview.js";

const ORIGIN = { x: 300, y: 300 };
const STEP = 40;

function radiusCells(radius) {
  const cells = [];
  for (let x = -radius; x <= radius; x++) {
    for (let y = Math.max(-radius, -radius - x); y <= Math.min(radius, radius - x); y++) {
      cells.push([x, y]);
    }
  }
  return cells;
}

function detections(coords, { noise = 0, cls = "free_hex" } = {}) {
  return coords.map(([x, y], i) => {
    const p = latticeToPixel(ORIGIN, STEP, x, y);
    return {
      x: p.x + noise * Math.sin(i * 1.7), y: p.y + noise * Math.cos(i * 2.3),
      w: STEP * 0.8, h: STEP * 0.8, cls, score: 0.9,
    };
  });
}

test("mergeDetections collapses cross-class duplicates and prefers aspects over free_hex", () => {
  const base = { x: 100, y: 100, w: 40, h: 40 };
  const merged = mergeDetections([
    { ...base, cls: "free_hex", score: 0.99 },
    { ...base, cls: "aer", score: 0.40 },
    { ...base, cls: "astrum", score: 0.30 },
    { x: 300, y: 100, ...{ w: 40, h: 40 }, cls: "free_hex", score: 0.8 },
    { x: 300, y: 100, w: 40, h: 40, cls: "astrum", score: 0.7 },
    { x: "bad", y: 0, w: 10, h: 10, cls: "aer", score: 0.5 },
    { x: 0, y: 0, w: -1, h: 10, cls: "aer", score: 0.5 },
  ], { aspects: ALL_ASPECTS });
  assert.equal(merged.length, 2);
  const first = merged.find(d => d.x === 100);
  assert.equal(first.cls, "aer");
  assert.equal(first.members.length, 3);
  const second = merged.find(d => d.x === 300);
  assert.equal(second.cls, "astrum");
  assert.equal(second.members.length, 2);
});

test("reconstructLayout fits a full noisy R5 field without losing cells", () => {
  const coords = radiusCells(4);
  const layout = reconstructLayout(detections(coords, { noise: 1.0 }), { aspects: ALL_ASPECTS });
  assert.equal(layout.ok, true);
  assert.equal(layout.radius, 4);
  assert.ok(Math.abs(layout.step - STEP) < 1);
  assert.equal(layout.counts.detected, 61);
  assert.equal(layout.counts.unknown, 0);
  assert.equal(layout.counts.rejected, 0);
  assert.equal(new Set(layout.cells.map(c => c.key)).size, 61);
  assert.equal(toFieldState(layout).activeCells.length, 61);
});

for (const radius of [2, 3, 4]) {
  test(`reconstructLayout preserves full R${radius + 1} and R${radius + 1} with two missing corners`, () => {
    const full = radiusCells(radius);
    const partial = full.filter(([x, y]) =>
      !(x === 0 && y === radius) && !(x === radius && y === 0));
    for (const coords of [full, partial]) {
      const layout = reconstructLayout(detections(coords));
      assert.equal(layout.radius, radius);
      assert.deepEqual(toFieldState(layout).activeCells.sort(), coords.map(String).sort());
      assert.deepEqual(layout.detected.map(cell => cell.key).sort(),
        coords.map(([x, y]) => `${x},${y}`).sort());
      assert.equal(layout.counts.rejected, 0);
    }
  });
}

for (const outliers of [[[0.45, 3.55]], [[0, 9]], [[0, 9], [0, 10]]]) {
  test(`reconstructLayout rejects R3 outliers ${JSON.stringify(outliers)}`, () => {
    const layout = reconstructLayout([
      ...detections(radiusCells(2)),
      ...detections(outliers, { cls: "terra" }),
    ], { aspects: ALL_ASPECTS });
    assert.equal(layout.radius, 2);
    assert.equal(layout.counts.detected, 19);
    assert.equal(layout.counts.rejected, outliers.length);
    assert.equal(layout.counts.aspects, 0);
  });
}

test("reconstructLayout reproduces R3 expansion for separated on-lattice detections", () => {
  for (const extra of [[[0, 4]], [[0, 4], [1, 3]]]) {
    const coords = [...radiusCells(2), ...extra];
    // The same pixels can be genuine R4 detections with centre at (0, 1)
    // in the original coordinates and the rest of the outer ring missed.
    const partialR4 = coords.map(([x, y]) => [x, y - 1]);
    assert.ok(partialR4.every(([x, y]) => axialDistance(x, y) <= 3));
    const layout = reconstructLayout([
      ...detections(coords.slice(0, 19)),
      ...detections(extra, { cls: "terra" }),
    ], { aspects: ALL_ASPECTS });
    assert.equal(layout.radius, 3);
    assert.equal(layout.counts.detected, coords.length);
    assert.equal(layout.counts.rejected, 0);
    assert.deepEqual(layout.detected.filter(cell => cell.cls === "terra").map(cell => cell.key).sort(),
      extra.map(([x, y]) => `${x},${y - 1}`).sort());
  }
});

test("reconstructLayout handles a narrow column that breaks the old bbox-centre fit", () => {
  const coords = [[-4, 0], [-4, 1], [-4, 2], [-4, 3]];
  const layout = reconstructLayout(detections(coords), { aspects: ALL_ASPECTS });
  assert.equal(layout.ok, true);
  assert.equal(layout.counts.detected, 4);
  assert.equal(layout.counts.rejected, 0);
  assert.equal(toFieldState(layout).activeCells.length, 4);
  for (const cell of layout.cells.filter(c => c.detected)) {
    assert.ok(axialDistance(cell.x, cell.y) <= layout.radius);
  }
});

test("reconstructLayout marks an interior hole unknown but does not invent cells beyond a crop", () => {
  const full = radiusCells(4);
  const missingCenter = full.filter(([x, y]) => !(x === 0 && y === 0));
  const layout = reconstructLayout(detections(missingCenter), { aspects: ALL_ASPECTS });
  assert.equal(layout.ok, true);
  assert.equal(layout.counts.unknown, 1);
  const center = layout.cells.find(c => c.key === "0,0");
  assert.equal(center.state, "unknown");
  assert.equal(center.cls, null);
  assert.deepEqual(toFieldState(layout).unknownCells, ["0,0"]);
  assert.deepEqual(toFieldState(layout).activeCells.sort(), missingCenter.map(String).sort());

  const cropCoords = full.filter(([x]) => x >= 0);
  const cropDetections = detections(cropCoords);
  const maxDetectedX = Math.max(...cropDetections.map(d => d.x));
  const crop = reconstructLayout(cropDetections, { aspects: ALL_ASPECTS });
  assert.equal(crop.ok, true);
  for (const cell of crop.cells.filter(c => c.state === "unknown")) {
    assert.ok(cell.cx <= maxDetectedX + crop.step * 0.08 + 1);
  }
  const field = toFieldState(crop);
  assert.deepEqual(field.activeCells.sort(), crop.detected.map(c => c.key).sort());
});

test("reconstructLayout keeps unsupported classes as inactive obstacles", () => {
  const coords = radiusCells(4);
  const dets = detections(coords);
  const target = dets[coords.findIndex(([x, y]) => x === 0 && y === 0)];
  target.cls = "astrum";
  const layout = reconstructLayout(dets, { aspects: ALL_ASPECTS });
  assert.equal(layout.ok, true);
  assert.equal(layout.counts.unsupported, 1);
  const cell = layout.cells.find(c => c.key === "0,0");
  assert.equal(cell.state, "unsupported");
  const field = toFieldState(layout);
  assert.equal(field.unsupportedCells.includes("0,0:astrum"), true);
  assert.equal(field.activeCells.includes("0,0"), false);
  assert.equal(field.aspectCells.some(entry => entry.startsWith("0,0:")), false);
});

test("reconstructLayout validates minimum input, minimum step and script conflicts", () => {
  const few = reconstructLayout(detections([[0, 0], [1, 0], [0, 1]]), { aspects: ALL_ASPECTS });
  assert.equal(few.ok, false);
  const full = detections(radiusCells(4));
  assert.equal(reconstructLayout(full, { aspects: ALL_ASPECTS, minStep: 100 }).ok, false);
  const layout = reconstructLayout([...full, ...detections([[0, 0]], { cls: "script" })]);
  assert.equal(layout.ok, true);
  assert.equal(layout.counts.detected, 60);
  assert.equal(layout.merged.length, 61);
  assert.equal(layout.cells.find(c => c.key === "0,0").state, "blocked");
  assert.ok(!toFieldState(layout).activeCells.includes("0,0"));
});

test("R4 holes stay inactive with and without script, peripheral marks do not affect fit", () => {
  const holes = ["-3,1", "-1,0", "1,-1", "1,1"];
  const coords = radiusCells(3).filter(p => !holes.includes(String(p)));
  const base = reconstructLayout(detections(coords));
  const layout = reconstructLayout([
    ...detections(coords),
    ...detections([[1,-1], [4,0], [0,0.45]], { cls: "script" }),
  ]);
  assert.equal(layout.radius, 3);
  assert.deepEqual(layout.origin, base.origin);
  assert.equal(layout.step, base.step);
  assert.equal(layout.counts.blocked, 1);
  assert.deepEqual(toFieldState(base).unknownCells, holes);
  assert.deepEqual(toFieldState(layout).unknownCells, ["-3,1", "-1,0", "1,1"]);
  for (const result of [layout, base]) {
    assert.deepEqual(toFieldState(result).activeCells.sort(), coords.map(String).sort());
    assert.ok(result.cells.filter(c => holes.includes(c.key)).every(c => !c.detected && c.cls === null));
  }
});

function sampleState() {
  const cells = new Map([
    ["0,0", { active: true, aspect: "aer", generated: false }],
    ["1,0", { active: true, aspect: null, generated: false }],
    ["0,1", { active: true, aspect: "lux", generated: true }],
    ["-1,0", { active: false, aspect: null, generated: false, unknown: true }],
    ["0,-1", { active: false, aspect: null, generated: false, unsupported: "astrum" }],
  ]);
  return createFieldState({
    radius: 2, cells, blocked: ["ignis", "ignis"],
    recipes: { auram: ["terra", "vacuos"] }, currentAspect: "auram",
  });
}

test("state round-trips all cell kinds, blocked aspects and recipe overrides", () => {
  const created = sampleState();
  assert.equal(created.version, STATE_VERSION);
  assert.deepEqual(created.blocked, ["ignis"]);
  assert.deepEqual(created.aspectCells, ["0,0:aer"]);
  assert.deepEqual(created.generatedCells, ["0,1:lux"]);
  assert.deepEqual(created.unknownCells, ["-1,0"]);
  assert.deepEqual(created.unsupportedCells, ["0,-1:astrum"]);

  const parsed = parseFieldState(JSON.stringify(created));
  assert.deepEqual(new Set(parsed.activeCells), new Set(created.activeCells));
  const entries = list => list.map(({ key, value }) => `${key}:${value}`);
  assert.deepEqual(entries(parsed.aspectCells), created.aspectCells);
  assert.deepEqual(entries(parsed.generatedCells), created.generatedCells);
  assert.deepEqual(parsed.unknownCells, created.unknownCells);
  assert.deepEqual(entries(parsed.unsupportedCells), created.unsupportedCells);
  assert.deepEqual(parsed.blocked, created.blocked);
  assert.deepEqual(parsed.recipes, created.recipes);
  assert.equal(parsed.currentAspect, "auram");
  assert.equal(parsed.recipesPresent, true);
  assert.equal(parsed.blockedPresent, true);
});

test("state parses legacy 4.3 documents without inventing recipes or blocked data", () => {
  const parsed = parseFieldState({
    version: "full_aspects_4.3", radius: 2,
    activeCells: ["0,0", "1,0"], aspectCells: ["0,0:aer"],
  });
  assert.equal(parsed.radius, 2);
  assert.deepEqual(new Set(parsed.activeCells), new Set(["0,0", "1,0"]));
  assert.deepEqual(parsed.aspectCells, [{ key: "0,0", value: "aer" }]);
  assert.equal(parsed.recipesPresent, false);
  assert.equal(parsed.blockedPresent, false);
  assert.deepEqual(parsed.recipes, {});
  assert.deepEqual(parsed.blocked, []);
});

test("old 5.0 recovered nodes invalidate a solution that crosses a gap", () => {
  const parsed = parseFieldState({
    version: "full_aspects_5.0", radius: 2,
    activeCells: ["-1,0", "0,0", "1,0", "0,1"],
    aspectCells: ["-1,0:aer", "1,0:ignis"],
    generatedCells: ["0,0:lux", "0,1:aer"], recoveredCells: ["0,0"],
  });
  assert.deepEqual(parsed.activeCells, ["-1,0", "1,0", "0,1"]);
  assert.deepEqual(parsed.unknownCells, ["0,0"]);
  assert.deepEqual(parsed.generatedCells, []);
  assert.deepEqual(parsed.aspectCells.map(c => c.value), ["aer", "ignis"]);
});

test("imported generated aspects cannot activate a missing position", () => {
  const parsed = parseFieldState({
    version: STATE_VERSION, radius: 2, activeCells: ["-1,0", "1,0"],
    aspectCells: ["-1,0:aer", "1,0:ignis"], generatedCells: ["0,0:lux"],
  });
  assert.deepEqual(parsed.activeCells, ["-1,0", "1,0"]);
  assert.deepEqual(parsed.generatedCells, []);
});

test("state rejects corrupted, conflicting and out-of-range data", () => {
  const valid = sampleState();
  const bad = [
    null, 42, "not json",
    { ...valid, version: "other" },
    { ...valid, radius: 4.5 },
    { ...valid, unknownCells: ["0,0"] },
    { ...valid, unknownCells: ["0,-1"] },
    { ...valid, unknownCells: ["-1,0", "-1,0"] },
    { ...valid, unknownCells: ["0,3"] },
    { ...valid, activeCells: ["9,9"] },
    { ...valid, aspectCells: ["0,0:unknown"] },
    { ...valid, aspectCells: ["0,0:aer", "0,0:aqua"] },
    { ...valid, aspectCells: ["0,0:aer"], generatedCells: ["0,0:aqua"] },
    { ...valid, generatedCells: ["0,0:lux"], activeCells: [] },
    { ...valid, unsupportedCells: ["0,0:Bad-Class"] },
    { ...valid, unsupportedCells: ["0,0:aer"] },
    { ...valid, blocked: ["unknown"] },
    { ...valid, blocked: "ignis" },
    { ...valid, recipes: { auram: ["aqua"] } },
    { ...valid, recipes: { unknown: [] } },
    { ...valid, recipes: [] },
    { ...valid, activeCells: [null] },
  ];
  for (const input of bad) {
    assert.throws(() => parseFieldState(input));
  }
  const parsed = parseFieldState(valid);
  assert.equal(parsed.aspectCells.length, 1);
});

test("state accepts a recipe with two identical known components", () => {
  const created = sampleState();
  const parsed = parseFieldState({ ...created, recipes: { auram: ["aqua", "aqua"] } });
  assert.deepEqual(parsed.recipes, { auram: ["aqua", "aqua"] });
  const fromLegacy = parseFieldState({
    version: "full_aspects_4.3", radius: 2, activeCells: ["0,0"],
    recipeOverrides: { auram: ["aqua", "aqua"] },
  });
  assert.deepEqual(fromLegacy.recipes, { auram: ["aqua", "aqua"] });
  assert.ok(!validRecipe("auram", ["unknown", "unknown"]));
});

test("state rejects unknown format versions without mutating input", () => {
  const valid = sampleState();
  const before = JSON.stringify(valid);
  for (const version of ["full_aspects_future", "full_aspects_5.1", "full_aspects_4.3.1", "full_aspects"]) {
    assert.throws(
      () => parseFieldState({ ...valid, version }),
      error => error instanceof Error && /версия/i.test(error.message) && error.message.includes(version),
    );
  }
  assert.equal(JSON.stringify(valid), before);
  assert.equal(parseFieldState({ ...valid, version: "full_aspects_4.3" }).version, "full_aspects_4.3");
  assert.equal(parseFieldState({ ...valid, version: STATE_VERSION }).version, STATE_VERSION);
});

test("recipeOverrides returns only recipes that differ from the defaults", () => {
  const recipes = { ...FULL_ASPECT_RECIPES, auram: ["terra", "vacuos"], ignis: [...FULL_ASPECT_RECIPES.ignis] };
  assert.deepEqual(recipeOverrides(recipes, FULL_ASPECT_RECIPES, ALL_ASPECTS), { auram: ["terra", "vacuos"] });
  assert.equal(sameRecipe(["terra", "aqua"], ["aqua", "terra"]), true);
  assert.equal(sameRecipe(["terra", "aqua"], ["terra", "ignis"]), false);
});

test("dataset helpers clip boxes and build YOLO-convertible correction records", () => {
  assert.deepEqual(clampPixelBox(-10, 10, 80, 50, 200, 100), { x: 0, y: 10, w: 70, h: 50 });
  assert.deepEqual(clampPixelBox(150, 80, 80, 40, 200, 100), { x: 150, y: 80, w: 50, h: 20 });
  assert.equal(clampPixelBox(250, 0, 10, 10, 200, 100), null);
  assert.equal(clampPixelBox(0, 0, 0, 10, 200, 100), null);
  assert.equal(clampPixelBox(NaN, 0, 10, 10, 200, 100), null);
  assert.deepEqual(normalizeYoloBox({ x: 50, y: 25, w: 100, h: 50 }, 200, 100),
    { cx: 0.5, cy: 0.5, w: 0.5, h: 0.5 });

  const classes = ["aer", "free_hex", "astrum", "aqua"];
  const layout = {
    step: 20,
    cells: [
      { key: "0,0", x: 0, y: 0, cx: 50, cy: 50, detected: true, cls: "aer" },
      { key: "1,0", x: 1, y: 0, cx: 90, cy: 50, detected: true, cls: "free_hex" },
      { key: "0,1", x: 0, y: 1, cx: 70, cy: 70, detected: false, state: "unknown" },
      { key: "0,-1", x: 0, y: -1, cx: 30, cy: 30, detected: false, state: "unsupported" },
      { key: "2,1", x: 2, y: 1, cx: 120, cy: 80, detected: true, cls: "aer" },
    ],
  };
  const finalCells = new Map([
    ["0,0", { active: true, aspect: "aer", generated: false }],
    ["1,0", { active: true, aspect: "aqua", generated: false }],
    ["0,1", { active: false, aspect: null, generated: false, unknown: true }],
    ["0,-1", { active: false, aspect: null, generated: false, unsupported: "astrum" }],
    ["2,0", { active: true, aspect: "lux", generated: true }],
    ["2,1", { active: false, aspect: null, generated: false }],
  ]);
  const record = buildDatasetRecord({
    image: { fileName: "img.png", mimeType: "image/png", width: 200, height: 100, dataBase64: "QUJD" },
    classes,
    model: { name: "field_object_detection.onnx", version: "v1", inputSize: 640 },
    recognition: { threshold: 0.31, iouThreshold: 0.45 },
    initialDetections: [
      { cls: "aer", score: 0.9, box: { x: -10, y: 10, w: 80, h: 50 } },
      { cls: "free_hex", score: 0.8, box: { x: 150, y: 80, w: 80, h: 40 } },
      { cls: "unknown", score: 0.7, box: { x: 0, y: 0, w: 10, h: 10 } },
      { cls: "aer", score: 0.6, box: { x: 0, y: 0, w: -1, h: 10 } },
    ],
    layout,
    finalCells,
  });
  assert.equal(record.format, "thaumcraft-research-dataset-v1");
  assert.equal(record.image.dataBase64, "QUJD");
  assert.equal(record.initialDetections.length, 2);
  assert.deepEqual(record.initialDetections[0].pixelBox, { x: 0, y: 10, w: 70, h: 50 });
  assert.deepEqual(record.initialDetections[0].yolo, { cx: 0.175, cy: 0.35, w: 0.35, h: 0.5 });
  assert.deepEqual(record.initialDetections[1].pixelBox, { x: 150, y: 80, w: 50, h: 20 });

  const byKey = Object.fromEntries(record.corrections.labels.map(label => [label.key, label]));
  assert.equal(byKey["0,0"].className, "aer");
  assert.equal(byKey["0,0"].source, "model");
  assert.equal(byKey["1,0"].className, "aqua");
  assert.equal(byKey["1,0"].source, "manual");
  assert.equal(byKey["0,1"], undefined);
  assert.equal(byKey["0,-1"].className, "astrum");
  assert.equal(byKey["2,0"], undefined);
  assert.deepEqual(record.corrections.removed.map(item => item.key), ["2,1"]);

  const yolo = toYoloLabels(record).trim().split("\n");
  assert.equal(yolo.length, 3);
  for (const line of yolo) {
    const parts = line.split(" ");
    assert.equal(parts.length, 5);
    assert.ok(Number.isInteger(Number(parts[0])));
    for (const value of parts.slice(1)) {
      const n = Number(value);
      assert.ok(n >= 0 && n <= 1);
    }
  }
});

test("detection candidate cache decodes once, sorts and filters by threshold", () => {
  const output = { dims: [1, 6, 2], data: [5, 4, 5, 4, 6, 2, 6, 2, 0.8, 0, 0.1, 0.2] };
  const candidates = decodeCandidates(output, 2);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].cls, 0);
  assert.equal(candidates[0].score, 0.8);
  assert.equal(candidates[1].cls, 1);
  assert.equal(candidates[1].score, 0.2);
  assert.throws(() => decodeCandidates(output, 1));
  assert.throws(() => decodeCandidates({ dims: [1, 6, 3], data: output.data }, 2));

  const near = { x: 10, y: 10, w: 20, h: 20, cls: 0, score: 0.9 };
  const overlappingSame = { x: 12, y: 12, w: 20, h: 20, cls: 0, score: 0.8 };
  const overlappingOther = { x: 12, y: 12, w: 20, h: 20, cls: 1, score: 0.7 };
  const manual = [overlappingSame, overlappingOther, near].sort((a, b) => b.score - a.score);
  assert.equal(selectBoxes(manual, 0.75).length, 1);
  assert.equal(selectBoxes(manual, 0.65).length, 2);
  // near and overlappingSame are the same class, so NMS keeps only near;
  // overlappingOther is a different class and remains alongside it.
  assert.equal(selectBoxes(manual, 0.1).length, 2);
  assert.deepEqual(selectBoxes(manual, 0.1).map(box => box.score), [0.9, 0.7]);
  assert.equal(candidates.length, 2);
});

test("letterbox geometry and model preprocessing metadata stay consistent with training metadata", () => {
  assert.deepEqual(computeLetterbox(1280, 720), { scale: 0.5, width: 640, height: 360, dx: 0, dy: 140 });
  assert.deepEqual(computeLetterbox(360, 640), { scale: 1, width: 360, height: 640, dx: 140, dy: 0 });
  assert.deepEqual(computeLetterbox(320, 240), { scale: 2, width: 640, height: 480, dx: 0, dy: 80 });
  assert.equal(MODEL_INFO.inputSize, 640);
  assert.equal(MODEL_INFO.preprocessing.layout, "letterbox");
  assert.equal(MODEL_INFO.preprocessing.fill, "#000000");
  assert.equal(MODEL_INFO.preprocessing.channels, "RGB");
  assert.equal(MODEL_INFO.preprocessing.scale, "1/255");
});

test("reconstructLayout rejects a distant collinear false positive without losing the main column", () => {
  const origin = { x: 100, y: 300 };
  const step = 30;
  const toDetections = ys => ys.map(y => {
    const p = latticeToPixel(origin, step, 0, y);
    return { x: p.x, y: p.y, w: step * 0.8, h: step * 0.8, cls: "free_hex", score: 0.9 };
  });
  const ys = [-4, -3, -2, -1, 0, 1, 2, 3, 4];

  const clean = reconstructLayout(toDetections(ys), { aspects: ALL_ASPECTS });
  assert.equal(clean.ok, true);
  assert.equal(clean.counts.detected, 9);
  assert.equal(clean.counts.rejected, 0);
  assert.equal(clean.radius, 4);

  const withOutlier = reconstructLayout(toDetections([...ys, 15]), { aspects: ALL_ASPECTS });
  assert.equal(withOutlier.ok, true);
  assert.equal(withOutlier.counts.detected, 9);
  assert.equal(withOutlier.counts.rejected, 1);
  assert.equal(withOutlier.rejected[0].reason, "outside");
  assert.equal(withOutlier.radius, 4);
  const keys = withOutlier.detected.map(cell => cell.key).sort();
  assert.deepEqual(keys, ys.map(y => `0,${y}`).sort());
  assert.equal(withOutlier.cells.some(cell => cell.key === "0,15"), false);
});

test("fitLattice returns null for unusable point sets", () => {
  assert.equal(fitLattice([]), null);
  assert.equal(fitLattice([{ x: 0, y: 0 }]), null);
  assert.equal(fitLattice([{ x: 0, y: 0 }, { x: 0, y: 0 }]), null);
});

test("dataset keeps drawRecognition detections with numeric cls and string name", () => {
  const classes = ["aer", "free_hex"];
  const record = buildDatasetRecord({
    image: { fileName: "img.png", mimeType: "image/png", width: 200, height: 100, dataBase64: "QUJD" },
    classes,
    model: { name: "m.onnx" },
    recognition: { threshold: 0.31 },
    initialDetections: [
      { cls: 0, name: "aer", score: 0.9, box: { x: 10, y: 10, w: 20, h: 20 }, center: { x: 20, y: 20 } },
      { cls: 1, name: "free_hex", score: 0.8, box: { x: 40, y: 10, w: 20, h: 20 }, center: { x: 50, y: 20 } },
      { cls: 99, name: "aer", score: 0.7, box: { x: 0, y: 0, w: 10, h: 10 } },
    ],
    layout: { step: 20, cells: [] },
    finalCells: new Map(),
  });
  assert.equal(record.initialDetections.length, 2);
  assert.deepEqual(record.initialDetections.map(d => [d.classId, d.className]), [[0, "aer"], [1, "free_hex"]]);
  assert.deepEqual(record.initialDetections[0].pixelBox, { x: 10, y: 10, w: 20, h: 20 });
  assert.equal(record.corrections.labels.length, 0);
});

test("solver-generated aspects do not overwrite original free_hex labels", () => {
  const classes = ["aer", "free_hex", "lux"];
  const layout = {
    step: 20,
    cells: [
      { key: "0,0", x: 0, y: 0, cx: 50, cy: 50, w: 16, h: 16, score: 0.85, detected: true, cls: "free_hex" },
      { key: "1,0", x: 1, y: 0, cx: 90, cy: 50, w: 16, h: 16, score: 0.9, detected: true, cls: "aer" },
    ],
  };
  const finalCells = new Map([
    // Solver filled the free_hex cell and marked it as generated.
    ["0,0", { active: true, aspect: "lux", generated: true }],
    ["1,0", { active: true, aspect: "aer", generated: false }],
    // Solver-only cell that was absent from the original image.
    ["2,0", { active: true, aspect: "lux", generated: true }],
  ]);
  const record = buildDatasetRecord({
    image: { fileName: "img.png", mimeType: "image/png", width: 200, height: 100, dataBase64: "QUJD" },
    classes,
    model: { name: "m.onnx" },
    recognition: { threshold: 0.31 },
    initialDetections: [
      { cls: 1, name: "free_hex", score: 0.85, box: { x: 40, y: 40, w: 20, h: 20 } },
      { cls: 0, name: "aer", score: 0.9, box: { x: 80, y: 40, w: 20, h: 20 } },
    ],
    layout,
    finalCells,
  });
  const byKey = Object.fromEntries(record.corrections.labels.map(label => [label.key, label]));
  assert.equal(record.initialDetections.length, 2);
  assert.equal(byKey["0,0"].className, "free_hex");
  assert.equal(byKey["0,0"].source, "model");
  assert.deepEqual(byKey["0,0"].pixelBox, { x: 42, y: 42, w: 16, h: 16 });
  assert.equal(byKey["2,0"], undefined);
  assert.equal(record.corrections.labels.some(label => label.className === "lux"), false);
});

test("an active flag alone cannot label an undetected node in the training set", () => {
  for (const state of ["missing", "unknown", "blocked"]) {
    const cell = { key: "0,0", x: 0, y: 0, cx: 50, cy: 50, detected: false, state, cls: null };
    const input = {
      image: { width: 100, height: 100 }, classes: ["free_hex", "lux"],
      layout: { step: 20, cells: [cell] },
      finalCells: new Map([[cell.key, { active: true, generated: true, aspect: "lux" }]]),
    };
    assert.equal(toYoloLabels(buildDatasetRecord(input)), "");
    const manualActivations = new Set([cell.key]);
    const record = buildDatasetRecord({ ...input, manualActivations });
    assert.deepEqual(record.corrections.labels.map(l => [l.className, l.source]), [["free_hex", "manual"]]);
    input.finalCells.get(cell.key).active = false;
    assert.equal(toYoloLabels(buildDatasetRecord({ ...input, manualActivations })), "");
  }
});

test("legacy recovered nodes never become free_hex labels, even with generated aspects", () => {
  const classes = ["aer", "free_hex", "lux"];
  const layout = {
    step: 20,
    cells: [
      { key: "-1,0", x: -1, y: 0, cx: 10, cy: 50, w: 16, h: 16, score: 0.9, detected: true, cls: "aer" },
      { key: "0,0", x: 0, y: 0, cx: 50, cy: 50, detected: false, state: "recovered", cls: "free_hex" },
      { key: "1,0", x: 1, y: 0, cx: 90, cy: 50, w: 16, h: 16, score: 0.9, detected: true, cls: "lux" },
    ],
  };
  const before = buildDatasetRecord({
    image: { fileName: "img.png", mimeType: "image/png", width: 200, height: 100, dataBase64: "QUJD" },
    classes, model: { name: "m.onnx" }, recognition: { threshold: 0.8 },
    initialDetections: [
      { cls: 0, name: "aer", score: 0.9, box: { x: 2, y: 42, w: 20, h: 20 } },
      { cls: 2, name: "lux", score: 0.9, box: { x: 82, y: 42, w: 20, h: 20 } },
    ],
    layout,
    finalCells: new Map([
      ["-1,0", { active: true, aspect: "aer", generated: false }],
      ["0,0", { active: true, aspect: null, generated: false, recovered: true }],
      ["1,0", { active: true, aspect: "lux", generated: false }],
    ]),
  });
  const after = buildDatasetRecord({
    image: { fileName: "img.png", mimeType: "image/png", width: 200, height: 100, dataBase64: "QUJD" },
    classes, model: { name: "m.onnx" }, recognition: { threshold: 0.8 },
    initialDetections: [
      { cls: 0, name: "aer", score: 0.9, box: { x: 2, y: 42, w: 20, h: 20 } },
      { cls: 2, name: "lux", score: 0.9, box: { x: 82, y: 42, w: 20, h: 20 } },
    ],
    layout,
    finalCells: new Map([
      ["-1,0", { active: true, aspect: "aer", generated: false }],
      ["0,0", { active: true, aspect: "lux", generated: true, recovered: true }],
      ["1,0", { active: true, aspect: "lux", generated: false }],
      ["0,1", { active: true, aspect: "lux", generated: true }],
    ]),
  });
  const beforeLabels = Object.fromEntries(before.corrections.labels.map(label => [label.key, label]));
  const afterLabels = Object.fromEntries(after.corrections.labels.map(label => [label.key, label]));
  assert.deepEqual(afterLabels["0,0"], beforeLabels["0,0"]);
  assert.equal(afterLabels["0,0"], undefined);
  assert.ok(!toYoloLabels(after).split("\n").some(line => line.startsWith("1 ")));
  assert.equal(afterLabels["-1,0"].className, "aer");
  assert.equal(afterLabels["-1,0"].source, "model");
  assert.equal(afterLabels["1,0"].className, "lux");
  assert.equal(afterLabels["1,0"].source, "model");
  assert.equal(afterLabels["0,1"], undefined);
  assert.equal(after.corrections.labels.some(label => label.className === "lux" && label.source !== "model"), false);
  assert.deepEqual(after.corrections.removed, before.corrections.removed);
});

test("solver-generated label uses pre-solver manual correction instead of original detection", () => {
  const classes = ["aer", "free_hex", "lux", "terra"];
  const layout = {
    step: 20,
    cells: [
      { key: "0,0", x: 0, y: 0, cx: 50, cy: 50, w: 18, h: 18, score: 0.95, detected: true, cls: "terra" },
      { key: "1,0", x: 1, y: 0, cx: 90, cy: 50, w: 18, h: 18, score: 0.9, detected: true, cls: "aer" },
    ],
  };
  const image = { fileName: "img.png", mimeType: "image/png", width: 200, height: 100, dataBase64: "QUJD" };
  const model = { name: "m.onnx" };
  const recognition = { threshold: 0.8 };
  const initialDetections = [
    { cls: "terra", score: 0.95, box: { x: 41, y: 41, w: 18, h: 18 } },
    { cls: "aer", score: 0.9, box: { x: 81, y: 41, w: 18, h: 18 } },
  ];
  const manualCells = new Map([
    ["0,0", { active: true, aspect: null, generated: false, recovered: false }],
    ["1,0", { active: true, aspect: "aer", generated: false, recovered: false }],
  ]);
  const solvedCells = new Map([
    ["0,0", { active: true, aspect: "lux", generated: true, recovered: false }],
    ["1,0", { active: true, aspect: "aer", generated: false, recovered: false }],
  ]);
  const build = finalCells => buildDatasetRecord({
    image, classes, model, recognition, initialDetections, layout, finalCells,
  });
  const labelsAt = (record, key) => record.corrections.labels.find(label => label.key === key);

  const beforeSolve = build(manualCells);
  assert.deepEqual(
    [labelsAt(beforeSolve, "0,0").className, labelsAt(beforeSolve, "0,0").source],
    ["free_hex", "manual"],
  );
  // The OCR and correction snapshots may both have been evicted.
  const afterSolve = build(solvedCells);
  assert.deepEqual(labelsAt(afterSolve, "0,0"), labelsAt(beforeSolve, "0,0"));
  assert.equal(labelsAt(afterSolve, "1,0").className, "aer");
  assert.equal(labelsAt(afterSolve, "1,0").source, "model");
  assert.equal(afterSolve.corrections.labels.some(label => label.className === "lux"), false);

});

test("OCR threshold race: quick slider changes and immediate apply use fresh layout from cached inference", () => {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const set = (fn, delay) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + delay });
    return id;
  };
  const clear = id => { timers.delete(id); };
  const advance = ms => {
    now += ms;
    for (const [id, entry] of [...timers]) {
      if (entry.at <= now) {
        timers.delete(id);
        entry.fn();
      }
    }
  };

  const timer = createPreviewTimer({ set, clear });
  assert.equal(RECOGNITION_PREVIEW_DELAY, 120);

  const cachedResult = { candidates: [{ score: 0.45 }, { score: 0.8 }] };
  let threshold = 0.3;
  let layoutCalls = 0;
  const pending = {
    result: cachedResult, revision: 7, stale: false,
    threshold: 0.3, layout: { ok: true, threshold: 0.3 },
  };
  const refresh = (current, nextThreshold) => {
    layoutCalls++;
    current.threshold = nextThreshold;
    current.layout = { ok: true, threshold: nextThreshold };
    return current;
  };

  // Rapid slider input before the debounce fires: only the latest threshold is computed.
  for (const value of [0.4, 0.5, 0.6]) {
    threshold = value;
    timer.schedule(() => refresh(pending, threshold));
  }
  assert.equal(timers.size, 1);
  advance(120);
  assert.equal(layoutCalls, 1);
  assert.equal(pending.threshold, 0.6);
  assert.equal(pending.layout.threshold, 0.6);
  assert.equal(pending.result, cachedResult);

  // Threshold changes again and Apply is pressed before the 120ms timer.
  threshold = 0.75;
  timer.schedule(() => refresh(pending, threshold));
  timer.cancel();
  const applied = resolvePreviewForApply({ pending, revision: 7, threshold, refresh });
  assert.equal(applied.status, "ready");
  assert.equal(applied.pending.threshold, 0.75);
  assert.equal(applied.pending.layout.threshold, 0.75);
  assert.equal(applied.pending.result, cachedResult);
  assert.equal(layoutCalls, 2);
  assert.equal(timers.size, 0);
  advance(1000);
  assert.equal(layoutCalls, 2);

  // Applying the same threshold reuses the cached layout.
  assert.equal(previewNeedsRefresh(pending, 0.75), false);
  assert.equal(resolvePreviewForApply({ pending, revision: 7, threshold: 0.75, refresh }).status, "ready");
  assert.equal(layoutCalls, 2);

  // A changed field revision blocks applying even if the layout matches the threshold.
  assert.equal(isRecognitionStale(pending, 8), true);
  const stale = resolvePreviewForApply({ pending, revision: 8, threshold: 0.9, refresh });
  assert.equal(stale.status, "stale");
  assert.equal(pending.stale, true);
  assert.equal(layoutCalls, 2);
});
