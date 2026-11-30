import type {
  Clip,
  EditCommand,
  ImageClip,
  NumberKeyframe,
  Sequence,
  Track,
  VideoClip,
} from '@kerf/model';
import {
  clipSchema,
  createTrack,
  fpsToNumber,
  newId,
  sampleTransform,
} from '@kerf/model';
import { tracksInOrder } from './queries';

/**
 * Jump cuts are cuts between two pieces of one continuous shot. The viewer
 * sees the subject snap to a slightly different pose, which reads as a glitch.
 * This module finds candidate cuts on the timeline, measures the visual change
 * across each one from two small grayscale frames, and turns reviewed
 * treatments into a single batch edit.
 */

export interface JumpCutCandidate {
  readonly id: string;
  readonly trackId: string;
  readonly outgoingClipId: string;
  readonly incomingClipId: string;
  readonly assetId: string;
  /** Timeline frame where the incoming clip starts. */
  readonly cutFrame: number;
  /** Last source frame shown before the cut, in sequence frames. */
  readonly outgoingSourceFrame: number;
  /** First source frame shown after the cut, in sequence frames. */
  readonly incomingSourceFrame: number;
  /** Source frames removed (positive) or repeated (negative) by the cut. */
  readonly sourceGapFrames: number;
}

export interface JumpCutCandidateOptions {
  /** Cuts that skip more source time than this are treated as new moments. */
  readonly maxSourceGapSeconds?: number;
  /**
   * Shot boundaries, in source seconds, for an asset. A cut that crosses one
   * joins two different shots and is never a jump cut.
   */
  readonly shotStartsSeconds?: (assetId: string) => readonly number[];
}

export const JUMP_CUT_DEFAULTS = {
  maxSourceGapSeconds: 30,
  /** Minimum aligned similarity for both frames to come from one shot. */
  sameShotSimilarity: 0.6,
  /** Above this unaligned similarity the cut is already invisible. */
  seamlessSimilarity: 0.97,
  /** Larger subject displacement (fraction of the frame) is a new framing. */
  maxShift: 0.14,
  zoom: 1.12,
  blendFrames: 6,
} as const;

export function jumpCutId(outgoingClipId: string, incomingClipId: string) {
  return `${outgoingClipId}>${incomingClipId}`;
}

function linearVideo(clip: Clip): clip is VideoClip {
  return clip.type === 'video' && clip.speed === 1 && clip.timeMap.length === 0;
}

/** Lists adjacent same-source cuts on visible video tracks, in timeline order. */
export function findJumpCutCandidates(
  sequence: Sequence,
  options: JumpCutCandidateOptions = {},
): JumpCutCandidate[] {
  const fps = fpsToNumber(sequence.frameRate);
  const maxGap =
    (options.maxSourceGapSeconds ?? JUMP_CUT_DEFAULTS.maxSourceGapSeconds) *
    fps;
  const candidates: JumpCutCandidate[] = [];
  for (const track of tracksInOrder(sequence)) {
    if (track.kind !== 'video' || track.hidden) continue;
    const clips = [...track.clips].sort((a, b) => a.startFrame - b.startFrame);
    for (let index = 1; index < clips.length; index += 1) {
      const outgoing = clips[index - 1]!;
      const incoming = clips[index]!;
      if (
        !linearVideo(outgoing) ||
        !linearVideo(incoming) ||
        outgoing.assetId !== incoming.assetId ||
        outgoing.startFrame + outgoing.durationFrames !== incoming.startFrame
      )
        continue;
      const outgoingSourceFrame =
        outgoing.sourceInFrame + outgoing.durationFrames - 1;
      const incomingSourceFrame = incoming.sourceInFrame;
      const sourceGapFrames = incomingSourceFrame - outgoingSourceFrame - 1;
      // A gap of zero is a plain split: the cut is invisible already.
      if (sourceGapFrames === 0 || Math.abs(sourceGapFrames) > maxGap) continue;
      const low = Math.min(outgoingSourceFrame, incomingSourceFrame) / fps;
      const high = Math.max(outgoingSourceFrame, incomingSourceFrame) / fps;
      const crossesShot = (
        options.shotStartsSeconds?.(incoming.assetId) ?? []
      ).some((start) => start > low && start <= high);
      if (crossesShot) continue;
      candidates.push({
        id: jumpCutId(outgoing.id, incoming.id),
        trackId: track.id,
        outgoingClipId: outgoing.id,
        incomingClipId: incoming.id,
        assetId: incoming.assetId,
        cutFrame: incoming.startFrame,
        outgoingSourceFrame,
        incomingSourceFrame,
        sourceGapFrames,
      });
    }
  }
  return candidates.sort((a, b) => a.cutFrame - b.cutFrame);
}

export interface JumpCutFrame {
  readonly width: number;
  readonly height: number;
  /** Row-major 8-bit luma. */
  readonly pixels: Uint8Array;
}

export interface JumpCutMeasure {
  /** Best similarity after aligning the frames (−1…1). */
  readonly alignedSimilarity: number;
  /** Similarity of the frames as they are cut together (−1…1). */
  readonly cutSimilarity: number;
  /**
   * Movement of the subject from the outgoing to the incoming frame, as a
   * fraction of the frame size, and its relative scale.
   */
  readonly shift: { readonly x: number; readonly y: number };
  readonly scale: number;
  /** Centre of the visible change, normalised to the source frame. */
  readonly focus: { readonly x: number; readonly y: number };
}

const SCALES = [0.92, 0.96, 1, 1.04, 1.08] as const;

function normalised(frame: JumpCutFrame): Float32Array {
  const { pixels } = frame;
  let sum = 0;
  for (const value of pixels) sum += value;
  const mean = sum / pixels.length;
  let variance = 0;
  for (const value of pixels) variance += (value - mean) ** 2;
  const deviation = Math.sqrt(variance / pixels.length) || 1;
  const out = new Float32Array(pixels.length);
  for (let index = 0; index < pixels.length; index += 1)
    out[index] = (pixels[index]! - mean) / deviation;
  return out;
}

interface Window {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/**
 * Correlation between `a` inside `window` and `b` sampled at the same points
 * moved by (dx, dy) and scaled by `scale` about the frame centre.
 */
function correlation(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
  window: Window,
  dx: number,
  dy: number,
  scale: number,
): number {
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  let count = 0;
  let sa = 0;
  let sb = 0;
  let saa = 0;
  let sbb = 0;
  let sab = 0;
  for (let y = window.y0; y < window.y1; y += 1) {
    const by = Math.round((y - cy) * scale + cy + dy);
    if (by < 0 || by >= height) continue;
    for (let x = window.x0; x < window.x1; x += 1) {
      const bx = Math.round((x - cx) * scale + cx + dx);
      if (bx < 0 || bx >= width) continue;
      const va = a[y * width + x]!;
      const vb = b[by * width + bx]!;
      count += 1;
      sa += va;
      sb += vb;
      saa += va * va;
      sbb += vb * vb;
      sab += va * vb;
    }
  }
  const area = (window.x1 - window.x0) * (window.y1 - window.y0);
  if (count < area * 0.55) return -1;
  const covariance = sab - (sa * sb) / count;
  const denominator = Math.sqrt(
    (saa - (sa * sa) / count) * (sbb - (sb * sb) / count),
  );
  return denominator > 1e-6 ? covariance / denominator : 0;
}

/** Sub-pixel peak offset from three neighbouring scores. */
function refine(left: number, centre: number, right: number): number {
  const curvature = left - 2 * centre + right;
  if (curvature >= 0) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / curvature));
}

function changeFocus(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
): { x: number; y: number } {
  const differences = new Float32Array(a.length);
  for (let index = 0; index < a.length; index += 1)
    differences[index] = Math.abs(a[index]! - b[index]!);
  const sorted = Float32Array.from(differences).sort();
  const threshold = Math.max(12, sorted[Math.floor(sorted.length * 0.85)]!);
  let weight = 0;
  let sx = 0;
  let sy = 0;
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const value = differences[y * width + x]!;
      if (value < threshold) continue;
      weight += value;
      sx += value * x;
      sy += value * y;
    }
  // Without a clear change, assume a centred speaker slightly above centre.
  if (weight <= 0) return { x: 0.5, y: 0.42 };
  return {
    x: (sx / weight + 0.5) / width,
    y: (sy / weight + 0.5) / height,
  };
}

/**
 * Measures how the picture changes across a cut. The whole-frame search
 * decides whether both frames come from one shot; a search around the changed
 * region measures how far the subject jumped.
 */
export function measureJumpCut(
  outgoing: JumpCutFrame,
  incoming: JumpCutFrame,
): JumpCutMeasure {
  const { width, height } = outgoing;
  if (
    incoming.width !== width ||
    incoming.height !== height ||
    outgoing.pixels.length !== width * height ||
    incoming.pixels.length !== width * height ||
    width < 8 ||
    height < 8
  )
    throw new Error('Jump-cut frames must share one size.');
  const a = normalised(outgoing);
  const b = normalised(incoming);
  const whole = { x0: 0, y0: 0, x1: width, y1: height };
  const rangeX = Math.ceil(width * JUMP_CUT_DEFAULTS.maxShift);
  const rangeY = Math.ceil(height * JUMP_CUT_DEFAULTS.maxShift);
  // Search a smaller inner window so shifted samples stay mostly in bounds.
  const inner = {
    x0: Math.floor(width * 0.1),
    y0: Math.floor(height * 0.1),
    x1: Math.ceil(width * 0.9),
    y1: Math.ceil(height * 0.9),
  };
  let aligned = -1;
  let scale = 1;
  for (const candidate of SCALES)
    for (let dy = -rangeY; dy <= rangeY; dy += 1)
      for (let dx = -rangeX; dx <= rangeX; dx += 1) {
        const score = correlation(
          a,
          b,
          width,
          height,
          inner,
          dx,
          dy,
          candidate,
        );
        if (score > aligned) {
          aligned = score;
          scale = candidate;
        }
      }
  const cutSimilarity = correlation(a, b, width, height, whole, 0, 0, 1);
  const focus = changeFocus(outgoing.pixels, incoming.pixels, width, height);

  // Track the subject: a window around the change, searched by translation.
  const halfW = Math.round(width * 0.22);
  const halfH = Math.round(height * 0.32);
  const fx = Math.round(focus.x * width);
  const fy = Math.round(focus.y * height);
  const subject = {
    x0: Math.max(0, fx - halfW),
    y0: Math.max(0, fy - halfH),
    x1: Math.min(width, fx + halfW),
    y1: Math.min(height, fy + halfH),
  };
  let best = -2;
  let bestX = 0;
  let bestY = 0;
  const score = (dx: number, dy: number) =>
    correlation(a, b, width, height, subject, dx, dy, 1);
  for (let dy = -rangeY; dy <= rangeY; dy += 1)
    for (let dx = -rangeX; dx <= rangeX; dx += 1) {
      const value = score(dx, dy);
      // Prefer the smaller movement when scores tie, e.g. on flat regions.
      if (
        value > best + 1e-6 ||
        (Math.abs(value - best) <= 1e-6 &&
          Math.hypot(dx, dy) < Math.hypot(bestX, bestY))
      ) {
        best = value;
        bestX = dx;
        bestY = dy;
      }
    }
  const centre = best;
  const subX =
    bestX + refine(score(bestX - 1, bestY), centre, score(bestX + 1, bestY));
  const subY =
    bestY + refine(score(bestX, bestY - 1), centre, score(bestX, bestY + 1));
  return {
    alignedSimilarity: Math.max(aligned, cutSimilarity),
    cutSimilarity,
    shift: { x: subX / width, y: subY / height },
    scale,
    focus,
  };
}

export type JumpCutVerdict =
  | 'jump'
  | 'different-shot'
  | 'seamless'
  | 'large-move';

export function classifyJumpCut(measure: JumpCutMeasure): JumpCutVerdict {
  if (measure.alignedSimilarity < JUMP_CUT_DEFAULTS.sameShotSimilarity)
    return 'different-shot';
  if (measure.cutSimilarity >= JUMP_CUT_DEFAULTS.seamlessSimilarity)
    return 'seamless';
  if (
    Math.hypot(measure.shift.x, measure.shift.y) >
    JUMP_CUT_DEFAULTS.maxShift * 0.98
  )
    return 'large-move';
  return 'jump';
}

export type JumpCutTreatmentKind = 'zoom' | 'morph' | 'crossfade';

export interface JumpCutTreatment {
  readonly outgoingClipId: string;
  readonly incomingClipId: string;
  readonly kind: JumpCutTreatmentKind;
  /** Zoom factor applied to the incoming clip when it punches in. */
  readonly zoom?: number;
  /** Blend length for morph and crossfade. */
  readonly durationFrames?: number;
  readonly focus?: { readonly x: number; readonly y: number };
  readonly shift?: { readonly x: number; readonly y: number };
  readonly scale?: number;
  /** Still of the outgoing clip's last frame, needed by morph and crossfade. */
  readonly stillAssetId?: string;
}

export type JumpCutZoomDirection = 'in' | 'out';

/**
 * Alternates zooms through a run of jump cuts. A cut whose outgoing clip was
 * just punched in steps back out to the original framing instead of zooming
 * again, so a chain of cuts never creeps tighter and tighter.
 */
export function planJumpCutZooms(
  treatments: readonly JumpCutTreatment[],
): Map<string, JumpCutZoomDirection> {
  const zoomed = new Set<string>();
  const plan = new Map<string, JumpCutZoomDirection>();
  for (const treatment of treatments) {
    if (treatment.kind !== 'zoom') continue;
    const id = jumpCutId(treatment.outgoingClipId, treatment.incomingClipId);
    if (zoomed.has(treatment.outgoingClipId)) {
      plan.set(id, 'out');
    } else {
      plan.set(id, 'in');
      zoomed.add(treatment.incomingClipId);
    }
  }
  return plan;
}

interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

function containBox(
  source: { width: number; height: number },
  canvas: { width: number; height: number },
) {
  const scale = Math.min(
    canvas.width / source.width,
    canvas.height / source.height,
  );
  return { width: source.width * scale, height: source.height * scale };
}

/**
 * Position on the canvas, relative to its centre, of a normalised point in a
 * video clip's source frame at a local frame.
 */
export function sourcePointOnCanvas(
  clip: VideoClip | ImageClip,
  localFrame: number,
  point: { x: number; y: number },
  source: { width: number; height: number },
  canvas: { width: number; height: number },
): CanvasPoint {
  const transform = sampleTransform(clip.transform, clip.keyframes, localFrame);
  const box = containBox(source, canvas);
  const lx =
    (point.x - 0.5) * box.width + (0.5 - transform.anchorX) * canvas.width;
  const ly =
    (point.y - 0.5) * box.height + (0.5 - transform.anchorY) * canvas.height;
  const angle = (transform.rotation * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: transform.x + transform.scale * (lx * cos - ly * sin),
    y: transform.y + transform.scale * (lx * sin + ly * cos),
  };
}

function scaleKeyframes(
  keyframes: readonly NumberKeyframe[],
  map: (value: number) => number,
): NumberKeyframe[] {
  return keyframes.map((keyframe) => ({
    ...keyframe,
    value: map(keyframe.value),
  }));
}

/**
 * Zooms a clip by `zoom` about a canvas point (relative to the centre). Scaling
 * every transform and keyframe this way keeps reframe and motion keyframes
 * intact. Because the point is clamped inside the frame, a clip that covered
 * the frame before the zoom still covers it afterwards.
 */
export function zoomClipAbout(
  clip: VideoClip,
  zoom: number,
  point: CanvasPoint,
  canvas: { width: number; height: number },
): Pick<VideoClip, 'transform' | 'keyframes'> {
  const cx = Math.max(-canvas.width / 2, Math.min(canvas.width / 2, point.x));
  const cy = Math.max(-canvas.height / 2, Math.min(canvas.height / 2, point.y));
  const position = (value: number, centre: number) =>
    zoom * value - (zoom - 1) * centre;
  return {
    transform: {
      ...clip.transform,
      x: position(clip.transform.x, cx),
      y: position(clip.transform.y, cy),
      scale: clip.transform.scale * zoom,
    },
    keyframes: {
      ...clip.keyframes,
      x: scaleKeyframes(clip.keyframes.x, (value) => position(value, cx)),
      y: scaleKeyframes(clip.keyframes.y, (value) => position(value, cy)),
      scale: scaleKeyframes(clip.keyframes.scale, (value) => value * zoom),
    },
  };
}

export const JUMP_CUT_TRACK_NAME = 'Jump cut blends';

export interface JumpCutCommandOptions {
  /** Displayed source size of each asset, needed to map points to the canvas. */
  readonly sourceSize: (
    assetId: string,
  ) => { width: number; height: number } | undefined;
}

function findVideo(sequence: Sequence, clipId: string) {
  for (const track of sequence.tracks)
    for (const clip of track.clips)
      if (clip.id === clipId && clip.type === 'video') return { track, clip };
  return null;
}

function overlaps(track: Track, start: number, end: number) {
  return track.clips.some(
    (clip) =>
      clip.startFrame < end && start < clip.startFrame + clip.durationFrames,
  );
}

/**
 * Builds one batch edit for the reviewed treatments. Zooms update the incoming
 * clip. Morphs and crossfades place a still of the outgoing frame on a blend
 * track directly above the footage and fade it out over the incoming clip; a
 * morph also slides and scales the still onto the new pose while it fades.
 */
export function jumpCutCommand(
  sequence: Sequence,
  treatments: readonly JumpCutTreatment[],
  options: JumpCutCommandOptions,
): EditCommand {
  if (treatments.length === 0) throw new Error('Choose at least one cut.');
  const canvas = { width: sequence.width, height: sequence.height };
  const commands: EditCommand[] = [];
  const seen = new Set<string>();
  const zooms = planJumpCutZooms(treatments);
  const blendTracks = new Map<string, Track>();

  for (const treatment of treatments) {
    const id = jumpCutId(treatment.outgoingClipId, treatment.incomingClipId);
    if (seen.has(id)) throw new Error('Each cut can be treated once.');
    seen.add(id);
    const outgoing = findVideo(sequence, treatment.outgoingClipId);
    const incoming = findVideo(sequence, treatment.incomingClipId);
    if (
      !outgoing ||
      !incoming ||
      outgoing.track.id !== incoming.track.id ||
      outgoing.clip.startFrame + outgoing.clip.durationFrames !==
        incoming.clip.startFrame
    )
      throw new Error('The timeline changed. Detect jump cuts again.');
    if (incoming.track.locked)
      throw new Error(`Unlock the track "${incoming.track.name}" first.`);
    const source = options.sourceSize(incoming.clip.assetId);
    if (!source) throw new Error('The video source size is unknown.');
    const focus = treatment.focus ?? { x: 0.5, y: 0.42 };

    if (treatment.kind === 'zoom') {
      if (zooms.get(id) === 'out') continue;
      const zoom = treatment.zoom ?? JUMP_CUT_DEFAULTS.zoom;
      if (!(zoom >= 1.02 && zoom <= 1.5))
        throw new Error('Use a zoom between 2% and 50%.');
      const point = sourcePointOnCanvas(
        incoming.clip,
        0,
        focus,
        source,
        canvas,
      );
      const zoomed = zoomClipAbout(incoming.clip, zoom, point, canvas);
      commands.push({
        type: 'clip.update',
        clipId: incoming.clip.id,
        patch: { transform: zoomed.transform },
      });
      for (const property of ['x', 'y', 'scale'] as const)
        if (incoming.clip.keyframes[property].length > 0)
          commands.push({
            type: 'clip.setKeyframes',
            clipId: incoming.clip.id,
            property,
            keyframes: zoomed.keyframes[property],
          });
      continue;
    }

    const duration = Math.min(
      treatment.durationFrames ?? JUMP_CUT_DEFAULTS.blendFrames,
      incoming.clip.durationFrames,
    );
    if (!Number.isInteger(duration) || duration < 2 || duration > 24)
      throw new Error('Use a blend between 2 and 24 frames.');
    if (!treatment.stillAssetId)
      throw new Error('A blend needs a still of the outgoing frame.');

    const sourceTrack = incoming.track;
    let blend =
      blendTracks.get(sourceTrack.id) ?? blendTrackAbove(sequence, sourceTrack);
    const start = incoming.clip.startFrame;
    if (blend && overlaps(blend, start, start + duration)) blend = null;
    if (!blend) {
      blend = createTrack({
        kind: 'overlay',
        name: JUMP_CUT_TRACK_NAME,
        order: Math.max(0, ...sequence.tracks.map((track) => track.order)) + 1,
      });
      const ordered = tracksInOrder(sequence);
      const sourceIndex = ordered.findIndex(
        (track) => track.id === sourceTrack.id,
      );
      commands.push({ type: 'track.add', track: blend });
      commands.push({
        type: 'track.reorder',
        trackId: blend.id,
        toIndex: Math.min(ordered.length, sourceIndex + 1),
      });
    } else if (blend.locked) {
      throw new Error(`Unlock the track "${blend.name}" first.`);
    }
    blendTracks.set(sourceTrack.id, {
      ...blend,
      clips: [
        ...blend.clips,
        { ...incoming.clip, startFrame: start, durationFrames: duration },
      ],
    });

    const last = outgoing.clip.durationFrames - 1;
    const pose = sampleTransform(
      outgoing.clip.transform,
      outgoing.clip.keyframes,
      last,
    );
    const ease = 'ease-in-out' as const;
    const keys = (from: number, to: number) => [
      { frame: 0, value: from, easing: ease },
      { frame: duration, value: to, easing: ease },
    ];
    let x: NumberKeyframe[] = [];
    let y: NumberKeyframe[] = [];
    let scale: NumberKeyframe[] = [];
    if (treatment.kind === 'morph') {
      // Move the still so the subject lands where the incoming frame shows it.
      const from = sourcePointOnCanvas(
        outgoing.clip,
        last,
        focus,
        source,
        canvas,
      );
      const moved = {
        x: focus.x + (treatment.shift?.x ?? 0),
        y: focus.y + (treatment.shift?.y ?? 0),
      };
      const to = sourcePointOnCanvas(incoming.clip, 0, moved, source, canvas);
      const relative = treatment.scale ?? 1;
      const targetScale = pose.scale * relative;
      // Scale about the subject, then carry it to its new position.
      const endX = to.x - relative * (from.x - pose.x);
      const endY = to.y - relative * (from.y - pose.y);
      x = keys(pose.x, endX);
      y = keys(pose.y, endY);
      scale = keys(pose.scale, targetScale);
    }
    const still = clipSchema.parse({
      id: newId('clip'),
      type: 'image',
      trackId: blend.id,
      assetId: treatment.stillAssetId,
      startFrame: start,
      durationFrames: duration,
      label: treatment.kind === 'morph' ? 'Morph blend' : 'Crossfade blend',
      fit: 'contain',
      transform: { ...pose, opacity: 1 },
      blendMode: outgoing.clip.blendMode,
      effects: outgoing.clip.effects,
      masks: outgoing.clip.masks,
      keyframes: {
        x,
        y,
        scale,
        rotation: [],
        opacity: keys(pose.opacity, 0),
        volume: [],
      },
    });
    commands.push({ type: 'clip.insert', clip: still });
  }

  if (commands.length === 0)
    throw new Error('These cuts are already treated by the alternating zoom.');
  return { type: 'batch', label: 'Smooth jump cuts', commands };
}

/** Reuses a blend track only when it sits directly above the footage. */
function blendTrackAbove(sequence: Sequence, source: Track): Track | null {
  const ordered = tracksInOrder(sequence);
  const above =
    ordered[ordered.findIndex((track) => track.id === source.id) + 1];
  return above?.kind === 'overlay' && above.name === JUMP_CUT_TRACK_NAME
    ? above
    : null;
}
