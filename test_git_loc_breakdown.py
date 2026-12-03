#!/usr/bin/env python3
from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

from git_loc_breakdown import analyze_repo, classify_file


class GitLocBreakdownTests(unittest.TestCase):
    def test_classify_file_groups_json_yaml_toml_as_config(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            samples = {
                "package.json": ("config", "JSON"),
                "config.yaml": ("config", "YAML"),
                "Cargo.toml": ("config", "TOML"),
                "main.ts": ("code", "TypeScript"),
            }
            for name in samples:
                (root / name).write_text("value\n", encoding="utf-8")

            for name, expected in samples.items():
                self.assertEqual(classify_file(root / name), expected)

    def test_analyze_repo_excludes_config_from_code_language_breakdown(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            (root / "src.ts").write_text("const value = 1;\nconsole.log(value);\n", encoding="utf-8")
            (root / "package.json").write_text('{\n  "name": "demo"\n}\n', encoding="utf-8")
            (root / "docs.md").write_text("# Demo\n", encoding="utf-8")

            result = analyze_repo(root)

            self.assertEqual(result["code_lines"], 2)
            self.assertEqual(result["config_lines"], 3)
            self.assertEqual(result["markdown_lines"], 1)
            self.assertEqual(result["code_files"], 1)
            self.assertEqual(result["config_files"], 1)
            self.assertEqual(result["markdown_files"], 1)
            self.assertEqual([item["language"] for item in result["languages"]], ["TypeScript"])


if __name__ == "__main__":
    unittest.main()
