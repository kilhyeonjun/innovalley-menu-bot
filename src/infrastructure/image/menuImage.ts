import sharp from 'sharp';

// Boundaries in the weekly template, including the date header at row 0.
const rows = { 조식: [1, 4], 점심: [4, 8], 석식: [8, 9], 내일: [1, 9] } as const;
export type Meal = keyof typeof rows;
export type MenuImage = { kind: 'closed' } | { kind: 'original' | 'crop'; file: Buffer };

function lines(size: number, matches: (i: number) => boolean): number[] {
  const result: number[] = [];
  for (let i = 0; i < size; i++) {
    if (!matches(i)) continue;
    const start = i;
    while (i + 1 < size && matches(i + 1)) i++;
    result.push(Math.floor((start + i) / 2));
  }
  return result;
}

export async function cropMenu(file: Buffer, day: number, meal: Meal): Promise<MenuImage> {
  if (day < 1 || day > 5) return { kind: 'closed' };
  const original = { kind: 'original', file } as const;
  try {
    const { data, info: { width, height } } = await sharp(file, { limitInputPixels: 16_000_000 })
      .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const dark = (x: number, y: number) => {
      const p = (y * width + x) * 3;
      return data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114 < 110000;
    };
    // Scan the label column, then the header, where holiday artwork cannot hide grid lines.
    const left = Math.floor(width * 0.08), right = Math.floor(width * 0.11);
    const ys = lines(height, y => {
      let count = 0;
      for (let x = left; x < right; x++) if (dark(x, y)) count++;
      return count > (right - left) * 0.9;
    });
    const end = Math.floor(height * 0.12);
    const rowPositions = [0.08, 0.12, 0.24, 0.28, 0.35, 0.48, 0.60, 0.69, 0.75, 0.90, 0.96];
    // Some templates omit the top of the ramen row. Only the operating-day probe needs it.
    if (ys.length === rowPositions.length - 1 && ys[2] / height > rowPositions[2] + 0.03) {
      ys.splice(2, 0, Math.round(height * rowPositions[2]));
    }
    if (ys.length !== rowPositions.length || ys.some((y, i) =>
      Math.abs(y / height - rowPositions[i]) > 0.03)) return original;
    const xs = lines(width, x => {
      let count = 0;
      for (let y = ys[0]; y < end; y++) if (dark(x, y)) count++;
      return count > (end - ys[0]) * 0.75;
    });
    if (xs.length !== 9 || xs.slice(1, 6).some((x, i) =>
      Math.abs((xs[i + 2] - x) / width - 0.15) > 0.015)) return original;

    // The self-service ramen row is pale green on operating days only.
    const open = (column: number) => {
      let green = 0, total = 0;
      for (let y = ys[2] + 3; y < ys[3] - 3; y++) {
        for (let x = xs[column] + 4; x < xs[column] + 14; x++) {
          const p = (y * width + x) * 3;
          const r = data[p], g = data[p + 1], b = data[p + 2];
          if (r > 215 && g > r + 3 && g > b + 8) green++;
          total++;
        }
      }
      return green > total / 2;
    };
    if (!open(day)) return [1, 2, 3, 4, 5].some(open) ? { kind: 'closed' } : original;

    const [first, last] = rows[meal];
    const label = xs[1] - xs[0], body = xs[day + 1] - xs[day];
    const raw = { width: label + body, height: ys[1] - ys[0] + ys[last] - ys[first], channels: 3 as const };
    const output = Buffer.allocUnsafe(raw.width * raw.height * 3);
    let offset = 0;
    for (const [start, stop] of [[ys[0], ys[1]], [ys[first], ys[last]]]) {
      for (let y = start; y < stop; y++) {
        const row = y * width;
        offset += data.copy(output, offset, (row + xs[0]) * 3, (row + xs[1]) * 3);
        offset += data.copy(output, offset, (row + xs[day]) * 3, (row + xs[day + 1]) * 3);
      }
    }
    return { kind: 'crop', file: await sharp(output, { raw }).resize(raw.width * 2).png().toBuffer() };
  } catch (error) {
    console.warn('[MenuImage] 원본 사용:', error instanceof Error ? error.message : error);
    return original;
  }
}

export async function downloadImage(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) {
    throw new Error(`메뉴 이미지 다운로드 실패: HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}
