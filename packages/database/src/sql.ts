/** The little the API needs from a database, so that it is not tied to one. */
export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
}
export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  /** Runs the statements in one transaction. */
  batch<T>(statements: SqlStatement[]): Promise<{ results: T[] }[]>;
}
