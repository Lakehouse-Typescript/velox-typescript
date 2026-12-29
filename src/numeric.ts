const bits = new DataView(new ArrayBuffer(8));
const implicitBit = 1n << 52n;

// Round a ratio (or its square root) directly to the output spacing.
// Keeping the scale separate lets a deviation fit even when its variance would
// overflow or round to zero. Halfway results go to the even significand.
function rounded(n: bigint, d: bigint, scale: number, root = false): number {
  if (n === 0n) return 0;
  if (n < 0n) return -rounded(-n, d, scale);
  let exponent = n.toString(2).length - d.toString(2).length;
  if (exponent >= 0 ? n < d << BigInt(exponent) : n << BigInt(-exponent) < d) exponent--;
  if (root) exponent = Math.floor(exponent / 2);
  const step = Math.max(-1074, exponent - scale - 52);
  if (step > 971) return Infinity;
  const shift = (step + scale) * (root ? 2 : 1);
  if (shift < 0) n <<= BigInt(-shift);
  else d <<= BigInt(shift);

  let units = n / d;
  let midpoint: bigint;
  if (root) {
    // The scaled root has at most 53 bits. Check its estimate and the
    // halfway point against the exact squared bounds.
    units = BigInt(Math.floor(Math.sqrt(Number(units))));
    if (units * units * d > n) units--;
    else if ((units + 1n) ** 2n * d <= n) units++;
    midpoint = 4n * n - (2n * units + 1n) ** 2n * d;
  } else {
    midpoint = 2n * (n % d) - d;
  }
  if (midpoint > 0n || (midpoint === 0n && units % 2n !== 0n)) units++;
  return Number(units) * 2 ** step;
}

// Each finite input is an integer times a power of two. Store the sum in
// units of 2^-scale and the sum of squares in units of 2^(-2*scale).
// A plain number suffices for safe integer sums and IEEE special values.
export class NumericTotals {
  private sum: number | bigint = 0;
  private squares = 0n;
  private scale = 0;
  private factor = 1;

  copy(): NumericTotals {
    return Object.assign(new NumericTotals(), this);
  }

  add(value: number | bigint, moments: boolean): void {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        this.sum = typeof this.sum === 'number' ? this.sum + value : value;
        return;
      }
      if (!moments && typeof this.sum === 'number' && Number.isSafeInteger(value)) {
        const total = this.sum + value;
        if (Number.isSafeInteger(total)) {
          this.sum = total;
          return;
        }
      }
    }

    if (typeof value === 'bigint') {
      this.combine(value, moments ? value * value : 0n, 0);
      return;
    }

    // Multiplication by a power of two is exact while finite. Most rows fit
    // the group's current units, so only finer values need bit extraction.
    const scaled = value * this.factor;
    if (Number.isInteger(scaled)) {
      const units = BigInt(scaled);
      this.combine(units, moments ? units * units : 0n, this.scale);
      return;
    }
    bits.setFloat64(0, Math.abs(value));
    const raw = bits.getBigUint64(0);
    const exponent = Number(raw >> 52n);
    const scale = 1075 - Math.max(1, exponent);
    let units = (raw & (implicitBit - 1n)) + (exponent ? implicitBit : 0n);
    if (value < 0) units = -units;
    this.combine(units, moments ? units * units : 0n, scale);
  }

  append(other: NumericTotals): void {
    if (typeof other.sum === 'number') this.add(other.sum, false);
    else this.combine(other.sum, other.squares, other.scale);
  }

  private combine(sum: bigint, squares: bigint, scale: number): void {
    if (typeof this.sum === 'number' && !Number.isFinite(this.sum)) return;
    if (typeof this.sum === 'number') this.sum = BigInt(this.sum);
    if (scale > this.scale) {
      const shift = BigInt(scale - this.scale);
      this.sum <<= shift;
      this.squares <<= shift * 2n;
      this.scale = scale;
      this.factor = 2 ** scale;
    } else if (scale < this.scale) {
      const shift = BigInt(this.scale - scale);
      sum <<= shift;
      squares <<= shift * 2n;
    }
    this.sum += sum;
    this.squares += squares;
  }

  total(): number | bigint {
    return typeof this.sum === 'number' || !this.scale ? this.sum : rounded(this.sum, 1n, this.scale);
  }

  average(count: number): number {
    if (typeof this.sum === 'number') return this.sum / count;
    return rounded(this.sum, BigInt(count), this.scale);
  }

  dispersion(count: number, divisor: number, root: boolean): number {
    if (typeof this.sum === 'number') return NaN;
    const n = BigInt(count);
    const spread = n * this.squares - this.sum * this.sum;
    return rounded(spread, n * BigInt(divisor), root ? this.scale : 2 * this.scale, root);
  }
}
