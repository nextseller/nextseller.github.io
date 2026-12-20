/**
 * Payload-First Security Test Suite for SellerHub Firestore Rules.
 * Verifies the "Dirty Dozen" attack payloads against the Eight Pillars ruleset.
 * Can be executed with @firebase/rules-unit-testing against a local Firestore emulator.
 */

export const DIRTY_DOZEN_CASES = [
  {
    name: '1. Identity Spoofing on Order Create',
    collection: 'orders',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { ownerId: 'seller_B', orderSn: '261214TEST1' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '2. Unverified Email Write',
    collection: 'orders',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: false },
    payload: { ownerId: 'seller_A', orderSn: '261214TEST2' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '3. Ghost Field Injection',
    collection: 'orders',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { ownerId: 'seller_A', orderSn: '261214TEST3', isVerifiedAdmin: true },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '4. Path ID Poisoning',
    collection: 'orders',
    docId: 'bad$doc*id',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { ownerId: 'seller_A' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '5. Client Timestamp Forgery',
    collection: 'orders',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { ownerId: 'seller_A', createdAt: '1999-01-01T00:00:00Z' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '6. Immutable orderSn Tampering',
    collection: 'orders',
    op: 'update',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { orderSn: '261214HIJACK' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '7. Terminal State Mutation (completed -> new)',
    collection: 'orders',
    op: 'update',
    existingStatus: 'completed',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { status: 'new' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '8. Cross-Tenant PII Read',
    collection: 'orders',
    op: 'get',
    existingOwner: 'seller_B',
    auth: { uid: 'seller_A', email_verified: true },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '9. Unbounded Items Array (> 20 items)',
    collection: 'orders',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    itemsCount: 25,
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '10. Invalid Enum Status',
    collection: 'orders',
    op: 'update',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { status: 'free_money' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '11. Automation Log Tampering',
    collection: 'automationLogs',
    op: 'update',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { trackingNumber: 'FAKE123' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '12. Settings Document Hijack',
    collection: 'automationSettings',
    docId: 'seller_B',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { ownerId: 'seller_A' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '13. ShippingLabel Oversized Base64 Payload (> 900KB)',
    collection: 'shippingLabels',
    docId: 'shopee_261214TEST1',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { ownerId: 'seller_A', orderSn: '261214TEST1', contentType: 'application/pdf', byteSize: 800000 },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '14. ShippingLabel Invalid Content Type',
    collection: 'shippingLabels',
    docId: 'shopee_261214TEST2',
    op: 'create',
    auth: { uid: 'seller_A', email_verified: true },
    payload: { ownerId: 'seller_A', orderSn: '261214TEST2', contentType: 'text/html' },
    expected: 'PERMISSION_DENIED'
  },
  {
    name: '15. ShippingLabel Cross-Tenant Delete',
    collection: 'shippingLabels',
    docId: 'shopee_261214OTHER',
    op: 'delete',
    existingOwner: 'seller_B',
    auth: { uid: 'seller_A', email_verified: true },
    expected: 'PERMISSION_DENIED'
  }
];
