import * as grpc from "@grpc/grpc-js";

export class HostServiceError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "HostServiceError";
    this.code = code;
  }
}

export class InvalidArgumentError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.INVALID_ARGUMENT, message);
    this.name = "InvalidArgumentError";
  }
}

export class NotFoundError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.NOT_FOUND, message);
    this.name = "NotFoundError";
  }
}

export class AlreadyExistsError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.ALREADY_EXISTS, message);
    this.name = "AlreadyExistsError";
  }
}

export class PermissionDeniedError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.PERMISSION_DENIED, message);
    this.name = "PermissionDeniedError";
  }
}

export class ResourceExhaustedError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.RESOURCE_EXHAUSTED, message);
    this.name = "ResourceExhaustedError";
  }
}

export class FailedPreconditionError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.FAILED_PRECONDITION, message);
    this.name = "FailedPreconditionError";
  }
}

export class UnimplementedError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.UNIMPLEMENTED, message);
    this.name = "UnimplementedError";
  }
}

export class UnauthenticatedError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.UNAUTHENTICATED, message);
    this.name = "UnauthenticatedError";
  }
}

export class CancelledError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.CANCELLED, message);
    this.name = "CancelledError";
  }
}

export class DeadlineExceededError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.DEADLINE_EXCEEDED, message);
    this.name = "DeadlineExceededError";
  }
}

export class UnavailableError extends HostServiceError {
  constructor(message: string) {
    super(grpc.status.UNAVAILABLE, message);
    this.name = "UnavailableError";
  }
}

export function toGrpcServiceError(error: unknown): grpc.ServiceError {
  const code =
    error instanceof HostServiceError ? error.code : grpc.status.INTERNAL;
  const message = error instanceof Error ? error.message : String(error);
  const serviceError: grpc.ServiceError = Object.assign(new Error(message), {
    code,
    details: message,
    metadata: new grpc.Metadata(),
  });
  return serviceError;
}
