import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Workbook, SpreadsheetFile } from '@oai/artifact-tool';

const root = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(root, 'outputs', '20261021_all_samples');
const payload = JSON.parse(await fs.readFile(path.join(output, 'workbook_payload.json'), 'utf8'));
const wb = Workbook.create();
const summary = wb.worksheets.add('拟合汇总');
const details = payload.groups.map(g => wb.worksheets.add(`${g.angle}度`));
const validation = wb.worksheets.add('平滑参数验证');
const font = 'Microsoft YaHei';
const dark = '#244662';
const pale = '#EEF3F7';

function styleBase(sheet, range) {
  sheet.showGridLines = false;
  sheet.getRange(range).format.font = {name: font, size: 10, color: '#263443'};
  sheet.getRange(range).format.rowHeight = 22;
  sheet.getRange(range).format.verticalAlignment = 'center';
}
function header(sheet, range) {
  sheet.getRange(range).format.fill = dark;
  sheet.getRange(range).format.font = {name: font, size: 10, color: '#FFFFFF', bold: true};
  sheet.getRange(range).format.horizontalAlignment = 'center';
  sheet.getRange(range).format.rowHeight = 30;
}
styleBase(summary, 'A1:H24');
summary.getRange('A2').values = [['五组轨迹拟合结果']];
summary.getRange('A2').format.font = {name: font, size: 16, bold: true};
summary.getRange('A4').values = [['三次 B 样条；全部 4,590 个原始采样点参与最终拟合。']];
summary.getRange('A6:H6').values = [['组别','采样点数','三维 RMSE','最大三维误差','留出点 RMSE','平滑容差 ε','每轴系数数','原始轨迹长度']];
header(summary, 'A6:H6');
summary.getRange('A6:H11').format.columnWidth = 18;
summary.getRange('A6:A11').format.columnWidth = 11;
summary.getRange('B6:B11').format.columnWidth = 12;
summary.getRange('C7:F11').setNumberFormat('0.00000000');
summary.getRange('G7:G11').setNumberFormat('0');
summary.getRange('H7:H11').setNumberFormat('0.000000');

const labels = ['点序号','原表行号','参数 u','原始 X','原始 Y','原始 Z','拟合 X','拟合 Y','拟合 Z','残差 dX','残差 dY','残差 dZ','三维误差'];
for (let i = 0; i < payload.groups.length; i++) {
  const group = payload.groups[i], sheet = details[i], n = group.point_rows.length, end = n+1;
  styleBase(sheet, `A1:M${end}`);
  sheet.getRange('A1:M1').values = [labels];
  header(sheet, 'A1:M1');
  sheet.getRange(`A2:I${end}`).values = group.point_rows.map(row=>row.slice(0,9));
  sheet.getRange(`J2:M${end}`).formulas = group.point_rows.map((_, index) => {
    const r=index+2;
    return [`=G${r}-D${r}`,`=H${r}-E${r}`,`=I${r}-F${r}`,`=SQRT(SUMSQ(J${r}:L${r}))`];
  });
  sheet.getRange(`A1:B${end}`).format.columnWidth = 11;
  sheet.getRange(`C1:M${end}`).format.columnWidth = 17;
  sheet.getRange(`C2:I${end}`).setNumberFormat('0.000000');
  sheet.getRange(`J2:M${end}`).setNumberFormat('0.000E+00');
  sheet.getRange(`G2:I${end}`).format.fill = '#F1F7FB';
  sheet.getRange(`J2:M${end}`).format.fill = '#F7F7F7';
  sheet.freezePanes.freezeRows(1);
  sheet.freezePanes.freezeColumns(2);
  const r=i+7, name=sheet.name;
  summary.getRange(`A${r}:H${r}`).values = [[`${group.angle}°`,n,null,null,group.summary.cv_rmse_3d,group.summary.epsilon,group.summary.coefficient_count_per_axis,group.summary.source_polyline_length]];
  summary.getRange(`B${r}:D${r}`).formulas = [[`=COUNTA('${name}'!A2:A${end})`,`=SQRT(SUMSQ('${name}'!M2:M${end})/B${r})`,`=MAX('${name}'!M2:M${end})`]];
}

const notes = [
  '参数定义：u=(点序号−1)/(本组点数−1)，范围 0–1；u 表示采样顺序，不表示时间。',
  '模型形式：r(u)=Σ Cj Bj,3(u)，分别拟合 X、Y、Z；完整节点和系数见 spline_models.json。',
  '拟合顺序：先导出每组全部原始采样点 CSV，再读取这些 CSV 进行拟合。',
  '残差定义：拟合值−原始值；三维误差=SQRT(dX²+dY²+dZ²)。',
  '三维 RMSE=SQRT(全部逐点三维误差平方的平均值)，是对输入采样点的重建误差。',
  '参数选择：5 折交错留出内部采样点，端点始终用于训练；选留出点 RMSE 最小的容差。',
  '留出误差用于选择平滑容差，不是独立测试集结果，不表示外推或仪器测量精度。',
  '原表未注明坐标单位，所有坐标、长度和误差均保留原始单位。',
  '每组 fitted_curve CSV 含 4,001 个模型评估点，用于显示曲线，不属于原始观测点。',
  '源文件：inspection_wire_0_20_50_70_90_takeoff_origin_10cm.xlsx；工作表：巡检导线坐标。',
];
for (let i=0;i<notes.length;i++) summary.getRange(`A${14+i}`).values=[[notes[i]]];
summary.getRange('A14:H23').format.rowHeight = 25;
summary.getRange('A14:H23').format.font = {name:font,size:10,color:'#526170'};

const cvRows=payload.groups.flatMap(g=>g.cv.map(c=>[`${g.angle}°`,c.epsilon,c.cv_rmse_3d,c.validation_points,c.epsilon===g.summary.epsilon?'采用':'']));
styleBase(validation, 'A1:E31');
validation.getRange('A1:E1').values=[['组别','候选容差 ε','留出点三维 RMSE','验证点数','选择结果']];
validation.getRange('A2:E26').values=cvRows;
header(validation,'A1:E1');
validation.getRange('A1:A26').format.columnWidth=12;
validation.getRange('B1:D26').format.columnWidth=23;
validation.getRange('E1:E26').format.columnWidth=14;
validation.getRange('E2:E26').format.horizontalAlignment='center';
validation.getRange('B2:C26').setNumberFormat('0.00000000');
validation.getRange('A28').values=[['每一内部点留出一次；两端点不留出。最终模型用全部原始采样点重新拟合。']];
validation.getRange('A30').values=[['候选容差=相邻点距离中位数×{0.001,0.003,0.01,0.03,0.1}。']];
validation.freezePanes.freezeRows(1);

wb.recalculate();
for(let i=0;i<payload.groups.length;i++) {
  const r=i+7, s=payload.groups[i].summary, values=summary.getRange(`B${r}:D${r}`).values[0];
  if(values[0]!==s.sample_count || Math.abs(values[1]-s.rmse_3d)>1e-10 || Math.abs(values[2]-s.max_error_3d)>1e-10) {
    throw new Error(`Summary calculation mismatch for ${s.angle_deg}: ${JSON.stringify(values)}`);
  }
}
console.log((await wb.inspect({kind:'table',range:'拟合汇总!A6:H11',include:'values,formulas',tableMaxRows:6,tableMaxCols:8,maxChars:2500})).ndjson);
console.log((await wb.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!',options:{useRegex:true,maxResults:30},maxChars:1500})).ndjson);
const previewDir = path.join(output, '_qa');
await fs.mkdir(previewDir,{recursive:true});
for(const [sheetName,range,filename] of [
  ['拟合汇总','A1:H24','summary'],
  ...details.map((s,i)=>[s.name,'A1:M10',`detail_${payload.groups[i].angle}`]),
  ['平滑参数验证','A1:E31','validation'],
]) {
  const blob=await wb.render({sheetName,range,scale:1.5,format:'png'});
  await fs.writeFile(path.join(previewDir,`${filename}.png`),new Uint8Array(await blob.arrayBuffer()));
}
const final=await SpreadsheetFile.exportXlsx(wb);
await final.save(path.join(output,'五组轨迹_全部采样点与拟合结果.xlsx'));
console.log('Exported result workbook with verified summary formulas.');
