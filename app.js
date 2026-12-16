import { initRecipes, describeIssue } from "./recipes.js";
import { initYOLO, infer, renderRecognition } from "./detection.js";
import { ASPECT_RECIPES, ALL_ASPECTS } from "./aspectRecipes.js";
window.ASPECT_RECIPES = ASPECT_RECIPES;

const currentUsedAspects = new Set();
let revision = 0;

// Блокировка аспектов (ПКМ по аспекту в таблице аспектов)
const blockedAspects = new Set();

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
  UI.recognitionCanvas = $("recognitionCanvas");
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

  if (logPickFromTable) log(`✨ Выбран аспект "${aspect}" из таблицы`, "info");
}

function toggleAspectBlock(aspect) {
  if (blockedAspects.has(aspect)) {
    blockedAspects.delete(aspect);
    log(`🔓 Разблокирован аспект "${aspect}" (автопостроение разрешено)`, "info");
  } else {
    blockedAspects.add(aspect);
    log(`🔒 Заблокирован аспект "${aspect}" (автопостроение запрет)`, "info");
  }

  cancelSearch();
  updateAspectsTable();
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
    currentUsedAspects.clear();
    forEachCell(cell => { if (cell.generated) clearCell(cell); });
    for (const [key, aspect] of data.added) {
      Object.assign(grid.get(key), { aspect, generated: true });
    }
    for (const aspect of data.used) currentUsedAspects.add(aspect);
    refreshUI();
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
  forEachCell(clearCell);
  currentUsedAspects.clear();
  refreshUI();
  log("Аспекты удалены", "info");
}

function exportState() {
  const gridState = getGridState();
  if (!gridState) return;

  const activeCells = [];
  const aspectCells = [];

  forEachCellEntry((key, cell) => {
    if (cell.active) activeCells.push(key);
    if (cell.aspect && !cell.generated) aspectCells.push(`${key}:${cell.aspect}`);
  });

  const data = {
    version: "full_aspects_4.3",
    radius: currentRadius,
    activeCells,
    aspectCells,
  };

  if (UI.exportText) UI.exportText.value = JSON.stringify(data, null, 2);
  if (UI.exportArea) UI.exportArea.style.display = "block";

  log("📦 Состояние экспортировано (только пользовательские аспекты).", "info");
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
  try {
    const data = JSON.parse(importText);
    const { radius = 4, activeCells, aspectCells = [] } = data;
    if (typeof data.version !== "string" || !data.version.startsWith("full_aspects") ||
        !Number.isInteger(radius) || radius < 2 || radius > 9 ||
        !Array.isArray(activeCells) || !Array.isArray(aspectCells)) throw new Error();
    const valid = key => {
      if (typeof key !== "string" || !/^-?\d+,-?\d+$/.test(key)) return false;
      const [x, y] = key.split(",").map(Number);
      return key === `${x},${y}` && Math.max(Math.abs(x), Math.abs(y), Math.abs(x+y)) <= radius;
    };
    if (!activeCells.every(valid)) throw new Error();
    const placed = new Map();
    for (const entry of aspectCells) {
      const [key, aspect, extra] = entry.split(":");
      if (extra !== undefined || !valid(key) || !ALL_ASPECTS.includes(aspect) || placed.has(key))
        throw new Error();
      placed.set(key, aspect);
    }
    setRadius(radius);
    forEachCell(resetCell);
    for (const key of activeCells) gridState.get(key).active = true;
    for (const [key, aspect] of placed) Object.assign(gridState.get(key), { active: true, aspect });
  } catch {
    return log("Проверьте JSON, версию, радиус, координаты и названия аспектов", "error");
  }

  refreshUI();
  log(`📥 Состояние загружено (R${currentRadius+1})`, "success");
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
  setRadius(currentRadius);
  window.resizeCanvas();

  loadAspectImages();
}

function initMouseControls() {
  const canvas = UI.canvas;
  if (!canvas) return;

  // ========== ЛОГИКА ЗАЖАТОЙ ЛКМ ==========
  let isMouseDown = false;
  let currentMode = null;

  function updateCellState(key) {
    const gs = getGridState();
    if (!gs || !gs.has(key)) return;

    const cell = gs.get(key);
    if (currentMode === "activate" && !cell.active) {
      cell.active = true;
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
      updateCellState(key);
    }
    e.preventDefault();
  });

  canvas.addEventListener("lostpointercapture", () => {
    isMouseDown = false;
    currentMode = null;
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!isMouseDown || currentMode === null) return;

    const hex = getHexFromMouseEvent(e);
    if (!hex) return;

    const key = `${hex.x},${hex.y}`;
    updateCellState(key);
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

    if (cell && cell.active) {
      currentUsedAspects.clear();
      // ЕСЛИ В КЛЕТКЕ УЖЕ ЕСТЬ ТАКОЙ ЖЕ АСПЕКТ — УДАЛЯЕМ
      if (cell.aspect === currentAspect) {
        const removed = cell.aspect;
        clearCell(cell);

        refreshUI();
        log(`🗑️ Удалён "${removed}" из (${hex.x},${hex.y})`, "info");
        return false;
      }

      // ИНАЧЕ СТАВИМ ТЕКУЩИЙ
      cell.aspect = currentAspect;
      cell.generated = false;

      refreshUI();
      log(`📌 Установлен "${cell.aspect}" на (${hex.x},${hex.y})`, "info");
    } else if (cell && !cell.active) {
      log(`❌ Сначала активируйте клетку`, "error");
    }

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

function setRadius(radius) {
  currentRadius = window.currentRadius = radius;
  currentUsedAspects.clear();
  window.generateGrid(radius);
  document.querySelectorAll(".radius-btn").forEach(btn => {
    const selected = Number(btn.dataset.radius) === radius;
    btn.classList.toggle("active", selected);
    btn.setAttribute("aria-pressed", selected);
  });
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

function buildResearchFromDetections(items) {
  // Estimate the lattice from cell centres, independent of screenshot margins.
  const cells = items.filter(item => item.cls === "free_hex" || ALL_ASPECTS.includes(item.cls));
  if (cells.length !== items.length) {
    const unknown = items.filter(item => !cells.includes(item)).map(item => item.cls);
    log("Нет рецептов для " + [...new Set(unknown)].join(", ") + ". Проверьте поле.", "warn");
  }
  const nearest = cells.map(a => Math.min(...cells.filter(b => b !== a)
    .map(b => Math.hypot(a.x - b.x, a.y - b.y)))).sort((a, b) => a - b);
  const step = nearest[Math.floor(nearest.length / 2)];
  if (cells.length < 4 || !(step > 0)) return log("Не удалось определить сетку", "warn");

  const xs = cells.map(c => c.x), ys = cells.map(c => c.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const mapped = new Map();
  let radius = 2;
  for (const cell of cells) {
    const x = Math.round((cell.x - cx) / (step * Math.sqrt(3) / 2));
    const y = Math.round((cell.y - cy) / step - x / 2);
    const distance = Math.max(Math.abs(x), Math.abs(y), Math.abs(x+y));
    if (distance > 4) continue;
    radius = Math.max(radius, distance);
    const key = x + "," + y;
    if (!mapped.has(key)) mapped.set(key, cell.cls);
  }
  if (mapped.size < 4) return log("Проверьте порог распознавания", "warn");
  setRadius(radius);
  forEachCell(resetCell);
  const aspectCells = [];
  for (const [key, name] of mapped) {
    const cell = getGridState().get(key);
    cell.active = true;
    if (name === "free_hex") continue;
    cell.aspect = name;
    aspectCells.push(key + ":" + name);
  }
  UI.importText.value = JSON.stringify({
    version: "full_aspects_4.3", radius, activeCells: [...mapped.keys()], aspectCells
  }, null, 2);
  refreshUI();
  const skipped = items.length - cells.length;
  const notice = skipped ? " · пропущено без рецепта: " + skipped : "";
  log("📥 Исследование распознано · R" + (radius+1) + " · аспектов " + aspectCells.length + notice,
    skipped ? "warn" : "success");
}

// ---------- Привязка YOLO UI (без ReferenceError, если элементов нет) ----------
function initYOLOUI() {
  let lastResult, timer;
  function showResult(expected) {
    if (expected !== revision) return log("Поле изменилось. Результат не применён.", "warn");
    try {
      const { cells } = renderRecognition(lastResult, UI.recognitionCanvas, UI.conf.valueAsNumber);
      buildResearchFromDetections(cells);
    } catch (e) {
      recogLog(e.message, true);
    }
  }
  const inputs = [UI.uploadAspects, $("testR3"), $("testR4"), $("testR5"), UI.conf];
  async function loadImage(src, revoke = false) {
    clearTimeout(timer);
    $("busy").hidden = false;
    inputs.forEach(el => el.disabled = true);
    lastResult = null;
    const expected = revision;
    const img = new Image();
    try {
      img.src = src;
      await img.decode();
      if (img.width * img.height > 16777216) throw new Error("Изображение больше 16 Мп");
      await initYOLO(recogLog);
      recogLog("Распознавание…");
      lastResult = await infer(img);
      showResult(expected);
    } catch (e) {
      recogLog(e.message, true);
    } finally {
      $("busy").hidden = true;
      if (revoke) URL.revokeObjectURL(src);
      inputs.forEach(el => el.disabled = false);
    }
  }

  UI.conf.oninput = () => {
    const conf = UI.conf.valueAsNumber;
    UI.confv.textContent = conf.toFixed(2);
    clearTimeout(timer);
    if (lastResult) timer = setTimeout(showResult, 120, revision);
  };
  UI.clearRecognitionLog.onclick = () => UI.log.replaceChildren();
  UI.uploadAspects.onchange = () => {
    const file = UI.uploadAspects.files[0];
    UI.uploadAspects.value = "";
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) return recogLog("Файл больше 20 МБ", true);
    loadImage(URL.createObjectURL(file), true);
  };
  for (const n of [3, 4, 5]) $("testR" + n).onclick = () => loadImage("test_r" + n + ".png");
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

  initRecipes(message => {
    forEachCell(cell => { if (cell.generated) clearCell(cell); });
    currentUsedAspects.clear();
    refreshUI();
    log(message + " Постройте сеть заново.", "info");
  });
  initYOLOUI();
});
