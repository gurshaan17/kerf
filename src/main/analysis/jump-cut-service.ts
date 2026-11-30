import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyCommand,
  classifyJumpCut,
  findJumpCutCandidates,
  jumpCutCommand,
  measureJumpCut,
} from '@kerf/engine';
import type {
  JumpCutCandidate,
  JumpCutMeasure,
  JumpCutTreatment,
  JumpCutVerdict,
} from '@kerf/engine';
import type { Asset } from '@kerf/model';
import { framesToSeconds, fpsToNumber, newId } from '@kerf/model';
import type {
  JumpCutApply,
  JumpCutDetect,
  JumpCutReview,
  JumpCutReviewItem,
} from '../../shared/jump-cuts';
import type { ProjectRepository, ProjectService } from '../projects';
import type { MediaImportService } from '../media/import';
import { findExecutable, runProcess } from '../media/ffmpeg';

const WIDTH = 96;
const HEIGHT = 54;
const THUMB_WIDTH = 320;
const MAX_CUTS = 120;
const CONCURRENCY = 3;
const REVIEW_TTL = 15 * 60_000;

interface MeasuredCut {
  readonly candidate: JumpCutCandidate;
  readonly measure: JumpCutMeasure;
  readonly verdict: JumpCutVerdict;
}

interface Review {
  readonly controller: AbortController;
  readonly expiresAt: number;
  fingerprint?: string;
  cuts?: ReadonlyMap<string, MeasuredCut>;
  applying?: boolean;
}

/** Seconds of a source frame, nudged back so ffmpeg returns that frame. */
function frameSeconds(frame: number, fps: number) {
  return Math.max(0, frame / fps - 0.0005);
}

/**
 * Detects jump cuts on the open timeline and applies reviewed treatments.
 * Detection is local: two small frames per cut are decoded with ffmpeg and
 * compared in process. Nothing edits the timeline until `apply`.
 */
export class JumpCutService {
  private readonly reviews = new Map<string, Review>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly options: {
      readonly projects: ProjectService;
      readonly repository: ProjectRepository;
      readonly imports: Pick<MediaImportService, 'importFiles'>;
      readonly ffmpeg?: string;
    },
  ) {
    this.unsubscribe = options.projects.subscribe((event) => {
      if (event.type === 'project.closed' || event.type === 'project.opened')
        this.clear();
    });
  }

  private ffmpeg() {
    return this.options.ffmpeg ?? findExecutable('ffmpeg');
  }

  private current() {
    const snapshot = this.options.projects.current();
    if (!snapshot) throw new Error('Open a project to smooth jump cuts.');
    const sequence = snapshot.project.sequence;
    const assets = new Map(snapshot.assets.map((asset) => [asset.id, asset]));
    const candidates = findJumpCutCandidates(sequence, {
      shotStartsSeconds: (assetId) => {
        const rate =
          assets.get(assetId as Asset['id'])?.frameRate ?? sequence.frameRate;
        return snapshot.scenes
          .filter((scene) => scene.assetId === assetId)
          .map((scene) => framesToSeconds(scene.startFrame, rate));
      },
    }).filter((candidate) => {
      const asset = assets.get(candidate.assetId as Asset['id']);
      return (
        asset?.hasVideo &&
        asset.status === 'ready' &&
        sequence.reference?.sourceAssetId !== asset.id
      );
    });
    const used = [...new Set(candidates.map((cut) => cut.assetId))].map(
      (id) => assets.get(id as Asset['id'])!,
    );
    const files = used.map((asset) => {
      const stat = statSync(asset.sourcePath, { throwIfNoEntry: false });
      if (
        !stat ||
        stat.size !== asset.fileSize ||
        Math.abs(stat.mtimeMs - asset.mtimeMs) > 1
      )
        throw new Error(
          `The video "${asset.name}" changed. Refresh or relink it first.`,
        );
      return [asset.id, asset.sourcePath, stat.size, stat.mtimeMs];
    });
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([snapshot.project.id, sequence, files]))
      .digest('hex');
    return { snapshot, sequence, assets, candidates, fingerprint };
  }

  private async frames(
    asset: Asset,
    seconds: number,
    work: string,
    name: string,
    signal: AbortSignal,
  ) {
    const raw = join(work, `${name}.gray`);
    const jpeg = join(work, `${name}.jpg`);
    await runProcess(
      this.ffmpeg(),
      [
        '-hide_banner',
        '-nostdin',
        '-loglevel',
        'error',
        '-ss',
        seconds.toFixed(4),
        '-i',
        asset.sourcePath,
        '-frames:v',
        '1',
        '-an',
        '-filter_complex',
        `[0:v:0]split=2[a][b];[a]scale=${WIDTH}:${HEIGHT}:flags=area,format=gray[g];[b]scale=${THUMB_WIDTH}:-2[t]`,
        '-map',
        '[g]',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'gray',
        raw,
        '-map',
        '[t]',
        '-frames:v',
        '1',
        '-q:v',
        '4',
        jpeg,
      ],
      { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) },
    );
    const [pixels, image] = await Promise.all([readFile(raw), readFile(jpeg)]);
    if (pixels.length !== WIDTH * HEIGHT)
      throw new Error('Could not read a frame at a cut.');
    return {
      frame: { width: WIDTH, height: HEIGHT, pixels: new Uint8Array(pixels) },
      image: `data:image/jpeg;base64,${image.toString('base64')}`,
    };
  }

  async detect(input: JumpCutDetect): Promise<JumpCutReview> {
    for (const [id, review] of this.reviews)
      if (review.expiresAt <= Date.now()) this.cancel(id);
    if (this.reviews.has(input.reviewId) || this.reviews.size >= 4)
      throw new Error('Close the open jump-cut review first.');
    const review: Review = {
      controller: new AbortController(),
      expiresAt: Date.now() + REVIEW_TTL,
    };
    this.reviews.set(input.reviewId, review);
    let work: string | undefined;
    try {
      const current = this.current();
      const fps = fpsToNumber(current.sequence.frameRate);
      const signal = review.controller.signal;
      work = await mkdtemp(join(tmpdir(), 'kerf-jump-cuts-'));
      const queue = current.candidates.slice(0, MAX_CUTS);
      const items: JumpCutReviewItem[] = [];
      const measured = new Map<string, MeasuredCut>();
      let next = 0;
      const worker = async () => {
        while (next < queue.length) {
          const index = next;
          next += 1;
          const candidate = queue[index]!;
          const asset = current.assets.get(candidate.assetId as Asset['id'])!;
          const [before, after] = await Promise.all([
            this.frames(
              asset,
              frameSeconds(candidate.outgoingSourceFrame, fps),
              work!,
              `${index}-a`,
              signal,
            ),
            this.frames(
              asset,
              frameSeconds(candidate.incomingSourceFrame, fps),
              work!,
              `${index}-b`,
              signal,
            ),
          ]);
          signal.throwIfAborted();
          const measure = measureJumpCut(before.frame, after.frame);
          const verdict = classifyJumpCut(measure);
          measured.set(candidate.id, { candidate, measure, verdict });
          items[index] = {
            id: candidate.id,
            trackId: candidate.trackId,
            outgoingClipId: candidate.outgoingClipId,
            incomingClipId: candidate.incomingClipId,
            cutFrame: candidate.cutFrame,
            sourceGapFrames: candidate.sourceGapFrames,
            verdict,
            alignedSimilarity: measure.alignedSimilarity,
            cutSimilarity: measure.cutSimilarity,
            shift: measure.shift,
            scale: measure.scale,
            focus: measure.focus,
            outgoingImage: before.image,
            incomingImage: after.image,
          };
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker),
      );
      if (this.current().fingerprint !== current.fingerprint)
        throw new Error('The timeline changed during detection. Try again.');
      review.fingerprint = current.fingerprint;
      review.cuts = measured;
      return {
        reviewId: input.reviewId,
        frameRate: fps,
        width: current.sequence.width,
        height: current.sequence.height,
        cuts: items,
        skipped: current.candidates.length - queue.length,
      };
    } catch (cause) {
      this.cancel(input.reviewId);
      throw cause;
    } finally {
      if (work) await rm(work, { recursive: true, force: true });
    }
  }

  private async still(
    asset: Asset,
    sourceFrame: number,
    fps: number,
    folder: string,
    signal: AbortSignal,
  ) {
    const directory = join(folder, 'generated', 'jump-cuts');
    mkdirSync(directory, { recursive: true });
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          asset.id,
          asset.contentHash,
          asset.fileSize,
          asset.mtimeMs,
          sourceFrame,
          fps,
        ]),
      )
      .digest('hex')
      .slice(0, 16);
    const path = join(directory, `still-${key}.png`);
    if (!existsSync(path))
      await runProcess(
        this.ffmpeg(),
        [
          '-hide_banner',
          '-nostdin',
          '-loglevel',
          'error',
          '-y',
          '-ss',
          frameSeconds(sourceFrame, fps).toFixed(4),
          '-i',
          asset.sourcePath,
          '-map',
          '0:v:0',
          '-frames:v',
          '1',
          '-an',
          path,
        ],
        { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
      );
    if (!existsSync(path)) throw new Error('Could not save the blend frame.');
    return path;
  }

  async apply(input: JumpCutApply): Promise<{ applied: number }> {
    const review = this.reviews.get(input.reviewId);
    if (!review?.cuts || !review.fingerprint || review.expiresAt <= Date.now())
      throw new Error('Detect jump cuts again before applying.');
    if (review.applying) throw new Error('Jump cuts are already applying.');
    review.applying = true;
    try {
      const current = this.current();
      if (current.fingerprint !== review.fingerprint)
        throw new Error(
          'The timeline or source changed. Detect jump cuts again.',
        );
      const ids = new Set(input.treatments.map((item) => item.cutId));
      if (ids.size !== input.treatments.length)
        throw new Error('Each cut can be treated once.');
      const fps = fpsToNumber(current.sequence.frameRate);
      const sourceSize = (assetId: string) => {
        const asset = current.assets.get(assetId as Asset['id']);
        return asset?.width && asset.height
          ? { width: asset.width, height: asset.height }
          : undefined;
      };
      const chosen = input.treatments
        .map((item) => {
          const cut = review.cuts!.get(item.cutId);
          if (!cut) throw new Error('Choose only cuts from this review.');
          return { item, cut };
        })
        .sort((a, b) => a.cut.candidate.cutFrame - b.cut.candidate.cutFrame);
      const treatment = (
        { item, cut }: (typeof chosen)[number],
        stillAssetId?: string,
      ): JumpCutTreatment => ({
        outgoingClipId: cut.candidate.outgoingClipId,
        incomingClipId: cut.candidate.incomingClipId,
        kind: item.kind,
        zoom: item.zoom,
        durationFrames: item.durationFrames,
        focus: cut.measure.focus,
        shift: cut.measure.shift,
        scale: cut.measure.scale,
        stillAssetId,
      });
      // Validate the whole edit before any still is written or imported.
      const placeholder = newId('asset');
      applyCommand(
        current.sequence,
        jumpCutCommand(
          current.sequence,
          chosen.map((entry) => treatment(entry, placeholder)),
          { sourceSize },
        ),
      );
      const projectId = current.snapshot.project.id;
      const folder = this.options.repository.folderFor(projectId);
      if (!folder) throw new Error('The project folder is unavailable.');
      const stills = new Map<string, string>();
      for (const entry of chosen) {
        if (entry.item.kind === 'zoom') continue;
        const asset = current.assets.get(
          entry.cut.candidate.assetId as Asset['id'],
        )!;
        stills.set(
          entry.item.cutId,
          await this.still(
            asset,
            entry.cut.candidate.outgoingSourceFrame,
            fps,
            folder,
            review.controller.signal,
          ),
        );
      }
      const paths = [...new Set(stills.values())];
      const imported = paths.length
        ? await this.options.imports.importFiles(projectId, paths)
        : [];
      const assetByPath = new Map(
        imported.map((asset) => [asset.sourcePath, asset.id]),
      );
      const latest = this.current();
      if (latest.fingerprint !== review.fingerprint)
        throw new Error(
          'The timeline or source changed. Detect jump cuts again.',
        );
      const command = jumpCutCommand(
        latest.sequence,
        chosen.map((entry) => {
          const path = stills.get(entry.item.cutId);
          return treatment(entry, path ? assetByPath.get(path) : undefined);
        }),
        { sourceSize },
      );
      this.options.projects.apply(command, {
        actor: 'user',
        label: 'Smooth jump cuts',
      });
      this.cancel(input.reviewId);
      return { applied: chosen.length };
    } finally {
      review.applying = false;
    }
  }

  cancel(id: string) {
    this.reviews.get(id)?.controller.abort();
    this.reviews.delete(id);
  }

  private clear() {
    for (const id of this.reviews.keys()) this.cancel(id);
  }

  dispose() {
    this.unsubscribe();
    this.clear();
  }
}
