/**
 * Kubernetes resource quantities (`500m`, `1.5`, `512Mi`, `1G`, `1e3`), parsed exactly.
 *
 * The grammar is the one of `resource.Quantity` (k8s.io/apimachinery/pkg/api/resource/quantity.go and the API
 * reference https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/quantity/):
 *
 *   <quantity>        ::= <signedNumber><suffix>
 *   <suffix>          ::= <binarySI> | <decimalExponent> | <decimalSI>
 *   <binarySI>        ::= Ki | Mi | Gi | Ti | Pi | Ei
 *   <decimalSI>       ::= n | u | m | "" | k | M | G | T | P | E     (note 1024 = 1Ki but 1000 = 1k)
 *   <decimalExponent> ::= "e" <signedNumber> | "E" <signedNumber>
 *
 * Nothing here uses a float: the value is an exact fraction of two BigInts, so `1.5Gi` and `0.1` mean what the API
 * server means. Memory is whole bytes and CPU whole millicores; a fraction left over rounds UP, as the server's
 * `Value()` and `MilliValue()` do. The CPU and memory resources of a container are never negative.
 */

/** An exact non-negative fraction. */
export interface Fraction {
  num: bigint;
  den: bigint;
}

const BINARY: Record<string, bigint> = {
  Ki: 2n ** 10n,
  Mi: 2n ** 20n,
  Gi: 2n ** 30n,
  Ti: 2n ** 40n,
  Pi: 2n ** 50n,
  Ei: 2n ** 60n,
};

/** The decimal SI suffixes as a power of ten. */
const DECIMAL: Record<string, number> = { n: -9, u: -6, m: -3, '': 0, k: 3, M: 6, G: 9, T: 12, P: 15, E: 18 };

const QUANTITY = /^(\+?)(\d+(?:\.\d*)?|\.\d+)(Ki|Mi|Gi|Ti|Pi|Ei|[numkMGTPE]|[eE][+-]?\d+)?$/;
/** A decimal exponent beyond this is refused: it names no real resource and would build a huge number. */
const MAX_EXPONENT = 30;

/** The exact value of a quantity; throws a sentence naming the text when it is not one. */
export function parseQuantity(text: string): Fraction {
  if (typeof text !== 'string')
    throw new Error(`a quantity is text such as 500m or 512Mi, got ${JSON.stringify(text)}`);
  const m = QUANTITY.exec(text);
  if (!m) {
    throw new Error(
      `${JSON.stringify(text)} is not a Kubernetes quantity (a number with an optional suffix: m, k, M, G, T, P, E, Ki, Mi, Gi, Ti, Pi, Ei or an exponent such as 1e3)`,
    );
  }
  const [, , number, suffix = ''] = m;
  const [whole, fraction = ''] = number.split('.');
  let num = BigInt(`${whole === '' ? '0' : whole}${fraction}`);
  let den = 10n ** BigInt(fraction.length);
  if (suffix in BINARY) {
    num *= BINARY[suffix];
  } else {
    const exponent = /^[eE][+-]?\d+$/.test(suffix) ? Number(suffix.slice(1)) : DECIMAL[suffix];
    if (!Number.isInteger(exponent) || Math.abs(exponent) > MAX_EXPONENT)
      throw new Error(`${JSON.stringify(text)}: the exponent is out of range (at most ${MAX_EXPONENT} either way)`);
    if (exponent >= 0) num *= 10n ** BigInt(exponent);
    else den *= 10n ** BigInt(-exponent);
  }
  return { num, den };
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

function safe(value: bigint, text: string, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error(`${JSON.stringify(text)} is too large to compare as ${what}`);
  return Number(value);
}

/** Memory in whole bytes (rounded up), exact. `512Mi` is 536870912, `1G` is 1000000000, `1.5Gi` is 1610612736. */
export function memoryBytes(text: string): number {
  const { num, den } = parseQuantity(text);
  return safe(ceilDiv(num, den), text, 'bytes');
}

/** CPU in whole millicores (rounded up), exact. `500m` is 500, `1.5` is 1500, `0.1` is 100, `2` is 2000. */
export function cpuMillicores(text: string): number {
  const { num, den } = parseQuantity(text);
  return safe(ceilDiv(num * 1000n, den), text, 'millicores');
}
