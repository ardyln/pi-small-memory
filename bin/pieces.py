"""pieces.py OUTDIR FILE NAME: cut a text into numbered files of about 2,000 characters, at paragraph or sentence ends"""
import os, re, sys
def cut(t, size=2000):
    parts = []
    for p in re.split(r'\n\s*\n', t):
        p = re.sub(r'\s*\n\s*', ' ', p).strip()
        parts += [p] if len(p) <= size else re.findall(r'.{1,%d}(?:[.;?!:]["”’)]?(?=\s)|$|\s)' % size, p)
    out, now = [], ''
    for p in filter(None, (x.strip() for x in parts)):
        if now and len(now) + len(p) > size: out.append(now); now = ''
        now = now + '\n\n' + p if now else p
    return out + [now] if now else out
if __name__ == '__main__':
    d, f, n = sys.argv[1:]; os.makedirs(d, exist_ok=True)
    P = cut(open(f, errors='replace').read())
    for i, p in enumerate(P, 1): open(f'{d}/{n}-{i:03}.md', 'w').write(p + '\n')
    print(n, len(P), 'pieces')
