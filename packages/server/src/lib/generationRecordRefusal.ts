import { isFileClaimRefusal } from './fileLifetime';
import { isForeignTraceRefusal } from './generationTrace';

/**
 * A refusal of what a turn names, thrown by its record write: never swallowed
 * as a failed write, so the turn never runs without its record.
 */
export const isGenerationRecordRefusal = (error: unknown): boolean => {
  return isFileClaimRefusal(error) || isForeignTraceRefusal(error);
};
