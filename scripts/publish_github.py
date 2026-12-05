#!/usr/bin/env python3
"""Publish standalone PulsePM v2 repository and GitHub Pages site cleanly (non-destructive)."""
import json
import os
import pathlib
import shutil
import subprocess
import tempfile

SRC = pathlib.Path(__file__).resolve().parent.parent
REPO = "Kobflish1/pulse-pm"
REMOTE = f"https://github.com/{REPO}.git"
HOMEPAGE = "https://kobflish1.github.io/pulse-pm/"
DESC = (
    "PulsePM v2 — Manipulation-Proof 5x Binary Perps & Dynamic pm-AMM on Solana "
    "(Pure-Native Rust SBF, EWMA Flash-Shield, Closed-Form Partial Liq, Trustless Pyth v2, Solana Actions v2.2.1)"
)
IGNORE_DIRS = {"node_modules", "target", "dist", ".git", "__pycache__", ".venv", ".wrangler"}
SECRET_SUBSTRINGS = (
    "keypair",
    "mnemonic",
    "keystore",
    "id_rsa",
    "id_ed25519",
    ".secret",
)
SECRET_EXTENSIONS = (
    ".pem",
    ".key",
    ".seed",
    ".secret",
    ".p12",
    ".pfx",
    ".log",
)


def is_excluded_file(fname: str) -> bool:
    low = fname.lower()
    if fname == ".DS_Store":
        return True
    if low == ".env" or low.startswith(".env.") or low.startswith(".env_"):
        return True
    if any(token in low for token in SECRET_SUBSTRINGS):
        return True
    if any(low.endswith(ext) for ext in SECRET_EXTENSIONS):
        return True
    return False


def run(cmd, cwd=None, check=True):
    return subprocess.run(cmd, cwd=cwd, check=check, text=True, capture_output=True)


def copy_clean_tree(src: pathlib.Path, dst: pathlib.Path) -> int:
    count = 0
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in IGNORE_DIRS]
        rel_root = pathlib.Path(root).relative_to(src)
        target_dir = dst / rel_root
        target_dir.mkdir(parents=True, exist_ok=True)
        for fname in files:
            if is_excluded_file(fname):
                continue
            src_f = pathlib.Path(root) / fname
            if src_f.stat().st_size >= 2_000_000:
                raise RuntimeError(f"Refusing to stage large file: {src_f}")
            shutil.copy2(src_f, target_dir / fname)
            count += 1
    return count


def main() -> None:
    view = run(["gh", "repo", "view", REPO], check=False)
    repo_exists = view.returncode == 0
    if not repo_exists:
        run([
            "gh", "repo", "create", REPO,
            "--public",
            "--description", DESC,
            "--homepage", HOMEPAGE,
        ])
        print(f"Created public repo: https://github.com/{REPO}")
    else:
        print(f"Using existing repo: https://github.com/{REPO}")

    with tempfile.TemporaryDirectory(prefix="pulsepm_pub_") as tmp:
        tmp_path = pathlib.Path(tmp)
        main_dir = tmp_path / "main"
        pages_dir = tmp_path / "gh_pages"

        # 1. Stage & push main branch cleanly
        clone_main = run(["git", "clone", "--branch", "main", REMOTE, str(main_dir)], check=False)
        if clone_main.returncode != 0:
            main_dir.mkdir(parents=True, exist_ok=True)
            run(["git", "init", "-b", "main"], cwd=main_dir)
            run(["git", "remote", "add", "origin", REMOTE], cwd=main_dir)
        else:
            for item in list(main_dir.iterdir()):
                if item.name == ".git":
                    continue
                if item.is_dir():
                    shutil.rmtree(item)
                else:
                    item.unlink()

        staged_count = copy_clean_tree(SRC, main_dir)
        run(["git", "add", "-A"], cwd=main_dir)
        status = run(["git", "status", "--porcelain"], cwd=main_dir).stdout.strip()
        if status:
            run([
                "git", "commit", "-m",
                "PulsePM v2.0: Hardened Pure-Native SBF Dynamic pm-AMM + 5x EWMA Perps + Trustless Pyth v2 + Solana Actions v2.2.1",
            ], cwd=main_dir)
            run(["git", "push", "-u", "origin", "main"], cwd=main_dir)
            print(f"Pushed main branch ({staged_count} files)")
        else:
            print(f"main branch already up-to-date ({staged_count} files)")

        # 2. Stage & push gh-pages branch from app/dist/
        dist_dir = SRC / "app" / "dist"
        if not (dist_dir / "index.html").exists():
            raise RuntimeError("Missing app/dist/index.html; build app first")

        clone_pages = run(["git", "clone", "--branch", "gh-pages", REMOTE, str(pages_dir)], check=False)
        if clone_pages.returncode != 0:
            pages_dir.mkdir(parents=True, exist_ok=True)
            run(["git", "init", "-b", "gh-pages"], cwd=pages_dir)
            run(["git", "remote", "add", "origin", REMOTE], cwd=pages_dir)
        else:
            for item in list(pages_dir.iterdir()):
                if item.name == ".git":
                    continue
                if item.is_dir():
                    shutil.rmtree(item)
                else:
                    item.unlink()

        pages_count = copy_clean_tree(dist_dir, pages_dir)
        (pages_dir / ".nojekyll").write_text("", encoding="utf-8")
        run(["git", "add", "-A"], cwd=pages_dir)
        pstatus = run(["git", "status", "--porcelain"], cwd=pages_dir).stdout.strip()
        if pstatus:
            run(["git", "commit", "-m", "Deploy PulsePM v2.0 institutional terminal to GitHub Pages"], cwd=pages_dir)
            run(["git", "push", "-u", "origin", "gh-pages"], cwd=pages_dir)
            print(f"Pushed gh-pages branch ({pages_count} dist files)")
        else:
            print(f"gh-pages branch already up-to-date ({pages_count} dist files)")

        # 3. Enable GitHub Pages on gh-pages root
        pages_api = run(
            ["gh", "api", "-X", "POST", f"repos/{REPO}/pages", "-f", "source[branch]=gh-pages", "-f", "source[path]=/"],
            check=False,
        )
        if pages_api.returncode != 0:
            pages_api = run(
                ["gh", "api", f"repos/{REPO}/pages"],
                check=False,
            )
        print("GitHub Pages API status:", pages_api.returncode)
        if pages_api.stdout.strip():
            try:
                info = json.loads(pages_api.stdout)
                print("Live Pages URL:", info.get("html_url", HOMEPAGE), "| build status:", info.get("status"))
            except Exception:
                print(pages_api.stdout[:300])


if __name__ == "__main__":
    main()
