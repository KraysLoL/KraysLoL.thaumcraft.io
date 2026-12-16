import { ASPECT_RECIPES } from "./aspectRecipes.js";

function buildGraph(recipes) {
  const graph = new Map(Object.keys(recipes).map(name => [name, new Set()]));
  for (const [name, parts] of Object.entries(recipes)) {
    for (const part of parts) {
      graph.get(name).add(part);
      graph.get(part).add(name);
    }
  }
  return graph;
}

// A blocked aspect can still be a fixed endpoint next to another fixed endpoint.
function blockedAnchors(anchors, neighbors, graph, blocked) {
  const issues = new Map();
  for (const [key, name] of anchors) {
    const compatible = graph.get(name);
    if (neighbors.get(key).some(k => compatible.has(anchors.get(k)))) continue;
    if ([...compatible].every(part => blocked.has(part))) {
      issues.set(name, [...compatible].sort());
    }
  }
  return issues;
}

// Keep one predecessor per aspect per depth. Repetition at another depth is legal.
function* chains(graph, start, end, blocked, limit) {
  const layers = [new Map([[start, null]])];
  for (let depth = 1; depth <= limit; depth++) {
    const next = new Map();
    for (const prev of layers[depth - 1].keys()) {
      if (depth > 1 && blocked.has(prev)) continue;
      for (const name of graph.get(prev)) {
        if (!next.has(name)) next.set(name, prev);
      }
    }
    if (!next.size) return;
    layers.push(next);
    if (!next.has(end)) continue;
    const chain = [end];
    for (let i = depth; i; i--) chain.push(layers[i].get(chain.at(-1)));
    yield chain.reverse();
  }
}

// Reverse BFS gives a lower bound for every prefix of an exact-length path.
function distances(target, neighbors, occupied) {
  const result = new Map([[target, 0]]);
  for (const [key, distance] of result) {
    if (key !== target && occupied.has(key)) continue;
    for (const next of neighbors.get(key)) {
      if (!result.has(next)) result.set(next, distance + 1);
    }
  }
  return result;
}

function exactPath(start, end, length, distances, neighbors, occupied, deadline) {
  const path = new Set([start]);
  let budget = 10000;
  function walk(key, left) {
    if (!left) return key === end;
    if (key === end || --budget < 0 || performance.now() >= deadline) return false;
    for (const next of neighbors.get(key)) {
      if (path.has(next) || (occupied.has(next) && next !== end)) continue;
      if (!(distances.get(next) < left)) continue;
      path.add(next);
      if (walk(next, left - 1)) return true;
      path.delete(next);
    }
    return false;
  }
  return walk(start, length) ? [...path] : null;
}

export function solve({ grid, blocked, directions, recipes = ASPECT_RECIPES }, progress = () => {}) {
  const graph = buildGraph(recipes);
  const deadline = performance.now() + 3000;
  const neighbors = new Map(), occupied = new Map(), added = new Map();
  for (const [key, cell] of grid) {
    if (!cell.active) continue;
    const [x, y] = key.split(",").map(Number);
    neighbors.set(key, directions.map(([dx, dy]) => `${x+dx},${y+dy}`)
      .filter(k => grid.get(k)?.active));
    if (cell.aspect && !cell.generated) occupied.set(key, cell.aspect);
  }
  const [first, ...others] = occupied.keys();
  if (!others.length) throw new Error("Поставьте хотя бы два аспекта");
  const issues = blockedAnchors(occupied, neighbors, graph, blocked);
  const network = new Set([first]), remaining = new Set(others);
  while (remaining.size && performance.now() < deadline) {
    const pairs = [];
    for (const end of remaining) {
      const dist = distances(end, neighbors, occupied);
      for (const start of network) {
        if (dist.has(start)) pairs.push({ start, end, dist, min: dist.get(start) });
      }
    }
    pairs.sort((a, b) => a.min - b.min);
    let connected = false;
    search: for (const { start, end, dist, min } of pairs) {
      const limit = Math.min(min + 25, neighbors.size - occupied.size + 1);
      for (const chain of chains(graph, occupied.get(start), occupied.get(end), blocked, limit)) {
        if (performance.now() >= deadline) break search;
        if (chain.length <= min) continue;
        const path = exactPath(start, end, chain.length - 1, dist, neighbors, occupied, deadline);
        if (!path) continue;
        path.forEach((key, i) => {
          if (!occupied.has(key)) added.set(key, chain[i]);
          occupied.set(key, chain[i]);
          network.add(key);
        });
        remaining.delete(end);
        progress(others.length - remaining.size, others.length);
        connected = true;
        break search;
      }
    }
    if (!connected) break;
  }
  const used = network.size > 1 ? new Set([...network].map(key => occupied.get(key))) : new Set();
  return { added, used, issues, remaining: remaining.size, timedOut: performance.now() >= deadline };
}
