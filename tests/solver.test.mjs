import test from "node:test";
import assert from "node:assert/strict";
import { solve } from "../solver.js";

const directions = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];

test("the sole bridge must be confirmed before it can connect two anchors", () => {
  const grid = new Map([
    ["-1,0", { active: true, aspect: "aer" }],
    ["1,0", { active: true, aspect: "ignis" }],
  ]);
  const input = { grid, directions, blocked: new Set() };
  for (const cell of [null, { active: false }, { active: false, unknown: true },
    { active: true, unknown: true }, { active: true, recovered: true },
    { active: true, unsupported: "astrum" }]) {
    if (cell) grid.set("0,0", cell);
    const result = solve(input);
    assert.equal(result.remaining, 1);
    assert.equal(result.added.size, 0);
  }
  grid.set("0,0", { active: true });
  assert.deepEqual([...solve(input).added], [["0,0", "lux"]]);
});

function assertCompleteNetwork({ grid, blocked, recipes }, result) {
  const occupied = new Map([...grid].filter(([, cell]) => cell.active && cell.aspect && !cell.generated)
    .map(([key, cell]) => [key, cell.aspect]));
  const start = occupied.keys().next().value;
  for (const [key, aspect] of result.added) {
    assert.ok(grid.get(key)?.active, `Inactive placement: ${key}`);
    assert.ok(!occupied.has(key), `Overwritten anchor: ${key}`);
    assert.ok(Object.hasOwn(recipes, aspect) && !blocked.has(aspect), `Forbidden placement: ${aspect}`);
    occupied.set(key, aspect);
  }
  const connected = new Set([start]);
  for (const key of connected) {
    const [x, y] = key.split(",").map(Number);
    const aspect = occupied.get(key);
    for (const [next, other] of occupied) {
      const [nx, ny] = next.split(",").map(Number);
      if (Math.max(Math.abs(nx - x), Math.abs(ny - y), Math.abs(nx - x + ny - y)) !== 1) continue;
      if (recipes[aspect].includes(other) || recipes[other].includes(aspect)) connected.add(next);
    }
  }
  assert.equal(connected.size, occupied.size, "All anchors and placements must be connected by recipe edges");
  assert.equal(result.remaining, 0);
  assert.equal(result.timedOut, false);
}

function chainCase() {
  return {
    grid: new Map([["1,0", "a"], ["-1,1", "b"], ["0,-1", "c"], ["0,0", null]]
      .map(([key, aspect]) => [key, { active: true, aspect }])),
    recipes: {
      ab: ["a", "b"], ac: ["a", "c"], bc: ["b", "c"],
      a: ["hub", "dummy"], b: ["hub", "dummy"], c: ["hub", "dummy"], hub: [], dummy: [],
    },
    blocked: new Set(["dummy"]),
    directions,
  };
}

function pathCase() {
  return {
    grid: new Map([
      ["-2,0", "d"], ["-2,1", null], ["-1,-1", null], ["-1,0", "a"],
      ["-1,1", null], ["0,-1", null], ["0,0", null], ["0,1", "d"],
      ["1,-2", "d"], ["1,1", null], ["2,0", "d"],
    ].map(([key, aspect]) => [key, { active: true, aspect }])),
    recipes: { a: [], b: ["a", "a"], c: ["b", "b"], d: ["c", "c"] },
    blocked: new Set(),
    directions,
  };
}

test("backtracking tries a different aspect chain of the same length", () => {
  const input = chainCase();
  for (const blocked of [input.blocked, new Set(["dummy", "c"])]) {
    const original = structuredClone(input.grid);
    const result = solve({ ...input, blocked });
    assert.deepEqual(input.grid, original);
    assert.equal(result.remaining, 0);
    assert.deepEqual([...result.added], [["0,0", "hub"]]);
    assertCompleteNetwork({ ...input, blocked }, result);
  }
});

test("backtracking tries a different hex path of the same length", () => {
  // With only the first geometric path per length, the anchor at 1,-2
  // remains disconnected even when alternative aspect chains are enabled.
  const input = pathCase();
  const result = solve(input);
  assertCompleteNetwork(input, result);
});

test("all strategies share the three-second deadline", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now += 10);
  const result = solve(pathCase());
  assert.equal(result.timedOut, true);
  assert.ok(result.remaining > 0);
  // Unwinding checks the expired deadline in several suspended frames.
  assert.ok(now >= 3000 && now <= 3150, `Simulated wall time: ${now} ms`);
});
