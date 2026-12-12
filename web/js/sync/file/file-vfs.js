// Read-only async VFS for wa-sqlite that streams from a browser File
// object via file.slice() instead of materializing the whole DB into a
// single ArrayBuffer.
//
// Why this exists: loading the entire DB into one Uint8Array fails for LOA
// Logs encounters.db files in the multi-GB range, because that single
// buffer blows past Chrome's ArrayBuffer cap (~2 GB practical limit) and the
// read fails with NotReadableError. wa-sqlite supports async VFS with
// asyncify; SQLite only fetches the B-tree pages it needs for a query
// (typically a few MB even for a 4 GB DB), so file.slice() reads work fine.
//
// Read-only by design: the user's encounters.db file is never modified.
// jWrite, jTruncate and jDelete return SQLITE_READONLY so an accidental
// write attempt fails instead of modifying the file. jSync is a no-op that
// returns SQLITE_OK because nothing is ever dirty.

import { FacadeVFS } from "/sync/vendor/wa-sqlite/src/FacadeVFS.js";
import * as VFS from "/sync/vendor/wa-sqlite/src/VFS.js";

// Aligned 256 KB read-ahead chunks (capped at 16 MB per open file handle)
// turn sequential 4 KB SQLite B-tree page scans into 1 File.slice() IPC call
// per 64 pages instead of 64 separate calls. The cache belongs to the open
// handle entry and is discarded on jClose() so stale revisions never leak.
export const DEFAULT_VFS_BLOCK_SIZE = 256 * 1024;
export const DEFAULT_VFS_MAX_CACHED_BLOCKS = 64;

export class FileBackedVFS extends FacadeVFS {
  // Two maps mirror MemoryVFS pattern: one keyed by SQLite filename
  // (so SQLite can ask "do you have a file called X?"), one keyed by
  // the runtime fileId SQLite hands out at open time.
  mapNameToFile = new Map();
  mapIdToFile = new Map();

  constructor(name, module, options = {}) {
    super(name, module);
    this.blockSize = Math.max(4096, Math.trunc(Number(options.blockSize) || DEFAULT_VFS_BLOCK_SIZE));
    this.maxCachedBlocks = Math.max(
      0,
      Math.trunc(options.maxCachedBlocks ?? DEFAULT_VFS_MAX_CACHED_BLOCKS)
    );
  }

  static async create(name, module, registeredFiles = {}, options = {}) {
    const vfs = new FileBackedVFS(name, module, options);
    // Pre-register each name->File so SQLite open_v2(name) can find it
    // without hitting the filesystem. Caller passes:
    //   { "encounters.db": <File>, "encounters.db-journal": null, ... }
    for (const [pathname, file] of Object.entries(registeredFiles)) {
      vfs.mapNameToFile.set(pathname, file);
    }
    await vfs.isReady();
    return vfs;
  }

  setFile(pathname, file) {
    if (this.mapIdToFile.size > 0) {
      throw new Error("cannot replace a VFS file while SQLite has it open");
    }
    this.mapNameToFile.set(String(pathname || ""), file);
  }

  close() {
    for (const fileId of [...this.mapIdToFile.keys()]) {
      this.jClose(fileId);
    }
  }

  // Only jRead performs async File.slice() I/O. Keeping every other VFS
  // method synchronous lets FacadeVFS.hasAsyncMethod() skip Asyncify WASM
  // stack unwind/rewind overhead on locks, file-size checks, and opens.
  jOpen(filename, fileId, flags, pOutFlags) {
    // Strip any leading "file://" or directory prefix; FacadeVFS canonicalizes
    // the input but URL-style paths still need normalizing.
    const url = new URL(filename || "", "file:///");
    const pathname = url.pathname.replace(/^\/+/, "");
    const file = this.mapNameToFile.get(pathname);
    if (!file) {
      // SQLite probes for sidecar files (-journal, -wal, -shm) it doesn't
      // strictly need for read-only access. Refusing them is correct:
      // SQLite falls back to in-memory journaling.
      return VFS.SQLITE_CANTOPEN;
    }
    this.mapIdToFile.set(fileId, {
      file,
      pathname,
      flags,
      blockCache: new Map(),
    });
    pOutFlags.setInt32(0, flags, true);
    return VFS.SQLITE_OK;
  }

  jClose(fileId) {
    const entry = this.mapIdToFile.get(fileId);
    if (entry?.blockCache) entry.blockCache.clear();
    this.mapIdToFile.delete(fileId);
    return VFS.SQLITE_OK;
  }

  async #readAlignedBlock(entry, blockIndex, fileSize) {
    const cache = entry.blockCache;
    if (this.maxCachedBlocks > 0 && cache.has(blockIndex)) {
      const cached = cache.get(blockIndex);
      cache.delete(blockIndex);
      cache.set(blockIndex, cached);
      return cached;
    }
    const blockStart = blockIndex * this.blockSize;
    const blockEnd = Math.min(blockStart + this.blockSize, fileSize);
    const buffer = await entry.file.slice(blockStart, blockEnd).arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (this.maxCachedBlocks > 0) {
      if (cache.size >= this.maxCachedBlocks) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(blockIndex, bytes);
    }
    return bytes;
  }

  async jRead(fileId, pData, iOffset) {
    const entry = this.mapIdToFile.get(fileId);
    if (!entry) return VFS.SQLITE_IOERR;
    const fileSize = entry.file.size;
    const bgn = Math.min(iOffset, fileSize);
    const end = Math.min(iOffset + pData.byteLength, fileSize);
    const nBytes = end - bgn;
    let bytesRead = 0;
    if (nBytes > 0) {
      if (this.maxCachedBlocks <= 0) {
        const buffer = await entry.file.slice(bgn, end).arrayBuffer();
        const bytes = new Uint8Array(buffer);
        pData.set(bytes, 0);
        bytesRead = bytes.byteLength;
      } else {
        let cursor = bgn;
        while (cursor < end) {
          const blockIndex = Math.floor(cursor / this.blockSize);
          const blockStart = blockIndex * this.blockSize;
          const blockBytes = await this.#readAlignedBlock(entry, blockIndex, fileSize);
          const offsetInBlock = cursor - blockStart;
          const take = Math.min(end - cursor, blockBytes.byteLength - offsetInBlock);
          if (take <= 0) break;
          pData.set(blockBytes.subarray(offsetInBlock, offsetInBlock + take), bytesRead);
          cursor += take;
          bytesRead += take;
        }
      }
    }
    if (bytesRead < pData.byteLength) {
      // SQLite expects the buffer to be zero-padded when the read goes
      // past EOF, plus a SHORT_READ status so it knows to stop iterating.
      pData.fill(0, bytesRead);
      return VFS.SQLITE_IOERR_SHORT_READ;
    }
    return VFS.SQLITE_OK;
  }

  // Write paths refuse: this VFS is for reading user-supplied files ONLY.
  // A write attempt gets SQLITE_READONLY, which SQLite reports as an error.
  jWrite(_fileId, _pData, _iOffset) {
    return VFS.SQLITE_READONLY;
  }

  jTruncate(_fileId, _iSize) {
    return VFS.SQLITE_READONLY;
  }

  jSync(_fileId, _flags) {
    return VFS.SQLITE_OK;
  }

  jFileSize(fileId, pSize64) {
    const entry = this.mapIdToFile.get(fileId);
    if (!entry) return VFS.SQLITE_IOERR;
    pSize64.setBigInt64(0, BigInt(entry.file.size), true);
    return VFS.SQLITE_OK;
  }

  jLock(_fileId, _lockType) {
    return VFS.SQLITE_OK;
  }

  jUnlock(_fileId, _lockType) {
    return VFS.SQLITE_OK;
  }

  jCheckReservedLock(_fileId, pResOut) {
    // No reserved locks because no writers ever run on this VFS.
    pResOut.setInt32(0, 0, true);
    return VFS.SQLITE_OK;
  }

  jFileControl(_fileId, _op, _pArg) {
    // Don't claim to support any file controls. SQLite tries a handful
    // of optional ones (e.g. SQLITE_FCNTL_PRAGMA) and accepts NOTFOUND
    // gracefully.
    return VFS.SQLITE_NOTFOUND;
  }

  jSectorSize(_fileId) {
    // Default page size is fine. SQLite picks its own page size from the DB
    // header on first read.
    return 0;
  }

  jDeviceCharacteristics(_fileId) {
    // SQLITE_IOCAP_IMMUTABLE = 0x00002000. Tells SQLite the file is
    // never going to change, which lets it skip a few cache-coherency
    // operations and treat reads as cacheable.
    return 0x00002000;
  }

  jDelete(_name, _syncDir) {
    return VFS.SQLITE_READONLY;
  }

  jAccess(name, _flags, pResOut) {
    const url = new URL(name || "", "file:///");
    const pathname = url.pathname.replace(/^\/+/, "");
    pResOut.setInt32(0, this.mapNameToFile.has(pathname) ? 1 : 0, true);
    return VFS.SQLITE_OK;
  }

  jFullPathname(name, pOut) {
    // Identity transform because this VFS has no directory tree.
    const { read, written } = new TextEncoder().encodeInto(name, pOut);
    if (read < name.length || written >= pOut.length) return VFS.SQLITE_IOERR;
    pOut[written] = 0;
    return VFS.SQLITE_OK;
  }
}
