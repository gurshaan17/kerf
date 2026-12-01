import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Asset } from '@kerf/model';
import { openDatabase } from '../db';
import type { DatabaseHandle } from '../db';
import { JobQueue } from '../jobs';
import { ProjectRepository } from '../projects';
import { findMediaTools, probeMedia, runProcess } from './ffmpeg';
import type { MediaToolPaths } from './ffmpeg';
import { MediaHealthService } from './health-service';
import { MediaImportService } from './import';

let tools: MediaToolPaths | null = null;
try {
  tools = findMediaTools();
} catch {
  tools = null;
}
const integration = tools ? it : it.skip;

interface Context {
  readonly root: string;
  readonly database: DatabaseHandle;
  readonly queue: JobQueue;
  readonly repository: ProjectRepository;
  readonly imports: MediaImportService;
  readonly health: MediaHealthService;
  readonly projectId: string;
}

const contexts: Context[] = [];

afterEach(() => {
  for (const context of contexts.splice(0)) {
    context.queue.stop();
    context.database.close();
    rmSync(context.root, { recursive: true, force: true });
  }
});

function makeContext(): Context {
  const root = mkdtempSync(join(tmpdir(), 'kerf-health-service-'));
  const database = openDatabase({ filename: join(root, 'kerf.db') });
  let now = 1_000;
  const clock = () => ++now;
  const repository = new ProjectRepository({
    database: database.connection,
    projectsRoot: join(root, 'projects'),
    now: clock,
  });
  const queue = new JobQueue({ database: database.connection, now: clock });
  const imports = new MediaImportService({
    repository,
    jobs: queue,
    now: clock,
    checkHealth: true,
    ffmpegPath: tools?.ffmpeg,
    ffprobePath: tools?.ffprobe,
  });
  const health = new MediaHealthService({
    repository,
    jobs: queue,
    imports,
    now: clock,
    ffmpegPath: tools?.ffmpeg,
    ffprobePath: tools?.ffprobe,
  });
  queue.start();
  const projectId = repository.create({ name: 'Health', now: clock() }).project
    .id;
  const context = {
    root,
    database,
    queue,
    repository,
    imports,
    health,
    projectId,
  };
  contexts.push(context);
  return context;
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for media jobs.');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function settled(context: Context): boolean {
  return context.queue
    .list(context.projectId)
    .every((job) => job.status !== 'queued' && job.status !== 'running');
}

function checked(context: Context, id: string): Asset | null {
  const asset = context.repository.findAsset(id);
  return asset?.status === 'ready' && asset.health.status === 'checked'
    ? asset
    : null;
}

describe('MediaHealthService', () => {
  integration(
    'checks on import, fixes the file in place and restores the original',
    async () => {
      const context = makeContext();
      const source = join(context.root, 'phone.mp4');
      await runProcess(tools!.ffmpeg, [
        '-hide_banner',
        '-loglevel',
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

      const [imported] = await context.imports.importFiles(context.projectId, [
        source,
      ]);
      await waitFor(() => checked(context, imported!.id) !== null);
      const before = checked(context, imported!.id)!;
      expect(before.health.issues.map((issue) => issue.code).sort()).toEqual(
        ['letterbox', 'one-sided-audio', 'variable-frame-rate'].sort(),
      );
      expect(before.health.crop).toMatchObject({ width: 320, height: 180 });
      expect(before.health.soundChannel).toBe(0);

      context.health.queueFix({ assetId: imported!.id, cropBars: true });
      expect(() => context.health.queueFix({ assetId: imported!.id })).toThrow(
        /already being fixed/,
      );
      await waitFor(
        () =>
          context.repository.findAsset(imported!.id)?.originalSourcePath ===
            source &&
          checked(context, imported!.id) !== null &&
          settled(context),
      );
      const fixed = checked(context, imported!.id)!;
      expect(fixed.id).toBe(imported!.id);
      expect(fixed.sourcePath).not.toBe(source);
      expect(fixed.sourcePath).toContain(join('assets', 'fixed'));
      expect(fixed.health.issues).toEqual([]);
      expect(fixed.width).toBe(320);
      expect(fixed.height).toBe(180);
      expect(
        Math.abs(fixed.durationSeconds - before.durationSeconds),
      ).toBeLessThanOrEqual(2 / 30);
      expect(fixed.frameRate).toEqual({ numerator: 30, denominator: 1 });
      expect(existsSync(source)).toBe(true);
      const probe = await probeMedia(fixed.sourcePath, {
        ffprobePath: tools!.ffprobe,
      });
      expect(
        probe.streams.find((stream) => stream.kind === 'video')?.codec,
      ).toBe('h264');

      await context.health.restoreOriginal(imported!.id);
      await waitFor(
        () =>
          context.repository.findAsset(imported!.id)?.sourcePath === source &&
          checked(context, imported!.id) !== null &&
          settled(context),
      );
      const restored = context.repository.findAsset(imported!.id)!;
      expect(restored.originalSourcePath).toBeNull();
      expect(restored.health.issues.length).toBeGreaterThan(0);
    },
    90_000,
  );

  integration(
    'skips a check queued for a source that was replaced',
    async () => {
      const context = makeContext();
      const first = join(context.root, 'a.wav');
      await runProcess(tools!.ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=mono',
        '-t',
        '1',
        first,
      ]);
      const [asset] = await context.imports.importFiles(context.projectId, [
        first,
      ]);
      await waitFor(() => checked(context, asset!.id) !== null);
      expect(
        checked(context, asset!.id)!.health.issues.map((issue) => issue.code),
      ).toEqual(['silent-audio']);

      const queued = context.health.queueCheck(asset!.id);
      expect(context.repository.findAsset(asset!.id)?.health.status).toBe(
        'checking',
      );
      await waitFor(() => settled(context));
      expect(context.queue.get(queued.id)?.status).toBe('succeeded');
    },
    30_000,
  );

  it('refuses to fix images or assets that are not ready', () => {
    const context = makeContext();
    expect(() => context.health.queueFix({ assetId: 'asset_missing' })).toThrow(
      /not found/,
    );
  });
});
