export type AnswerWindowDisplayMode = 'auto' | 'primary' | 'secondary';

export interface AnswerDisplay {
  id: number;
  workArea: { x: number; y: number; width: number; height: number };
}

export interface AnswerWindowPlacement {
  displayId: number;
  bounds: { x: number; y: number; width: number; height: number };
}

export function selectAnswerWindowPlacement(
  displays: readonly AnswerDisplay[],
  primaryDisplayId: number,
  mode: AnswerWindowDisplayMode,
): AnswerWindowPlacement {
  const primary = displays.find((display) => display.id === primaryDisplayId) ?? displays[0];
  if (!primary) throw new Error('没有可用的显示器');
  const secondary = displays
    .filter((display) => display.id !== primary.id)
    .sort((a, b) => b.workArea.width * b.workArea.height - a.workArea.width * a.workArea.height)[0];
  const display = mode === 'primary' ? primary : secondary ?? primary;
  const area = display.workArea;
  const width = Math.min(area.width, Math.min(720, Math.max(380, Math.round(area.width * 0.5))));
  const height = Math.min(area.height, Math.min(760, Math.max(400, Math.round(area.height * 0.78))));
  const x = display.id === primary.id
    ? area.x + Math.max(0, area.width - width - Math.min(24, Math.round(area.width * 0.02)))
    : area.x + Math.round((area.width - width) / 2);
  const y = display.id === primary.id
    ? area.y + Math.min(36, Math.max(0, area.height - height))
    : area.y + Math.round((area.height - height) / 2);
  return { displayId: display.id, bounds: { x, y, width, height } };
}
