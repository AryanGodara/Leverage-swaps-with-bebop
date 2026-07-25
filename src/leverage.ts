/**
 * Leverage arithmetic, shared by both credit layers. Aave calls the cutoff
 * `liquidationThreshold`, Morpho calls it `lltv`; the math is identical.
 */
export type Projection = {
  exposure: number;
  debt: number;
  /** Infinity when there is no debt. Callers must not send this over JSON raw. */
  healthFactor: number;
  /** Leverage at which HF is exactly 1 — i.e. liquidatable the moment it opens. */
  maxLeverage: number;
};

export function projectLeverage(equity: number, leverage: number, threshold: number): Projection {
  const exposure = equity * leverage;
  const debt = exposure - equity;
  return {
    exposure,
    debt,
    healthFactor: debt === 0 ? Infinity : (exposure * threshold) / debt,
    maxLeverage: 1 / (1 - threshold),
  };
}
