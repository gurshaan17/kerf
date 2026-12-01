import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaHealthIssueCode } from '@kerf/model';
import { findMediaTools, probeMedia, runProcess } from './ffmpeg';
import type { MediaToolPaths } from './ffmpeg';
import {
  assessMediaHealth,
  buildFixArgs,
  buildHealthArgs,
  constantFrameRate,
  fixFrameRate,
  HealthLogParser,
  measureMediaHealth,
  writeFixedFile,
} from './health';
import type { HealthMeasurements, HealthSubject } from './health';

let tools: MediaToolPaths | null = null;
try {
  tools = findMediaTools();
} catch {
  tools = null;
}
const integration = tools ? describe : describe.skip;

const CLEAN: HealthMeasurements = {
  decodedSeconds: 10,
  blackSeconds: 0,
  frozenSeconds: 0,
  crop: { width: 1920, height: 1080, x: 0, y: 0 },
  vfr: null,
  channelRmsDb: [-20, -21],
  peakDb: -3,
  rmsDb: -20,
  decodeErrors: 0,
};

const SUBJECT: HealthSubject = {
  kind: 'video',
  width: 1920,
  height: 1080,
  durationSeconds: 10,
  hasVideo: true,
  hasAudio: true,
  streams: [
    {
      index: 0,
      kind: 'video',
      codec: 'h264',
      width: 1920,
      height: 1080,
      frameRate: { numerator: 30, denominator: 1 },
      sampleRate: null,
      channels: null,
      durationSeconds: 10,
    },
    {
      index: 1,
      kind: 'audio',
      codec: 'aac',
      width: null,
      height: null,
      frameRate: null,
      sampleRate: 48_000,
      channels: 2,
      durationSeconds: 10,
    },
  ],
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  formatDurationSeconds: 10,
};

function codes(
  subject: Partial<HealthSubject>,
  measured: Partial<HealthMeasurements>,
): MediaHealthIssueCode[] {
  return assessMediaHealth(
    { ...SUBJECT, ...subject },
    { ...CLEAN, ...measured },
  ).issues.map((issue) => issue.code);
}

describe('HealthLogParser', () => {
  it('reads every detector from one ffmpeg log', () => {
    const parser = new HealthLogParser();
    const log = [
      '[Parsed_vfrdet_0 @ 0x1] VFR:nan (0/0)',
      '[Parsed_cropdetect_3 @ 0x1] x1:0 x2:319 y1:30 y2:209 w:320 h:180 x:0 y:30 pts:1 t:0.03 limit:0.09 crop=320:180:0:30',
      '[Parsed_freezedetect_2 @ 0x1] lavfi.freezedetect.freeze_start: 1',
      '[Parsed_freezedetect_2 @ 0x1] lavfi.freezedetect.freeze_duration: 2',
      '[Parsed_freezedetect_2 @ 0x1] lavfi.freezedetect.freeze_end: 3',
      '[Parsed_freezedetect_2 @ 0x1] lavfi.freezedetect.freeze_start: 8',
      'out_time_us=10000000',
      '[Parsed_vfrdet_0 @ 0x1] VFR:0.590164 (36/25) min: 512 max: 1536 avg: 839',
      '[Parsed_blackdetect_1 @ 0x1] black_start:0 black_end:1.5 black_duration:1.5',
      '[Parsed_astats_4 @ 0x1] Channel: 1',
      '[Parsed_astats_4 @ 0x1] Peak level dB: -16.0',
      '[Parsed_astats_4 @ 0x1] RMS level dB: -24.0',
      '[Parsed_astats_4 @ 0x1] Channel: 2',
      '[Parsed_astats_4 @ 0x1] Peak level dB: -inf',
      '[Parsed_astats_4 @ 0x1] RMS level dB: -inf',
      '[Parsed_astats_4 @ 0x1] Overall',
      '[Parsed_astats_4 @ 0x1] Peak level dB: -16.0',
      '[Parsed_astats_4 @ 0x1] RMS level dB: -27.0',
      '[in#0/mov @ 0x1] stream 0, offset 0x9cc6: partial file',
    ];
    for (const line of log) {
      parser.push(line);
    }
    const result = parser.result();
    expect(result.decodedSeconds).toBe(10);
    expect(result.crop).toEqual({ width: 320, height: 180, x: 0, y: 30 });
    // One closed freeze of 2 s and one that runs to the end (8 → 10).
    expect(result.frozenSeconds).toBe(4);
    expect(result.blackSeconds).toBe(1.5);
    expect(result.vfr).toEqual({
      ratio: 0.590164,
      minDelta: 512,
      maxDelta: 1536,
      averageDelta: 839,
    });
    expect(result.channelRmsDb).toEqual([-24, Number.NEGATIVE_INFINITY]);
    expect(result.peakDb).toBe(-16);
    expect(result.rmsDb).toBe(-27);
    expect(result.decodeErrors).toBe(1);
  });
});

describe('assessMediaHealth', () => {
  it('finds nothing wrong with clean media', () => {
    expect(codes({}, {})).toEqual([]);
  });

  it('flags a black clip as a problem and short black as a warning', () => {
    const whole = assessMediaHealth(SUBJECT, { ...CLEAN, blackSeconds: 9.5 });
    expect(whole.issues).toMatchObject([
      { code: 'black-video', severity: 'problem' },
    ]);
    expect(codes({}, { blackSeconds: 3 })).toEqual(['black-video']);
    expect(codes({}, { blackSeconds: 1 })).toEqual([]);
  });

  it('flags a frozen clip but not a black one twice', () => {
    expect(codes({}, { frozenSeconds: 10 })).toEqual(['frozen-video']);
    expect(codes({}, { frozenSeconds: 10, blackSeconds: 10 })).toEqual([
      'black-video',
    ]);
    // Static stretches are normal in screen recordings.
    expect(codes({}, { frozenSeconds: 6 })).toEqual([]);
  });

  it('separates silence, near-silence and one-sided stereo', () => {
    expect(
      codes({}, { peakDb: Number.NEGATIVE_INFINITY, rmsDb: -Infinity }),
    ).toEqual(['silent-audio']);
    expect(
      codes({}, { peakDb: -40, rmsDb: -52, channelRmsDb: [-52, -52] }),
    ).toEqual(['quiet-audio']);
    const oneSided = assessMediaHealth(SUBJECT, {
      ...CLEAN,
      channelRmsDb: [Number.NEGATIVE_INFINITY, -20],
    });
    expect(oneSided.issues).toMatchObject([
      { code: 'one-sided-audio', fixable: true },
    ]);
    expect(oneSided.issues[0]?.message).toContain('right');
  });

  it('reports letterbox and pillarbox bars with the crop to remove them', () => {
    const letterbox = assessMediaHealth(SUBJECT, {
      ...CLEAN,
      crop: { width: 1920, height: 800, x: 0, y: 140 },
    });
    expect(letterbox.issues.map((issue) => issue.code)).toEqual(['letterbox']);
    expect(letterbox.crop).toEqual({ width: 1920, height: 800, x: 0, y: 140 });
    expect(
      codes({}, { crop: { width: 1440, height: 1080, x: 240, y: 0 } }),
    ).toEqual(['pillarbox']);
    // A couple of soft edge rows are not bars.
    expect(
      codes({}, { crop: { width: 1920, height: 1076, x: 0, y: 2 } }),
    ).toEqual([]);
  });

  it('tells real variable frame rate from timestamp rounding', () => {
    expect(
      codes(
        {},
        {
          vfr: {
            ratio: 0.59,
            minDelta: 512,
            maxDelta: 1536,
            averageDelta: 839,
          },
        },
      ),
    ).toEqual(['variable-frame-rate']);
    // Matroska stores milliseconds, so 30 fps alternates 33 and 34 ms.
    expect(
      codes(
        {},
        { vfr: { ratio: 0.66, minDelta: 33, maxDelta: 34, averageDelta: 33 } },
      ),
    ).toEqual([]);
  });

  it('flags codecs and containers the renderer cannot play', () => {
    expect(
      codes(
        {
          streams: SUBJECT.streams.map((stream) =>
            stream.kind === 'video' ? { ...stream, codec: 'prores' } : stream,
          ),
        },
        {},
      ),
    ).toEqual(['unsupported-codec']);
    expect(codes({ formatName: 'avi' }, {})).toEqual(['unsupported-codec']);
    expect(
      codes(
        {
          kind: 'audio',
          hasVideo: false,
          streams: [{ ...SUBJECT.streams[1]!, codec: 'alac' }],
        },
        { crop: null },
      ),
    ).toEqual(['unsupported-codec']);
  });

  it('flags a missing index and decode damage', () => {
    expect(codes({ formatDurationSeconds: null }, {})).toEqual([
      'missing-index',
    ]);
    expect(
      codes(
        {
          formatName: 'matroska,webm',
          streams: SUBJECT.streams.map((stream) => ({
            ...stream,
            durationSeconds: null,
          })),
        },
        {},
      ),
    ).toEqual(['missing-index']);
    expect(codes({}, { decodeErrors: 3 })).toEqual(['damaged-file']);
  });
});

describe('ffmpeg arguments', () => {
  it('builds one decode pass for the detectors', () => {
    const args = buildHealthArgs('/in.mov', { video: true, audio: true });
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).toContain('vfrdet');
    expect(graph).toContain('blackdetect');
    expect(graph).toContain('freezedetect');
    expect(graph).toContain('cropdetect');
    expect(graph).toContain('astats');
    expect(args.slice(-3)).toEqual(['-f', 'null', '-']);
    expect(
      buildHealthArgs('/in.wav', { video: false, audio: true }).join(' '),
    ).not.toContain('vfrdet');
  });

  it('re-encodes at a constant rate with optional crop and channel repair', () => {
    const args = buildFixArgs('/in.mov', '/out.mp4', {
      video: true,
      audio: true,
      frameRate: { numerator: 30_000, denominator: 1_001 },
      crop: { width: 1920, height: 800, x: 0, y: 140 },
      monoFromChannel: 1,
    });
    expect(args[args.indexOf('-vf') + 1]).toBe(
      'crop=1920:800:0:140,fps=30000/1001,format=yuv420p',
    );
    expect(args[args.indexOf('-af') + 1]).toBe(
      'pan=stereo|c0=c1|c1=c1,aresample=async=1:first_pts=0',
    );
    expect(args).toContain('libx264');
    expect(args.at(-1)).toBe('/out.mp4');

    const audioOnly = buildFixArgs('/in.wav', '/out.m4a', {
      video: false,
      audio: true,
      frameRate: { numerator: 30, denominator: 1 },
    });
    expect(audioOnly).toContain('-vn');
    expect(audioOnly[audioOnly.indexOf('-af') + 1]).toBe(
      'aresample=async=1:first_pts=0',
    );
  });

  it('snaps measured rates to a standard constant rate', () => {
    expect(constantFrameRate(29.87)).toEqual({
      numerator: 30_000,
      denominator: 1_001,
    });
    expect(constantFrameRate(25)).toEqual({ numerator: 25, denominator: 1 });
    expect(constantFrameRate(15)).toEqual({ numerator: 15, denominator: 1 });
    expect(constantFrameRate(null)).toEqual({ numerator: 30, denominator: 1 });
  });

  it('re-encodes dropped-frame footage at its capture rate', () => {
    expect(fixFrameRate({ average: 20.4, base: 30 })).toEqual({
      numerator: 30,
      denominator: 1,
    });
    expect(fixFrameRate({ average: 29.9, base: 90_000 })).toEqual({
      numerator: 30_000,
      denominator: 1_001,
    });
    expect(fixFrameRate({ average: null, base: null })).toEqual({
      numerator: 30,
      denominator: 1,
    });
  });
});

/** Fixtures are rendered with lavfi so the repository carries no media. */
interface Fixture {
  readonly name: string;
  readonly code: MediaHealthIssueCode;
  readonly args: readonly string[];
  /** Post-process, for fixtures that need a damaged or piped file. */
  readonly after?: (path: string) => void;
}

const TESTSRC = 'testsrc2=size=320x240:rate=30';
const TONE = 'sine=frequency=440:sample_rate=48000';

const FIXTURES: readonly Fixture[] = [
  {
    name: 'black.mp4',
    code: 'black-video',
    args: [
      '-f',
      'lavfi',
      '-i',
      'color=c=black:size=320x240:rate=30',
      '-f',
      'lavfi',
      '-i',
      TONE,
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
    ],
  },
  {
    name: 'frozen.mp4',
    code: 'frozen-video',
    args: [
      '-f',
      'lavfi',
      '-i',
      'color=c=#c03020:size=320x240:rate=30',
      '-f',
      'lavfi',
      '-i',
      TONE,
      '-t',
      '4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
    ],
  },
  {
    name: 'silent.mp4',
    code: 'silent-audio',
    args: [
      '-f',
      'lavfi',
      '-i',
      TESTSRC,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
    ],
  },
  {
    name: 'quiet.wav',
    code: 'quiet-audio',
    args: ['-f', 'lavfi', '-i', `${TONE},volume=-38dB`, '-t', '3'],
  },
  {
    name: 'one-sided.mp4',
    code: 'one-sided-audio',
    args: [
      '-f',
      'lavfi',
      '-i',
      TESTSRC,
      '-f',
      'lavfi',
      '-i',
      TONE,
      '-filter_complex',
      '[1:a]pan=stereo|c0=c0|c1=0*c0[a]',
      '-map',
      '0:v',
      '-map',
      '[a]',
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
    ],
  },
  {
    name: 'letterbox.mp4',
    code: 'letterbox',
    args: [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30,pad=320:240:0:30',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
    ],
  },
  {
    name: 'pillarbox.mp4',
    code: 'pillarbox',
    args: [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=240x240:rate=30,pad=320:240:40:0',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
    ],
  },
  {
    name: 'vfr.mp4',
    code: 'variable-frame-rate',
    args: [
      '-f',
      'lavfi',
      '-i',
      TESTSRC,
      '-t',
      '3',
      '-vf',
      "select='not(eq(mod(n\\,5)\\,2))*not(eq(mod(n\\,7)\\,3))'",
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
    ],
  },
  {
    name: 'mpeg4.mp4',
    code: 'unsupported-codec',
    args: ['-f', 'lavfi', '-i', TESTSRC, '-t', '2', '-c:v', 'mpeg4'],
  },
  {
    // Muxed to a pipe, as browser recorders do, so no index is written.
    name: 'no-index.webm',
    code: 'missing-index',
    args: [
      '-f',
      'lavfi',
      '-i',
      TESTSRC,
      '-t',
      '2',
      '-c:v',
      'libvpx',
      '-deadline',
      'realtime',
      '-f',
      'webm',
    ],
  },
  {
    name: 'damaged.mp4',
    code: 'damaged-file',
    args: [
      '-f',
      'lavfi',
      '-i',
      TESTSRC,
      '-f',
      'lavfi',
      '-i',
      TONE,
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
    ],
    after: (path) => {
      const bytes = readFileSync(path);
      writeFileSync(path, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    },
  },
];

async function render(
  directory: string,
  name: string,
  args: readonly string[],
): Promise<string> {
  const path = join(directory, name);
  if (name.endsWith('.webm')) {
    // Write through stdout so the muxer cannot seek back to add an index.
    await runProcess('/bin/sh', [
      '-c',
      `"$0" -hide_banner -loglevel error -y "$@" pipe:1 > "${path}"`,
      tools!.ffmpeg,
      ...args,
    ]);
    return path;
  }
  await runProcess(tools!.ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...args,
    path,
  ]);
  return path;
}

async function inspect(path: string, kind: 'video' | 'audio') {
  const probe = await probeMedia(path, { ffprobePath: tools!.ffprobe });
  const measured = await measureMediaHealth(path, {
    ffmpegPath: tools!.ffmpeg,
    video: kind === 'video' && probe.hasVideo,
    audio: probe.hasAudio,
    durationSeconds: probe.durationSeconds,
  });
  const assessment = assessMediaHealth(
    {
      kind,
      width: probe.width,
      height: probe.height,
      durationSeconds: probe.durationSeconds,
      hasVideo: probe.hasVideo,
      hasAudio: probe.hasAudio,
      streams: probe.streams,
      formatName: probe.formatName,
      formatDurationSeconds: probe.formatDurationSeconds,
    },
    measured,
  );
  return { probe, measured, assessment };
}

integration('media health fixtures', () => {
  let directory = '';

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'kerf-health-'));
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('finds nothing wrong with clean footage', async () => {
    const path = await render(directory, 'clean.mp4', [
      '-f',
      'lavfi',
      '-i',
      TESTSRC,
      '-f',
      'lavfi',
      '-i',
      TONE,
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
    ]);
    const { assessment } = await inspect(path, 'video');
    expect(assessment.issues).toEqual([]);
  }, 30_000);

  it.each(FIXTURES)(
    'flags $code in $name',
    async (fixture) => {
      const path = await render(directory, fixture.name, fixture.args);
      fixture.after?.(path);
      const kind = fixture.name.endsWith('.wav') ? 'audio' : 'video';
      const { assessment } = await inspect(path, kind);
      expect(assessment.issues.map((issue) => issue.code)).toContain(
        fixture.code,
      );
    },
    30_000,
  );

  it('writes a fixed file that keeps duration and audio sync', async () => {
    // Variable frame rate, letterboxed, and sound in one channel only.
    const source = await render(directory, 'needs-fix.mp4', [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30,pad=320:240:0:30',
      '-f',
      'lavfi',
      '-i',
      TONE,
      '-filter_complex',
      "[0:v]select='not(eq(mod(n\\,5)\\,2))*not(eq(mod(n\\,7)\\,3))'[v];[1:a]pan=stereo|c0=0*c0|c1=c0[a]",
      '-map',
      '[v]',
      '-map',
      '[a]',
      '-t',
      '4',
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
    ]);
    const before = await inspect(source, 'video');
    expect(before.assessment.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'variable-frame-rate',
        'letterbox',
        'one-sided-audio',
      ]),
    );

    const output = join(directory, 'fixed.mp4');
    await writeFixedFile(source, output, {
      ffmpegPath: tools!.ffmpeg,
      video: true,
      audio: true,
      frameRate: fixFrameRate(before.probe.videoRates),
      crop: before.assessment.crop,
      monoFromChannel: 1,
    });

    const after = await inspect(output, 'video');
    expect(after.assessment.issues).toEqual([]);
    expect(after.probe.width).toBe(320);
    expect(after.probe.height).toBe(180);

    const frame = 1 / 30;
    expect(
      Math.abs(after.probe.durationSeconds - before.probe.durationSeconds),
    ).toBeLessThanOrEqual(2 * frame);
    const video = after.probe.streams.find((stream) => stream.kind === 'video');
    const audio = after.probe.streams.find((stream) => stream.kind === 'audio');
    expect(
      Math.abs((video?.durationSeconds ?? 0) - (audio?.durationSeconds ?? 0)),
    ).toBeLessThanOrEqual(2 * frame);

    // Both streams must start together for the audio to stay in sync.
    const starts = await runProcess(tools!.ffprobe, [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,start_time',
      '-of',
      'json',
      output,
    ]);
    const parsed = JSON.parse(starts.stdout) as {
      streams: { codec_type: string; start_time: string }[];
    };
    const startOf = (type: string) =>
      Number(
        parsed.streams.find((stream) => stream.codec_type === type)
          ?.start_time ?? Number.NaN,
      );
    expect(Math.abs(startOf('video') - startOf('audio'))).toBeLessThanOrEqual(
      frame,
    );
  }, 60_000);
});
