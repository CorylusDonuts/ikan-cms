import { HttpError } from '../../errors.ts';
import { MAX_FILTER_TOKENS } from './validate.ts';

export type Token =
  | { type: 'ident'; value: string; pos: number }
  | { type: 'string'; value: string; pos: number }
  | { type: 'number'; value: number; pos: number }
  | {
      type: 'op';
      value: '==' | '!=' | '<' | '<=' | '>' | '>=' | '~' | '&&' | '||' | '!' | '(' | ')';
      pos: number;
    }
  | { type: 'null'; pos: number }
  | { type: 'bool'; value: boolean; pos: number };

type OpValue = Extract<Token, { type: 'op' }>['value'];

function fail(detail: string, pos: number): never {
  throw new HttpError(400, 'VALIDATION', `filter: ${detail} at position ${pos}`);
}

function push(tokens: Token[], token: Token): void {
  if (tokens.length >= MAX_FILTER_TOKENS) {
    fail('too many tokens', token.pos);
  }
  tokens.push(token);
}

function numberToken(text: string, pos: number): Token {
  const value = Number(text);
  if (!Number.isFinite(value)) {
    fail('number out of range', pos);
  }
  return { type: 'number', value, pos };
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

function isWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  const len = input.length;
  let i = 0;

  while (i < len) {
    const ch = input[i]!;

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(input[i]!)) i += 1;
      const value = input.slice(start, i);
      const lower = value.toLowerCase();
      if (lower === 'null') {
        push(tokens, { type: 'null', pos: start });
      } else if (lower === 'true') {
        push(tokens, { type: 'bool', value: true, pos: start });
      } else if (lower === 'false') {
        push(tokens, { type: 'bool', value: false, pos: start });
      } else {
        push(tokens, { type: 'ident', value, pos: start });
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < len) {
        const c = input[i]!;
        if (c === quote) {
          if (i + 1 < len && input[i + 1] === quote) {
            value += quote;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += c;
        i += 1;
      }
      if (!closed) fail('unterminated string', start);
      push(tokens, { type: 'string', value, pos: start });
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      while (i < len && isDigit(input[i]!)) i += 1;
      if (input[i] === '.' && i + 1 < len && isDigit(input[i + 1]!)) {
        i += 1;
        while (i < len && isDigit(input[i]!)) i += 1;
      }
      push(tokens, numberToken(input.slice(start, i), start));
      continue;
    }

    if (ch === '-') {
      if (i + 1 < len && isDigit(input[i + 1]!)) {
        const start = i;
        i += 1;
        while (i < len && isDigit(input[i]!)) i += 1;
        if (input[i] === '.' && i + 1 < len && isDigit(input[i + 1]!)) {
          i += 1;
          while (i < len && isDigit(input[i]!)) i += 1;
        }
        push(tokens, numberToken(input.slice(start, i), start));
        continue;
      }
      fail("unexpected character '-'", i);
    }

    const two = input.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      push(tokens, { type: 'op', value: two as OpValue, pos: i });
      i += 2;
      continue;
    }

    if (ch === '<' || ch === '>' || ch === '~' || ch === '!' || ch === '(' || ch === ')') {
      push(tokens, { type: 'op', value: ch as OpValue, pos: i });
      i += 1;
      continue;
    }

    fail(`unexpected character ${JSON.stringify(ch)}`, i);
  }

  return tokens;
}
