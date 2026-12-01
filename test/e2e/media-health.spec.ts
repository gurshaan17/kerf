import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { launchKerf } from './helpers';

test('flags media problems on import, fixes the file and restores the original', async () => {
  const kerf = await launchKerf({ whisper: false });
  const { page } = kerf;
  const source = join(kerf.workspace, 'phone.mp4');
  try {
    // Letterboxed, dropped frames, and sound in the left channel only.
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30,pad=320:240:0:30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-filter_complex',
      "[0:v]select='not(eq(mod(n\\,5)\\,2))*not(eq(mod(n\\,7)\\,3))'[v];[1:a]pan=stereo|c0=c0|c1=0*c0[a]",
      '-map',
      '[v]',
      '-map',
      '[a]',
      '-t',
      '3',
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      source,
    ]);

    await page.getByPlaceholder('New project').fill('Media health');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.evaluate((path) => window.kerf.assets.import([path]), source);

    const card = page.locator('button[title="phone.mp4"]');
    await expect(card).toContainText('Ready');
    await expect(card.getByTestId('media-health-badge')).toHaveAttribute(
      'aria-label',
      '3 media warnings',
      { timeout: 30_000 },
    );

    await card.click();
    const health = page.getByRole('region', { name: 'Media health' });
    const issues = health.getByTestId('media-health-issues').locator('li');
    await expect(issues).toHaveCount(3);
    await expect(health).toContainText('Black bars above and below');
    await expect(health).toContainText('only in the left channel');
    await expect(health).toContainText('frame rate changes');
    await expect(health.getByLabel('Crop black bars')).toBeChecked();

    await health.getByRole('button', { name: 'Fix file' }).click();
    await expect(health).toContainText('Fixed copy of phone.mp4', {
      timeout: 60_000,
    });
    await expect(health).toContainText('No problems found', {
      timeout: 60_000,
    });
    await expect(card.getByTestId('media-health-badge')).toHaveCount(0);

    const fixed = await page.evaluate(
      async () => (await window.kerf.assets.list())[0]!,
    );
    expect(fixed.originalSourcePath).toBe(source);
    expect(fixed.sourcePath).not.toBe(source);
    expect(fixed.height).toBe(180);

    await health.getByRole('button', { name: 'Restore original' }).click();
    await expect(card.getByTestId('media-health-badge')).toHaveAttribute(
      'aria-label',
      '3 media warnings',
      { timeout: 60_000 },
    );
    const restored = await page.evaluate(
      async () => (await window.kerf.assets.list())[0]!,
    );
    expect(restored.sourcePath).toBe(source);
    expect(restored.originalSourcePath).toBeNull();
  } finally {
    await kerf.close();
  }
});
