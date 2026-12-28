"""Export every observed point, then independently fit five 3-D cubic B-splines.

Usage: python fit_all_samples.py [input.xlsx] [output_directory] [--export-vector]
Requires: numpy, scipy, matplotlib, openpyxl. No workbook is overwritten.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path
import sys
import warnings

import numpy as np
from openpyxl import load_workbook
from scipy.interpolate import splprep, splev
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager
from matplotlib.lines import Line2D
from matplotlib.ticker import MaxNLocator, FormatStrFormatter
from PIL import Image

ANGLES = (0, 20, 50, 70, 90)
DEFAULT_INPUT = Path(r"F:\微信数据\xwechat_files\wxid_whvx9svrg50a22_acad\msg\file\2026-10\inspection_wire_0_20_50_70_90_takeoff_origin_10cm.xlsx")
DEFAULT_OUTPUT = Path(__file__).parent / "outputs" / "20261021_all_samples"
SKILL_SCRIPTS = Path.home() / ".codex/skills/scipilot-figure-skill/scripts"
COLORS = ("#0072B2", "#D55E00", "#009E73", "#CC79A7", "#8B6600")


def write_csv(path, header, rows):
    with Path(path).open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(header)
        writer.writerows(rows)


def extract_samples(path, destination):
    """Validate each XYZ triple and write all source observations before fitting."""
    workbook = load_workbook(path, read_only=True, data_only=True)
    sheet = workbook["巡检导线坐标"]
    rows = list(sheet.values)
    sheet_name = sheet.title
    workbook.close()
    exported = {}
    all_rows = []
    for angle, offset in zip(ANGLES, range(0, 15, 3)):
        if rows[0][offset] != f"{angle}°" or tuple(rows[1][offset:offset+3]) != ("X", "Y", "Z"):
            raise ValueError(f"Unexpected headers in {angle} degree group")
        samples, ended = [], False
        for excel_row, row in enumerate(rows[2:], 3):
            xyz = row[offset:offset+3]
            if all(v is None for v in xyz):
                ended = True
                continue
            if ended or len(xyz) != 3 or not all(isinstance(v, (int, float)) and np.isfinite(v) for v in xyz):
                raise ValueError(f"Invalid/incomplete/interior missing XYZ: {angle}°, row {excel_row}")
            sample = [len(samples)+1, excel_row, *xyz]
            samples.append(sample)
            all_rows.append([angle, *sample])
        if len(samples) < 10:
            raise ValueError(f"Too few samples in {angle} degree group")
        file = destination / f"samples_{angle}deg.csv"
        write_csv(file, ["point_id", "excel_row", "X", "Y", "Z"], samples)
        exported[angle] = file
    write_csv(destination / "all_samples.csv", ["angle_deg", "point_id", "excel_row", "X", "Y", "Z"], all_rows)
    return exported, sheet_name


def load_exported_samples(path):
    with Path(path).open(encoding="utf-8-sig", newline="") as stream:
        rows = list(csv.DictReader(stream))
    indices = np.array([[int(r["point_id"]), int(r["excel_row"])] for r in rows])
    points = np.array([[float(r[c]) for c in ("X", "Y", "Z")] for r in rows])
    return indices, points


def fit_spline(points, u, epsilon):
    # s controls the sum of squared 3-D residuals, in source coordinate units.
    with warnings.catch_warnings():
        warnings.simplefilter("error", RuntimeWarning)
        tck, _ = splprep(points.T, u=u, k=3, s=len(points)*epsilon**2)
    return tck


def fit_group(angle, points):
    n = len(points)
    # The sequence parameter is independent of XYZ, including held-out XYZ.
    # It represents point order, not elapsed time or physical distance.
    u = np.linspace(0, 1, n)
    steps = np.linalg.norm(np.diff(points, axis=0), axis=1)
    positive_steps = steps[steps > 0]
    if not len(positive_steps):
        raise ValueError("All observations are identical")
    typical_step = float(np.median(positive_steps))
    candidates = typical_step * np.array([0.001, 0.003, 0.01, 0.03, 0.1])
    scores = []
    for epsilon in candidates:
        squared_errors = []
        for fold in range(5):
            test = (np.arange(n) % 5 == fold)
            test[[0, -1]] = False  # endpoints anchor the interpolation domain
            train = ~test
            model = fit_spline(points[train], u[train], epsilon)
            estimate = np.asarray(splev(u[test], model)).T
            squared_errors.extend(np.sum((estimate-points[test])**2, axis=1))
        scores.append({"angle_deg": angle, "epsilon": float(epsilon),
                       "cv_rmse_3d": float(np.sqrt(np.mean(squared_errors))),
                       "validation_points": len(squared_errors)})
    best = min(scores, key=lambda item: item["cv_rmse_3d"])
    model = fit_spline(points, u, best["epsilon"])
    fitted = np.asarray(splev(u, model)).T
    residuals = fitted-points
    errors = np.linalg.norm(residuals, axis=1)
    dense_u = np.linspace(0, 1, 4001)
    dense_fit = np.asarray(splev(dense_u, model)).T
    knots, coefficients, degree = model
    serialized = {"angle_deg": angle, "degree": int(degree),
                  "knots": np.asarray(knots).tolist(),
                  "coefficients_xyz": np.asarray(coefficients).tolist(),
                  "parameter": "u=(point_id-1)/(n-1), 0<=u<=1",
                  "epsilon": best["epsilon"], "s": n*best["epsilon"]**2,
                  "source_sample_count": n}
    # Independent reconstruction from serialized coefficients verifies delivery.
    restored = (serialized["knots"], serialized["coefficients_xyz"], serialized["degree"])
    np.testing.assert_allclose(np.asarray(splev(u, restored)).T, fitted, rtol=0, atol=1e-12)
    if not np.all(np.isfinite(dense_fit)):
        raise ValueError("Non-finite fitted curve")
    stats = {"angle_deg": angle, "sample_count": n,
             "rmse_3d": float(np.sqrt(np.mean(errors**2))),
             "max_error_3d": float(errors.max()),
             "p95_error_3d": float(np.quantile(errors, .95)),
             "cv_rmse_3d": best["cv_rmse_3d"], "epsilon": best["epsilon"],
             "coefficient_count_per_axis": len(coefficients[0]),
             "median_sample_step": typical_step,
             "source_polyline_length": float(steps.sum()),
             "start_error": float(errors[0]), "end_error": float(errors[-1]),
             "rmse_x": float(np.sqrt(np.mean(residuals[:, 0]**2))),
             "rmse_y": float(np.sqrt(np.mean(residuals[:, 1]**2))),
             "rmse_z": float(np.sqrt(np.mean(residuals[:, 2]**2)))}
    return {"u": u, "points": points, "fit": fitted, "residuals": residuals,
            "errors": errors, "dense_u": dense_u, "dense_fit": dense_fit,
            "stats": stats, "model": serialized, "cv": scores}


def configure_plotting():
    if SKILL_SCRIPTS.exists():
        sys.path.insert(0, str(SKILL_SCRIPTS))
        from setup_style import setup_style
        setup_style(journal="general", lang="zh", use_sciplots=False)
    available = {font.name for font in font_manager.fontManager.ttflist}
    font = next((name for name in ["Microsoft YaHei", "SimHei", "Noto Sans CJK SC"] if name in available), "DejaVu Sans")
    plt.rcParams.update({"font.family": font, "font.size": 10, "axes.titlesize": 12,
                         "axes.labelsize": 10, "xtick.labelsize": 9, "ytick.labelsize": 9,
                         "legend.fontsize": 9, "axes.unicode_minus": False,
                         "pdf.fonttype": 42, "svg.fonttype": "path",
                         "figure.constrained_layout.use": False})


def save_plot(fig, path, export_vector):
    fig.canvas.draw()
    if SKILL_SCRIPTS.exists():
        from visual_qa import audit_layout
        issues = audit_layout(fig)
        if any(severity == "FAIL" for severity, _ in issues):
            raise RuntimeError(f"Plot failed layout QA: {issues}")
        (path.parent / (path.stem+"_qa.json")).write_text(json.dumps(issues, ensure_ascii=False, indent=2), encoding="utf-8")
    fig.savefig(path.with_suffix(".png"), dpi=300, facecolor="white")
    if export_vector:
        fig.savefig(path.with_suffix(".svg"), facecolor="white")
    plt.close(fig)


def plot_group(angle, result, destination, export_vector):
    points, fit, u, dense_u = result["points"], result["dense_fit"], result["u"], result["dense_u"]
    fig = plt.figure(figsize=(11, 8.3))
    fig.subplots_adjust(left=.085, right=.95, bottom=.12, top=.84, wspace=.32, hspace=.42)
    ax = fig.add_subplot(221, projection="3d", computed_zorder=False)
    ax.scatter(*points.T, s=5, color="#747474", alpha=.65, depthshade=False, zorder=1)
    ax.plot(*fit.T, color="#0072B2", lw=1.5, zorder=3)
    ax.set(xlabel="X", ylabel="Y", zlabel="Z", title="a  三维轨迹")
    # State the display scaling explicitly; coordinate profiles use native units.
    ax.set_box_aspect((1.2, 1.2, .7))
    ax.view_init(elev=24, azim=-60)
    if np.ptp(points[:, 0]) < 1e-5:
        ax.set_xlim(float(points[:, 0].mean())-.5, float(points[:, 0].mean())+.5)
    ax.tick_params(labelsize=8, pad=0)
    ax.xaxis.set_major_locator(MaxNLocator(4))
    ax.yaxis.set_major_locator(MaxNLocator(4))
    ax.set_zlim(26.3, 34)
    ax.set_zticks([27, 29, 31, 33])
    for axis, label in enumerate("XYZ"):
        axis_plot = fig.add_subplot(2, 2, axis+2)
        axis_plot.scatter(u, points[:, axis], s=4, color="#747474", alpha=.6)
        axis_plot.plot(dense_u, fit[:, axis], color="#0072B2", lw=1.4)
        axis_plot.set(xlabel="归一化采样序号 u", ylabel=label, title=f"{'bcd'[axis]}  {label}(u)", xlim=(-.02, 1.02))
        axis_plot.grid(alpha=.18)
        axis_plot.ticklabel_format(style="plain", useOffset=False, axis="y")
        axis_plot.yaxis.set_major_locator(MaxNLocator(5))
        if np.ptp(points[:, axis]) < 1e-5:
            mid = float(points[:, axis].mean())
            axis_plot.set_ylim(mid-.01, mid+.01)
            axis_plot.set_yticks([mid-.01, mid, mid+.01])
            axis_plot.yaxis.set_major_formatter(FormatStrFormatter("%.2f"))
        if axis == 2:
            axis_plot.set_ylim(26.3, 34)
            axis_plot.set_yticks([27, 29, 31, 33])
    handles = [Line2D([], [], marker="o", color="#747474", lw=0, markersize=4, label=f"全部原始采样点（n={len(points)}）"),
               Line2D([], [], color="#0072B2", lw=1.8, label="三次 B 样条拟合")]
    fig.legend(handles=handles, loc="upper center", bbox_to_anchor=(.5, .93), ncol=2, frameon=False)
    fig.suptitle(f"{angle}°：全部采样点与三维参数曲线拟合", y=.985, fontsize=15)
    stats = result["stats"]
    fig.text(.5, .052, f"三维 RMSE={stats['rmse_3d']:.6g}    最大逐点误差={stats['max_error_3d']:.6g}    留出点 RMSE={stats['cv_rmse_3d']:.6g}", ha="center", fontsize=9)
    fig.text(.5, .022, "坐标和误差沿用原始单位；u 不是时间。三维视图各轴显示比例不同，数值以坐标刻度为准。", ha="center", fontsize=8)
    save_plot(fig, destination/f"fit_{angle}deg", export_vector)


def plot_overview(results, destination, export_vector):
    fig, axes = plt.subplots(5, 2, figsize=(11, 13))
    fig.subplots_adjust(left=.09, right=.96, bottom=.065, top=.915, wspace=.27, hspace=.55)
    for (angle, result), row, color in zip(results.items(), axes, COLORS):
        points, fit = result["points"], result["dense_fit"]
        row[0].scatter(points[:, 1], points[:, 0], s=4, color="#747474", alpha=.55)
        row[0].plot(fit[:, 1], fit[:, 0], color=color, lw=1.5)
        row[0].set(xlabel="Y", ylabel="X", xlim=(-48, 48), ylim=(7, 55))
        row[0].set_aspect("equal", adjustable="box")
        row[0].set_title(f"{angle}°  水平投影（等比例）", loc="left")
        row[1].scatter(result["u"], points[:, 2], s=4, color="#747474", alpha=.55)
        row[1].plot(result["dense_u"], fit[:, 2], color=color, lw=1.5)
        row[1].set(xlabel="归一化采样序号 u", ylabel="Z", xlim=(-.02, 1.02), ylim=(26.3, 34))
        row[1].set_title(f"Z(u)    n={len(points)}    RMSE={result['stats']['rmse_3d']:.3g}", loc="left")
        for ax in row:
            ax.grid(alpha=.18)
    fig.suptitle("五组轨迹：全部采样点与拟合曲线", fontsize=17, y=.985)
    fig.text(.5, .95, "灰点：全部原始采样点    实线：分别拟合的三次 B 样条", ha="center", fontsize=11)
    fig.text(.5, .02, "坐标和误差沿用原始单位；u 表示采样顺序，不代表时间。", ha="center", fontsize=10)
    save_plot(fig, destination/"overview", export_vector)
    with Image.open(destination/"overview.png") as picture:
        picture.convert("L").save(destination/"overview_grayscale.png", dpi=(300, 300))


def plot_three_dimensional(results, destination, export_vector):
    """Plot original XYZ values with equal unit lengths on all three axes."""
    all_points = np.concatenate([r["points"] for r in results.values()])
    lower = np.minimum(0, np.floor(all_points.min(axis=0)/10)*10)
    upper = np.maximum(10, np.ceil(all_points.max(axis=0)/10)*10)
    span = upper-lower
    line_styles = ["-", "--", "-.", ":", (0, (6, 2, 1, 2))]

    def prepare_axis(title):
        fig = plt.figure(figsize=(10, 8))
        ax = fig.add_subplot(111, projection="3d", computed_zorder=False)
        fig.subplots_adjust(left=.02, right=.92, bottom=.10, top=.85)
        ax.set_proj_type("ortho")
        ax.view_init(elev=23, azim=-57)
        for set_limit, lo, hi in zip((ax.set_xlim, ax.set_ylim, ax.set_zlim), lower, upper):
            set_limit(lo, hi)
        ax.set_box_aspect(span)
        ax.set(xlabel="X", ylabel="Y", zlabel="Z")
        for axis in (ax.xaxis, ax.yaxis, ax.zaxis):
            axis.set_major_locator(MaxNLocator(5))
            axis.labelpad = 8
        ax.tick_params(labelsize=9, pad=1)
        fig.suptitle(title, fontsize=16, y=.975)
        fig.text(.5, .025, "X、Y、Z 使用文件原始坐标，三轴单位等比例；灰点为全部原始采样点。", ha="center", fontsize=10)
        return fig, ax

    for angle, result in results.items():
        fig, ax = prepare_axis(f"{angle}°：三维采样点与拟合曲线")
        ax.scatter(*result["points"].T, s=8, color="#808080", alpha=.65, depthshade=False, zorder=1)
        ax.plot(*result["dense_fit"].T, color="#0072B2", lw=2, zorder=3)
        ax.scatter(*result["points"][0], s=50, marker="o", color="#009E73", depthshade=False, zorder=4)
        ax.scatter(*result["points"][-1], s=50, marker="s", color="#D55E00", depthshade=False, zorder=4)
        handles = [Line2D([], [], marker="o", color="#808080", lw=0, markersize=4,
                          label=f"全部采样点 n={len(result['points'])}"),
                   Line2D([], [], color="#0072B2", lw=2, label="三维 B 样条拟合"),
                   Line2D([], [], marker="o", color="#009E73", lw=0, label="起点"),
                   Line2D([], [], marker="s", color="#D55E00", lw=0, label="终点")]
        fig.legend(handles=handles, loc="upper center", bbox_to_anchor=(.5, .925), ncol=4, frameon=False)
        save_plot(fig, destination/f"trajectory_3d_{angle}deg", export_vector)

    fig, ax = prepare_axis("五组三维轨迹：全部采样点与拟合曲线")
    handles = []
    for (angle, result), color, style in zip(results.items(), COLORS, line_styles):
        ax.scatter(*result["points"].T, s=4, color="#808080", alpha=.45, depthshade=False, zorder=1)
        ax.plot(*result["dense_fit"].T, color=color, linestyle=style, lw=1.8, zorder=3)
        handles.append(Line2D([], [], color=color, linestyle=style, lw=2, label=f"{angle}°"))
    fig.legend(handles=handles, loc="upper center", bbox_to_anchor=(.5, .925), ncol=5, frameon=False)
    save_plot(fig, destination/"overview_3d", export_vector)
    write_interactive_3d(results, destination/"interactive_3d.html", lower, upper)


def write_interactive_3d(results, path, lower, upper):
    import plotly.graph_objects as go

    fig = go.Figure()
    for (angle, result), color in zip(results.items(), COLORS):
        points, fit = result["points"], result["dense_fit"]
        fig.add_trace(go.Scatter3d(
            x=points[:, 0], y=points[:, 1], z=points[:, 2], mode="markers",
            marker=dict(size=2, color="#777777", opacity=.7),
            name=f"{angle}° 原始点", legendgroup=str(angle), showlegend=False,
            customdata=np.column_stack((np.arange(1,len(points)+1),np.arange(3,len(points)+3))),
            hovertemplate=f"{angle}° 原始采样点 %{{customdata[0]}}<br>原表第 %{{customdata[1]}} 行"
                          "<br>X=%{x:.9f}<br>Y=%{y:.9f}<br>Z=%{z:.9f}<extra></extra>"))
        fig.add_trace(go.Scatter3d(
            x=fit[:, 0], y=fit[:, 1], z=fit[:, 2], mode="lines",
            line=dict(color=color,width=5), name=f"{angle}°", legendgroup=str(angle),
            hovertemplate=f"{angle}° 拟合曲线<br>X=%{{x:.9f}}<br>Y=%{{y:.9f}}<br>Z=%{{z:.9f}}<extra></extra>"))
        fig.add_trace(go.Scatter3d(
            x=points[[0,-1], 0], y=points[[0,-1], 1], z=points[[0,-1], 2], mode="markers",
            marker=dict(size=5,color=color,symbol=["circle","square"]),
            text=["起点","终点"], name=f"{angle}° 端点", showlegend=False, legendgroup=str(angle),
            hovertemplate=f"{angle}° %{{text}}<br>X=%{{x:.9f}}<br>Y=%{{y:.9f}}<br>Z=%{{z:.9f}}<extra></extra>"))
    count = len(fig.data)
    buttons = [dict(label="全部五组",method="update",args=[{"visible":[True]*count}])]
    for i,angle in enumerate(results):
        buttons.append(dict(label=f"{angle}°",method="update",args=[{"visible":[j//3==i for j in range(count)]}]))
    camera = dict(eye=dict(x=1.5,y=-2.1,z=1.25),up=dict(x=0,y=0,z=1),projection=dict(type="orthographic"))
    ratios = (upper-lower)/max(upper-lower)
    fig.update_layout(
        title=dict(text="五组三维轨迹：原始采样点与拟合曲线",x=.5,xanchor="center"),
        font=dict(family="Microsoft YaHei, SimHei, sans-serif",size=14),
        height=850,margin=dict(l=15,r=15,b=60,t=140),paper_bgcolor="white",
        scene=dict(
            xaxis=dict(title="X",range=[float(lower[0]),float(upper[0])]),
            yaxis=dict(title="Y",range=[float(lower[1]),float(upper[1])]),
            zaxis=dict(title="Z",range=[float(lower[2]),float(upper[2])]),
            aspectmode="manual",aspectratio=dict(zip("xyz",ratios)),camera=camera,dragmode="orbit"),
        legend=dict(orientation="h",x=.5,xanchor="center",y=1.05,groupclick="togglegroup"),
        updatemenus=[dict(type="dropdown",buttons=buttons,x=0,y=1.16,xanchor="left",yanchor="top"),
                      dict(type="buttons",buttons=[dict(label="重置视角",method="relayout",args=[{"scene.camera":camera}])],
                           x=1,y=1.16,xanchor="right",yanchor="top")],
        annotations=[dict(text="拖动旋转 · 滚轮缩放 · 悬停查看原始 XYZ · 三轴单位等比例",xref="paper",yref="paper",x=.5,y=-.065,showarrow=False)],
    )
    # Keep the plot self-contained and usable without an internet connection.
    fig.write_html(path, include_plotlyjs=True, full_html=True,
                   config=dict(responsive=True,displaylogo=False,scrollZoom=True,
                               toImageButtonOptions=dict(format="png",filename="wire_3d",scale=2)))
    # Verify every 3-D marker trace contains the original points, in source order.
    for i,result in enumerate(results.values()):
        trace = fig.data[3*i]
        np.testing.assert_array_equal(np.column_stack((trace.x,trace.y,trace.z)),result["points"])
    actual_ratios = np.array([fig.layout.scene.aspectratio[axis] for axis in "xyz"])
    np.testing.assert_allclose(actual_ratios/(upper-lower),np.repeat(1/max(upper-lower),3),rtol=0,atol=1e-12)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", nargs="?", type=Path, default=DEFAULT_INPUT)
    parser.add_argument("output", nargs="?", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--export-vector", action="store_true")
    parser.add_argument("--plots-only", action="store_true", help="Redraw existing saved results without fitting again")
    parser.add_argument("--three-d-only", action="store_true", help="Only generate 3-D views from saved fitted results")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    figures = args.output/"figures"
    figures.mkdir(exist_ok=True)
    if args.plots_only or args.three_d_only:
        payload = json.loads((args.output/"workbook_payload.json").read_text(encoding="utf-8"))
        results = {}
        for group in payload["groups"]:
            rows = np.array(group["point_rows"])
            model = group["model"]
            dense_u = np.linspace(0, 1, 4001)
            results[group["angle"]] = {"points": rows[:, 3:6], "u": rows[:, 2],
                "dense_u": dense_u, "dense_fit": np.asarray(splev(dense_u, (model["knots"], model["coefficients_xyz"], model["degree"]))).T,
                "stats": group["summary"]}
        configure_plotting()
        if not args.three_d_only:
            for angle, result in results.items():
                plot_group(angle, result, figures, args.export_vector)
            plot_overview(results, figures, args.export_vector)
        plot_three_dimensional(results, figures, args.export_vector)
        return
    before_hash = hashlib.sha256(args.input.read_bytes()).hexdigest()
    exported, sheet_name = extract_samples(args.input, args.output)
    results, payload = {}, {"source": str(args.input.resolve()), "sheet": sheet_name,
                           "source_sha256": before_hash, "groups": []}
    for angle, file in exported.items():
        indices, points = load_exported_samples(file)  # fitting uses exported samples
        result = fit_group(angle, points)
        results[angle] = result
        point_rows = np.column_stack((indices, result["u"], points, result["fit"], result["residuals"], result["errors"]))
        header = ["point_id", "excel_row", "u", "X", "Y", "Z", "X_fit", "Y_fit", "Z_fit", "dX", "dY", "dZ", "error_3d"]
        write_csv(args.output/f"pointwise_fit_{angle}deg.csv", header, point_rows.tolist())
        write_csv(args.output/f"fitted_curve_{angle}deg.csv", ["u", "X_fit", "Y_fit", "Z_fit"], np.column_stack((result["dense_u"], result["dense_fit"])).tolist())
        payload["groups"].append({"angle": angle, "summary": result["stats"], "point_header": header,
                                  "point_rows": point_rows.tolist(), "model": result["model"], "cv": result["cv"]})
        print(json.dumps(result["stats"], ensure_ascii=True), flush=True)
    summaries = [r["stats"] for r in results.values()]
    write_csv(args.output/"fit_summary.csv", list(summaries[0]), [list(r.values()) for r in summaries])
    cv = [item for r in results.values() for item in r["cv"]]
    write_csv(args.output/"smoothing_validation.csv", list(cv[0]), [list(item.values()) for item in cv])
    (args.output/"spline_models.json").write_text(json.dumps({str(a):r["model"] for a,r in results.items()}, indent=2), encoding="utf-8")
    (args.output/"workbook_payload.json").write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    configure_plotting()
    for angle, result in results.items():
        plot_group(angle, result, figures, args.export_vector)
    plot_overview(results, figures, args.export_vector)
    plot_three_dimensional(results, figures, args.export_vector)
    assert hashlib.sha256(args.input.read_bytes()).hexdigest() == before_hash
    assert sum(r["stats"]["sample_count"] for r in results.values()) == sum(len(load_exported_samples(p)[1]) for p in exported.values())
    print(f"Exported and fitted {sum(len(r['points']) for r in results.values())} source points.")


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    main()
