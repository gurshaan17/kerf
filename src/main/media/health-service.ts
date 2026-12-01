import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Asset, MediaHealth } from '@kerf/model';
import { assetSchema, EMPTY_MEDIA_HEALTH } from '@kerf/model';
import type { JobContext, JobQueue } from '../jobs';
import type { ProjectRepository } from '../projects';
import type { JobSummary, MediaFixRequest } from '../../shared/contracts';
import { MediaProcessError, probeMedia } from './ffmpeg';
import {
  assessMediaHealth,
  fixFrameRate,
  fixedFileExtension,
  measureMediaHealth,
  writeFixedFile,
} from './health';
import type { HealthMeasurements } from './health';
import type { MediaHealthPayload, MediaImportService } from './import';
import { MEDIA_HEALTH_JOB } from './import';

export const MEDIA_FIX_JOB = 'media.fix';

interface MediaFixPayload {
  readonly assetId: string;
  readonly contentHash: string | null;
  readonly cropBars: boolean;
}

export interface MediaHealthServiceOptions {
  readonly repository: ProjectRepository;
  readonly jobs: JobQueue;
  readonly imports: MediaImportService;
  readonly onAssetsChanged?: (projectId: string) => void;
  readonly now?: () => number;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
}

function isCancelled(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof Error && error.name === 'AbortError') ||
    (error instanceof MediaProcessError && error.code === 'cancelled')
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function payloadObject(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === 'object') {
    return payload as Record<string, unknown>;
  }
  throw new Error('The media job has no asset identifier.');
}

/**
 * Checks imported media for problems that are cheap to miss and costly to find
 * at export time, and re-encodes a file into an editing-friendly copy on
 * request. The fixed copy replaces the asset's source in place, so clips keep
 * pointing at it, and the original path is kept to restore later.
 */
export class MediaHealthService {
  private readonly repository: ProjectRepository;
  private readonly jobs: JobQueue;
  private readonly imports: MediaImportService;
  private readonly onAssetsChanged?: (projectId: string) => void;
  private readonly now: () => number;
  private readonly ffmpegPath?: string;
  private readonly ffprobePath?: string;

  constructor(options: MediaHealthServiceOptions) {
    this.repository = options.repository;
    this.jobs = options.jobs;
    this.imports = options.imports;
    this.onAssetsChanged = options.onAssetsChanged;
    this.now = options.now ?? Date.now;
    this.ffmpegPath = options.ffmpegPath;
    this.ffprobePath = options.ffprobePath;
    this.jobs.registerHandler(MEDIA_HEALTH_JOB, (payload, context) =>
      this.check(payload, context),
    );
    this.jobs.registerHandler(MEDIA_FIX_JOB, (payload, context) =>
      this.fix(payload, context),
    );
    this.jobs.subscribe((job) => this.handleJobChange(job));
  }

  /** Queues a health check for a ready audio or video asset. */
  queueCheck(assetId: string): JobSummary {
    const asset = this.requireReady(assetId);
    if (asset.kind === 'image') {
      throw new Error('Images do not need a health check.');
    }
    this.save(asset, { ...EMPTY_MEDIA_HEALTH, status: 'checking' });
    return this.jobs.enqueue({
      projectId: asset.projectId,
      kind: MEDIA_HEALTH_JOB,
      payload: {
        assetId: asset.id,
        contentHash: asset.contentHash,
      } satisfies MediaHealthPayload,
    });
  }

  /** Queues a re-encode of the asset's source into a fixed copy. */
  queueFix(request: MediaFixRequest): JobSummary {
    const asset = this.requireReady(request.assetId);
    if (asset.kind !== 'video' && asset.kind !== 'audio') {
      throw new Error('Only video and audio files can be fixed.');
    }
    const pending = this.jobs
      .list(asset.projectId)
      .some(
        (job) =>
          job.kind === MEDIA_FIX_JOB &&
          job.targetId === asset.id &&
          (job.status === 'queued' || job.status === 'running'),
      );
    if (pending) {
      throw new Error(`${asset.name} is already being fixed.`);
    }
    return this.jobs.enqueue({
      projectId: asset.projectId,
      kind: MEDIA_FIX_JOB,
      payload: {
        assetId: asset.id,
        contentHash: asset.contentHash,
        cropBars: request.cropBars === true && asset.health.crop !== null,
      } satisfies MediaFixPayload,
    });
  }

  /** Points the asset back at the file it was fixed from. */
  async restoreOriginal(assetId: string): Promise<Asset> {
    const asset = this.repository.findAsset(assetId);
    if (!asset) {
      throw new Error('The asset was not found.');
    }
    if (!asset.originalSourcePath) {
      throw new Error(`${asset.name} has no original file to restore.`);
    }
    return this.imports.relink(asset.id, asset.originalSourcePath, {
      originalSourcePath: null,
    });
  }

  private requireReady(assetId: string): Asset {
    const asset = this.repository.findAsset(assetId);
    if (!asset) {
      throw new Error('The asset was not found.');
    }
    if (asset.status !== 'ready') {
      throw new Error(`${asset.name} is not ready yet.`);
    }
    return asset;
  }

  private current(payload: unknown): Asset | null {
    const fields = payloadObject(payload);
    if (typeof fields.assetId !== 'string') {
      throw new Error('The media job has no asset identifier.');
    }
    const asset = this.repository.findAsset(fields.assetId);
    if (
      !asset ||
      asset.status !== 'ready' ||
      (fields.contentHash ?? null) !== asset.contentHash
    ) {
      // The source was replaced or removed after the job was queued; the
      // newer ingest queues its own check.
      return null;
    }
    return asset;
  }

  private async measure(
    asset: Asset,
    context: JobContext,
    from: number,
    to: number,
  ): Promise<{
    readonly probe: Awaited<ReturnType<typeof probeMedia>>;
    readonly measured: HealthMeasurements;
  }> {
    const probe = await probeMedia(asset.sourcePath, {
      ffprobePath: this.ffprobePath,
      signal: context.signal,
    });
    const measured = await measureMediaHealth(asset.sourcePath, {
      ffmpegPath: this.ffmpegPath,
      signal: context.signal,
      video: asset.kind === 'video' && probe.hasVideo,
      audio: probe.hasAudio,
      durationSeconds: probe.durationSeconds || asset.durationSeconds,
      onProgress: (progress) =>
        context.update(from + progress * (to - from), 'checking'),
    });
    return { probe, measured };
  }

  private async check(payload: unknown, context: JobContext): Promise<void> {
    const asset = this.current(payload);
    if (!asset) {
      return;
    }
    context.update(0.02, 'checking');
    try {
      const { probe, measured } = await this.measure(
        asset,
        context,
        0.05,
        0.95,
      );
      const latest = this.current(payload);
      if (!latest) {
        return;
      }
      const assessment = assessMediaHealth(
        {
          kind: latest.kind,
          width: latest.width,
          height: latest.height,
          durationSeconds: latest.durationSeconds,
          hasVideo: probe.hasVideo,
          hasAudio: probe.hasAudio,
          streams: probe.streams,
          formatName: probe.formatName,
          formatDurationSeconds: probe.formatDurationSeconds,
        },
        measured,
      );
      const oneSided = assessment.issues.find(
        (issue) => issue.code === 'one-sided-audio',
      );
      const soundChannel =
        oneSided && measured.channelRmsDb.length === 2
          ? measured.channelRmsDb[0]! > measured.channelRmsDb[1]!
            ? 0
            : 1
          : null;
      const patch: Partial<Asset> = {};
      // A file without a duration index probes as zero length; the decode pass
      // knows how long it really is.
      if (
        latest.durationSeconds <= 0 &&
        latest.kind !== 'image' &&
        (measured.decodedSeconds ?? 0) > 0
      ) {
        patch.durationSeconds = measured.decodedSeconds!;
      }
      this.save(
        latest,
        {
          status: 'checked',
          checkedAt: this.now(),
          issues: assessment.issues,
          crop: assessment.crop,
          soundChannel,
          error: null,
        },
        patch,
      );
      context.update(1, 'done');
    } catch (error) {
      const latest = this.repository.findAsset(asset.id);
      if (isCancelled(error, context.signal)) {
        if (latest) {
          this.save(latest, { ...EMPTY_MEDIA_HEALTH });
        }
        throw error;
      }
      if (latest) {
        this.save(latest, {
          ...EMPTY_MEDIA_HEALTH,
          status: 'failed',
          error: errorText(error),
        });
      }
      throw error;
    }
  }

  private async fix(payload: unknown, context: JobContext): Promise<unknown> {
    const fields = payloadObject(payload);
    const asset = this.current(payload);
    if (!asset) {
      throw new Error(
        'The source changed after the fix was queued. Check it and try again.',
      );
    }
    const folder = this.repository.folderFor(asset.projectId);
    if (!folder) {
      throw new Error('The project folder was not found.');
    }

    context.update(0.01, 'probe');
    const probe = await probeMedia(asset.sourcePath, {
      ffprobePath: this.ffprobePath,
      signal: context.signal,
    });
    const video = asset.kind === 'video' && probe.hasVideo;
    const audio = probe.hasAudio;
    if (!video && !audio) {
      throw new Error(`${asset.name} has no audio or video to fix.`);
    }
    const crop = fields.cropBars === true && video ? asset.health.crop : null;
    const outputPath = join(
      folder,
      'assets',
      'fixed',
      `${asset.id}-${this.now()}.${fixedFileExtension({ video })}`,
    );
    const duration = probe.durationSeconds || asset.durationSeconds;

    try {
      await writeFixedFile(asset.sourcePath, outputPath, {
        ffmpegPath: this.ffmpegPath,
        signal: context.signal,
        video,
        audio,
        frameRate: fixFrameRate(probe.videoRates),
        crop,
        monoFromChannel: audio ? asset.health.soundChannel : null,
        durationSeconds: duration,
        onProgress: (progress) =>
          context.update(0.03 + progress * 0.92, 'encoding'),
      });
    } catch (error) {
      rmSync(outputPath, { force: true });
      throw error;
    }

    const latest = this.current(payload);
    if (!latest) {
      rmSync(outputPath, { force: true });
      throw new Error(
        'The source changed while it was being fixed. Check it and try again.',
      );
    }
    context.update(0.97, 'relinking');
    await this.imports.relink(latest.id, outputPath, {
      originalSourcePath: latest.originalSourcePath ?? latest.sourcePath,
    });
    context.update(1, 'done');
    return { assetId: latest.id, path: outputPath };
  }

  private handleJobChange(job: JobSummary): void {
    if (
      job.kind !== MEDIA_HEALTH_JOB ||
      job.status !== 'cancelled' ||
      !job.targetId
    ) {
      return;
    }
    const asset = this.repository.findAsset(job.targetId);
    if (asset && asset.health.status === 'checking') {
      this.save(asset, { ...EMPTY_MEDIA_HEALTH });
    }
  }

  private save(
    asset: Asset,
    health: MediaHealth,
    patch: Partial<Asset> = {},
  ): Asset {
    const next = assetSchema.parse({
      ...asset,
      ...patch,
      health,
      updatedAt: this.now(),
    });
    this.repository.saveAsset(next);
    this.onAssetsChanged?.(next.projectId);
    return next;
  }
}
