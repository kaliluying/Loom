import type { IpcMain, IpcMainInvokeEvent } from "electron";

/** The small registration surface shared by domain-specific IPC modules. */
export type IpcRegistrar = {
  readonly ipcMain: IpcMain;
  handle<TArgs extends unknown[], TResult>(
    channel: string,
    handler: (...args: TArgs) => Promise<TResult>,
  ): void;
  handleWithEvent<TArgs extends unknown[], TResult>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult>,
  ): void;
  assertMainWindowSender(event: IpcMainInvokeEvent): void;
};

/**
 * Wrap an {@link IpcRegistrar} so domain modules refresh lazy-booted handles
 * (such as Host/Sidecar) before each invocation without duplicating `handle` boilerplate.
 */
export function scopedRegistrar(
  registrar: IpcRegistrar,
  beforeInvoke: () => void,
): IpcRegistrar {
  return {
    ipcMain: registrar.ipcMain,
    handle: <TArgs extends unknown[], TResult>(
      channel: string,
      fn: (...args: TArgs) => Promise<TResult>,
    ) => {
      registrar.handle(channel, async (...args: TArgs) => {
        beforeInvoke();
        return fn(...args);
      });
    },
    handleWithEvent: <TArgs extends unknown[], TResult>(
      channel: string,
      fn: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult>,
    ) => {
      registrar.handleWithEvent(channel, async (event, ...args: TArgs) => {
        beforeInvoke();
        return fn(event, ...args);
      });
    },
    assertMainWindowSender: registrar.assertMainWindowSender,
  };
}
