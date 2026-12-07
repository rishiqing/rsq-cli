import { isDeepStrictEqual } from 'node:util'
import { asObject, RsqError, type JsonObject } from './core.js'

export type FormulaDomain = 'workflow' | 'task' | 'datasheet'
export type Scalar = string | number | boolean | null
export type FormulaValue = Scalar | Scalar[]
export type FormulaReference = {
  path: string
  selectors: string[]
  fieldId: string
  code: string
  label: string
  type: 'number' | 'text' | 'boolean' | 'date' | 'value'
  array: boolean
  blankValue?: Scalar
  newFactor?: string
  stepId?: string
}
type Expr =
  | { kind: 'literal'; value: boolean | null | string }
  | { kind: 'reference'; selector: string }
  | { kind: 'unary'; operator: string; value: Expr }
  | { kind: 'binary'; operator: string; left: Expr; right: Expr }
  | { kind: 'call'; name: string; args: Expr[] }

const operators: Record<string, number> = { '||': 1, '&&': 2, '=': 3, '==': 3, '!=': 3, '>': 4, '<': 4, '>=': 4, '<=': 4, '&': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 }

function invalid(message: string, details?: JsonObject): never {
  throw new RsqError('INVALID_FORMULA', message, 2, details)
}
function evaluationError(message: string, details?: JsonObject): never {
  throw new RsqError('FORMULA_EVALUATION_FAILED', message, 2, details)
}

export function parseFormula(input: unknown): Expr {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096) invalid('公式表达式需要 1 至 4096 个字符。')
  const source = input
  const token = /\s+|\{\{[^{}\r\n]+\}\}|"(?:\\.|[^"\\\x00-\x1f])*"|'(?:\\.|[^'\\\x00-\x1f])*'|(?:\d+\.?\d*|\.\d+)|[A-Za-z][A-Za-z0-9_.]*|[<>!=]=|&&|\|\||[=,+*/<>()!&%-]/y
  let position = 0
  let current = ''
  let offset = 0
  let tokens = 0
  function next(): string {
    const previous = current
    current = ''
    while (position < source.length) {
      token.lastIndex = position
      const match = token.exec(source)
      if (!match) invalid('无法识别公式符号。字段请用 {{字段名}} 引用，文本请用双引号。', { offset: position })
      offset = position
      position = token.lastIndex
      if (match[0].trim()) {
        if (++tokens > 700) invalid('公式项过多，请将独立计算拆为其他公式字段。')
        current = match[0]
        break
      }
    }
    return previous
  }
  function consume(value: string) {
    if (current !== value) invalid('公式缺少 ' + value + '。', { offset })
    next()
  }
  function primary(depth: number): Expr {
    if (depth > 40) invalid('公式嵌套过深。')
    const value = next()
    if (value === '(') {
      const inner = expression(1, depth + 1)
      consume(')')
      return inner
    }
    if (value === '+' || value === '-' || value === '!') return { kind: 'unary', operator: value, value: primary(depth + 1) }
    if (value.startsWith('{{')) {
      const selector = value.slice(2, -2).trim()
      if (!selector) invalid('字段引用不能为空。')
      return { kind: 'reference', selector }
    }
    if (value.startsWith('"') || value.startsWith("'")) return { kind: 'literal', value }
    if (/^\d|^\.\d/.test(value)) return { kind: 'literal', value }
    const name = value.toUpperCase()
    if (/^[A-Za-z][A-Za-z0-9_.]*$/.test(value) && current === '(') {
      consume('(')
      const args: Expr[] = []
      if (peek() !== ')') {
        do {
          args.push(expression(1, depth + 1))
          if (peek() !== ',') break
          next()
        } while (true)
      }
      consume(')')
      return { kind: 'call', name, args }
    }
    if (name === 'TRUE' || name === 'FALSE' || name === 'NULL' || name === 'NIL') return { kind: 'literal', value: ['NULL', 'NIL'].includes(name) ? null : name === 'TRUE' }
    return invalid('公式缺少值或函数。字段请使用 {{字段名}}。', { offset, token: value })
  }
  function peek(): string { return current }
  function expression(minimum: number, depth: number): Expr {
    let left = primary(depth)
    while ((operators[current] ?? 0) >= minimum) {
      const operator = next()
      left = { kind: 'binary', operator, left, right: expression(operators[operator] + 1, depth + 1) }
    }
    return left
  }
  next()
  const output = expression(1, 0)
  if (current) invalid('公式末尾有多余内容。', { offset, token: current })
  return output
}

export function selectFormulaItem<T extends { selectors: string[]; path: string; fieldId: string }>(items: T[], selector: string): T {
  const matches = items.filter(item => item.selectors.includes(selector))
  if (matches.length !== 1) invalid(matches.length ? '字段引用有歧义，请使用完整路径或 ID。' : '当前资源中找不到可用的字段引用。', {
    reference: selector,
    candidates: matches.map(({ path, fieldId }) => ({ path, fieldId })),
  })
  return matches[0]!
}

function render(expr: Expr, domain: FormulaDomain, getReference: (selector: string) => string): string {
  const table = domain === 'datasheet'
  switch (expr.kind) {
    case 'reference': return getReference(expr.selector)
    case 'literal':
      if (expr.value === null) return table ? 'BLANK()' : 'nil'
      if (typeof expr.value === 'boolean') return table ? (expr.value ? 'TRUE()' : 'FALSE()') : String(expr.value)
      return expr.value
    case 'unary': return '(' + (expr.operator === '+' ? '' : expr.operator) + render(expr.value, domain, getReference) + ')'
    case 'binary': {
      const operator = ['=', '=='].includes(expr.operator) ? (table ? '=' : '==') : expr.operator
      const left = render(expr.left, domain, getReference), right = render(expr.right, domain, getReference)
      // A quotient in the formula input denotes decimal division in all three domains.
      return '(' + left + ' ' + operator + ' ' + (!table && operator === '/' ? '(' + right + ' * 1.0)' : right) + ')'
    }
    case 'call': {
      const name = !table && expr.name === 'TUPLE' ? 'tuple' : expr.name
      return name + '(' + expr.args.map(arg => render(arg, domain, getReference)).join(', ') + ')'
    }
  }
}

function sampleValue(raw: unknown, ref: FormulaReference): FormulaValue {
  const check = (value: unknown): Scalar => {
    if (value === null) return null
    const scalar = typeof value === 'string' || typeof value === 'boolean' ||
      typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
    if (!scalar || ref.type === 'number' && typeof value !== 'number' || ref.type === 'text' && typeof value !== 'string' ||
        ref.type === 'boolean' && typeof value !== 'boolean' || ref.type === 'date' && typeof value !== 'number' && typeof value !== 'string') {
      return evaluationError('样例值与字段类型不符。', { field: ref.path, type: ref.type })
    }
    return value as Scalar
  }
  if (ref.array || ref.type === 'value' && Array.isArray(raw)) {
    if (!Array.isArray(raw)) return evaluationError('列表引用需要数组样例；无数据时用 []。', { field: ref.path })
    return raw.map(check)
  }
  return check(raw)
}

export function compileFormula(domain: FormulaDomain, expression: unknown, available: FormulaReference[], inputCases: unknown) {
  const tree = parseFormula(expression)
  const referenceUses: FormulaReference[] = [], refs = new Map<string, FormulaReference>()
  const text = render(tree, domain, selector => {
    const ref = selectFormulaItem(available, selector)
    refs.set(selector, ref)
    referenceUses.push(ref)
    return ref.code
  })
  if (!Array.isArray(inputCases) || !inputCases.length) invalid('至少提供一个公式样例和预期结果。')
  const cases = inputCases.map((raw: unknown, index: number) => {
    const example = asObject(raw), name = String(example.name ?? '样例 ' + (index + 1))
    const provided = asObject(example.values), codes = new Map<string, FormulaValue>()
    try {
      for (const key of Object.keys(provided)) if (!refs.has(key)) invalid('样例包含表达式中未引用的字段。', { reference: key })
      for (const [selector, ref] of refs) {
        if (!Object.hasOwn(provided, selector)) invalid('样例缺少引用的字段值。', { reference: selector, field: ref.path })
        const value = sampleValue(provided[selector], ref)
        if (codes.has(ref.code) && !isDeepStrictEqual(codes.get(ref.code), value)) invalid('同一字段的别名提供了不同样例值。', { field: ref.path })
        codes.set(ref.code, value)
      }
      return { name, expected: example.expected, values: Object.fromEntries(codes), record: example.record }
    } catch (error) {
      if (error instanceof RsqError) throw new RsqError(error.code, error.message, error.exit, { ...error.details, example: name })
      throw error
    }
  })
  return { text, referenceUses: [...new Map(referenceUses.map(ref => [ref.code, ref])).values()], cases }
}
