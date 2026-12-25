import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export function scratch(chart) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chart-'));
  fs.writeFileSync(path.join(dir, 'chart.svg'), chart);
}
