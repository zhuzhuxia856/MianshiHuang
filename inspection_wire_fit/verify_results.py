"""Check delivered workbook and CSVs against the original observations."""
from pathlib import Path
import csv
import hashlib
import json
import numpy as np
from openpyxl import load_workbook

root = Path(__file__).parent / 'outputs' / '20261021_all_samples'
payload = json.loads((root/'workbook_payload.json').read_text(encoding='utf-8'))
assert hashlib.sha256(Path(payload['source']).read_bytes()).hexdigest() == payload['source_sha256']
source_book = load_workbook(payload['source'], read_only=True, data_only=True)
source = list(source_book[payload['sheet']].values)
source_book.close()
book = load_workbook(root/'五组轨迹_全部采样点与拟合结果.xlsx', read_only=True, data_only=True)
formula_book = load_workbook(root/'五组轨迹_全部采样点与拟合结果.xlsx', read_only=True, data_only=False)
total = 0
for i, group in enumerate(payload['groups']):
    angle, summary = group['angle'], group['summary']
    n = summary['sample_count']
    original = np.array([r[i*3:i*3+3] for r in source[2:2+n]], dtype=float)
    with (root/f'samples_{angle}deg.csv').open(encoding='utf-8-sig',newline='') as f:
        samples = list(csv.DictReader(f))
    assert len(samples) == n
    raw_csv = np.array([[float(r[c]) for c in ['X','Y','Z']] for r in samples])
    np.testing.assert_array_equal(original, raw_csv)
    values = np.array(list(book[f'{angle}度'].values)[1:], dtype=float)
    assert values.shape == (n,13)
    np.testing.assert_allclose(values[:,0],np.arange(1,n+1),rtol=0,atol=0)
    np.testing.assert_allclose(values[:,1],np.arange(3,n+3),rtol=0,atol=0)
    np.testing.assert_allclose(values[:,3:6],original,rtol=0,atol=2e-13)
    residual = values[:,6:9]-values[:,3:6]
    errors = np.sqrt(np.sum(residual**2,axis=1))
    np.testing.assert_allclose(values[:,9:12],residual,rtol=0,atol=2e-13)
    np.testing.assert_allclose(values[:,12],errors,rtol=0,atol=2e-13)
    assert abs(np.sqrt(np.mean(errors**2))-summary['rmse_3d']) < 1e-12
    assert abs(errors.max()-summary['max_error_3d']) < 1e-12
    formulas = list(formula_book[f'{angle}度'].values)[1:]
    assert all(all(isinstance(v,str) and v.startswith('=') for v in r[9:13]) for r in formulas)
    with (root/f'fitted_curve_{angle}deg.csv').open(encoding='utf-8-sig',newline='') as f:
        dense = list(csv.DictReader(f))
    assert len(dense)==4001
    total += n
assert total == 4590
assert book['拟合汇总']['B7'].value == 947
assert book['拟合汇总']['B11'].value == 893
for sheet in book.worksheets:
    for row in sheet.iter_rows():
        assert not any(cell.data_type=='e' for cell in row)
book.close()
formula_book.close()
print('PASS: 4590 original points matched; all workbook residuals and summary metrics verified; five dense curves contain 4001 points each; source hash unchanged.')
