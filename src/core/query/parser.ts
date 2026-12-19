import { HttpError } from '../../errors.ts';
import type { CompareOp, FilterExpr, Literal } from '../../types.ts';
import { tokenize } from './lexer.ts';
import type { Token } from './lexer.ts';
import { MAX_FILTER_DEPTH, MAX_FILTER_NODES } from './validate.ts';

function fail(detail: string, pos: number): never {
  throw new HttpError(400, 'VALIDATION', `filter: ${detail} at position ${pos}`);
}

function describeToken(t: Token): string {
  switch (t.type) {
    case 'ident':
      return `identifier '${t.value}'`;
    case 'string':
      return 'string literal';
    case 'number':
      return `number ${t.value}`;
    case 'op':
      return `'${t.value}'`;
    case 'null':
      return "'null'";
    case 'bool':
      return `'${t.value}'`;
  }
}

const COMPARISON_OPS: ReadonlySet<string> = new Set(['==', '!=', '<', '<=', '>', '>=', '~']);

class Parser {
  private readonly tokens: Token[];
  private readonly end: number;
  private index = 0;
  private depth = 0;
  private nodes = 0;

  constructor(tokens: Token[], end: number) {
    this.tokens = tokens;
    this.end = end;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private advance(): Token {
    const token = this.tokens[this.index]!;
    this.index += 1;
    return token;
  }

  private peekOp(op: string): boolean {
    const t = this.peek();
    return t !== undefined && t.type === 'op' && t.value === op;
  }

  private enter(pos: number): void {
    this.depth += 1;
    if (this.depth > MAX_FILTER_DEPTH) {
      fail('expression too deeply nested', pos);
    }
  }

  private leave(): void {
    this.depth -= 1;
  }

  private node<T extends FilterExpr>(node: T, pos: number): T {
    this.nodes += 1;
    if (this.nodes > MAX_FILTER_NODES) {
      fail('expression too complex', pos);
    }
    return node;
  }

  parseTop(): FilterExpr {
    const expr = this.parseOr();
    const extra = this.peek();
    if (extra !== undefined) {
      fail(`unexpected token ${describeToken(extra)}`, extra.pos);
    }
    return expr;
  }

  private parseOr(): FilterExpr {
    let left = this.parseAnd();
    while (this.peekOp('||')) {
      const opTok = this.advance();
      const right = this.parseAnd();
      left = this.node({ kind: 'or', left, right }, opTok.pos);
    }
    return left;
  }

  private parseAnd(): FilterExpr {
    let left = this.parseUnary();
    while (this.peekOp('&&')) {
      const opTok = this.advance();
      const right = this.parseUnary();
      left = this.node({ kind: 'and', left, right }, opTok.pos);
    }
    return left;
  }

  private parseUnary(): FilterExpr {
    if (this.peekOp('!')) {
      const bang = this.advance();
      this.enter(bang.pos);
      try {
        const expr = this.parseUnary();
        return this.node({ kind: 'not', expr }, bang.pos);
      } finally {
        this.leave();
      }
    }
    if (this.peekOp('(')) {
      const open = this.advance();
      this.enter(open.pos);
      try {
        const expr = this.parseOr();
        const close = this.peek();
        if (close === undefined) fail("expected ')'", this.end);
        if (close.type !== 'op' || close.value !== ')') {
          fail(`expected ')' but found ${describeToken(close)}`, close.pos);
        }
        this.advance();
        return expr;
      } finally {
        this.leave();
      }
    }
    return this.parseComparison();
  }

  private parseComparison(): FilterExpr {
    const colTok = this.peek();
    if (colTok === undefined) fail('unexpected end of filter', this.end);
    if (colTok.type !== 'ident') {
      fail(`unexpected token ${describeToken(colTok)}`, colTok.pos);
    }
    const column = colTok.value;
    this.advance();

    const opTok = this.peek();
    if (opTok === undefined) fail('expected comparison operator', this.end);
    if (opTok.type !== 'op' || !COMPARISON_OPS.has(opTok.value)) {
      fail(`expected comparison operator but found ${describeToken(opTok)}`, opTok.pos);
    }
    const op = opTok.value;
    this.advance();

    if (op === '~') {
      const rhs = this.peek();
      if (rhs === undefined) fail("expected string literal after '~'", this.end);
      if (rhs.type !== 'string') {
        fail(`expected string literal after '~' but found ${describeToken(rhs)}`, rhs.pos);
      }
      this.advance();
      return this.node({ kind: 'contains', column, value: rhs.value }, colTok.pos);
    }

    const rhs = this.peek();
    if (rhs === undefined) fail('expected value', this.end);

    if (rhs.type === 'null') {
      if (op === '==' || op === '!=') {
        this.advance();
        return this.node({ kind: 'isNull', column, negated: op === '!=' }, colTok.pos);
      }
      fail(`null is only allowed with '==' or '!='`, rhs.pos);
    }

    if (rhs.type === 'string' || rhs.type === 'number' || rhs.type === 'bool') {
      this.advance();
      return this.node(
        {
          kind: 'cmp',
          column,
          op: op as CompareOp,
          value: rhs.value as Literal,
        },
        colTok.pos,
      );
    }

    fail(`expected value but found ${describeToken(rhs)}`, rhs.pos);
  }
}

export function parseFilter(input: string): FilterExpr {
  const tokens = tokenize(input);
  return new Parser(tokens, input.length).parseTop();
}
