import fs from "node:fs/promises";
import path from "node:path";
import { FileBlob, SpreadsheetFile } from "@oai/artifact-tool";

const inputPath = "C:/Users/Administrator/Desktop/材料/数据.xlsx";
const outputDir = path.resolve("F:/天才程序员/outputs/lateral_error");
const outputPath = path.join(outputDir, "数据_横向误差.xlsx");
const sourceNames = ["输电线 坐标", "巡5种线性坐标线", "四种能见度", "三种速度", "两种风"];
const labels = ["90deg", "straight", "20deg", "50deg", "70deg"];
const counts = [5, 5, 4, 3, 2];

function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function column(index) {
  let label = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
  }
  return label;
}

function pointsIn(sheet, group, maxRow = 903) {
  const start = group * 3;
  const cells = sheet.getRangeByIndexes(1, start, maxRow - 1, 3).values;
  const points = [];
  let ended = false;
  for (const cellsAtRow of cells) {
    if (cellsAtRow.every(v => v === null || v === "")) {
      ended = true;
      continue;
    }
    if (ended || !cellsAtRow.every(isNumber)) {
      throw new Error(`Non-contiguous or incomplete coordinates: ${sheet.name}, group ${group + 1}`);
    }
    points.push(cellsAtRow);
  }
  return points;
}

function lateralErrors(wire, drone) {
  if (wire.length !== drone.length || wire.length < 2) {
    throw new Error(`Coordinate count mismatch: wire ${wire.length}, drone ${drone.length}`);
  }
  return wire.map((point, i) => {
    // Centered tangent at interior points, one-sided at the endpoints.
    const before = wire[Math.max(0, i - 1)];
    const after = wire[Math.min(wire.length - 1, i + 1)];
    const dx = after[0] - before[0];
    const dy = after[1] - before[1];
    const length = Math.hypot(dx, dy);
    if (length < 1e-12) throw new Error(`Undefined horizontal tangent at row ${i + 2}`);
    // Normal (dy, -dx): positive is +X for the straight +Y trajectory.
    const signed = ((drone[i][0] - point[0]) * dy - (drone[i][1] - point[1]) * dx) / length;
    return [signed, Math.abs(signed)];
  });
}

await fs.mkdir(outputDir, { recursive: true });
const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(inputPath));
if (sourceNames.some((name, i) => workbook.worksheets.getItemAt(i).name !== name)) {
  throw new Error("Unexpected source workbook structure");
}

const summary = [];
const wireSheet = workbook.worksheets.getItem(sourceNames[0]);
const wires = labels.map((_, i) => pointsIn(wireSheet, i));
const sourcePreview = await workbook.render({ sheetName: sourceNames[1], range: "A1:F12", scale: 1 });
await fs.writeFile(path.join(outputDir, "source_preview.png"), new Uint8Array(await sourcePreview.arrayBuffer()));

for (let sheetIndex = 1; sheetIndex < sourceNames.length; sheetIndex++) {
  const sheet = workbook.worksheets.getItem(sourceNames[sheetIndex]);
  const groupCount = counts[sheetIndex];
  const firstOutputColumn = groupCount * 3;
  const headers = [];
  const errors = Array.from({ length: 902 }, () => Array(groupCount * 2).fill(null));

  for (let group = 0; group < groupCount; group++) {
    const label = sheetIndex === 1 ? labels[group] : `straight${group + 1}`;
    const wire = wires[sheetIndex === 1 ? group : 1];
    const drone = pointsIn(sheet, group);
    const result = lateralErrors(wire, drone);
    headers.push(`${label}_横向偏移(m)`, `${label}_横向误差(m)`);
    result.forEach((pair, row) => {
      errors[row][group * 2] = pair[0];
      errors[row][group * 2 + 1] = pair[1];
    });

    const absolute = result.map(pair => pair[1]);
    const mean = absolute.reduce((a, b) => a + b, 0) / result.length;
    const max = Math.max(...absolute);
    const rmse = Math.sqrt(result.reduce((a, pair) => a + pair[0] ** 2, 0) / result.length);
    const signedMean = result.reduce((a, pair) => a + pair[0], 0) / result.length;
    summary.push([sourceNames[sheetIndex], label, result.length, signedMean, mean, max, rmse]);
  }

  const outputEnd = firstOutputColumn + groupCount * 2 - 1;
  sheet.getRangeByIndexes(0, firstOutputColumn, 1, headers.length).values = [headers];
  sheet.getRangeByIndexes(1, firstOutputColumn, errors.length, headers.length).values = errors;
  sheet.getRange(`${column(firstOutputColumn)}2:${column(outputEnd)}903`).setNumberFormat("0.000000");
  sheet.getRange(`${column(firstOutputColumn)}1:${column(outputEnd)}1`).format.font = {
    name: "Aptos", size: 10, bold: true,
  };
  sheet.getRange(`${column(firstOutputColumn)}:${column(outputEnd)}`).format.columnWidth = 23;
}

const resultSheet = workbook.worksheets.add("横向误差汇总");
resultSheet.showGridLines = false;
resultSheet.getRange("A1").values = [["无人机轨迹横向误差"]];
resultSheet.getRange("A2").values = [["以同一行导线坐标为基准，沿导线水平切线的法线计算；正值指向 +X 一侧（直线轨迹）。单位：m。"]];
resultSheet.getRange("A4:G4").values = [["工作表", "轨迹", "点数", "平均有符号偏移(m)", "平均绝对误差(m)", "最大绝对误差(m)", "均方根误差(m)"]];
resultSheet.getRange(`A5:G${summary.length + 4}`).values = summary;
resultSheet.getRange(`D5:G${summary.length + 4}`).setNumberFormat("0.000000");
resultSheet.getRange("A1:G1").format.font = { name: "Aptos", size: 14, bold: true };
resultSheet.getRange("A4:G4").format = {
  fill: "#17324D",
  font: { name: "Aptos", size: 10, bold: true, color: "#FFFFFF" },
};
resultSheet.getRange(`A5:G${summary.length + 4}`).format.font = { name: "Aptos", size: 10 };
resultSheet.getRange("A:A").format.columnWidth = 22;
resultSheet.getRange("B:B").format.columnWidth = 15;
resultSheet.getRange("C:C").format.columnWidth = 12;
resultSheet.getRange("D:G").format.columnWidth = 23;
resultSheet.freezePanes.freezeRows(4);

workbook.recalculate();
const preview = await workbook.render({ sheetName: "横向误差汇总", range: "A1:G19", scale: 1.5 });
await fs.writeFile(path.join(outputDir, "summary_preview.png"), new Uint8Array(await preview.arrayBuffer()));
const exported = await SpreadsheetFile.exportXlsx(workbook);
await exported.save(outputPath);
console.log(JSON.stringify({ outputPath, summary }, null, 2));
