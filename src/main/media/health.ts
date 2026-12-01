import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  Asset,
  FrameRate,
  MediaCrop,
  MediaHealthIssue,
  MediaStream,
} from '@kerf/model';
import {
  findExecutable,
  MediaProcessError,
  runFfmpeg,
  runProcess,
} from './ffmpeg';

/**
 * Codecs Chromium decodes. Kerf plays and exports from the source file in the
 * renderer, so anything outside these sets will not show up there.
 */
export const PLAYABLE_VIDEO_CODECS: ReadonlySet<string> = new Set([
  'h264',
  'hevc',
  'vp8',
  'vp9',
  'av1',
]);

export const PLAYABLE_AUDIO_CODECS: ReadonlySet<string> = new Set([
  'aac',
  'mp3',
  'opus',
  'vorbis',
  'flac',
  'pcm_u8',
  'pcm_s16le',
  'pcm_s24le',
  'pcm_s32le',
  'pcm_f32le',
]);

const UNPLAYABLE_CONTAINERS = ['avi'];

/** Thresholds for the checks. Kept together so tests and docs agree. */
export const HEALTH_THRESHOLDS = {
  /** Share of the clip that must be black or frozen to flag the whole clip. */
  wholeClipRatio: 0.9,
  /** Black stretches shorter than this in total are normal fades. */
  blackSeconds: 2,
  /** Peak below this is silence. */
  silentPeakDb: -60,
  /** Average loudness below this is near-silent. */
  quietRmsDb: -45,
  /** Gap between channels that makes stereo one-sided. */
  oneSidedGapDb: 30,
  /** The picture must lose at least this share to bars before we flag it. */
  barRatio: 0.05,
  /** Ignore bars thinner than this many pixels in total. */
  barPixels: 8,
  /** Share of frames whose spacing changed. */
  vfrRatio: 0.02,
  /** Spread of frame spacing relative to its average; rules out rounding. */
  vfrSpread: 0.1,
} as const;

export interface HealthMeasurements {
  /** Seconds decoded, from the progress output. */
  readonly decodedSeconds: number | null;
  readonly blackSeconds: number;
  readonly frozenSeconds: number;
  readonly crop: MediaCrop | null;
  readonly vfr: {
    readonly ratio: number;
    readonly minDelta: number;
    readonly maxDelta: number;
    readonly averageDelta: number;
  } | null;
  /** Per-channel RMS level in dB, in channel order. `-Infinity` is silence. */
  readonly channelRmsDb: readonly number[];
  readonly peakDb: number | null;
  readonly rmsDb: number | null;
  readonly decodeErrors: number;
}

const DECODE_ERROR =
  /error while decoding|invalid data found|corrupt|partial file|truncat|missing picture|concealing|error submitting packet|moov atom not found/i;

function decibels(value: string): number | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '-inf') {
    return Number.NEGATIVE_INFINITY;
  }
  if (trimmed === 'inf') {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Reads the log of one ffmpeg pass that runs blackdetect, freezedetect,
 * cropdetect, vfrdet and astats. Lines arrive one at a time so cropdetect's
 * per-frame output never has to be held in memory.
 */
export class HealthLogParser {
  private decodedSeconds: number | null = null;
  private blackSeconds = 0;
  private frozenSeconds = 0;
  private freezeStart: number | null = null;
  private crop: MediaCrop | null = null;
  private vfr: HealthMeasurements['vfr'] = null;
  private astatsChannel: number | 'overall' | null = null;
  private readonly channelRms = new Map<number, number>();
  private peakDb: number | null = null;
  private rmsDb: number | null = null;
  private decodeErrors = 0;

  push(rawLine: string): void {
    const line = rawLine.trim();
    if (line.length === 0) {
      return;
    }

    const progress = /^out_time_us=(\d+)$/.exec(line);
    if (progress) {
      const seconds = Number(progress[1]) / 1_000_000;
      if (Number.isFinite(seconds)) {
        this.decodedSeconds = Math.max(this.decodedSeconds ?? 0, seconds);
      }
      return;
    }

    if (line.includes('Parsed_astats')) {
      this.pushAstats(line);
      return;
    }

    const black = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/.exec(line);
    if (black) {
      const duration = Number(black[2]) - Number(black[1]);
      if (Number.isFinite(duration) && duration > 0) {
        this.blackSeconds += duration;
      }
      return;
    }

    const freezeStart = /freezedetect\.freeze_start:\s*([\d.]+)/.exec(line);
    if (freezeStart) {
      this.freezeStart = Number(freezeStart[1]);
      return;
    }
    const freezeEnd = /freezedetect\.freeze_end:\s*([\d.]+)/.exec(line);
    if (freezeEnd) {
      if (this.freezeStart !== null) {
        this.frozenSeconds += Math.max(
          0,
          Number(freezeEnd[1]) - this.freezeStart,
        );
      }
      this.freezeStart = null;
      return;
    }

    const crop = /crop=(\d+):(\d+):(\d+):(\d+)/.exec(line);
    if (crop && line.includes('cropdetect')) {
      const [width, height, x, y] = crop.slice(1).map(Number) as [
        number,
        number,
        number,
        number,
      ];
      this.crop = width > 0 && height > 0 ? { width, height, x, y } : null;
      return;
    }

    const vfr =
      /VFR:([\d.]+)\s+\((\d+)\/(\d+)\)(?:\s+min:\s*(\d+)\s+max:\s*(\d+)\s+avg:\s*(\d+))?/.exec(
        line,
      );
    if (vfr) {
      const variable = Number(vfr[2]);
      const constant = Number(vfr[3]);
      // The filter graph is configured twice; the empty first pass says 0/0.
      if (variable + constant > 0) {
        this.vfr = {
          ratio: Number(vfr[1]),
          minDelta: Number(vfr[4] ?? 0),
          maxDelta: Number(vfr[5] ?? 0),
          averageDelta: Number(vfr[6] ?? 0),
        };
      }
      return;
    }

    if (DECODE_ERROR.test(line)) {
      this.decodeErrors += 1;
    }
  }

  private pushAstats(line: string): void {
    const body = line.replace(/^\[[^\]]*\]\s*/, '');
    const channel = /^Channel:\s*(\d+)$/.exec(body);
    if (channel) {
      this.astatsChannel = Number(channel[1]);
      return;
    }
    if (body === 'Overall') {
      this.astatsChannel = 'overall';
      return;
    }
    const level = /^(Peak|RMS) level dB:\s*(\S+)$/.exec(body);
    if (!level || this.astatsChannel === null) {
      return;
    }
    const value = decibels(level[2]!);
    if (value === null) {
      return;
    }
    if (this.astatsChannel === 'overall') {
      if (level[1] === 'Peak') {
        this.peakDb = value;
      } else {
        this.rmsDb = value;
      }
    } else if (level[1] === 'RMS') {
      this.channelRms.set(this.astatsChannel, value);
    }
  }

  result(): HealthMeasurements {
    let frozenSeconds = this.frozenSeconds;
    // A freeze that lasts to the end of the file is never closed.
    if (this.freezeStart !== null && this.decodedSeconds !== null) {
      frozenSeconds += Math.max(0, this.decodedSeconds - this.freezeStart);
    }
    const channels = [...this.channelRms.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value]) => value);
    return {
      decodedSeconds: this.decodedSeconds,
      blackSeconds: this.blackSeconds,
      frozenSeconds,
      crop: this.crop,
      vfr: this.vfr,
      channelRmsDb: channels,
      peakDb: this.peakDb,
      rmsDb: this.rmsDb ?? (channels.length > 0 ? Math.max(...channels) : null),
      decodeErrors: this.decodeErrors,
    };
  }
}

export interface HealthPassOptions {
  readonly video: boolean;
  readonly audio: boolean;
}

/** One decode pass that measures everything the checks need. */
export function buildHealthArgs(
  inputPath: string,
  options: HealthPassOptions,
): string[] {
  const graphs: string[] = [];
  const maps: string[] = [];
  if (options.video) {
    graphs.push(
      '[0:v:0]vfrdet,blackdetect=d=0.5,freezedetect=d=2,cropdetect=round=2:reset=0[health_v]',
    );
    maps.push('-map', '[health_v]');
  }
  if (options.audio) {
    graphs.push('[0:a:0]astats=metadata=0[health_a]');
    maps.push('-map', '[health_a]');
  }
  return [
    '-hide_banner',
    '-nostdin',
    '-nostats',
    '-progress',
    'pipe:2',
    '-i',
    inputPath,
    '-filter_complex',
    graphs.join(';'),
    ...maps,
    '-f',
    'null',
    '-',
  ];
}

export interface MeasureHealthOptions extends HealthPassOptions {
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
  readonly durationSeconds?: number;
  readonly onProgress?: (progress: number) => void;
}

export async function measureMediaHealth(
  inputPath: string,
  options: MeasureHealthOptions,
): Promise<HealthMeasurements> {
  const parser = new HealthLogParser();
  if (!options.video && !options.audio) {
    return parser.result();
  }
  const ffmpegPath = options.ffmpegPath ?? findExecutable('ffmpeg');
  let lastProgress = 0;
  try {
    await runProcess(ffmpegPath, buildHealthArgs(inputPath, options), {
      signal: options.signal,
      captureLimit: 16 * 1024,
      onStderrLine: (line) => {
        parser.push(line);
        const duration = options.durationSeconds ?? 0;
        const decoded = /^out_time_us=(\d+)$/.exec(line.trim());
        if (decoded && duration > 0) {
          const progress = Math.min(1, Number(decoded[1]) / 1e6 / duration);
          if (progress > lastProgress) {
            lastProgress = progress;
            options.onProgress?.(progress);
          }
        }
      },
    });
  } catch (error) {
    // A damaged file can make ffmpeg exit non-zero after decoding most of it.
    // Keep what was measured, and count the failure as a decode error.
    if (error instanceof MediaProcessError && error.code === 'process-failed') {
      parser.push('error while decoding: ffmpeg stopped early');
    } else {
      throw error;
    }
  }
  return parser.result();
}

export interface HealthSubject {
  readonly kind: Asset['kind'];
  readonly width: number | null;
  readonly height: number | null;
  readonly durationSeconds: number;
  readonly hasVideo: boolean;
  readonly hasAudio: boolean;
  readonly streams: readonly MediaStream[];
  readonly formatName: string | null;
  readonly formatDurationSeconds: number | null;
}

export interface HealthAssessment {
  readonly issues: MediaHealthIssue[];
  readonly crop: MediaCrop | null;
}

function seconds(value: number): string {
  return value >= 10 ? `${Math.round(value)} s` : `${value.toFixed(1)} s`;
}

function codecLabel(codec: string | null): string {
  return codec ? codec.toUpperCase().replace(/_/g, ' ') : 'An unknown codec';
}

/** Turns measurements into the warnings shown on the asset. */
export function assessMediaHealth(
  subject: HealthSubject,
  measured: HealthMeasurements,
): HealthAssessment {
  const issues: MediaHealthIssue[] = [];
  const t = HEALTH_THRESHOLDS;
  const video = subject.kind === 'video' && subject.hasVideo;
  const audio = subject.hasAudio;
  const duration =
    subject.durationSeconds > 0
      ? subject.durationSeconds
      : (measured.decodedSeconds ?? 0);
  const videoStream = subject.streams.find((stream) => stream.kind === 'video');
  const audioStream = subject.streams.find((stream) => stream.kind === 'audio');

  // Codecs and container.
  const container = (subject.formatName ?? '').split(',');
  if (
    subject.kind !== 'image' &&
    UNPLAYABLE_CONTAINERS.some((name) => container.includes(name))
  ) {
    issues.push({
      code: 'unsupported-codec',
      severity: 'problem',
      message:
        'AVI files do not play in source playback or export. Fix the file to convert it to MP4.',
      fixable: true,
    });
  } else if (
    video &&
    videoStream &&
    !PLAYABLE_VIDEO_CODECS.has(videoStream.codec ?? '')
  ) {
    issues.push({
      code: 'unsupported-codec',
      severity: 'problem',
      message: `${codecLabel(videoStream.codec)} video does not play in source playback or export. Fix the file to convert it to H.264.`,
      fixable: true,
    });
  } else if (
    subject.kind === 'audio' &&
    audioStream &&
    !PLAYABLE_AUDIO_CODECS.has(audioStream.codec ?? '')
  ) {
    issues.push({
      code: 'unsupported-codec',
      severity: 'problem',
      message: `${codecLabel(audioStream.codec)} audio does not play in Kerf. Fix the file to convert it to AAC.`,
      fixable: true,
    });
  }

  // Index and damage.
  const streamDurationsMissing = subject.streams
    .filter((stream) => stream.kind === 'video' || stream.kind === 'audio')
    .every((stream) => stream.durationSeconds === null);
  if (
    subject.kind !== 'image' &&
    (subject.formatDurationSeconds === null ||
      (container.includes('matroska') && streamDurationsMissing))
  ) {
    issues.push({
      code: 'missing-index',
      severity: 'problem',
      message:
        'The file has no duration index, so seeking and trimming can land in the wrong place.',
      fixable: true,
    });
  }
  if (measured.decodeErrors > 0) {
    issues.push({
      code: 'damaged-file',
      severity: 'problem',
      message: `Decoding hit ${measured.decodeErrors} ${measured.decodeErrors === 1 ? 'error' : 'errors'}. Parts of the file may be damaged.`,
      fixable: true,
    });
  }

  // Picture.
  let blackClip = false;
  if (video && duration > 0) {
    if (measured.blackSeconds >= duration * t.wholeClipRatio) {
      blackClip = true;
      issues.push({
        code: 'black-video',
        severity: 'problem',
        message: 'The picture is black for the whole clip.',
        fixable: false,
      });
    } else if (measured.blackSeconds >= t.blackSeconds) {
      issues.push({
        code: 'black-video',
        severity: 'warning',
        message: `${seconds(measured.blackSeconds)} of the picture is black.`,
        fixable: false,
      });
    }
    if (!blackClip && measured.frozenSeconds >= duration * t.wholeClipRatio) {
      issues.push({
        code: 'frozen-video',
        severity: 'problem',
        message:
          'The picture never changes. The recording may have frozen or captured a still screen.',
        fixable: false,
      });
    }
  }

  let crop: MediaCrop | null = null;
  if (video && !blackClip && measured.crop && subject.width && subject.height) {
    const { width, height } = subject;
    const candidate = measured.crop;
    const verticalBars = height - candidate.height;
    const horizontalBars = width - candidate.width;
    const letterbox =
      verticalBars >= t.barPixels && verticalBars >= height * t.barRatio;
    const pillarbox =
      horizontalBars >= t.barPixels && horizontalBars >= width * t.barRatio;
    if (letterbox) {
      issues.push({
        code: 'letterbox',
        severity: 'warning',
        message: `Black bars above and below the picture (${candidate.width} × ${candidate.height} inside ${width} × ${height}).`,
        fixable: true,
      });
    }
    if (pillarbox) {
      issues.push({
        code: 'pillarbox',
        severity: 'warning',
        message: `Black bars beside the picture (${candidate.width} × ${candidate.height} inside ${width} × ${height}).`,
        fixable: true,
      });
    }
    if (letterbox || pillarbox) {
      crop = candidate;
    }
  }

  if (video && measured.vfr) {
    const { ratio, minDelta, maxDelta, averageDelta } = measured.vfr;
    const spread = averageDelta > 0 ? (maxDelta - minDelta) / averageDelta : 0;
    if (ratio >= t.vfrRatio && spread > t.vfrSpread) {
      issues.push({
        code: 'variable-frame-rate',
        severity: 'warning',
        message:
          'The frame rate changes during the clip, which can drift audio out of sync after cuts.',
        fixable: true,
      });
    }
  }

  // Sound.
  if (audio) {
    const peak = measured.peakDb;
    const rms = measured.rmsDb;
    if (peak !== null && peak <= t.silentPeakDb) {
      issues.push({
        code: 'silent-audio',
        severity: 'problem',
        message: 'The audio track is silent.',
        fixable: false,
      });
    } else {
      if (rms !== null && rms <= t.quietRmsDb) {
        issues.push({
          code: 'quiet-audio',
          severity: 'warning',
          message: `The audio is near-silent (average ${Math.round(rms)} dB).`,
          fixable: false,
        });
      }
      const channels = measured.channelRmsDb;
      if (channels.length === 2) {
        const [left, right] = channels as [number, number];
        const loud = Math.max(left, right);
        if (
          Number.isFinite(loud) &&
          loud > t.quietRmsDb &&
          loud - Math.min(left, right) >= t.oneSidedGapDb
        ) {
          issues.push({
            code: 'one-sided-audio',
            severity: 'warning',
            message: `Sound is only in the ${left > right ? 'left' : 'right'} channel.`,
            fixable: true,
          });
        }
      }
    }
  }

  return { issues, crop };
}

/** Which stereo channel carries the sound, if only one does. */
export function liveChannel(measured: HealthMeasurements): 0 | 1 | null {
  const channels = measured.channelRmsDb;
  if (channels.length !== 2) {
    return null;
  }
  const [left, right] = channels as [number, number];
  if (Math.abs(left - right) < HEALTH_THRESHOLDS.oneSidedGapDb) {
    return null;
  }
  return left > right ? 0 : 1;
}

const STANDARD_RATES: readonly FrameRate[] = [
  { numerator: 24_000, denominator: 1_001 },
  { numerator: 24, denominator: 1 },
  { numerator: 25, denominator: 1 },
  { numerator: 30_000, denominator: 1_001 },
  { numerator: 30, denominator: 1 },
  { numerator: 50, denominator: 1 },
  { numerator: 60_000, denominator: 1_001 },
  { numerator: 60, denominator: 1 },
];

/** Picks a constant rate for the fixed file, snapping to a standard rate. */
export function constantFrameRate(fps: number | null | undefined): FrameRate {
  if (!fps || !Number.isFinite(fps) || fps <= 0) {
    return { numerator: 30, denominator: 1 };
  }
  let best = STANDARD_RATES[0]!;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const rate of STANDARD_RATES) {
    const gap = Math.abs(rate.numerator / rate.denominator - fps);
    if (gap < bestGap) {
      best = rate;
      bestGap = gap;
    }
  }
  if (bestGap / fps <= 0.05) {
    return best;
  }
  return {
    numerator: Math.max(1, Math.min(120, Math.round(fps))),
    denominator: 1,
  };
}

/**
 * The rate to re-encode at. Variable-rate footage usually drops frames below
 * its capture rate, which `r_frame_rate` keeps, so prefer that when it is a
 * plausible camera rate; otherwise fall back to the average.
 */
export function fixFrameRate(rates: {
  readonly average: number | null;
  readonly base: number | null;
}): FrameRate {
  const { average, base } = rates;
  if (
    base !== null &&
    base > 0 &&
    base <= 60.5 &&
    (average === null || base >= average * 0.95)
  ) {
    return constantFrameRate(base);
  }
  return constantFrameRate(average ?? base);
}

export interface FixFileOptions {
  readonly video: boolean;
  readonly audio: boolean;
  readonly frameRate: FrameRate;
  readonly crop?: MediaCrop | null;
  /** Copy this channel to both sides of a one-sided stereo track. */
  readonly monoFromChannel?: 0 | 1 | null;
}

export function fixedFileExtension(options: {
  readonly video: boolean;
}): string {
  return options.video ? 'mp4' : 'm4a';
}

/**
 * Re-encodes to H.264/AAC at a constant frame rate. The `fps` filter keeps the
 * clip's length by duplicating or dropping frames against the timestamps, and
 * `aresample=async=1` pads or trims audio to its timestamps, so the two stay in
 * sync and the duration matches the source.
 */
export function buildFixArgs(
  inputPath: string,
  outputPath: string,
  options: FixFileOptions,
): string[] {
  const args = ['-y', '-fflags', '+genpts+discardcorrupt', '-i', inputPath];
  if (options.video) {
    const rate = `${options.frameRate.numerator}/${options.frameRate.denominator}`;
    const filters: string[] = [];
    if (options.crop) {
      const { width, height, x, y } = options.crop;
      filters.push(`crop=${width}:${height}:${x}:${y}`);
    }
    filters.push(`fps=${rate}`, 'format=yuv420p');
    args.push(
      '-map',
      '0:v:0',
      '-vf',
      filters.join(','),
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '18',
      '-r',
      rate,
    );
  } else {
    args.push('-vn');
  }
  if (options.audio) {
    const filters: string[] = [];
    if (
      options.monoFromChannel !== null &&
      options.monoFromChannel !== undefined
    ) {
      const channel = `c${options.monoFromChannel}`;
      filters.push(`pan=stereo|c0=${channel}|c1=${channel}`);
    }
    filters.push('aresample=async=1:first_pts=0');
    args.push(
      '-map',
      '0:a:0',
      '-af',
      filters.join(','),
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '48000',
    );
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', outputPath);
  return args;
}

export interface FixFileRunOptions extends FixFileOptions {
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
  readonly durationSeconds?: number;
  readonly onProgress?: (progress: number) => void;
}

export async function writeFixedFile(
  inputPath: string,
  outputPath: string,
  options: FixFileRunOptions,
): Promise<void> {
  const ffmpegPath = options.ffmpegPath ?? findExecutable('ffmpeg');
  mkdirSync(dirname(outputPath), { recursive: true });
  await runFfmpeg(ffmpegPath, buildFixArgs(inputPath, outputPath, options), {
    signal: options.signal,
    durationSeconds: options.durationSeconds,
    onProgress: options.onProgress,
  });
  let size = 0;
  try {
    size = statSync(outputPath).size;
  } catch {
    size = 0;
  }
  if (size === 0) {
    throw new MediaProcessError(
      'The fixed file was not written.',
      'process-failed',
    );
  }
}
