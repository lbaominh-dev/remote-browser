import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ScreenshotParamsInput } from '../../../shared/src/index.ts';
import type { ScreenshotResult } from '../ws/client-manager.ts';

export interface ScreenshotCapable {
  screenshot(
    clientId: string,
    params?: ScreenshotParamsInput,
  ): Promise<ScreenshotResult>;
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64) || 'unknown';
}

export async function captureDebugScreenshot(
  clientManager: ScreenshotCapable,
  clientId: string,
  screenshotsDir: string,
  reasonTag: string,
  now: () => number = () => Date.now(),
): Promise<string | null> {
  try {
    const shot = await clientManager.screenshot(clientId, { format: 'png' });
    if (!shot || typeof shot.data !== 'string' || shot.data.length === 0) {
      return null;
    }

    await mkdir(screenshotsDir, { recursive: true });

    const ts = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const fileName = `${sanitizeSegment(clientId)}_${ts}_${sanitizeSegment(reasonTag)}.png`;
    const filePath = path.join(screenshotsDir, fileName);
    const pngBuffer = Buffer.from(shot.data, 'base64');

    await writeFile(filePath, pngBuffer);
    return filePath;
  } catch {
    // Debug screenshot must never obscure the underlying workflow error.
    return null;
  }
}
