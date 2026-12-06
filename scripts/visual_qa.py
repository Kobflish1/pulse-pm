#!/usr/bin/env python3
"""
PulsePM v2 Dual-Viewport Headless Chromium Visual QA & Screenshot Capture
- Portable Playwright Python import shim (checks active python, venvs & standard macOS/Homebrew installs)
- Serves app/dist via vite preview
- Verifies Desktop (1440x900@2x) AND Mobile (390x844@2x):
    * 0 console errors
    * 0 uncaught page errors
    * 0 broken local asset requests
    * 0 horizontal overflow (scrollWidth <= innerWidth)
    * Graceful LIVE_DEVNET vs PREVIEW SANDBOX badge detection
    * v2 DOM assertions: ETH-\\d{4} strike formatting (zero ETH-1K-*), zero dead placeholder Blink domain
      anywhere in page or BlinkShareModal HTML, single-line GuidedDemoStrip mobile completion pill
    * /actions.json discovery manifest + ?action=... deep-link prefill + BlinkShareModal inspection
- Captures 5 clean, modal-free judge-ready screenshots into docs/screenshots/:
    01_terminal_spot_pmamm.png
    02_leveraged_perp_5x.png
    03_dynamic_lvr_lab.png
    04_keeper_and_blinks.png
    05_mobile_solflare_view.png
"""

from __future__ import annotations

import glob
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path


def _bootstrap_playwright():
    """Portable Playwright import shim across system, Homebrew, framework & venv Pythons."""
    try:
        from playwright.sync_api import sync_playwright  # type: ignore

        return sync_playwright
    except ImportError:
        pass

    # 1. If another local Python interpreter already has Playwright installed with matching C-ext ABI,
    #    re-exec transparently once so `python3 scripts/visual_qa.py` works out of the box.
    if os.environ.get("PULSEPM_QA_REEXEC") != "1":
        repo_root = Path(__file__).resolve().parent.parent
        candidate_pythons = [
            repo_root / ".venv" / "bin" / "python",
            repo_root.parent.parent / ".venv" / "bin" / "python",
            Path.home() / ".venv" / "bin" / "python",
            Path("/usr/local/bin/python3"),
            Path("/opt/homebrew/bin/python3"),
        ]
        cur_exe = Path(sys.executable).resolve()
        for cand in candidate_pythons:
            try:
                if not cand.exists() or not os.access(cand, os.X_OK):
                    continue
                if cand.resolve() == cur_exe:
                    continue
                probe = subprocess.run(
                    [str(cand), "-c", "import playwright.sync_api"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                )
                if probe.returncode == 0:
                    env = os.environ.copy()
                    env["PULSEPM_QA_REEXEC"] = "1"
                    os.execve(str(cand), [str(cand), str(Path(__file__).resolve()), *sys.argv[1:]], env)
            except Exception:
                continue

    # 2. Fallback: probe site-packages matching the current Python minor version.
    ver = f"{sys.version_info.major}.{sys.version_info.minor}"
    site_patterns = [
        f"/Library/Frameworks/Python.framework/Versions/{ver}/lib/python{ver}/site-packages",
        f"/opt/homebrew/lib/python{ver}/site-packages",
        f"/usr/local/lib/python{ver}/site-packages",
        str(Path.home() / f".local/lib/python{ver}/site-packages"),
        str(Path(__file__).resolve().parent.parent / f".venv/lib/python{ver}/site-packages"),
    ]
    for pattern in site_patterns:
        for path in glob.glob(pattern):
            if os.path.isdir(path) and path not in sys.path:
                sys.path.insert(0, path)
                try:
                    from playwright.sync_api import sync_playwright  # type: ignore

                    return sync_playwright
                except ImportError:
                    continue

    sys.stderr.write(
        "ERROR: Playwright for Python is not installed in any detected Python environment.\n"
        "Install with: python3 -m pip install playwright && playwright install chromium\n"
    )
    sys.exit(2)


sync_playwright = _bootstrap_playwright()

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


def check_actions_json(base_url: str) -> dict:
    actions_url = f"{base_url.rstrip('/')}/actions.json"
    with urllib.request.urlopen(actions_url, timeout=5.0) as resp:
        status = resp.status
        body = json.loads(resp.read().decode("utf-8"))
    rules = body.get("rules", [])
    has_api_rule = any(r.get("apiPath") == "/api/actions/*" for r in rules)
    return {
        "url": actions_url,
        "status": status,
        "rules_count": len(rules),
        "valid": status == 200 and has_api_rule,
    }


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
    broken_local_assets: list[str] = []
    external_warnings: list[str] = []

    def attach_listeners(page, tag: str) -> None:
        def on_console(msg):
            if msg.type == "error":
                console_errors.append(f"[{tag}] {msg.text}")

        def on_pageerror(err):
            page_errors.append(f"[{tag}] {err}")

        def on_requestfailed(req):
            entry = f"[{tag}] {req.url} ({req.failure})"
            if req.url.startswith(f"http://127.0.0.1:{PORT}") or req.url.startswith(
                f"http://localhost:{PORT}"
            ):
                broken_local_assets.append(entry)
            else:
                external_warnings.append(entry)

        def on_response(resp):
            if (
                resp.url.startswith(f"http://127.0.0.1:{PORT}")
                or resp.url.startswith(f"http://localhost:{PORT}")
            ) and resp.status >= 400:
                broken_local_assets.append(f"[{tag}] HTTP {resp.status} {resp.url}")

        page.on("console", on_console)
        page.on("pageerror", on_pageerror)
        page.on("requestfailed", on_requestfailed)
        page.on("response", on_response)

    try:
        wait_for_server(URL)
        actions_check = check_actions_json(URL)

        with sync_playwright() as p:
            chrome_path = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            launch_kwargs: dict = {
                "headless": True,
                "args": ["--no-sandbox", "--disable-gpu-sandbox"],
            }
            if os.path.exists(chrome_path):
                launch_kwargs["executable_path"] = chrome_path

            browser = p.chromium.launch(**launch_kwargs)

            # ================================================================
            # 1. DESKTOP VIEWPORT: 1440 x 900 @ 2x
            # ================================================================
            desktop_ctx = browser.new_context(
                viewport={"width": 1440, "height": 900},
                device_scale_factor=2,
            )
            page = desktop_ctx.new_page()
            attach_listeners(page, "desktop")

            page.goto(URL, wait_until="domcontentloaded", timeout=30_000)
            try:
                page.wait_for_selector("text=Live Trade & Risk Tape", timeout=15_000)
            except Exception:
                pass
            # Allow live feeds, Pyth telemetry, and web fonts to settle cleanly
            page.wait_for_timeout(2400)

            desktop_metrics = page.evaluate(
                """() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    clientWidth: document.documentElement.clientWidth,
                    scrollHeight: document.documentElement.scrollHeight,
                    title: document.title,
                    bodyTextLen: document.body.innerText.length
                })"""
            )

            # Graceful LIVE_DEVNET vs PREVIEW SANDBOX badge detection + strike & dead-domain scan
            initial_dom_scan = page.evaluate(
                """() => {
                    const text = document.body.innerText;
                    const html = document.documentElement.outerHTML;
                    const modeBadge = text.includes('LIVE DEVNET')
                        ? 'LIVE_DEVNET'
                        : text.includes('PREVIEW SANDBOX')
                          ? 'PREVIEW_SANDBOX'
                          : 'UNKNOWN';
                    return {
                        modeBadge,
                        text,
                        hasDeadActionsDomain: html.includes('actions.' + 'pulsepm.xyz'),
                    };
                }"""
            )
            detected_mode = initial_dom_scan["modeBadge"]
            dom_text = initial_dom_scan["text"]
            has_eth_4digit = bool(re.search(r"ETH-\d{4}-", dom_text))
            has_eth_bad_k = bool(re.search(r"ETH-\dK-", dom_text))
            has_dead_actions_initial = bool(initial_dom_scan["hasDeadActionsDomain"])

            # Screenshot 1 (Modal-Free): Live Probability / EWMA Chart + Spot pm-AMM Order Ticket
            page.evaluate("window.scrollTo(0, 0)")
            page.wait_for_timeout(300)
            s1 = SHOT_DIR / "01_terminal_spot_pmamm.png"
            page.screenshot(path=str(s1), full_page=False)

            # Screenshot 2 (Modal-Free): 5x Perp Ticket + Devnet EWMA Flash-Shield Impulse (scroll=0, zero slice)
            page.get_by_role("tab", name="5x Perp").click()
            page.get_by_role("button", name="Devnet EWMA Impulse").click()
            page.wait_for_timeout(550)
            page.evaluate("window.scrollTo(0, 0)")
            page.wait_for_timeout(200)
            s2 = SHOT_DIR / "02_leveraged_perp_5x.png"
            page.screenshot(path=str(s2), full_page=False)

            # Smoke test Δ-Hedge Composer modal open/close (kept closed for clean screenshots)
            page.get_by_role("button", name="Δ-Hedge").first.click()
            page.wait_for_timeout(300)
            delta_modal_ok = page.locator('[aria-label="Jupiter Perps Delta-Hedge Composer"]').is_visible()
            page.locator('button[aria-label="Close Delta-Hedge Composer"]').click()
            page.wait_for_timeout(200)

            # Screenshot 3 (Modal-Free): Dynamic L(t) & LVR Shield Benchmark + LP Tab (scroll=0)
            page.get_by_role("tab", name="Dynamic LVR").click()
            page.get_by_role("tab", name="LP", exact=True).click()
            page.evaluate("window.scrollTo(0, 0)")
            page.wait_for_timeout(550)
            s3 = SHOT_DIR / "03_dynamic_lvr_lab.png"
            page.screenshot(path=str(s3), full_page=False)

            # Switch to Oracles & Proof tab + Mint tab, then smoke-test BlinkShareModal
            page.get_by_role("tab", name="Mint", exact=True).click()
            page.get_by_role("tab", name="Oracles & Proof").click()
            page.wait_for_timeout(300)

            # Smoke test BlinkShareModal DOM for v2.2.1 badge & zero dead placeholder Blink domain
            page.locator("button", has_text="Share Blink").first.click()
            page.wait_for_timeout(350)
            blink_modal_scan = page.evaluate(
                """() => {
                    const html = document.documentElement.outerHTML;
                    const text = document.body.innerText;
                    return {
                        hasDeadActionsDomain: html.includes('actions.' + 'pulsepm.xyz'),
                        hasActionsV221: text.includes('2.2.1'),
                        hasLiveDeepLink: text.includes('Universal Terminal Deep-Link') && text.includes('LIVE'),
                    };
                }"""
            )
            page.locator('button[aria-label="Close Blink Modal"]').click()
            page.wait_for_timeout(250)

            # Screenshot 4 (Modal-Free): Keeper Radar aligned cleanly below sticky header (zero sliced cards)
            page.evaluate(
                """() => {
                    const h = Array.from(document.querySelectorAll('h2')).find(el => (el.textContent || '').includes('Permissionless Keeper'));
                    if (h && h.closest('section')) {
                        window.scrollTo(0, Math.max(0, h.closest('section').getBoundingClientRect().top + window.scrollY - 72));
                    }
                }"""
            )
            page.wait_for_timeout(350)
            s4 = SHOT_DIR / "04_keeper_and_blinks.png"
            page.screenshot(path=str(s4), full_page=False)

            # Interactive smoke: click Settle via Pyth if an expired market is present
            settle_btns = page.locator("button", has_text="Settle via Pyth")
            if settle_btns.count() > 0:
                settle_btns.first.click()
                page.wait_for_timeout(300)

            # Verify rendered DOM v2 invariants
            v2_checks = page.evaluate(
                """() => {
                    const text = document.body.innerText.toLowerCase();
                    return {
                        hasWedge: text.includes('manipulation-proof 5x binary perps'),
                        hasSpotIsolated: text.includes('spot vault: 100% isolated'),
                        hasEwmaShield: text.includes('ewma flash-shield: active'),
                        hasPythSettlement: text.includes('pyth settlement: trustless full'),
                        hasBadDebtZero: text.includes('bad debt: $0.00'),
                        hasPartialLiq: text.includes('partial ds=') || text.includes('partial liq'),
                        hasPythSettled: text.includes('pyth settled') || text.includes('priceupdatev2::full'),
                        hasZeroFloatsProof: text.includes('0 floats'),
                        hasNoNegativeZeroUsd: !text.includes('-$0.00'),
                    };
                }"""
            )
            v2_checks["modeBadgeDetected"] = detected_mode in ("LIVE_DEVNET", "PREVIEW_SANDBOX")
            v2_checks["eth4DigitStrike"] = has_eth_4digit if detected_mode == "PREVIEW_SANDBOX" else True
            v2_checks["noEth1kStrike"] = not has_eth_bad_k
            v2_checks["zeroDeadActionsInitial"] = not has_dead_actions_initial
            v2_checks["zeroDeadActionsBlinkModal"] = not blink_modal_scan["hasDeadActionsDomain"]
            v2_checks["blinkModalV221"] = bool(blink_modal_scan["hasActionsV221"])
            v2_checks["blinkModalLiveDeepLink"] = bool(blink_modal_scan["hasLiveDeepLink"])
            v2_checks["deltaHedgeModalOk"] = bool(delta_modal_ok)

            # Verify universal ?action=... URL deep-link prefill
            deep_page = desktop_ctx.new_page()
            attach_listeners(deep_page, "deeplink")
            deep_page.goto(
                f"{URL}?action=perp&market=1&dir=short&lev=4&usd=300",
                wait_until="domcontentloaded",
                timeout=30_000,
            )
            deep_page.wait_for_timeout(1400)
            deeplink_ok = deep_page.evaluate(
                """() => {
                    const text = document.body.innerText;
                    return (
                        text.includes('Pre-filled from Blink / Deep-Link') &&
                        text.includes('4.0x')
                    );
                }"""
            )
            deep_page.close()
            desktop_ctx.close()

            # ================================================================
            # 2. MOBILE VIEWPORT: 390 x 844 @ 2x (Solflare Mobile)
            # ================================================================
            mobile_ctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                device_scale_factor=2,
                is_mobile=True,
                has_touch=True,
            )
            m_page = mobile_ctx.new_page()
            attach_listeners(m_page, "mobile")

            m_page.goto(URL, wait_until="domcontentloaded", timeout=30_000)
            try:
                m_page.wait_for_selector("text=Live Trade & Risk Tape", timeout=15_000)
            except Exception:
                pass
            m_page.wait_for_timeout(1800)

            mobile_metrics = m_page.evaluate(
                """() => {
                    const pill = document.querySelector('[data-testid="demo-complete-pill"]');
                    let pillLines = 0;
                    let pillHeight = 0;
                    let pillWhitespace = '';
                    if (pill) {
                        const rect = pill.getBoundingClientRect();
                        pillHeight = Math.round(rect.height * 10) / 10;
                        pillWhitespace = window.getComputedStyle(pill).whiteSpace;
                        const range = document.createRange();
                        range.selectNodeContents(pill);
                        const rowTops = new Set(
                            Array.from(range.getClientRects())
                                .filter((r) => r.width > 0 && r.height > 0)
                                .map((r) => Math.round(r.top))
                        );
                        pillLines = rowTops.size;
                    }
                    return {
                        scrollWidth: document.documentElement.scrollWidth,
                        innerWidth: window.innerWidth,
                        clientWidth: document.documentElement.clientWidth,
                        scrollHeight: document.documentElement.scrollHeight,
                        bodyTextLen: document.body.innerText.length,
                        mobilePillFound: Boolean(pill),
                        mobilePillLines: pillLines,
                        mobilePillHeight: pillHeight,
                        mobilePillWhitespace: pillWhitespace,
                        mobileHasDeadActions: document.documentElement.outerHTML.includes('actions.' + 'pulsepm.xyz'),
                    };
                }"""
            )

            m_page.evaluate("window.scrollTo(0, 0)")
            m_page.wait_for_timeout(300)
            s5 = SHOT_DIR / "05_mobile_solflare_view.png"
            m_page.screenshot(path=str(s5), full_page=False)

            mobile_ctx.close()
            browser.close()

        desktop_overflow = desktop_metrics["scrollWidth"] > desktop_metrics["innerWidth"]
        mobile_overflow = mobile_metrics["scrollWidth"] > mobile_metrics["innerWidth"]
        mobile_pill_single_line = (
            mobile_metrics["mobilePillFound"]
            and mobile_metrics["mobilePillLines"] == 1
            and mobile_metrics["mobilePillHeight"] <= 26
            and mobile_metrics["mobilePillWhitespace"] == "nowrap"
        )
        v2_checks["mobileCompletionPillSingleLine"] = mobile_pill_single_line
        v2_checks["mobileZeroDeadActions"] = not mobile_metrics["mobileHasDeadActions"]

        passed = (
            len(console_errors) == 0
            and len(page_errors) == 0
            and len(broken_local_assets) == 0
            and not desktop_overflow
            and not mobile_overflow
            and actions_check["valid"]
            and deeplink_ok
            and all(v2_checks.values())
        )

        report = {
            "status": "PASS" if passed else "FAIL",
            "python_executable": sys.executable,
            "detected_mode": detected_mode,
            "desktop": {
                "viewport": "1440x900@2x",
                "metrics": desktop_metrics,
                "horizontal_overflow": desktop_overflow,
            },
            "mobile": {
                "viewport": "390x844@2x",
                "metrics": mobile_metrics,
                "horizontal_overflow": mobile_overflow,
            },
            "actions_json": actions_check,
            "deeplink_prefill_ok": deeplink_ok,
            "v2_dom_checks": v2_checks,
            "console_errors": console_errors,
            "page_errors": page_errors,
            "broken_local_assets": broken_local_assets,
            "external_warnings": external_warnings,
            "screenshots": [str(s1), str(s2), str(s3), str(s4), str(s5)],
        }
        print(json.dumps(report, indent=2))
        return 0 if passed else 1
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
