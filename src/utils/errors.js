class AppError extends Error {
  constructor(code, message, options) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = Boolean(options && options.retryable);
    this.ambiguous = Boolean(options && options.ambiguous);
  }
}

module.exports = { AppError };
