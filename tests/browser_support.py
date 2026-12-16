"""Shared Chromium launch and JavaScript error collection for browser checks."""
import os


def launch_chromium(playwright):
    executable = os.environ.get("CHROMIUM_EXECUTABLE")
    channel = os.environ.get("CHROMIUM_CHANNEL")
    if executable and channel:
        raise SystemExit("Set only one of CHROMIUM_EXECUTABLE and CHROMIUM_CHANNEL.")
    if executable:
        return playwright.chromium.launch(executable_path=executable)
    if channel:
        return playwright.chromium.launch(channel=channel)
    return playwright.chromium.launch()


def watch_errors(page):
    errors = []
    page.on("pageerror", lambda error: errors.append(f"{page.url}: {error}"))

    def on_console(message):
        if message.type != "error":
            return
        url = message.location["url"]
        # Chromium emits resource errors for the deliberate CDN abort.
        if (url.startswith("https://cdn.jsdelivr.net/")
                and "net::ERR_BLOCKED_BY_CLIENT" in message.text
                and page.expected_cdn_abort):
            return
        if url.endswith("/favicon.ico") and "404" in message.text:
            return
        errors.append(f"{url or page.url}: {message.text}")

    page.expected_cdn_abort = False
    page.on("console", on_console)
    return errors
