import { ALL_ASPECTS, ASPECT_RECIPES as recipes, FULL_ASPECT_RECIPES as defaults } from "./aspectRecipes.js";

const key = "thaumcraft.recipeOverrides.v1";
const title = name => name[0].toUpperCase() + name.slice(1);
const same = (a, b) => [...a].sort().join() === [...b].sort().join();

export function describeIssue(name, parts) {
  const prefix = "Невозможно подключить " + title(name) + ". ";
  if (!parts.length) return prefix + "Нет совместимых аспектов. Проверьте рецепты.";
  const options = new Intl.ListFormat("ru", { type: "disjunction" }).format(parts.map(title));
  return prefix + "Все совместимые аспекты заблокированы. Разблокируйте " + options + ".";
}

export function validRecipe(name, parts) {
  return ALL_ASPECTS.includes(name) && Array.isArray(parts) &&
    (parts.length === 0 || parts.length === 2) &&
    parts.every(part => part !== name && ALL_ASPECTS.includes(part));
}

function icon(name) {
  const img = document.createElement("img");
  img.src = "color/" + name + ".png";
  img.alt = "";
  return img;
}

export function initRecipes(onChange = () => {}, onBeforeChange = () => {}) {
  const panel = document.getElementById("recipes");
  const list = document.getElementById("recipeList");
  const filter = document.getElementById("recipeFilter");
  const reset = document.getElementById("resetRecipes");
  const notice = document.getElementById("recipeNotice");
  const count = document.getElementById("recipeCount");
  const custom = name => !same(recipes[name], defaults[name]);
  let editor;

  try {
    const saved = JSON.parse(localStorage.getItem(key) || "{}");
    if (saved === null || typeof saved !== "object" || Array.isArray(saved)) throw new Error();
    for (const [name, parts] of Object.entries(saved)) {
      if (validRecipe(name, parts)) recipes[name] = [...parts];
      else notice.textContent = "Некорректные рецепты пропущены.";
    }
  } catch {
    notice.textContent = "Не удалось прочитать настройки. Используются стандартные рецепты.";
  }

  function changedNames() {
    return ALL_ASPECTS.filter(custom);
  }

  function updateCount() {
    const changed = changedNames();
    count.textContent = changed.length ? "· изменено " + changed.length : "· " + ALL_ASPECTS.length;
    reset.hidden = !changed.length;
    return changed;
  }

  function persist(changed) {
    try {
      if (changed.length) {
        localStorage.setItem(key, JSON.stringify(Object.fromEntries(changed.map(n => [n, recipes[n]]))));
      } else {
        localStorage.removeItem(key);
      }
      return "";
    } catch {
      return " Не удалось сохранить в браузере. Изменения действуют до перезагрузки.";
    }
  }

  function apply(message) {
    const changed = updateCount();
    const fullMessage = message + persist(changed);
    notice.textContent = fullMessage;
    render();
    onChange(fullMessage);
  }

  function edit(row, name) {
    const closing = row.nextElementSibling === editor;
    editor?.remove();
    if (closing) return;
    editor = document.createElement("form");
    const basic = document.createElement("input");
    basic.type = "checkbox";
    basic.checked = !recipes[name].length;
    const label = document.createElement("label");
    label.append(basic, " Базовый аспект");
    editor.append(label);
    const selects = [0, 1].map(i => {
      const select = document.createElement("select");
      select.setAttribute("aria-label", "Компонент " + (i + 1));
      select.add(new Option("Выбрать…", ""));
      for (const part of ALL_ASPECTS) {
        if (part !== name) select.add(new Option(title(part), part));
      }
      select.required = true;
      select.value = recipes[name][i] || "";
      select.disabled = basic.checked;
      editor.append(select);
      return select;
    });
    basic.onchange = () => selects.forEach(select => select.disabled = basic.checked);
    const save = document.createElement("button");
    save.textContent = "Применить";
    const restore = document.createElement("button");
    restore.type = "button";
    restore.textContent = "Сбросить";
    restore.disabled = !custom(name);
    restore.onclick = () => {
      onBeforeChange();
      recipes[name] = [...defaults[name]];
      apply("Восстановлен рецепт " + title(name) + ".");
    };
    editor.append(save, restore);
    editor.onsubmit = event => {
      event.preventDefault();
      if (!basic.checked && selects.some(select => !select.value)) {
        notice.textContent = "Рецепт не применён: выберите оба компонента или отметьте «Базовый аспект».";
        return;
      }
      const parts = basic.checked ? [] : selects.map(select => select.value);
      if (!validRecipe(name, parts)) {
        notice.textContent = "Рецепт не применён: выберите два допустимых аспекта, отличных от " + title(name) + ".";
        return;
      }
      if (same(parts, recipes[name])) {
        notice.textContent = "Рецепт " + title(name) + " не изменился.";
        return editor.remove();
      }
      onBeforeChange();
      recipes[name] = parts;
      apply("Обновлён рецепт " + title(name) + ".");
    };
    row.after(editor);
    editor.scrollIntoView({ block: "nearest" });
  }

  function render() {
    list.replaceChildren();
    const query = filter.value.trim().toLowerCase();
    for (const name of ALL_ASPECTS) {
      const parts = recipes[name];
      if (![name, ...parts].some(n => n.includes(query))) continue;
      const row = document.createElement("button");
      row.dataset.recipe = name;
      const result = document.createElement("b");
      result.append(icon(name), title(name), custom(name) ? " •" : "");
      const formula = document.createElement("span");
      if (!parts.length) formula.textContent = "Базовый аспект";
      parts.forEach((part, i) => formula.append(i ? " + " : "", icon(part), title(part)));
      row.append(result, formula);
      row.onclick = () => edit(row, name);
      list.append(row);
    }
    if (!list.childElementCount) list.textContent = "Ничего не найдено";
  }

  function getOverrides() {
    return Object.fromEntries(changedNames().map(name => [name, [...recipes[name]]]));
  }

  // Replace all overrides atomically without notifying the caller as a user edit.
  function setOverrides(overrides = {}, { persist: persistChanges = true } = {}) {
    for (const name of ALL_ASPECTS) recipes[name] = [...defaults[name]];
    for (const [name, parts] of Object.entries(overrides || {})) {
      if (validRecipe(name, parts)) recipes[name] = [...parts];
    }
    editor?.remove();
    editor = undefined;
    const changed = updateCount();
    const error = persistChanges ? persist(changed) : "";
    if (panel.open) render();
    else list.replaceChildren();
    notice.textContent = error;
    return error;
  }

  reset.onclick = () => {
    if (!confirm("Сбросить все изменённые рецепты?")) return;
    onBeforeChange();
    for (const name of ALL_ASPECTS) recipes[name] = [...defaults[name]];
    apply("Стандартные рецепты восстановлены.");
  };
  updateCount();
  panel.ontoggle = () => { if (panel.open && !list.childElementCount) render(); };
  filter.oninput = render;

  return { getOverrides, setOverrides, render, updateCount };
}
