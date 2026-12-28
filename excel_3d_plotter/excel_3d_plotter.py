"""Excel 三维坐标绘图程序。

运行：python excel_3d_plotter.py [可选的 Excel 文件路径]
依赖：numpy, matplotlib, openpyxl；交互网页导出使用 plotly；旧版 .xls 使用 xlrd。
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from itertools import zip_longest
import math
from pathlib import Path
import re
import sys

import numpy as np
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from matplotlib.figure import Figure
from matplotlib import font_manager, rcParams
from matplotlib.ticker import MaxNLocator


COLORS = ["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#8B6600", "#56B4E9", "#333333"]
MARKERS = ["o", "s", "^", "D", "v", "P", "X"]
MODES = ("散点与连线", "仅散点", "仅连线")


def configure_windows_dpi():
    if sys.platform == "win32":
        import ctypes
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except (AttributeError, OSError):
            pass


@dataclass(frozen=True)
class GroupSpec:
    name: str
    columns: tuple[int, int, int]  # zero-based, always in X,Y,Z order


@dataclass
class PointGroup:
    name: str
    points: np.ndarray
    excel_rows: list[int]
    segments: list[np.ndarray]
    invalid_rows: list[int]
    blank_rows: list[int]


def configure_fonts():
    available = {f.name for f in font_manager.fontManager.ttflist}
    font = next((f for f in ["Microsoft YaHei", "SimHei", "Noto Sans CJK SC"] if f in available), "DejaVu Sans")
    rcParams.update({"font.family": font, "axes.unicode_minus": False,
                     "font.size": 10, "pdf.fonttype": 42, "svg.fonttype": "path"})


def _xls_module():
    try:
        import xlrd
        return xlrd
    except ImportError as error:
        raise ValueError("读取旧版 .xls 需要安装 xlrd：python -m pip install xlrd\n也可以先在 Excel 中另存为 .xlsx。") from error


def sheet_names(file):
    file = Path(file)
    if file.suffix.lower() == ".xls":
        book = _xls_module().open_workbook(str(file), on_demand=True)
        try:
            return book.sheet_names()
        finally:
            book.release_resources()
    if file.suffix.lower() not in (".xlsx", ".xlsm"):
        raise ValueError("请选择 .xlsx、.xlsm 或 .xls 文件。")
    book = load_workbook(file, read_only=True, data_only=True)
    try:
        return book.sheetnames
    finally:
        book.close()


def read_sheet(file, name):
    file = Path(file)
    if file.suffix.lower() == ".xls":
        book = _xls_module().open_workbook(str(file), on_demand=True)
        try:
            sheet = book.sheet_by_name(name)
            return [tuple(sheet.row_values(i)) for i in range(sheet.nrows)]
        finally:
            book.release_resources()
    book = load_workbook(file, read_only=True, data_only=True)
    formulas = load_workbook(file, read_only=True, data_only=False)
    try:
        # Distinguish an empty cell from a formula whose cached result is absent.
        rows = []
        for values, formula_cells in zip_longest(book[name].iter_rows(values_only=True), formulas[name].iter_rows()):
            if values is None or formula_cells is None:
                raise ValueError("工作表读取结果不一致，请在 Excel 中重新保存后再导入。")
            rows.append(tuple("公式尚未计算" if value is None and cell.data_type == "f" else value
                              for value, cell in zip(values, formula_cells)))
        return rows
    finally:
        book.close()
        formulas.close()


def axis_of(value):
    if not isinstance(value, str):
        return None
    label = re.sub(r"\s+", "", value.lower()).replace("坐标", "")
    match = re.fullmatch(r"([xyz])(?:[_-]?\d+)?(?:[（(][^）)]*[）)])?", label)
    return match.group(1).upper() if match else None


def groups_at_header(rows, header_index):
    if not 0 <= header_index < len(rows):
        return []
    axes = [(i, axis_of(value)) for i, value in enumerate(rows[header_index]) if axis_of(value)]
    groups = []
    # Each block of three axis-labelled columns may be in any XYZ order.
    for start in range(0, len(axes)-2, 3):
        block = axes[start:start+3]
        if {axis for _, axis in block} != {"X", "Y", "Z"}:
            continue
        columns = tuple(next(col for col, a in block if a == axis) for axis in "XYZ")
        title = f"第 {len(groups)+1} 组"
        if header_index > 0:
            above = rows[header_index-1]
            candidate = above[min(columns)] if min(columns) < len(above) else None
            if candidate is not None and str(candidate).strip():
                title = str(candidate).strip()
        if any(g.name == title for g in groups):
            title += f" ({get_column_letter(min(columns)+1)})"
        groups.append(GroupSpec(title, columns))
    return groups


def detect_groups(rows):
    candidates = [(i, groups_at_header(rows, i)) for i in range(min(30, len(rows)))]
    if not candidates:
        return 0, []
    return max(candidates, key=lambda item: (len(item[1]), -item[0]))


def is_empty(value):
    return value is None or isinstance(value, str) and not value.strip()


def coordinate(value):
    if isinstance(value, (bool, np.bool_)) or is_empty(value):
        raise ValueError("空值或布尔值不是坐标")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("坐标必须为有限数值")
    return number


def extract_group(rows, spec, start_row):
    if start_row < 1 or start_row > len(rows):
        raise ValueError(f"数据起始行应在 1–{len(rows)} 之间。")
    if len(set(spec.columns)) != 3:
        raise ValueError("X、Y、Z 应选择三个不同的列。")
    selected = []
    for row_number, row in enumerate(rows[start_row-1:], start_row):
        values = tuple(row[c] if c < len(row) else None for c in spec.columns)
        selected.append((row_number, values))
    occupied = [i for i, (_, values) in enumerate(selected) if not all(is_empty(v) for v in values)]
    if not occupied:
        return PointGroup(spec.name, np.empty((0, 3)), [], [], [], [])
    points, source_rows, parts, current, invalid, blank = [], [], [], [], [], []

    def finish_segment():
        if current:
            parts.append(np.asarray(current, dtype=float))
            current.clear()

    # Leading/trailing padding is not an internal gap (groups may differ in length).
    for row_number, values in selected[occupied[0]:occupied[-1]+1]:
        if all(is_empty(v) for v in values):
            blank.append(row_number)
            finish_segment()
            continue
        try:
            xyz = tuple(coordinate(v) for v in values)
        except (ValueError, TypeError, OverflowError):
            invalid.append(row_number)
            finish_segment()
            continue
        points.append(xyz)
        source_rows.append(row_number)
        current.append(xyz)
    finish_segment()
    return PointGroup(spec.name, np.asarray(points, dtype=float).reshape(-1, 3), source_rows, parts, invalid, blank)


def plot_limits(groups, include_zero):
    points = np.concatenate([g.points for g in groups if len(g.points)])
    lower, upper = points.min(axis=0), points.max(axis=0)
    if include_zero:
        lower, upper = np.minimum(lower, 0), np.maximum(upper, 0)
    span = upper-lower
    reference = max(float(span.max()), 1.0)
    margin = np.maximum(span*.05, reference*.015)
    return lower-margin, upper+margin


def draw_groups(figure, groups, mode=MODES[0], equal=True, include_zero=True, title="三维坐标图"):
    groups = [group for group in groups if len(group.points)]
    if not groups:
        raise ValueError("所选分组中没有完整的数值 XYZ 坐标，请检查坐标列和数据起始行。")
    figure.clear()
    ax = figure.add_subplot(111, projection="3d")
    figure.subplots_adjust(left=.02, right=.90, top=.86, bottom=.08)
    for i, group in enumerate(groups):
        color, marker = COLORS[i % len(COLORS)], MARKERS[i % len(MARKERS)]
        label = f"{group.name} ({len(group.points)} 点)"
        if mode != "仅连线":
            ax.scatter(*group.points.T, s=7, color=color, marker=marker, alpha=.8,
                       depthshade=False, label=label)
        if mode != "仅散点":
            for j, segment in enumerate(group.segments):
                ax.plot(*segment.T, color=color, lw=1.2,
                        marker=marker if len(segment) == 1 else None,
                        label=label if mode == "仅连线" and j == 0 else "_nolegend_")
    lower, upper = plot_limits(groups, include_zero)
    for setter, lo, hi in zip((ax.set_xlim, ax.set_ylim, ax.set_zlim), lower, upper):
        setter(lo, hi)
    ax.set_box_aspect(upper-lower if equal else (1, 1, .75))
    ax.set(xlabel="X", ylabel="Y", zlabel="Z")
    for axis in (ax.xaxis, ax.yaxis, ax.zaxis):
        axis.set_major_locator(MaxNLocator(5))
        axis.labelpad = 7
    ax.view_init(elev=24, azim=-58)
    figure.suptitle(title, fontsize=14, y=.98)
    figure.legend(loc="upper center", bbox_to_anchor=(.5, .94), ncol=min(len(groups), 5), frameon=False, fontsize=9)
    return ax


def export_html(file, groups, mode, equal, include_zero, title):
    try:
        import plotly.graph_objects as go
    except ImportError as error:
        raise ValueError("导出交互网页需要 Plotly：python -m pip install plotly") from error
    figure = go.Figure()
    valid = [group for group in groups if len(group.points)]
    if not valid:
        raise ValueError("请先生成三维图。")
    for i, group in enumerate(valid):
        color = COLORS[i % len(COLORS)]
        if mode != "仅连线":
            figure.add_trace(go.Scatter3d(x=group.points[:, 0], y=group.points[:, 1], z=group.points[:, 2],
                mode="markers", marker=dict(size=2.5, color=color), name=f"{group.name} 采样点", legendgroup=str(i),
                customdata=np.asarray(group.excel_rows),
                hovertemplate="原表第 %{customdata} 行<br>X=%{x:.9g}<br>Y=%{y:.9g}<br>Z=%{z:.9g}<extra>%{fullData.name}</extra>"))
        if mode != "仅散点":
            coordinates = []
            for segment in group.segments:
                coordinates.extend(segment.tolist())
                coordinates.append([None, None, None])
            figure.add_trace(go.Scatter3d(x=[p[0] for p in coordinates],y=[p[1] for p in coordinates],z=[p[2] for p in coordinates],
                mode="lines", line=dict(color=color,width=4), name=f"{group.name} 连线", legendgroup=str(i),connectgaps=False))
    lower, upper = plot_limits(valid, include_zero)
    # The same world unit occupies the same length on each axis.
    spans = upper-lower
    ratios = spans/np.cbrt(np.prod(spans)) if equal else np.array([1, 1, .75])
    figure.update_layout(title=dict(text=title,x=.5,xanchor="center"),height=800,
        font=dict(family="Microsoft YaHei, SimHei, sans-serif",size=13),margin=dict(l=20,r=20,b=30,t=100),
        scene=dict(xaxis=dict(title="X",range=[lower[0],upper[0]]),
                   yaxis=dict(title="Y",range=[lower[1],upper[1]]),
                   zaxis=dict(title="Z",range=[lower[2],upper[2]]),
                   aspectmode="manual",aspectratio=dict(zip("xyz",ratios)),
                   camera=dict(eye=dict(x=1.4,y=-1.8,z=1.1))),
        legend=dict(orientation="h",x=.5,xanchor="center",y=1.06))
    figure.write_html(str(file),include_plotlyjs=True,full_html=True,
                      config=dict(responsive=True,displaylogo=False,scrollZoom=True))


class Excel3DApp:
    def __init__(self, root):
        import tkinter as tk
        from tkinter import ttk
        from matplotlib.backends.backend_tkagg import FigureCanvasTkAgg, NavigationToolbar2Tk

        self.root, self.tk, self.ttk = root, tk, ttk
        if sys.platform == "win32":
            # Keep Tk's logical pixels and the embedded Matplotlib bitmap in sync.
            root.tk.call("tk", "scaling", 96/72)
        self.file = None
        self.rows, self.groups, self.plotted = [], {}, []
        root.title("Excel 三维坐标绘图")
        root.geometry("1360x900")
        root.minsize(980, 650)
        root.option_add("*Font", ("Microsoft YaHei", 10))
        self.file_text = tk.StringVar(value="请选择 Excel 文件")
        self.sheet = tk.StringVar()
        self.header_row = tk.IntVar(value=1)
        self.start_row = tk.IntVar(value=2)
        self.name = tk.StringVar(value="自定义组")
        self.columns = [tk.StringVar() for _ in range(3)]
        self.mode = tk.StringVar(value=MODES[0])
        self.equal = tk.BooleanVar(value=True)
        self.include_zero = tk.BooleanVar(value=True)
        self.status = tk.StringVar(value="选择文件后将自动识别 XYZ 列；也可以手动指定。")
        self.title = tk.StringVar(value="三维坐标图")

        bar = ttk.Frame(root, padding=(12, 10))
        bar.pack(fill="x")
        ttk.Button(bar,text="选择 Excel 文件",command=self.choose_file).pack(side="left")
        ttk.Label(bar,textvariable=self.file_text).pack(side="left",padx=12)
        content = ttk.Frame(root,padding=(10,0))
        content.pack(fill="both",expand=True)
        sidebar = ttk.Frame(content,width=350)
        sidebar.pack(side="left",fill="y",padx=(0,12))
        sidebar.pack_propagate(False)
        side_canvas=tk.Canvas(sidebar,width=330,highlightthickness=0)
        scrollbar=ttk.Scrollbar(sidebar,orient="vertical",command=side_canvas.yview)
        scrollbar.pack(side="right",fill="y")
        side_canvas.pack(side="left",fill="both",expand=True)
        side_canvas.configure(yscrollcommand=scrollbar.set)
        left=ttk.Frame(side_canvas)
        left_window=side_canvas.create_window((0,0),window=left,anchor="nw")
        left.bind("<Configure>",lambda _:side_canvas.configure(scrollregion=side_canvas.bbox("all")))
        side_canvas.bind("<Configure>",lambda event:side_canvas.itemconfigure(left_window,width=event.width))
        right = ttk.Frame(content)
        right.pack(side="left",fill="both",expand=True)

        source = ttk.LabelFrame(left,text="1. 工作表和数据行",padding=9)
        source.pack(fill="x",pady=(0,8))
        source.columnconfigure(1,weight=1)
        ttk.Label(source,text="工作表").grid(row=0,column=0,sticky="w")
        self.sheet_box=ttk.Combobox(source,textvariable=self.sheet,state="readonly",width=18)
        self.sheet_box.grid(row=0,column=1,sticky="ew",padx=(7,0))
        self.sheet_box.bind("<<ComboboxSelected>>",lambda _:self.load_sheet())
        ttk.Label(source,text="表头行").grid(row=1,column=0,sticky="w",pady=5)
        ttk.Spinbox(source,from_=0,to=1000000,textvariable=self.header_row,width=9).grid(row=1,column=1,sticky="w",padx=7)
        ttk.Label(source,text="数据起始行").grid(row=2,column=0,sticky="w")
        ttk.Spinbox(source,from_=1,to=1000000,textvariable=self.start_row,width=9).grid(row=2,column=1,sticky="w",padx=7)
        ttk.Button(source,text="按表头行识别 XYZ",command=self.recognize_header).grid(row=3,column=0,columnspan=2,sticky="ew",pady=(7,0))
        ttk.Label(source,text="行号与 Excel 一致；无表头时填 0。",foreground="#66717B").grid(row=4,column=0,columnspan=2,sticky="w",pady=(5,0))

        grouping = ttk.LabelFrame(left,text="2. 选择需要绘制的组",padding=9)
        grouping.pack(fill="x",pady=(0,8))
        self.tree=ttk.Treeview(grouping,columns=("x","y","z"),selectmode="extended",height=5)
        self.tree.heading("#0",text="组名")
        self.tree.column("#0",width=150,minwidth=100)
        for col in "xyz":
            self.tree.heading(col,text=col.upper())
            self.tree.column(col,width=42,stretch=False,anchor="center")
        self.tree.pack(fill="x")
        buttons=ttk.Frame(grouping)
        buttons.pack(fill="x",pady=(6,0))
        ttk.Button(buttons,text="全选",command=lambda:self.tree.selection_set(self.tree.get_children())).pack(side="left")
        ttk.Button(buttons,text="删除选中组",command=self.remove_groups).pack(side="right")
        ttk.Label(grouping,text="按住 Ctrl 可选择多个组。",foreground="#66717B").pack(anchor="w",pady=(4,0))

        manual=ttk.LabelFrame(left,text="手动指定坐标列（可选）",padding=9)
        manual.pack(fill="x",pady=(0,8))
        ttk.Label(manual,text="组名").grid(row=0,column=0,sticky="w")
        ttk.Entry(manual,textvariable=self.name,width=24).grid(row=0,column=1,sticky="ew")
        self.column_boxes=[]
        for i,axis in enumerate("XYZ"):
            ttk.Label(manual,text=axis+" 列").grid(row=i+1,column=0,sticky="w",pady=2)
            combo=ttk.Combobox(manual,textvariable=self.columns[i],state="readonly",width=24)
            combo.grid(row=i+1,column=1,sticky="ew")
            self.column_boxes.append(combo)
        ttk.Button(manual,text="添加为一组",command=self.add_manual_group).grid(row=4,column=0,columnspan=2,sticky="ew",pady=(6,0))

        settings=ttk.LabelFrame(left,text="3. 绘图设置",padding=9)
        settings.pack(fill="x",pady=(0,8))
        ttk.Entry(settings,textvariable=self.title).pack(fill="x",pady=(0,5))
        ttk.Combobox(settings,textvariable=self.mode,values=MODES,state="readonly").pack(fill="x")
        ttk.Checkbutton(settings,text="三轴单位等比例",variable=self.equal).pack(anchor="w",pady=(5,0))
        ttk.Checkbutton(settings,text="坐标轴范围包含 0",variable=self.include_zero).pack(anchor="w")
        ttk.Label(settings,text="连线按 Excel 行顺序连接采样点。",foreground="#66717B").pack(anchor="w",pady=(5,0))

        actions=ttk.Frame(right)
        actions.pack(fill="x")
        ttk.Button(actions,text="绘制三维图",command=self.plot).pack(side="left",padx=(0,7))
        ttk.Button(actions,text="重置视角",command=self.reset_view).pack(side="left")
        ttk.Button(actions,text="保存图片",command=self.save_image).pack(side="left",padx=7)
        ttk.Button(actions,text="导出交互三维网页",command=self.save_html).pack(side="left")
        self.figure=Figure(figsize=(9,7),dpi=100)
        self.ax=self.figure.add_subplot(111,projection="3d")
        self.ax.set(xlabel="X",ylabel="Y",zlabel="Z",title="请选择 Excel 文件")
        self.canvas=FigureCanvasTkAgg(self.figure,master=right)
        self.canvas.get_tk_widget().pack(fill="both",expand=True)
        toolbar=NavigationToolbar2Tk(self.canvas,right,pack_toolbar=False)
        toolbar.update()
        toolbar.pack(side="bottom",fill="x",before=self.canvas.get_tk_widget())
        ttk.Label(right,text="在图中按住鼠标左键拖动旋转；滚轮缩放。",foreground="#66717B").pack(side="bottom",anchor="w",before=self.canvas.get_tk_widget())
        self.canvas.mpl_connect("scroll_event",self.zoom)
        status_label=ttk.Label(root,textvariable=self.status,wraplength=1300,padding=(12,8),justify="left")
        status_label.pack(side="bottom",fill="x",before=content)
        root.bind("<Configure>",lambda event:status_label.configure(wraplength=max(300,event.width-30)) if event.widget is root else None)

    def error(self, message):
        from tkinter import messagebox
        messagebox.showerror("无法完成",str(message),parent=self.root)

    def choose_file(self):
        from tkinter import filedialog
        path=filedialog.askopenfilename(title="选择包含 XYZ 坐标的 Excel 文件",filetypes=[("Excel 文件","*.xlsx *.xlsm *.xls"),("所有文件","*.*")])
        if path:
            self.load_file(path)

    def load_file(self,path):
        try:
            names=sheet_names(path)
            if not names:
                raise ValueError("工作簿没有工作表。")
            self.file=Path(path)
            self.file_text.set(str(self.file))
            self.sheet_box.configure(values=names)
            self.sheet.set(names[0])
            self.load_sheet()
        except Exception as error:
            self.error(error)

    def load_sheet(self):
        try:
            self.rows=[]
            self.tree.delete(*self.tree.get_children())
            self.groups={}
            self.plotted=[]
            self.figure.clear()
            self.ax=self.figure.add_subplot(111,projection="3d")
            self.ax.set(xlabel="X",ylabel="Y",zlabel="Z",title="选择坐标列后绘图")
            self.canvas.draw_idle()
            self.rows=read_sheet(self.file,self.sheet.get())
            if not self.rows:
                self.refresh_columns()
                self.status.set("该工作表为空，请选择其他工作表。")
                return
            row,groups=detect_groups(self.rows)
            self.header_row.set(row+1 if groups else 0)
            self.start_row.set(row+2 if groups else 1)
            self.refresh_columns()
            for group in groups:
                self.insert_group(group)
            self.tree.selection_set(self.tree.get_children())
            if groups:
                self.plot()
            else:
                self.status.set("未找到 XYZ 表头。请手动选择 X、Y、Z 列，设置数据起始行，再点击“添加为一组”和“绘制三维图”。")
        except Exception as error:
            self.error(error)

    def refresh_columns(self):
        width=max((len(row) for row in self.rows),default=0)
        h=self.header_row.get()-1
        labels=[]
        for c in range(width):
            value=self.rows[h][c] if 0<=h<len(self.rows) and c<len(self.rows[h]) else None
            label=get_column_letter(c+1)
            if value is not None:
                label+=f" | {str(value)[:22]}"
            labels.append(label)
        for i,box in enumerate(self.column_boxes):
            box.configure(values=labels)
            self.columns[i].set(labels[i] if i<len(labels) else "")

    def insert_group(self,group):
        existing={g.name for g in self.groups.values()}
        if group.name in existing:
            suffix=2
            while f"{group.name} ({suffix})" in existing:
                suffix+=1
            group=GroupSpec(f"{group.name} ({suffix})",group.columns)
        item=self.tree.insert("","end",text=group.name,values=[get_column_letter(c+1) for c in group.columns])
        self.groups[item]=group
        return item

    def recognize_header(self):
        try:
            row=self.header_row.get()
            if not self.rows:
                raise ValueError("请先选择 Excel 文件。")
            if not 0<=row<=len(self.rows):
                raise ValueError("表头行号超出工作表范围。")
            self.refresh_columns()
            found=groups_at_header(self.rows,row-1) if row else []
            if not found:
                self.status.set("此行没有识别出完整 XYZ 表头，可在下方手动指定坐标列。")
                return
            self.tree.delete(*self.tree.get_children())
            self.groups={}
            for group in found:
                self.insert_group(group)
            self.start_row.set(row+1)
            self.tree.selection_set(self.tree.get_children())
            self.status.set(f"已识别 {len(found)} 组坐标。点击“绘制三维图”。")
        except Exception as error:
            self.error(error)

    def add_manual_group(self):
        try:
            columns=tuple(box.current() for box in self.column_boxes)
            if min(columns)<0 or len(set(columns))!=3:
                raise ValueError("请选择三个不同的 X、Y、Z 坐标列。")
            item=self.insert_group(GroupSpec(self.name.get().strip() or "自定义组",columns))
            self.tree.selection_add(item)
        except Exception as error:
            self.error(error)

    def remove_groups(self):
        for item in self.tree.selection():
            self.groups.pop(item,None)
            self.tree.delete(item)

    def plot(self):
        try:
            selected=self.tree.selection()
            if not selected:
                raise ValueError("请先选中至少一组坐标。")
            groups=[extract_group(self.rows,self.groups[item],self.start_row.get()) for item in selected]
            self.ax=draw_groups(self.figure,groups,self.mode.get(),self.equal.get(),self.include_zero.get(),self.title.get())
            self.plotted=groups
            self.plotted_settings=(self.mode.get(),self.equal.get(),self.include_zero.get(),self.title.get())
            self.canvas.draw_idle()
            report=[]
            for group in groups:
                text=f"{group.name}：{len(group.points)} 点"
                if group.invalid_rows:
                    listed=", ".join(map(str,group.invalid_rows[:8]))
                    text+=f"，跳过 {len(group.invalid_rows)} 个无效行（{listed}{'…' if len(group.invalid_rows)>8 else ''}）"
                if group.blank_rows:
                    text+=f"，中间有 {len(group.blank_rows)} 个空行"
                report.append(text)
            self.status.set("；".join(report)+"。坐标使用 Excel 原值；缺失或无效行处断开连线。")
        except Exception as error:
            self.error(error)

    def reset_view(self):
        if self.plotted:
            self.ax=draw_groups(self.figure,self.plotted,*self.plotted_settings)
        else:
            self.ax.view_init(elev=24,azim=-58)
        self.canvas.draw_idle()

    def zoom(self,event):
        if event.inaxes is not self.ax:
            return
        scale=.85 if event.button=="up" else 1/.85
        for getter,setter in [(self.ax.get_xlim,self.ax.set_xlim),(self.ax.get_ylim,self.ax.set_ylim),(self.ax.get_zlim,self.ax.set_zlim)]:
            lo,hi=getter()
            middle=(lo+hi)/2
            half=(hi-lo)*scale/2
            setter(middle-half,middle+half)
        self.canvas.draw_idle()

    def save_image(self):
        from tkinter import filedialog
        if not self.plotted:
            return self.error("请先生成三维图。")
        file=filedialog.asksaveasfilename(title="保存当前三维图",defaultextension=".png",initialfile="三维坐标图.png",
            filetypes=[("PNG 图片","*.png"),("SVG 矢量图","*.svg"),("PDF 矢量图","*.pdf")])
        if file:
            try:
                self.figure.savefig(file,dpi=300,bbox_inches="tight",facecolor="white")
                self.status.set(f"图片已保存：{file}")
            except Exception as error:
                self.error(error)

    def save_html(self):
        from tkinter import filedialog
        if not self.plotted:
            return self.error("请先生成三维图。")
        file=filedialog.asksaveasfilename(title="导出可旋转的三维网页",defaultextension=".html",initialfile="交互三维坐标图.html",filetypes=[("HTML 网页","*.html")])
        if file:
            try:
                export_html(file,self.plotted,*self.plotted_settings)
                self.status.set(f"交互三维图已保存，用浏览器打开即可旋转和缩放：{file}")
            except Exception as error:
                self.error(error)


def main():
    import tkinter as tk
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file",nargs="?",type=Path,help="可选的 Excel 文件路径")
    args=parser.parse_args()
    configure_windows_dpi()
    configure_fonts()
    root=tk.Tk()
    app=Excel3DApp(root)
    if args.file:
        root.after(100,lambda:app.load_file(args.file))
    root.mainloop()


if __name__=="__main__":
    main()
