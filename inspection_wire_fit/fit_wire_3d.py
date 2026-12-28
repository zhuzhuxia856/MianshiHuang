"""Fit the five inspection-wire trajectories and plot them in 3D.

Usage: python fit_wire_3d.py [input.xlsx] [output_directory]
"""

from pathlib import Path
import argparse

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager
import numpy as np
from openpyxl import load_workbook
from scipy.interpolate import splprep, splev


DEFAULT_INPUT = Path(
    r"F:\微信数据\xwechat_files\wxid_whvx9svrg50a22_acad\temp\RWTemp\2026-10"
    r"\9e20f478899dc29eb19741386f9343c8"
    r"\inspection_wire_0_20_50_70_90_10cm.xlsx"
)
ANGLES = (0, 20, 50, 70, 90)


def read_points(path: Path) -> dict[int, np.ndarray]:
    sheet = load_workbook(path, read_only=True, data_only=True).active
    rows = list(sheet.values)
    expected = tuple(f"{angle}\N{DEGREE SIGN}" for angle in ANGLES)
    actual = tuple(rows[0][start] for start in range(0, 15, 3))
    if actual != expected or tuple(rows[1][:3]) != ("X", "Y", "Z"):
        raise ValueError(f"Unexpected workbook layout: {actual}")

    groups = {}
    for angle, start in zip(ANGLES, range(0, 15, 3)):
        points = []
        reached_end = False
        for row in rows[2:]:
            xyz = row[start : start + 3]
            if all(value is None for value in xyz):
                reached_end = True
                continue
            if reached_end or not all(isinstance(value, (int, float)) for value in xyz):
                raise ValueError(f"Incomplete or non-contiguous data in {angle} degree group")
            points.append(xyz)
        groups[angle] = np.asarray(points, dtype=float)
    return groups


def fit_points(points: np.ndarray) -> tuple[np.ndarray, np.ndarray, float, float]:
    segment_lengths = np.linalg.norm(np.diff(points, axis=0), axis=1)
    if np.any(segment_lengths <= 0):
        raise ValueError("Duplicate consecutive points prevent arc-length parameterization")
    u = np.r_[0, np.cumsum(segment_lengths)]
    u /= u[-1]

    # The tolerance is in squared coordinate units; it permits slight smoothing
    # while keeping the fitted curve close to the measured trajectory.
    tck, _ = splprep(points.T, u=u, k=3, s=len(points) * 0.005**2)
    sampled = np.asarray(splev(np.linspace(0, 1, 4 * len(points)), tck)).T
    at_data = np.asarray(splev(u, tck)).T
    residual = np.linalg.norm(at_data - points, axis=1)
    return sampled, at_data, float(np.sqrt(np.mean(residual**2))), float(np.max(residual))


def configure_font() -> None:
    available = {font.name for font in font_manager.fontManager.ttflist}
    for name in ("Microsoft YaHei", "SimHei", "Noto Sans CJK SC"):
        if name in available:
            plt.rcParams["font.family"] = name
            break
    plt.rcParams["axes.unicode_minus"] = False


def plot_group(angle: int, points: np.ndarray, fit: np.ndarray, rmse: float, output: Path) -> None:
    fig = plt.figure(figsize=(8, 6.5), dpi=160)
    ax = fig.add_subplot(111, projection="3d")
    shown = points[::10]
    ax.scatter(*shown.T, s=9, color="#666666", alpha=0.55, depthshade=False,
               label=f"原始点 (每10点显示, n={len(points)})")
    ax.plot(*fit.T, color="#0072B2", linewidth=2.7, label="三次 B 样条拟合")
    ax.scatter(*points[0], s=45, marker="o", color="#009E73", depthshade=False, label="起点")
    ax.scatter(*points[-1], s=52, marker="s", color="#D55E00", depthshade=False, label="终点")

    ranges = np.ptp(points, axis=0)
    margins = np.maximum(ranges * 0.045, [0.4, 0.4, 0.35])
    for set_limits, lower, upper, margin in zip(
        (ax.set_xlim, ax.set_ylim, ax.set_zlim),
        np.min(points, axis=0),
        np.max(points, axis=0),
        margins,
    ):
        set_limits(lower - margin, upper + margin)
    ax.set_box_aspect((1.2, 1.2, 0.75))
    ax.view_init(elev=24, azim=-66)
    ax.set_xlabel("X", labelpad=8)
    ax.set_ylabel("Y", labelpad=8)
    ax.set_zlabel("Z", labelpad=8)
    ax.set_title(f"{angle}\N{DEGREE SIGN} 实验：三维轨迹拟合", fontsize=15, pad=18)
    ax.legend(loc="upper left", bbox_to_anchor=(0.02, 0.98), frameon=False, fontsize=9)
    fig.text(0.5, 0.025, f"三维位置 RMSE = {rmse:.4f}（原始坐标单位）", ha="center", fontsize=9)
    fig.savefig(output, dpi=300, bbox_inches="tight", facecolor="white")
    plt.close(fig)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", nargs="?", type=Path, default=DEFAULT_INPUT)
    parser.add_argument("output", nargs="?", type=Path, default=Path(__file__).parent / "figures")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    configure_font()

    for angle, points in read_points(args.input).items():
        fit, _, rmse, max_error = fit_points(points)
        output = args.output / f"wire_fit_{angle}deg.png"
        plot_group(angle, points, fit, rmse, output)
        print(f"{angle:>2} deg: n={len(points)}, RMSE={rmse:.6f}, max_error={max_error:.6f}, {output}")


if __name__ == "__main__":
    main()
