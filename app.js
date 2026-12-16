import { initRecipes, describeIssue } from "./recipes.js";
import {
  initYOLO, infer, selectBoxes, boxesToImage, preparePreview, drawRecognition,
  getClassNames, MODEL_INFO, RECOGNITION_CONFIG,
} from "./detection.js";
import { ASPECT_RECIPES, ALL_ASPECTS } from "./aspectRecipes.js";
import { reconstructLayout, toFieldState } from "./lattice.js";
import { STATE_VERSION, parseFieldState, createFieldState, recipeOverrides } from "./state.js";
import { buildDatasetRecord } from "./dataset.js";
import {
  createPreviewTimer, isRecognitionStale, resolvePreviewForApply,
} from "./recognitionPreview.js";
window.ASPECT_RECIPES = ASPECT_RECIPES;

const currentUsedAspects = new Set();
let revision = 0;

// Блокировка аспектов (ПКМ по аспекту в таблице аспектов)
const blockedAspects = new Set();

// ---------- История, автосохранение и предпросмотр распознавания ----------
const AUTOSAVE_KEY = "thaumcraft.fieldState.v1";
const HISTORY_LIMIT = 60;
let recipesAPI = null;
let history = [];
let historyIndex = -1;
let autosaveTimer;
let applyingSnapshot = false;
let dragBeforeSnapshot = null;
let pendingRecognition = null;
let appliedDatasetContext = null;
let datasetRequestSeq = 0;
let automaticRecognition = null;
const recognitionPreviewTimer = createPreviewTimer();

// ---------- Ресурсы ----------
// aspectImages должен быть общим для grid.js (отрисовка сетки) и app.js (таблица/селект)
const aspectImages = window.aspectImages instanceof Map ? window.aspectImages : new Map();
window.aspectImages = aspectImages;

// Текущий выбранный аспект в кастомном select
let currentAspect = "aer";

// Радиус (если не задан где-то в другом файле)
let currentRadius = typeof window.currentRadius === "number" ? window.currentRadius : 4;

// ---------- Кэш DOM ----------
const $ = (id) => document.getElementById(id);
const UI = {};

function initUIRefs() {
  UI.log = $("log");

  UI.aspectsGrid = $("aspects-grid");

  UI.selectTrigger = $("selectTrigger");
  UI.selectDropdown = $("selectDropdown");
  UI.selectedText = $("selectedText");
  UI.selectedIcon = $("selectedIcon");

  UI.exportText = $("exportText");
  UI.exportArea = $("exportArea");
  UI.importText = $("importText");

  UI.tooltip = $("aspect-tooltip");
  UI.globalTooltip = $("global-tooltip");

  UI.conf = $("conf");
  UI.confv = $("confv");
  UI.clearRecognitionLog = $("clearRecognitionLog");
  UI.uploadAspects = $("uploadAspects");
  UI.recognitionStage = $("recognitionStage");
  UI.recognitionBase = $("recognitionBase");
  UI.recognitionCanvas = $("recognitionCanvas");
  UI.recognitionControls = $("recognitionControls");
  UI.recognitionSummary = $("recognitionSummary");
  UI.applyRecognitionBtn = $("applyRecognitionBtn");
  UI.cancelRecognitionBtn = $("cancelRecognitionBtn");
  UI.datasetNotice = $("datasetNotice");
  UI.undoBtn = $("undoBtn");
  UI.redoBtn = $("redoBtn");
}

// =========================================================
// HISTORY / AUTOSAVE
// =========================================================

function currentSnapshotString() {
  const gs = getGridState();
  if (!gs) return "";
  return JSON.stringify(createFieldState({
    radius: currentRadius,
    cells: gs,
    blocked: blockedAspects,
    recipes: recipesAPI ? recipesAPI.getOverrides() : recipeOverrides(ASPECT_RECIPES, undefined, ALL_ASPECTS),
    currentAspect,
  }));
}

function updateHistoryButtons() {
  if (UI.undoBtn) UI.undoBtn.disabled = historyIndex <= 0;
  if (UI.redoBtn) UI.redoBtn.disabled = historyIndex < 0 || historyIndex >= history.length - 1;
}

function autosaveNow() {
  clearTimeout(autosaveTimer);
  autosaveTimer = undefined;
  const snapshot = currentSnapshotString();
  if (!snapshot) return;
  try {
    localStorage.setItem(AUTOSAVE_KEY, snapshot);
  } catch {
    // Autosave is best-effort; the field and explicit export keep working.
  }
}

function scheduleAutosave() {
  if (applyingSnapshot) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosaveNow, 200);
}

// Commit a finished user action. "before" is the snapshot taken before it.
function recordSnapshot(before) {
  if (applyingSnapshot) return;
  const after = currentSnapshotString();
  if (!after) return;
  const datasetId = appliedDatasetContext?.id;
  if (before === after && (!datasetId || datasetId === history[historyIndex]?.datasetId)) {
    scheduleAutosave();
    updateHistoryButtons();
    return;
  }
  history = history.slice(0, historyIndex + 1);
  history.push({ state: after, datasetId });
  if (history.length > HISTORY_LIMIT) history.shift();
  historyIndex = history.length - 1;
  updateHistoryButtons();
  scheduleAutosave();
}

function withHistory(action) {
  const before = currentSnapshotString();
  const result = action();
  recordSnapshot(before);
  return result;
}

function resetHistoryBaseline() {
  const baseline = currentSnapshotString();
  history = baseline ? [{ state: baseline }] : [];
  historyIndex = history.length - 1;
  updateHistoryButtons();
}

function clearDatasetContext() {
  automaticRecognition = null;
  appliedDatasetContext = null;
  if (UI.datasetNotice) UI.datasetNotice.textContent = "";
}

function applyParsedState(state, { persistRecipes = true, preserveDataset = false } = {}) {
  // A full replacement (import, autosave, radius change) invalidates an OCR
  // dataset context. Undo/redo preserves it within the same OCR session.
  if (!preserveDataset) clearDatasetContext();
  if (recipesAPI && state.recipesPresent) {
    recipesAPI.setOverrides(state.recipes, { persist: persistRecipes });
  }
  setRadiusInternal(state.radius);
  forEachCell(resetCell);
  const gs = getGridState();
  for (const key of state.activeCells) {
    const cell = gs.get(key);
    if (cell) cell.active = true;
  }
  for (const { key, value } of state.aspectCells) {
    Object.assign(gs.get(key), { active: true, aspect: value, generated: false });
  }
  for (const { key, value } of state.generatedCells) {
    Object.assign(gs.get(key), { active: true, aspect: value, generated: true });
  }
  for (const key of state.unknownCells) {
    const cell = gs.get(key);
    if (cell) cell.unknown = true;
  }
  for (const { key, value } of state.unsupportedCells) {
    Object.assign(gs.get(key), { active: false, aspect: null, generated: false, unsupported: value });
  }
  if (state.blockedPresent) {
    blockedAspects.clear();
    for (const name of state.blocked) blockedAspects.add(name);
  }
  if (state.currentAspect) setCurrentAspect(state.currentAspect, { closeDropdown: true });
  currentUsedAspects.clear();
}

function restoreAutosave() {
  let raw;
  try {
    raw = localStorage.getItem(AUTOSAVE_KEY);
  } catch {
    raw = null;
  }
  if (!raw) return false;
  try {
    applyParsedState(parseFieldState(raw), { persistRecipes: true });
    return true;
  } catch (error) {
    console.warn("Автосохранение поля пропущено:", error.message);
    return false;
  }
}

function undo() {
  automaticRecognition = null;
  if (historyIndex <= 0) return;
  historyIndex--;
  const snapshot = history[historyIndex];
  const keepDataset = appliedDatasetContext?.id === snapshot.datasetId;
  try {
    applyingSnapshot = true;
    applyParsedState(parseFieldState(snapshot.state), { preserveDataset: keepDataset });
  } catch (error) {
    log("Не удалось отменить действие: " + error.message, "error");
    return;
  } finally {
    applyingSnapshot = false;
  }
  updateHistoryButtons();
  refreshUI();
  scheduleAutosave();
  log("Действие отменено.", "info");
}

function redo() {
  automaticRecognition = null;
  if (historyIndex < 0 || historyIndex >= history.length - 1) return;
  historyIndex++;
  const snapshot = history[historyIndex];
  const keepDataset = appliedDatasetContext?.id === snapshot.datasetId;
  try {
    applyingSnapshot = true;
    applyParsedState(parseFieldState(snapshot.state), { preserveDataset: keepDataset });
  } catch (error) {
    log("Не удалось повторить действие: " + error.message, "error");
    return;
  } finally {
    applyingSnapshot = false;
  }
  updateHistoryButtons();
  refreshUI();
  scheduleAutosave();
  log("Действие повторено.", "info");
}

// ---------- ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ДЛЯ БЕЗОПАСНОГО ДОСТУПА К ГЛОБАЛАМ ----------
function getGridState() {
  // gridState должен быть создан в grid.js (или другом файле)
  if (!window.gridState) {
    console.error("gridState не найден. Убедитесь, что grid.js загружен ДО app.js");
    return null;
  }
  return window.gridState;
}

function safeCall(fnName, ...args) {
  const fn = window[fnName];
  if (typeof fn === "function") return fn(...args);
  console.warn(`Функция ${fnName} не найдена`);
  return undefined;
}

// =========================================================
// COMMON HELPERS (refresh / cell ops / iteration)
// =========================================================

function refreshUI() {
  revision++;
  cancelSearch();
  safeCall("redraw");
  scheduleTableRefresh();
  if (pendingRecognition && pendingRecognition.revision !== revision) {
    pendingRecognition.stale = true;
    if (UI.applyRecognitionBtn) UI.applyRecognitionBtn.disabled = true;
    if (UI.recognitionSummary) {
      const base = UI.recognitionSummary.dataset.base || UI.recognitionSummary.textContent;
      UI.recognitionSummary.dataset.base = base;
      UI.recognitionSummary.textContent = base +
        " Поле изменилось после начала распознавания — результат устарел, повторите распознавание.";
    }
  }
}

function clearCell(cell) {
  if (!cell) return;
  cell.aspect = null;
  cell.generated = false;
}

function resetCell(cell) {
  if (!cell) return;
  cell.active = false;
  cell.aspect = null;
  cell.generated = false;
  cell.unknown = false;
  cell.unsupported = null;
}

function forEachCell(callback) {
  const gs = getGridState();
  if (!gs) return;
  for (const cell of gs.values()) callback(cell);
}

function forEachCellEntry(callback) {
  const gs = getGridState();
  if (!gs) return;
  for (const [key, cell] of gs) callback(key, cell);
}

function forEachUserAspectCell(callback) {
  const gs = getGridState();
  if (!gs) return;
  for (const cell of gs.values()) {
    if (cell.aspect && !cell.generated) callback(cell);
  }
}

// =========================================================
// MOUSE / HEX HELPER (унификация координат мыши)
// =========================================================

function getHexFromMouseEvent(e) {
  const canvas = UI.canvas;
  if (!canvas) return null;

  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;

  const mouseX = (e.clientX - rect.left) * scaleX;
  const mouseY = (e.clientY - rect.top) * scaleY;

  return safeCall("pixelToHex", mouseX, mouseY) || null;
}

// =========================================================
// LOG (унификация DOM-элемента лога)
// =========================================================

function createLogElement(msg, type = "info") {
  const div = document.createElement("div");
  div.textContent = msg;
  div.style.marginBottom = "4px";
  div.style.paddingLeft = "6px";

  if (type === "error") {
    div.style.borderLeft = "2px solid #ff7777";
    div.style.color = "#ffb7b7";
  } else if (type === "success") {
    div.style.borderLeft = "2px solid #77ff77";
    div.style.color = "#c6ffb3";
  } else if (type === "warn") {
    div.style.borderLeft = "2px solid #ffcc66";
    div.style.color = "#ffe2a8";
  } else {
    div.style.borderLeft = "2px solid #88aaff";
    div.style.color = "#ddd";
  }

  return div;
}

function log(msg, type = "info") {
  if (!UI.log) {
    console.log(`[${type}] ${msg}`);
    return;
  }
  $("status").textContent = msg;
  $("status").dataset.type = type;
  UI.log.appendChild(createLogElement(msg, type));
  while (UI.log.childElementCount > 100) UI.log.firstElementChild.remove();
  requestAnimationFrame(() => { UI.log.scrollTop = UI.log.scrollHeight; });
}

// =========================================================
// ASPECT SELECTION / BLOCKING (унификация поведения)
// =========================================================

function setCurrentAspect(aspect, { closeDropdown = true, logPickFromTable = false } = {}) {
  const changed = currentAspect !== aspect;
  currentAspect = aspect;
  scheduleTableRefresh();

  if (UI.selectedText) UI.selectedText.textContent = aspect;

  if (UI.selectedIcon) {
    const icon = aspectImages.get(aspect);
    if (icon && icon.src) {
      UI.selectedIcon.src = icon.src;
      UI.selectedIcon.style.display = "inline";
    } else {
      UI.selectedIcon.style.display = "none";
    }
  }

  // select options highlighting (если есть)
  if (UI.selectDropdown) {
    UI.selectDropdown.querySelectorAll(".select-option").forEach((opt) => {
      opt.classList.toggle("selected", opt.getAttribute("data-aspect") === aspect);
    });
  }

  if (closeDropdown && UI.selectDropdown) UI.selectDropdown.classList.remove("show");
  if (changed) scheduleAutosave();

  if (logPickFromTable) log(`✨ Выбран аспект "${aspect}" из таблицы`, "info");
}

function toggleAspectBlock(aspect) {
  const before = currentSnapshotString();
  if (blockedAspects.has(aspect)) {
    blockedAspects.delete(aspect);
    log(`🔓 Разблокирован аспект "${aspect}" (автопостроение разрешено)`, "info");
  } else {
    blockedAspects.add(aspect);
    log(`🔒 Заблокирован аспект "${aspect}" (автопостроение запрещено)`, "info");
  }

  cancelSearch();
  updateAspectsTable();
  recordSnapshot(before);
}

let worker;
function cancelSearch() {
  if (!worker) return;
  worker.onmessage = worker.onerror = null;
  worker.terminate();
  worker = null;
  $("calculateBtn").textContent = "Построить сеть";
}

function connectAllAspects() {
  if (worker) {
    cancelSearch();
    return log("Поиск отменён", "warn");
  }
  const grid = getGridState();
  if (!grid) return;
  try {
    worker = new Worker(new URL("./solver-worker.js", import.meta.url), { type: "module" });
  } catch (error) {
    return log("Поиск недоступен: " + error.message, "error");
  }
  revision++;
  $("calculateBtn").textContent = "Отменить поиск";
  log("Идёт поиск соединений…");
  worker.onerror = () => {
    cancelSearch();
    log("Ошибка запуска поиска. Обновите страницу.", "error");
  };
  worker.onmessage = ({ data }) => {
    if (data.progress) {
      $("calculateBtn").textContent = "Отменить поиск · " + data.progress.join("/");
      return;
    }
    cancelSearch();
    if (data.error) return log(data.error, "error");
    const before = currentSnapshotString();
    currentUsedAspects.clear();
    forEachCell(cell => { if (cell.generated) clearCell(cell); });
    for (const [key, aspect] of data.added) {
      Object.assign(grid.get(key), { aspect, generated: true, unsupported: null });
    }
    for (const aspect of data.used) currentUsedAspects.add(aspect);
    refreshUI();
    recordSnapshot(before);
    if (data.remaining) {
      const reason = data.timedOut ? "Истекло время поиска" : "Сеть построена частично";
      const summary = reason + ". Не подключено: " + data.remaining + ".";
      const hints = [...data.issues].map(([name, parts]) => describeIssue(name, parts));
      log([summary, ...hints].join(" "), "warn");
    } else log("Сеть построена. Добавлено аспектов: " + data.added.size, "success");
  };
  worker.postMessage({ grid, recipes: ASPECT_RECIPES, blocked: blockedAspects, directions: window.getNeighbors() });
}

function clearAllAspects() {
  withHistory(() => {
    forEachCell(clearCell);
    currentUsedAspects.clear();
    refreshUI();
  });
  log("Аспекты удалены", "info");
}

function exportState() {
  const gridState = getGridState();
  if (!gridState) return;

  const data = createFieldState({
    radius: currentRadius,
    cells: gridState,
    blocked: blockedAspects,
    recipes: recipesAPI ? recipesAPI.getOverrides() : recipeOverrides(),
    currentAspect,
  });

  if (UI.exportText) UI.exportText.value = JSON.stringify(data, null, 2);
  if (UI.exportArea) UI.exportArea.style.display = "block";

  log("📦 Состояние экспортировано: клетки, рецепты и блокировки.", "info");
}

function importState() {
  const gridState = getGridState();
  if (!gridState) return;

  const importText = (UI.importText?.value || "").trim();

  if (!importText) {
    log("⚠️ Вставьте JSON состояние в поле импорта.", "error");
    return;
  }

  if (importText.length > 65536) return log("Слишком большой JSON", "error");
  let state;
  try {
    state = parseFieldState(importText);
  } catch (error) {
    return log("Проверьте JSON, версию, радиус, координаты, рецепты и блокировки: " + error.message, "error");
  }
  const before = currentSnapshotString();
  applyParsedState(state);
  recordSnapshot(before);
  refreshUI();
  log(`📥 Состояние загружено (R${currentRadius+1}).`, "success");
}

// =========================================================
// ASPECTS TABLE UI (разбиение на helper'ы, без изменения поведения)
// =========================================================

function applyAspectClasses(div, { isUsed, isUser, isBlocked }) {
  if (isUsed && isUser) div.classList.add("both");
  else if (isUsed) div.classList.add("used");
  else if (isUser) div.classList.add("user-placed");

  if (isBlocked) div.classList.add("blocked");
}

function createAspectIcon(aspect, div) {
  const img = document.createElement("img");
  const aspectImg = aspectImages.get(aspect);

  if (aspectImg && aspectImg.src) {
    img.src = aspectImg.src;
    img.alt = aspect;
    div.appendChild(img);
    return;
  }

  // fallback
  div.style.backgroundColor = "rgba(60, 60, 80, 0.5)";
  const fallback = document.createElement("span");
  fallback.textContent = aspect.substring(0, 2);
  fallback.style.color = "#ddd";
  fallback.style.fontSize = "10px";
  fallback.style.fontWeight = "bold";
  div.appendChild(fallback);
}

function bindAspectItemEvents(div, aspect) {
  // ЛКМ — выбрать аспект
  div.addEventListener("click", () => {
    if ($("blockMode").checked) return toggleAspectBlock(aspect);
    setCurrentAspect(aspect, { closeDropdown: true, logPickFromTable: true });
  });

  // ПКМ — заблокировать/разблокировать аспект для автопостроения
  div.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    toggleAspectBlock(aspect);
    return false;
  });
}

function createAspectItem(aspect, status) {
  const div = document.createElement("button");
  div.setAttribute("aria-label", aspect);
  div.className = "aspect-item";
  div.setAttribute("data-aspect", aspect);

  applyAspectClasses(div, status);
  createAspectIcon(aspect, div);
  bindAspectItemEvents(div, aspect);

  return div;
}

function updateAspectsTable() {
  const gridState = getGridState();
  if (!gridState) return;

  if (!UI.aspectsGrid) return;

  // Собираем актуальные пользовательские аспекты с поля
  const userAspects = new Set();
  forEachUserAspectCell((cell) => userAspects.add(cell.aspect));
  const container = UI.aspectsGrid;
  if (!container.childElementCount) {
    container.replaceChildren(...ALL_ASPECTS.map(name => createAspectItem(name, {})));
  }
  for (const item of container.children) {
    const name = item.dataset.aspect;
    item.setAttribute("aria-label", name + (blockedAspects.has(name) ? " · заблокирован" : ""));
    item.hidden = !name.includes($("filter").value.trim().toLowerCase());
    item.setAttribute("aria-pressed", name === currentAspect);
    item.className = "aspect-item";
    item.classList.toggle("selected", name === currentAspect);
    applyAspectClasses(item, {
      isUsed: currentUsedAspects.has(name),
      isUser: userAspects.has(name),
      isBlocked: blockedAspects.has(name),
    });
  }
}

function initGlobalTooltip() {
  const tooltip = UI.globalTooltip;
  if (!tooltip) return;

  function showTooltip(text, x, y) {
    tooltip.textContent = text;
    tooltip.style.display = "block";
    tooltip.style.left = Math.max(0, Math.min(x+15, innerWidth-tooltip.offsetWidth-5)) + "px";
    tooltip.style.top = y - 35 + "px";
  }

  function hideTooltip() {
    tooltip.style.display = "none";
  }

  const container = UI.aspectsGrid;
  if (!container) return;

  // чтобы не плодить обработчики при повторной инициализации
  if (container._tooltipBound) return;
  container._tooltipBound = true;

  container.addEventListener("mouseover", (e) => {
    const aspectItem = e.target.closest(".aspect-item");
    if (!aspectItem) return;
    const aspect = aspectItem.getAttribute("data-aspect");
    if (!aspect) return;

    const rect = aspectItem.getBoundingClientRect();
    showTooltip(aspect, rect.left + rect.width / 2, rect.top);
  });

  container.addEventListener("mouseout", (e) => {
    const aspectItem = e.target.closest(".aspect-item");
    if (aspectItem) hideTooltip();
  });
}

let tableFrame;
function scheduleTableRefresh() {
  if (tableFrame) return;
  tableFrame = requestAnimationFrame(() => {
    tableFrame = null;
    updateAspectsTable();
  });
}

// =========================================================
// LOAD IMAGES (унификация onload/onerror)
// =========================================================

function loadAspectImages() {
  let loadedCount = 0;

  function finishImageLoading() {
    loadedCount++;
    if (loadedCount === ALL_ASPECTS.length) {
      const missing = [...aspectImages.values()].filter(img => !img).length;
      if (missing) log("Недоступно иконок: " + missing, "warn");
      else log("Поле готово · " + loadedCount + " аспектов", "success");
      initCustomSelect();
      UI.aspectsGrid.replaceChildren();
      initGlobalTooltip();
      window.redraw();
      scheduleTableRefresh();
    }
  }

  ALL_ASPECTS.forEach((aspect) => {
    const img = new Image();
    img.src = `color/${aspect}.png`;

    img.onload = () => {
      aspectImages.set(aspect, img);
      finishImageLoading();
    };

    img.onerror = () => {
      aspectImages.set(aspect, null);
      finishImageLoading();
    };
  });
}

// =========================================================
// CUSTOM SELECT (с setCurrentAspect)
// =========================================================

function initCustomSelect() {
  if (!UI.selectDropdown || !UI.selectedText) return;

  UI.selectDropdown.innerHTML = "";

  ALL_ASPECTS.forEach((aspect) => {
    const option = document.createElement("button");
    option.className = "select-option";
    option.setAttribute("data-aspect", aspect);
    if (aspect === currentAspect) option.classList.add("selected");

    const iconImg = aspectImages.get(aspect);
    if (iconImg) {
      const img = document.createElement("img");
      img.src = iconImg.src;
      img.style.width = "24px";
      img.style.height = "24px";
      img.alt = aspect;
      option.appendChild(img);
    }

    const text = document.createElement("span");
    text.textContent = aspect;
    option.appendChild(text);

    option.addEventListener("click", () => {
      setCurrentAspect(aspect, { closeDropdown: true });
    });

    UI.selectDropdown.appendChild(option);
  });

  // синхронизируем отображение выбранного
  setCurrentAspect(currentAspect, { closeDropdown: false });
}

// =========================================================
// INIT: CANVAS / GRID / CONTROLS (разбитый DOMContentLoaded)
// =========================================================

function initCanvasAndGrid() {
  window.canvas = UI.canvas = $("hexCanvas");
  setRadiusInternal(currentRadius);
  window.resizeCanvas();

  loadAspectImages();
}

function initMouseControls() {
  const canvas = UI.canvas;
  if (!canvas) return;

  // ========== ЛОГИКА ЗАЖАТОЙ ЛКМ ==========
  let isMouseDown = false;
  let currentMode = null;

  function finishDrag() {
    isMouseDown = false;
    currentMode = null;
    if (dragBeforeSnapshot !== null) {
      const before = dragBeforeSnapshot;
      dragBeforeSnapshot = null;
      recordSnapshot(before);
    }
  }

  function updateCellState(key) {
    const gs = getGridState();
    if (!gs || !gs.has(key)) return;

    const cell = gs.get(key);
    if (currentMode === "activate" && !cell.active) {
      cell.active = true;
      cell.unknown = false;
      cell.unsupported = null;
      appliedDatasetContext?.manualActivations.add(key);
      refreshUI();
    } else if (currentMode === "deactivate" && cell.active) {
      cell.active = false;
      currentUsedAspects.clear();
      clearCell(cell);
      refreshUI();
    }
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;

    if ($("place").checked) return placeAspect(e);
    canvas.setPointerCapture(e.pointerId);
    isMouseDown = true;

    const hex = getHexFromMouseEvent(e);
    if (!hex) return;

    const key = `${hex.x},${hex.y}`;

    const gs = getGridState();
    if (gs && gs.has(key)) {
      const cell = gs.get(key);
      currentMode = cell.active ? "deactivate" : "activate";
      dragBeforeSnapshot = currentSnapshotString();
      // Require a direct tap to confirm a question mark.
      const confirming = cell.unknown;
      updateCellState(key);
      if (confirming) currentMode = null;
    }
    e.preventDefault();
  });

  canvas.addEventListener("lostpointercapture", finishDrag);
  canvas.addEventListener("pointerup", finishDrag);
  canvas.addEventListener("pointercancel", finishDrag);

  canvas.addEventListener("pointermove", (e) => {
    if (!isMouseDown || currentMode === null) return;

    const hex = getHexFromMouseEvent(e);
    if (!hex) return;

    const key = `${hex.x},${hex.y}`;
    if (!getGridState()?.get(key)?.unknown) updateCellState(key);
  });

  // ========== ПКМ (установка/удаление аспекта в сетке) ==========
  canvas.addEventListener("contextmenu", placeAspect);
  function placeAspect(e) {
    e.preventDefault();

    const gs = getGridState();
    if (!gs) return false;

    const hex = getHexFromMouseEvent(e);
    if (!hex) return false;

    const key = `${hex.x},${hex.y}`;
    const cell = gs.get(key);
    if (!cell) return false;

    if (!cell.active) {
      log(`❌ Сначала активируйте клетку`, "error");
      return false;
    }

    const before = currentSnapshotString();
    currentUsedAspects.clear();
    if (cell.aspect === currentAspect) {
      const removed = cell.aspect;
      clearCell(cell);
      refreshUI();
      log(`🗑️ Удалён "${removed}" из (${hex.x},${hex.y})`, "info");
      recordSnapshot(before);
      return false;
    }

    Object.assign(cell, {
      aspect: currentAspect, generated: false, unsupported: null,
    });
    refreshUI();
    log(`📌 Установлен "${cell.aspect}" на (${hex.x},${hex.y})`, "info");
    recordSnapshot(before);
    return false;
  }
}

function initCanvasTooltip() {
  const canvas = UI.canvas;
  if (!canvas) return;

  const tooltip = UI.tooltip;
  if (!tooltip) return;

  canvas.addEventListener("mousemove", (e) => {
    const hex = getHexFromMouseEvent(e);
    if (!hex) return;

    const key = `${hex.x},${hex.y}`;
    const gs = getGridState();
    if (!gs) return;

    const cell = gs.get(key);
    if (cell && cell.aspect) {
      tooltip.textContent = cell.aspect;
      tooltip.style.opacity = "1";
      tooltip.style.left = e.clientX + 15 + "px";
      tooltip.style.top = e.clientY - 30 + "px";
    } else {
      tooltip.style.opacity = "0";
    }
  });

  canvas.addEventListener("mouseleave", () => {
    tooltip.style.opacity = "0";
  });
}

function initButtons() {
  $("calculateBtn")?.addEventListener("click", connectAllAspects);

  $("clearBtn")?.addEventListener("click", clearAllAspects);
  UI.undoBtn?.addEventListener("click", undo);
  UI.redoBtn?.addEventListener("click", redo);
  $("saveDatasetBtn")?.addEventListener("click", saveDatasetExample);

  $("exportBtn")?.addEventListener("click", exportState);

  $("copyBtn")?.addEventListener("click", async () => {
    if (!UI.exportText) return;
    UI.exportText.select();
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(UI.exportText.value);
      else if (!document.execCommand("copy")) throw new Error();
    } catch {
      return log("Скопируйте выделенный текст вручную", "warn");
    }
    log("📋 JSON скопирован.", "success");
  });

  $("importBtn")?.addEventListener("click", importState);

}

function setRadiusInternal(radius) {
  currentRadius = window.currentRadius = radius;
  currentUsedAspects.clear();
  window.generateGrid(radius);
  document.querySelectorAll(".radius-btn").forEach(btn => {
    const selected = Number(btn.dataset.radius) === radius;
    btn.classList.toggle("active", selected);
    btn.setAttribute("aria-pressed", selected);
  });
}

function setRadius(radius) {
  const before = currentSnapshotString();
  clearDatasetContext();
  setRadiusInternal(radius);
  recordSnapshot(before);
}

function initRadiusButtons() {
  document.querySelectorAll(".radius-btn").forEach(btn => {
    btn.onclick = () => {
      setRadius(Number(btn.dataset.radius));
      refreshUI();
      log("Размер поля R" + (currentRadius + 1));
    };
  });
}

function initSelectUI() {
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") UI.selectDropdown.classList.remove("show");
  });
  UI.selectTrigger?.addEventListener("click", () => {
    UI.selectDropdown?.classList.toggle("show");
  });

  document.addEventListener("click", (e) => {
    if (
      UI.selectTrigger &&
      !UI.selectTrigger.contains(e.target) &&
      UI.selectDropdown &&
      !UI.selectDropdown.contains(e.target)
    ) {
      UI.selectDropdown.classList.remove("show");
    }
  });
}

// Экспортируем для использования в grid.js
window.scheduleTableRefresh = scheduleTableRefresh;
window.refreshAspectsTable = updateAspectsTable;

// =========================================================
function recogLog(msg, error = false) {
  log("[YOLO] " + msg, error ? "error" : "info");
}

function setPreviewVisibility(visible) {
  if (UI.recognitionStage) UI.recognitionStage.hidden = !visible;
  if (UI.recognitionControls) UI.recognitionControls.hidden = !visible;
}

function layoutSummary(layout, drawnCount) {
  if (!layout?.ok) return layout?.error || "Не удалось восстановить поле.";
  const c = layout.counts;
  const duplicates = Math.max(0, drawnCount - c.scripts - c.merged);
  return `Объектов: ${drawnCount}, дубликатов объединено: ${duplicates}, клеток: ${c.detected}, ` +
    `аспектов: ${c.aspects}, свободных: ${c.free}, знаков script в поле: ${c.blocked}, ` +
    `неизвестных: ${c.unsupported}, отклонено: ${c.rejected}.`;
}

function updatePendingSummary(prefix = "") {
  const pending = pendingRecognition;
  if (!pending || !UI.recognitionSummary) return;
  const summary = layoutSummary(pending.layout, pending.drawn?.detections?.length ?? 0);
  const stale = isRecognitionStale(pending, revision);
  const warning = stale ? " Поле изменилось после начала распознавания — результат устарел, повторите распознавание." : "";
  const base = prefix + summary;
  UI.recognitionSummary.dataset.base = base;
  UI.recognitionSummary.textContent = base + warning;
  UI.applyRecognitionBtn.disabled = stale || !pending.layout?.ok;
  const status = $("status");
  if (status) {
    status.textContent = base + warning;
    status.dataset.type = stale || pending.layout?.counts?.unknown || pending.layout?.counts?.unsupported ? "warn" : "info";
  }
}

function showRecognitionPreview(announce = false, autoApply = true) {
  const pending = pendingRecognition;
  if (!pending) return;
  try {
    const threshold = UI.conf.valueAsNumber;
    preparePreview(pending.result, UI.recognitionBase, UI.recognitionCanvas);
    const drawn = drawRecognition(pending.result, UI.recognitionCanvas, threshold);
    const layout = reconstructLayout(drawn.cells, { aspects: ALL_ASPECTS, maxRadius: 4 });
    pending.threshold = threshold;
    pending.drawn = drawn;
    pending.initialDetections = drawn.detections;
    pending.layout = layout;
    pending.stale = pending.stale || pending.revision !== revision;
    if (!$("manualPreview").checked) {
      if (autoApply && layout.ok) {
        updatePendingSummary("Распознавание: ");
        applyPendingRecognition();
      } else if (!layout.ok) recogLog(layout.error, true);
      return;
    }
    setPreviewVisibility(true);
    updatePendingSummary(layout.ok ? "Предпросмотр: " : "Предпросмотр невозможен: ");
    if (announce) {
      if (!layout.ok) recogLog("Предпросмотр невозможен: " + layout.error, true);
      else recogLog("Предпросмотр готов. Проверьте результат и нажмите «Применить к полю».");
    }
  } catch (error) {
    pendingRecognition = null;
    setPreviewVisibility(false);
    recogLog(error.message, true);
  }
}

function applyPendingRecognition() {
  recognitionPreviewTimer.cancel();
  const resolved = resolvePreviewForApply({
    pending: pendingRecognition,
    revision,
    threshold: UI.conf.valueAsNumber,
    refresh: () => {
      showRecognitionPreview(false, false);
      return pendingRecognition;
    },
  });
  if (resolved.status === "none") return;
  const pending = resolved.pending;
  if (resolved.status === "stale") {
    updatePendingSummary();
    return recogLog("Поле изменилось после предпросмотра. Результат не применён; запустите распознавание заново.", true);
  }
  if (resolved.status === "failed" || !pending) return;
  const layout = pending.layout;
  if (!layout?.ok) return recogLog("Невозможно применить результат: " + (layout?.error || "сетка не восстановлена"), true);

  const before = currentSnapshotString();
  applyParsedState(parseFieldState({ version: STATE_VERSION, ...toFieldState(layout) }));
  appliedDatasetContext = {
    id: Symbol(),
    // Undo restores active/unknown flags. An undetected position can only
    // have been active in this session after an explicit user action.
    manualActivations: new Set(),
    result: pending.result,
    layout,
    fileName: pending.fileName,
    initialDetections: pending.initialDetections || pending.drawn?.detections || [],
    recognition: {
      threshold: pending.threshold,
      iouThreshold: RECOGNITION_CONFIG.iouThreshold,
      maxDetections: RECOGNITION_CONFIG.maxDetections,
      inputSize: MODEL_INFO.inputSize,
      preprocessing: { ...MODEL_INFO.preprocessing },
    },
  };
  pendingRecognition = null;
  setPreviewVisibility(false);
  recordSnapshot(before);
  refreshUI();
  if (!$("manualPreview").checked) {
    const { token, result, fileName } = pending;
    automaticRecognition = { token, result, fileName };
  }
  const c = layout.counts;
  if (UI.datasetNotice) UI.datasetNotice.textContent = "";
  const notice = [
    `📥 Исследование применено · R${layout.radius + 1}`,
    `клеток ${c.detected}`, `аспектов ${c.aspects}`, `свободных ${c.free}`,
    c.unknown ? `пропусков внутри поля: ${c.unknown}` : "",
    c.unsupported ? `неизвестных оставлено неактивными: ${c.unsupported}` : "",
  ].filter(Boolean).join(" · ");
  log(notice + ". Исправления можно сохранить в датасет.", c.unknown || c.unsupported ? "warn" : "success");
}

function cancelPendingRecognition() {
  datasetRequestSeq++;
  recognitionPreviewTimer.cancel();
  pendingRecognition = null;
  setPreviewVisibility(false);
  log("Предпросмотр распознавания отменён; поле не изменено.", "info");
}

function imageToDataUrl(img) {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  canvas.getContext("2d").drawImage(img, 0, 0);
  return canvas.toDataURL("image/png");
}

function saveDatasetExample() {
  if (!appliedDatasetContext) {
    log("Сначала примените результат распознавания, затем при необходимости исправьте поле.", "warn");
    return;
  }
  const gs = getGridState();
  if (!gs) return;
  try {
    const { result, layout, recognition, initialDetections, fileName } = appliedDatasetContext;
    const img = result.img;
    const dataUrl = imageToDataUrl(img);
    const mimeType = /^data:([^;]+)/.exec(dataUrl)?.[1] || "image/png";
    const record = buildDatasetRecord({
      image: {
        fileName: fileName || "recognition.png", mimeType,
        width: img.naturalWidth || img.width, height: img.naturalHeight || img.height,
        dataBase64: dataUrl.slice(dataUrl.indexOf(",") + 1),
      },
      classes: getClassNames(),
      model: { ...MODEL_INFO },
      recognition,
      initialDetections,
      layout,
      finalCells: gs,
      manualActivations: appliedDatasetContext.manualActivations,
    });
    const blob = new Blob([JSON.stringify(record, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `thaumcraft-dataset-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (UI.datasetNotice) {
      UI.datasetNotice.textContent =
        `Сохранено: меток ${record.corrections.labels.length}, удалённых детекций ${record.corrections.removed.length}.`;
    }
    log(`💾 Пример датасета сохранён локально: меток ${record.corrections.labels.length}.`, "success");
  } catch (error) {
    log("Не удалось сохранить пример датасета: " + error.message, "error");
  }
}

// ---------- Привязка YOLO UI (без ReferenceError, если элементов нет) ----------
function initYOLOUI() {
  const inputs = [$("manualPreview"), UI.uploadAspects, $("testR3"), $("testR4"), $("testR5"), UI.conf];
  async function loadImage(src, revoke = false, fileName = "recognition.png") {
    const token = ++datasetRequestSeq;
    automaticRecognition = null;
    recognitionPreviewTimer.cancel();
    pendingRecognition = null;
    setPreviewVisibility(false);
    $("busy").hidden = false;
    inputs.forEach(el => { if (el) el.disabled = true; });
    const expectedRevision = revision;
    const img = new Image();
    try {
      img.src = src;
      await img.decode();
      if (token !== datasetRequestSeq) return;
      if (!(img.width > 0 && img.height > 0)) throw new Error("Изображение имеет нулевой размер");
      if (img.width * img.height > 16777216) throw new Error("Изображение больше 16 Мп");
      await initYOLO(recogLog);
      if (token !== datasetRequestSeq) return;
      recogLog("Распознавание…");
      const result = await infer(img);
      if (token !== datasetRequestSeq) return;
      if (revision !== expectedRevision) {
        recogLog("Поле изменилось во время распознавания. Результат не применён; повторите загрузку.", true);
        return;
      }
      pendingRecognition = {
        token, result, revision: expectedRevision, stale: false, fileName,
        layout: null, drawn: null, initialDetections: [],
      };
      if (!$("manualPreview").checked) automaticRecognition = { token, result, fileName };
      showRecognitionPreview(true);
      if (!$("manualPreview").checked) pendingRecognition = null;
    } catch (e) {
      if (token === datasetRequestSeq) recogLog(e.message, true);
    } finally {
      if (revoke) URL.revokeObjectURL(src);
      if (token === datasetRequestSeq) {
        $("busy").hidden = true;
        inputs.forEach(el => { if (el) el.disabled = false; });
      }
    }
  }

  UI.conf.oninput = () => {
    const conf = UI.conf.valueAsNumber;
    UI.confv.textContent = conf.toFixed(2);
    recognitionPreviewTimer.cancel();
    if (!$("manualPreview").checked && automaticRecognition) {
      pendingRecognition = { ...automaticRecognition, revision, stale: false };
      showRecognitionPreview();
      // A threshold with too few detections leaves the last valid field intact.
      pendingRecognition = null;
    } else if (pendingRecognition) {
      recognitionPreviewTimer.schedule(() => showRecognitionPreview(false));
    }
  };
  $("manualPreview").onchange = () => {
    if ($("manualPreview").checked) {
      if (automaticRecognition) {
        pendingRecognition = { ...automaticRecognition, revision, stale: false };
        showRecognitionPreview();
      }
    } else if (pendingRecognition) {
      setPreviewVisibility(false);
      applyPendingRecognition();
    }
  };
  UI.applyRecognitionBtn.onclick = applyPendingRecognition;
  UI.cancelRecognitionBtn.onclick = cancelPendingRecognition;
  UI.clearRecognitionLog.onclick = () => UI.log.replaceChildren();
  UI.uploadAspects.onchange = () => {
    const file = UI.uploadAspects.files[0];
    UI.uploadAspects.value = "";
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) return recogLog("Файл больше 20 МБ", true);
    loadImage(URL.createObjectURL(file), true, file.name);
  };
  for (const n of [3, 4, 5]) $("testR" + n).onclick = () => loadImage("test_r" + n + ".png", false, "test_r" + n + ".png");
}

// MAIN DOMContentLoaded (разбитый на init-функции)
// =========================================================

document.addEventListener("DOMContentLoaded", () => {
  initUIRefs();

  initCanvasAndGrid();
  initMouseControls();
  initCanvasTooltip();

  initButtons();
  $("filter").oninput = scheduleTableRefresh;
  initSelectUI();
  initRadiusButtons();

  // первичные логи
  log(`📚 Загружено аспектов: ${ALL_ASPECTS.length} (все аддоны).`, "success");
  log(
    `💡 Зажмите ЛКМ и водите по клеткам, чтобы включать/выключать их. ПКМ в сетке — поставить/удалить аспект. ПКМ в таблице аспектов — блокировка для автопостроения.`,
    "info"
  );

  let recipeEditBefore = null;
  recipesAPI = initRecipes(message => {
    forEachCell(cell => { if (cell.generated) clearCell(cell); });
    currentUsedAspects.clear();
    refreshUI();
    recordSnapshot(recipeEditBefore);
    recipeEditBefore = null;
    log(message + " Постройте сеть заново.", "info");
  }, () => {
    recipeEditBefore = currentSnapshotString();
  });

  const restored = restoreAutosave();
  resetHistoryBaseline();
  if (restored) {
    refreshUI();
    log("↩️ Восстановлено сохранённое состояние поля.", "info");
  }
  window.addEventListener("beforeunload", () => { if (autosaveTimer) autosaveNow(); });
  initYOLOUI();
});
