/** An error from a database engine. Its message can quote data, so only `code` is ever logged. */
export class DriverError extends Error {
  override name = "DriverError";
  constructor(
    message: string,
    readonly code?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
