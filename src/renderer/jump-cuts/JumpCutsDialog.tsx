import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  findJumpCutCandidates,
  JUMP_CUT_DEFAULTS,
  planJumpCutZooms,
} from '@kerf/engine';
import type {
  JumpCutTreatmentKind,
  JumpCutVerdict,
  JumpCutZoomDirection,
} from '@kerf/engine';
import { easingProgress, formatTimecode } from '@kerf/model';
import { Button, Dialog, Select } from '@kerf/ui';
import type { JumpCutReview, JumpCutReviewItem } from '../../shared/jump-cuts';
import { useStudio } from '../state/StudioProvider';

type Choice = JumpCutTreatmentKind | 'skip';

const TREATMENTS: readonly { value: Choice; label: string }[] = [
  { value: 'zoom', label: 'Zoom' },
  { value: 'morph', label: 'Morph' },
  { value: 'crossfade', label: 'Crossfade' },
  { value: 'skip', label: 'Leave as is' },
];

const VERDICTS: Record<Exclude<JumpCutVerdict, 'jump'>, string> = {
  'different-shot': 'Different shot',
  seamless: 'Already smooth',
  'large-move': 'Large change in framing',
};

/**
 * Toolbar entry for jump-cut review. It is enabled while the timeline has at
 * least one cut between two pieces of the same source.
 */
export function JumpCutsControl({ icon }: { icon?: ReactNode }) {
  const sequence = useStudio((state) => state.snapshot?.project.sequence);
  const [open, setOpen] = useState(false);
  const count = useMemo(
    () => (sequence ? findJumpCutCandidates(sequence).length : 0),
    [sequence],
  );
  if (!window.kerf.jumpCuts) return null;
  return (
    <>
      <Button
        size="sm"
        leadingIcon={icon}
        disabled={count === 0}
        title={
          count === 0
            ? 'Cut one continuous take into pieces to smooth its jump cuts'
            : 'Review cuts inside one continuous shot'
        }
        onClick={() => setOpen(true)}
      >
        Smooth jump cuts
      </Button>
      {open && <JumpCutsDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function percent(value: number) {
  return `${Math.round(value * 100)}%`;
}

export function JumpCutsDialog({ onClose }: { onClose: () => void }) {
  const active = useStudio((state) => state.snapshot);
  const setPlaying = useStudio((state) => state.setPlaying);
  const [snapshot] = useState(active);
  const bridge = window.kerf.jumpCuts;
  const [review, setReview] = useState<JumpCutReview | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [zoom, setZoom] = useState<number>(JUMP_CUT_DEFAULTS.zoom);
  const [blend, setBlend] = useState<number>(JUMP_CUT_DEFAULTS.blendFrames);
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState<number | null>(null);
  const [error, setError] = useState('');
  const reviewId = useRef<string | null>(null);
  const stale =
    active?.project.id !== snapshot?.project.id ||
    active?.project.sequence !== snapshot?.project.sequence;

  useEffect(() => {
    if (!bridge) return;
    setPlaying(false);
    const id = crypto.randomUUID();
    reviewId.current = id;
    void bridge.detect({ reviewId: id }).then(
      (value) => {
        if (reviewId.current !== id) return;
        setReview(value);
        setChoices(
          Object.fromEntries(
            value.cuts
              .filter((cut) => cut.verdict === 'jump')
              .map((cut) => [cut.id, 'zoom' as Choice]),
          ),
        );
      },
      (cause: unknown) => {
        if (reviewId.current === id)
          setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    return () => {
      reviewId.current = null;
      void bridge.cancel(id).catch(() => {});
    };
  }, [bridge, setPlaying]);

  const jumps = useMemo(
    () => review?.cuts.filter((cut) => cut.verdict === 'jump') ?? [],
    [review],
  );
  const others = review?.cuts.filter((cut) => cut.verdict !== 'jump') ?? [];
  const chosen = jumps.filter((cut) => (choices[cut.id] ?? 'skip') !== 'skip');
  const directions = useMemo(
    () =>
      planJumpCutZooms(
        jumps
          .filter((cut) => choices[cut.id] === 'zoom')
          .map((cut) => ({
            outgoingClipId: cut.outgoingClipId,
            incomingClipId: cut.incomingClipId,
            kind: 'zoom' as const,
          })),
      ),
    [choices, jumps],
  );
  const rate = snapshot?.project.sequence.frameRate;
  const disabled = applying || applied !== null || stale;

  const apply = async () => {
    const id = reviewId.current;
    if (!bridge || !id || disabled || chosen.length === 0) return;
    setApplying(true);
    setError('');
    try {
      const result = await bridge.apply({
        reviewId: id,
        treatments: chosen.map((cut) => {
          const kind = choices[cut.id] as JumpCutTreatmentKind;
          return kind === 'zoom'
            ? { cutId: cut.id, kind, zoom }
            : { cutId: cut.id, kind, durationFrames: blend };
        }),
      });
      if (reviewId.current === id) setApplied(result.applied);
    } catch (cause) {
      if (reviewId.current === id)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (reviewId.current === id) setApplying(false);
    }
  };

  const setAll = (choice: Choice) =>
    setChoices(Object.fromEntries(jumps.map((cut) => [cut.id, choice])));

  return (
    <div onKeyDown={(event) => event.stopPropagation()}>
      <Dialog
        open
        size="workspace"
        title="Smooth jump cuts"
        description="Review cuts inside one continuous shot and choose how to hide each jump."
        onOpenChange={(open) => {
          if (!open && !applying) onClose();
        }}
        footer={
          applied !== null ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button variant="secondary" disabled={applying} onClick={onClose}>
                Close
              </Button>
              <Button
                disabled={!review || disabled || chosen.length === 0}
                onClick={() => void apply()}
              >
                {applying
                  ? 'Applying…'
                  : `Apply to ${chosen.length} ${chosen.length === 1 ? 'cut' : 'cuts'}`}
              </Button>
            </>
          )
        }
      >
        {applied !== null ? (
          <p role="status">
            Smoothed {applied} jump {applied === 1 ? 'cut' : 'cuts'}. Undo
            removes every treatment in one step.
          </p>
        ) : (
          <div className="grid gap-3">
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            {stale && (
              <p role="alert" className="text-sm text-danger">
                The timeline changed. Close and detect jump cuts again.
              </p>
            )}
            {!review && !error && (
              <p role="status">Comparing frames at each cut…</p>
            )}
            {review && rate && (
              <>
                <p role="status" className="text-sm">
                  {jumps.length === 0
                    ? 'No jump cuts found.'
                    : `Found ${jumps.length} jump ${jumps.length === 1 ? 'cut' : 'cuts'}.`}
                  {review.skipped > 0 &&
                    ` ${review.skipped} more cuts were not checked. Smooth these first, then run again.`}
                </p>
                {jumps.length > 0 && (
                  <div className="flex flex-wrap items-end gap-4 text-xs">
                    <label className="grid gap-1">
                      Treatment for all
                      <Select
                        aria-label="Treatment for all"
                        disabled={disabled}
                        defaultValue=""
                        options={[
                          { value: '', label: 'Choose…', disabled: true },
                          ...TREATMENTS,
                        ]}
                        onChange={(event) => {
                          if (event.target.value)
                            setAll(event.target.value as Choice);
                        }}
                      />
                    </label>
                    <label className="grid gap-1">
                      Zoom amount · {Math.round((zoom - 1) * 100)}%
                      <input
                        type="range"
                        min="4"
                        max="30"
                        value={Math.round((zoom - 1) * 100)}
                        disabled={disabled}
                        onChange={(event) =>
                          setZoom(1 + Number(event.target.value) / 100)
                        }
                      />
                    </label>
                    <label className="grid gap-1">
                      Blend length · {blend} frames
                      <input
                        type="range"
                        min="2"
                        max="24"
                        value={blend}
                        disabled={disabled}
                        onChange={(event) =>
                          setBlend(Number(event.target.value))
                        }
                      />
                    </label>
                  </div>
                )}
                <ol
                  aria-label="Detected jump cuts"
                  className="grid max-h-[56vh] gap-3 overflow-auto md:grid-cols-2"
                >
                  {jumps.map((cut) => (
                    <JumpCutRow
                      key={cut.id}
                      cut={cut}
                      timecode={formatTimecode(cut.cutFrame, rate)}
                      choice={choices[cut.id] ?? 'skip'}
                      direction={directions.get(cut.id)}
                      zoom={zoom}
                      blendSeconds={blend / review.frameRate}
                      disabled={disabled}
                      onChoice={(choice) =>
                        setChoices((current) => ({
                          ...current,
                          [cut.id]: choice,
                        }))
                      }
                    />
                  ))}
                </ol>
                {others.length > 0 && (
                  <details className="text-xs text-ink-muted">
                    <summary>
                      {others.length} other same-source{' '}
                      {others.length === 1 ? 'cut' : 'cuts'} left alone
                    </summary>
                    <ul className="mt-1 grid gap-1">
                      {others.map((cut) => (
                        <li key={cut.id}>
                          {formatTimecode(cut.cutFrame, rate)} ·{' '}
                          {VERDICTS[cut.verdict as keyof typeof VERDICTS]}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}

function JumpCutRow({
  cut,
  timecode,
  choice,
  direction,
  zoom,
  blendSeconds,
  disabled,
  onChoice,
}: {
  cut: JumpCutReviewItem;
  timecode: string;
  choice: Choice;
  direction?: JumpCutZoomDirection;
  zoom: number;
  blendSeconds: number;
  disabled: boolean;
  onChoice: (choice: Choice) => void;
}) {
  const [before, setBefore] = useState(false);
  const movement = Math.hypot(cut.shift.x, cut.shift.y);
  const label =
    choice === 'zoom'
      ? direction === 'out'
        ? 'Zoom back out'
        : 'Zoom in'
      : (TREATMENTS.find((option) => option.value === choice)?.label ?? '');
  return (
    <li
      aria-label={`Jump cut at ${timecode}`}
      className="grid gap-2 rounded border border-line p-2"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-semibold">{timecode}</span>
        <span className="text-ink-muted">
          Subject moved {percent(movement)} · match{' '}
          {percent(Math.max(0, cut.alignedSimilarity))}
        </span>
      </div>
      <TreatmentPreview
        cut={cut}
        choice={before ? 'skip' : choice}
        direction={direction}
        zoom={zoom}
        blendSeconds={blendSeconds}
        label={`Preview of ${before ? 'the original cut' : label} at ${timecode}`}
      />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1">
          Treatment
          <Select
            aria-label={`Treatment at ${timecode}`}
            value={choice}
            disabled={disabled}
            options={[...TREATMENTS]}
            onChange={(event) => onChoice(event.target.value as Choice)}
          />
        </label>
        {choice === 'zoom' && <span className="text-ink-muted">{label}</span>}
        <Button
          size="sm"
          variant={before ? 'primary' : 'secondary'}
          aria-pressed={before}
          disabled={choice === 'skip'}
          onClick={() => setBefore((value) => !value)}
        >
          Original
        </Button>
      </div>
    </li>
  );
}

const HOLD_SECONDS = 0.8;
const LOOP_SECONDS = 2;

/**
 * Loops the frames either side of a cut with the chosen treatment. It mirrors
 * the timeline result on stills: the real edit uses the same zoom point, blend
 * length and subject movement.
 */
function TreatmentPreview({
  cut,
  choice,
  direction,
  zoom,
  blendSeconds,
  label,
}: {
  cut: JumpCutReviewItem;
  choice: Choice;
  direction?: JumpCutZoomDirection;
  zoom: number;
  blendSeconds: number;
  label: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    const outgoing = new Image();
    const incoming = new Image();
    outgoing.src = cut.outgoingImage;
    incoming.src = cut.incomingImage;
    let frame = 0;
    const started = performance.now();
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (!outgoing.complete || !incoming.complete || !outgoing.naturalWidth)
        return;
      const width = (element.width = outgoing.naturalWidth);
      const height = (element.height = outgoing.naturalHeight);
      const time = ((now - started) / 1000) % LOOP_SECONDS;
      const fx = cut.focus.x * width;
      const fy = cut.focus.y * height;
      const paint = (
        image: HTMLImageElement,
        scale: number,
        dx = 0,
        dy = 0,
        alpha = 1,
      ) => {
        context.save();
        context.globalAlpha = alpha;
        context.translate(fx + dx, fy + dy);
        context.scale(scale, scale);
        context.translate(-fx, -fy);
        context.drawImage(image, 0, 0, width, height);
        context.restore();
      };
      context.clearRect(0, 0, width, height);
      const zoomIn = choice === 'zoom' && direction !== 'out' ? zoom : 1;
      const zoomOut = choice === 'zoom' && direction === 'out' ? zoom : 1;
      if (time < HOLD_SECONDS) {
        paint(outgoing, zoomOut);
        return;
      }
      paint(incoming, zoomIn);
      const progress = (time - HOLD_SECONDS) / Math.max(blendSeconds, 1e-3);
      if ((choice === 'crossfade' || choice === 'morph') && progress < 1) {
        const eased = easingProgress('ease-in-out', progress);
        if (choice === 'morph') {
          const scale = 1 + (cut.scale - 1) * eased;
          paint(
            outgoing,
            scale,
            cut.shift.x * width * eased,
            cut.shift.y * height * eased,
            1 - eased,
          );
        } else {
          paint(outgoing, 1, 0, 0, 1 - eased);
        }
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [blendSeconds, choice, cut, direction, zoom]);
  return (
    <canvas
      ref={canvas}
      role="img"
      aria-label={label}
      className="aspect-video w-full rounded bg-black object-contain"
    />
  );
}
