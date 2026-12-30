import {
  Timestamp,
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type { CompletedTransferPayload, SavedTransferRecord } from '../types/transfer';

// Blueprint-synced constraints (mirrors firebase-blueprint.json & firestore.rules)
const MAX_DISPLAY_NAME = 100;
const MAX_PHOTO_URL = 500;
const MAX_FILE_NAME = 255;
const MAX_MIME_TYPE = 120;
const MAX_ROOM_ID = 12;
const MAX_DEVICE_NAME = 100;
const MAX_FILE_SIZE = 1099511627776; // 1 TB
const MAX_FILE_COUNT = 100000;
const HISTORY_FETCH_LIMIT = 100;

function sanitizeDisplayName(raw: string | null | undefined): string {
  return (raw || 'Người dùng Google').trim().slice(0, MAX_DISPLAY_NAME);
}

function sanitizePhotoURL(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('https://')) return '';
  return trimmed.slice(0, MAX_PHOTO_URL);
}

function sanitizeRoomId(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, MAX_ROOM_ID);
}

function sanitizeTransferPayload(uid: string, input: CompletedTransferPayload) {
  const safeName = (input.fileName || 'tep_khong_ten').trim().slice(0, MAX_FILE_NAME) || 'tep_khong_ten';
  const safeDirection = input.direction === 'receive' ? 'receive' : 'send';
  const safeSize = Math.min(MAX_FILE_SIZE, Math.max(0, Math.round(Number(input.size) || 0)));
  const safeMime = (input.mimeType || 'application/octet-stream').trim().slice(0, MAX_MIME_TYPE);
  const safeIsZip = Boolean(input.isZip);
  const safeFileCount = Math.min(MAX_FILE_COUNT, Math.max(1, Math.round(Number(input.fileCount) || 1)));
  const safeRoomId = sanitizeRoomId(input.roomId || '');
  const safePeerDevice = (input.peerDeviceName || 'Thiết bị nội bộ').trim().slice(0, MAX_DEVICE_NAME);

  return {
    ownerId: uid,
    fileName: safeName,
    direction: safeDirection as 'send' | 'receive',
    size: safeSize,
    mimeType: safeMime,
    isZip: safeIsZip,
    fileCount: safeFileCount,
    roomId: safeRoomId,
    peerDeviceName: safePeerDevice,
  };
}

export async function ensureUserProfile(user: User): Promise<void> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  const displayName = sanitizeDisplayName(user.displayName);
  const photoURL = sanitizePhotoURL(user.photoURL);

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: user.uid,
        displayName,
        photoURL,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const current = snap.data();
      if (current.displayName !== displayName || current.photoURL !== photoURL) {
        await updateDoc(ref, {
          displayName,
          photoURL,
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveTransferRecord(
  user: User,
  input: CompletedTransferPayload
): Promise<SavedTransferRecord> {
  const path = `users/${user.uid}/transfers`;
  const clean = sanitizeTransferPayload(user.uid, input);

  try {
    const colRef = collection(db, 'users', user.uid, 'transfers');
    const docRef = await addDoc(colRef, {
      ...clean,
      createdAt: serverTimestamp(),
    });

    return {
      id: docRef.id,
      ...clean,
      createdAtMs: Date.now(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function fetchUserTransfers(uid: string): Promise<SavedTransferRecord[]> {
  const path = `users/${uid}/transfers`;
  try {
    const colRef = collection(db, 'users', uid, 'transfers');
    // Filter by ownerId to satisfy security rule allow list directly without needing a composite index
    const q = query(colRef, where('ownerId', '==', uid), limit(HISTORY_FETCH_LIMIT));
    const snap = await getDocs(q);

    const rows: SavedTransferRecord[] = snap.docs.map((d) => {
      const data = d.data();
      const createdAtMs =
        data.createdAt instanceof Timestamp
          ? data.createdAt.toMillis()
          : typeof data.createdAt === 'number'
            ? data.createdAt
            : Date.now();

      return {
        id: d.id,
        ownerId: String(data.ownerId || uid),
        fileName: String(data.fileName || ''),
        direction: data.direction === 'receive' ? 'receive' : 'send',
        size: Number(data.size || 0),
        mimeType: String(data.mimeType || 'application/octet-stream'),
        isZip: Boolean(data.isZip),
        fileCount: Number(data.fileCount || 1),
        roomId: String(data.roomId || ''),
        peerDeviceName: String(data.peerDeviceName || ''),
        createdAtMs,
      };
    });

    rows.sort((a, b) => b.createdAtMs - a.createdAtMs);
    return rows;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function deleteTransferRecord(uid: string, transferId: string): Promise<void> {
  const path = `users/${uid}/transfers/${transferId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'transfers', transferId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function clearAllUserTransfers(uid: string, recordIds: string[]): Promise<void> {
  if (recordIds.length === 0) return;
  const path = `users/${uid}/transfers`;
  try {
    const batchSize = 450;
    for (let i = 0; i < recordIds.length; i += batchSize) {
      const chunk = recordIds.slice(i, i + batchSize);
      const batch = writeBatch(db);
      for (const id of chunk) {
        batch.delete(doc(db, 'users', uid, 'transfers', id));
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
