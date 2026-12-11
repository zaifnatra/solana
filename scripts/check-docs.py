#!/usr/bin/env python3
"""Check local Markdown links without network access or third-party packages.

Scope: root Markdown, docs/ and repository skill instructions. Fenced examples
are ignored; external URLs are intentionally not requested. Run from any cwd.
"""
from pathlib import Path
import re
import sys
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
INLINE = re.compile(r"!?\[[^\]\n]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)")
REFERENCE = re.compile(r"^\s*\[[^\]]+\]:\s*<?([^\s>]+)>?", re.MULTILINE)


def prose(text):
    """Exclude fenced examples, where Markdown-looking strings are sample data."""
    lines = []
    fence = None
    for line in text.splitlines():
        marker = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        if marker:
            value = marker.group(1)
            if fence is None:
                fence = value
            elif value[0] == fence[0] and len(value) >= len(fence):
                fence = None
            continue
        if fence is None:
            lines.append(line)
    return "\n".join(lines)


def anchors(text):
    """GitHub-style heading slugs, including suffixes on duplicate headings."""
    result = set(re.findall(r'\b(?:id|name)=["\']([^"\']+)["\']', text))
    counts = {}
    for heading in re.findall(r"^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?$", prose(text), re.MULTILINE):
        heading = re.sub(r"!?\[([^\]]+)\]\([^)]*\)", r"\1", heading)
        heading = re.sub(r"<[^>]+>", "", heading)
        slug = re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-")
        count = counts.get(slug, 0)
        counts[slug] = count + 1
        result.add(f"{slug}-{count}" if count else slug)
    return result


def check(source):
    text = prose(source.read_text(encoding="utf-8"))
    links = [match.group(1) or match.group(2) for match in INLINE.finditer(text)]
    links += REFERENCE.findall(text)
    errors = []
    for link in links:
        url = urlsplit(link)
        if url.scheme or url.netloc:
            continue
        path = unquote(url.path)
        target = ((ROOT / path.lstrip("/")) if path.startswith("/") else
                  (source.parent / path)) if path else source
        target = target.resolve()
        if not target.is_relative_to(ROOT):
            errors.append(f"{link}: points outside the repository")
        elif not target.exists():
            errors.append(f"{link}: missing target")
        elif url.fragment and target.suffix.lower() == ".md":
            if unquote(url.fragment) not in anchors(target.read_text(encoding="utf-8")):
                errors.append(f"{link}: missing heading/anchor")
    return errors


def main():
    files = sorted(set(ROOT.glob("*.md")) | set((ROOT / "docs").rglob("*.md")) |
                   set((ROOT / ".agents" / "skills").rglob("*.md")))
    failures = [(source, error) for source in files for error in check(source)]
    for source, error in failures:
        print(f"{source.relative_to(ROOT)}: {error}", file=sys.stderr)
    if failures:
        print(f"{len(failures)} broken local link(s)", file=sys.stderr)
        return 1
    print(f"Checked local links and Markdown anchors in {len(files)} files (offline).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
