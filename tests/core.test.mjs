import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { solve } from "../solver.js";
import { decodeBoxes } from "../detection.js";
import { ASPECT_RECIPES } from "../aspectRecipes.js";

const directions = [[1,0],[1,-1],[0,-1],[-1,0],[-1,1],[0,1]];
function line(names, blocked = []) {
  const grid = new Map(names.map((aspect, i) => [i + ",0", { active: true, aspect }]));
  return solve({ grid, blocked: new Set(blocked), directions });
}

test("R5 connects opposite endpoints without changing the anchors", () => {
  const { added, remaining } = line(["aer", ...Array(7), "terra"]);
  assert.equal(remaining, 0);
  assert.equal(added.size, 7);
  const chain = ["aer", ...Array.from({ length: 7 }, (_, i) => added.get((i+1) + ",0")), "terra"];
  for (let i = 1; i < chain.length; i++) {
    const a = chain[i-1], b = chain[i];
    assert.ok(ASPECT_RECIPES[a].includes(b) || ASPECT_RECIPES[b].includes(a));
  }
});

test("blocked intermediates are excluded, blocked endpoints are allowed", () => {
  assert.equal(line(["aer", null, "ignis"], ["lux"]).remaining, 1);
  assert.equal(line(["aer", null, "ignis"], ["aer", "ignis"]).added.get("1,0"), "lux");
});

test("a failed nearest candidate does not prevent a later connection", () => {
  // terra is isolated: it has no free neighbour, and neither aer nor lux is
  // compatible with it. So the optimal result connects aer-lux and leaves 1.
  const result = line(["terra", "aer", "lux"]);
  assert.equal(result.remaining, 1);
  assert.equal(result.added.size, 0);
  const grid = new Map(["aer", "terra", "lux"].map((aspect, i) =>
    [["0,0", "1,0", "0,1"][i], { active: true, aspect }]));
  assert.equal(solve({ grid, directions, blocked: new Set() }).remaining, 1);
});

test("branches may reuse a generated aspect without overwriting it", () => {
  const grid = new Map([["-1,0","aer"],["0,0",null],["1,0","ignis"],["0,1","tenebrae"]]
    .map(([k, aspect]) => [k, { active: true, aspect }]));
  const result = solve({ grid, directions, blocked: new Set() });
  assert.equal(result.remaining, 0);
  assert.deepEqual([...result.added], [["0,0", "lux"]]);
  grid.get("0,0").active = false;
  assert.equal(solve({ grid, directions, blocked: new Set() }).remaining, 2);
});

test("class order matches embedded ONNX metadata", () => {
  const meta = readFileSync("models/models/field_object_detection.onnx").subarray(-1600).toString();
  const names = readFileSync("models/models/field_class_names.txt","utf8").trim().split(/\r?\n/);
  assert.equal(names.length, 81);
  names.forEach((name, i) => assert.ok(meta.includes(i + ": '" + name + "'")));
});

test("YOLOv8 consumes probabilities, including class zero, without another sigmoid", () => {
  const output = { dims: [1,6,2], data: [5,4,5,4,6,2,6,2,0.8,0,0.1,0.2] };
  assert.deepEqual(decodeBoxes(output, 2, 0.3), [{ x:2, y:2, w:6, h:6, score:0.8, cls:0 }]);
  assert.throws(() => decodeBoxes(output, 1, 0.3));
});

import { describeIssue, validRecipe } from "../recipes.js";

test("R5 with 44 cells diagnoses Auram and respects an alternative server recipe", () => {
  const anchors = {"-4,4":"alienis", "-2,-2":"praecantatio", "4,-4":"cognitio", "2,2":"auram"};
  const grid = new Map();
  const columns = ["10111","110111","1000110","11010111","011111011","11010111","1010011","110111","11011"];
  columns.forEach((column, i) => [...column].forEach((value, j) => {
    const key = [i-4, j-Math.min(i,4)].join(",");
    grid.set(key, { active: value === "1", aspect: anchors[key] });
  }));
  const blocked = new Set(["aer", "praecantatio", "tenebrae", "perditio"]);
  const result = solve({ grid, directions, blocked });
  assert.equal(result.remaining, 1);
  assert.deepEqual(result.issues.get("auram"), ["aer", "praecantatio"]);
  assert.equal(describeIssue("auram", result.issues.get("auram")),
    "Невозможно подключить Auram. Все совместимые аспекты заблокированы. Разблокируйте Aer или Praecantatio.");
  const recipes = { ...ASPECT_RECIPES, auram: ["vacuos", "terra"] };
  const custom = solve({ grid, directions, blocked, recipes });
  assert.equal(custom.remaining, 0);
  assert.equal(custom.issues.size, 0);
});

test("adjacent fixed endpoints and reverse recipes prevent false warnings", () => {
  assert.equal(line(["auram", "aer", "terra"], ["aer", "praecantatio"]).issues.size, 0);
  assert.equal(line(["lux", null, "terra"], ["aer", "ignis"]).issues.size, 0);
});

test("recipe validation excludes unknown names, malformed parts and self references", () => {
  assert.ok(validRecipe("auram", []));
  assert.ok(validRecipe("auram", ["terra", "aqua"]));
  assert.ok(validRecipe("auram", ["aqua", "aqua"]));
  assert.ok(!validRecipe("__proto__", []));
  for (const parts of [null, ["aer"], ["auram","aer"], ["unknown","aer"], ["unknown","unknown"]]) {
    assert.ok(!validRecipe("auram", parts));
  }
});

test("a recipe with two identical components is solvable as a single edge", () => {
  const grid = new Map([["0,0", { active: true, aspect: "terra" }], ["1,0", { active: true, aspect: "aer" }]]);
  const recipes = { ...ASPECT_RECIPES, terra: ["aer", "aer"] };
  const result = solve({ grid, directions, recipes, blocked: new Set() });
  assert.equal(result.remaining, 0);
});
