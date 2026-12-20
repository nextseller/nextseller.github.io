# Security Specification (Payload-First Security TDD)

## 1. Data Invariants
1. Every document in `/orders`, `/automationSettings`, `/automationLogs`, and `/products` MUST belong to a verified Google-authenticated user (`ownerId == request.auth.uid` and `request.auth.token.email_verified == true`).
2. Document IDs MUST match `^[a-zA-Z0-9_\-]+$` and be at most 128 characters.
3. Timestamps (`createdAt`, `updatedAt`) MUST equal `request.time`; `createdAt`, `ownerId`, and `orderSn` are immutable after creation.
4. Orders contain buyer PII (`buyerName`, `buyerPhone`, `buyerAddress`) and therefore `get` and `list` are strictly restricted to `resource.data.ownerId == request.auth.uid`.
5. Terminal order statuses (`completed`, `voided`, and finalized `cancel` where `cancelPending == false`) cannot be mutated via client updates.
6. Line item arrays (`items`) are strictly bounded (`1 <= items.size() <= 20`) with element map & SKU/qty checks.
7. Cached shipping labels in `/shippingLabels/{labelId}` belong strictly to `ownerId == request.auth.uid`, enforce `contentType == 'application/pdf'`, `docType in ['THERMAL_AIR_WAYBILL', 'NORMAL_AIR_WAYBILL']`, `16 <= pdfBase64.size() <= 900000`, `100 <= byteSize <= 700000`, immutable `ownerId`/`orderSn`/`createdAt`, and allow owner-only `get`, `list`, `create`, `update`, and `delete`.

## 2. The "Dirty Dozen" Attack Payloads
1. **Identity Spoofing on Order Create**: `{ ownerId: "other-uid", ... }` -> DENIED (`ownerId != request.auth.uid`).
2. **Unverified Email Write**: Signed-in token with `email_verified: false` -> DENIED (`isSignedIn()` requires `email_verified == true`).
3. **Ghost / Shadow Field Injection**: Creating an order with extra `isAdmin: true` field -> DENIED (`keys().hasOnly(...)`).
4. **Path ID Poisoning**: Creating `/orders/invalid$id%with*chars` -> DENIED (`isValidId(orderId)`).
5. **Client Timestamp Forgery**: Creating an order with `createdAt: Timestamp.fromDate(new Date(0))` -> DENIED (`createdAt == request.time`).
6. **Immutable Field Tampering**: Updating `orderSn` or `ownerId` on an existing order -> DENIED (`incoming().ownerId == existing().ownerId && incoming().orderSn == existing().orderSn`).
7. **Terminal State Mutation**: Updating `status` on an order whose `existing().status == "completed"` -> DENIED.
8. **Cross-Tenant PII Read / List**: Listing `/orders` without `where('ownerId', '==', uid)` or reading another user's `/orders/{id}` -> DENIED.
9. **Array / Payload Exhaustion**: Creating an order with `items` length 25 or `buyerAddress` length 5000 -> DENIED.
10. **Invalid Enum Status**: Updating `status: "hacked_status"` -> DENIED (`status in [...]`).
11. **Automation Log Tampering**: Updating an existing document in `/automationLogs/{logId}` -> DENIED (`allow update: if false`).
12. **Settings Document Hijack**: Creating `/automationSettings/victimUid` as `attackerUid` -> DENIED (`userId == request.auth.uid`).
