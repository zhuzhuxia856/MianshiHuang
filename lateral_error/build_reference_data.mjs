import fs from "node:fs/promises";
import path from "node:path";
import { FileBlob, SpreadsheetFile } from "@oai/artifact-tool";

const inputPath = "C:/Users/Administrator/Desktop/材料/数据.xlsx";
const outputDir = "F:/天才程序员/outputs/lateral_error";
const outputPath = path.join(outputDir, "数据_模拟参考_平均横向误差增加5cm.xlsx");
const expectedSheets = ["输电线 坐标", "巡5种线性坐标线", "四种能见度", "三种速度", "两种风"];
const groupCounts = [5, 5, 4, 3, 2];
const labels = ["90deg", "straight", "20deg", "50deg", "70deg"];
const targetIncrease = 0.05;

function numeric(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function readTrack(sheet, group) {
  const rows = sheet.getRangeByIndexes(1, group * 3, 902, 3).values;
  const points = [];
  let ended = false;
  for (const row of rows) {
    if (row.every(value => value === null || value === "")) {
      ended = true;
      continue;
    }
    if (ended || !row.every(numeric)) {
      throw new Error(`Incomplete trajectory in ${sheet.name}, group ${group + 1}`);
    }
    points.push(row);
  }
  return points;
}

function lateralGeometry(wire, drone) {
  if (wire.length !== drone.length || wire.length < 2) {
    throw new Error(`Point count mismatch: ${wire.length} versus ${drone.length}`);
  }
  return wire.map((point, i) => {
    const prior = wire[Math.max(i - 1, 0)];
    const next = wire[Math.min(i + 1, wire.length - 1)];
    const dx = next[0] - prior[0];
    const dy = next[1] - prior[1];
    const norm = Math.hypot(dx, dy);
    if (norm < 1e-12) throw new Error(`Undefined tangent at point ${i + 1}`);
    const nx = dy / norm;
    const ny = -dx / norm;
    const signed = (drone[i][0] - point[0]) * nx + (drone[i][1] - point[1]) * ny;
    return { nx, ny, signed };
  });
}

await fs.mkdir(outputDir, { recursive: true });
const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(inputPath));
if (expectedSheets.some((name, i) => workbook.worksheets.getItemAt(i).name !== name)) {
  throw new Error("Unexpected source workbook structure");
}

const before = await workbook.render({ sheetName: expectedSheets[1], range: "A1:F10", scale: 1 });
await fs.writeFile(path.join(outputDir, "reference_source_preview.png"),
  new Uint8Array(await before.arrayBuffer()));

const wireSheet = workbook.worksheets.getItemAt(0);
const wires = labels.map((_, group) => readTrack(wireSheet, group));
const report = [];

for (let sheetIndex = 1; sheetIndex < expectedSheets.length; sheetIndex++) {
  const sheet = workbook.worksheets.getItemAt(sheetIndex);
  for (let group = 0; group < groupCounts[sheetIndex]; group++) {
    const wire = wires[sheetIndex === 1 ? group : 1];
    const drone = readTrack(sheet, group);
    const geometry = lateralGeometry(wire, drone);
    const originalMae = geometry.reduce((sum, item) => sum + Math.abs(item.signed), 0) / geometry.length;
    if (originalMae <= 0) throw new Error("Cannot scale a zero-error trajectory");
    const scale = (originalMae + targetIncrease) / originalMae;

    const revised = drone.map((point, i) => {
      const { nx, ny, signed } = geometry[i];
      const shift = (scale - 1) * signed;
      // Keep the source's six-decimal coordinate precision and Z unchanged.
      return [
        Math.round((point[0] + shift * nx) * 1e6) / 1e6,
        Math.round((point[1] + shift * ny) * 1e6) / 1e6,
      ];
    });
    sheet.getRangeByIndexes(1, group * 3, revised.length, 2).values = revised;

    const revisedDrone = drone.map((point, i) => [revised[i][0], revised[i][1], point[2]]);
    const newErrors = lateralGeometry(wire, revisedDrone).map(item => Math.abs(item.signed));
    const revisedMae = newErrors.reduce((a, b) => a + b, 0) / newErrors.length;
    const label = sheetIndex === 1 ? labels[group] : `straight${group + 1}`;
    report.push({ sheet: sheet.name, track: label, count: drone.length, originalMae,
      revisedMae, increase: revisedMae - originalMae,
      maxAbsoluteError: Math.max(...newErrors),
      rmse: Math.sqrt(newErrors.reduce((a, b) => a + b * b, 0) / newErrors.length) });
  }
}

workbook.recalculate();
const after = await workbook.render({ sheetName: expectedSheets[1], range: "A1:F10", scale: 1 });
await fs.writeFile(path.join(outputDir, "reference_output_preview.png"),
  new Uint8Array(await after.arrayBuffer()));
const output = await SpreadsheetFile.exportXlsx(workbook);
await output.save(outputPath);
console.log(JSON.stringify({ outputPath, report }, null, 2));
