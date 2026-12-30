import { Type } from "typebox";

export const computerUseToolDescriptions: Readonly<Record<string, string>> = {
  ComputerPermissions:
    "Check macOS Accessibility and Screen Recording permissions and helper availability for native Computer Use.",
  ComputerListApps:
    "List running GUI applications with their bundleId, pid, hidden state, and window count.",
  ComputerAppState:
    "Inspect an application window's accessibility tree, optional OCR visual refs, and optional screenshot stored as a Host Artifact.",
  ComputerLaunchApp:
    "Launch or locate a macOS application in the background without stealing focus (`activates: false`).",
  ComputerClick:
    "Click an element by accessibility ref or coordinates in a granted application window.",
  ComputerSecondaryClick:
    "Perform a secondary (right) click on an element ref or coordinates in a granted application window.",
  ComputerTypeText:
    "Type text into a granted application window or focused element ref.",
  ComputerPressKey:
    "Press a key or key shortcut in a granted application window.",
  ComputerSetValue:
    "Set the accessibility value of a target element ref in a granted application window.",
  ComputerScroll:
    "Scroll within a target element ref or coordinates in a granted application window.",
  ComputerDrag:
    "Drag between two coordinate points in a granted application window.",
  ComputerGrant:
    "Request macOS Accessibility / Screen Recording permission prompts. Always requires explicit user approval.",
};

export const computerUseToolParameters: Record<string, Parameters<typeof Type.Object>[0]> = {
  ComputerPermissions: {},
  ComputerListApps: {},
  ComputerAppState: {
    bundleId: Type.Optional(Type.String({ description: "Target application bundle identifier." })),
    pid: Type.Optional(Type.Number({ description: "Target application process id." })),
    includeScreenshot: Type.Optional(Type.Boolean({ description: "Capture and persist screenshot as a Host Artifact." })),
    includeOcr: Type.Optional(Type.Boolean({ description: "Include OCR visual element references." })),
  },
  ComputerLaunchApp: {
    bundleId: Type.String({ description: "Application bundle identifier to launch in the background." }),
  },
  ComputerClick: {
    ref: Type.Optional(Type.String({ description: "Accessibility or visual element ref." })),
    x: Type.Optional(Type.Number()),
    y: Type.Optional(Type.Number()),
    pid: Type.Optional(Type.Number()),
    bundleId: Type.Optional(Type.String()),
    button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
    clickCount: Type.Optional(Type.Number({ minimum: 1, maximum: 3 })),
    coordSpace: Type.Optional(Type.Union([Type.Literal("screenshot"), Type.Literal("screen")])),
  },
  ComputerSecondaryClick: {
    ref: Type.Optional(Type.String()),
    x: Type.Optional(Type.Number()),
    y: Type.Optional(Type.Number()),
    pid: Type.Optional(Type.Number()),
    bundleId: Type.Optional(Type.String()),
    coordSpace: Type.Optional(Type.Union([Type.Literal("screenshot"), Type.Literal("screen")])),
  },
  ComputerTypeText: {
    text: Type.String({ description: "Text to type." }),
    ref: Type.Optional(Type.String()),
    pid: Type.Optional(Type.Number()),
    bundleId: Type.Optional(Type.String()),
  },
  ComputerPressKey: {
    key: Type.String({ description: "Key name or shortcut, e.g. Return, Escape, cmd+s." }),
    pid: Type.Optional(Type.Number()),
    bundleId: Type.Optional(Type.String()),
  },
  ComputerSetValue: {
    ref: Type.String({ description: "Target accessibility element ref." }),
    value: Type.String({ description: "New value to set." }),
    pid: Type.Optional(Type.Number()),
    bundleId: Type.Optional(Type.String()),
  },
  ComputerScroll: {
    ref: Type.Optional(Type.String()),
    x: Type.Optional(Type.Number()),
    y: Type.Optional(Type.Number()),
    pid: Type.Optional(Type.Number()),
    bundleId: Type.Optional(Type.String()),
    direction: Type.Union([
      Type.Literal("up"),
      Type.Literal("down"),
      Type.Literal("left"),
      Type.Literal("right"),
    ]),
    amount: Type.Optional(Type.Number({ minimum: 1 })),
    coordSpace: Type.Optional(Type.Union([Type.Literal("screenshot"), Type.Literal("screen")])),
  },
  ComputerDrag: {
    fromX: Type.Number(),
    fromY: Type.Number(),
    toX: Type.Number(),
    toY: Type.Number(),
    pid: Type.Optional(Type.Number()),
    bundleId: Type.Optional(Type.String()),
    coordSpace: Type.Optional(Type.Union([Type.Literal("screenshot"), Type.Literal("screen")])),
  },
  ComputerGrant: {},
};
