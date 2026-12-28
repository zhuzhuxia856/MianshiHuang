"""Independent check of the saved simulated reference workbook."""

from pathlib import Path
import math
import openpyxl


SOURCE = Path(r"C:\Users\Administrator\Desktop\材料\数据.xlsx")
OUTPUT = Path(r"F:\天才程序员\outputs\lateral_error\数据_模拟参考_平均横向误差增加5cm.xlsx")
COUNTS = (5, 5, 4, 3, 2)


def points(rows, group):
    start = group * 3
    return [row[start:start + 3] for row in rows[1:]
            if len(row) >= start + 3 and all(isinstance(v, (int, float)) for v in row[start:start + 3])]


def mean_absolute_error(wire, drone):
    values = []
    for i, (line, flight) in enumerate(zip(wire, drone)):
        previous = wire[max(0, i - 1)]
        following = wire[min(len(wire) - 1, i + 1)]
        dx = following[0] - previous[0]
        dy = following[1] - previous[1]
        values.append(abs(((flight[0] - line[0]) * dy -
                           (flight[1] - line[1]) * dx) / math.hypot(dx, dy)))
    return sum(values) / len(values)


before = openpyxl.load_workbook(SOURCE, read_only=True, data_only=True)
after = openpyxl.load_workbook(OUTPUT, read_only=True, data_only=True)
assert before.sheetnames == after.sheetnames
original = [list(sheet.values) for sheet in before.worksheets]
revised = [list(sheet.values) for sheet in after.worksheets]
assert original[0] == revised[0], "Conductor data changed"

results = []
for sheet_index in range(1, 5):
    assert len(original[sheet_index]) == len(revised[sheet_index])
    assert original[sheet_index][0] == revised[sheet_index][0], "Headers changed"
    for group in range(COUNTS[sheet_index]):
        base = points(original[sheet_index], group)
        changed = points(revised[sheet_index], group)
        wire = points(original[0], group if sheet_index == 1 else 1)
        assert len(base) == len(changed) == len(wire)
        assert all(a[2] == b[2] for a, b in zip(base, changed)), "Z coordinate changed"
        old_mae = mean_absolute_error(wire, base)
        new_mae = mean_absolute_error(wire, changed)
        assert abs(new_mae - old_mae - 0.05) < 1e-6, "Incorrect error increase"
        results.append((sheet_index, group + 1, len(base), round(old_mae, 6), round(new_mae, 6)))

print("Verified tracks:", len(results))
for result in results:
    print(*result)
