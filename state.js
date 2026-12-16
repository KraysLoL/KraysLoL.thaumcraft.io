import { ALL_ASPECTS, FULL_ASPECT_RECIPES, ASPECT_RECIPES } from "./aspectRecipes.js";
import { validRecipe } from "./recipes.js";

export const STATE_VERSION = "full_aspects_5.0";
const SUPPORTED_VERSIONS = new Set([STATE_VERSION, "full_aspects_4.3"]);
const MAX_ITEMS = 1024;
const CLASS_PATTERN = /^[a-z][a-z0-9_]*$/;

export const sameRecipe = (a, b) => [...a].sort().join() === [...b].sort().join();

export function recipeOverrides(recipes = ASPECT_RECIPES, defaults = FULL_ASPECT_RECIPES, aspects = ALL_ASPECTS) {
  const result = {};
  for (const name of aspects) {
    if (!sameRecipe(recipes[name], defaults[name])) result[name] = [...recipes[name]];
  }
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cellCount(radius) {
  return 3 * radius * (radius + 1) + 1;
}

function makeKeyValidator(radius) {
  return key => {
    if (typeof key !== "string" || !/^-?\d+,-?\d+$/.test(key)) return false;
    const [x, y] = key.split(",").map(Number);
    return key === `${x},${y}` &&
      Math.max(Math.abs(x), Math.abs(y), Math.abs(x + y)) <= radius;
  };
}

// Validation is deliberately strict and never mutates the field before the
// whole document, including optional recipes and blocked aspects, is checked.
export function parseFieldState(input, { aspects = ALL_ASPECTS } = {}) {
  let data = input;
  if (typeof input === "string") {
    try { data = JSON.parse(input); }
    catch { throw new Error("Некорректный JSON"); }
  }
  if (!isPlainObject(data)) throw new Error("Состояние должно быть объектом");
  if (typeof data.version !== "string" || !SUPPORTED_VERSIONS.has(data.version)) {
    throw new Error(typeof data.version === "string"
      ? `Неподдерживаемая версия состояния: ${data.version}`
      : "Неподдерживаемая версия состояния");
  }
  const radius = data.radius ?? 4;
  if (!Number.isInteger(radius) || radius < 2 || radius > 9) {
    throw new Error("Радиус должен быть целым числом от 2 до 9");
  }
  if (!Array.isArray(data.activeCells) || data.activeCells.length > MAX_ITEMS ||
      !Array.isArray(data.aspectCells ?? []) || (data.aspectCells ?? []).length > MAX_ITEMS ||
      !Array.isArray(data.generatedCells ?? []) || (data.generatedCells ?? []).length > MAX_ITEMS ||
      !Array.isArray(data.recoveredCells ?? []) || (data.recoveredCells ?? []).length > MAX_ITEMS ||
      !Array.isArray(data.unsupportedCells ?? []) || (data.unsupportedCells ?? []).length > MAX_ITEMS) {
    throw new Error("Списки клеток имеют неверный формат");
  }
  const validKey = makeKeyValidator(radius);
  const knownAspects = new Set(aspects);
  const limit = cellCount(radius);
  if (!data.activeCells.every(validKey)) throw new Error("Недопустимые координаты активной клетки");

  const active = new Set(data.activeCells);
  const placed = new Set();
  const takePlacement = (key, what) => {
    if (!validKey(key) || placed.has(key)) throw new Error(`Конфликт или неверная координата: ${what}`);
    placed.add(key);
  };
  const parseEntries = (entries, what) => entries.map(entry => {
    if (typeof entry !== "string") throw new Error(`Неверная запись в ${what}`);
    const parts = entry.split(":");
    if (parts.length !== 2) throw new Error(`Неверная запись в ${what}`);
    return { key: parts[0], value: parts[1] };
  });

  const aspectCells = parseEntries(data.aspectCells ?? [], "aspectCells");
  for (const { key, value } of aspectCells) {
    takePlacement(key, key);
    if (!knownAspects.has(value)) throw new Error("Неизвестный аспект: " + value);
    active.add(key);
  }
  const generatedCells = parseEntries(data.generatedCells ?? [], "generatedCells");
  for (const { key, value } of generatedCells) {
    takePlacement(key, key);
    if (!knownAspects.has(value)) throw new Error("Неизвестный сгенерированный аспект: " + value);
    active.add(key);
  }
  const recoveredCells = (data.recoveredCells ?? []).filter(entry => {
    if (typeof entry !== "string") throw new Error("Неверная запись в recoveredCells");
    return true;
  });
  const recoveredSet = new Set();
  for (const key of recoveredCells) {
    if (!validKey(key) || recoveredSet.has(key)) {
      throw new Error("Конфликт или неверная координата: " + key);
    }
    recoveredSet.add(key);
    active.add(key);
  }
  const unsupportedCells = parseEntries(data.unsupportedCells ?? [], "unsupportedCells");
  for (const { key, value } of unsupportedCells) {
    if (recoveredSet.has(key)) throw new Error("Конфликт или неверная координата: " + key);
    takePlacement(key, key);
    if (!CLASS_PATTERN.test(value) || knownAspects.has(value) || value === "free_hex" || value === "script") {
      throw new Error("Недопустимый класс объекта: " + value);
    }
    active.delete(key);
  }

  const blocked = data.blocked ?? [];
  if (!Array.isArray(blocked) || blocked.length > MAX_ITEMS ||
      !blocked.every(name => knownAspects.has(name))) {
    throw new Error("Список заблокированных аспектов повреждён");
  }

  const hasRecipes = data.recipes !== undefined || data.recipeOverrides !== undefined;
  const overrides = data.recipes ?? data.recipeOverrides ?? {};
  if (!isPlainObject(overrides)) throw new Error("Список рецептов повреждён");
  const recipeEntries = Object.entries(overrides);
  if (recipeEntries.length > knownAspects.size) throw new Error("Слишком много рецептов");
  const recipes = {};
  for (const [name, parts] of recipeEntries) {
    if (!knownAspects.has(name) || !validRecipe(name, parts)) {
      throw new Error("Некорректный рецепт: " + name);
    }
    recipes[name] = [...parts];
  }
  if (data.version === STATE_VERSION) {
    for (const key of active) {
      if (!validKey(key) || active.size > limit) throw new Error("Слишком много клеток для выбранного радиуса");
    }
  }

  const currentAspect = typeof data.currentAspect === "string" && knownAspects.has(data.currentAspect)
    ? data.currentAspect : null;
  return {
    version: data.version, radius, activeCells: [...active],
    aspectCells, generatedCells, recoveredCells, unsupportedCells,
    blocked: [...new Set(blocked)], blockedPresent: data.blocked !== undefined,
    recipes, recipesPresent: hasRecipes, currentAspect,
  };
}

export function createFieldState({ radius, cells, blocked = [], recipes = {}, currentAspect = null }) {
  const activeCells = [], aspectCells = [], generatedCells = [], recoveredCells = [], unsupportedCells = [];
  for (const [key, cell] of cells) {
    if (cell.active) activeCells.push(key);
    if (cell.active && cell.recovered) recoveredCells.push(key);
    if (cell.aspect) {
      const entry = `${key}:${cell.aspect}`;
      if (cell.generated) generatedCells.push(entry);
      else aspectCells.push(entry);
    } else if (cell.unsupported && !cell.active) {
      unsupportedCells.push(`${key}:${cell.unsupported}`);
    }
  }
  return {
    version: STATE_VERSION, radius, activeCells, aspectCells, generatedCells,
    recoveredCells, unsupportedCells, blocked: [...new Set(blocked)],
    recipes, ...(currentAspect ? { currentAspect } : {}),
  };
}
