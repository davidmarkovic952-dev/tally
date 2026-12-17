/** An error the API returns as-is: HTTP status, stable machine-readable code, message. */
export class LedgerError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new LedgerError(404, "not_found", `${what} not found`);
