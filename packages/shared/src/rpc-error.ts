import { asRecord } from "./records.js";
export type RpcErrorValue = {
  code: number;
  message: string;
  data?: unknown;
  errorCode?: string;
};


function stableCode(error: Record<string, unknown> | null): string | undefined {
  const nested = asRecord(error?.data)?.errorCode;
  return typeof nested === "string" ? nested
    : typeof error?.errorCode === "string" ? error.errorCode : undefined;
}

/** Preserve wire data and copy only established fields, not arbitrary Error properties. */
export function rpcErrorToWire(error: unknown): RpcErrorValue {
  const value = asRecord(error);
  const errorCode = stableCode(value);
  const data = value?.data;
  return {
    code: typeof value?.code === "number" ? value.code : -32000,
    message: error instanceof Error ? error.message : String(error),
    data: errorCode && (data === undefined || asRecord(data))
      ? { ...asRecord(data), errorCode } : data,
    // Legacy scalar/array data keeps its shape, with an additive error code.
    ...(errorCode && data !== undefined && !asRecord(data) ? { errorCode } : {}),
  };
}

export function rpcErrorFromWire(value: RpcErrorValue): Error & {
  code: number; data?: unknown; errorCode?: string;
} {
  const errorCode = stableCode(value);
  return Object.assign(new Error(value.message), {
    code: value.code, data: value.data,
    ...(errorCode ? { errorCode } : {}),
  });
}
