/*
 * Reports before / after the fiscal-year closing entry.
 * after_closing (default): the posted closing entry counts, so income and
 * expense accounts show zero at the end of a closed year.
 * before_closing: the closing entry (and its reversal) is left out, as if
 * the year was never closed; the data itself is untouched.
 */
export const CLOSING_MODES = ['after_closing', 'before_closing'] as const;

export type ClosingMode = (typeof CLOSING_MODES)[number];
