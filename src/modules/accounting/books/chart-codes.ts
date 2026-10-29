import { ConflictException } from '@nestjs/common';

import {
  BRANCH_RANGE_START,
  OTHER_SUFFIX,
  SUFFIX_LENGTH,
} from '../accounting.constants';

export type CodeRange = 'all' | 'mother' | 'branch';

/*
 * ACC-ENT numbering: child = parent code + 1 / 2 / 3 digits by level.
 * The last number of a level is «أخرى» (9 · 99 · 999) and is never
 * given automatically. Level 4 in a linked copy: the mother uses
 * 001–499, the branch 500–998.
 */
export function nextChildCode(
  parentCode: string,
  childLevel: number,
  childCodes: string[],
  range: CodeRange = 'all',
): string {
  const length = SUFFIX_LENGTH[childLevel] ?? 3;
  const last = 10 ** length - 1;
  let min = 1;
  let max = last - 1;

  if (childLevel === 4 && range === 'mother') max = BRANCH_RANGE_START - 1;
  if (childLevel === 4 && range === 'branch') {
    min = BRANCH_RANGE_START;
    max = OTHER_SUFFIX - 1;
  }

  const used = new Set(
    childCodes
      .filter(
        (code) =>
          code.startsWith(parentCode) &&
          code.length === parentCode.length + length,
      )
      .map((code) => Number(code.slice(parentCode.length))),
  );

  for (let value = min; value <= max; value += 1) {
    if (!used.has(value)) {
      return `${parentCode}${String(value).padStart(length, '0')}`;
    }
  }

  throw new ConflictException({
    code: 'ACCOUNT_CODE_RANGE_EXHAUSTED',
    message: 'No free account number is left under this category.',
  });
}

/*
 * A scratch chart: the user's level-1 number replaces the first digit
 * of the template code (100 + 1101 → 100101).
 */
export function scratchCode(
  templateCode: string,
  rootCodes: Record<string, string>,
): string {
  const root = rootCodes[templateCode.slice(0, 1)];

  return `${root}${templateCode.slice(1)}`;
}
