"""Serve the baseline on 8001 and the candidate on 8000, then run with Playwright."""
from statistics import median
from playwright.sync_api import sync_playwright

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path="/usr/bin/chromium")
    ready = {8001: [], 8000: []}
    for _ in range(3):
        for port, times in ready.items():
            page = browser.new_page()
            page.goto(f"http://127.0.0.1:{port}/")
            page.wait_for_selector("#aspects-grid img")
            times.append(round(page.evaluate("performance.now()")))
            page.close()
    for port, times in ready.items():
        print(port, "table ready (ms)", times, median(times), flush=True)
        page = browser.new_page()
        page.route("https://**", lambda route: route.abort())
        page.goto(f"http://127.0.0.1:{port}/")
        page.wait_for_selector("#aspects-grid img")
        samples, generated = page.evaluate("""async () => {
          importText.value = JSON.stringify({
            version: 'full_aspects_4.3', radius: 4, activeCells: [...gridState.keys()],
            aspectCells: ['-4,0:aer', '4,0:terra']
          });
          importBtn.click();
          const times = [];
          for (let i = 0; i < 5; i++) {
            const start = performance.now();
            calculateBtn.click();
            while (calculateBtn.textContent.includes('Отменить')) {
              await new Promise(resolve => setTimeout(resolve, 1));
            }
            times.push(Math.round(performance.now() - start));
          }
          return [times, [...gridState.values()].filter(cell => cell.generated).length];
        }""")
        print(port, "solve (ms)", samples, median(samples), "generated", generated, flush=True)
        page.close()
    browser.close()
