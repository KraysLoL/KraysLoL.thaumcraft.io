"""Run from the repository root with a local server on port 8000 and Playwright installed."""
import json
import sys
from playwright.sync_api import sync_playwright

url = "http://127.0.0.1:8000/"
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path="/usr/bin/chromium")
    page = browser.new_page(has_touch=True, device_scale_factor=2)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url)
    page.wait_for_selector("#aspects-grid img")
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

    def export():
        page.evaluate("exportBtn.click()")
        return json.loads(page.input_value("#exportText"))

    def load(data):
        page.evaluate("(data)=>{importText.value=JSON.stringify(data);importBtn.click()}", data)

    saved = export()
    assert saved["aspectCells"] == ["0,0:aer"]
    page.click('[data-radius="4"]')
    load(saved)
    assert export() == saved
    assert page.inner_text(".radius-btn.active") == "R3"
    for bad in [None, 42, {"radius": 4.5}, {"aspectCells": [None]},
                {"activeCells": ["9,9"]}, {"aspectCells": ["0,0:unknown"]}]:
        load({**saved, **bad} if isinstance(bad, dict) else bad)
        assert page.get_attribute("#status", "data-type") == "error"
        assert export() == saved

    load({**saved, "aspectCells": ["-1,0:aer", "1,0:ignis"]})
    page.evaluate("calculateBtn.click();calculateBtn.click()")
    assert "отменён" in page.inner_text("#status")
    page.click("#calculateBtn")
    page.wait_for_function("gridState.get('0,0').aspect === 'lux'")
    assert len(export()["aspectCells"]) == 2
    page.click("#clearBtn")
    assert not export()["aspectCells"]
    page.set_input_files("#uploadAspects", {"name":"bad.png","mimeType":"image/png","buffer":b"bad"})
    page.wait_for_selector("#status[data-type=error]")
    assert export()["activeCells"] == saved["activeCells"]
    print("UI, touch, validation, cancellation and worker passed", flush=True)

    page.route("https://cdn.jsdelivr.net/**", lambda route: route.abort())
    page.click("#testR3")
    page.wait_for_function("document.querySelector('#status').textContent.includes('cdn.jsdelivr.net')")
    assert export()["activeCells"] == saved["activeCells"]
    page.unroute("https://cdn.jsdelivr.net/**")
    print("CDN failure handled", flush=True)

    assert not page.locator("#recipes").evaluate("el => el.open")
    page.click("#recipes summary")
    page.wait_for_selector("[data-recipe=auram]")
    assert page.locator("[data-recipe]").count() == 57
    page.fill("#recipeFilter", "Auram")
    row = page.locator("[data-recipe=auram]")
    row.click()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    load({**saved, "activeCells": ["0,0", "1,0"], "aspectCells": ["0,0:auram", "1,0:terra"]})
    page.fill("#filter", "")
    for name in ["aer", "praecantatio"]:
        page.click(f".aspect-item[data-aspect={name}]", button="right")
    page.click("#calculateBtn")
    page.wait_for_function("document.querySelector('#status').textContent.includes('Aer или Praecantatio')")
    page.select_option("#recipeList select >> nth=0", "terra")
    page.select_option("#recipeList select >> nth=1", "vacuos")
    page.click("#recipeList form button:first-of-type")
    assert page.evaluate("getRecipe('auram')") == ["terra", "vacuos"]
    page.click("#calculateBtn")
    page.wait_for_function("document.querySelector('#status').textContent.includes('Сеть построена.')")
    page.reload()
    page.wait_for_selector("#aspects-grid img")
    assert page.evaluate("getRecipe('auram')") == ["terra", "vacuos"]
    page.click("#recipes summary")
    row.click()
    page.click("#recipeList form button[type=button]")
    assert page.evaluate("getRecipe('auram')") == ["praecantatio", "aer"]
    print("Recipe editor, diagnosis, custom graph, reload and reset passed", flush=True)

    if "--onnx" in sys.argv:
        for n, active, aspects in [(3,19,3), (4,33,4), (5,55,6)]:
            page.click(f"#testR{n}")
            page.wait_for_function("document.querySelector('#busy').hidden")
            state = export()
            assert state["radius"] == n - 1, state
            assert len(state["activeCells"]) == active
            assert len(state["aspectCells"]) == aspects
            print("R", n, state["aspectCells"], flush=True)
        page.evaluate("conf.value='0.32';conf.dispatchEvent(new Event('input'))")
        page.wait_for_function("document.querySelector('#status').textContent.includes('распознано')")
        page.goto(url + "models/onnx.html")
        page.set_input_files("#upload", "test_r3.png")
        page.wait_for_function("document.querySelector('#log').textContent.includes('FINAL=')")
        print(page.inner_text("#log"))
    assert not errors, errors
    browser.close()
