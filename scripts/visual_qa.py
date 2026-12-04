#!/usr/bin/env python3
"""
PulsePM Headless Chromium Visual QA & 1440x900 Screenshot Capture
Serves app/dist via vite preview, verifies zero console/page errors & zero
horizontal overflow, waits for live Mainnet Jupiter/Binance/Coinbase feeds,
and captures 4 crisp judge-ready screenshots into docs/screenshots/.
"""

import json
import os
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
APP_DIR = ROOT / "app"
SHOT_DIR = ROOT / "docs" / "screenshots"
PORT = 4173
URL = f"http://127.0.0.1:{PORT}/"


def wait_for_server(url: str, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"Preview server did not become ready at {url}")


def main() -> int:
    SHOT_DIR.mkdir(parents=True, exist_ok=True)

    server = subprocess.Popen(
        ["npx", "vite", "preview", "--host", "127.0.0.1", "--port", str(PORT), "--strictPort"],
        cwd=str(APP_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        preexec_fn=os.setsid,
    )

    console_errors: list[str] = []
    page_errors: list[str] = []
    failed_requests: list[str] = []

    try:
        wait_for_server(URL)

        with sync_playwright() as p:
            chrome_path = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            launch_kwargs = {
                "headless": True,
                "args": ["--no-sandbox", "--disable-gpu-sandbox"],
            }
            if os.path.exists(chrome_path):
                launch_kwargs["executable_path"] = chrome_path

            browser = p.chromium.launch(**launch_kwargs)
            context = browser.new_context(
                viewport={"width": 1440, "height": 900},
                device_scale_factor=2,
            )
            page = context.new_page()

            page.on(
                "console",
                lambda msg: console_errors.append(msg.text)
                if msg.type == "error"
                else None,
            )
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on(
                "requestfailed",
                lambda req: failed_requests.append(f"{req.url} ({req.failure})"),
            )

            page.goto(URL, wait_until="domcontentloaded", timeout=30_000)

            # Wait for live mainnet feeds (synced text + non-loading banner)
            try:
                page.wait_for_selector("text=synced", timeout=15_000)
            except Exception:
                pass
            # Let fonts, SVGs, and live prices settle cleanly
            page.wait_for_timeout(2000)

            # Check layout overflow at 1440x900
            layout_metrics = page.evaluate(
                """() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    clientWidth: document.documentElement.clientWidth,
                    scrollHeight: document.documentElement.scrollHeight,
                    title: document.title,
                    bodyTextLen: document.body.innerText.length
                })"""
            )

            # Screenshot 1: Main terminal view (Live Jupiter Dislocation Banner + Spot pm-AMM + Slippage Curve)
            page.evaluate("window.scrollTo(0, 0)")
            page.wait_for_timeout(300)
            s1 = SHOT_DIR / "01_terminal_spot_pmamm.png"
            page.screenshot(path=str(s1), full_page=False)

            # Screenshot 2: Switch Order Ticket to 5x Perp tab
            page.locator("button", has_text="5x Perp").first.click()
            page.wait_for_timeout(450)
            s2 = SHOT_DIR / "02_leveraged_perp_5x.png"
            page.screenshot(path=str(s2), full_page=False)

            # Screenshot 3: Switch Microstructure Lab to Dynamic L(t) & LVR + Order Ticket to Dynamic LP
            page.locator("button", has_text="Dynamic L(t) & LVR").first.click()
            page.locator("button", has_text="Dynamic LP").first.click()
            page.wait_for_timeout(500)
            s3 = SHOT_DIR / "03_dynamic_lvr_lab.png"
            page.screenshot(path=str(s3), full_page=False)

            # Screenshot 4: Switch Microstructure Lab to Solana & Math Proof + scroll so both Architecture & Keeper Radar frame cleanly
            page.locator("button", has_text="Solana & Math Proof").first.click()
            page.wait_for_timeout(400)
            page.evaluate(
                """() => {
                    const el = Array.from(document.querySelectorAll('h2')).find(
                        (h) => h.innerText.toUpperCase().includes('MICROSTRUCTURE')
                    );
                    if (el) {
                        const top = el.closest('.terminal-panel').getBoundingClientRect().top + window.scrollY - 68;
                        window.scrollTo(0, Math.max(0, top));
                    } else {
                        const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
                        window.scrollTo(0, maxScroll);
                    }
                }"""
            )
            page.wait_for_timeout(450)
            s4 = SHOT_DIR / "04_keeper_and_architecture.png"
            page.screenshot(path=str(s4), full_page=False)

            # Extract live telemetry snapshot from rendered DOM for QA confirmation
            telemetry_text = page.evaluate(
                """() => {
                    const text = document.body.innerText.toLowerCase();
                    return {
                        hasJupiter: text.includes('jupiter perps'),
                        hasBinance: text.includes('binance perps'),
                        hasCoinbase: text.includes('coinbase'),
                        hasMeasuredCu: text.includes('34.6k cu') || text.includes('34,572'),
                        hasLiquidatable: text.includes('liquidatable'),
                    };
                }"""
            )

            browser.close()

        overflow = layout_metrics["scrollWidth"] > layout_metrics["clientWidth"]
        report = {
            "status": "PASS"
            if (len(console_errors) == 0 and len(page_errors) == 0 and not overflow)
            else "FAIL",
            "viewport": "1440x900@2x",
            "layout_metrics": layout_metrics,
            "horizontal_overflow": overflow,
            "console_errors": console_errors,
            "page_errors": page_errors,
            "failed_requests": failed_requests,
            "telemetry_checks": telemetry_text,
            "screenshots": [str(s1), str(s2), str(s3), str(s4)],
        }
        print(json.dumps(report, indent=2))
        return 0 if report["status"] == "PASS" else 1
    finally:
        try:
            os.killpg(os.getpgid(server.pid), signal.SIGTERM)
        except Exception:
            pass
        try:
            server.wait(timeout=5)
        except Exception:
            try:
                os.killpg(os.getpgid(server.pid), signal.SIGKILL)
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
