/** Small dense least squares for the shared-sighting adjustment. Columns can be in metres or radians. */
type Vector = number[];
type Matrix = Vector[];
type Residual = (parameters: Vector) => Vector;
const norm2 = (v: Vector) => v.reduce((sum, x) => sum + x * x, 0);

/** Numerical Jacobian stored by column. Both sides of a step use the same residual ordering. */
export function derivatives(parameters: Vector, residual: Residual): Matrix {
  const trial = [...parameters];
  return parameters.map((value, i) => {
    const step = 1e-6 * Math.max(1, Math.abs(value));
    trial[i] = value + step;
    const plus = residual(trial);
    trial[i] = value - step;
    const minus = residual(trial);
    trial[i] = value;
    return plus.map((x, j) => (x - minus[j]) / (2 * step));
  });
}

const dot = (a: Vector, b: Vector) => a.reduce((sum, x, i) => sum + x * b[i], 0);

function normalMatrix(columns: Matrix): Matrix {
  const matrix = columns.map(() => Array<number>(columns.length).fill(0));
  for (let i = 0; i < columns.length; i++) {
    for (let j = 0; j <= i; j++) matrix[i][j] = matrix[j][i] = dot(columns[i], columns[j]);
  }
  return matrix;
}

/** Diagonally scaled Cholesky, with a relative pivot threshold for numerical rank. */
function factor(matrix: Matrix, damping: number): Matrix | undefined {
  const lower = matrix.map(row => [...row]);
  for (let i = 0; i < lower.length; i++) {
    for (let j = 0; j <= i; j++) {
      let value = matrix[i][j];
      if (i === j) value += damping * Math.max(1e-8, value);
      for (let k = 0; k < j; k++) value -= lower[i][k] * lower[j][k];
      if (i === j && !(value > 1e-11 * Math.max(matrix[i][i], 1e-20))) return undefined;
      lower[i][j] = i === j ? Math.sqrt(value) : value / lower[j][j];
    }
  }
  return lower;
}

function forward(lower: Matrix, v: Vector): Vector {
  const result = [...v];
  for (let i = 0; i < result.length; i++) {
    for (let j = 0; j < i; j++) result[i] -= lower[i][j] * result[j];
    result[i] /= lower[i][i];
  }
  return result;
}

function solve(lower: Matrix, v: Vector): Vector {
  const result = forward(lower, v);
  for (let i = result.length - 1; i >= 0; i--) {
    for (let j = i + 1; j < result.length; j++) result[i] -= lower[j][i] * result[j];
    result[i] /= lower[i][i];
  }
  return result;
}

export interface Fit {
  parameters: Vector;
  cost: number;
  converged: boolean;
}

/** Levenberg–Marquardt. Failed or non-finite trial steps leave the last accepted state intact. */
export function leastSquares(initial: Vector, residual: Residual): Fit {
  let parameters = [...initial];
  let values = residual(parameters);
  let cost = norm2(values);
  let damping = 0.001;
  for (let iteration = 0; iteration < 100 && Number.isFinite(cost); iteration++) {
    const columns = derivatives(parameters, residual);
    const matrix = normalMatrix(columns);
    const gradient = columns.map(column => -dot(column, values));
    if (gradient.every((g, i) => Math.abs(g) <= 1e-7 * Math.max(1, Math.sqrt(matrix[i][i])))) return { parameters, cost, converged: true };
    let accepted = false;
    while (damping < 1e10) {
      const lower = factor(matrix, damping);
      if (lower) {
        const step = solve(lower, gradient);
        const trial = parameters.map((x, i) => x + step[i]);
        const next = residual(trial);
        const nextCost = norm2(next);
        if (nextCost < cost) {
          const converged = cost - nextCost < 1e-10 * (1 + cost);
          parameters = trial;
          values = next;
          cost = nextCost;
          if (converged) return { parameters, cost, converged };
          accepted = true;
          damping = Math.max(1e-10, damping / 3);
          break;
        }
      }
      damping *= 10;
    }
    if (!accepted) break;
  }
  return { parameters, cost, converged: false };
}

/** With whitened residuals, gᵀ(JᵀJ)⁻¹g is the variance of any scalar output with derivative g. */
export function covariance(parameters: Vector, residual: Residual): ((gradient: Vector) => number) | undefined {
  const lower = factor(normalMatrix(derivatives(parameters, residual)), 0);
  return lower ? gradient => norm2(forward(lower, gradient)) : undefined;
}
