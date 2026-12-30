import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { auth, googleProvider } from '../lib/firebase';
import {
  clearAllUserTransfers,
  deleteTransferRecord,
  ensureUserProfile,
  fetchUserTransfers,
  saveTransferRecord,
} from '../services/historyService';
import type { CompletedTransferPayload, SavedTransferRecord } from '../types/transfer';

interface UseAuthHistoryOptions {
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function useAuthHistory({ onNotify }: UseAuthHistoryOptions) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [savedRecords, setSavedRecords] = useState<SavedTransferRecord[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const userRef = useRef<User | null>(null);
  const profileReadyUidRef = useRef<string | null>(null);
  const isSigningInRef = useRef(false);
  const onNotifyRef = useRef(onNotify);

  useEffect(() => {
    onNotifyRef.current = onNotify;
  }, [onNotify]);

  const loadHistoryForUser = useCallback(async (activeUser: User) => {
    setIsLoadingHistory(true);
    setHistoryError(null);
    try {
      await ensureUserProfile(activeUser);
      profileReadyUidRef.current = activeUser.uid;
      const rows = await fetchUserTransfers(activeUser.uid);
      if (userRef.current?.uid === activeUser.uid) {
        setSavedRecords(rows);
      }
    } catch {
      if (userRef.current?.uid === activeUser.uid) {
        setHistoryError('Không thể tải lịch sử đã lưu từ tài khoản Google.');
      }
    } finally {
      if (userRef.current?.uid === activeUser.uid) {
        setIsLoadingHistory(false);
      }
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      userRef.current = nextUser;
      setUser(nextUser);
      setAuthReady(true);

      if (nextUser) {
        void loadHistoryForUser(nextUser);
      } else {
        profileReadyUidRef.current = null;
        setSavedRecords([]);
        setHistoryError(null);
        setIsLoadingHistory(false);
      }
    });

    return unsubscribe;
  }, [loadHistoryForUser]);

  const signInWithGoogle = useCallback(async () => {
    if (isSigningInRef.current) return;
    isSigningInRef.current = true;
    setIsSigningIn(true);

    try {
      // Call signInWithPopup immediately inside the user click gesture (no preceding await)
      await signInWithPopup(auth, googleProvider);
      onNotifyRef.current('Đăng nhập Google thành công — lịch sử tệp sẽ được tự động lưu.', 'success');
    } catch (err) {
      const code = (err as { code?: string })?.code || 'unknown';
      const rawMessage = err instanceof Error ? err.message : String(err);
      console.error('Google Sign-In failed:', code, rawMessage);

      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        return;
      }

      if (code === 'auth/popup-blocked') {
        onNotifyRef.current(
          'Trình duyệt đang chặn cửa sổ đăng nhập Google. Vui lòng bật cho phép pop-up rồi thử lại.',
          'error'
        );
        return;
      }

      if (code === 'auth/unauthorized-domain') {
        const host = typeof window !== 'undefined' ? window.location.hostname : '';
        onNotifyRef.current(
          `Tên miền "${host}" chưa được cấp phép trong Firebase Auth (Authorized domains).`,
          'error'
        );
        return;
      }

      if (code === 'auth/operation-not-allowed') {
        onNotifyRef.current(
          'Đăng nhập bằng Google chưa được bật trong Firebase Console.',
          'error'
        );
        return;
      }

      if (code === 'auth/network-request-failed') {
        onNotifyRef.current(
          'Lỗi mạng khi kết nối dịch vụ đăng nhập Google. Kiểm tra kết nối Internet.',
          'error'
        );
        return;
      }

      if (code === 'auth/web-storage-unsupported') {
        onNotifyRef.current(
          'Trình duyệt đang chặn bộ nhớ phiên/cookie. Hãy mở ứng dụng ngoài cửa sổ ẩn danh hoặc cho phép cookie.',
          'error'
        );
        return;
      }

      onNotifyRef.current(
        `Không thể đăng nhập Google (mã lỗi: ${code}). Vui lòng mở trực tiếp trên tab trình duyệt mới hoặc thử lại.`,
        'error'
      );
    } finally {
      isSigningInRef.current = false;
      setIsSigningIn(false);
    }
  }, []);

  const signOutUser = useCallback(async () => {
    try {
      await signOut(auth);
      onNotifyRef.current('Đã đăng xuất. Lịch sử phiên hiện tại sẽ xóa khi bạn thoát trang.', 'info');
    } catch {
      onNotifyRef.current('Không thể đăng xuất. Vui lòng thử lại.', 'error');
    }
  }, []);

  const recordCompletedTransfer = useCallback(async (payload: CompletedTransferPayload) => {
    const activeUser = userRef.current;
    if (!activeUser) return;

    try {
      if (profileReadyUidRef.current !== activeUser.uid) {
        await ensureUserProfile(activeUser);
        profileReadyUidRef.current = activeUser.uid;
      }
      const created = await saveTransferRecord(activeUser, payload);
      if (userRef.current?.uid === activeUser.uid) {
        setSavedRecords((prev) => [created, ...prev]);
      }
    } catch {
      onNotifyRef.current('Chưa thể ghi lịch sử vào tài khoản Google lúc này.', 'error');
    }
  }, []);

  const refreshHistory = useCallback(async () => {
    const activeUser = userRef.current;
    if (!activeUser) return;
    await loadHistoryForUser(activeUser);
  }, [loadHistoryForUser]);

  const deleteRecord = useCallback(async (transferId: string) => {
    const activeUser = userRef.current;
    if (!activeUser) return;
    try {
      await deleteTransferRecord(activeUser.uid, transferId);
      setSavedRecords((prev) => prev.filter((item) => item.id !== transferId));
      onNotifyRef.current('Đã xóa mục lịch sử.', 'info');
    } catch {
      onNotifyRef.current('Không thể xóa mục lịch sử.', 'error');
    }
  }, []);

  const clearSavedHistory = useCallback(async () => {
    const activeUser = userRef.current;
    if (!activeUser) return;
    const ids = savedRecords.map((item) => item.id);
    if (ids.length === 0) return;

    try {
      await clearAllUserTransfers(activeUser.uid, ids);
      setSavedRecords([]);
      onNotifyRef.current('Đã xóa toàn bộ lịch sử đã lưu.', 'info');
    } catch {
      onNotifyRef.current('Không thể xóa lịch sử đã lưu.', 'error');
    }
  }, [savedRecords]);

  return {
    user,
    authReady,
    isSigningIn,
    savedRecords,
    isLoadingHistory,
    historyError,
    signInWithGoogle,
    signOutUser,
    recordCompletedTransfer,
    refreshHistory,
    deleteRecord,
    clearSavedHistory,
  };
}
