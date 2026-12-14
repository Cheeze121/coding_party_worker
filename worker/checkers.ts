// Special judges: problems whose correct output is not unique.
// Each returns true when `got` is an accepted answer for `input`, given the
// reference answer `expected`. The checker name is stored in Problem.checker.

type SpecialChecker = (input: string, expected: string, got: string) => boolean;

const tokens = (s: string) => s.split(/\s+/).filter(Boolean);
const isInt = (t: string | undefined): t is string =>
  t !== undefined && /^-?\d+$/.test(t);

// 산타의 선물 배달: line 1 is the minimum total distance, then W lines of 1
// (산타, starts at (1,1)) or 2 (분신, starts at (N,N)). Any assignment is
// accepted if its distance equals both the printed total and the optimum.
const santaDelivery: SpecialChecker = (input, expected, got) => {
  const inp = tokens(input).map(Number);
  const [n, w] = inp;
  const best = Number(tokens(expected)[0]);
  const out = tokens(got);
  if (out.length !== w + 1 || !isInt(out[0]) || Number(out[0]) !== best) {
    return false;
  }
  let [sx, sy, cx, cy] = [1, 1, n, n];
  let total = 0;
  for (let k = 0; k < w; k++) {
    const x = inp[2 + 2 * k];
    const y = inp[3 + 2 * k];
    const who = out[1 + k];
    if (who === "1") {
      total += Math.abs(sx - x) + Math.abs(sy - y);
      [sx, sy] = [x, y];
    } else if (who === "2") {
      total += Math.abs(cx - x) + Math.abs(cy - y);
      [cx, cy] = [x, y];
    } else {
      return false;
    }
  }
  return total === best;
};

const SPECIAL: Record<string, SpecialChecker> = {
  "santa-delivery": santaDelivery,
};

export function isSpecialChecker(checker: string): boolean {
  return checker in SPECIAL;
}

export function runSpecialChecker(
  checker: string,
  input: string,
  expected: string,
  got: string,
): boolean {
  const fn = SPECIAL[checker];
  if (!fn) throw new Error(`unknown checker ${checker}`);
  return fn(input, expected, got);
}
