"""Run against the static HTTP server. Add --onnx to exercise the real model."""
import argparse
import base64
import json
from pathlib import Path
from urllib.parse import urljoin

from playwright.sync_api import expect, sync_playwright

from browser_support import launch_chromium, watch_errors

ROOT = Path(__file__).resolve().parents[1]
CDN = "https://cdn.jsdelivr.net/**"


def open_app(page, url):
    page.goto(url)
    expect(page.locator(".aspect-item img")).to_have_count(57)


def export_state(page):
    page.locator("#exportBtn").evaluate("button => button.click()")
    return json.loads(page.locator("#exportText").input_value())


def import_state(page, data):
    page.evaluate("""data => {
        document.querySelector('#importText').value = JSON.stringify(data);
        document.querySelector('#importBtn').click();
    }""", data)


def wait_for_autosave(page, state):
    page.wait_for_function("""state => {
        const saved = JSON.parse(localStorage.getItem('thaumcraft.fieldState.v1'));
        return JSON.stringify(saved) === JSON.stringify(state);
    }""", arg=state)


def check_ui(page, url):
    open_app(page, url)
    assert page.locator(".aspect-item").count() == 57
    assert not page.evaluate("window.ort !== undefined")
    for width in [1280, 820, 360]:
        page.set_viewport_size({"width": width, "height": 800})
        page.wait_for_function("hexCanvas.width === 2 * hexCanvas.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    for radius, count in [(4, 61), (3, 37), (2, 19)]:
        page.click(f'[data-radius="{radius}"]')
        assert page.inner_text("#activeCount") == str(count)
    page.tap("#hexCanvas")
    assert page.inner_text("#activeCount") == "18"
    page.tap("#hexCanvas")
    page.check("#place")
    page.tap("#hexCanvas")
    page.fill("#filter", "ignis")
    page.wait_for_selector(".aspect-item[data-aspect=aer]", state="hidden")
    page.click(".aspect-item[data-aspect=ignis]", button="right")
    page.wait_for_selector(".aspect-item.blocked")
    page.click(".aspect-item.blocked", button="right")

    saved = export_state(page)
    assert saved["aspectCells"] == ["0,0:aer"]
    page.click('[data-radius="4"]')
    import_state(page, saved)
    assert export_state(page) == saved
    assert page.inner_text(".radius-btn.active") == "R3"
    legacy = {key: saved[key] for key in ("radius", "activeCells", "aspectCells")}
    import_state(page, {**legacy, "version": "full_aspects_4.3"})
    assert export_state(page) == saved
    for bad in [None, 42, {"radius": 4.5}, {"aspectCells": [None]},
                {"activeCells": ["9,9"]}, {"aspectCells": ["0,0:unknown"]}]:
        import_state(page, {**saved, **bad} if isinstance(bad, dict) else bad)
        assert page.get_attribute("#status", "data-type") == "error"
        assert export_state(page) == saved

    import_state(page, {**saved, "aspectCells": ["-1,0:aer", "1,0:ignis"]})
    page.evaluate("calculateBtn.click();calculateBtn.click()")
    assert "отменён" in page.inner_text("#status")
    with page.expect_worker() as worker:
        page.click("#calculateBtn")
    assert worker.value.url.endswith("/solver-worker.js"), worker.value.url
    expect(page.locator("#status")).to_contain_text("Сеть построена.")
    solved = export_state(page)
    assert solved["aspectCells"] == ["-1,0:aer", "1,0:ignis"], solved
    assert solved["generatedCells"] == ["0,0:lux"], solved
    assert solved["unknownCells"] == []
    page.click("#clearBtn")
    assert not export_state(page)["aspectCells"]
    page.set_input_files("#uploadAspects", {"name":"bad.png","mimeType":"image/png","buffer":b"bad"})
    page.wait_for_selector("#status[data-type=error]")
    assert export_state(page)["activeCells"] == saved["activeCells"]
    print("UI, touch, validation, cancellation and worker passed", flush=True)

    page.expected_cdn_abort = True
    page.route(CDN, lambda route: route.abort("blockedbyclient"))
    page.click("#testR3")
    page.wait_for_function("document.querySelector('#status').textContent.includes('cdn.jsdelivr.net')")
    assert export_state(page)["activeCells"] == saved["activeCells"]
    page.unroute(CDN)
    page.expected_cdn_abort = False
    print("CDN failure handled", flush=True)

    assert not page.locator("#recipes").evaluate("el => el.open")
    page.click("#recipes summary")
    page.wait_for_selector("[data-recipe=auram]")
    assert page.locator("[data-recipe]").count() == 57
    page.fill("#recipeFilter", "Auram")
    row = page.locator("[data-recipe=auram]")
    row.click()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    import_state(page, {**saved, "activeCells": ["0,0", "1,0"], "aspectCells": ["0,0:auram", "1,0:terra"]})
    page.fill("#filter", "")
    for name in ["aer", "praecantatio"]:
        page.click(f".aspect-item[data-aspect={name}]", button="right")
    page.click("#calculateBtn")
    page.wait_for_function("document.querySelector('#status').textContent.includes('Aer или Praecantatio')")
    row.click()
    components = page.locator("#recipeList form select")
    components.nth(0).select_option("terra")
    components.nth(1).select_option("vacuos")
    page.click("#recipeList form button:first-of-type")
    assert page.evaluate("getRecipe('auram')") == ["terra", "vacuos"]
    page.click("#calculateBtn")
    expect(page.locator("#status")).to_contain_text("Сеть построена.")
    configured = export_state(page)
    import_state(page, {**legacy, "version": "full_aspects_4.3"})
    assert export_state(page) == {**saved, "recipes": configured["recipes"],
                                  "blocked": configured["blocked"]}
    import_state(page, {**configured, "currentAspect": "ordo"})
    configured = export_state(page)
    assert configured["currentAspect"] == "ordo"
    import_state(page, {**configured, "version": "full_aspects_future",
                        "radius": 4, "blocked": [], "recipes": {}, "currentAspect": "ignis"})
    expect(page.locator("#status")).to_contain_text("full_aspects_future")
    assert export_state(page) == configured
    assert page.evaluate("getRecipe('auram')") == ["terra", "vacuos"]
    assert page.locator(".aspect-item.blocked").count() == 2
    before_reload = export_state(page)
    assert before_reload["blocked"] == ["aer", "praecantatio"]
    wait_for_autosave(page, before_reload)
    page.reload()
    page.wait_for_selector("#aspects-grid img")
    assert page.evaluate("getRecipe('auram')") == ["terra", "vacuos"]
    assert export_state(page) == before_reload
    page.click("#recipes summary")
    row.click()
    page.click("#recipeList form button[type=button]")
    assert page.evaluate("getRecipe('auram')") == ["praecantatio", "aer"]
    print("Recipe editor, diagnosis, custom graph, reload and reset passed", flush=True)


# Feed an ONNX-shaped tensor through the real decoder and lattice, while
# keeping session.run pending until the test has performed its UI action.
ORT_FIXTURE = """
({classes, missCenter, centerClass}) => {
    const detections = [];
    for (let x = -2; x <= 2; x++) {
        for (let y = -2; y <= 2; y++) {
            if (Math.abs(x + y) > 2) continue;
            const key = x + ',' + y;
            const names = {'-1,0': 'aer', '1,0': 'ignis', '0,1': 'terra', '2,0': classes[0]};
            // Break every route across column zero. Only the center is
            // uncertain, the rest are script or unsupported obstacles.
            if (missCenter && x === 0 && y !== 0) names[key] = y === -1 ? 'script' : classes[0];
            if (key === '0,0' && centerClass) names[key] = centerClass;
            detections.push([320 + 45 * x, 320 + Math.sqrt(3) * 30 * (y + x / 2),
                             24, 24, classes.indexOf(names[key] || 'free_hex'),
                             key === (missCenter ? '0,0' : '0,1') ? 0.6 : 0.95]);
        }
    }
    const count = detections.length;
    const channels = classes.length + 4;
    const data = new Float32Array(channels * count);
    detections.forEach(([cx, cy, w, h, cls, score], index) => {
        [cx, cy, w, h].forEach((value, channel) => data[channel * count + index] = value);
        data[(4 + cls) * count + index] = score;
    });
    window.ocrFixture = {calls: 0};
    window.ort = {
        env: {wasm: {}},
        Tensor: class {},
        InferenceSession: {create: async () => ({
            run: () => new Promise(resolve => {
                ocrFixture.calls++;
                ocrFixture.release = () => resolve({output0: {dims: [1, channels, count], data}});
            })
        })}
    };
}
"""


def wait_for_preview(page):
    expect(page.locator("#busy")).to_be_hidden(timeout=120_000)
    summary = page.locator("#recognitionSummary")
    assert page.locator("#recognitionControls").is_visible(), page.locator("#status").inner_text()
    expect(summary).to_contain_text("Предпросмотр:")
    expect(page.locator("#applyRecognitionBtn")).to_be_enabled()


def download_dataset(page):
    with page.expect_download() as downloaded:
        page.click("#saveDatasetBtn")
    return json.loads(downloaded.value.path().read_text(encoding="utf-8"))


def dataset_labels(record):
    return {label["key"]: label for label in record["corrections"]["labels"]}


def install_ocr_fixture(page, *, miss_center=False, center_class=None):
    classes = (ROOT / "models/models/field_class_names.txt").read_text(encoding="utf-8").splitlines()
    page.evaluate(ORT_FIXTURE, {"classes": classes, "missCenter": miss_center, "centerClass": center_class})
    return classes


def cell_position(page, x, y):
    canvas = page.locator("#hexCanvas")
    return canvas.evaluate("""(canvas, [x, y]) => {
        const {px, py} = hexToPixel(x, y);
        const {width, height} = canvas.getBoundingClientRect();
        return {x: px * width / canvas.width, y: py * height / canvas.height};
    }""", [x, y])


def tap_cell(page, x, y):
    page.locator("#hexCanvas").tap(position=cell_position(page, x, y))


def right_click_cell(page, x, y):
    page.locator("#hexCanvas").click(position=cell_position(page, x, y), button="right")


def check_automatic_ocr(page, url):
    open_app(page, url)
    install_ocr_fixture(page)
    before = export_state(page)
    page.click("#testR3")
    page.wait_for_function("ocrFixture.calls === 1")
    page.evaluate("ocrFixture.release()")
    expect(page.locator("#status")).to_contain_text("Исследование применено")
    expect(page.locator("#recognitionControls")).to_be_hidden()
    first = export_state(page)
    assert "0,1:terra" in first["aspectCells"]
    page.locator("#conf").fill("0.8")
    updated = export_state(page)
    assert "0,1" not in updated["activeCells"]
    assert page.evaluate("ocrFixture.calls") == 1
    page.click("#undoBtn")
    assert export_state(page) == first
    page.click("#undoBtn")
    assert export_state(page) == before
    page.click("#redoBtn")
    page.click("#redoBtn")
    assert export_state(page) == updated
    tap_cell(page, 0, 1)
    assert "0,1" in export_state(page)["activeCells"]


def check_ocr_regressions(page, url):
    open_app(page, url)
    page.check('#manualPreview')
    classes = install_ocr_fixture(page)

    page.click("#testR3")
    page.wait_for_function("ocrFixture.calls === 1")
    tap_cell(page, 0, 0)
    edited = export_state(page)
    assert "0,0" not in edited["activeCells"]
    page.evaluate("ocrFixture.release()")
    expect(page.locator("#busy")).to_be_hidden()
    expect(page.locator("#status")).to_contain_text("Поле изменилось во время распознавания")
    expect(page.locator("#recognitionControls")).to_be_hidden()
    assert export_state(page) == edited

    page.click("#testR3")
    page.wait_for_function("ocrFixture.calls === 2")
    page.evaluate("ocrFixture.release()")
    wait_for_preview(page)
    expect(page.locator("#recognitionSummary")).to_contain_text("аспектов: 3")
    assert export_state(page) == edited
    page.evaluate("""() => {
        const slider = document.querySelector('#conf');
        slider.value = '0.8';
        slider.dispatchEvent(new Event('input'));
        document.querySelector('#applyRecognitionBtn').click();
    }""")
    expect(page.locator("#recognitionControls")).to_be_hidden()
    applied = export_state(page)
    assert applied["aspectCells"] == ["-1,0:aer", "1,0:ignis"], applied
    assert applied["unsupportedCells"] == [f"2,0:{classes[0]}"], applied
    assert "0,0" in applied["activeCells"]
    assert applied["unknownCells"] == ["0,1"] and "0,1" not in applied["activeCells"]
    assert page.evaluate("ocrFixture.calls") == 2

    page.click("#datasetPanel summary")
    original = download_dataset(page)
    assert original["format"] == "thaumcraft-research-dataset-v1"
    assert original["image"]["fileName"] == "test_r3.png"
    assert base64.b64decode(original["image"]["dataBase64"]).startswith(b"\x89PNG\r\n\x1a\n")
    assert original["recognition"]["threshold"] == 0.8
    zero = [item for item in original["initialDetections"] if item["classId"] == 0]
    assert len(zero) == 1 and zero[0]["className"] == classes[0], zero
    labels = dataset_labels(original)
    assert labels["2,0"]["pixelBox"] == zero[0]["pixelBox"]
    assert labels["0,0"]["className"] == "free_hex"
    assert "0,1" not in labels

    # Remove an outer free cell by hand and verify the downloaded correction.
    tap_cell(page, 0, -2)
    corrected_state = export_state(page)
    assert "0,-2" not in corrected_state["activeCells"]
    corrected = download_dataset(page)
    assert corrected["initialDetections"] == original["initialDetections"]
    assert dataset_labels(corrected) == {key: value for key, value in labels.items() if key != "0,-2"}
    assert [(item["key"], item["className"]) for item in corrected["corrections"]["removed"]] == [
        ("0,-2", "free_hex"),
    ]

    page.click("#undoBtn")
    assert export_state(page) == applied
    assert download_dataset(page)["corrections"] == original["corrections"]
    page.click("#redoBtn")
    assert export_state(page) == corrected_state
    assert download_dataset(page)["corrections"] == corrected["corrections"]

    page.click("#calculateBtn")
    expect(page.locator("#status")).to_contain_text("Сеть построена.")
    solved = export_state(page)
    assert solved["generatedCells"] == ["0,0:lux"], solved
    assert solved["aspectCells"] == applied["aspectCells"]
    assert solved["unknownCells"] == ["0,1"]
    assert download_dataset(page)["corrections"] == corrected["corrections"]
    wait_for_autosave(page, solved)
    page.reload()
    expect(page.locator(".aspect-item img")).to_have_count(57)
    assert export_state(page) == solved
    print("OCR inference and threshold races, dataset download, history and autosave passed", flush=True)


def check_recovered_label(page, url):
    open_app(page, url)
    page.check('#manualPreview')
    install_ocr_fixture(page, miss_center=True)
    page.locator("#conf").fill("0.8")
    page.click("#testR3")
    page.wait_for_function("ocrFixture.calls === 1")
    page.evaluate("ocrFixture.release()")
    wait_for_preview(page)
    page.click("#applyRecognitionBtn")
    applied = export_state(page)
    assert applied["unknownCells"] == ["0,0"], applied
    assert all(not key.startswith("0,") for key in applied["activeCells"])
    page.click("#datasetPanel summary")
    labels = dataset_labels(download_dataset(page))
    assert "0,0" not in labels and "0,-1" not in labels
    right_click_cell(page, 0, 0)
    assert export_state(page) == applied
    page.click("#calculateBtn")
    expect(page.locator("#status")).to_contain_text("Не подключено: 1")
    assert export_state(page) == applied
    assert dataset_labels(download_dataset(page)) == labels
    page.click("#clearBtn")
    assert export_state(page)["unknownCells"] == ["0,0"]
    assert "0,0" not in dataset_labels(download_dataset(page))
    page.click("#undoBtn")
    assert export_state(page) == applied

    tap_cell(page, 0, 0)
    confirmed = export_state(page)
    assert confirmed["unknownCells"] == [] and "0,0" in confirmed["activeCells"]
    manual = dataset_labels(download_dataset(page))["0,0"]
    assert (manual["className"], manual["source"]) == ("free_hex", "manual")
    page.click("#undoBtn")
    assert export_state(page) == applied
    assert dataset_labels(download_dataset(page)) == labels
    page.click("#redoBtn")
    assert export_state(page) == confirmed
    page.click("#calculateBtn")
    expect(page.locator("#status")).to_contain_text("Сеть построена.")
    solved = export_state(page)
    assert solved["generatedCells"] == ["0,0:lux"]
    assert dataset_labels(download_dataset(page))["0,0"] == manual
    page.click("#clearBtn")
    assert dataset_labels(download_dataset(page))["0,0"] == manual

    # A published 5.0 save could contain a solution through a geometric guess.
    solved.pop("unknownCells")
    import_state(page, {**solved, "recoveredCells": ["0,0"]})
    assert export_state(page) == applied
    wait_for_autosave(page, applied)
    page.reload()
    expect(page.locator(".aspect-item img")).to_have_count(57)
    assert export_state(page) == applied
    print("Blocked OCR bridge, manual confirmation, dataset, history and legacy migration passed", flush=True)


def check_selected_aspect_autosave(page, url):
    open_app(page, url)
    before = export_state(page)
    assert page.is_disabled("#undoBtn") and page.is_disabled("#redoBtn")
    page.click("#selectTrigger")
    page.click(".select-option[data-aspect=ignis]")
    after = export_state(page)
    assert after == {**before, "currentAspect": "ignis"}, (before, after)
    # Selection is not a field edit, so it must not create a history entry.
    assert page.is_disabled("#undoBtn") and page.is_disabled("#redoBtn")
    wait_for_autosave(page, after)
    page.reload()
    page.wait_for_selector("#aspects-grid img")
    restored = export_state(page)
    assert restored == after, f"Selected aspect was not restored: {after} -> {restored}"
    assert page.inner_text("#selectedText") == "ignis"


def check_manual_corrected_label(page, url):
    open_app(page, url)
    page.check("#manualPreview")
    install_ocr_fixture(page, center_class="terra")
    page.locator("#conf").fill("0.8")
    page.click("#testR3")
    page.wait_for_function("ocrFixture.calls === 1")
    page.evaluate("ocrFixture.release()")
    wait_for_preview(page)
    page.click("#applyRecognitionBtn")
    assert "0,0:terra" in export_state(page)["aspectCells"]
    page.click("#datasetPanel summary")
    detected = dataset_labels(download_dataset(page))["0,0"]
    assert (detected["className"], detected["source"]) == ("terra", "model"), detected

    # Select terra and right-click the center cell to make it a manual free_hex.
    page.click(".aspect-item[data-aspect=terra]")
    right_click_cell(page, 0, 0)
    manual_state = export_state(page)
    assert "0,0" in manual_state["activeCells"], manual_state
    assert "0,0:terra" not in manual_state["aspectCells"], manual_state
    manual = dataset_labels(download_dataset(page))["0,0"]
    assert (manual["className"], manual["source"]) == ("free_hex", "manual"), manual

    page.click("#undoBtn")
    assert dataset_labels(download_dataset(page))["0,0"] == detected
    page.click("#redoBtn")
    assert export_state(page) == manual_state
    assert dataset_labels(download_dataset(page))["0,0"] == manual

    page.click("#calculateBtn")
    expect(page.locator("#status")).to_contain_text("Сеть построена.")
    assert export_state(page)["generatedCells"] == ["0,0:lux"]
    solved = dataset_labels(download_dataset(page)).get("0,0")
    assert solved == manual, f"Manual label at 0,0 changed after solve: {manual} -> {solved}"

    page.click("#undoBtn")
    assert export_state(page) == manual_state
    assert dataset_labels(download_dataset(page)).get("0,0") == manual
    page.click("#redoBtn")
    assert export_state(page)["generatedCells"] == ["0,0:lux"]
    assert dataset_labels(download_dataset(page)).get("0,0") == manual

    # Evict the OCR baseline and the pre-solver correction from the 60 snapshots.
    page.evaluate("""() => {
        for (let i = 0; i < 66; i++) {
            document.querySelector('.aspect-item[data-aspect=aqua]')
                .dispatchEvent(new MouseEvent('contextmenu', {bubbles: true}));
        }
    }""")
    assert dataset_labels(download_dataset(page))["0,0"] == manual
    page.click("#undoBtn")
    assert dataset_labels(download_dataset(page))["0,0"] == manual
    page.click("#redoBtn")
    assert dataset_labels(download_dataset(page))["0,0"] == manual
    page.click("#undoBtn")
    page.click(".aspect-item[data-aspect=ordo]", button="right")
    expect(page.locator("#redoBtn")).to_be_disabled()
    for _ in range(2):
        page.click("#calculateBtn")
        expect(page.locator("#status")).to_contain_text("Сеть построена.")
        assert export_state(page)["generatedCells"] == ["0,0:lux"]
        assert dataset_labels(download_dataset(page))["0,0"] == manual

    # A new image starts a new context, even when two applications yield the same field.
    for call, name in [(2, "second.png"), (3, "third.png")]:
        png = base64.b64decode(download_dataset(page)["image"]["dataBase64"])
        page.set_input_files("#uploadAspects", {"name": name, "mimeType": "image/png", "buffer": png})
        page.wait_for_function("calls => ocrFixture.calls === calls", arg=call)
        page.evaluate("ocrFixture.release()")
        wait_for_preview(page)
        page.click("#applyRecognitionBtn")
        record = download_dataset(page)
        assert record["image"]["fileName"] == name
        assert dataset_labels(record)["0,0"] == detected
        if call == 2:
            previous_field = export_state(page)
        else:
            assert export_state(page) == previous_field

    for action in ["#undoBtn", "#redoBtn"]:
        page.click(action)
        assert export_state(page) == previous_field
        page.click("#saveDatasetBtn")
        expect(page.locator("#status")).to_contain_text("Сначала примените результат")

    page.click("#testR3")
    page.wait_for_function("ocrFixture.calls === 4")
    page.evaluate("ocrFixture.release()")
    wait_for_preview(page)
    page.click("#applyRecognitionBtn")
    assert download_dataset(page)["image"]["fileName"] == "test_r3.png"
    import_state(page, export_state(page))
    page.click("#saveDatasetBtn")
    expect(page.locator("#status")).to_contain_text("Сначала примените результат")
    print("Manual dataset labels, history eviction, branching, repeat solve and OCR context passed",
          flush=True)


def check_onnx(page, url):
    open_app(page, url)
    examples = [
        # Missing outlines checked on the source PNGs, independent of detections.
        (3, set(), ["-2,2:cognitio", "0,-2:fabrico", "2,0:alienis"]),
        (4, {"-3,1", "-1,0", "1,-1", "1,1"},
         ["-3,3:auram", "-2,-1:permutatio", "2,1:praecantatio", "3,-3:motus"]),
        (5, {"-1,1", "-1,3", "0,2", "2,-4", "2,1", "3,0"},
         ["-4,0:lucrum", "-4,4:fabrico", "0,-4:auram",
          "0,4:machina", "4,-4:permutatio", "4,0:cognitio"]),
    ]
    page.click("#datasetPanel summary")
    for n, holes, aspects in examples:
        active = {f"{x},{y}" for x in range(1-n, n) for y in range(1-n, n)
                  if abs(x + y) < n} - holes
        previous = export_state(page)
        page.click(f"#testR{n}")
        expect(page.locator("#status")).to_contain_text("Исследование применено", timeout=120_000)
        expect(page.locator("#recognitionControls")).to_be_hidden()
        state = export_state(page)
        assert state["radius"] == n - 1, state
        assert state["aspectCells"] == aspects, state
        assert not state["generatedCells"], state
        assert set(state["activeCells"]) == active, state
        assert page.inner_text("#activeCount") == str(len(active))
        scripted = {"1,-1"} if n == 4 else set()
        assert set(state["unknownCells"]) == holes - scripted, state
        record = download_dataset(page)
        labels = dataset_labels(record)
        assert set(labels) == active
        expected = dict(entry.split(":") for entry in aspects)
        for key in active:
            assert labels[key]["className"] == expected.get(key, "free_hex")
            assert labels[key]["source"] == "model"
        page.click("#calculateBtn")
        expect(page.locator("#calculateBtn")).to_have_text("Построить сеть", timeout=10_000)
        solved = export_state(page)
        assert solved["aspectCells"] == aspects
        assert set(solved["activeCells"]) == active
        assert solved["unknownCells"] == state["unknownCells"]
        generated = {entry.split(":")[0] for entry in solved["generatedCells"]}
        assert generated and generated <= active - set(expected), solved
        assert dataset_labels(download_dataset(page)) == labels
        if n == 3:
            # Crossing the OCR session boundary intentionally drops the image.
            page.click("#undoBtn")
            assert export_state(page) == state
            page.click("#undoBtn")
            assert export_state(page) == previous
            page.click("#redoBtn")
            assert export_state(page) == state
        print(f"R{n}: {len(state['activeCells'])} active cells, {state['aspectCells']}", flush=True)

    previous = export_state(page)
    page.check("#manualPreview")
    page.click("#testR3")
    wait_for_preview(page)
    page.click("#cancelRecognitionBtn")
    expect(page.locator("#recognitionControls")).to_be_hidden()
    assert export_state(page) == previous

    page.goto(urljoin(url, "models/onnx.html"))
    page.set_input_files("#upload", ROOT / "test_r3.png")
    result = page.locator("#log > div").filter(has_text="FINAL=")
    expect(result).to_have_count(1, timeout=120_000)
    assert int(result.inner_text().removeprefix("FINAL=")) > 0
    page.locator("#conf").fill("0.32")
    expect(result).to_have_count(2)
    print("ONNX diagnostic page and cached threshold redraw passed", flush=True)


def run_check(browser, check, url):
    page = browser.new_page(has_touch=True, device_scale_factor=2)
    errors = watch_errors(page)
    try:
        check(page, url)
    except Exception as error:
        if errors:
            raise AssertionError("Browser errors:\n" + "\n".join(errors)) from error
        raise
    else:
        assert not errors, errors
    finally:
        page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8000/")
    parser.add_argument("--onnx", action="store_true")
    parser.add_argument("--recovered-labels", action="store_true",
                        help="check a blocked bridge, manual confirmation and migration of legacy saves")
    parser.add_argument("--manual-labels", action="store_true",
                        help="also check manual labels across solving, history eviction and OCR changes")
    args = parser.parse_args()
    url = args.url.rstrip("/") + "/"
    with sync_playwright() as playwright:
        browser = launch_chromium(playwright)
        try:
            run_check(browser, check_ui, url)
            run_check(browser, check_automatic_ocr, url)
            run_check(browser, check_ocr_regressions, url)
            run_check(browser, check_selected_aspect_autosave, url)
            if args.onnx:
                run_check(browser, check_onnx, url)
            if args.recovered_labels:
                run_check(browser, check_recovered_label, url)
            if args.manual_labels:
                run_check(browser, check_manual_corrected_label, url)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
