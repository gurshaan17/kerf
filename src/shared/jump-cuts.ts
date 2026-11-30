import { z } from 'zod';
import type { JumpCutVerdict } from '@kerf/engine';

const reviewId = z.uuid();

export const jumpCutDetectSchema = z.object({ reviewId }).strict();

export const jumpCutTreatmentInputSchema = z
  .object({
    cutId: z.string().min(1).max(80),
    kind: z.enum(['zoom', 'morph', 'crossfade']),
    zoom: z.number().min(1.02).max(1.5).optional(),
    durationFrames: z.number().int().min(2).max(24).optional(),
  })
  .strict();

export const jumpCutApplySchema = z
  .object({
    reviewId,
    treatments: z.array(jumpCutTreatmentInputSchema).min(1).max(120),
  })
  .strict();

export type JumpCutDetect = z.infer<typeof jumpCutDetectSchema>;
export type JumpCutTreatmentInput = z.infer<typeof jumpCutTreatmentInputSchema>;
export type JumpCutApply = z.infer<typeof jumpCutApplySchema>;

export interface JumpCutReviewItem {
  readonly id: string;
  readonly trackId: string;
  readonly outgoingClipId: string;
  readonly incomingClipId: string;
  readonly cutFrame: number;
  readonly sourceGapFrames: number;
  readonly verdict: JumpCutVerdict;
  readonly alignedSimilarity: number;
  readonly cutSimilarity: number;
  readonly shift: { readonly x: number; readonly y: number };
  readonly scale: number;
  readonly focus: { readonly x: number; readonly y: number };
  /** JPEG data URLs of the frames either side of the cut. */
  readonly outgoingImage: string;
  readonly incomingImage: string;
}

export interface JumpCutReview {
  readonly reviewId: string;
  readonly frameRate: number;
  readonly width: number;
  readonly height: number;
  /** Every same-source cut that was measured, including rejected ones. */
  readonly cuts: readonly JumpCutReviewItem[];
  /** Same-source cuts beyond the analysis budget. */
  readonly skipped: number;
}

export interface JumpCutBridge {
  detect(input: JumpCutDetect): Promise<JumpCutReview>;
  apply(input: JumpCutApply): Promise<{ readonly applied: number }>;
  cancel(reviewId: string): Promise<void>;
}
