#!/usr/bin/env python3
"""Проверка алгоритма расчёта габаритов из server.js на синтетических моделях.

Повторяет ту же логику, что и bboxSTL в server.js: бинарный STL — 80-байтный
заголовок, uint32 с числом треугольников, далее по 50 байт на треугольник.
"""
import struct, sys

def make_cube_stl(path, size_mm):
    tris = []
    s = size_mm / 2.0
    v = [(-s,-s,-s),( s,-s,-s),( s, s,-s),(-s, s,-s),(-s,-s, s),( s,-s, s),( s, s, s),(-s, s, s)]
    faces = [(0,1,2),(0,2,3),(4,6,5),(4,7,6),(0,4,5),(0,5,1),
             (1,5,6),(1,6,2),(2,6,7),(2,7,3),(3,7,4),(3,4,0)]
    for f in faces:
        tris.append((v[f[0]], v[f[1]], v[f[2]]))
    with open(path, 'wb') as fh:
        fh.write(b'\0' * 80)
        fh.write(struct.pack('<I', len(tris)))
        for a, b, c in tris:
            fh.write(struct.pack('<fff', 0, 0, 1))
            for p in (a, b, c):
                fh.write(struct.pack('<fff', *p))
            fh.write(b'\0\0')

def bbox(path):
    with open(path, 'rb') as fh:
        buf = fh.read()
    if len(buf) > 84:
        count = struct.unpack_from('<I', buf, 80)[0]
        expect = 84 + count * 50
        if count > 0 and abs(expect - len(buf)) <= 4:
            mn = [float('inf')] * 3
            mx = [float('-inf')] * 3
            off = 84
            for _ in range(count):
                off += 12
                for _v in range(3):
                    x, y, z = struct.unpack_from('<fff', buf, off)
                    off += 12
                    for i, val in enumerate((x, y, z)):
                        mn[i] = min(mn[i], val); mx[i] = max(mx[i], val)
                off += 2
            return [mx[i] - mn[i] for i in range(3)]
    return None

def check(path, expect, limit=260):
    got = bbox(path)
    if got is None:
        print(f'{path}: габариты не определены'); return False
    r = [round(x) for x in got]
    ok = all(abs(a - b) <= 1 for a, b in zip(r, expect))
    verdict = 'пропустить' if max(got) <= limit else 'ОТКЛОНИТЬ (больше 260)'
    print(f'{path}: {r[0]} × {r[1]} × {r[2]} мм → {verdict}  {"ok" if ok else "ОШИБКА РАСЧЁТА"}')
    return ok

if __name__ == '__main__':
    make_cube_stl('/tmp/cube_200.stl', 200)
    make_cube_stl('/tmp/cube_260.stl', 260)
    make_cube_stl('/tmp/cube_310.stl', 310)
    a = check('/tmp/cube_200.stl', (200, 200, 200))
    b = check('/tmp/cube_260.stl', (260, 260, 260))
    c = check('/tmp/cube_310.stl', (310, 310, 310))
    sys.exit(0 if (a and b and c) else 1)
