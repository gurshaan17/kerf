import { describe, expect, it } from 'vitest';
import type { Sequence, VideoClip } from '@kerf/model';
import { newId, sampleTransform } from '@kerf/model';
import { applyCommand } from './apply';
import {
  classifyJumpCut,
  findJumpCutCandidates,
  JUMP_CUT_TRACK_NAME,
  jumpCutCommand,
  measureJumpCut,
  planJumpCutZooms,
  sourcePointOnCanvas,
} from './jump-cuts';
import type { JumpCutFrame } from './jump-cuts';
import { tracksInOrder } from './queries';
import {
  makeSequence,
  makeTextClip,
  makeTrack,
  makeVideoClip,
  withClips,
} from './test-fixtures';

const W = 96;
const H = 54;

function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0xffffffff;
  };
}

interface Speaker {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly tone: number;
}

interface Scene {
  readonly seed: number;
  /** Camera offset in pixels, used for a different angle of one room. */
  readonly pan?: number;
}

/**
 * Draws a talking-head-like frame: a textured room and a speaker with a head,
 * eyes and shoulders. Different seeds make different rooms.
 */
function frame(
  scene: Scene,
  speaker: Speaker,
  options: { noise: number; light: number; noiseSeed: number },
): JumpCutFrame {
  const rng = random(scene.seed);
  const waves = Array.from({ length: 5 }, () => ({
    fx: 0.02 + rng() * 0.18,
    fy: 0.02 + rng() * 0.18,
    phase: rng() * Math.PI * 2,
    amp: 12 + rng() * 26,
  }));
  const blocks = Array.from({ length: 6 }, () => ({
    x: rng() * W * 1.4 - W * 0.2,
    y: rng() * H,
    w: 6 + rng() * 26,
    h: 6 + rng() * 22,
    value: 40 + rng() * 170,
  }));
  const base = 70 + rng() * 80;
  const noise = random(options.noiseSeed);
  const pixels = new Uint8Array(W * H);
  const pan = scene.pan ?? 0;
  for (let y = 0; y < H; y += 1)
    for (let x = 0; x < W; x += 1) {
      const wx = x + pan;
      let value = base;
      for (const wave of waves)
        value +=
          wave.amp * Math.sin(wx * wave.fx + y * wave.fy + wave.phase) * 0.5;
      for (const block of blocks)
        if (
          wx >= block.x &&
          wx < block.x + block.w &&
          y >= block.y &&
          y < block.y + block.h
        )
          value = block.value;
      const hx = (x - speaker.x) / (7 * speaker.size);
      const hy = (y - speaker.y) / (9 * speaker.size);
      if (hx * hx + hy * hy <= 1) {
        value = speaker.tone;
        const eye = (ex: number) =>
          Math.hypot(
            x - (speaker.x + ex * speaker.size),
            y - (speaker.y - 2 * speaker.size),
          ) <
          1.3 * speaker.size;
        if (eye(-2.6) || eye(2.6)) value = 30;
        if (
          Math.abs(y - (speaker.y + 4 * speaker.size)) < 0.7 * speaker.size &&
          Math.abs(x - speaker.x) < 3 * speaker.size
        )
          value = 60;
      }
      const sx = (x - speaker.x) / (16 * speaker.size);
      const sy = (y - (speaker.y + 18 * speaker.size)) / (10 * speaker.size);
      if (sx * sx + sy * sy <= 1 && y > speaker.y + 8 * speaker.size)
        value = speaker.tone * 0.45;
      value +=
        options.light + (noise() + noise() + noise() - 1.5) * options.noise;
      pixels[y * W + x] = Math.max(0, Math.min(255, Math.round(value)));
    }
  return { width: W, height: H, pixels };
}

type Expected = 'jump' | 'not-jump';
interface Fixture {
  readonly name: string;
  readonly expected: Expected;
  readonly a: JumpCutFrame;
  readonly b: JumpCutFrame;
  readonly shift?: { x: number; y: number };
}

function fixtures(): Fixture[] {
  const list: Fixture[] = [];
  const rng = random(2026);
  for (let index = 0; index < 24; index += 1) {
    const scene = { seed: 100 + index };
    const speaker = {
      x: 34 + rng() * 28,
      y: 18 + rng() * 8,
      size: 1 + rng() * 0.3,
      tone: 150 + rng() * 80,
    };
    const dx = (rng() < 0.5 ? -1 : 1) * (1.5 + rng() * 6);
    const dy = (rng() - 0.5) * 3;
    const moved = {
      ...speaker,
      x: speaker.x + dx,
      y: speaker.y + dy,
      size: speaker.size * (1 + (rng() - 0.5) * 0.06),
    };
    const light = (rng() - 0.5) * 6;
    list.push({
      name: `jump ${index}`,
      expected: 'jump',
      a: frame(scene, speaker, {
        noise: 4,
        light: 0,
        noiseSeed: index * 7 + 1,
      }),
      b: frame(scene, moved, { noise: 4, light, noiseSeed: index * 7 + 2 }),
      shift: { x: dx / W, y: dy / H },
    });
    // The same pose either side: a cut that already reads as continuous.
    list.push({
      name: `seamless ${index}`,
      expected: 'not-jump',
      a: frame(scene, speaker, {
        noise: 3,
        light: 0,
        noiseSeed: index * 7 + 3,
      }),
      b: frame(scene, speaker, {
        noise: 3,
        light: 0,
        noiseSeed: index * 7 + 4,
      }),
    });
    // A different room and speaker framing: a regular cut between shots.
    list.push({
      name: `new shot ${index}`,
      expected: 'not-jump',
      a: frame(scene, speaker, {
        noise: 4,
        light: 0,
        noiseSeed: index * 7 + 5,
      }),
      b: frame(
        { seed: 900 + index },
        { ...speaker, x: 96 - speaker.x, size: speaker.size * 1.6 },
        { noise: 4, light: 0, noiseSeed: index * 7 + 6 },
      ),
    });
    if (index % 2 === 0)
      // A second camera angle of the same room.
      list.push({
        name: `new angle ${index}`,
        expected: 'not-jump',
        a: frame(scene, speaker, {
          noise: 4,
          light: 0,
          noiseSeed: index * 7 + 7,
        }),
        b: frame(
          { ...scene, pan: 40 },
          { ...speaker, x: speaker.x - 22, size: speaker.size * 1.5 },
          { noise: 4, light: 0, noiseSeed: index * 7 + 8 },
        ),
      });
  }
  return list;
}

describe('jump-cut detection on synthetic talking-head fixtures', () => {
  const results = fixtures().map((fixture) => {
    const measure = measureJumpCut(fixture.a, fixture.b);
    return { fixture, measure, verdict: classifyJumpCut(measure) };
  });

  it('keeps precision and recall at or above 0.9', () => {
    let truePositive = 0;
    let falsePositive = 0;
    let falseNegative = 0;
    for (const { fixture, verdict } of results) {
      const detected = verdict === 'jump';
      if (detected && fixture.expected === 'jump') truePositive += 1;
      if (detected && fixture.expected !== 'jump') falsePositive += 1;
      if (!detected && fixture.expected === 'jump') falseNegative += 1;
    }
    const precision = truePositive / (truePositive + falsePositive);
    const recall = truePositive / (truePositive + falseNegative);
    const misses = results
      .filter(
        ({ fixture, verdict }) =>
          (verdict === 'jump') !== (fixture.expected === 'jump'),
      )
      .map(({ fixture, verdict, measure }) => ({
        name: fixture.name,
        verdict,
        measure,
      }));
    expect({ precision, recall, misses }).toMatchObject({
      precision: expect.any(Number),
      recall: expect.any(Number),
    });
    expect(precision, JSON.stringify(misses)).toBeGreaterThanOrEqual(0.9);
    expect(recall, JSON.stringify(misses)).toBeGreaterThanOrEqual(0.9);
  });

  it('measures the subject movement across a detected jump', () => {
    const errors = results
      .filter(({ fixture, verdict }) => fixture.shift && verdict === 'jump')
      .map(({ fixture, measure }) =>
        Math.hypot(
          measure.shift.x - fixture.shift!.x,
          measure.shift.y - fixture.shift!.y,
        ),
      );
    expect(errors.length).toBeGreaterThan(0);
    const mean = errors.reduce((sum, value) => sum + value, 0) / errors.length;
    // Within about one thumbnail pixel on average.
    expect(mean).toBeLessThan(1.5 / W);
  });

  it('rejects frames of different sizes', () => {
    const a = frame(
      { seed: 1 },
      { x: 40, y: 20, size: 1, tone: 200 },
      { noise: 0, light: 0, noiseSeed: 1 },
    );
    expect(() =>
      measureJumpCut(a, { width: 10, height: 10, pixels: new Uint8Array(100) }),
    ).toThrow('share one size');
  });
});

function talkingSequence(gaps: readonly number[] = [24, 30]) {
  const track = makeTrack('video', 0);
  const asset = newId('asset');
  const clips: VideoClip[] = [];
  let start = 0;
  let source = 0;
  for (const gap of [0, ...gaps]) {
    source += gap;
    const clip = makeVideoClip({
      trackId: track.id,
      assetId: asset,
      startFrame: start,
      durationFrames: 48,
      sourceInFrame: source,
    });
    clips.push(clip);
    start += 48;
    source += 48;
  }
  const captions = makeTrack('overlay', 1);
  const sequence = makeSequence([
    withClips(track, clips),
    withClips(captions, [makeTextClip(captions.id, 0, 144)]),
  ]);
  return { sequence, clips, track, asset };
}

describe('findJumpCutCandidates', () => {
  it('lists adjacent cuts that skip a short stretch of one source', () => {
    const { sequence, clips } = talkingSequence([24, 30]);
    const candidates = findJumpCutCandidates(sequence);
    expect(candidates.map((candidate) => candidate.cutFrame)).toEqual([48, 96]);
    expect(candidates[0]).toMatchObject({
      outgoingClipId: clips[0]!.id,
      incomingClipId: clips[1]!.id,
      outgoingSourceFrame: 47,
      incomingSourceFrame: 72,
      sourceGapFrames: 24,
    });
  });

  it('skips plain splits, long skips, shot changes and retimed clips', () => {
    const split = talkingSequence([0]);
    expect(findJumpCutCandidates(split.sequence)).toEqual([]);
    const long = talkingSequence([24 * 60]);
    expect(findJumpCutCandidates(long.sequence)).toEqual([]);
    const shot = talkingSequence([24]);
    expect(
      findJumpCutCandidates(shot.sequence, {
        shotStartsSeconds: () => [60 / 24],
      }),
    ).toEqual([]);
    const fast = talkingSequence([24]);
    const retimed: Sequence = {
      ...fast.sequence,
      tracks: fast.sequence.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip, index) =>
          index === 1 && clip.type === 'video' ? { ...clip, speed: 2 } : clip,
        ),
      })),
    };
    expect(findJumpCutCandidates(retimed)).toEqual([]);
  });
});

describe('jumpCutCommand', () => {
  const size = () => ({ width: 1920, height: 1080 });

  it('alternates zooms through a run of cuts', () => {
    const { clips } = talkingSequence([24, 30, 12]);
    const treatments = clips.slice(1).map((clip, index) => ({
      outgoingClipId: clips[index]!.id,
      incomingClipId: clip.id,
      kind: 'zoom' as const,
    }));
    expect([...planJumpCutZooms(treatments).values()]).toEqual([
      'in',
      'out',
      'in',
    ]);
  });

  it('punches in about the subject in one undoable edit', () => {
    const { sequence, clips } = talkingSequence([24]);
    const command = jumpCutCommand(
      sequence,
      [
        {
          outgoingClipId: clips[0]!.id,
          incomingClipId: clips[1]!.id,
          kind: 'zoom',
          zoom: 1.2,
          focus: { x: 0.75, y: 0.4 },
        },
      ],
      { sourceSize: size },
    );
    const result = applyCommand(sequence, command);
    const after = result.sequence.tracks[0]!.clips[1]! as VideoClip;
    expect(after.transform.scale).toBeCloseTo(1.2);
    // The subject stays where it was on the canvas.
    const before = sourcePointOnCanvas(
      clips[1]!,
      0,
      { x: 0.75, y: 0.4 },
      size(),
      size(),
    );
    const kept = sourcePointOnCanvas(
      after,
      0,
      { x: 0.75, y: 0.4 },
      size(),
      size(),
    );
    expect(kept.x).toBeCloseTo(before.x);
    expect(kept.y).toBeCloseTo(before.y);
    // The zoomed picture still covers the frame.
    expect(Math.abs(after.transform.x)).toBeLessThanOrEqual(
      (after.transform.scale - 1) * 960 + 1e-6,
    );
    const undone = applyCommand(result.sequence, result.inverse!);
    expect(undone.sequence).toEqual(sequence);
  });

  it('scales reframe keyframes with the zoom', () => {
    const { sequence, clips } = talkingSequence([24]);
    const keyed: Sequence = {
      ...sequence,
      tracks: sequence.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) =>
          clip.id === clips[1]!.id && clip.type === 'video'
            ? {
                ...clip,
                keyframes: {
                  ...clip.keyframes,
                  x: [
                    { frame: 0, value: -100, easing: 'linear' as const },
                    { frame: 40, value: 100, easing: 'linear' as const },
                  ],
                },
              }
            : clip,
        ),
      })),
    };
    const command = jumpCutCommand(
      keyed,
      [
        {
          outgoingClipId: clips[0]!.id,
          incomingClipId: clips[1]!.id,
          kind: 'zoom',
          zoom: 1.1,
          focus: { x: 0.5, y: 0.5 },
        },
      ],
      { sourceSize: size },
    );
    const after = applyCommand(keyed, command).sequence.tracks[0]!
      .clips[1]! as VideoClip;
    expect(after.keyframes.x.map((key) => key.value)).toEqual([
      expect.closeTo(-110 + 0.1 * 100, 6),
      expect.closeTo(110 - 0.1 * -100, 6),
    ]);
  });

  it('places blends on a track directly above the footage, below text', () => {
    const { sequence, clips } = talkingSequence([24, 30]);
    const command = jumpCutCommand(
      sequence,
      [
        {
          outgoingClipId: clips[0]!.id,
          incomingClipId: clips[1]!.id,
          kind: 'crossfade',
          durationFrames: 6,
          stillAssetId: newId('asset'),
        },
        {
          outgoingClipId: clips[1]!.id,
          incomingClipId: clips[2]!.id,
          kind: 'morph',
          durationFrames: 8,
          focus: { x: 0.5, y: 0.4 },
          shift: { x: 0.05, y: 0 },
          stillAssetId: newId('asset'),
        },
      ],
      { sourceSize: size },
    );
    const result = applyCommand(sequence, command);
    const ordered = tracksInOrder(result.sequence);
    expect(ordered.map((track) => track.kind)).toEqual([
      'video',
      'overlay',
      'overlay',
    ]);
    const blend = ordered[1]!;
    expect(blend.name).toBe(JUMP_CUT_TRACK_NAME);
    expect(blend.clips).toHaveLength(2);
    const [fade, morph] = blend.clips;
    expect(fade).toMatchObject({
      type: 'image',
      startFrame: 48,
      durationFrames: 6,
    });
    expect(sampleTransform(fade!.transform, fade!.keyframes, 0).opacity).toBe(
      1,
    );
    expect(sampleTransform(fade!.transform, fade!.keyframes, 6).opacity).toBe(
      0,
    );
    expect(fade!.keyframes.x).toEqual([]);
    // The morph carries the subject 5% of the picture width to the right.
    const end = sampleTransform(morph!.transform, morph!.keyframes, 8);
    expect(end.x).toBeCloseTo(0.05 * 1920);
    expect(end.opacity).toBe(0);
    const undone = applyCommand(result.sequence, result.inverse!);
    expect(undone.sequence).toEqual(sequence);
  });

  it('refuses stale or locked cuts', () => {
    const { sequence, clips } = talkingSequence([24]);
    expect(() =>
      jumpCutCommand(
        sequence,
        [
          {
            outgoingClipId: clips[1]!.id,
            incomingClipId: clips[0]!.id,
            kind: 'zoom',
          },
        ],
        { sourceSize: size },
      ),
    ).toThrow('timeline changed');
    const locked: Sequence = {
      ...sequence,
      tracks: sequence.tracks.map((track, index) =>
        index === 0 ? { ...track, locked: true } : track,
      ),
    };
    expect(() =>
      jumpCutCommand(
        locked,
        [
          {
            outgoingClipId: clips[0]!.id,
            incomingClipId: clips[1]!.id,
            kind: 'zoom',
          },
        ],
        { sourceSize: size },
      ),
    ).toThrow('Unlock');
    expect(() =>
      jumpCutCommand(
        sequence,
        [
          {
            outgoingClipId: clips[0]!.id,
            incomingClipId: clips[1]!.id,
            kind: 'crossfade',
          },
        ],
        { sourceSize: size },
      ),
    ).toThrow('still');
  });
});
