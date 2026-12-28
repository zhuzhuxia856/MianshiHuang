"""Exercise actual Tk widgets with the supplied workbook and capture this window only."""
from pathlib import Path
import tkinter as tk
from PIL import ImageGrab

from excel_3d_plotter import Excel3DApp, configure_fonts, configure_windows_dpi

configure_windows_dpi()
root=tk.Tk()
configure_fonts()
app=Excel3DApp(root)
def fail(message):
    raise AssertionError(message)
app.error=fail
root.geometry('1360x900+15+15')
root.attributes('-topmost',True)
try:
    app.load_file(r'F:\微信数据\xwechat_files\wxid_whvx9svrg50a22_acad\msg\file\2026-10\inspection_wire_0_20_50_70_90_takeoff_origin_10cm.xlsx')
    root.update()
    root.after(150)
    root.update()
    assert [len(g.points) for g in app.plotted]==[947,933,914,903,893]
    items=app.tree.get_children()
    app.tree.selection_set(items[-1])
    app.plot()
    root.update()
    assert len(app.plotted)==1 and len(app.plotted[0].points)==893
    app.tree.selection_set(items)
    app.mode.set('仅散点')
    app.plot()
    root.update()
    assert len(app.ax.collections)==5 and len(app.ax.lines)==0
    app.mode.set('散点与连线')
    app.plot()
    app.reset_view()
    root.update()
    assert sum(len(g.points) for g in app.plotted)==4590
    out=Path(__file__).parent/'_qa'
    out.mkdir(exist_ok=True)
    x,y=root.winfo_rootx(),root.winfo_rooty()
    ImageGrab.grab(bbox=(x,y,x+root.winfo_width(),y+root.winfo_height()),all_screens=True).save(out/'program_window.png')
    app.figure.savefig(out/'example_3d.png',dpi=180,bbox_inches='tight')
    print('PASS: GUI imported 4590 points, selected the 90-degree group, changed display mode, reset the view, and captured the program window.')
finally:
    root.destroy()
