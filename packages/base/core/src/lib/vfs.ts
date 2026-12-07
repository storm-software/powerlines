/* -------------------------------------------------------------------

                   🗲 Storm Software - Powerlines

 This code was released as part of the Powerlines project. Powerlines
 is maintained by Storm Software under the Apache-2.0 license, and is
 free for commercial and private use. For more information, please visit
 our licensing page at https://stormsoftware.com/licenses/projects/powerlines.

 Website:                  https://stormsoftware.com
 Repository:               https://github.com/storm-software/powerlines
 Documentation:            https://docs.stormsoftware.com/projects/powerlines
 Contact:                  https://stormsoftware.com/contact

 SPDX-License-Identifier:  Apache-2.0

 ------------------------------------------------------------------- */

import * as capnp from "@stryke/capnp";
import { stringToUint8Array, uint8ArrayToString } from "@stryke/convert";
import { toArray } from "@stryke/convert/to-array";
import {
  readFileBuffer,
  readFileBufferSync,
  writeFileBuffer
} from "@stryke/fs/buffer";
import { existsSync } from "@stryke/fs/exists";
import {
  getResolutionCombinations,
  resolve,
  resolveSync
} from "@stryke/fs/resolve";
import { murmurhash } from "@stryke/hash";
import { getUnique } from "@stryke/helpers/get-unique";
import { appendPath } from "@stryke/path/append";
import { correctPath, stripStars } from "@stryke/path/correct-path";
import {
  findFileExtensionSafe,
  findFileName,
  findFilePath,
  hasFileExtension
} from "@stryke/path/file-path-fns";
import { globToRegex } from "@stryke/path/glob-to-regex";
import { isParentPath } from "@stryke/path/is-parent-path";
import { isAbsolutePath } from "@stryke/path/is-type";
import { joinPaths } from "@stryke/path/join";
import { replaceExtension, replacePath } from "@stryke/path/replace";
import { slash } from "@stryke/path/slash";
import { prettyBytes } from "@stryke/string-format/pretty-bytes";
import { isRegExp } from "@stryke/type-checks/is-regexp";
import { isSet } from "@stryke/type-checks/is-set";
import { isSetObject } from "@stryke/type-checks/is-set-object";
import { isSetString } from "@stryke/type-checks/is-set-string";
import { isString } from "@stryke/type-checks/is-string";
import { AssetGlob } from "@stryke/types/file";
import { match } from "bundle-require";
import { create, FlatCache } from "flat-cache";
import { Blob } from "node:buffer";
import { PathOrFileDescriptor } from "node:fs";
import { fileURLToPath } from "node:url";
import { FileId, FileMetadata, FileSystem } from "../../schemas/fs";
import { DEFAULT_EXTENSIONS } from "../constants/extensions";
import { replacePathTokens } from "../plugin-utils";
import { FileSystemStorageAdapter } from "../storage/file-system";
import { VirtualStorageAdapter } from "../storage/virtual";
import { Context } from "../types/context";
import {
  ResolveOptions,
  StorageAdapter,
  StoragePort,
  StoragePreset,
  VirtualFileMetadata,
  VirtualFileSystemInterface,
  WriteOptions
} from "../types/fs";
import { Logger } from "../types/logging";
import { format } from "./utilities/format";

interface StorageAdapterState {
  adapter: StorageAdapter;
  relativeKey: string;
  base: string;
}

function toFilePath(path: PathOrFileDescriptor): string {
  return correctPath(slash(path?.toString() || ".").replace(/^file:\/\//, ""));
}

function toUint8Array(view: NodeJS.ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

/**
 * Checks if a given file id is valid based on the specified prefix.
 *
 * @param id - The file ID to check.
 * @param prefix - The prefix to use for built-in files. Default is "powerlines".
 * @returns `true` if the file ID is valid, otherwise `false`.
 */
function isValidId(id: string, prefix = "powerlines"): boolean {
  return id.replace(/^\\0/, "").startsWith(`${prefix.replace(/:$/, "")}`);
}

/**
 * Formats a file id by removing the file extension and prepended runtime prefix.
 *
 * @param id - The file ID to format.
 * @param prefix - The prefix to use for built-in files. Default is "powerlines".
 * @returns The formatted file ID.
 */
function normalizeId(id: string, prefix = "powerlines"): string {
  // return `${prefix.replace(/:$/, "")}:${toFilePath(id)
  //   .replace(new RegExp(`^${prefix.replace(/:$/, "")}:`), "")
  //   .replace(/^\\0/, "")
  //   .replace(findFileDotExtensionSafe(toFilePath(id)), "")}`;

  return replaceExtension(toFilePath(id))
    .replace(/^\\0/, "")
    .replace(/^powerlines:/, "")
    .replace(new RegExp(`^${prefix.replace(/:$/, "")}:`), "");
}

/**
 * Normalizes a given path by resolving it against the project root, workspace root, and built-ins path.
 *
 * @param path - The path to normalize.
 * @param builtinsPath - The path to built-in files.
 * @param prefix - The prefix to use for built-in files. Default is "powerlines".
 * @returns The normalized path.
 */
function normalizePath(
  path: string,
  builtinsPath: string,
  prefix = "powerlines"
): string {
  if (!isSetString(path)) {
    if (!isString(path)) {
      throw new Error("Path type must be a string or a file descriptor");
    }
    throw new Error("Path cannot be empty");
  }

  return isAbsolutePath(path)
    ? path
    : isValidId(toFilePath(path), prefix)
      ? normalizeId(toFilePath(path), prefix).replace(
          new RegExp(`^${prefix.replace(/:$/, "")}:`),
          builtinsPath
        )
      : toFilePath(path);
}

/**
 * Normalizes glob patterns by resolving them against the workspace root.
 *
 * @param workspaceRoot - The root directory of the workspace.
 * @param patterns - The glob patterns to normalize.
 * @returns An array of normalized glob patterns.
 */
function normalizeGlobPatterns(
  workspaceRoot: string,
  patterns:
    string | Omit<AssetGlob, "output"> | (string | Omit<AssetGlob, "output">)[]
): string[] {
  return getUnique(
    toArray(patterns)
      .map(pattern => {
        if (
          isSetObject(pattern) &&
          (isSetString(pattern.input) || isSetString(pattern.glob))
        ) {
          return joinPaths(
            pattern.input || workspaceRoot,
            pattern.glob || "**/*"
          );
        } else if (!isSetString(pattern)) {
          return undefined;
        }

        return pattern;
      })
      .filter(isSetString)
  );
}

/**
 * Represents a virtual file system (VFS) that stores files and their associated metadata in virtual memory.
 *
 * @remarks
 * This class provides methods to manage virtual files, check their existence, retrieve their content, and manipulate the virtual file system. It allows for efficient file management and retrieval without relying on the actual file system.
 */
export class VirtualFileSystem implements VirtualFileSystemInterface {
  /**
   * An unstable storage property that can be used for testing or debugging purposes. This property is not intended for production use and may be removed or changed without warning in future releases.
   *
   * @internal
   */
  static unstable_storage: FileSystem | null = null;

  /**
   * A map of virtual file IDs to their associated metadata.
   */
  #metadata: Record<string, VirtualFileMetadata>;

  /**
   * A map of underlying file paths to their virtual file IDs.
   */
  #ids: Record<string, string>;

  /**
   * A map of virtual file IDs to their underlying file paths.
   */
  #paths: Record<string, string>;

  /**
   * The unified volume that combines the virtual file system with the real file system.
   *
   * @remarks
   * This volume allows for seamless access to both virtual and real files.
   */
  #storage: StoragePort;

  // /**
  //  * The resolver factory used during module resolution within the virtual file system.
  //  *
  //  * @see https://github.com/oxc-project/oxc-resolver
  //  */
  // #resolver!: ResolverFactory;

  /**
   * A cache for module resolution results.
   */
  #resolverCache!: FlatCache;

  /**
   * Indicator specifying if the virtual file system (VFS) is disposed
   */
  #isDisposed = false;

  /**
   * The context of the virtual file system.
   */
  #context: Context;

  /**
   * The file system's logger client utility.
   */
  #logger: Logger;

  /**
   * Normalizes a given module id by resolving it against the built-ins path.
   *
   * @param id - The module id to normalize.
   * @returns The normalized module id.
   */
  #normalizeId(id: string): string {
    let normalized = id;
    if (isParentPath(normalized, this.#context.builtinsPath)) {
      normalized = replacePath(normalized, this.#context.builtinsPath);
    }

    return normalizeId(
      normalized,
      this.#context.config.framework?.name ?? "powerlines"
    );
  }

  /**
   * Normalizes a given path by resolving it against the project root, workspace root, and built-ins path.
   *
   * @param path - The path to normalize.
   * @returns The normalized path.
   */
  #normalizePath(path: string): string {
    if (!isSetString(path)) {
      if (!isString(path)) {
        throw new Error("Path type must be a string or a file descriptor");
      }
      throw new Error("Path cannot be empty");
    }

    return normalizePath(
      path.includes("{") || path.includes("}")
        ? replacePathTokens(this.#context, path)
        : path,
      this.#context.builtinsPath,
      this.#context.config.framework?.name ?? "powerlines"
    );
  }

  /**
   * Gets the storage adapter and relative key for a given key.
   *
   * @remarks
   * The `key` can be either a path or a storage adapter name.
   *
   * @param key - The key to get the storage adapter for.
   * @returns The storage adapter and relative key for the given key.
   */
  #getStorage(key: string, preset?: StoragePreset): StorageAdapterState {
    const path = this.resolveSync(this.#normalizePath(key)) || key;
    for (const base of Object.keys(this.#storage)
      .filter(Boolean)
      .sort()
      .reverse()) {
      if (
        (path === base || isParentPath(path, base)) &&
        (!preset ||
          this.#storage[base]?.preset?.toLowerCase() === preset.toLowerCase())
      ) {
        return {
          base,
          relativeKey: replacePath(path, base),
          adapter: this.#storage[base]!
        };
      }
    }

    if (
      !preset ||
      this.#storage[""]?.preset?.toLowerCase() === preset.toLowerCase()
    ) {
      return {
        base: "",
        relativeKey: path,
        adapter: this.#storage[""]!
      };
    }

    this.#storage[path] =
      preset === "virtual"
        ? new VirtualStorageAdapter(this.#context, {
            base: path
          })
        : new FileSystemStorageAdapter(this.#context, {
            base: path
          });

    return {
      base: path,
      relativeKey: "",
      adapter: this.#storage[path]
    };
  }

  /**
   * Gets all storage adapters that match a given base key.
   *
   * @param base - The base key to match storage adapters against.
   * @param includeParent - Whether to include parent storage adapters.
   * @returns An array of storage adapters that match the given base key.
   */
  #getStorages(base = "", includeParent = false) {
    const baseKey = this.resolveSync(base) || base;

    return Object.keys(this.#storage)
      .sort()
      .reverse()
      .filter(
        key =>
          isParentPath(key, baseKey) ||
          (includeParent && isParentPath(baseKey, key)) ||
          (baseKey.includes("*") &&
            (isParentPath(stripStars(baseKey), key) ||
              globToRegex(replaceExtension(baseKey)).test(key)))
      )
      .map(key => ({
        relativeBase:
          baseKey.length > key.length ? baseKey.slice(key.length) : undefined,
        base: key,
        adapter: this.#storage[key]!
      }));
  }

  /**
   * A helper function to resolve modules in the virtual file system (VFS).
   *
   * @remarks
   * This function can be used to resolve modules relative to the project root directory.
   *
   * @example
   * ```ts
   * const resolved = await context.resolvePath("some-module", "/path/to/importer");
   * ```
   *
   * @param id - The module to resolve.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns A promise that resolves to the resolved module path.
   */
  #innerResolve = async (
    id: string,
    importer?: string,
    options: ResolveOptions = {}
  ): Promise<string | undefined> => {
    let path = id;
    if (path.includes("{") || path.includes("}")) {
      path = replacePathTokens(this.#context, path);
    }

    if (options.skipAlias !== true) {
      path = this.resolveAlias(path);
    }

    if (
      isAbsolutePath(path) &&
      (!options.isFile || !(await this.isDirectory(path)))
    ) {
      return path;
    }

    const resolverCacheKey = murmurhash({
      path: this.#normalizeId(path),
      importer,
      options
    });

    let result!: string | undefined;
    if (!this.#context.config.skipCache) {
      result = this.resolverCache.get<string | undefined>(resolverCacheKey);
      if (result) {
        return result;
      }
    }

    result = this.paths[this.#normalizeId(path)];
    if (!isSetString(result)) {
      const paths = options.paths ?? [];
      if (importer && !paths.includes(importer)) {
        paths.push(importer);
      }

      if (!importer) {
        paths.push(this.#context.config.cwd);
        paths.push(
          appendPath(this.#context.config.root, this.#context.config.cwd)
        );
        paths.push(
          appendPath(
            joinPaths(this.#context.config.root, "src"),
            this.#context.config.cwd
          )
        );
      }

      paths.push(
        ...(
          Object.keys(this.#context.tsconfig?.options?.paths ?? {})
            .filter(tsconfigPath =>
              path.startsWith(tsconfigPath.replace(/\*$/, ""))
            )
            .map(
              tsconfigPath =>
                this.#context.tsconfig?.options?.paths?.[tsconfigPath]
            )
            .flat()
            .filter(Boolean) as string[]
        ).map(tsconfigPath =>
          appendPath(tsconfigPath, this.#context.config.cwd)
        )
      );

      for (const combination of getResolutionCombinations(path, {
        paths: getUnique(paths)
      })) {
        const { relativeKey, adapter } = this.#getStorage(combination);
        if (await adapter.exists(relativeKey)) {
          result = combination;
          break;
        }
      }

      if (!isSetString(result)) {
        try {
          result = await resolve(path, { ...options, paths });
        } catch {
          // Do nothing
        }

        // A bare relative path (for example, `skills`) is treated as a package specifier above, so fall back to the base directories
        if (!isSetString(result) && !importer) {
          for (const base of getUnique(paths)) {
            const candidate = joinPaths(base, path);
            const { relativeKey, adapter } = this.#getStorage(candidate);
            if (await adapter.exists(relativeKey)) {
              result = candidate;
              break;
            }
          }
        }

        // if (!result) {
        //   let index = 0;
        //   do {
        //     const resolveResult = await this.resolver.async(
        //       (paths.length > index ? paths[index] : undefined) ||
        //         this.#context.config.root,
        //       path
        //     );
        //     if (resolveResult.path) {
        //       result = resolveResult.path;
        //     }

        //     index++;
        //   } while (!result && index < paths.length);
        // }
      }
    }

    if (isSetString(result)) {
      if (!this.#context.config.skipCache) {
        this.resolverCache.set(this.#normalizeId(path), result);
      }

      return result;
    }

    return undefined;
  };

  /**
   * A synchronous helper function to resolve modules using the Jiti resolver
   *
   * @remarks
   * This function can be used to resolve modules relative to the project root directory.
   *
   * @example
   * ```ts
   * const resolvedPath = context.resolveSync("some-module", "/path/to/importer");
   * ```
   *
   * @param id - The module to resolve.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns The resolved module path.
   */
  #innerResolveSync = (
    id: string,
    importer?: string,
    options: ResolveOptions = {}
  ): string | undefined => {
    let path = id;
    if (path.includes("{") || path.includes("}")) {
      path = replacePathTokens(this.#context, path);
    }

    if (options.skipAlias !== true) {
      path = this.resolveAlias(path);
    }

    if (
      isAbsolutePath(path) &&
      (!options.isFile || !this.isDirectorySync(path))
    ) {
      return path;
    }

    let result!: string | undefined;
    if (!this.#context.config.skipCache) {
      result = this.resolverCache.get<string | undefined>(
        this.#normalizeId(path)
      );
      if (isSetString(result)) {
        return result;
      }
    }

    result = this.paths[this.#normalizeId(path)];
    if (!isSetString(result)) {
      const paths = options.paths ?? [];
      if (importer && !paths.includes(importer)) {
        paths.push(importer);
      }

      if (!importer) {
        paths.push(this.#context.config.cwd);
        paths.push(
          appendPath(this.#context.config.root, this.#context.config.cwd)
        );
        paths.push(
          appendPath(
            joinPaths(this.#context.config.root, "src"),
            this.#context.config.cwd
          )
        );
      }

      paths.push(
        ...(
          Object.keys(this.#context.tsconfig?.options?.paths ?? {})
            .filter(tsconfigPath =>
              path.startsWith(tsconfigPath.replace(/\*$/, ""))
            )
            .map(
              tsconfigPath =>
                this.#context.tsconfig?.options?.paths?.[tsconfigPath]
            )
            .flat()
            .filter(Boolean) as string[]
        ).map(tsconfigPath =>
          appendPath(tsconfigPath, this.#context.config.cwd)
        )
      );

      for (const combination of getResolutionCombinations(path, { paths })) {
        const { relativeKey, adapter } = this.#getStorage(combination);
        if (adapter.existsSync(relativeKey)) {
          result = combination;
          break;
        }
      }

      if (!isSetString(result)) {
        try {
          result = resolveSync(path, { ...options, paths });
        } catch {
          // Do nothing
        }

        // A bare relative path (for example, `skills`) is treated as a package specifier above, so fall back to the base directories
        if (!isSetString(result) && !importer) {
          for (const base of getUnique(paths)) {
            const candidate = joinPaths(base, path);
            const { relativeKey, adapter } = this.#getStorage(candidate);
            if (adapter.existsSync(relativeKey)) {
              result = candidate;
              break;
            }
          }
        }

        // if (!result) {
        //   let index = 0;
        //   do {
        //     const resolveResult = this.resolver.sync(
        //       (paths.length > index ? paths[index] : undefined) ||
        //         this.#context.config.root,
        //       path
        //     );
        //     if (resolveResult.path) {
        //       result = resolveResult.path;
        //     }

        //     index++;
        //   } while (!result && index < paths.length);
        // }
      }
    }

    if (isSetString(result)) {
      if (!this.#context.config.skipCache) {
        this.resolverCache.set(this.#normalizeId(path), result);
      }

      return result;
    }

    return undefined;
  };

  /**
   * Creates a virtual file system (VFS) that is backed up to a Cap'n Proto message buffer.
   *
   * @param context - The context of the virtual file system, typically containing options and logging functions.
   * @returns A promise that resolves to a new virtual file system instance.
   */
  public static async create(context: Context): Promise<VirtualFileSystem> {
    context.trace(
      "Starting virtual file system (VFS) initialization processes..."
    );

    let result!: VirtualFileSystem;
    if (
      !context.config.skipCache &&
      existsSync(joinPaths(context.dataPath, "fs.bin"))
    ) {
      if (!VirtualFileSystem.unstable_storage) {
        context.debug("Reading virtual file system (VFS) from local storage");

        const buffer = await readFileBuffer(
          joinPaths(context.dataPath, "fs.bin")
        );

        const message = new capnp.Message(buffer, false);
        VirtualFileSystem.unstable_storage = message.getRoot(FileSystem);
      }

      const fs = VirtualFileSystem.unstable_storage;
      result = new VirtualFileSystem(context, fs);

      if (fs._hasStorage() && fs.storage.length > 0) {
        await Promise.all(
          fs.storage.values().map(async file => {
            if (file.path && file.code) {
              let id: FileId | undefined;
              if (fs._hasIds()) {
                id = fs.ids.find((fileId: FileId) => fileId.path === file.path);
              }

              let metadata: FileMetadata | undefined;
              if (fs._hasMetadata()) {
                metadata = fs.metadata.find(
                  (meta: FileMetadata) =>
                    meta.id === result.#normalizeId(id?.id ?? file.path)
                );
              }

              await result.write(file.path, file.code, {
                meta: {
                  id: result.#normalizeId(id?.id ?? metadata?.id ?? file.path),
                  type: metadata?.type || "normal",
                  properties: metadata?._hasProperties()
                    ? metadata?.properties.values().reduce(
                        (ret, kvp) => {
                          ret[kvp.key] = kvp.value;
                          return ret;
                        },
                        {} as Record<string, string>
                      )
                    : undefined,
                  timestamp: metadata?.timestamp
                }
              });
            }
          })
        );
      }
    } else {
      const message = new capnp.Message();
      result = new VirtualFileSystem(context, message.initRoot(FileSystem));
    }

    result.#logger.trace(
      "Successfully completed virtual file system (VFS) initialization."
    );

    return result;
  }

  /**
   * Synchronously creates a virtual file system (VFS) that is backed up to a Cap'n Proto message buffer.
   *
   * @param context - The context of the virtual file system, typically containing options and logging functions.
   * @returns A new virtual file system instance.
   */
  public static createSync(context: Context): VirtualFileSystem {
    context.trace(
      "Starting virtual file system (VFS) initialization processes..."
    );

    let result!: VirtualFileSystem;
    if (
      !context.config.skipCache &&
      existsSync(joinPaths(context.dataPath, "fs.bin"))
    ) {
      if (!VirtualFileSystem.unstable_storage) {
        context.debug("Reading virtual file system (VFS) from local storage");

        const buffer = readFileBufferSync(
          joinPaths(context.dataPath, "fs.bin")
        );

        const message = new capnp.Message(buffer, false);
        VirtualFileSystem.unstable_storage = message.getRoot(FileSystem);
      }

      const fs = VirtualFileSystem.unstable_storage;
      result = new VirtualFileSystem(context, fs);

      if (fs._hasStorage() && fs.storage.length > 0) {
        fs.storage.values().forEach(file => {
          if (file.path && file.code) {
            let id: FileId | undefined;
            if (fs._hasIds()) {
              id = fs.ids.find((fileId: FileId) => fileId.path === file.path);
            }

            let metadata: FileMetadata | undefined;
            if (fs._hasMetadata()) {
              metadata = fs.metadata.find(
                (meta: FileMetadata) =>
                  meta.id === result.#normalizeId(id?.id ?? file.path)
              );
            }

            result.writeSync(file.path, file.code, {
              meta: {
                id: result.#normalizeId(id?.id ?? metadata?.id ?? file.path),
                type: metadata?.type,
                properties: metadata?._hasProperties()
                  ? metadata?.properties.values().reduce(
                      (ret, kvp) => {
                        ret[kvp.key] = kvp.value;
                        return ret;
                      },
                      {} as Record<string, string>
                    )
                  : undefined,
                timestamp: metadata?.timestamp
              }
            });
          }
        });
      }
    } else {
      const message = new capnp.Message();
      result = new VirtualFileSystem(context, message.initRoot(FileSystem));
    }

    result.#logger.trace(
      "Successfully completed virtual file system (VFS) initialization."
    );

    return result;
  }

  /**
   * A map of file ids to their metadata.
   */
  public get metadata(): Record<string, VirtualFileMetadata> {
    return new Proxy(this.#metadata, {
      get: (target, prop: string) => {
        return target[this.#normalizeId(prop)];
      },
      set: (target, prop: string, value) => {
        target[this.#normalizeId(prop)] = value;
        return true;
      },
      deleteProperty: (target, prop: string) => {
        delete target[this.#normalizeId(prop)];
        return true;
      },
      has: (target, prop: string) => {
        return this.#normalizeId(prop) in target;
      },
      ownKeys: target => {
        return getUnique(
          Reflect.ownKeys(target).map(key => this.#normalizeId(key as string))
        );
      }
    });
  }

  /**
   * A map of file paths to their module ids.
   */
  public get ids(): Record<string, string> {
    return new Proxy(this.#ids, {
      get: (target, prop: string) => {
        return target[this.#normalizePath(prop)];
      },
      set: (target, prop: string, value) => {
        target[this.#normalizePath(prop)] = value;
        return true;
      },
      deleteProperty: (target, prop: string) => {
        delete target[this.#normalizePath(prop)];
        return true;
      },
      has: (target, prop: string) => {
        return this.#normalizePath(prop) in target;
      },
      ownKeys: target => {
        return getUnique(
          Reflect.ownKeys(target).map(key => this.#normalizePath(key as string))
        );
      }
    });
  }

  /**
   * A map of module ids to their file paths.
   */
  public get paths(): Record<string, string> {
    return new Proxy(this.#paths, {
      get: (target, prop: string) => {
        return this.#normalizeId(prop) in target
          ? target[this.#normalizeId(prop)]
          : undefined;
      },
      set: (target, prop: string, value) => {
        target[this.#normalizeId(prop)] = value;
        return true;
      },
      deleteProperty: (target, prop: string) => {
        delete target[this.#normalizeId(prop)];
        return true;
      },
      has: (target, prop: string) => {
        return this.#normalizeId(prop) in target;
      },
      ownKeys: target => {
        return getUnique(
          Reflect.ownKeys(target).map(key => this.#normalizeId(key as string))
        );
      }
    });
  }

  /**
   * Gets the resolver cache.
   */
  protected get resolverCache(): FlatCache {
    if (!this.#resolverCache) {
      this.#resolverCache = create({
        cacheId: "module-resolution",
        cacheDir: this.#context.cachePath,
        ttl: 2.5 * 60 * 1000,
        lruSize: 8000,
        persistInterval: 100
      });
    }

    return this.#resolverCache;
  }

  // /**
  //  * The resolver factory used during module resolution within the virtual file system.
  //  *
  //  * @remarks
  //  * This resolver is configured with the workspace root, project root, TypeScript configuration, alias mappings, and other resolution options specified in the context. It is lazily initialized on first access to optimize performance.
  //  *
  //  * @see https://github.com/oxc-project/oxc-resolver
  //  */
  // protected get resolver(): ResolverFactory {
  //   if (!this.#resolver) {
  //     this.#resolver = new ResolverFactory({
  //       roots: [
  //         this.#context.config.cwd,
  //         appendPath(
  //           this.#context.config.root,
  //           this.#context.config.cwd
  //         )
  //       ],
  //       tsconfig: {
  //         configFile: this.#context.tsconfig.tsconfigFilePath,
  //         references:
  //           this.#context.tsconfig.projectReferences &&
  //           this.#context.tsconfig.projectReferences.length > 0
  //             ? "auto"
  //             : undefined
  //       },
  //       alias: Object.fromEntries(
  //         Object.entries(this.#context.alias).map(([key, value]) => [
  //           key,
  //           [value]
  //         ])
  //       ),
  //       extensions: this.#context.config.resolve.extensions,
  //       mainFields: this.#context.config.resolve.mainFields,
  //       conditionNames: this.#context.config.resolve.conditions,
  //       symlinks: this.#context.config.resolve.preserveSymlinks,
  //       allowPackageExportsInDirectoryResolve: true
  //     });
  //   }

  //   return this.#resolver;
  // }

  /**
   * Creates a new instance of the {@link VirtualFileSystem}.
   *
   * @param context - The context of the virtual file system, typically containing options and logging functions.
   * @param fs - A buffer containing the serialized virtual file system data.
   */
  private constructor(context: Context, fs: FileSystem) {
    this.#context = context;
    this.#storage = { "": new FileSystemStorageAdapter(context) };

    if (isSetObject(this.#context.config.output.storage)) {
      this.#storage = {
        ...this.#storage,
        ...this.#context.config.output.storage
      };
    }

    this.#storage.virtual ??= new VirtualStorageAdapter(context, {
      base: "/_virtual"
    });

    this.#storage[this.#context.config.output.path] ??=
      new FileSystemStorageAdapter(context, {
        base: this.#context.config.output.path
      });

    if (
      this.#context.config.output.copy &&
      this.#context.config.output.copy.path
    ) {
      this.#storage[this.#context.config.output.copy.path] ??=
        new FileSystemStorageAdapter(context, {
          base: this.#context.config.output.copy.path
        });
    }

    if (this.#context.config.output.storage !== "fs") {
      this.#storage[this.#context.artifactsPath] ??= new VirtualStorageAdapter(
        context,
        {
          base: this.#context.artifactsPath
        }
      );
      this.#storage[this.#context.builtinsPath] ??= new VirtualStorageAdapter(
        context,
        {
          base: this.#context.builtinsPath
        }
      );
      this.#storage[this.#context.entryPath] ??= new VirtualStorageAdapter(
        context,
        {
          base: this.#context.entryPath
        }
      );
    }

    this.#metadata = {};
    if (fs._hasMetadata()) {
      this.#metadata = fs.metadata.values().reduce(
        (ret, metadata) => {
          ret[metadata.id] = {
            id: metadata.id,
            type: metadata.type,
            timestamp: metadata.timestamp ?? Date.now(),
            properties: metadata._hasProperties()
              ? metadata.properties.values().reduce(
                  (ret, item) => {
                    ret[item.key] = item.value;
                    return ret;
                  },
                  {} as Record<string, string>
                )
              : {}
          };

          return ret;
        },
        {} as Record<
          string,
          {
            id: string;
            type: string;
            timestamp: number;
            properties: Record<string, string>;
          }
        >
      );
    }

    this.#ids = {};
    this.#paths = {};

    if (fs._hasIds()) {
      this.#ids = fs.ids.values().reduce(
        (ret, identifier) => {
          ret[identifier.path] ??= identifier.id;

          return ret;
        },
        {} as Record<string, string>
      );

      this.#paths = fs.ids.values().reduce(
        (ret, identifier) => {
          ret[identifier.id] ??= identifier.path;
          return ret;
        },
        {} as Record<string, string>
      );
    }

    this.#logger = context.extendLogger({ category: "fs" });
  }

  /**
   * Asynchronously checks if a file exists in the virtual file system (VFS).
   *
   * @param path - The path to the file.
   * @returns A promise that resolves to `true` if the file exists, otherwise `false`.
   */
  public async exists(path: string): Promise<boolean> {
    const { relativeKey, adapter } = this.#getStorage(path);

    return adapter.exists(relativeKey);
  }

  /**
   * Synchronously checks if a file exists in the virtual file system (VFS).
   *
   * @param path - The path to the file.
   * @returns `true` if the file exists, otherwise `false`.
   */
  public existsSync(path: string): boolean {
    const { relativeKey, adapter } = this.#getStorage(path);

    return adapter.existsSync(relativeKey);
  }

  /**
   * Checks if a file is virtual in the virtual file system (VFS).
   *
   * @param path - The path to the file.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns `true` if the file is virtual, otherwise `false`.
   */
  public isVirtual(
    path: string,
    importer?: string | undefined,
    options?: ResolveOptions
  ): boolean {
    const resolved = this.resolveSync(path, importer, options);
    if (!isSetString(resolved)) {
      if (isSet(resolved)) {
        throw new Error(`Resolved path is not a string: ${String(resolved)}`);
      }
      return false;
    }

    return (
      this.#getStorage(resolved)?.adapter?.preset === "virtual" ||
      resolved.startsWith(
        `${this.#context.config.framework?.name ?? "powerlines"}:`
      ) ||
      path.startsWith(
        `${this.#context.config.framework?.name ?? "powerlines"}:`
      )
    );
  }

  /**
   * Checks if a path is a directory in the virtual file system (VFS).
   *
   * @param path - The path to check.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns `true` if the path is a directory, otherwise `false`.
   */
  public isDirectorySync(
    path: string,
    importer?: string | undefined,
    options?: ResolveOptions
  ): boolean {
    const resolved = this.resolveSync(path, importer, options);
    if (!isSetString(resolved)) {
      if (isSet(resolved)) {
        throw new Error(`Resolved path is not a string: ${String(resolved)}`);
      }
      return false;
    }

    return !!(
      this.existsSync(resolved) &&
      this.#getStorage(resolved)?.adapter?.isDirectorySync(resolved)
    );
  }

  /**
   * Checks if a path is a directory in the virtual file system (VFS).
   *
   * @param path - The path to check.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns `true` if the path is a directory, otherwise `false`.
   */
  public async isDirectory(
    path: string,
    importer?: string | undefined,
    options?: ResolveOptions
  ): Promise<boolean> {
    const resolved = await this.resolve(path, importer, options);
    if (!isSetString(resolved)) {
      if (isSet(resolved)) {
        throw new Error(`Resolved path is not a string: ${String(resolved)}`);
      }
      return false;
    }

    return !!(
      (await this.exists(resolved)) &&
      (await this.#getStorage(resolved)?.adapter?.isDirectory(resolved))
    );
  }

  /**
   * Checks if a path is a file in the virtual file system (VFS).
   *
   * @param path - The path to check.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns `true` if the path is a file, otherwise `false`.
   */
  public isFileSync(
    path: string,
    importer?: string | undefined,
    options?: ResolveOptions
  ): boolean {
    const resolved = this.resolveSync(path, importer, options);
    if (!isSetString(resolved)) {
      if (isSet(resolved)) {
        throw new Error(`Resolved path is not a string: ${String(resolved)}`);
      }
      return false;
    }

    return this.#getStorage(resolved)?.adapter?.isFileSync(resolved) ?? false;
  }

  /**
   * Checks if a path is a file in the virtual file system (VFS).
   *
   * @param path - The path to check.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns `true` if the path is a file, otherwise `false`.
   */
  public async isFile(
    path: string,
    importer?: string | undefined,
    options?: ResolveOptions
  ): Promise<boolean> {
    const resolved = await this.resolve(path, importer, options);
    if (!isSetString(resolved)) {
      if (isSet(resolved)) {
        throw new Error(`Resolved path is not a string: ${String(resolved)}`);
      }
      return false;
    }

    return (
      (await this.#getStorage(resolved)?.adapter?.isFile(resolved)) ?? false
    );
  }

  /**
   * Checks if a file Id must be resolved by the virtual file system (VFS).
   *
   * @remarks
   * Examples of file Ids that would be considered virtual include:
   * - Ids that start with the framework specific prefix (e.g. `powerlines:`)
   * - Ids that match a configured alias for virtual modules (returned true from {@link VirtualFileSystemInterface.isVirtual})
   *
   * @param path - The path or id of the file.
   * @param importer - An optional path to the importer module, used for resolving the file path.
   * @param options - Additional options for resolving the file path.
   * @returns `true` if the file is virtual, otherwise `false`.
   */
  public isResolvableId(
    path: string,
    importer?: string | undefined,
    options?: ResolveOptions
  ): boolean {
    return (
      path.startsWith(
        `${this.#context.config.framework?.name ?? "powerlines"}:`
      ) ||
      this.isVirtual(path, importer, options) ||
      this.isAlias(path) ||
      this.isTsconfigPath(path)
    );
  }

  /**
   * Lists files in a given path.
   *
   * @param path - The path to list files from.
   * @returns An array of file names in the specified path.
   */
  public listSync(path: string): string[] {
    let resolvedPath = path;
    if (resolvedPath.includes("*")) {
      this.#logger.warn(
        `Invoking "listSync" with a glob pattern is not supported. It is likely you meant to use "globSync". Path: ${path}`
      );
      resolvedPath = stripStars(resolvedPath);
    }

    return getUnique(
      this.#getStorages(resolvedPath, true)
        .map(storage =>
          storage.adapter.listSync(
            storage.relativeBase
              ? storage.base
                ? appendPath(storage.relativeBase, storage.base)
                : storage.relativeBase
              : storage.base
          )
        )
        .flat()
        .filter(Boolean)
    );
  }

  /**
   * Lists files in a given path.
   *
   * @param path - The path to list files from.
   * @returns An array of file names in the specified path.
   */
  public async list(path: string): Promise<string[]> {
    let resolvedPath = path;
    if (resolvedPath.includes("*")) {
      this.#logger.warn(
        `Invoking "list" with a glob pattern is not supported. It is likely you meant to use "glob". Path: ${path}`
      );
      resolvedPath = stripStars(resolvedPath);
    }

    return getUnique(
      (
        await Promise.all(
          this.#getStorages(resolvedPath, true).map(async storage =>
            storage.adapter.list(
              storage.relativeBase
                ? storage.base
                  ? appendPath(storage.relativeBase, storage.base)
                  : storage.relativeBase
                : storage.base
            )
          )
        )
      )
        .flat()
        .filter(Boolean)
    );
  }

  /**
   * Removes a file in the virtual file system (VFS).
   *
   * @param path - The path to create the directory at.
   */
  public async remove(path: string): Promise<void> {
    const normalizedPath = this.#normalizePath(path);
    this.#logger.trace(`Removing file: ${normalizedPath}`);

    const { relativeKey, adapter } = this.#getStorage(normalizedPath);

    if (hasFileExtension(normalizedPath)) {
      await adapter.remove(relativeKey);
    } else {
      await adapter.clear(relativeKey);
    }

    const id = this.#ids[normalizedPath];
    if (id && this.#metadata[id]) {
      delete this.#metadata[id];
      delete this.#ids[normalizedPath];
      delete this.#paths[id];
    }
  }

  /**
   * Removes a file in the virtual file system (VFS).
   *
   * @param path - The path to create the directory at.
   */
  public removeSync(path: string) {
    const normalizedPath = this.#normalizePath(path);
    this.#logger.trace(`Removing file: ${normalizedPath}`);

    const { relativeKey, adapter } = this.#getStorage(normalizedPath);

    if (hasFileExtension(normalizedPath)) {
      adapter.removeSync(relativeKey);
    } else {
      adapter.clearSync(relativeKey);
    }

    const id = this.#ids[normalizedPath];
    if (id && this.#metadata[id]) {
      delete this.#metadata[id];
      delete this.#ids[normalizedPath];
      delete this.#paths[id];
    }
  }

  /**
   * Glob files in the virtual file system (VFS) based on the provided pattern(s).
   *
   * @param patterns - A pattern (or multiple patterns) to use to determine the file paths to return
   * @returns An array of file paths matching the provided pattern(s)
   */
  public async glob(
    patterns:
      | string
      | Omit<AssetGlob, "output">
      | (string | Omit<AssetGlob, "output">)[]
  ): Promise<string[]> {
    const results: string[] = [];
    for (const pattern of normalizeGlobPatterns(
      this.#context.config.cwd,
      patterns
    )) {
      const normalized = this.#normalizePath(pattern);
      if (!/[*?[\]{}]/.test(normalized) && !normalized.includes("*")) {
        if (this.isDirectorySync(normalized)) {
          results.push(...(await this.list(normalized)));
        } else {
          const resolved = await this.resolve(normalized);
          if (resolved && !results.includes(resolved)) {
            results.push(resolved);
          }
        }
      } else {
        const absPattern = isAbsolutePath(normalized)
          ? normalized
          : this.#normalizePath(
              appendPath(normalized, this.#context.config.cwd)
            );

        await Promise.all(
          (await this.list(stripStars(absPattern))).map(async file => {
            if (globToRegex(absPattern).test(file)) {
              const resolved = await this.resolve(file);
              if (resolved && !results.includes(resolved)) {
                results.push(resolved);
              }
            }
          })
        );
      }
    }

    return results;
  }

  /**
   * Synchronously glob files in the virtual file system (VFS) based on the provided pattern(s).
   *
   * @param patterns - A pattern (or multiple patterns) to use to determine the file paths to return
   * @returns An array of file paths matching the provided pattern(s)
   */
  public globSync(
    patterns:
      | string
      | Omit<AssetGlob, "output">
      | (string | Omit<AssetGlob, "output">)[]
  ): string[] {
    const results: string[] = [];
    for (const pattern of normalizeGlobPatterns(
      this.#context.config.cwd,
      patterns
    )) {
      const normalized = this.#normalizePath(pattern);
      if (!/[*?[\]{}]/.test(normalized) && !normalized.includes("*")) {
        if (this.isDirectorySync(normalized)) {
          results.push(...this.listSync(normalized));
        } else {
          const resolved = this.resolveSync(normalized);
          if (resolved && !results.includes(resolved)) {
            results.push(resolved);
          }
        }
      } else {
        const absPattern = isAbsolutePath(normalized)
          ? normalized
          : this.#normalizePath(
              appendPath(normalized, this.#context.config.cwd)
            );

        const files = this.listSync(stripStars(absPattern));
        for (const file of files) {
          const regex = globToRegex(absPattern);
          if (regex.test(file)) {
            const resolved = this.resolveSync(file);
            if (resolved && !results.includes(resolved)) {
              results.push(resolved);
            }
          }
        }
      }
    }

    return results;
  }

  /**
   * Copies a file from one path to another in the virtual file system (VFS).
   *
   * @param srcPath - The source path to copy
   * @param destPath - The destination path to copy to
   */
  public async copy(
    srcPath: string | URL | Omit<AssetGlob, "output">,
    destPath: string | URL
  ) {
    const src = srcPath instanceof URL ? fileURLToPath(srcPath) : srcPath;
    const dest = destPath instanceof URL ? fileURLToPath(destPath) : destPath;

    if (
      (!isSetString(src) && (!isSetObject(src) || !isSetString(src.input))) ||
      !isSetString(dest)
    ) {
      return;
    }

    const sourceStr = isString(src)
      ? src
      : src.input
        ? src.input
        : this.#context.config.cwd;
    const source = await this.resolve(sourceStr);
    if (!source) {
      return;
    }

    if (
      this.isDirectorySync(source) ||
      (isSetString(src) && src.includes("*")) ||
      (isSetObject(src) && isSetString(src.glob))
    ) {
      await Promise.all(
        (await this.glob(src)).map(async file => {
          return this.copy(
            file,
            appendPath(replacePath(file, sourceStr), dest)
          );
        })
      );
    } else {
      const content = await this.read(source);
      if (content !== undefined) {
        await this.write(this.#normalizePath(dest), content, {
          skipFormat: true
        });
      }
    }
  }

  /**
   * Synchronously copies a file from one path to another in the virtual file system (VFS).
   *
   * @param srcPath - The source path to copy
   * @param destPath - The destination path to copy to
   */
  public copySync(
    srcPath: string | URL | Omit<AssetGlob, "output">,
    destPath: string | URL
  ) {
    const src = srcPath instanceof URL ? fileURLToPath(srcPath) : srcPath;
    const dest = destPath instanceof URL ? fileURLToPath(destPath) : destPath;

    if (
      (!isSetString(src) && (!isSetObject(src) || !isSetString(src.input))) ||
      !isSetString(dest)
    ) {
      return;
    }

    const sourceStr = isString(src)
      ? src
      : src.input
        ? src.input
        : this.#context.config.cwd;
    const source = this.resolveSync(sourceStr);
    if (!source) {
      return;
    }

    if (
      this.isDirectorySync(source) ||
      (isSetString(src) && src.includes("*")) ||
      (isSetObject(src) && isSetString(src.glob))
    ) {
      this.globSync(src).map(file => {
        return this.copySync(
          file,
          appendPath(findFilePath(replacePath(file, sourceStr)), dest)
        );
      });
    } else {
      const content = this.readSync(source);
      if (content !== undefined) {
        this.writeSync(
          this.#normalizePath(
            hasFileExtension(dest)
              ? dest
              : appendPath(findFileName(source), dest)
          ),
          content,
          { skipFormat: true }
        );
      }
    }
  }

  /**
   * Moves a file (or files) from one path to another in the virtual file system (VFS).
   *
   * @param srcPath - The source path to move
   * @param destPath - The destination path to move to
   */
  public async move(srcPath: string, destPath: string) {
    if (hasFileExtension(srcPath)) {
      await this.copy(srcPath, destPath);
      await this.remove(srcPath);
    } else {
      await Promise.all(
        (await this.list(srcPath)).map(async file => {
          await this.copy(file, destPath);
          await this.remove(file);
        })
      );
    }
  }

  /**
   * Synchronously moves a file (or files) from one path to another in the virtual file system (VFS).
   *
   * @param srcPath - The source path to move
   * @param destPath - The destination path to move to
   */
  public moveSync(srcPath: string, destPath: string) {
    if (hasFileExtension(srcPath)) {
      this.copySync(srcPath, destPath);
      this.removeSync(srcPath);
    } else {
      this.listSync(srcPath).forEach(file => {
        this.copySync(file, destPath);
        this.removeSync(file);
      });
    }
  }

  /**
   * Asynchronously reads a file from the virtual file system (VFS).
   *
   * @param path - The path or ID of the file to read.
   * @returns A promise that resolves to the contents of the file as a string, or undefined if the file does not exist.
   */
  public async read(path: string): Promise<string | undefined> {
    const filePath = await this.resolve(path, undefined, { isFile: true });
    if (!filePath || !this.existsSync(filePath)) {
      return undefined;
    }

    const { adapter } = this.#getStorage(filePath);
    this.#logger.trace(`Reading ${adapter.name} file: ${filePath}`);

    const result = await adapter.get(filePath);
    if (!result) {
      return undefined;
    }

    return !result
      ? undefined
      : isString(result)
        ? result
        : uint8ArrayToString(toUint8Array(result));
  }

  /**
   * Synchronously reads a file from the virtual file system (VFS).
   *
   * @param path - The path or ID of the file to read.
   * @returns The contents of the file as a string, or undefined if the file does not exist.
   */
  public readSync(path: string): string | undefined {
    const filePath = this.resolveSync(path, undefined, { isFile: true });
    if (!filePath || !this.existsSync(filePath)) {
      return undefined;
    }

    const { adapter } = this.#getStorage(filePath);
    this.#logger.trace(`Reading ${adapter.name} file: ${filePath}`);

    const result = adapter.getSync(filePath);
    if (!result) {
      return undefined;
    }

    return !result
      ? undefined
      : isString(result)
        ? result
        : uint8ArrayToString(toUint8Array(result));
  }

  /**
   * Asynchronously reads a file from the virtual file system (VFS) as a buffer.
   *
   * @param path - The path or ID of the file to read.
   * @returns A promise that resolves to the file contents as a buffer, or `undefined` if the file does not exist.
   */
  public async readBuffer(
    path: string
  ): Promise<NodeJS.ArrayBufferView | undefined> {
    const filePath = await this.resolve(path, undefined, { isFile: true });
    if (!filePath || !this.existsSync(filePath)) {
      return undefined;
    }

    const { adapter } = this.#getStorage(filePath);
    this.#logger.trace(`Reading ${adapter.name} file buffer: ${filePath}`);

    const result = await adapter.get(filePath);
    if (!result) {
      return undefined;
    }

    return isString(result) ? stringToUint8Array(result) : result;
  }

  /**
   * Synchronously reads a file from the virtual file system (VFS) as a buffer.
   *
   * @param path - The path or ID of the file to read.
   * @returns The file contents as a buffer, or `undefined` if the file does not exist.
   */
  public readBufferSync(path: string): NodeJS.ArrayBufferView | undefined {
    const filePath = this.resolveSync(path, undefined, { isFile: true });
    if (!filePath || !this.existsSync(filePath)) {
      return undefined;
    }

    const { adapter } = this.#getStorage(filePath);
    this.#logger.trace(`Reading ${adapter.name} file buffer: ${filePath}`);

    const result = adapter.getSync(filePath);
    if (!result) {
      return undefined;
    }

    return isString(result) ? stringToUint8Array(result) : result;
  }

  /**
   * Writes a file to the virtual file system (VFS).
   *
   * @param path - The path to the file.
   * @param data - The contents of the file.
   * @param options - Optional parameters for writing the file.
   * @returns A promise that resolves when the file is written.
   */
  public async write(
    path: string,
    data: string | NodeJS.ArrayBufferView = "",
    options: WriteOptions = {}
  ): Promise<void> {
    const meta = options.meta ?? {};
    const resolvedPath =
      (await this.resolve(this.#normalizePath(path))) || path;

    const { relativeKey, adapter } = this.#getStorage(
      resolvedPath,
      options.storage as StoragePreset
    );

    let code = data;
    if (isString(data)) {
      try {
        if (!options.skipFormat) {
          code = await format(this.#context, resolvedPath, data);
        }
      } catch (err) {
        // Only warn about formatting errors for certain file types
        if (
          DEFAULT_EXTENSIONS.includes(
            findFileExtensionSafe(resolvedPath, {
              fullExtension: false
            })
          )
        ) {
          this.#logger.warn(
            `Failed to format file ${resolvedPath} before writing: ${(err as Error).message}`
          );
        }
        code = data;
      }
    }

    this.#logger.trace(
      `Writing ${resolvedPath} to ${
        adapter.name === "virtual"
          ? "the virtual file system"
          : adapter.name === "file-system"
            ? "the local file system"
            : adapter.name
      } (size: ${prettyBytes(isString(code) ? new Blob(toArray(code)).size : code.byteLength)})`
    );

    const id = this.#normalizeId(meta.id || resolvedPath);
    this.metadata[id] = {
      type: "normal",
      timestamp: Date.now(),
      ...(this.metadata[id] ?? {}),
      ...meta
    } as VirtualFileMetadata;
    this.paths[id] = resolvedPath;
    this.ids[resolvedPath] = id;

    return adapter.set(relativeKey, code);
  }

  /**
   * Synchronously writes a file to the virtual file system (VFS).
   *
   * @param path - The file to write.
   * @param data - The contents of the file.
   * @param options - Optional parameters for writing the file.
   */
  public writeSync(
    path: string,
    data: string | NodeJS.ArrayBufferView = "",
    options: WriteOptions = {}
  ): void {
    const meta = options.meta ?? {};
    const resolvedPath = this.resolveSync(this.#normalizePath(path)) || path;

    const { relativeKey, adapter } = this.#getStorage(
      resolvedPath,
      options.storage as StoragePreset
    );

    this.#logger.trace(
      `Writing ${resolvedPath} file to ${
        adapter.name === "virtual"
          ? "the virtual file system"
          : adapter.name === "file-system"
            ? "the local file system"
            : adapter.name
      } (size: ${prettyBytes(isString(data) ? new Blob(toArray(data)).size : data.byteLength)})`
    );

    const id = this.#normalizeId(meta.id || resolvedPath);
    this.metadata[id] = {
      type: "normal",
      timestamp: Date.now(),
      ...(this.metadata[id] ?? {}),
      ...meta
    } as VirtualFileMetadata;
    this.paths[id] = resolvedPath;
    this.ids[resolvedPath] = id;

    return adapter.setSync(relativeKey, data);
  }

  /**
   * Synchronously creates a directory at the specified path.
   *
   * @param dirPath - The path of the directory to create.
   */
  public mkdirSync(dirPath: string) {
    return this.#getStorage(dirPath)?.adapter?.mkdirSync(dirPath);
  }

  /**
   * Creates a directory at the specified path.
   *
   * @param path - The path of the directory to create.
   */
  public async mkdir(path: string): Promise<void> {
    return this.#getStorage(path)?.adapter?.mkdir(path);
  }

  /**
   * Retrieves the metadata of a file in the virtual file system (VFS).
   *
   * @param pathOrId - The path or ID of the file to retrieve metadata for.
   * @returns The metadata of the file, or undefined if the file does not exist.
   */
  public getMetadata(pathOrId: string): VirtualFileMetadata | undefined {
    const id = this.ids[pathOrId] ?? pathOrId;

    return this.metadata[id];
  }

  /**
   * Resolves a given module ID using the configured aliases.
   *
   * @remarks
   * This function can be used to map module IDs to different paths based on the alias configuration.
   *
   * @param id - The module ID to resolve.
   * @returns The resolved module ID - after applying any configured aliases (this will be the same as the input ID if no aliases match).
   */
  public resolveAlias(id: string): string {
    let path = id;

    if (this.#context.config.resolve.alias) {
      if (
        Array.isArray(this.#context.config.resolve.alias) &&
        this.#context.config.resolve.alias.length > 0
      ) {
        const found = this.#context.config.resolve.alias.filter(
          alias =>
            (isSetString(alias.find) &&
              (alias.find === path || path.startsWith(`${alias.find}/`))) ||
            (isRegExp(alias.find) && alias.find.test(path))
        );
        if (found.length > 0) {
          const alias = found.reduce((ret, current) => {
            const retLength = isSetString(ret.find)
              ? ret.find.length
              : isRegExp(ret.find)
                ? ret.find.source.length
                : 0;
            const currentLength = isSetString(current.find)
              ? current.find.length
              : isRegExp(current.find)
                ? current.find.source.length
                : 0;

            return retLength > currentLength ? ret : current;
          });

          if (isSetString(alias.find)) {
            path = path.replace(
              new RegExp(`^${alias.find}`),
              alias.replacement
            );
          } else if (isRegExp(alias.find)) {
            path = path.replace(alias.find, alias.replacement);
          }
        }
      } else if (isSetObject(this.#context.config.resolve.alias)) {
        const found = Object.keys(
          this.#context.config.resolve.alias as Record<string, string>
        ).filter(key => key === path || path.startsWith(`${key}/`));
        if (found.length > 0) {
          const alias = found.reduce((ret, current) => {
            return ret.length > current.length ? ret : current;
          });

          path = path.replace(
            new RegExp(`^${alias}`),
            (this.#context.config.resolve.alias as Record<string, string>)[
              alias
            ]!
          );
        }
      }
    }

    return path;
  }

  /**
   * Checks if a given module ID is an alias.
   *
   * @remarks
   * This function can be used to determine if a module ID matches any configured aliases.
   *
   * @param id - The module ID to check.
   * @returns A boolean indicating whether the module ID is an alias.
   */
  public isAlias(id: string): boolean {
    const path = id;

    if (this.#context.config.resolve.alias) {
      if (
        Array.isArray(this.#context.config.resolve.alias) &&
        this.#context.config.resolve.alias.length > 0
      ) {
        return (
          this.#context.config.resolve.alias.filter(
            alias =>
              (isSetString(alias.find) &&
                (alias.find === path || path.startsWith(`${alias.find}/`))) ||
              (isRegExp(alias.find) && alias.find.test(path))
          ).length > 0
        );
      } else if (isSetObject(this.#context.config.resolve.alias)) {
        return (
          Object.keys(
            this.#context.config.resolve.alias as Record<string, string>
          ).filter(key => key === path || path.startsWith(`${key}/`)).length > 0
        );
      }
    }

    return false;
  }

  /**
   * Checks if a given module ID is a tsconfig path.
   *
   * @remarks
   * This function can be used to determine if a module ID matches any configured tsconfig paths.
   *
   * @param id - The module ID to check.
   * @returns A boolean indicating whether the module ID is a tsconfig path.
   */
  public isTsconfigPath(id: string): boolean {
    return !!(
      this.#context.tsconfig.options.paths &&
      Object.keys(this.#context.tsconfig.options.paths).length > 0 &&
      match(id, this.#context.resolvePatterns)
    );
  }

  /**
   * A helper function to resolve modules in the virtual file system (VFS).
   *
   * @remarks
   * This function can be used to resolve modules relative to the project root directory.
   *
   * @example
   * ```ts
   * const resolved = await context.resolvePath("some-module", "/path/to/importer");
   * ```
   *
   * @param id - The module to resolve.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns A promise that resolves to the resolved module path.
   */
  public async resolve(
    id: string,
    importer?: string,
    options: ResolveOptions = {}
  ): Promise<string | undefined> {
    const origResult = await this.#innerResolve(id, importer, options);
    if (origResult && options.isFile && (await this.isDirectory(origResult))) {
      const indexResult = await this.resolve(
        joinPaths(origResult, "index"),
        importer,
        options
      );
      if (indexResult) {
        return indexResult;
      }

      if (!hasFileExtension(origResult)) {
        for (const ext of DEFAULT_EXTENSIONS) {
          const extResult = await this.resolve(
            `${origResult}.${ext}`,
            importer,
            options
          );
          if (extResult) {
            return extResult;
          }
        }
      }

      return undefined;
    }

    return origResult;
  }

  /**
   * A synchronous helper function to resolve modules using the Jiti resolver
   *
   * @remarks
   * This function can be used to resolve modules relative to the project root directory.
   *
   * @example
   * ```ts
   * const resolvedPath = context.resolveSync("some-module", "/path/to/importer");
   * ```
   *
   * @param id - The module to resolve.
   * @param importer - An optional path to the importer module.
   * @param options - Additional resolution options.
   * @returns The resolved module path.
   */
  public resolveSync(
    id: string,
    importer?: string,
    options: ResolveOptions = {}
  ): string | undefined {
    const origResult = this.#innerResolveSync(id, importer, options);
    if (origResult && options.isFile && this.isDirectorySync(origResult)) {
      const indexResult = this.resolveSync(
        joinPaths(origResult, "index"),
        importer,
        options
      );
      if (indexResult) {
        return indexResult;
      }

      if (!hasFileExtension(origResult)) {
        for (const ext of DEFAULT_EXTENSIONS) {
          const extResult = this.resolveSync(
            `${origResult}.${ext}`,
            importer,
            options
          );
          if (extResult) {
            return extResult;
          }
        }
      }

      return undefined;
    }

    return origResult;
  }

  /**
   * Disposes of the virtual file system (VFS) by saving its state to disk.
   */
  public async dispose() {
    if (!this.#isDisposed) {
      this.#isDisposed = true;

      this.#logger.debug("Disposing virtual file system...");
      await this.remove(joinPaths(this.#context.dataPath, "fs.bin"));

      const message = new capnp.Message();
      const fs = message.initRoot(FileSystem);

      const storage = fs._initStorage(Object.keys(this.#paths).length);
      await Promise.all(
        Object.values(this.#paths).map(async (path, index) => {
          const code = await this.read(path);

          const fd = storage.get(index);
          fd.path = path;
          fd.code = code || "";
        })
      );

      const ids = fs._initIds(Object.keys(this.#ids).length);
      Object.entries(this.#ids)
        .filter(([, id]) => id)
        .forEach(([path, id], index) => {
          const fileId = ids.get(index);
          fileId.id = id;
          fileId.path = path;
        });

      const metadata = fs._initMetadata(Object.keys(this.#metadata).length);
      Object.entries(this.#metadata)
        .filter(([, value]) => value)
        .forEach(([id, value], index) => {
          const fileMetadata = metadata.get(index);
          fileMetadata.id = id;
          fileMetadata.type = value.type;
          fileMetadata.timestamp = value.timestamp ?? Date.now();

          if (value.properties) {
            const props = fileMetadata._initProperties(
              Object.keys(value.properties).length
            );
            Object.entries(value.properties)
              .filter(([, val]) => isSetString(val))
              .forEach(([key, val], index) => {
                const prop = props.get(index);
                prop.key = key;
                prop.value = val!;
              });
          }
        });

      await writeFileBuffer(
        joinPaths(this.#context.dataPath, "fs.bin"),
        message.toArrayBuffer()
      );

      if (!this.#context.config.skipCache) {
        this.resolverCache.save(true);
      }

      await Promise.all(
        this.#getStorages().map(async storage => storage.adapter.dispose())
      );

      this.#logger.trace("Virtual file system has been disposed.");
    }
  }

  /**
   * Asynchronously disposes of the virtual file system (VFS) by saving its state to disk.
   *
   * @remarks
   * This method is automatically called when the VFS instance is used within a `using` block, or can be manually invoked to ensure that the VFS state is saved and resources are cleaned up properly.
   */
  public async [Symbol.asyncDispose]() {
    return this.dispose();
  }
}
