/**
 * Decimal numbers as strings with a fixed number of fraction digits, computed in integer minor units (BigInt).
 * Money never goes through a float: summing many 0.10 amounts must give exactly the control total.
 */

const DECIMAL = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

/**
 * The value of a canonical decimal: no sign unless `signed` (and then only `-`), no leading zeros, exactly `scale`
 * fraction digits (none, and no point, for scale 0), no negative zero. Anything else is an error, never rounded.
 */
export function parseDecimal(text: string, scale: number, signed: boolean): { minor: bigint } | { error: string } {
  const match = DECIMAL.exec(text);
  if (!match) return { error: `is not a decimal number (got ${JSON.stringify(text)})` };
  const [, sign, whole, fraction = ''] = match;
  if (sign && !signed) return { error: `is negative (${text}) but the format allows no sign` };
  if (fraction.length !== scale)
    return {
      error:
        scale === 0
          ? `must be a whole number without a decimal point (got ${text})`
          : `must have exactly ${scale} decimal digit${scale === 1 ? '' : 's'} (got ${text})`,
    };
  const minor = BigInt(whole + fraction);
  if (sign && minor === 0n) return { error: `is negative zero (${text}), which has no canonical form` };
  return { minor: sign ? -minor : minor };
}

/** The canonical decimal for an integer count of minor units. */
export function formatDecimal(minor: bigint, scale: number): string {
  const negative = minor < 0n;
  const digits = (negative ? -minor : minor).toString().padStart(scale + 1, '0');
  const whole = scale === 0 ? digits : digits.slice(0, -scale);
  const fraction = scale === 0 ? '' : `.${digits.slice(-scale)}`;
  return `${negative ? '-' : ''}${whole}${fraction}`;
}

/** `minor` (at scale `from`) expressed at the larger or equal scale `to`. */
export function rescale(minor: bigint, from: number, to: number): bigint {
  return minor * 10n ** BigInt(to - from);
}
