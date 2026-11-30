import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { ClipId } from '@kerf/model';
import type { KerfServices } from '../../src/main/services';
import { launchKerf } from './helpers';

test('detects jump cuts, previews treatments, and applies them as one undo step', async () => {
  const kerf = await launchKerf({ whisper: false });
  const { page } = kerf;
  const source = join(kerf.workspace, 'talking-head.mp4');
  try {
    // A static room with a speaker who sways side to side, so removing a
    // stretch of the take makes the speaker jump.
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x406080:s=320x180:r=24:d=4,drawgrid=w=40:h=30:t=2:c=white@0.6',
      '-f',
      'lavfi',
      '-i',
      'color=c=0xe0c0a0:s=50x64:r=24:d=4,drawbox=x=10:y=16:w=8:h=8:color=black:t=fill,drawbox=x=32:y=16:w=8:h=8:color=black:t=fill,drawbox=x=14:y=44:w=22:h=5:color=0x602020:t=fill',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=300:sample_rate=48000:duration=4',
      '-filter_complex',
      "[0:v][1:v]overlay=x='135+30*sin(t*2.2)':y=60:shortest=1[video]",
      '-map',
      '[video]',
      '-map',
      '2:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      source,
    ]);
    await page.getByPlaceholder('New project').fill('Talking head');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.evaluate((path) => window.kerf.assets.import([path]), source);
    await expect(
      page.locator('button[title="talking-head.mp4"]'),
    ).toContainText('Ready');
    const asset = await page.evaluate(
      async () => (await window.kerf.assets.list())[0]!,
    );
    await kerf.app.evaluate(async (_, assetId) => {
      const services = (globalThis as { __kerfServices?: KerfServices })
        .__kerfServices!;
      const { clipId } = (await services.tools.call(
        'insertClip',
        { assetId, startFrame: 0 },
        'user',
      )) as { clipId: ClipId };
      const sequence = services.projects.current()!.project.sequence;
      const first = sequence.tracks
        .flatMap((track) => track.clips)
        .find((clip) => clip.id === clipId)!;
      // Keep three short pieces of the take and drop the stretches between.
      services.projects.apply({
        type: 'batch',
        label: 'Rough cut',
        commands: [
          { type: 'clip.update', clipId, patch: { durationFrames: 24 } },
          ...[
            [24, 36],
            [48, 72],
          ].map(([startFrame, sourceInFrame]) => ({
            type: 'clip.insert',
            clip: {
              id: `clp_${String(startFrame).padStart(12, 'a')}`,
              type: 'video',
              trackId: first.trackId,
              assetId,
              startFrame,
              durationFrames: 24,
              sourceInFrame,
            },
          })),
        ],
      });
    }, asset.id);
    const active = () => page.evaluate(() => window.kerf.projects.active());
    const before = (await active())!;

    await page
      .getByRole('button', { name: 'Smooth jump cuts', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Smooth jump cuts' });
    await expect(dialog.getByRole('status')).toHaveText('Found 2 jump cuts.');
    const cuts = dialog.getByRole('list', { name: 'Detected jump cuts' });
    await expect(cuts.getByRole('listitem')).toHaveCount(2);
    const [first, second] = [
      cuts.getByRole('listitem').nth(0),
      cuts.getByRole('listitem').nth(1),
    ];
    await expect(first.getByRole('img')).toHaveAttribute(
      'aria-label',
      /Preview of Zoom in/,
    );
    // Two zooms in a row alternate, so the second steps back out.
    await expect(second.getByRole('img')).toHaveAttribute(
      'aria-label',
      /Preview of Zoom back out/,
    );
    await first.getByLabel(/Treatment at/).selectOption('morph');
    await expect(first.getByRole('img')).toHaveAttribute(
      'aria-label',
      /Preview of Morph/,
    );
    await expect(second.getByRole('img')).toHaveAttribute(
      'aria-label',
      /Preview of Zoom in/,
    );
    await first.getByRole('button', { name: 'Original' }).click();
    await expect(first.getByRole('img')).toHaveAttribute(
      'aria-label',
      /original cut/,
    );
    // Nothing is edited during review.
    expect((await active())!.project.sequence).toEqual(before.project.sequence);

    await dialog.getByRole('button', { name: 'Apply to 2 cuts' }).click();
    await expect(dialog.getByRole('status')).toContainText(
      'Smoothed 2 jump cuts',
    );
    const after = (await active())!;
    const tracks = [...after.project.sequence.tracks].sort(
      (a, b) => a.order - b.order,
    );
    expect(tracks.map((track) => track.name)).toContain('Jump cut blends');
    const blendIndex = tracks.findIndex(
      (track) => track.name === 'Jump cut blends',
    );
    expect(tracks[blendIndex - 1]!.clips.some((c) => c.type === 'video')).toBe(
      true,
    );
    const still = tracks[blendIndex]!.clips[0]!;
    expect(still).toMatchObject({
      type: 'image',
      startFrame: 24,
      durationFrames: 6,
      label: 'Morph blend',
    });
    expect(
      after.assets.some(
        (item) =>
          item.kind === 'image' &&
          'assetId' in still &&
          item.id === still.assetId,
      ),
    ).toBe(true);
    const zoomed = after.project.sequence.tracks
      .flatMap((track) => track.clips)
      .find((clip) => clip.type === 'video' && clip.startFrame === 48)!;
    expect(zoomed.transform.scale).toBeCloseTo(1.12, 5);
    await dialog.getByRole('button', { name: 'Done' }).click();

    await page.evaluate(() => window.kerf.edits.undo());
    expect((await active())!.project.sequence).toEqual(before.project.sequence);
  } finally {
    await kerf.close();
  }
});
