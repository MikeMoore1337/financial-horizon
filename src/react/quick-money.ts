import { MAX_MINOR } from '../domain/accounts/money';
type Fraction = [bigint, bigint];
export function calculate(raw: string): number {
  if (raw.length > 96) throw Error('Максимум 96 символов');
  if (/[^\d.,()+*/\s-]/u.test(raw) || /\d\s+\d/u.test(raw))
    throw Error('Проверьте символы и пробелы между числами');
  const s = raw.replace(/\s+/gu, '').replaceAll(',', '.');
  let p = 0;
  function atom(depth: number): Fraction {
    if (depth > 8) throw Error('Максимум 8 уровней скобок');
    if (s[p] === '(') {
      p++;
      const result = sum(depth + 1);
      if (s[p++] !== ')') throw Error('Закройте скобку');
      return result;
    }
    const m = s.slice(p).match(/^\d+(?:\.\d{1,2})?/);
    if (!m) throw Error('Ожидается число');
    p += m[0].length;
    const [whole = '', fraction = ''] = m[0].split('.');
    return [BigInt(whole + fraction.padEnd(2, '0')), 100n];
  }
  function term(depth: number): Fraction {
    let [a, b] = atom(depth);
    while (s[p] === '*' || s[p] === '/') {
      const op = s[p++];
      const [c, d] = atom(depth);
      if (op === '/' && c === 0n) throw Error('Нельзя делить на ноль');
      [a, b] = op === '*' ? [a * c, b * d] : [a * d, b * c];
    }
    return [a, b];
  }
  function sum(depth: number): Fraction {
    let [a, b] = term(depth);
    while (s[p] === '+' || s[p] === '-') {
      const op = s[p++];
      const [c, d] = term(depth);
      a = a * d + (op === '+' ? 1n : -1n) * b * c;
      b *= d;
    }
    return [a, b];
  }
  let [a, b] = sum(0);
  if (p !== s.length) throw Error('Проверьте выражение. Допустимо до двух знаков после запятой');
  if (b < 0n) {
    a = -a;
    b = -b;
  }
  const minor = (a * 200n + b) / (2n * b);
  if (minor <= 0n) throw Error('Укажите положительную сумму');
  if (minor > BigInt(MAX_MINOR)) throw Error('Сумма превышает лимит');
  return Number(minor);
}
