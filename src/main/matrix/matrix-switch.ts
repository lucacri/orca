// Fork-only connector: on unless ORCA_MATRIX_CONNECTOR=0 (or false). Nothing loads until an account is linked.
export const MATRIX_CONNECTOR_ENV = 'ORCA_MATRIX_CONNECTOR'

export function matrixConnectorOn(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}
): boolean {
  const raw = env[MATRIX_CONNECTOR_ENV]?.trim().toLowerCase()
  return raw !== '0' && raw !== 'false'
}
