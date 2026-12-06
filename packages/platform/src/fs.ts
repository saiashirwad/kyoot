import { effect, service } from "kyoot";
import type { Op as RowOp } from "kyoot";

export type Code =
  | "NotFound"
  | "AlreadyExists"
  | "PermissionDenied"
  | "NotADirectory"
  | "IsADirectory"
  | "NotEmpty"
  | "Other";

export type Name =
  | "readFile"
  | "writeFile"
  | "appendFile"
  | "readDir"
  | "stat"
  | "exists"
  | "mkdir"
  | "remove"
  | "rename";

export class FsError {
  readonly _tag = "FsError";
  readonly op: Name;
  readonly path: string;
  readonly code: Code;
  readonly message: string;
  constructor(op: Name, path: string, code: Code, message: string) {
    this.op = op;
    this.path = path;
    this.code = code;
    this.message = message;
  }
}

export interface Stat {
  readonly type: "file" | "directory" | "other";
  readonly size: number;
  readonly mtime: Date;
}

type Path = { readonly path: string };

export type Payload = {
  readFile: Path;
  writeFile: Path & { readonly data: string };
  appendFile: Path & { readonly data: string };
  readDir: Path;
  stat: Path;
  exists: Path;
  mkdir: Path & { readonly recursive: boolean };
  remove: Path & { readonly recursive: boolean };
  rename: Path & { readonly to: string };
};

export type Answer = {
  readFile: string;
  writeFile: void;
  appendFile: void;
  readDir: string[];
  stat: Stat;
  exists: boolean;
  mkdir: void;
  remove: void;
  rename: void;
};

type Failing = { fail: RowOp<FsError, never> };

export type FsRow = { [N in Name as `fs/${N}`]: RowOp<Payload[N], Answer[N]> };

// One effect per operation: handle or intercept all of them, or just the ones you care about.
export const ops = service("fs", {
  readFile: effect<Payload["readFile"], Answer["readFile"], Failing>(),
  writeFile: effect<Payload["writeFile"], Answer["writeFile"], Failing>(),
  appendFile: effect<Payload["appendFile"], Answer["appendFile"], Failing>(),
  readDir: effect<Payload["readDir"], Answer["readDir"], Failing>(),
  stat: effect<Payload["stat"], Answer["stat"], Failing>(),
  exists: effect<Payload["exists"], Answer["exists"], Failing>(),
  mkdir: effect<Payload["mkdir"], Answer["mkdir"], Failing>(),
  remove: effect<Payload["remove"], Answer["remove"], Failing>(),
  rename: effect<Payload["rename"], Answer["rename"], Failing>(),
});

// Handle every operation at once; one call, so the handlers can share state.
export const handle = ops.handle;

// Intercept only the operations given; the rest pass through untouched.
export const intercept = ops.intercept;

export const readFile = (path: string) => ops.readFile({ path });

export const writeFile = (path: string, data: string) => ops.writeFile({ path, data });

export const appendFile = (path: string, data: string) => ops.appendFile({ path, data });

export const readDir = (path: string) => ops.readDir({ path });

export const stat = (path: string) => ops.stat({ path });

export const exists = (path: string) => ops.exists({ path });

export const mkdir = (path: string, { recursive = false } = {}) => ops.mkdir({ path, recursive });

export const remove = (path: string, { recursive = false } = {}) => ops.remove({ path, recursive });

export const rename = (path: string, to: string) => ops.rename({ path, to });
