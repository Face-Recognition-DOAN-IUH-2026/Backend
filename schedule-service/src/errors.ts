export class AppError extends Error {
  public statusCode: number;

  /** Khởi tạo instance AppError. */
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.name = this.constructor.name;
  }
}

export class BadRequestError extends AppError {
  /** Khởi tạo instance BadRequestError. */
  constructor(message = 'Bad request') {
    super(400, message);
  }
}

export class ForbiddenError extends AppError {
  /** Khởi tạo instance ForbiddenError. */
  constructor(message = 'Forbidden') {
    super(403, message);
  }
}

export class NotFoundError extends AppError {
  /** Khởi tạo instance NotFoundError. */
  constructor(message = 'Not found') {
    super(404, message);
  }
}

export class ConflictError extends AppError {
  /** Khởi tạo instance ConflictError. */
  constructor(message = 'Conflict') {
    super(409, message);
  }
}

export class ServiceUnavailableError extends AppError {
  /** Khởi tạo instance ServiceUnavailableError. */
  constructor(message = 'Service unavailable') {
    super(503, message);
  }
}
