import tempfile
from pathlib import Path
import unittest

import numpy as np
from openpyxl import Workbook
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.figure import Figure

from excel_3d_plotter import (GroupSpec, detect_groups, extract_group, draw_groups,
                              plot_limits, read_sheet, sheet_names, configure_fonts)


class PlotterTests(unittest.TestCase):
    def test_reordered_columns_and_units(self):
        rows=[('Z(m)','备注','X坐标','Y(m)'),(3,'a',1,2),(6,'b',4,5)]
        header, groups=detect_groups(rows)
        self.assertEqual(header,0)
        self.assertEqual(groups[0].columns,(2,3,0))
        parsed=extract_group(rows,groups[0],2)
        np.testing.assert_array_equal(parsed.points,[[1,2,3],[4,5,6]])

    def test_two_header_rows_and_unequal_group_lengths(self):
        rows=[('0°',None,None,'20°',None,None),('X','Y','Z','X','Y','Z'),
              (1,2,3,4,5,6),(7,8,9,None,None,None)]
        header, groups=detect_groups(rows)
        self.assertEqual(header,1)
        self.assertEqual([g.name for g in groups],['0°','20°'])
        parsed=[extract_group(rows,g,3) for g in groups]
        self.assertEqual([len(g.points) for g in parsed],[2,1])
        self.assertEqual(parsed[1].blank_rows,[])

    def test_missing_rows_break_lines_and_keep_source_rows(self):
        rows=[('X','Y','Z'),(0,'2.5',3),(None,None,None),(4,5,None),
              (6,7,8),('bad',2,3),(9,10,11),(None,None,None)]
        parsed=extract_group(rows,GroupSpec('A',(0,1,2)),2)
        self.assertEqual(parsed.excel_rows,[2,5,7])
        self.assertEqual(parsed.invalid_rows,[4,6])
        self.assertEqual(parsed.blank_rows,[3])
        self.assertEqual([len(part) for part in parsed.segments],[1,1,1])
        figure=Figure()
        FigureCanvasAgg(figure)
        ax=draw_groups(figure,[parsed],mode='仅连线')
        self.assertEqual(len(ax.lines),3)
        np.testing.assert_array_equal(np.asarray(ax.lines[0].get_data_3d()).T,[[0,2.5,3]])

    def test_nonfinite_and_boolean_are_not_coordinates(self):
        rows=[(1,2,float('nan')),(True,2,3),(1,float('inf'),3),(4,5,6)]
        group=extract_group(rows,GroupSpec('A',(0,1,2)),1)
        self.assertEqual(group.invalid_rows,[1,2,3])
        np.testing.assert_array_equal(group.points,[[4,5,6]])

    def test_single_point_has_finite_plot_bounds(self):
        group=extract_group([(0,0,0)],GroupSpec('A',(0,1,2)),1)
        lower,upper=plot_limits([group],False)
        self.assertTrue(np.all(np.isfinite(lower)))
        self.assertTrue(np.all(upper>lower))

    def test_real_xlsx_sheet_selection_and_uncached_formula(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'test.xlsx'
            book=Workbook()
            book.active.title='empty'
            data=book.create_sheet('coords')
            data.append(['X','Y','Z'])
            data.append([1,2,'=1+2'])
            data.append([4,5,6])
            book.save(path)
            book.close()
            self.assertEqual(sheet_names(path),['empty','coords'])
            rows=read_sheet(path,'coords')
            group=extract_group(rows,GroupSpec('A',(0,1,2)),2)
            self.assertEqual(group.invalid_rows,[2])
            np.testing.assert_array_equal(group.points,[[4,5,6]])

    def test_user_workbook_all_points(self):
        file=Path(r'F:\微信数据\xwechat_files\wxid_whvx9svrg50a22_acad\msg\file\2026-10\inspection_wire_0_20_50_70_90_takeoff_origin_10cm.xlsx')
        if not file.exists():
            self.skipTest('User workbook is not present on this machine')
        rows=read_sheet(file,'巡检导线坐标')
        header, specs=detect_groups(rows)
        groups=[extract_group(rows,spec,header+2) for spec in specs]
        self.assertEqual([len(g.points) for g in groups],[947,933,914,903,893])
        self.assertTrue(all(not g.invalid_rows and not g.blank_rows for g in groups))
        for spec,group in zip(specs,groups):
            for row_number,xyz in zip(group.excel_rows,group.points):
                np.testing.assert_array_equal(xyz,[rows[row_number-1][c] for c in spec.columns])


if __name__=='__main__':
    configure_fonts()
    unittest.main(verbosity=2)
