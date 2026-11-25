import type { CalculatedReturn } from '../tax-returns/tax-return.types';

import type { EngineResult, ReturnFacts } from './tax-engine.types';

/* the engine result in the shape the return screens and snapshots already use */
export function toCalculatedReturn(
  result: EngineResult,
  facts: ReturnFacts,
): CalculatedReturn {
  return {
    form_code: result.form_code,
    boxes: result.boxes,
    net_payable: result.net_payable,
    complete: result.complete,
    warnings: result.warnings,
    output_ledger: facts.sales.ledger,
    template: result.template,
    missing: result.missing,
  };
}
