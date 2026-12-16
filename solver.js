import { ASPECT_RECIPES } from "./aspectRecipes.js";

const SEARCH_LIMIT_MS = 3000;
const ATTEMPT_LIMIT_MS = 900;
const MAX_BACKTRACKS = 32;
const MAX_VARIANTS_PER_LENGTH = 3;
const MAX_OPTIONS_PER_PAIR = 12;
const MAX_PATH_EXPANSIONS = 10000;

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

// Keep a bounded list of predecessors per aspect and depth. Reconstruct only
// chains that reach the endpoint instead of storing every prefix.
function* chainLayers(graph, start, end, blocked, min, limit, variants, deadline) {
  const layers = [new Map([[start, []]])];
  for (let depth = 1; depth <= limit; depth++) {
    if (performance.now() >= deadline) return;
    const next = new Map();
    for (const prev of layers[depth - 1].keys()) {
      if (depth > 1 && blocked.has(prev)) continue;
      for (const name of graph.get(prev)) {
        const predecessors = next.get(name);
        if (!predecessors) next.set(name, [prev]);
        else if (predecessors.length < variants) predecessors.push(prev);
      }
    }
    if (!next.size) return;
    layers.push(next);
    if (depth >= min && next.has(end)) yield { length: depth, layers };
  }
}

function aspectChains(layers, end, length, variants) {
  const chains = [];
  const chain = new Array(length + 1);
  function walk(name, depth) {
    chain[depth] = name;
    if (depth === 0) {
      chains.push(chain.slice());
      return;
    }
    for (const prev of layers[depth].get(name)) {
      walk(prev, depth - 1);
      if (chains.length >= variants) return;
    }
  }
  walk(end, length);
  return chains;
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

function* exactPaths(start, end, length, distances, neighbors, occupied, variants, deadline) {
  const path = new Set([start]);
  let budget = MAX_PATH_EXPANSIONS;
  let found = 0;
  function* walk(key, left) {
    if (found >= variants || --budget < 0 || performance.now() >= deadline) return;
    if (key === end) {
      if (left === 0) {
        found++;
        yield [...path];
      }
      return;
    }
    for (const next of neighbors.get(key)) {
      if (path.has(next) || (occupied.has(next) && next !== end)) continue;
      if (!(distances.get(next) < left)) continue;
      path.add(next);
      yield* walk(next, left - 1);
      path.delete(next);
      if (found >= variants || budget <= 0 || performance.now() >= deadline) return;
    }
  }
  yield* walk(start, length);
}

function chooseStart(anchors, graph, strategy) {
  if (strategy.start === "last") return anchors.at(-1).key;
  if (strategy.start === "constrained") {
    return [...anchors].sort((a, b) =>
      graph.get(a.name).size - graph.get(b.name).size || a.order - b.order)[0].key;
  }
  if (strategy.start === "rotate") {
    return anchors[(strategy.offset ?? 0) % anchors.length].key;
  }
  return anchors[0].key;
}

function comparePairs(strategy) {
  return (a, b) => {
    const difference = strategy.pair === "farthest" ? b.min - a.min : a.min - b.min;
    return difference || a.end.localeCompare(b.end) || a.start.localeCompare(b.start);
  };
}

// One bounded attempt. backtracking=0 reproduces the original greedy search;
// larger budgets retry alternative chains/pairs when a later anchor gets stuck.
function solveAttempt({ neighbors, anchors, graph, blocked, deadline, progress, strategy }) {
  const baseOccupied = new Map(anchors.map(a => [a.key, a.name]));
  const start = chooseStart(anchors, graph, strategy);
  const initialRemaining = new Set(anchors.map(a => a.key).filter(key => key !== start));
  const total = initialRemaining.size;
  const maxBacktracks = strategy.backtrack ?? 0;
  const variants = maxBacktracks ? MAX_VARIANTS_PER_LENGTH : 1;
  const compare = comparePairs(strategy);
  const canExtend = new Set([...graph].filter(([, adjacent]) =>
    [...adjacent].some(name => !blocked.has(name))).map(([name]) => name));
  let backtracks = 0;
  let best = null;

  function remember(occupied, network, remaining, added) {
    if (!best || remaining.size < best.remaining.size ||
        (remaining.size === best.remaining.size && added.size < best.added.size)) {
      const improved = !best || remaining.size < best.remaining.size;
      best = { occupied, network, remaining, added };
      if (improved) progress(total - remaining.size, total);
    }
  }

  function search(occupied, network, remaining, added) {
    remember(occupied, network, remaining, added);
    if (!remaining.size) return best;
    if (performance.now() >= deadline) return null;
    const pairs = [];
    for (const end of remaining) {
      if (performance.now() >= deadline) return null;
      const dist = distances(end, neighbors, occupied);
      for (const startKey of network) {
        if (dist.has(startKey)) pairs.push({ start: startKey, end, dist, min: dist.get(startKey) });
      }
    }
    pairs.sort(compare);
    pairs: for (const { start: startKey, end, dist, min } of pairs) {
      if (performance.now() >= deadline) return null;
      const startAspect = occupied.get(startKey);
      const endAspect = occupied.get(end);
      // Without a legal intermediate, only a direct edge can work.
      const limit = canExtend.has(startAspect) && canExtend.has(endAspect)
        ? Math.min(min + 25, neighbors.size - occupied.size + 1)
        : 1;
      if (limit < min) continue;
      let options = 0;
      for (const { length, layers } of chainLayers(
        graph, startAspect, endAspect, blocked, min, limit, variants, deadline,
      )) {
        let chains;
        for (const path of exactPaths(startKey, end, length, dist, neighbors, occupied, variants, deadline)) {
          chains ??= aspectChains(layers, endAspect, length, variants);
          for (const chain of chains) {
            if (performance.now() >= deadline) return null;
            const nextOccupied = new Map(occupied);
            const nextNetwork = new Set(network);
            const nextAdded = new Map(added);
            path.forEach((key, i) => {
              if (!nextOccupied.has(key)) nextAdded.set(key, chain[i]);
              nextOccupied.set(key, chain[i]);
              nextNetwork.add(key);
            });
            const nextRemaining = new Set(remaining);
            nextRemaining.delete(end);
            const found = search(nextOccupied, nextNetwork, nextRemaining, nextAdded);
            if (found && !found.remaining.size) return found;
            if (++backtracks > maxBacktracks) return null;
            if (++options >= MAX_OPTIONS_PER_PAIR) continue pairs;
          }
        }
      }
    }
    return null;
  }

  search(baseOccupied, new Set([start]), initialRemaining, new Map());
  return best;
}

const STRATEGIES = [
  { start: "first", pair: "nearest", backtrack: 0 },
  { start: "constrained", pair: "nearest", backtrack: MAX_BACKTRACKS },
  { start: "first", pair: "farthest", backtrack: MAX_BACKTRACKS },
  { start: "last", pair: "nearest", backtrack: MAX_BACKTRACKS },
  { start: "constrained", pair: "farthest", backtrack: MAX_BACKTRACKS },
  { start: "rotate", offset: 1, pair: "nearest", backtrack: MAX_BACKTRACKS },
  { start: "rotate", offset: 2, pair: "nearest", backtrack: MAX_BACKTRACKS },
];

function isPlayable(cell) {
  return cell?.active === true && !cell.unknown && !cell.recovered && !cell.unsupported;
}

export function solve({ grid, blocked, directions, recipes = ASPECT_RECIPES }, progress = () => {}) {
  const startedAt = performance.now();
  const deadline = startedAt + SEARCH_LIMIT_MS;
  const graph = buildGraph(recipes);
  const neighbors = new Map(), anchors = [];
  for (const [key, cell] of grid) {
    if (!isPlayable(cell)) continue;
    const [x, y] = key.split(",").map(Number);
    neighbors.set(key, directions.map(([dx, dy]) => `${x+dx},${y+dy}`)
      .filter(k => isPlayable(grid.get(k))));
    if (cell.aspect && !cell.generated) anchors.push({ key, name: cell.aspect, order: anchors.length });
  }
  if (anchors.length < 2) throw new Error("Поставьте хотя бы два аспекта");
  const occupied = new Map(anchors.map(a => [a.key, a.name]));
  const issues = blockedAnchors(occupied, neighbors, graph, blocked);
  const othersCount = anchors.length - 1;
  let best = null;

  for (const strategy of STRATEGIES) {
    const now = performance.now();
    if (now >= deadline) break;
    const attemptDeadline = Math.min(deadline, now + ATTEMPT_LIMIT_MS);
    const result = solveAttempt({
      neighbors, anchors, graph, blocked, deadline: attemptDeadline,
      progress: (done, total) => progress(Math.min(done, othersCount), total), strategy,
    });
    if (!result) continue;
    if (!best || result.remaining.size < best.remaining.size ||
        (result.remaining.size === best.remaining.size && result.added.size < best.added.size)) {
      best = result;
    }
    if (!best.remaining.size) break;
  }

  const final = best ?? { occupied: occupied, network: new Set([anchors[0].key]), remaining: new Set(anchors.slice(1).map(a => a.key)), added: new Map() };
  const network = final.network;
  const used = network.size > 1 ? new Set([...network].map(key => final.occupied.get(key))) : new Set();
  return {
    added: final.added, used, issues, remaining: final.remaining.size,
    timedOut: performance.now() >= deadline,
  };
}
