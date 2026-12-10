"""recipes.py SKILLS OUT: copy SKILL.md recipes into OUT as plain Markdown without frontmatter or filenames.
Only changed recipes are written again. Exit 0: something changed and needs indexing (state in OUT/.new). Exit 1: nothing to do."""
import glob
import hashlib
import json
import os
import re
import sys


def file_sha256(path):
    """Return the SHA-256 hex digest of a file's raw bytes."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _parse_scalar(value):
    trimmed = value.strip()
    if len(trimmed) >= 2 and trimmed.startswith('"') and trimmed.endswith('"'):
        try:
            parsed = json.loads(trimmed)
            if isinstance(parsed, str):
                return parsed
        except ValueError:
            pass
    return trimmed


def parse_skill(raw, slug=""):
    """Strip YAML frontmatter and return (title, description, body) ignoring extra metadata such as status."""
    text = raw.replace("\r\n", "\n")
    m = re.match(r"^---\n(.*?)\n---(?:\n([\s\S]*))?$", text, re.S)
    meta = {}
    if m:
        for line in m.group(1).split("\n"):
            idx = line.find(":")
            if idx > 0:
                key = line[:idx].strip()
                meta[key] = _parse_scalar(line[idx + 1 :])
        body = (m.group(2) or "").strip()
    else:
        body = text.strip()

    display_name = meta.get("display_name", "").strip()
    name = meta.get("name", "").strip()
    description = meta.get("description", "").strip()
    title = display_name or (name.replace("-", " ") if name else slug.replace("-", " "))
    return title, description, body


def format_recipe(raw, slug=""):
    """Render a recipe as plain Markdown headed by its human title and description."""
    title, description, body = parse_skill(raw, slug)
    header = f"{title}: {description}" if description else title
    return f"{header}\n\n{body}\n" if body else f"{header}\n"


def sync_recipes(src, out):
    """Sync SKILL.md files from src/<slug>/SKILL.md into out/<slug>.md. Return True if index update is needed."""
    os.makedirs(out, exist_ok=True)
    done_path = os.path.join(out, ".done")
    try:
        with open(done_path, encoding="utf-8") as f:
            old = json.load(f)
    except (OSError, ValueError):
        old = {}

    new = {}
    if os.path.isdir(src):
        for f in sorted(glob.glob(os.path.join(src, "*", "SKILL.md"))):
            slug = os.path.basename(os.path.dirname(f))
            new[slug] = file_sha256(f)
            dest = os.path.join(out, f"{slug}.md")
            if old.get(slug) == new[slug] and os.path.isfile(dest):
                continue
            with open(f, encoding="utf-8", errors="replace") as rf:
                rendered = format_recipe(rf.read(), slug)
            with open(dest, "w", encoding="utf-8") as wf:
                wf.write(rendered)

    for slug in set(old) - set(new):
        dest = os.path.join(out, f"{slug}.md")
        if os.path.exists(dest):
            os.remove(dest)
    for stray in glob.glob(os.path.join(out, "*.md")):
        if os.path.basename(stray)[:-3] not in new:
            os.remove(stray)

    if new == old:
        return False
    with open(os.path.join(out, ".new"), "w", encoding="utf-8") as f:
        json.dump(new, f)
    return True


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: recipes.py SKILLS_DIR OUT_DIR")
    sys.exit(0 if sync_recipes(sys.argv[1], sys.argv[2]) else 1)
