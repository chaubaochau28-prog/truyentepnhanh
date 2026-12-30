import JSZip from 'jszip';
import type { ScannedFile, StagedBatch } from '../types/transfer';
import { buildZipTimestampName, sanitizeZipName } from './format';

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
}

interface FileSystemFileEntryLike extends FileSystemEntryLike {
  file: (success: (file: File) => void, error?: (err: unknown) => void) => void;
}

interface FileSystemDirectoryReaderLike {
  readEntries: (
    success: (entries: FileSystemEntryLike[]) => void,
    error?: (err: unknown) => void
  ) => void;
}

interface FileSystemDirectoryEntryLike extends FileSystemEntryLike {
  createReader: () => FileSystemDirectoryReaderLike;
}

function readAllDirectoryEntries(
  reader: FileSystemDirectoryReaderLike
): Promise<FileSystemEntryLike[]> {
  return new Promise((resolve, reject) => {
    const all: FileSystemEntryLike[] = [];
    const readBatch = () => {
      reader.readEntries(
        (entries) => {
          if (entries.length === 0) {
            resolve(all);
          } else {
            all.push(...entries);
            // Chromium returns at most 100 entries per call; loop until empty
            readBatch();
          }
        },
        (err) => reject(err)
      );
    };
    readBatch();
  });
}

function readFileFromEntry(entry: FileSystemFileEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

async function traverseEntry(
  entry: FileSystemEntryLike,
  parentPath: string,
  out: ScannedFile[]
): Promise<void> {
  if (entry.isFile) {
    const file = await readFileFromEntry(entry as FileSystemFileEntryLike);
    const relativePath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    out.push({ file, relativePath });
  } else if (entry.isDirectory) {
    const dirEntry = entry as FileSystemDirectoryEntryLike;
    const reader = dirEntry.createReader();
    const children = await readAllDirectoryEntries(reader);
    const nextPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    for (const child of children) {
      await traverseEntry(child, nextPath, out);
    }
  }
}

/**
 * Recursively extracts files & folders from a DataTransfer object using webkitGetAsEntry().
 * Falls back safely to dataTransfer.files when webkitGetAsEntry is unavailable.
 */
export async function scanDataTransfer(dataTransfer: DataTransfer): Promise<StagedBatch> {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries: FileSystemEntryLike[] = [];

  for (const item of items) {
    if (item.kind !== 'file') continue;
    const getter = (
      item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntryLike | null }
    ).webkitGetAsEntry;
    if (typeof getter === 'function') {
      const entry = getter.call(item);
      if (entry) entries.push(entry);
    }
  }

  const collected: ScannedFile[] = [];
  let hasFolder = false;
  let rootFolderName: string | undefined;

  if (entries.length > 0) {
    const dirEntries = entries.filter((e) => e.isDirectory);
    if (dirEntries.length > 0) {
      hasFolder = true;
      rootFolderName = dirEntries.length === 1 && entries.length === 1 ? dirEntries[0].name : undefined;
    }

    for (const entry of entries) {
      try {
        await traverseEntry(entry, '', collected);
      } catch {
        // Ignore unreadable system entries and continue with remaining files
      }
    }
  } else if (dataTransfer.files && dataTransfer.files.length > 0) {
    const fileArr = Array.from(dataTransfer.files);
    for (const file of fileArr) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      if (rel.includes('/')) hasFolder = true;
      collected.push({ file, relativePath: rel });
    }
    if (hasFolder && collected.length > 0) {
      const firstSeg = collected[0].relativePath.split('/')[0];
      if (collected.every((f) => f.relativePath.startsWith(`${firstSeg}/`))) {
        rootFolderName = firstSeg;
      }
    }
  }

  const totalSize = collected.reduce((sum, item) => sum + item.file.size, 0);
  return {
    files: collected,
    hasFolder,
    rootFolderName,
    totalSize,
  };
}

/**
 * Normalizes a FileList from <input type="file"> or <input type="file" webkitdirectory />.
 */
export function scanFileList(fileList: FileList | null, forceFolder = false): StagedBatch {
  if (!fileList || fileList.length === 0) {
    return { files: [], hasFolder: false, totalSize: 0 };
  }

  const files: ScannedFile[] = [];
  let hasFolder = forceFolder;

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    if (rel.includes('/')) hasFolder = true;
    files.push({ file, relativePath: rel });
  }

  let rootFolderName: string | undefined;
  if (hasFolder && files.length > 0) {
    const firstSeg = files[0].relativePath.split('/')[0];
    if (firstSeg && files.every((f) => f.relativePath.startsWith(`${firstSeg}/`))) {
      rootFolderName = firstSeg;
    }
  }

  const totalSize = files.reduce((sum, item) => sum + item.file.size, 0);
  return {
    files,
    hasFolder,
    rootFolderName,
    totalSize,
  };
}

/**
 * Bundles scanned files into a single ZIP archive preserving relativePath.
 * Uses compression: "STORE" (uncompressed) for maximum speed, original media quality,
 * and low CPU usage on large photos/videos.
 */
export async function packFilesToZip(
  batch: ScannedFile[],
  preferredFolderName: string | undefined,
  onProgress: (percent: number, currentFile: string) => void
): Promise<{ file: File; fileCount: number; zipName: string }> {
  const zip = new JSZip();

  // Deduplicate identical paths if user accidentally merged duplicate files
  const seenPaths = new Map<string, number>();

  for (const item of batch) {
    let targetPath = item.relativePath.replace(/^\/+/, '');
    if (!targetPath) targetPath = item.file.name;

    const existing = seenPaths.get(targetPath);
    if (existing !== undefined) {
      const nextCount = existing + 1;
      seenPaths.set(targetPath, nextCount);
      const dotIdx = targetPath.lastIndexOf('.');
      if (dotIdx > targetPath.lastIndexOf('/')) {
        targetPath = `${targetPath.slice(0, dotIdx)}_${nextCount}${targetPath.slice(dotIdx)}`;
      } else {
        targetPath = `${targetPath}_${nextCount}`;
      }
    } else {
      seenPaths.set(targetPath, 1);
    }

    zip.file(targetPath, item.file, {
      compression: 'STORE',
      date: item.file.lastModified ? new Date(item.file.lastModified) : new Date(),
    });
  }

  onProgress(2, batch[0]?.relativePath ?? '');

  const blob = await zip.generateAsync(
    {
      type: 'blob',
      compression: 'STORE',
      streamFiles: true,
    },
    (metadata) => {
      onProgress(Math.round(metadata.percent), metadata.currentFile ?? '');
    }
  );

  const zipName = preferredFolderName
    ? sanitizeZipName(preferredFolderName)
    : buildZipTimestampName('BoTep');

  const zipFile = new File([blob], zipName, {
    type: 'application/zip',
    lastModified: Date.now(),
  });

  onProgress(100, zipName);
  return { file: zipFile, fileCount: batch.length, zipName };
}
