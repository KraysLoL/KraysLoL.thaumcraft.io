"""Serve the baseline on 8001 and the candidate on 8000, then run with Playwright."""
import argparse
from statistics import median

from playwright.sync_api import sync_playwright

from browser_support import launch_chromium, watch_errors


def measure(browser, url):
    ready = []
    for _ in range(3):
        page = browser.new_page()
        errors = watch_errors(page)
        page.goto(url)
        page.wait_for_selector("#aspects-grid img")
        ready.append(round(page.evaluate("performance.now()")))
        assert not errors, errors
        page.close()

    page = browser.new_page()
    errors = watch_errors(page)
    page.goto(url)
    page.wait_for_selector("#aspects-grid img")
    state = {
        "version": "full_aspects_4.3",
        "radius": 4,
        "activeCells": [f"{x},0" for x in range(-4, 5)],
        "aspectCells": ["-4,0:aer", "4,0:terra"],
    }
    page.evaluate("""state => {
        document.querySelector('#importText').value = JSON.stringify(state);
        document.querySelector('#importBtn').click();
    }""", state)
    samples, generated, anchors, status = page.evaluate("""async () => {
        const button = document.querySelector('#calculateBtn');
        const times = [];
        for (let i = 0; i < 5; i++) {
            const start = performance.now();
            await new Promise((resolve, reject) => {
                const observer = new MutationObserver(() => {
                    if (button.textContent.includes('Отменить')) return;
                    clearTimeout(timeout);
                    observer.disconnect();
                    resolve();
                });
                const timeout = setTimeout(() => {
                    observer.disconnect();
                    reject(new Error('Solver did not finish in 10 seconds'));
                }, 10000);
                observer.observe(button, { childList: true });
                button.click();
            });
            times.push(Math.round(performance.now() - start));
        }
        return [times, [...gridState.values()].filter(cell => cell.generated).length,
                [gridState.get('-4,0').aspect, gridState.get('4,0').aspect],
                document.querySelector('#status').textContent];
    }""")
    assert generated == 7 and anchors == ["aer", "terra"], (url, generated, anchors, status)
    assert "Сеть построена." in status, (url, status)
    assert not errors, errors
    page.close()
    print(url, "table ready (ms)", ready, "median", median(ready), flush=True)
    print(url, "solve (ms)", samples, "median", median(samples), "generated", generated, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-url", default="http://127.0.0.1:8001/")
    parser.add_argument("--url", default="http://127.0.0.1:8000/")
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_chromium(playwright)
        try:
            measure(browser, args.baseline_url)
            measure(browser, args.url)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
