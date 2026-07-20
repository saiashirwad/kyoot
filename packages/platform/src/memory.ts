import { Kyoot } from "kyoot";
import * as Fail from "kyoot/fail";
import type { Kyoot as K, Row as KyootRow } from "kyoot";
import type { Code, FsError, Name, Row as FsRow, Stat, handle as fsHandle } from "./fs.ts";

const EPOCH = new Date(0);

const resolve = (path: string): string => {
  const parts: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
};

const dirname = (path: string): string => {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
};

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const under = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

export const makeMemory =
  (
    handle: typeof fsHandle,
    FsErr: new (op: Name, path: string, code: Code, message: string) => FsError,
  ) =>
  (initial: Record<string, string> = {}) =>
  <A, S extends KyootRow & Partial<FsRow>>(k: K<A, S>) =>
    Kyoot.gen(function* () {
      const files = new Map<string, string>();
      const dirs = new Set(["/"]);
      const mkdirp = (dir: string) => {
        for (let d = dir; !dirs.has(d); d = dirname(d)) dirs.add(d);
      };
      for (const [path, data] of Object.entries(initial)) {
        const resolved = resolve(path);
        mkdirp(dirname(resolved));
        files.set(resolved, data);
      }

      type Raise = (code: Code, message: string) => never;
      const requireDir = (fail: Raise, dir: string) => {
        if (files.has(dir)) fail("NotADirectory", `${dir} is a file`);
        if (!dirs.has(dir)) fail("NotFound", `${dir} does not exist`);
      };
      const children = (dir: string) =>
        [...files.keys(), ...dirs]
          .filter((p) => p !== "/" && dirname(p) === dir)
          .map((p) => basename(p));
      const subtree = (root: string) =>
        [...files.keys(), ...dirs].filter((p) => p !== "/" && under(p, root));
      const write = (fail: Raise, path: string, data: string, append: boolean) => {
        requireDir(fail, dirname(path));
        if (dirs.has(path)) fail("IsADirectory", `${path} is a directory`);
        const before = append ? (files.get(path) ?? "") : "";
        files.set(path, before + data);
      };

      const op =
        <P extends { readonly path: string }, R>(
          name: Name,
          f: (p: P, path: string, fail: Raise) => R,
        ) =>
        (p: P) => {
          const fail: Raise = (code, message) => {
            throw new FsErr(name, p.path, code, message);
          };
          try {
            return f(p, resolve(p.path), fail);
          } catch (e) {
            if (e instanceof FsErr) return Fail.fail(e);
            throw e;
          }
        };

      const a = yield* k.pipe(
        handle({
          readFile: op("readFile", (_, path, fail) => {
            if (dirs.has(path)) fail("IsADirectory", `${path} is a directory`);
            return files.get(path) ?? fail("NotFound", `${path} does not exist`);
          }),
          writeFile: op(
            "writeFile",
            (p: { readonly path: string; readonly data: string }, path, fail) =>
              write(fail, path, p.data, false),
          ),
          appendFile: op(
            "appendFile",
            (p: { readonly path: string; readonly data: string }, path, fail) =>
              write(fail, path, p.data, true),
          ),
          readDir: op("readDir", (_, path, fail) => {
            requireDir(fail, path);
            return children(path);
          }),
          stat: op("stat", (_, path, fail): Stat => {
            const data = files.get(path);
            if (data !== undefined) return { type: "file", size: data.length, mtime: EPOCH };
            if (dirs.has(path)) return { type: "directory", size: 0, mtime: EPOCH };
            return fail("NotFound", `${path} does not exist`);
          }),
          exists: op("exists", (_, path) => files.has(path) || dirs.has(path)),
          mkdir: op(
            "mkdir",
            (p: { readonly path: string; readonly recursive: boolean }, path, fail) => {
              if (p.recursive) {
                if (files.has(path)) fail("AlreadyExists", `${path} exists`);
                for (let d = dirname(path); !dirs.has(d); d = dirname(d)) {
                  if (files.has(d)) fail("NotADirectory", `${d} is a file`);
                }
                mkdirp(path);
                return;
              }
              if (files.has(path) || dirs.has(path)) fail("AlreadyExists", `${path} exists`);
              requireDir(fail, dirname(path));
              dirs.add(path);
            },
          ),
          remove: op(
            "remove",
            (p: { readonly path: string; readonly recursive: boolean }, path, fail) => {
              if (files.delete(path)) return;
              if (!dirs.has(path)) fail("NotFound", `${path} does not exist`);
              if (!p.recursive && children(path).length > 0)
                fail("NotEmpty", `${path} is not empty`);
              for (const q of subtree(path)) {
                files.delete(q);
                dirs.delete(q);
              }
            },
          ),
          rename: op("rename", (p: { readonly path: string; readonly to: string }, path, fail) => {
            const to = resolve(p.to);
            requireDir(fail, dirname(to));
            if (!files.has(path) && !dirs.has(path)) fail("NotFound", `${path} does not exist`);
            if (to === path) return;
            if (dirs.has(path)) {
              if (under(to, path)) fail("Other", `${to} is inside ${path}`);
              if (files.has(to)) fail("NotADirectory", `${to} is a file`);
              if (children(to).length > 0) fail("NotEmpty", `${to} is not empty`);
            } else if (dirs.has(to)) {
              fail("IsADirectory", `${to} is a directory`);
            }
            for (const q of subtree(path)) {
              const moved = to + q.slice(path.length);
              const data = files.get(q);
              if (data !== undefined) {
                files.delete(q);
                files.set(moved, data);
              } else {
                dirs.delete(q);
                dirs.add(moved);
              }
            }
          }),
        }),
      );
      return [a, Object.fromEntries(files)] as const;
    });
