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
  const result = line(["terra", "aer", "lux"]);
  assert.equal(result.remaining, 2);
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
