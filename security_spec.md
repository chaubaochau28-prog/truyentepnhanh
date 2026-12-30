# Security Specification — Truyền File thư mục nội bộ

## 1. Data Invariants
1. **No guest persistence**: Unauthenticated users never read or write Firestore.
2. **Strict user isolation**: Every `UserProfile` (`/users/{userId}`) and `TransferRecord` (`/users/{userId}/transfers/{transferId}`) is strictly readable, creatable, and deletable only by the verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`, with reads allowed for `request.auth.uid == userId`).
3. **Parent existence invariant (Master Gate)**: A `TransferRecord` can only be created, read, or deleted if `/users/{userId}` exists.
4. **Metadata-only immutable history**: Transfer records cannot be updated after creation (`allow update: if false`). No file blobs or raw text messages are stored.
5. **Server timestamps only**: `createdAt` and `updatedAt` must equal `request.time`.
6. **Zero shadow fields & bounded sizes**: All creates/updates enforce `keys().hasAll(...)` and `keys().hasOnly(...)`, plus strict `.size()` limits on every string and numeric bounds on `size` / `fileCount`.
7. **No user directory scraping**: Listing `/users` is forbidden (`allow list: if false`). Listing `/users/{userId}/transfers` explicitly enforces `resource.data.ownerId == request.auth.uid`.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Cross-user profile read**: User B attempts `get /users/{userA}`.
2. **User directory enumeration**: User A attempts `list /users`.
3. **Unverified email write**: User with `email_verified: false` attempts `create /users/{uid}`.
4. **Profile identity spoofing**: User A attempts `create /users/{userA}` with `ownerId: "userB"`.
5. **Shadow/ghost field injection (profile)**: User A attempts `create /users/{userA}` with extra field `role: "admin"`.
6. **Client-forged timestamp (profile)**: User A attempts `create /users/{userA}` with `createdAt: "2020-01-01T00:00:00Z"`.
7. **Cross-user transfer list**: User B attempts `list /users/{userA}/transfers`.
8. **Orphaned transfer create**: User A attempts `create /users/{userA}/transfers/t1` before `/users/{userA}` exists.
9. **Oversized fileName / ID poisoning**: User A attempts `create /users/{userA}/transfers/{150-char-id}` or `fileName` with 300 characters.
10. **Negative file size / invalid direction**: User A attempts `create /users/{userA}/transfers/t2` with `size: -5` or `direction: "broadcast"`.
11. **Shadow field on transfer**: User A attempts `create /users/{userA}/transfers/t3` with extra field `isAdmin: true`.
12. **Transfer history tampering**: User A attempts `update /users/{userA}/transfers/t1` to change `fileName` or `createdAt`.
