#!/usr/bin/env python3
"""
PulsePM v2 Institutional HD Walkthrough Video Recorder (RULING-06)
==================================================================
Captures a deterministic, broadcast-grade 1440x900 @ 30fps H.264 walkthrough MP4
of the PulsePM v2 institutional terminal served from app/dist via vite preview.

Architecture:
- Portable Playwright Python import shim (matching scripts/visual_qa.py)
- Direct Playwright CDP `Page.startScreencast` (lossless PNG frames at 1440x900)
  streamed through a constant-30fps monotonic pacer straight into system `ffmpeg`
  (`libx264 -crf 20 -pix_fmt yuv420p -movflags +faststart`):
    * Zero dependency on Playwright's private ffmpeg-1011 cache
    * Zero intermediate VP8 double-compression or temp .webm disk bloat
    * Zero pre-Act-1 blank lead-in frames
    * Exact constant 30.00 fps & deterministic duration strictly <= 150.0s
- Dynamic inspection of deployed_devnet.json:
    * Populated live_devnet_receipts -> displays LIVE Devnet Program ID, Explorer URLs,
      seeded market PDAs, and Market #3 pyth_settlement_proof Explorer tx URL.
    * Unpopulated preview mode -> displays planned Devnet Program ID and verified local
      Agave 4.4.2 SBF receipts accurately labeled as "Agave 4.4.2 SBF Verified".
- Strictly grounded RULING-06 empirical telemetry across a 6-Act storyboard:
    * Full production target: ~146s (strictly <= 150.0s, asserted 130.0 <= d <= 149.8)
    * --fast-dry-run target : ~15.8s (asserted 10.0 <= d <= 25.0)
- Smooth lower-third institutional HUD caption bar (RAF-driven progress + live clock)
  that compacts cleanly when modals open and never obscures interactive controls
- Clean full-viewport Closing Telemetry Overlay (Act 6)
- Outputs MP4 outside projects/solana_pulse_pm/ (default: <workspace>/runs/pulsepm_v2_walkthrough_1440x900.mp4)
- Verifies 0 console errors, 0 uncaught page errors, 0 broken local assets, and exact
  ffprobe H.264 1440x900 30fps yuv420p metadata.
"""

from __future__ import annotations

import argparse
import base64
import glob
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any


def _bootstrap_playwright():
    """Portable Playwright import shim across system, Homebrew, framework & venv Pythons."""
    try:
        from playwright.sync_api import sync_playwright  # type: ignore

        return sync_playwright
    except ImportError:
        pass

    if os.environ.get("PULSEPM_VIDEO_REEXEC") != "1":
        repo_root = Path(__file__).resolve().parent.parent
        candidate_pythons = [
            repo_root / ".venv" / "bin" / "python",
            repo_root.parent.parent / ".venv" / "bin" / "python",
            Path.home() / ".venv" / "bin" / "python",
            Path("/usr/local/bin/python3"),
            Path("/opt/homebrew/bin/python3"),
            Path("/Library/Frameworks/Python.framework/Versions/Current/bin/python3"),
        ]
        for fw_py in sorted(
            glob.glob("/Library/Frameworks/Python.framework/Versions/*/bin/python3"),
            reverse=True,
        ):
            candidate_pythons.append(Path(fw_py))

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
                    env["PULSEPM_VIDEO_REEXEC"] = "1"
                    os.execve(
                        str(cand),
                        [str(cand), str(Path(__file__).resolve()), *sys.argv[1:]],
                        env,
                    )
            except Exception:
                continue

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

PROJECT_ROOT = Path(__file__).resolve().parent.parent
WORKSPACE_ROOT = PROJECT_ROOT.parent.parent
APP_DIR = PROJECT_ROOT / "app"
DEPLOYED_JSON_PATH = PROJECT_ROOT / "deployed_devnet.json"

DEFAULT_FULL_OUT = WORKSPACE_ROOT / "runs" / "pulsepm_v2_walkthrough_1440x900.mp4"
DEFAULT_DRYRUN_OUT = Path("/tmp/pulsepm_v2_walkthrough_dryrun.mp4")

VIEWPORT_WIDTH = 1440
VIEWPORT_HEIGHT = 900
TARGET_FPS = 30

# Canonical RULING-06 seeded Devnet market tickers
CANONICAL_DEVNET_MARKETS = [
    "SOL-80-DEC15",
    "BTC-60K-DEC15",
    "ETH-2000-DEC15",
    "SOL-LIVE-PYTH",
]

# Full 6-Act durations sum to exactly 146.0s (RULING-06 target: 145-148s, <= 150.0s)
# Fast dry-run durations sum to exactly 15.8s (target: ~15s, asserted 10.0 <= d <= 25.0)
ACT_DURATIONS_FULL = {
    "act1": (6.0, 5.0, 5.0, 6.0),        # 22.0s
    "act2": (9.0, 7.0, 10.0),            # 26.0s
    "act3": (9.0, 7.0, 10.0),            # 26.0s
    "act4": (12.0, 14.0),                # 26.0s
    "act5": (9.0, 7.5, 7.5),             # 24.0s
    "act6": (22.0,),                     # 22.0s
}

ACT_DURATIONS_DRYRUN = {
    "act1": (0.7, 0.5, 0.5, 0.7),        # 2.4s
    "act2": (1.0, 0.7, 1.1),             # 2.8s
    "act3": (1.0, 0.7, 1.1),             # 2.8s
    "act4": (1.3, 1.5),                  # 2.8s
    "act5": (1.0, 0.8, 0.8),             # 2.6s
    "act6": (2.4,),                      # 2.4s
}


def resolve_ffmpeg_binaries(ffmpeg_arg: str) -> tuple[str, str]:
    """Locate ffmpeg and ffprobe cleanly with Homebrew + PATH fallbacks."""
    ffmpeg_candidates = [
        ffmpeg_arg,
        "/opt/homebrew/bin/ffmpeg",
        shutil.which("ffmpeg") or "",
        "/usr/local/bin/ffmpeg",
    ]
    ffmpeg_bin = ""
    for cand in ffmpeg_candidates:
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            ffmpeg_bin = cand
            break
    if not ffmpeg_bin:
        raise RuntimeError(
            "ffmpeg executable not found. Install via `brew install ffmpeg` or pass --ffmpeg PATH."
        )

    sibling_ffprobe = str(Path(ffmpeg_bin).parent / "ffprobe")
    ffprobe_candidates = [
        sibling_ffprobe,
        "/opt/homebrew/bin/ffprobe",
        shutil.which("ffprobe") or "",
        "/usr/local/bin/ffprobe",
    ]
    ffprobe_bin = ""
    for cand in ffprobe_candidates:
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            ffprobe_bin = cand
            break
    if not ffprobe_bin:
        raise RuntimeError("ffprobe executable not found alongside ffmpeg or on PATH.")
    return ffmpeg_bin, ffprobe_bin


def load_deployment_telemetry() -> dict[str, Any]:
    """Read deployed_devnet.json dynamically and distinguish LIVE Devnet vs Agave SBF preview."""
    raw: dict[str, Any] = {}
    if DEPLOYED_JSON_PATH.exists():
        raw = json.loads(DEPLOYED_JSON_PATH.read_text(encoding="utf-8"))

    live = raw.get("live_devnet_receipts")
    is_live_devnet = isinstance(live, dict) and bool(live.get("program_id"))

    devnet_dep = raw.get("devnet_deployment") or {}
    local_e2e = raw.get("local_agave_sbf_e2e") or {}
    artifact = raw.get("program_artifact") or {}
    abi = raw.get("verified_v2_abi") or {}
    cu = local_e2e.get("empirical_sbf_cu") or {}
    keeper_local = local_e2e.get("keeper_live_cycle") or {}

    if is_live_devnet:
        program_id = str(live["program_id"])
        explorer_program_url = str(
            live.get("explorer_program_url")
            or f"https://explorer.solana.com/address/{program_id}?cluster=devnet"
        )
        raw_markets = live.get("markets") or []
        markets = []
        for m in raw_markets:
            markets.append(
                {
                    "market_id": m.get("market_id"),
                    "symbol": m.get("symbol", ""),
                    "market_pda": m.get("market_pda", ""),
                    "explorer_market_url": m.get("explorer_market_url")
                    or (
                        f"https://explorer.solana.com/address/{m.get('market_pda')}?cluster=devnet"
                        if m.get("market_pda")
                        else None
                    ),
                    "explorer_pyth_settlement_tx_url": m.get("explorer_pyth_settlement_tx_url"),
                }
            )
        pyth_proof = live.get("pyth_settlement_proof") or {}
        pyth_tx_url = None
        if isinstance(pyth_proof, dict):
            pyth_tx_url = pyth_proof.get("explorer_url")
            if not pyth_tx_url and pyth_proof.get("sig"):
                pyth_tx_url = f"https://explorer.solana.com/tx/{pyth_proof['sig']}?cluster=devnet"
            if not pyth_tx_url and pyth_proof.get("signature"):
                pyth_tx_url = (
                    f"https://explorer.solana.com/tx/{pyth_proof['signature']}?cluster=devnet"
                )
        if not pyth_tx_url:
            for m in markets:
                if m.get("explorer_pyth_settlement_tx_url"):
                    pyth_tx_url = m["explorer_pyth_settlement_tx_url"]
                    break
        actions_url = live.get("actions_public_url") or devnet_dep.get("actions_public_url")
        keeper_live = live.get("keeper_cycle") or {}
        keeper_bounty = keeper_live.get("realized_bounty_usdc")
        if keeper_bounty is None:
            keeper_bounty = keeper_local.get("realized_bounty_usdc", 12.310389)
    else:
        program_id = str(
            devnet_dep.get("program_id") or "24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur"
        )
        explorer_program_url = None
        markets = []
        pyth_tx_url = None
        actions_url = devnet_dep.get("actions_public_url")
        keeper_bounty = keeper_local.get("realized_bounty_usdc", 12.310389)

    return {
        "is_live_devnet": is_live_devnet,
        "status_label": (
            "LIVE DEVNET VERIFIED"
            if is_live_devnet
            else "AGAVE 4.4.2 SBF VERIFIED"
        ),
        "program_id": program_id,
        "program_id_label": (
            "LIVE Devnet Program ID"
            if is_live_devnet
            else "Planned Devnet Program ID (Agave 4.4.2 Verified)"
        ),
        "local_program_id": str(
            local_e2e.get("local_program_id")
            or "5Mr9f1EDT1pEEMu2GzP9EtBZPXEDQhsZFonPKVs94scY"
        ),
        "explorer_program_url": explorer_program_url,
        "pyth_settlement_tx_url": pyth_tx_url,
        "actions_public_url": actions_url,
        "seeded_markets": markets,
        "so_bytes": int(artifact.get("so_bytes", 297096)),
        "so_sha256": str(
            artifact.get(
                "so_sha256",
                "aef3dfa4556a14796823c45aad92a3ea76c7b8d1e1ccaeddc342e664c22bd753",
            )
        ),
        "total_pda_bytes": int(abi.get("total_pda_bytes", 905)),
        "instruction_count": int(abi.get("instruction_count", 17)),
        "actions_version": str(abi.get("solana_actions_version", "2.2.1")),
        "mainnet_risk_usd": float(raw.get("mainnet_funds_at_risk_usd", 0.0)),
        "keeper_bounty_usd": float(keeper_bounty),
        "cu": {
            "atomic_spot_1_3": int(cu.get("1+3_AtomicOnboarding", 45737)),
            "warm_buy_eq": int(cu.get("3_SwapSpot_BuyYES_WarmEq", 38130)),
            "warm_buy_tox": int(cu.get("3_SwapSpot_BuyYES_WarmToxDoublePass", 52558)),
            "peak_single_ix": int(cu.get("max_single_ix_cu", 57034)),
            "sell_closed_form": int(cu.get("3_SwapSpot_SellYES_ClosedForm", 19802)),
            "mint": int(cu.get("12_MintMergeCompleteSet_Mint", 9622)),
            "merge": int(cu.get("12_MintMergeCompleteSet_Merge", 9514)),
            "lp_shelter": int(cu.get("13_HarvestShelteredUsdc", 9827)),
            "open_perp": int(cu.get("6_OpenOrModifyPerp", 22710)),
            "partial_liq": int(cu.get("9_LiquidatePerp_Partial", 19585)),
            "full_liq": int(cu.get("9_LiquidatePerp_Full", 18090)),
            "adl": int(cu.get("15_AdlDeleveragePerp", 14727)),
            "resolve_pyth": int(cu.get("14_ResolveMarketPyth", 27007)),
        },
    }


def wait_for_server(url: str, timeout: float = 25.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"Preview server did not become ready at {url}")


def probe_media(ffprobe_bin: str, media_path: Path) -> dict[str, Any]:
    """Run ffprobe and parse video stream + format metadata."""
    proc = subprocess.run(
        [
            ffprobe_bin,
            "-v",
            "error",
            "-show_entries",
            "format=duration,size,bit_rate:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,pix_fmt",
            "-of",
            "json",
            str(media_path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    info = json.loads(proc.stdout)
    streams = info.get("streams") or []
    vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
    if vstream is None and streams:
        vstream = streams[0]
    fmt = info.get("format") or {}

    def _parse_rate(rate_str: str) -> float:
        if not rate_str:
            return 0.0
        if "/" in rate_str:
            num, den = rate_str.split("/", 1)
            d = float(den)
            return float(num) / d if d != 0 else 0.0
        return float(rate_str)

    duration = float(fmt.get("duration") or 0.0)
    size_bytes = int(fmt.get("size") or media_path.stat().st_size)
    return {
        "duration_sec": round(duration, 3),
        "size_bytes": size_bytes,
        "bit_rate": int(fmt.get("bit_rate") or 0),
        "codec_name": (vstream or {}).get("codec_name"),
        "width": int((vstream or {}).get("width") or 0),
        "height": int((vstream or {}).get("height") or 0),
        "pix_fmt": (vstream or {}).get("pix_fmt"),
        "r_frame_rate": (vstream or {}).get("r_frame_rate"),
        "avg_frame_rate": (vstream or {}).get("avg_frame_rate"),
        "fps": round(_parse_rate(str((vstream or {}).get("r_frame_rate") or "0/1")), 2),
    }


def _short_key(k: str) -> str:
    if len(k) <= 14:
        return k
    return f"{k[:6]}…{k[-6:]}"


def _short_url(url: str, max_len: int = 58) -> str:
    clean = re.sub(r"^https?://", "", url)
    if len(clean) <= max_len:
        return clean
    return clean[: max_len - 1] + "…"


# ============================================================================
# DIRECT CDP SCREENCAST -> CONSTANT 30FPS SYSTEM FFMPEG H.264 PIPE RECORDER
# ============================================================================


class CdpFfmpegRecorder:
    """Streams lossless PNG frames from Playwright CDP directly into system ffmpeg."""

    def __init__(
        self,
        ctx,
        page,
        ffmpeg_bin: str,
        out_path: Path,
        width: int,
        height: int,
        fps: int,
        max_duration_sec: float,
    ):
        self.ctx = ctx
        self.page = page
        self.ffmpeg_bin = ffmpeg_bin
        self.out_path = out_path
        self.width = width
        self.height = height
        self.fps = fps
        self.max_frames = int(round(max_duration_sec * fps))

        self._lock = threading.Lock()
        self._latest_frame: bytes | None = None
        self._paused_updates = False
        self._stop_event = threading.Event()
        self._cdp = None
        self._ffmpeg_proc: subprocess.Popen | None = None
        self._writer_thread: threading.Thread | None = None
        self._stderr_chunks: list[str] = []
        self._stderr_thread: threading.Thread | None = None

        self.cdp_frames_received = 0
        self.frames_encoded = 0
        self.pipe_error: str | None = None

    def set_updates_paused(self, paused: bool) -> None:
        with self._lock:
            self._paused_updates = paused

    def push_manual_snapshot(self) -> None:
        """Force-refresh the latest frame via lossless PNG screenshot (e.g. after navigation)."""
        try:
            raw = self.page.screenshot(type="png", full_page=False)
            with self._lock:
                self._latest_frame = raw
        except Exception:
            pass

    def _on_screencast_frame(self, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId")
        data_b64 = params.get("data")
        if data_b64:
            raw = base64.b64decode(data_b64)
            with self._lock:
                if not self._paused_updates:
                    self._latest_frame = raw
                    self.cdp_frames_received += 1
        if session_id is not None and not self._stop_event.is_set() and self._cdp is not None:
            try:
                self._cdp.send("Page.screencastFrameAck", {"sessionId": session_id})
            except Exception:
                pass

    def _drain_stderr(self) -> None:
        if self._ffmpeg_proc is None or self._ffmpeg_proc.stderr is None:
            return
        try:
            for line in self._ffmpeg_proc.stderr:
                self._stderr_chunks.append(line.decode("utf-8", errors="replace"))
        except Exception:
            pass

    def _pacer_loop(self) -> None:
        assert self._ffmpeg_proc is not None and self._ffmpeg_proc.stdin is not None
        stdin = self._ffmpeg_proc.stdin
        t0 = time.monotonic()
        frame_idx = 0
        while not self._stop_event.is_set() and frame_idx < self.max_frames:
            target = t0 + (frame_idx / self.fps)
            sleep_s = target - time.monotonic()
            if sleep_s > 0.001:
                self._stop_event.wait(sleep_s)
                if self._stop_event.is_set():
                    break
            with self._lock:
                frame = self._latest_frame
            if frame is None:
                continue
            try:
                stdin.write(frame)
                frame_idx += 1
                self.frames_encoded = frame_idx
            except BrokenPipeError as exc:
                self.pipe_error = f"ffmpeg stdin BrokenPipeError at frame {frame_idx}: {exc}"
                break
            except Exception as exc:
                self.pipe_error = f"ffmpeg stdin write error at frame {frame_idx}: {exc}"
                break

    def start(self) -> None:
        # Seed initial crisp frame synchronously before starting the 30fps encoder pipe
        self.push_manual_snapshot()
        if self._latest_frame is None:
            raise RuntimeError("Failed to capture initial PNG seed frame before recording.")

        ffmpeg_cmd = [
            self.ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "warning",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "-framerate",
            str(self.fps),
            "-i",
            "-",
            "-vf",
            f"scale={self.width}:{self.height}:flags=lanczos,setsar=1",
            "-r",
            str(self.fps),
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-profile:v",
            "high",
            "-level",
            "4.1",
            "-movflags",
            "+faststart",
            "-an",
            str(self.out_path),
        ]
        self._ffmpeg_proc = subprocess.Popen(
            ffmpeg_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()

        self._cdp = self.ctx.new_cdp_session(self.page)
        self._cdp.on("Page.screencastFrame", self._on_screencast_frame)
        self._cdp.send(
            "Page.startScreencast",
            {
                "format": "png",
                "maxWidth": self.width,
                "maxHeight": self.height,
                "everyNthFrame": 1,
            },
        )

        self._writer_thread = threading.Thread(target=self._pacer_loop, daemon=True)
        self._writer_thread.start()

    def restart_screencast(self) -> None:
        """Ensure screencast stays active after same-tab URL navigation."""
        if self._cdp is None or self._stop_event.is_set():
            return
        try:
            self._cdp.send(
                "Page.startScreencast",
                {
                    "format": "png",
                    "maxWidth": self.width,
                    "maxHeight": self.height,
                    "everyNthFrame": 1,
                },
            )
        except Exception:
            pass

    def stop(self) -> None:
        self._stop_event.set()
        if self._cdp is not None:
            try:
                self._cdp.send("Page.stopScreencast")
            except Exception:
                pass
            try:
                self._cdp.detach()
            except Exception:
                pass
            self._cdp = None

        if self._writer_thread is not None:
            self._writer_thread.join(timeout=10.0)
            self._writer_thread = None

        if self._ffmpeg_proc is not None:
            try:
                if self._ffmpeg_proc.stdin:
                    self._ffmpeg_proc.stdin.flush()
                    self._ffmpeg_proc.stdin.close()
            except Exception:
                pass
            ret = self._ffmpeg_proc.wait(timeout=60.0)
            if self._stderr_thread is not None:
                self._stderr_thread.join(timeout=5.0)
            stderr_text = "".join(self._stderr_chunks)[-1800:]
            if ret != 0 or self.pipe_error:
                raise RuntimeError(
                    f"ffmpeg pipe exited with code {ret} (pipe_error={self.pipe_error}):\n{stderr_text}"
                )
            self._ffmpeg_proc = None


# ============================================================================
# PLAYWRIGHT JS OVERLAY ENGINE (Lower-Third HUD + Smooth Scroll + Closing Card)
# ============================================================================

HUD_BOOTSTRAP_JS = r"""
(cfg) => {
  // Ensure clean bottom breathing room so scrolled content clears the lower-third bar
  document.documentElement.style.scrollBehavior = 'auto';
  document.body.style.paddingBottom = '96px';

  // Smooth cubic ease scroll helper
  window.__pulsepmSmoothScroll = (targetY, durationMs) => {
    return new Promise((resolve) => {
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const dest = Math.max(0, Math.min(targetY, maxY));
      const startY = window.scrollY;
      const delta = dest - startY;
      if (Math.abs(delta) < 2 || durationMs <= 20) {
        window.scrollTo(0, dest);
        resolve();
        return;
      }
      const t0 = performance.now();
      const step = (now) => {
        const p = Math.min(1, (now - t0) / durationMs);
        const eased = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
        window.scrollTo(0, startY + delta * eased);
        if (p < 1) {
          requestAnimationFrame(step);
        } else {
          resolve();
        }
      };
      requestAnimationFrame(step);
    });
  };

  // Remove any stale overlay nodes before fresh mount
  for (const id of ['pulsepm-video-hud-style', 'pulsepm-video-hud', 'pulsepm-closing-overlay']) {
    const node = document.getElementById(id);
    if (node) node.remove();
  }

  const style = document.createElement('style');
  style.id = 'pulsepm-video-hud-style';
  style.textContent = `
    #pulsepm-video-hud {
      position: fixed;
      left: 20px;
      right: 20px;
      bottom: 12px;
      z-index: 2147483640;
      pointer-events: none;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: linear-gradient(180deg, rgba(10, 15, 25, 0.90) 0%, rgba(7, 11, 18, 0.95) 100%);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      border: 1px solid rgba(139, 92, 246, 0.42);
      border-radius: 10px;
      box-shadow: 0 12px 34px rgba(0, 0, 0, 0.60), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      overflow: hidden;
      transition: opacity 240ms ease, transform 240ms ease, padding 200ms ease;
    }
    #pulsepm-video-hud.compact {
      left: 28px;
      right: 28px;
      bottom: 8px;
      opacity: 0.94;
      border-color: rgba(56, 189, 248, 0.45);
    }
    #pulsepm-video-hud.hidden-hud {
      opacity: 0;
      transform: translateY(10px);
    }
    .ppm-hud-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 10px 16px 9px 16px;
    }
    #pulsepm-video-hud.compact .ppm-hud-inner {
      padding: 6px 14px 6px 14px;
    }
    .ppm-hud-left {
      min-width: 0;
      flex: 1 1 auto;
    }
    .ppm-hud-meta {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 3px;
    }
    #pulsepm-video-hud.compact .ppm-hud-meta {
      margin-bottom: 1px;
    }
    .ppm-chapter-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(139, 92, 246, 0.24);
      border: 1px solid rgba(167, 139, 250, 0.50);
      color: #ede9fe;
      font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      white-space: nowrap;
    }
    .ppm-live-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 8px #10b981;
      display: inline-block;
    }
    .ppm-status-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 4px;
      font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }
    .ppm-status-live {
      background: rgba(16, 185, 129, 0.16);
      border: 1px solid rgba(16, 185, 129, 0.45);
      color: #6ee7b7;
    }
    .ppm-status-sbf {
      background: rgba(56, 189, 248, 0.15);
      border: 1px solid rgba(56, 189, 248, 0.42);
      color: #7dd3fc;
    }
    .ppm-hud-headline {
      color: #f8fafc;
      font-size: 14px;
      font-weight: 700;
      letter-spacing: -0.01em;
      line-height: 1.25;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    #pulsepm-video-hud.compact .ppm-hud-headline {
      font-size: 12.5px;
    }
    .ppm-hud-sub {
      color: #cbd5e1;
      font-size: 11px;
      line-height: 1.3;
      margin-top: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    #pulsepm-video-hud.compact .ppm-hud-sub {
      display: none;
    }
    .ppm-hud-right {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-shrink: 0;
    }
    .ppm-badge {
      padding: 4px 8px;
      border-radius: 6px;
      font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
      font-size: 10.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      border: 1px solid rgba(148, 163, 184, 0.25);
      background: rgba(15, 23, 42, 0.85);
      color: #e2e8f0;
    }
    .ppm-badge-emerald {
      border-color: rgba(16, 185, 129, 0.45);
      background: rgba(16, 185, 129, 0.14);
      color: #a7f3d0;
    }
    .ppm-badge-violet {
      border-color: rgba(139, 92, 246, 0.48);
      background: rgba(139, 92, 246, 0.16);
      color: #ddd6fe;
    }
    .ppm-badge-sky {
      border-color: rgba(56, 189, 248, 0.45);
      background: rgba(56, 189, 248, 0.14);
      color: #bae6fd;
    }
    .ppm-badge-amber {
      border-color: rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.14);
      color: #fde68a;
    }
    .ppm-clock {
      padding: 4px 8px;
      border-radius: 6px;
      background: rgba(2, 6, 14, 0.85);
      border: 1px solid rgba(51, 65, 85, 0.7);
      font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
      font-size: 10.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: #94a3b8;
      min-width: 82px;
      text-align: center;
    }
    .ppm-progress-track {
      height: 3px;
      width: 100%;
      background: rgba(30, 41, 59, 0.85);
      position: relative;
      overflow: hidden;
    }
    .ppm-progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #8b5cf6 0%, #38bdf8 55%, #10b981 100%);
      will-change: width;
    }

    /* Full-Viewport Act 6 Closing Telemetry Overlay */
    #pulsepm-closing-overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483645;
      background: radial-gradient(circle at 18% 15%, rgba(139, 92, 246, 0.18), transparent 44%),
                  radial-gradient(circle at 82% 82%, rgba(16, 185, 129, 0.14), transparent 46%),
                  rgba(6, 9, 15, 0.97);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 28px 36px 22px 36px;
      color: #f8fafc;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      opacity: 0;
      pointer-events: none;
      transition: opacity 420ms ease;
    }
    #pulsepm-closing-overlay.visible {
      opacity: 1;
    }
    .ppm-close-grid {
      display: grid;
      grid-template-columns: 1.04fr 0.96fr;
      gap: 20px;
      margin: 14px 0;
      flex: 1 1 auto;
      min-height: 0;
    }
    .ppm-card {
      background: rgba(11, 17, 28, 0.92);
      border: 1px solid rgba(51, 65, 85, 0.85);
      border-radius: 10px;
      padding: 15px 18px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    }
    .ppm-card-title {
      font-family: 'JetBrains Mono', ui-monospace, monospace;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #a78bfa;
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .ppm-cu-table {
      width: 100%;
      border-collapse: collapse;
      font-family: 'JetBrains Mono', ui-monospace, monospace;
      font-size: 11.5px;
      font-variant-numeric: tabular-nums;
    }
    .ppm-cu-table tr {
      border-bottom: 1px solid rgba(30, 41, 59, 0.85);
    }
    .ppm-cu-table tr:last-child {
      border-bottom: none;
    }
    .ppm-cu-table td {
      padding: 7.5px 4px;
      white-space: nowrap;
    }
    .ppm-cu-table td:first-child {
      color: #e2e8f0;
      font-weight: 600;
      padding-right: 10px;
    }
    .ppm-cu-table td:nth-child(2) {
      color: #34d399;
      font-weight: 700;
      text-align: right;
      white-space: nowrap;
      padding-right: 14px;
    }
    .ppm-cu-table td:last-child {
      color: #94a3b8;
      font-size: 10.5px;
      text-align: right;
      white-space: nowrap;
    }
  `;
  document.head.appendChild(style);

  const hud = document.createElement('div');
  hud.id = 'pulsepm-video-hud';
  const statusClass = cfg.isLiveDevnet ? 'ppm-status-live' : 'ppm-status-sbf';
  hud.innerHTML = `
    <div class="ppm-hud-inner">
      <div class="ppm-hud-left">
        <div class="ppm-hud-meta">
          <span class="ppm-chapter-pill"><span class="ppm-live-dot" id="ppm-live-dot"></span><span id="ppm-hud-chapter">ACT 1 / 6</span></span>
          <span class="ppm-status-pill ${statusClass}" id="ppm-hud-status">${cfg.statusLabel}</span>
          <span class="ppm-status-pill ppm-status-live">$0.00 MAINNET RISK</span>
        </div>
        <div class="ppm-hud-headline" id="ppm-hud-headline">PulsePM v2 — Pure-Native Solana SBF Institutional Terminal</div>
        <div class="ppm-hud-sub" id="ppm-hud-sub">Loading verified telemetry…</div>
      </div>
      <div class="ppm-hud-right">
        <div id="ppm-hud-badges" style="display:flex;align-items:center;gap:6px;"></div>
        <div class="ppm-clock" id="ppm-hud-clock">00:00 / 02:26</div>
      </div>
    </div>
    <div class="ppm-progress-track">
      <div class="ppm-progress-fill" id="ppm-progress-fill"></div>
    </div>
  `;
  document.body.appendChild(hud);

  const totalSec = Math.max(1, Number(cfg.totalDurationSec || 146));
  const initialElapsedSec = Math.max(0, Number(cfg.initialElapsedSec || 0));
  const perfOrigin = performance.now() - initialElapsedSec * 1000;

  const fmtTime = (sec) => {
    const s = Math.max(0, Math.min(Math.floor(sec), Math.round(totalSec)));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  };
  const totalLabel = fmtTime(Math.round(totalSec));

  window.__pulsepmHudTickStop = false;
  const tick = (now) => {
    if (window.__pulsepmHudTickStop) return;
    const elapsed = Math.max(0, (now - perfOrigin) / 1000);
    const pct = Math.min(100, (elapsed / totalSec) * 100);
    const fill = document.getElementById('ppm-progress-fill');
    if (fill) fill.style.width = `${pct.toFixed(3)}%`;
    const clock = document.getElementById('ppm-hud-clock');
    if (clock) clock.textContent = `${fmtTime(elapsed)} / ${totalLabel}`;
    const dot = document.getElementById('ppm-live-dot');
    if (dot) {
      const pulse = 0.58 + 0.42 * Math.sin(now / 360);
      dot.style.opacity = pulse.toFixed(3);
    }
    const closeFill = document.getElementById('ppm-close-progress-fill');
    if (closeFill) closeFill.style.width = `${pct.toFixed(3)}%`;
    const closeClock = document.getElementById('ppm-close-clock');
    if (closeClock) closeClock.textContent = `${fmtTime(elapsed)} / ${totalLabel}`;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  window.__pulsepmSetHud = (state) => {
    const el = document.getElementById('pulsepm-video-hud');
    if (!el) return;
    el.classList.toggle('compact', Boolean(state.compact));
    el.classList.toggle('hidden-hud', Boolean(state.hidden));
    const ch = document.getElementById('ppm-hud-chapter');
    const hl = document.getElementById('ppm-hud-headline');
    const sub = document.getElementById('ppm-hud-sub');
    const badges = document.getElementById('ppm-hud-badges');
    if (ch && state.chapter !== undefined) ch.textContent = state.chapter;
    if (hl && state.headline !== undefined) hl.textContent = state.headline;
    if (sub && state.subtitle !== undefined) sub.textContent = state.subtitle;
    if (badges && Array.isArray(state.badges)) {
      badges.innerHTML = '';
      for (const b of state.badges) {
        const span = document.createElement('span');
        span.className = `ppm-badge ${b.tone ? 'ppm-badge-' + b.tone : ''}`;
        span.textContent = b.text;
        badges.appendChild(span);
      }
    }
  };

  window.__pulsepmShowClosing = (payload) => {
    const hudEl = document.getElementById('pulsepm-video-hud');
    if (hudEl) hudEl.classList.add('hidden-hud');

    let ov = document.getElementById('pulsepm-closing-overlay');
    if (ov) ov.remove();
    ov = document.createElement('div');
    ov.id = 'pulsepm-closing-overlay';

    const statusBadgeClass = payload.isLiveDevnet ? 'ppm-status-live' : 'ppm-status-sbf';
    const marketRowsHtml = payload.marketRows
      .map(
        (m) => `
          <div style="display:flex;flex-direction:column;gap:3px;padding:7px 10px;border-radius:6px;background:rgba(15,23,42,0.78);border:1px solid rgba(51,65,85,0.68);font-family:'JetBrains Mono',monospace;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
              <span style="color:#f8fafc;font-size:11.5px;font-weight:700;white-space:nowrap;">#${m.idx} ${m.symbol}</span>
              <span style="color:${m.accent};font-size:10px;font-weight:600;white-space:nowrap;">${m.badge}</span>
            </div>
            <div style="color:#94a3b8;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${m.detail}</div>
          </div>`
      )
      .join('');

    const cuRowsHtml = payload.cuRows
      .map(
        (r) => `
          <tr>
            <td>${r.label}</td>
            <td>${r.cu}</td>
            <td>${r.note}</td>
          </tr>`
      )
      .join('');

    const explorerLineHtml = payload.explorerProgramUrl
      ? `<div style="margin-top:5px;font-family:'JetBrains Mono',monospace;font-size:10.5px;color:#7dd3fc;">Explorer: ${payload.explorerProgramUrl}</div>`
      : `<div style="margin-top:5px;font-family:'JetBrains Mono',monospace;font-size:10.5px;color:#94a3b8;">Local Agave 4.4.2 SBF Program: <span style="color:#7dd3fc;">${payload.localProgramId}</span></div>`;

    const pythLineHtml = payload.pythTxUrl
      ? `<div style="margin-top:5px;font-family:'JetBrains Mono',monospace;font-size:10.5px;color:#6ee7b7;">Market #3 Pyth Proof TX: ${payload.pythTxUrl}</div>`
      : `<div style="margin-top:5px;font-family:'JetBrains Mono',monospace;font-size:10.5px;color:#cbd5e1;">Pyth Settlement Proof: <span style="color:#6ee7b7;">ResolveMarketPyth 27,007 CU (Tier-1 cross + Tier-2 +600s)</span></div>`;

    ov.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(51,65,85,0.75);padding-bottom:14px;">
        <div>
          <div style="display:flex;align-items:center;gap:10px;">
            <span style="display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:8px;background:rgba(139,92,246,0.22);border:1px solid rgba(167,139,250,0.55);font-family:'JetBrains Mono',monospace;font-size:13px;font-weight:800;color:#ede9fe;">PPM</span>
            <div>
              <div style="font-size:24px;font-weight:800;letter-spacing:-0.02em;color:#ffffff;">PulsePM v2 — Verified Architecture &amp; Telemetry Summary</div>
              <div style="font-size:12.5px;color:#94a3b8;">Manipulation-Proof 5x Binary Perps &amp; Dynamic pm-AMM · Trustless Pyth Hermes v2 Settlement on Solana</div>
            </div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="ppm-status-pill ${statusBadgeClass}" style="font-size:11px;padding:5px 10px;">${payload.statusLabel}</span>
          <span class="ppm-status-pill ppm-status-live" style="font-size:11px;padding:5px 10px;">$0.00 MAINNET RISK</span>
        </div>
      </div>

      <div class="ppm-close-grid">
        <div style="display:flex;flex-direction:column;gap:14px;">
          <div class="ppm-card">
            <div class="ppm-card-title">
              <span>On-Chain Program &amp; Frozen SBF Artifact</span>
              <span style="color:#6ee7b7;">0 Anchor · 0 Floats · 0 Panics · 0 Unsafe</span>
            </div>
            <div style="font-family:'JetBrains Mono',monospace;font-size:11px;color:#94a3b8;">${payload.programIdLabel}</div>
            <div style="font-family:'JetBrains Mono',monospace;font-size:14px;font-weight:700;color:#ffffff;margin-top:2px;letter-spacing:0.01em;">${payload.programId}</div>
            ${explorerLineHtml}
            ${pythLineHtml}
            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:11px;font-family:'JetBrains Mono',monospace;">
              <div style="background:rgba(15,23,42,0.85);border:1px solid rgba(51,65,85,0.7);border-radius:6px;padding:7px 9px;">
                <div style="font-size:9.5px;color:#94a3b8;">FROZEN SBF BINARY</div>
                <div style="font-size:13px;font-weight:700;color:#f8fafc;">297,096 B</div>
                <div style="font-size:9.5px;color:#6ee7b7;">≤ 327,680 B cap</div>
              </div>
              <div style="background:rgba(15,23,42,0.85);border:1px solid rgba(51,65,85,0.7);border-radius:6px;padding:7px 9px;">
                <div style="font-size:9.5px;color:#94a3b8;">5-PDA PPM*02 ABI</div>
                <div style="font-size:13px;font-weight:700;color:#f8fafc;">905 B · 17 ixs</div>
                <div style="font-size:9.5px;color:#bae6fd;">Tags 0..16 · PPMEVT02</div>
              </div>
              <div style="background:rgba(15,23,42,0.85);border:1px solid rgba(51,65,85,0.7);border-radius:6px;padding:7px 9px;">
                <div style="font-size:9.5px;color:#94a3b8;">SOLVENCY DRIFT</div>
                <div style="font-size:13px;font-weight:700;color:#34d399;">$0.00 / 0 drift</div>
                <div style="font-size:9.5px;color:#ddd6fe;">Keeper +$12.31 bounty</div>
              </div>
            </div>
          </div>

          <div class="ppm-card">
            <div class="ppm-card-title">
              <span>4 Markets &amp; Pyth Settlement Coverage</span>
              <span style="color:#7dd3fc;">Actions v2.2.1 · 16 KB HTTP 413</span>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:7px;">
              ${marketRowsHtml}
            </div>
            <div style="margin-top:8px;font-family:'JetBrains Mono',monospace;font-size:10px;color:#94a3b8;">
              Dynamic Fee: <span style="color:#f8fafc;">20–150 bps</span> · EWMA Funding Cap: <span style="color:#f8fafc;">±50 bps/hr</span> · SHA-256: <span style="color:#cbd5e1;">${payload.soShaShort}</span>
            </div>
          </div>

          <div class="ppm-card" style="padding:12px 18px;">
            <div class="ppm-card-title" style="margin-bottom:8px;">
              <span>Deterministic Verification &amp; Test Matrix</span>
              <span style="color:#34d399;">ALL GATES PASS</span>
            </div>
            <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;font-family:'JetBrains Mono',monospace;text-align:center;">
              <div style="background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.38);border-radius:6px;padding:7px 4px;">
                <div style="font-size:14px;font-weight:800;color:#6ee7b7;">32 / 32</div>
                <div style="font-size:9.5px;color:#cbd5e1;">Rust SBF Tests</div>
              </div>
              <div style="background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.38);border-radius:6px;padding:7px 4px;">
                <div style="font-size:14px;font-weight:800;color:#7dd3fc;">47 / 47</div>
                <div style="font-size:9.5px;color:#cbd5e1;">SDK (48/48 Online)</div>
              </div>
              <div style="background:rgba(139,92,246,0.14);border:1px solid rgba(167,139,250,0.42);border-radius:6px;padding:7px 4px;">
                <div style="font-size:14px;font-weight:800;color:#ddd6fe;">9 / 9</div>
                <div style="font-size:9.5px;color:#cbd5e1;">Actions v2.2.1</div>
              </div>
              <div style="background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.38);border-radius:6px;padding:7px 4px;">
                <div style="font-size:14px;font-weight:800;color:#6ee7b7;">9 / 9</div>
                <div style="font-size:9.5px;color:#cbd5e1;">Keeper v2 Tests</div>
              </div>
            </div>
          </div>
        </div>

        <div class="ppm-card" style="display:flex;flex-direction:column;justify-content:space-between;">
          <div>
            <div class="ppm-card-title">
              <span>Empirical Agave 4.4.2 SBF Compute Profile</span>
              <span style="color:#6ee7b7;">Peak 57,034 CU ≤ 68k</span>
            </div>
            <table class="ppm-cu-table">
              <tbody>
                ${cuRowsHtml}
              </tbody>
            </table>
          </div>
          <div style="margin-top:10px;padding:9px 11px;border-radius:7px;background:rgba(139,92,246,0.12);border:1px solid rgba(139,92,246,0.38);font-family:'JetBrains Mono',monospace;font-size:10.5px;color:#ddd6fe;line-height:1.45;">
            <strong>Attribution Discipline:</strong> 45,737 CU is measured strictly for <strong>1+3 Atomic Spot Onboarding</strong> (InitAndFaucet + SwapSpot); 1+6 Atomic Perp Onboarding is ~25.6k–30k CU. Partial Liq guarantees ≥ 12% post-margin with $0.00 bad debt.
          </div>
        </div>
      </div>

      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;font-family:'JetBrains Mono',monospace;font-size:11px;color:#94a3b8;margin-bottom:8px;">
          <span>GitHub: <strong style="color:#e2e8f0;">github.com/Kobflish1/pulse-pm</strong> · Live App: <strong style="color:#7dd3fc;">kobflish1.github.io/pulse-pm/</strong>${payload.actionsUrl ? ` · Actions: <strong style="color:#6ee7b7;">${payload.actionsUrl}</strong>` : ''}</span>
          <span class="ppm-clock" id="ppm-close-clock">02:26 / 02:26</span>
        </div>
        <div class="ppm-progress-track" style="border-radius:999px;height:4px;">
          <div class="ppm-progress-fill" id="ppm-close-progress-fill" style="width:95%;"></div>
        </div>
      </div>
    `;

    document.body.appendChild(ov);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        ov.classList.add('visible');
      });
    });
  };
}
"""


class StoryboardClock:
    """Wall-clock deadline scheduler that absorbs click/navigation latency with zero drift."""

    def __init__(self, page, start_monotonic: float, total_sec: float, min_hold_sec: float):
        self.page = page
        self.start = start_monotonic
        self.total_sec = total_sec
        self.min_hold_sec = min_hold_sec
        self.cursor_sec = 0.0

    def elapsed(self) -> float:
        return max(0.0, time.monotonic() - self.start)

    def wait_until_step_end(self, step_duration_sec: float) -> None:
        self.cursor_sec += step_duration_sec
        target_mono = self.start + self.cursor_sec
        remaining = target_mono - time.monotonic()
        wait_s = max(self.min_hold_sec, remaining)
        if wait_s > 0.01:
            self.page.wait_for_timeout(int(round(wait_s * 1000)))


def safe_click(page, locator, timeout: int = 3500) -> bool:
    try:
        if locator.count() > 0:
            locator.first.click(timeout=timeout)
            return True
    except Exception:
        pass
    return False


def smooth_scroll(page, target_y: int, duration_ms: int) -> None:
    try:
        page.evaluate(
            "([y, d]) => window.__pulsepmSmoothScroll ? window.__pulsepmSmoothScroll(y, d) : window.scrollTo(0, y)",
            [target_y, duration_ms],
        )
    except Exception:
        pass


def scroll_to_bottom(page, duration_ms: int) -> None:
    try:
        page.evaluate(
            """(d) => {
                const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
                if (window.__pulsepmSmoothScroll) {
                    return window.__pulsepmSmoothScroll(maxY, d);
                }
                window.scrollTo(0, maxY);
            }""",
            duration_ms,
        )
    except Exception:
        pass


def read_dom_market_symbols(page) -> list[str]:
    """Read the 4 active market tickers rendered in DislocationBanner directly from DOM."""
    try:
        symbols = page.evaluate(
            """() => {
                const out = [];
                const buttons = Array.from(document.querySelectorAll('main section button'));
                for (const b of buttons) {
                    const spans = Array.from(b.querySelectorAll('span'));
                    if (spans.length >= 2 && /^#\\d+\\s+/.test((spans[0].textContent || '').trim())) {
                        out.push((spans[1].textContent || '').trim());
                    }
                }
                return out.slice(0, 4);
            }"""
        )
        if isinstance(symbols, list) and len(symbols) == 4 and all(symbols):
            return [str(s) for s in symbols]
    except Exception:
        pass
    return list(CANONICAL_DEVNET_MARKETS)


def select_market_card(page, idx: int) -> bool:
    return safe_click(page, page.locator("main section button", has_text=f"#{idx} "))


def mount_hud(page, telemetry: dict[str, Any], total_sec: float, elapsed_sec: float = 0.0) -> None:
    page.evaluate(
        HUD_BOOTSTRAP_JS,
        {
            "isLiveDevnet": telemetry["is_live_devnet"],
            "statusLabel": telemetry["status_label"],
            "totalDurationSec": total_sec,
            "initialElapsedSec": elapsed_sec,
        },
    )


def set_hud(
    page,
    chapter: str,
    headline: str,
    subtitle: str,
    badges: list[dict[str, str]],
    compact: bool = False,
    hidden: bool = False,
) -> None:
    page.evaluate(
        "s => window.__pulsepmSetHud && window.__pulsepmSetHud(s)",
        {
            "chapter": chapter,
            "headline": headline,
            "subtitle": subtitle,
            "badges": badges,
            "compact": compact,
            "hidden": hidden,
        },
    )


def build_closing_payload(
    telemetry: dict[str, Any], dom_symbols: list[str]
) -> dict[str, Any]:
    cu = telemetry["cu"]
    if telemetry["is_live_devnet"] and telemetry["seeded_markets"]:
        market_rows = []
        for idx, m in enumerate(telemetry["seeded_markets"][:4]):
            pda_short = _short_key(str(m.get("market_pda") or ""))
            is_pyth_settled = bool(m.get("explorer_pyth_settlement_tx_url"))
            market_rows.append(
                {
                    "idx": m.get("market_id", idx),
                    "symbol": m.get("symbol") or dom_symbols[idx],
                    "badge": "PYTH SETTLED" if is_pyth_settled else "DEVNET LIVE",
                    "detail": f"PDA {pda_short}",
                    "accent": "#6ee7b7" if is_pyth_settled else "#7dd3fc",
                }
            )
    else:
        canonical_map = [
            ("SOL-80-DEC15", "pm-AMM + 5x Perp"),
            ("BTC-60K-DEC15", "pm-AMM + 5x Perp"),
            ("ETH-2000-DEC15", "4-Digit Strike"),
            ("SOL-LIVE-PYTH", "Pyth Proof"),
        ]
        market_rows = []
        for idx in range(4):
            ui_sym = dom_symbols[idx] if idx < len(dom_symbols) else canonical_map[idx][0]
            seed_sym, role = canonical_map[idx]
            detail = (
                f"Devnet seed: {seed_sym}"
                if ui_sym != seed_sym
                else "Verified SBF Market"
            )
            market_rows.append(
                {
                    "idx": idx,
                    "symbol": ui_sym,
                    "badge": role,
                    "detail": detail,
                    "accent": "#6ee7b7" if idx == 3 else "#7dd3fc",
                }
            )

    cu_rows = [
        {
            "label": "1+3 Atomic Spot Onboarding",
            "cu": f"{cu['atomic_spot_1_3']:,} CU",
            "note": "InitAndFaucet + SwapSpot",
        },
        {
            "label": "SwapSpot Buy Warm (Eq / Tox)",
            "cu": f"{cu['warm_buy_eq']:,} / {cu['warm_buy_tox']:,} CU",
            "note": "≤ 55k ceiling (2-pass)",
        },
        {
            "label": "SwapSpot Sell O(1) Closed-Form",
            "cu": f"{cu['sell_closed_form']:,} CU",
            "note": "Zero Newton iterations",
        },
        {
            "label": "Peak Single-Ix (1st-Time Buy)",
            "cu": f"{cu['peak_single_ix']:,} CU",
            "note": "≤ 68k global ceiling",
        },
        {
            "label": "Complete-Set Mint / Merge (12)",
            "cu": f"{cu['mint']:,} / {cu['merge']:,} CU",
            "note": "0 bps · open post-exp",
        },
        {
            "label": "HarvestShelteredUsdc (Tag 13)",
            "cu": f"{cu['lp_shelter']:,} CU",
            "note": "Q40 MasterChef Shelter",
        },
        {
            "label": "OpenOrModifyPerp (Tag 6)",
            "cu": f"{cu['open_perp']:,} CU",
            "note": "1+6 Perp ~25.6k–30k",
        },
        {
            "label": "Partial / Full Liq / ADL (9,15)",
            "cu": f"{cu['partial_liq']:,} / {cu['full_liq']:,} / {cu['adl']:,} CU",
            "note": "≥12% · $0 badDebt",
        },
        {
            "label": "ResolveMarketPyth (Tag 14)",
            "cu": f"{cu['resolve_pyth']:,} CU",
            "note": "Tier-1 + Tier-2 (+600s)",
        },
    ]

    return {
        "isLiveDevnet": telemetry["is_live_devnet"],
        "statusLabel": telemetry["status_label"],
        "programIdLabel": telemetry["program_id_label"],
        "programId": telemetry["program_id"],
        "localProgramId": telemetry["local_program_id"],
        "explorerProgramUrl": (
            _short_url(telemetry["explorer_program_url"], 68)
            if telemetry["explorer_program_url"]
            else None
        ),
        "pythTxUrl": (
            _short_url(telemetry["pyth_settlement_tx_url"], 68)
            if telemetry["pyth_settlement_tx_url"]
            else None
        ),
        "actionsUrl": (
            _short_url(telemetry["actions_public_url"], 44)
            if telemetry["actions_public_url"]
            else None
        ),
        "soShaShort": f"{telemetry['so_sha256'][:12]}…{telemetry['so_sha256'][-8:]}",
        "marketRows": market_rows,
        "cuRows": cu_rows,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Record PulsePM v2 HD 1440x900@30fps walkthrough MP4 via Playwright CDP + ffmpeg."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help=(
            f"Output MP4 path (default: {DEFAULT_FULL_OUT} in full mode; "
            f"{DEFAULT_DRYRUN_OUT} in --fast-dry-run mode)."
        ),
    )
    parser.add_argument(
        "--fast-dry-run",
        action="store_true",
        help="Run a compressed ~15s 6-act storyboard smoke test verifying Playwright + ffmpeg + ffprobe.",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=4174,
        help="Port for local vite preview server (default: 4174, avoiding visual_qa.py 4173).",
    )
    parser.add_argument(
        "--ffmpeg",
        type=str,
        default="/opt/homebrew/bin/ffmpeg",
        help="Path to ffmpeg binary (default: /opt/homebrew/bin/ffmpeg with PATH fallback).",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    out_path: Path = (
        args.out.expanduser().resolve()
        if args.out is not None
        else (DEFAULT_DRYRUN_OUT if args.fast_dry_run else DEFAULT_FULL_OUT)
    )

    # Hard boundary: never write video artifacts inside projects/solana_pulse_pm/
    try:
        out_path.relative_to(PROJECT_ROOT.resolve())
        sys.stderr.write(
            f"ERROR: Refusing to save video inside {PROJECT_ROOT} "
            f"(publish_github.py rejects files >= 2 MB). Use runs/ or /tmp/.\n"
        )
        return 2
    except ValueError:
        pass

    if not (APP_DIR / "dist" / "index.html").exists():
        sys.stderr.write(
            f"ERROR: {APP_DIR / 'dist' / 'index.html'} not found. Run `(cd app && npm run build)` first.\n"
        )
        return 2

    ffmpeg_bin, ffprobe_bin = resolve_ffmpeg_binaries(args.ffmpeg)
    telemetry = load_deployment_telemetry()

    durations = ACT_DURATIONS_DRYRUN if args.fast_dry_run else ACT_DURATIONS_FULL
    planned_total_sec = sum(sum(v) for v in durations.values())
    scroll_ms = 140 if args.fast_dry_run else 560
    min_hold_sec = 0.25 if args.fast_dry_run else 1.5
    max_cap_sec = 24.5 if args.fast_dry_run else 149.2

    port = int(args.port)
    base_url = f"http://127.0.0.1:{port}/"
    out_path.parent.mkdir(parents=True, exist_ok=True)

    server = subprocess.Popen(
        [
            "npx",
            "vite",
            "preview",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--strictPort",
        ],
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
            if req.url.startswith(f"http://127.0.0.1:{port}") or req.url.startswith(
                f"http://localhost:{port}"
            ):
                broken_local_assets.append(entry)
            else:
                external_warnings.append(entry)

        def on_response(resp):
            if (
                resp.url.startswith(f"http://127.0.0.1:{port}")
                or resp.url.startswith(f"http://localhost:{port}")
            ) and resp.status >= 400:
                broken_local_assets.append(f"[{tag}] HTTP {resp.status} {resp.url}")

        page.on("console", on_console)
        page.on("pageerror", on_pageerror)
        page.on("requestfailed", on_requestfailed)
        page.on("response", on_response)

    recorder: CdpFfmpegRecorder | None = None

    try:
        wait_for_server(base_url)

        with sync_playwright() as p:
            chrome_path = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            launch_kwargs: dict[str, Any] = {
                "headless": True,
                "args": [
                    "--no-sandbox",
                    "--disable-gpu-sandbox",
                    "--font-render-hinting=medium",
                    "--force-color-profile=srgb",
                ],
            }
            if os.path.exists(chrome_path):
                launch_kwargs["executable_path"] = chrome_path

            browser = p.chromium.launch(**launch_kwargs)
            ctx = browser.new_context(
                viewport={"width": VIEWPORT_WIDTH, "height": VIEWPORT_HEIGHT},
                device_scale_factor=1,
            )

            page = ctx.new_page()
            attach_listeners(page, "walkthrough")

            page.goto(base_url, wait_until="domcontentloaded", timeout=30_000)
            try:
                page.wait_for_selector("text=Live Trade & Risk Tape", timeout=15_000)
            except Exception:
                pass
            # Allow live oracle/feed hydration & fonts to settle before Act 1 begins
            page.wait_for_timeout(1600 if args.fast_dry_run else 2400)

            dom_symbols = read_dom_market_symbols(page)
            markets_summary = " · ".join(dom_symbols)

            # Mount HUD & set Act 1 state BEFORE starting capture so frame #0 is crisp Act 1
            mount_hud(page, telemetry, planned_total_sec, elapsed_sec=0.0)
            select_market_card(page, 0)
            set_hud(
                page,
                chapter="ACT 1 / 6 · OVERVIEW",
                headline="PulsePM v2 — Pure-Native Agave SBF Terminal & 4-Market Selector",
                subtitle=f"Active Markets: {markets_summary} · 297,096 B Rust SBF (0 Anchor, 0 floats, 0 panics, 0 unsafe)",
                badges=[
                    {"text": "297,096 B SBF", "tone": "violet"},
                    {"text": "905 B 5-PDA ABI", "tone": "sky"},
                    {"text": "17 ixs (0..16)", "tone": "emerald"},
                ],
            )
            page.wait_for_timeout(120)

            recorder = CdpFfmpegRecorder(
                ctx=ctx,
                page=page,
                ffmpeg_bin=ffmpeg_bin,
                out_path=out_path,
                width=VIEWPORT_WIDTH,
                height=VIEWPORT_HEIGHT,
                fps=TARGET_FPS,
                max_duration_sec=max_cap_sec,
            )

            t_story_start = time.monotonic()
            recorder.start()
            clock = StoryboardClock(page, t_story_start, planned_total_sec, min_hold_sec)

            try:
                # ============================================================
                # ACT 1 (22s full / 2.4s dry): Overview & 4-Market Switching
                # ============================================================
                d1_0, d1_1, d1_2, d1_3 = durations["act1"]
                clock.wait_until_step_end(d1_0)

                select_market_card(page, 1)
                set_hud(
                    page,
                    chapter="ACT 1 / 6 · MARKET #1",
                    headline=f"Live Dislocation & EWMA Oracle Telemetry — {dom_symbols[1]}",
                    subtitle="Real-time pm-AMM YES probability vs EWMA Mark & live Pyth / Jupiter / Binance spot feeds",
                    badges=[
                        {"text": f"#1 {dom_symbols[1]}", "tone": "violet"},
                        {"text": "32/32 Rust · 47/47 SDK", "tone": "emerald"},
                        {"text": "9/9 Actions · 9/9 Keeper", "tone": "sky"},
                    ],
                )
                clock.wait_until_step_end(d1_1)

                select_market_card(page, 2)
                set_hud(
                    page,
                    chapter="ACT 1 / 6 · MARKET #2",
                    headline=f"Cross-Asset Binary Market Depth — {dom_symbols[2]}",
                    subtitle="Canonical 4-digit strike formatting · Isolated Spot vault never commingled with Perp margin",
                    badges=[
                        {"text": f"#2 {dom_symbols[2]}", "tone": "violet"},
                        {"text": "Spot Vault 100% Isolated", "tone": "emerald"},
                    ],
                )
                clock.wait_until_step_end(d1_2)

                select_market_card(page, 3)
                set_hud(
                    page,
                    chapter="ACT 1 / 6 · MARKET #3 PYTH PROOF",
                    headline=f"Trustless Pyth Settlement Market — {dom_symbols[3]}",
                    subtitle="Seeded target manifest: SOL-80-DEC15 · BTC-60K-DEC15 · ETH-2000-DEC15 · SOL-LIVE-PYTH",
                    badges=[
                        {"text": f"#3 {dom_symbols[3]}", "tone": "sky"},
                        {"text": "ResolveMarketPyth: 27,007 CU", "tone": "emerald"},
                    ],
                )
                clock.wait_until_step_end(d1_3)

                # ============================================================
                # ACT 2 (26s full / 2.8s dry): Dynamic pm-AMM Spot + 1+3 + Tag 12
                # ============================================================
                d2_0, d2_1, d2_2 = durations["act2"]
                select_market_card(page, 0)
                safe_click(page, page.locator("button", has_text="Live Prob & EWMA"))
                safe_click(page, page.locator("button", has_text="Spot pm-AMM"))
                smooth_scroll(page, 275, scroll_ms)
                set_hud(
                    page,
                    chapter="ACT 2 / 6 · SPOT PM-AMM",
                    headline="Dynamic pm-AMM Spot Ticket & 1+3 Atomic Spot Onboarding",
                    subtitle="1+3 Atomic Spot (InitAndFaucet + SwapSpot): 45,737 CU · Toxicity-aware 20–150 bps dynamic swap fee",
                    badges=[
                        {"text": "1+3 Spot: 45,737 CU", "tone": "emerald"},
                        {"text": "Fee: 20–150 bps", "tone": "violet"},
                        {"text": "Peak: 57,034 CU ≤ 68k", "tone": "sky"},
                    ],
                )
                clock.wait_until_step_end(d2_0)

                safe_click(page, page.locator("button", has_text="Slippage & Depth"))
                set_hud(
                    page,
                    chapter="ACT 2 / 6 · PM-AMM COMPUTE",
                    headline="Gaussian pm-AMM Warm-Start Newton Buy & O(1) Closed-Form Sell",
                    subtitle="Warm Buy: 38,130 CU (eq) / 52,558 CU (tox double-pass ≤ 55k) · O(1) Sell: 19,802 CU (zero Newton)",
                    badges=[
                        {"text": "Buy: 38,130 / 52,558 CU", "tone": "emerald"},
                        {"text": "O(1) Sell: 19,802 CU", "tone": "sky"},
                    ],
                )
                clock.wait_until_step_end(d2_1)

                safe_click(page, page.locator("button", has_text="Mint / Merge"))
                set_hud(
                    page,
                    chapter="ACT 2 / 6 · COMPLETE SETS (TAG 12)",
                    headline="0-bps Complete-Set Mint / Merge Arb Engine (1 USDC ⇔ 1 YES + 1 NO)",
                    subtitle="Empirically verified 9,622 CU Mint / 9,514 CU Merge · RT-A: Merge stays open pre-resolution post-expiry",
                    badges=[
                        {"text": "Mint: 9,622 CU", "tone": "sky"},
                        {"text": "Merge: 9,514 CU", "tone": "emerald"},
                        {"text": "0.00% Fee", "tone": "violet"},
                    ],
                )
                clock.wait_until_step_end(d2_2)

                # ============================================================
                # ACT 3 (26s full / 2.8s dry): 5x Binary Perps, EWMA, Liq & ADL
                # ============================================================
                d3_0, d3_1, d3_2 = durations["act3"]
                safe_click(page, page.locator("button", has_text="Live Prob & EWMA"))
                safe_click(page, page.locator("button", has_text="5x Perp"))
                safe_click(page, page.locator("button", has_text=re.compile(r"^5x$")))
                smooth_scroll(page, 285, scroll_ms)
                set_hud(
                    page,
                    chapter="ACT 3 / 6 · 5x BINARY PERPS",
                    headline="Manipulation-Proof 5x Binary Perps & EWMA Flash-Shield",
                    subtitle="OpenOrModifyPerp: 22,710 CU (1+6 Perp onboarding ~25.6k–30k CU) · Funding capped at ±50 bps/hr",
                    badges=[
                        {"text": "Perp: 22,710 CU", "tone": "violet"},
                        {"text": "EWMA Cap: ±50 bps/hr", "tone": "emerald"},
                        {"text": "1+6 Perp: ~25.6k–30k CU", "tone": "sky"},
                    ],
                )
                clock.wait_until_step_end(d3_0)

                safe_click(page, page.locator("button", has_text="SHORT YES Prob"))
                safe_click(page, page.locator("button", has_text=re.compile(r"^4x$")))
                set_hud(
                    page,
                    chapter="ACT 3 / 6 · DUAL-PRICE EXECUTION",
                    headline="Adverse-Selection Dual-Price Fill & Isolated Skew Guards",
                    subtitle="Post-decay EWMA mark separates spot wicks from liquidation price · Fresh opens require ≥ 12% margin",
                    badges=[
                        {"text": "Dual-Price Flash-Proof", "tone": "sky"},
                        {"text": "Post-Margin ≥ 12%", "tone": "emerald"},
                    ],
                )
                clock.wait_until_step_end(d3_1)

                scroll_to_bottom(page, scroll_ms)
                set_hud(
                    page,
                    chapter="ACT 3 / 6 · PARTIAL LIQ & ADL",
                    headline="Closed-Form Partial Liquidation & Zero-Forgive ADL Risk Engine",
                    subtitle="Partial Liq: 19,585 CU (≥ 12% post-margin) · Full Liq: 18,090 CU · ADL: 14,727 CU · badDebt = $0.00",
                    badges=[
                        {"text": "Partial Liq: 19,585 CU", "tone": "amber"},
                        {"text": "Full: 18,090 · ADL: 14,727 CU", "tone": "violet"},
                        {"text": "Bad Debt: $0.00", "tone": "emerald"},
                    ],
                )
                clock.wait_until_step_end(d3_2)

                # ============================================================
                # ACT 4 (26s full / 2.8s dry): Dynamic LVR Lab & Pyth Settlement
                # ============================================================
                d4_0, d4_1 = durations["act4"]
                smooth_scroll(page, 275, scroll_ms)
                safe_click(page, page.locator("button", has_text="Dynamic L(t) & LVR"))
                safe_click(page, page.locator("button", has_text="Dynamic LP"))
                set_hud(
                    page,
                    chapter="ACT 4 / 6 · DYNAMIC LVR LAB",
                    headline="Dynamic L(t) = L₀·√(τ/T) LVR Shield & Q40 MasterChef LP Shelter",
                    subtitle="Automatically shelters decaying liquidity from expiry LVR · HarvestShelteredUsdc (Tag 13): 9,827 CU",
                    badges=[
                        {"text": "LP Shelter: 9,827 CU", "tone": "emerald"},
                        {"text": "Dynamic L(t) vs Static/CPMM", "tone": "violet"},
                    ],
                )
                clock.wait_until_step_end(d4_0)

                select_market_card(page, 3)
                safe_click(page, page.locator("button", has_text="Solvency, Pyth & SBF"))
                smooth_scroll(page, 210, scroll_ms)
                set_hud(
                    page,
                    chapter="ACT 4 / 6 · PYTH HERMES V2 SETTLEMENT",
                    headline="Trustless Pyth PriceUpdateV2::Full Settlement & SBF Solvency Proofs",
                    subtitle="ResolveMarketPyth: 27,007 CU · Tier-1 unique expiry-crossing + deterministic Tier-2 expiry+600s fallback",
                    badges=[
                        {"text": "Pyth Resolve: 27,007 CU", "tone": "sky"},
                        {"text": "Tier-1 Cross + Tier-2 +600s", "tone": "emerald"},
                    ],
                )
                clock.wait_until_step_end(d4_1)

                # ============================================================
                # ACT 5 (24s full / 2.6s dry): Solana Actions v2.2.1 Blinks & Keeper v2
                # ============================================================
                d5_0, d5_1, d5_2 = durations["act5"]
                select_market_card(page, 0)
                smooth_scroll(page, 0, scroll_ms)
                safe_click(page, page.locator("button", has_text="Share Blink"))
                set_hud(
                    page,
                    chapter="ACT 5 / 6 · SOLANA ACTIONS v2.2.1",
                    headline="BlinkShareModal — X-Action-Version: 2.2.1 · 16 KB HTTP 413 · HTTPS dial.to Guard",
                    subtitle="1-signature atomic onboarding inside Solflare/Dialect Blinks",
                    badges=[
                        {"text": "Actions v2.2.1", "tone": "sky"},
                        {"text": "16 KB HTTP 413 Guard", "tone": "violet"},
                        {"text": "HTTPS dial.to Guard", "tone": "emerald"},
                    ],
                    compact=True,
                )
                clock.wait_until_step_end(d5_0)

                safe_click(page, page.locator('button[aria-label="Close Blink Modal"]'))

                # Hold last clean frame during URL navigation so zero unload flash appears
                recorder.set_updates_paused(True)
                deeplink_url = f"{base_url}?action=perp&market=1&dir=short&lev=4&usd=300"
                page.goto(deeplink_url, wait_until="domcontentloaded", timeout=30_000)
                try:
                    page.wait_for_selector(
                        "text=Pre-filled from Blink / Deep-Link", timeout=6_000
                    )
                except Exception:
                    pass
                mount_hud(
                    page,
                    telemetry,
                    planned_total_sec,
                    elapsed_sec=clock.elapsed(),
                )
                smooth_scroll(page, 275, 20)
                set_hud(
                    page,
                    chapter="ACT 5 / 6 · ?action= DEEP-LINK PREFILL",
                    headline="Universal Terminal Deep-Link (?action=perp&market=1&dir=short&lev=4&usd=300)",
                    subtitle="Zero-friction prefill into 4.0x SHORT YES on Market #1 with live margin & dual-price risk telemetry",
                    badges=[
                        {"text": "?action=perp · 4.0x SHORT", "tone": "violet"},
                        {"text": "$300 Prefill Live", "tone": "emerald"},
                    ],
                )
                page.wait_for_timeout(120)
                recorder.set_updates_paused(False)
                recorder.push_manual_snapshot()
                recorder.restart_screencast()
                clock.wait_until_step_end(d5_1)

                scroll_to_bottom(page, scroll_ms)
                set_hud(
                    page,
                    chapter="ACT 5 / 6 · PERMISSIONLESS KEEPER v2",
                    headline="Permissionless Keeper v2 — Cranks, Partial/Full Liq, ADL & Pyth Settle",
                    subtitle=f"Verified live cycle: ${telemetry['keeper_bounty_usd']:.2f} realized bounty · 0 drift (spot=0, global_oi=0, collateral=0)",
                    badges=[
                        {"text": f"Bounty: ${telemetry['keeper_bounty_usd']:.2f}", "tone": "emerald"},
                        {"text": "0 Solvency Drift", "tone": "sky"},
                        {"text": "9/9 Keeper Tests", "tone": "violet"},
                    ],
                )
                clock.wait_until_step_end(d5_2)

                # ============================================================
                # ACT 6 (22s full / 2.4s dry): Clean Closing Telemetry Overlay
                # ============================================================
                (d6_0,) = durations["act6"]
                closing_payload = build_closing_payload(telemetry, dom_symbols)
                page.evaluate("p => window.__pulsepmShowClosing(p)", closing_payload)
                clock.wait_until_step_end(d6_0)
            finally:
                t_story_end = time.monotonic()
                story_wall_sec = t_story_end - t_story_start
                recorder.stop()

            cdp_frames = recorder.cdp_frames_received
            encoded_frames = recorder.frames_encoded
            page.close()
            ctx.close()
            browser.close()

        # Probe final MP4 and enforce all RULING-06 invariants
        final_meta = probe_media(ffprobe_bin, out_path)
        dur = final_meta["duration_sec"]
        min_dur, max_dur = (10.0, 25.0) if args.fast_dry_run else (130.0, 149.8)

        checks = {
            "codec_h264": final_meta["codec_name"] == "h264",
            "resolution_1440x900": (
                final_meta["width"] == VIEWPORT_WIDTH
                and final_meta["height"] == VIEWPORT_HEIGHT
            ),
            "pix_fmt_yuv420p": final_meta["pix_fmt"] == "yuv420p",
            "fps_30": 29.5 <= final_meta["fps"] <= 30.5,
            "duration_in_bounds": min_dur <= dur <= max_dur,
            "cdp_frames_captured": cdp_frames >= 20,
            "zero_console_errors": len(console_errors) == 0,
            "zero_page_errors": len(page_errors) == 0,
            "zero_broken_local_assets": len(broken_local_assets) == 0,
        }
        passed = all(checks.values())

        report = {
            "status": "PASS" if passed else "FAIL",
            "mode": "fast_dry_run" if args.fast_dry_run else "full_production",
            "deployment_mode": telemetry["status_label"],
            "is_live_devnet": telemetry["is_live_devnet"],
            "program_id": telemetry["program_id"],
            "output_path": str(out_path),
            "dom_markets_captured": dom_symbols,
            "capture_stats": {
                "planned_sec": round(planned_total_sec, 2),
                "story_wall_sec": round(story_wall_sec, 3),
                "final_duration_sec": dur,
                "expected_bounds_sec": [min_dur, max_dur],
                "cdp_frames_received": cdp_frames,
                "frames_encoded_30fps": encoded_frames,
            },
            "ffprobe": final_meta,
            "checks": checks,
            "console_errors": console_errors,
            "page_errors": page_errors,
            "broken_local_assets": broken_local_assets,
            "external_warnings": external_warnings,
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
