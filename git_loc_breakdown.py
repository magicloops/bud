#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Optional

MARKDOWN_EXTENSIONS = {
    ".md",
    ".mdx",
    ".markdown",
    ".mdown",
    ".mkd",
    ".mkdn",
}

OTHER_TEXT_EXTENSIONS = {
    ".txt",
    ".rst",
    ".adoc",
    ".asciidoc",
    ".svg",
    ".csv",
    ".tsv",
    ".log",
}

CONFIG_LANGUAGES = {"JSON", "TOML", "YAML"}

BINARY_EXTENSIONS = {
    ".7z", ".a", ".apk", ".avi", ".bin", ".bmp", ".class", ".dll", ".dylib",
    ".eot", ".exe", ".gif", ".gz", ".ico", ".jar", ".jpeg", ".jpg", ".lockb",
    ".mov", ".mp3", ".mp4", ".o", ".otf", ".pdf", ".png", ".pyc", ".so",
    ".tar", ".ttf", ".war", ".wasm", ".webm", ".webp", ".woff", ".woff2", ".zip",
}

LANGUAGE_BY_EXTENSION = {
    ".astro": "Astro",
    ".bash": "Shell",
    ".c": "C",
    ".cc": "C++",
    ".clj": "Clojure",
    ".cljs": "Clojure",
    ".cljc": "Clojure",
    ".coffee": "CoffeeScript",
    ".cpp": "C++",
    ".cs": "C#",
    ".css": "CSS",
    ".cjs": "JavaScript",
    ".cts": "TypeScript",
    ".cxx": "C++",
    ".dart": "Dart",
    ".elm": "Elm",
    ".erl": "Erlang",
    ".ex": "Elixir",
    ".exs": "Elixir",
    ".fs": "F#",
    ".fsi": "F#",
    ".fsx": "F#",
    ".go": "Go",
    ".gql": "GraphQL",
    ".gradle": "Gradle",
    ".graphql": "GraphQL",
    ".groovy": "Groovy",
    ".h": "C/C++ Header",
    ".hh": "C/C++ Header",
    ".hpp": "C/C++ Header",
    ".hcl": "HCL",
    ".html": "HTML",
    ".htm": "HTML",
    ".java": "Java",
    ".jl": "Julia",
    ".js": "JavaScript",
    ".json": "JSON",
    ".json5": "JSON",
    ".jsonc": "JSON",
    ".jsx": "JavaScript",
    ".kt": "Kotlin",
    ".kts": "Kotlin",
    ".less": "Less",
    ".lua": "Lua",
    ".m": "Objective-C/MATLAB",
    ".make": "Makefile",
    ".mjml": "MJML",
    ".mm": "Objective-C++",
    ".mjs": "JavaScript",
    ".ml": "OCaml",
    ".mli": "OCaml",
    ".mts": "TypeScript",
    ".nim": "Nim",
    ".php": "PHP",
    ".pl": "Perl",
    ".pm": "Perl",
    ".prisma": "Prisma",
    ".proto": "Protocol Buffers",
    ".ps1": "PowerShell",
    ".py": "Python",
    ".r": "R",
    ".rb": "Ruby",
    ".rs": "Rust",
    ".sass": "Sass",
    ".scala": "Scala",
    ".scss": "SCSS",
    ".sh": "Shell",
    ".sol": "Solidity",
    ".sql": "SQL",
    ".svelte": "Svelte",
    ".swift": "Swift",
    ".tf": "Terraform",
    ".tfvars": "Terraform",
    ".toml": "TOML",
    ".ts": "TypeScript",
    ".tsx": "TypeScript",
    ".vue": "Vue",
    ".xml": "XML",
    ".yaml": "YAML",
    ".yml": "YAML",
    ".zig": "Zig",
    ".zsh": "Shell",
}

LANGUAGE_BY_FILENAME = {
    "Brewfile": "Ruby",
    "Dockerfile": "Dockerfile",
    "Gemfile": "Ruby",
    "Jenkinsfile": "Groovy",
    "Justfile": "Just",
    "Makefile": "Makefile",
    "Procfile": "Procfile",
    "Rakefile": "Ruby",
    "Tiltfile": "Starlark",
    "Vagrantfile": "Ruby",
    "WORKSPACE": "Starlark",
    "build.gradle": "Gradle",
    "docker-compose.yml": "YAML",
    "docker-compose.yaml": "YAML",
}

LOWERCASE_LANGUAGE_BY_FILENAME = {name.lower(): language for name, language in LANGUAGE_BY_FILENAME.items()}

SHEBANG_KEYWORDS = {
    "python": "Python",
    "bash": "Shell",
    "sh": "Shell",
    "zsh": "Shell",
    "fish": "Shell",
    "node": "JavaScript",
    "deno": "JavaScript",
    "bun": "JavaScript",
    "ruby": "Ruby",
    "perl": "Perl",
    "php": "PHP",
}


@dataclass
class FileSummary:
    path: str
    category: str
    language: Optional[str]
    lines: int


class GitError(RuntimeError):
    pass


def repo_root_for(path: Path) -> Path:
    probe_path = path if path.is_dir() else path.parent
    try:
        result = subprocess.run(
            ["git", "-C", str(probe_path), "rev-parse", "--show-toplevel"],
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        raise GitError(f"{path} is not inside a Git repository") from exc
    return Path(result.stdout.strip())


def git_tracked_and_unignored_files(root: Path) -> list[Path]:
    result = subprocess.run(
        [
            "git",
            "-C",
            str(root),
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        check=True,
        capture_output=True,
    )
    raw_paths = [p for p in result.stdout.split(b"\0") if p]
    return [root / p.decode("utf-8", errors="surrogateescape") for p in raw_paths]


def looks_binary(path: Path) -> bool:
    suffix = path.suffix.lower()
    if suffix in BINARY_EXTENSIONS:
        return True
    try:
        with path.open("rb") as fh:
            chunk = fh.read(8192)
    except OSError:
        return True
    return b"\0" in chunk


def detect_shebang_language(path: Path) -> Optional[str]:
    try:
        with path.open("r", encoding="utf-8", errors="replace", newline="") as fh:
            first_line = fh.readline().strip().lower()
    except OSError:
        return None

    if not first_line.startswith("#!"):
        return None

    for keyword, language in SHEBANG_KEYWORDS.items():
        if keyword in first_line:
            return language
    return None


def classify_file(path: Path) -> tuple[str, Optional[str]]:
    filename = path.name
    lower_name = filename.lower()
    suffix = path.suffix.lower()

    if lower_name in LOWERCASE_LANGUAGE_BY_FILENAME:
        language = LOWERCASE_LANGUAGE_BY_FILENAME[lower_name]
        if language in CONFIG_LANGUAGES:
            return "config", language
        return "code", language

    if suffix in MARKDOWN_EXTENSIONS:
        return "markdown", "Markdown"

    if suffix in LANGUAGE_BY_EXTENSION:
        language = LANGUAGE_BY_EXTENSION[suffix]
        if language in CONFIG_LANGUAGES:
            return "config", language
        return "code", language

    shebang_language = detect_shebang_language(path)
    if shebang_language:
        return "code", shebang_language

    if suffix in OTHER_TEXT_EXTENSIONS:
        return "other_text", None

    return "other_text", None


def count_lines(path: Path) -> int:
    lines = 0
    with path.open("r", encoding="utf-8", errors="replace", newline="") as fh:
        for lines, _ in enumerate(fh, start=1):
            pass
    return lines


def analyze_repo(root: Path, include_files: bool = False) -> dict:
    file_summaries: list[FileSummary] = []
    line_totals = Counter()
    file_totals = Counter()
    language_lines = Counter()
    language_files = Counter()
    skipped = Counter()

    for path in git_tracked_and_unignored_files(root):
        rel_path = path.relative_to(root).as_posix()

        if path.is_dir():
            skipped["directories"] += 1
            continue
        if path.is_symlink():
            skipped["symlinks"] += 1
            continue
        if not path.exists():
            skipped["missing"] += 1
            continue
        if looks_binary(path):
            skipped["binary"] += 1
            continue

        category, language = classify_file(path)
        try:
            lines = count_lines(path)
        except OSError:
            skipped["unreadable"] += 1
            continue

        if include_files:
            file_summaries.append(
                FileSummary(path=rel_path, category=category, language=language, lines=lines)
            )
        line_totals[category] += lines
        file_totals[category] += 1
        if category == "code":
            language_name = language or "Unknown"
            language_lines[language_name] += lines
            language_files[language_name] += 1

    total_primary = line_totals["code"] + line_totals["markdown"]

    languages = [
        {
            "language": language,
            "lines": lines,
            "files": language_files[language],
            "pct_of_code": round((lines / line_totals["code"] * 100), 2) if line_totals["code"] else 0.0,
        }
        for language, lines in language_lines.most_common()
    ]

    return {
        "repo_root": str(root),
        "files_scanned": sum(file_totals.values()),
        "code_lines": line_totals["code"],
        "markdown_lines": line_totals["markdown"],
        "config_lines": line_totals["config"],
        "other_text_lines": line_totals["other_text"],
        "code_files": file_totals["code"],
        "markdown_files": file_totals["markdown"],
        "config_files": file_totals["config"],
        "other_text_files": file_totals["other_text"],
        "code_pct_of_code_plus_markdown": round((line_totals["code"] / total_primary * 100), 2) if total_primary else 0.0,
        "markdown_pct_of_code_plus_markdown": round((line_totals["markdown"] / total_primary * 100), 2) if total_primary else 0.0,
        "skipped": dict(skipped),
        "languages": languages,
        **({"files": [asdict(summary) for summary in file_summaries]} if include_files else {}),
    }


def print_human(result: dict) -> None:
    code_lines = result["code_lines"]
    markdown_lines = result["markdown_lines"]
    config_lines = result["config_lines"]
    other_text_lines = result["other_text_lines"]
    code_pct = result["code_pct_of_code_plus_markdown"]
    markdown_pct = result["markdown_pct_of_code_plus_markdown"]

    print(f"Repository: {result['repo_root']}")
    print()
    print("Summary")
    print("-" * 72)
    print(f"Code LOC:       {code_lines:>12,}  ({code_pct:>6.2f}% of code+markdown)")
    print(f"Markdown LOC:   {markdown_lines:>12,}  ({markdown_pct:>6.2f}% of code+markdown)")
    print(f"Config LOC:     {config_lines:>12,}")
    print(f"Other text LOC: {other_text_lines:>12,}")
    print()
    print(f"Code files:       {result['code_files']:>7,}")
    print(f"Markdown files:   {result['markdown_files']:>7,}")
    print(f"Config files:     {result['config_files']:>7,}")
    print(f"Other text files: {result['other_text_files']:>7,}")

    skipped = result["skipped"]
    if skipped:
        print()
        print("Skipped")
        print("-" * 72)
        for key in sorted(skipped):
            print(f"{key.replace('_', ' ').title()}: {skipped[key]:,}")

    if result["languages"]:
        print()
        print("Breakdown by language (% of code LOC)")
        print("-" * 72)
        print(f"{'Language':<24} {'Files':>8} {'Lines':>12} {'% of code':>12}")
        print("-" * 72)
        for item in result["languages"]:
            print(
                f"{item['language']:<24} {item['files']:>8,} {item['lines']:>12,} {item['pct_of_code']:>11.2f}%"
            )


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Count code, config, markdown, and other text lines in a Git repository, respecting Git ignore rules."
        )
    )
    parser.add_argument(
        "path",
        nargs="?",
        default=".",
        help="Path inside the Git repository (defaults to current directory).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON instead of a human-friendly table.",
    )
    parser.add_argument(
        "--no-files",
        action="store_true",
        help="Omit the per-file details from JSON output.",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    try:
        root = repo_root_for(Path(args.path).resolve())
        result = analyze_repo(root, include_files=args.json and not args.no_files)
    except GitError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except subprocess.CalledProcessError as exc:
        print(exc.stderr.decode() if isinstance(exc.stderr, bytes) else str(exc), file=sys.stderr)
        return 2

    if args.json:
        if args.no_files:
            result = {k: v for k, v in result.items() if k != "files"}
        print(json.dumps(result, indent=2))
    else:
        print_human(result)

    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
