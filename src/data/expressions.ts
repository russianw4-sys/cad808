/**
 * Bezpečný tokenizer, recursive-descent parser a vyhodnocovač matematických výrazů.
 * NIKDY nepoužívá eval() ani new Function().
 */

export type ExpressionAst =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'identifier'; readonly name: string }
  | { readonly kind: 'unary'; readonly op: '+' | '-'; readonly operand: ExpressionAst }
  | {
      readonly kind: 'binary';
      readonly op: '+' | '-' | '*' | '/' | '^';
      readonly left: ExpressionAst;
      readonly right: ExpressionAst;
    }
  | { readonly kind: 'call'; readonly name: string; readonly args: readonly ExpressionAst[] };

type Token =
  | { readonly kind: 'number'; readonly value: number; readonly pos: number }
  | { readonly kind: 'ident'; readonly name: string; readonly pos: number }
  | { readonly kind: 'op'; readonly op: '+' | '-' | '*' | '/' | '^'; readonly pos: number }
  | { readonly kind: 'lparen'; readonly pos: number }
  | { readonly kind: 'rparen'; readonly pos: number }
  | { readonly kind: 'comma'; readonly pos: number }
  | { readonly kind: 'eof'; readonly pos: number };

const SAFE_CONSTANTS: Readonly<Record<string, number>> = {
  pi: Math.PI,
  PI: Math.PI,
};

const SAFE_FUNCTIONS: Readonly<Record<string, (...args: number[]) => number>> = {
  min: (...args) => {
    if (args.length < 1) throw new Error('Funkce min vyžaduje alespoň 1 argument.');
    return Math.min(...args);
  },
  max: (...args) => {
    if (args.length < 1) throw new Error('Funkce max vyžaduje alespoň 1 argument.');
    return Math.max(...args);
  },
  abs: (x = 0) => Math.abs(x),
  sqrt: (x = 0) => {
    if (x < 0) throw new Error('Odmocnina ze záporného čísla není definována.');
    return Math.sqrt(x);
  },
  sin: (x = 0) => Math.sin(x),
  cos: (x = 0) => Math.cos(x),
};

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i] ?? '';
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const start = i;
      let hasDot = false;
      while (i < input.length) {
        const c = input[i] ?? '';
        if (/[0-9]/.test(c)) {
          i += 1;
        } else if (c === '.' && !hasDot) {
          hasDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const raw = input.slice(start, i);
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw new Error(`Neplatné číslo "${raw}" na pozici ${start + 1}.`);
      }
      tokens.push({ kind: 'number', value, pos: start });
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < input.length && /[a-zA-Z0-9_]/.test(input[i] ?? '')) {
        i += 1;
      }
      tokens.push({ kind: 'ident', name: input.slice(start, i), pos: start });
      continue;
    }

    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^') {
      tokens.push({ kind: 'op', op: ch, pos: i });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', pos: i });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', pos: i });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', pos: i });
      i += 1;
      continue;
    }

    throw new Error(`Neočekávaný znak "${ch}" na pozici ${i + 1} ve výrazu "${input}".`);
  }

  tokens.push({ kind: 'eof', pos: input.length });
  return tokens;
}

class ExpressionParser {
  private readonly tokens: readonly Token[];
  private cursor = 0;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  parse(): ExpressionAst {
    const ast = this.parseAdditive();
    const trailing = this.peek();
    if (trailing.kind !== 'eof') {
      throw new Error(`Neočekávaný token na pozici ${trailing.pos + 1}.`);
    }
    return ast;
  }

  private peek(): Token {
    return this.tokens[this.cursor] ?? { kind: 'eof', pos: 0 };
  }

  private consume(): Token {
    const tok = this.peek();
    this.cursor += 1;
    return tok;
  }

  private parseAdditive(): ExpressionAst {
    let left = this.parseMultiplicative();
    while (true) {
      const tok = this.peek();
      if (tok.kind === 'op' && (tok.op === '+' || tok.op === '-')) {
        this.consume();
        const right = this.parseMultiplicative();
        left = { kind: 'binary', op: tok.op, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): ExpressionAst {
    let left = this.parsePower();
    while (true) {
      const tok = this.peek();
      if (tok.kind === 'op' && (tok.op === '*' || tok.op === '/')) {
        this.consume();
        const right = this.parsePower();
        left = { kind: 'binary', op: tok.op, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parsePower(): ExpressionAst {
    const base = this.parseUnary();
    const tok = this.peek();
    if (tok.kind === 'op' && tok.op === '^') {
      this.consume();
      const exponent = this.parsePower();
      return { kind: 'binary', op: '^', left: base, right: exponent };
    }
    return base;
  }

  private parseUnary(): ExpressionAst {
    const tok = this.peek();
    if (tok.kind === 'op' && (tok.op === '+' || tok.op === '-')) {
      this.consume();
      return { kind: 'unary', op: tok.op, operand: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExpressionAst {
    const tok = this.consume();
    if (tok.kind === 'number') {
      return { kind: 'number', value: tok.value };
    }

    if (tok.kind === 'ident') {
      if (this.peek().kind === 'lparen') {
        this.consume(); // '('
        const args: ExpressionAst[] = [];
        if (this.peek().kind !== 'rparen') {
          args.push(this.parseAdditive());
          while (this.peek().kind === 'comma') {
            this.consume();
            args.push(this.parseAdditive());
          }
        }
        if (this.peek().kind !== 'rparen') {
          throw new Error(`Chybí uzavírací závorka ")" ve volání funkce "${tok.name}".`);
        }
        this.consume(); // ')'
        if (!Object.prototype.hasOwnProperty.call(SAFE_FUNCTIONS, tok.name)) {
          throw new Error(`Nepovolená funkce "${tok.name}" ve výrazu.`);
        }
        return { kind: 'call', name: tok.name, args };
      }
      return { kind: 'identifier', name: tok.name };
    }

    if (tok.kind === 'lparen') {
      const inner = this.parseAdditive();
      if (this.peek().kind !== 'rparen') {
        throw new Error(`Chybí uzavírací závorka ")" pro "(" na pozici ${tok.pos + 1}.`);
      }
      this.consume();
      return inner;
    }

    throw new Error(`Neočekávaný začátek výrazu na pozici ${tok.pos + 1}.`);
  }
}

export function parseExpression(source: string): ExpressionAst {
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    throw new Error('Výraz nesmí být prázdný.');
  }
  const tokens = tokenize(trimmed);
  return new ExpressionParser(tokens).parse();
}

export function extractAstVariables(ast: ExpressionAst, out: Set<string> = new Set()): Set<string> {
  switch (ast.kind) {
    case 'number':
      return out;
    case 'identifier':
      if (!Object.prototype.hasOwnProperty.call(SAFE_CONSTANTS, ast.name)) {
        out.add(ast.name);
      }
      return out;
    case 'unary':
      return extractAstVariables(ast.operand, out);
    case 'binary':
      extractAstVariables(ast.left, out);
      return extractAstVariables(ast.right, out);
    case 'call':
      for (const arg of ast.args) {
        extractAstVariables(arg, out);
      }
      return out;
  }
}

export function extractExpressionVariables(source: string): string[] {
  const ast = parseExpression(source);
  return Array.from(extractAstVariables(ast));
}

export function evaluateAst(ast: ExpressionAst, scope: Readonly<Record<string, number>>): number {
  switch (ast.kind) {
    case 'number':
      return ast.value;
    case 'identifier': {
      if (Object.prototype.hasOwnProperty.call(SAFE_CONSTANTS, ast.name)) {
        return SAFE_CONSTANTS[ast.name] ?? 0;
      }
      if (!Object.prototype.hasOwnProperty.call(scope, ast.name)) {
        throw new Error(`Neznámý parametr "${ast.name}" ve výrazu.`);
      }
      const value = scope[ast.name];
      if (value === undefined || !Number.isFinite(value)) {
        throw new Error(`Parametr "${ast.name}" nemá platnou číselnou hodnotu.`);
      }
      return value;
    }
    case 'unary': {
      const value = evaluateAst(ast.operand, scope);
      return ast.op === '-' ? -value : value;
    }
    case 'binary': {
      const left = evaluateAst(ast.left, scope);
      const right = evaluateAst(ast.right, scope);
      switch (ast.op) {
        case '+':
          return left + right;
        case '-':
          return left - right;
        case '*':
          return left * right;
        case '/':
          if (right === 0) {
            throw new Error('Dělení nulou ve výrazu.');
          }
          return left / right;
        case '^':
          return Math.pow(left, right);
      }
    }
    case 'call': {
      const fn = SAFE_FUNCTIONS[ast.name];
      if (!fn) {
        throw new Error(`Nepovolená funkce "${ast.name}" ve výrazu.`);
      }
      const values = ast.args.map((arg) => evaluateAst(arg, scope));
      const result = fn(...values);
      if (!Number.isFinite(result)) {
        throw new Error(`Výsledek funkce "${ast.name}" není konečné číslo.`);
      }
      return result;
    }
  }
}

export function evaluateExpression(
  source: string,
  scope: Readonly<Record<string, number>>,
): number {
  const ast = parseExpression(source);
  const value = evaluateAst(ast, scope);
  if (!Number.isFinite(value)) {
    throw new Error(`Výraz "${source}" nevyhodnotil konečné číslo.`);
  }
  return value;
}
