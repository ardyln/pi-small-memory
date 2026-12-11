"""notes.py NOTES OUT: cut Markdown notes into passages in OUT, each headed by its note's name and description.
Only changed notes are cut again. Exit 0: something changed and needs indexing (state in OUT/.new). Exit 1: nothing to do."""
import glob, hashlib, json, os, re, sys
from pieces import cut
src, out = sys.argv[1:]
try: old = json.load(open(out + '/.done'))
except (OSError, ValueError): old = {}
new = {}
for f in sorted(glob.glob(src + '/*.md')):
    n = os.path.basename(f)[:-3]
    t = open(f, errors='replace').read(); new[n] = hashlib.sha256(t.encode()).hexdigest()
    if old.get(n) == new[n]: continue
    m = re.match(r'---\n(.*?)\n---\n', t, re.S); d = re.search(r'^description:\s*(.+)', m[1], re.M) if m else None
    body = t[m.end():] if m else t
    if n == 'MEMORY':
        # Index each distilled 1-line summary bullet separately (without markdown filenames)
        # so unrelated topics do not dilute each other's embedding vector.
        body = re.sub(r'\[([^\]]+)\]\([^)]+\.md\)', r'\1', body)
        for x in glob.glob(f'{glob.escape(out)}/{glob.escape(n)}-[0-9][0-9][0-9].md'): os.remove(x)
        bullets = [l.strip() for l in body.splitlines() if l.strip().startswith('- ')]
        for i, b in enumerate(bullets, 1):
            open(f'{out}/{n}-{i:03}.md', 'w').write(f'summary: {b[2:].strip()}\n')
        continue
    body = re.sub(r'\n(?=- |#|\*\*)', '\n\n', body)      # a list item is a paragraph of its own
    for x in glob.glob(f'{glob.escape(out)}/{glob.escape(n)}-[0-9][0-9][0-9].md'): os.remove(x)
    for i, p in enumerate(cut(body), 1): open(f'{out}/{n}-{i:03}.md', 'w').write(f'{n}: {d[1].strip()[:200] if d else ""}\n\n{p}\n')
for n in set(old) - set(new):
    for x in glob.glob(f'{glob.escape(out)}/{glob.escape(n)}-[0-9][0-9][0-9].md'): os.remove(x)
if new == old: sys.exit(1)
json.dump(new, open(out + '/.new', 'w'))
