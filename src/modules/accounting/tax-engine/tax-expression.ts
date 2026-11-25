import Decimal from 'decimal.js';

/*
 * T2_TAX_RETURN: the formula language of the tax return templates.
 *
 * A SAFE evaluator: the text is tokenised and parsed here, evaluated
 * on Decimal, and never reaches eval / Function. Only numbers, the
 * operators + - * / && || ! < <= > >= == !=, parentheses and a fixed
 * list of functions exist. Box figures are read with V("6.16") (value
 * column) and T("6.16") (tax column).
 *
 * Functions: V T SUMV SUMT MAX MIN ABS ROUND IF POS NEG
 *   POS(x) = max(x, 0)    NEG(x) = max(-x, 0)
 *   IF(condition, a, b)   is lazy: only the chosen branch is evaluated
 *   ROUND(x, places)      half up
 */

export type ExprNode =
  | { type: 'num'; value: Decimal }
  | { type: 'str'; value: string }
  | { type: 'unary'; op: '-' | '!'; arg: ExprNode }
  | { type: 'binary'; op: BinaryOp; left: ExprNode; right: ExprNode }
  | { type: 'call'; name: string; args: ExprNode[] };

export type BinaryOp =
  '+' | '-' | '*' | '/' | '<' | '<=' | '>' | '>=' | '==' | '!=' | '&&' | '||';

export class ExpressionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly position: number = -1,
  ) {
    super(message);
    this.name = 'ExpressionError';
  }
}

export const MAX_EXPRESSION_LENGTH = 2000;
const MAX_DEPTH = 40;

export const FUNCTION_NAMES = [
  'V',
  'T',
  'SUMV',
  'SUMT',
  'MAX',
  'MIN',
  'ABS',
  'ROUND',
  'IF',
  'POS',
  'NEG',
] as const;

const ARITY: Record<string, { min: number; max: number }> = {
  V: { min: 1, max: 1 },
  T: { min: 1, max: 1 },
  SUMV: { min: 1, max: 40 },
  SUMT: { min: 1, max: 40 },
  MAX: { min: 2, max: 20 },
  MIN: { min: 2, max: 20 },
  ABS: { min: 1, max: 1 },
  ROUND: { min: 2, max: 2 },
  IF: { min: 3, max: 3 },
  POS: { min: 1, max: 1 },
  NEG: { min: 1, max: 1 },
};

type TokenType = 'num' | 'str' | 'id' | 'op' | 'lp' | 'rp' | 'comma' | 'end';

interface Token {
  type: TokenType;
  text: string;
  pos: number;
}

const TWO_CHAR_OPS = ['<=', '>=', '==', '!=', '&&', '||'];
const ONE_CHAR_OPS = ['+', '-', '*', '/', '<', '>', '!'];

function tokenize(source: string): Token[] {
  if (source.length > MAX_EXPRESSION_LENGTH) {
    throw new ExpressionError(
      'EXPRESSION_TOO_LONG',
      'The formula is too long.',
    );
  }

  const tokens: Token[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))
    ) {
      let j = i;

      while (j < source.length && /[0-9.]/.test(source[j])) j += 1;

      const text = source.slice(i, j);

      if (!/^(\d+(\.\d+)?|\.\d+)$/.test(text)) {
        throw new ExpressionError('BAD_NUMBER', `Bad number "${text}".`, i);
      }

      tokens.push({ type: 'num', text, pos: i });
      i = j;
      continue;
    }

    if (ch === '"' || ch === "'") {
      let j = i + 1;

      while (j < source.length && source[j] !== ch) j += 1;

      if (j >= source.length) {
        throw new ExpressionError(
          'UNTERMINATED_STRING',
          'A text value is not closed.',
          i,
        );
      }

      tokens.push({ type: 'str', text: source.slice(i + 1, j), pos: i });
      i = j + 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i;

      while (j < source.length && /[A-Za-z0-9_]/.test(source[j])) j += 1;

      tokens.push({ type: 'id', text: source.slice(i, j), pos: i });
      i = j;
      continue;
    }

    const two = source.slice(i, i + 2);

    if (TWO_CHAR_OPS.includes(two)) {
      tokens.push({ type: 'op', text: two, pos: i });
      i += 2;
      continue;
    }

    if (ONE_CHAR_OPS.includes(ch)) {
      tokens.push({ type: 'op', text: ch, pos: i });
      i += 1;
      continue;
    }

    if (ch === '(') {
      tokens.push({ type: 'lp', text: ch, pos: i });
      i += 1;
      continue;
    }

    if (ch === ')') {
      tokens.push({ type: 'rp', text: ch, pos: i });
      i += 1;
      continue;
    }

    if (ch === ',') {
      tokens.push({ type: 'comma', text: ch, pos: i });
      i += 1;
      continue;
    }

    throw new ExpressionError(
      'UNEXPECTED_CHARACTER',
      `Unexpected character "${ch}".`,
      i,
    );
  }

  tokens.push({ type: 'end', text: '', pos: source.length });

  return tokens;
}

class Parser {
  private index = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): ExprNode {
    const node = this.parseOr();

    if (this.peek().type !== 'end') {
      throw new ExpressionError(
        'UNEXPECTED_TOKEN',
        `Unexpected "${this.peek().text}".`,
        this.peek().pos,
      );
    }

    return node;
  }

  private peek(): Token {
    return this.tokens[this.index];
  }

  private next(): Token {
    const token = this.tokens[this.index];

    this.index += 1;

    return token;
  }

  private isOp(...ops: string[]): boolean {
    const token = this.peek();

    return token.type === 'op' && ops.includes(token.text);
  }

  private enter(): void {
    this.depth += 1;

    if (this.depth > MAX_DEPTH) {
      throw new ExpressionError(
        'TOO_DEEP',
        'The formula is nested too deeply.',
      );
    }
  }

  private leave(): void {
    this.depth -= 1;
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd();

    while (this.isOp('||')) {
      this.next();
      left = { type: 'binary', op: '||', left, right: this.parseAnd() };
    }

    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseCompare();

    while (this.isOp('&&')) {
      this.next();
      left = { type: 'binary', op: '&&', left, right: this.parseCompare() };
    }

    return left;
  }

  private parseCompare(): ExprNode {
    const left = this.parseAdd();

    if (this.isOp('<', '<=', '>', '>=', '==', '!=')) {
      const op = this.next().text as BinaryOp;

      return { type: 'binary', op, left, right: this.parseAdd() };
    }

    return left;
  }

  private parseAdd(): ExprNode {
    let left = this.parseMul();

    while (this.isOp('+', '-')) {
      const op = this.next().text as BinaryOp;

      left = { type: 'binary', op, left, right: this.parseMul() };
    }

    return left;
  }

  private parseMul(): ExprNode {
    let left = this.parseUnary();

    while (this.isOp('*', '/')) {
      const op = this.next().text as BinaryOp;

      left = { type: 'binary', op, left, right: this.parseUnary() };
    }

    return left;
  }

  private parseUnary(): ExprNode {
    if (this.isOp('-', '!')) {
      const op = this.next().text as '-' | '!';

      this.enter();

      const arg = this.parseUnary();

      this.leave();

      return { type: 'unary', op, arg };
    }

    return this.parsePrimary();
  }

  private parsePrimary(): ExprNode {
    const token = this.next();

    if (token.type === 'num')
      return { type: 'num', value: new Decimal(token.text) };
    if (token.type === 'str') return { type: 'str', value: token.text };

    if (token.type === 'lp') {
      this.enter();

      const inner = this.parseOr();

      this.leave();

      if (this.next().type !== 'rp') {
        throw new ExpressionError(
          'MISSING_PAREN',
          'A closing parenthesis is missing.',
          token.pos,
        );
      }

      return inner;
    }

    if (token.type === 'id') {
      const name = token.text.toUpperCase();

      if (this.peek().type !== 'lp') {
        throw new ExpressionError(
          'UNKNOWN_NAME',
          `"${token.text}" is not a function; box figures are read with V("key") or T("key").`,
          token.pos,
        );
      }

      if (!(name in ARITY)) {
        throw new ExpressionError(
          'UNKNOWN_FUNCTION',
          `Unknown function ${token.text}.`,
          token.pos,
        );
      }

      this.next();
      this.enter();

      const args: ExprNode[] = [];

      if (this.peek().type !== 'rp') {
        args.push(this.parseOr());

        while (this.peek().type === 'comma') {
          this.next();
          args.push(this.parseOr());
        }
      }

      this.leave();

      if (this.next().type !== 'rp') {
        throw new ExpressionError(
          'MISSING_PAREN',
          'A closing parenthesis is missing.',
          token.pos,
        );
      }

      const arity = ARITY[name];

      if (args.length < arity.min || args.length > arity.max) {
        throw new ExpressionError(
          'BAD_ARITY',
          `${name} takes ${arity.min === arity.max ? String(arity.min) : `${arity.min}..${arity.max}`} argument(s).`,
          token.pos,
        );
      }

      if (
        ['V', 'T', 'SUMV', 'SUMT'].includes(name) &&
        args.some((a) => a.type !== 'str')
      ) {
        throw new ExpressionError(
          'BAD_REFERENCE',
          `${name} takes box keys in quotes, e.g. ${name}("6.16").`,
          token.pos,
        );
      }

      return { type: 'call', name, args };
    }

    throw new ExpressionError(
      'UNEXPECTED_TOKEN',
      `Unexpected "${token.text}".`,
      token.pos,
    );
  }
}

export function parseExpression(source: string): ExprNode {
  if (source.trim() === '') {
    throw new ExpressionError('EMPTY_EXPRESSION', 'The formula is empty.');
  }

  return new Parser(tokenize(source)).parse();
}

/* the box keys a formula reads, per column */
export function collectRefs(node: ExprNode): {
  value: string[];
  tax: string[];
} {
  const value = new Set<string>();
  const tax = new Set<string>();

  const walk = (n: ExprNode): void => {
    switch (n.type) {
      case 'unary':
        walk(n.arg);
        break;
      case 'binary':
        walk(n.left);
        walk(n.right);
        break;
      case 'call': {
        const keys = n.args.filter(
          (a): a is { type: 'str'; value: string } => a.type === 'str',
        );

        if (n.name === 'V' || n.name === 'SUMV')
          keys.forEach((k) => value.add(k.value));
        else if (n.name === 'T' || n.name === 'SUMT')
          keys.forEach((k) => tax.add(k.value));
        else n.args.forEach(walk);
        break;
      }
      default:
        break;
    }
  };

  walk(node);

  return { value: [...value], tax: [...tax] };
}

export interface EvalContext {
  /* the figure of a box column; a missing box / column is 0 */
  value(key: string): Decimal;
  tax(key: string): Decimal;
}

const ONE = new Decimal(1);
const ZERO = new Decimal(0);
const bool = (b: boolean): Decimal => (b ? ONE : ZERO);

export function evaluate(node: ExprNode, ctx: EvalContext): Decimal {
  switch (node.type) {
    case 'num':
      return node.value;
    case 'str':
      throw new ExpressionError(
        'TEXT_IN_ARITHMETIC',
        'A text value cannot be used as a number.',
      );
    case 'unary': {
      const a = evaluate(node.arg, ctx);

      return node.op === '-' ? a.negated() : bool(a.isZero());
    }
    case 'binary': {
      if (node.op === '&&') {
        const l = evaluate(node.left, ctx);

        return l.isZero() ? ZERO : bool(!evaluate(node.right, ctx).isZero());
      }

      if (node.op === '||') {
        const l = evaluate(node.left, ctx);

        return !l.isZero() ? ONE : bool(!evaluate(node.right, ctx).isZero());
      }

      const l = evaluate(node.left, ctx);
      const r = evaluate(node.right, ctx);

      switch (node.op) {
        case '+':
          return l.plus(r);
        case '-':
          return l.minus(r);
        case '*':
          return l.times(r);
        case '/':
          if (r.isZero())
            throw new ExpressionError('DIVISION_BY_ZERO', 'Division by zero.');

          return l.dividedBy(r);
        case '<':
          return bool(l.lt(r));
        case '<=':
          return bool(l.lte(r));
        case '>':
          return bool(l.gt(r));
        case '>=':
          return bool(l.gte(r));
        case '==':
          return bool(l.eq(r));
        default:
          return bool(!l.eq(r));
      }
    }
    default:
      return callFunction(node, ctx);
  }
}

function callFunction(
  node: { type: 'call'; name: string; args: ExprNode[] },
  ctx: EvalContext,
): Decimal {
  const keyOf = (n: ExprNode): string => (n.type === 'str' ? n.value : '');
  const nums = (): Decimal[] => node.args.map((a) => evaluate(a, ctx));

  switch (node.name) {
    case 'V':
      return ctx.value(keyOf(node.args[0]));
    case 'T':
      return ctx.tax(keyOf(node.args[0]));
    case 'SUMV':
      return node.args.reduce(
        (total, a) => total.plus(ctx.value(keyOf(a))),
        ZERO,
      );
    case 'SUMT':
      return node.args.reduce(
        (total, a) => total.plus(ctx.tax(keyOf(a))),
        ZERO,
      );
    case 'MAX':
      return Decimal.max(...nums());
    case 'MIN':
      return Decimal.min(...nums());
    case 'ABS':
      return evaluate(node.args[0], ctx).abs();
    case 'POS':
      return Decimal.max(evaluate(node.args[0], ctx), 0);
    case 'NEG':
      return Decimal.max(evaluate(node.args[0], ctx).negated(), 0);
    case 'ROUND': {
      const places = evaluate(node.args[1], ctx);

      if (!places.isInteger() || places.lt(0) || places.gt(8)) {
        throw new ExpressionError(
          'BAD_ROUND_PLACES',
          'ROUND takes 0 to 8 decimal places.',
        );
      }

      return evaluate(node.args[0], ctx).toDecimalPlaces(
        places.toNumber(),
        Decimal.ROUND_HALF_UP,
      );
    }
    case 'IF':
      return !evaluate(node.args[0], ctx).isZero()
        ? evaluate(node.args[1], ctx)
        : evaluate(node.args[2], ctx);
    default:
      throw new ExpressionError(
        'UNKNOWN_FUNCTION',
        `Unknown function ${node.name}.`,
      );
  }
}

/* parse + evaluate in one call (used by the preview / validation endpoints) */
export function evaluateSource(source: string, ctx: EvalContext): Decimal {
  return evaluate(parseExpression(source), ctx);
}
