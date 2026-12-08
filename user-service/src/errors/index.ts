export class AppError extends Error {
  public statusCode: number;

  /** Khởi tạo instance AppError. */
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
    this.name = this.constructor.name;
  }
}

export class BadRequestError extends AppError {
  /** Khởi tạo instance BadRequestError. */
  constructor(message = 'Bad request') {
    super(message, 400);
  }
}

export class UnauthorizedError extends AppError {
  /** Khởi tạo instance UnauthorizedError. */
  constructor(message = 'Unauthorized') {
    super(message, 401);
  }
}

export class ForbiddenError extends AppError {
  /** Khởi tạo instance ForbiddenError. */
  constructor(message = 'Forbidden') {
    super(message, 403);
  }
}

export class NotFoundError extends AppError {
  /** Khởi tạo instance NotFoundError. */
  constructor(message = 'Not found') {
    super(message, 404);
  }
}

export class ConflictError extends AppError {
  /** Khởi tạo instance ConflictError. */
  constructor(message = 'Conflict') {
    super(message, 409);
  }
}

export class TooManyRequestsError extends AppError {
  /** Khởi tạo instance TooManyRequestsError. */
  constructor(message = 'Too many requests') {
    super(message, 429);
  }
}
