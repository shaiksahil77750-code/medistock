import express, { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import {
  GptConversationMessage,
  GptConversationRecord,
  GptLanguage,
  GptMemoryPreference,
  GptSupportTicket,
  getGptConfig,
  getGptUsageStats,
  invalidateGptProductCache,
  runMediStockGpt,
  testAiConnection,
} from './server/medistockGpt.ts';
import {
  INITIAL_ACCESS_CONFIG,
  INITIAL_FACILITIES,
  INITIAL_ITEMS,
  INITIAL_ORDERS,
  INITIAL_SALES,
  INITIAL_SETTINGS,
  INITIAL_STOREFRONT_SETTINGS,
  INITIAL_TRANSACTIONS,
} from './src/data/seedData.ts';
import { DEFAULT_MEDICINE_IMAGE_BY_ID } from './src/lib/medicineImages.ts';
import {
  DEFAULT_BABY_CARE_BRANDS,
  INITIAL_BABY_CARE_ITEMS,
} from './src/data/babyCareData.ts';
import {
  INITIAL_PERSONAL_CARE_ITEMS,
  PERSONAL_CARE_CATEGORIES,
} from './src/data/personalCareData.ts';
import { enrichWithTabletDetails } from './src/data/tabletDetailsData.ts';
import { computeAnalyticsReport } from './src/lib/analytics.ts';
import {
  MigrationRecord,
  PaymentRecord,
  checkAuthRateLimit,
  clearResetFailures,
  createStoreBackup,
  derivePaymentStatusFromSale,
  hashClientIp,
  inspectDatabaseIntegrity,
  isSafeImageDataUrl,
  recordResetFailure,
  runStoreMigrations,
  securityHeadersMiddleware,
  stripUnsafeKeys,
} from './server/dbSecurity.ts';
import type {
  AppState,
  BabyCareMeta,
  CustomerAddress,
  CustomerSale,
  CustomerSaleLine,
  Facility,
  InventoryItem,
  LanguageCode,
  MonitoringSettings,
  OrderStatus,
  PaymentMethod,
  PurchaseOrder,
  SaleStatus,
  StaffPermission,
  StaffUserSummary,
  StockTransaction,
  StorefrontSettings,
  TransactionType,
  Supplier,
  SubscriptionPlanItem,
  UserReview,
  UserRole,
} from './src/types/inventory.ts';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.cwd(), 'data');
const BACKUP_DIR = path.resolve(DATA_DIR, 'backups');
const STORE_FILE = path.resolve(DATA_DIR, 'medistock-store.json');

const SESSION_COOKIE_NAME = 'medistock_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const RESET_TTL_MS = 15 * 60 * 1000;
const ACCESS_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ALL_STAFF_PERMISSIONS: StaffPermission[] = [
  'inventory',
  'sales',
  'alerts',
  'transactions',
  'orders',
  'suppliers',
];
const VALID_LANGUAGES: LanguageCode[] = ['en', 'hi', 'te', 'ta'];
const VALID_PAYMENTS: PaymentMethod[] = [
  'phonepe',
  'google_pay',
  'paytm',
  'cod',
  'card',
  'clinic_invoice',
];
const VALID_SALE_STATUSES: SaleStatus[] = ['confirmed', 'dispatched', 'delivered', 'cancelled'];
const VALID_ORDER_STATUSES: OrderStatus[] = [
  'draft',
  'submitted',
  'in_transit',
  'received',
  'cancelled',
];
const VALID_TX_TYPES: TransactionType[] = [
  'dispense',
  'restock',
  'transfer',
  'adjustment',
  'write_off',
];
const VALID_PLAN_TYPES = ['free', 'silver', 'gold'] as const;
const VALID_BILLING_CYCLES = ['monthly', 'yearly'] as const;

// Default owner pre-hashed scrypt digest (override anytime via OWNER_EMAIL / OWNER_PASSWORD env vars)
const DEFAULT_SEED_EMAIL = 'owner@gmail.com';
const DEFAULT_SEED_SALT = 'd24f143cb08e09b67936faf821c28d61';
const DEFAULT_SEED_SCRYPT_HASH =
  '8e4e312cd2a950b4e5af14c48087a2df21dfae548bf4647bf86d06a955c5367fe6e9c8012ef5473707dd2e7ab71ff40123a33e506b8de9db829b3d9d36c4416e';

const EMAIL_REGEX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

interface RegisteredUser {
  id: string;
  name: string;
  email: string;
  phone?: string;
  avatarUrl?: string;
  role: UserRole | 'member' | 'owner' | 'staff';
  permissions?: StaffPermission[];
  isActive?: boolean;
  salt: string;
  scryptHash: string;
  createdAt: string;
}

interface PasswordResetRecord {
  userId: string;
  role: UserRole;
  salt: string;
  codeHash: string;
  expiresAt: number;
  used: boolean;
}

interface OwnerProfile {
  name?: string;
  phone?: string;
  avatarUrl?: string;
}

interface ServerStore extends AppState {
  ownerAuth: {
    email: string;
    salt: string;
    scryptHash: string;
  };
  ownerProfile?: OwnerProfile;
  users: RegisteredUser[];
  passwordResets?: PasswordResetRecord[];
  babyCareSeeded?: boolean;
  personalCareSeeded?: boolean;
  tabletDetailsSeeded?: boolean;
  userWishlists?: Record<string, string[]>;
  aiConversations?: GptConversationRecord[];
  aiMemories?: Record<string, GptMemoryPreference>;
  supportTickets?: GptSupportTicket[];
  schemaVersion?: number;
  migrations?: MigrationRecord[];
  payments?: PaymentRecord[];
}

interface SessionRecord {
  userId: string;
  name: string;
  email: string;
  phone?: string;
  avatarUrl?: string;
  role: UserRole;
  permissions: StaffPermission[];
  expiresAt: number;
}

function normalizeRole(raw: unknown): UserRole {
  const val = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (val === 'OWNER') return 'OWNER';
  if (val === 'STAFF') return 'STAFF';
  return 'CUSTOMER';
}

function sanitizePermissions(raw: unknown): StaffPermission[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .map((p) => (typeof p === 'string' ? p.trim().toLowerCase() : ''))
        .filter((p): p is StaffPermission =>
          (ALL_STAFF_PERMISSIONS as string[]).includes(p)
        )
    )
  );
}

function normalizePhone(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '');
}

function phonesMatch(a: string, b: string): boolean {
  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  if (na.length < 7 || nb.length < 7) return false;
  if (na === nb) return true;
  if (na.length >= 10 && nb.length >= 10) {
    return na.slice(-10) === nb.slice(-10);
  }
  return false;
}

function getRedirectForRole(role: UserRole): string {
  if (role === 'OWNER') return '/owner';
  if (role === 'STAFF') return '/staff';
  return '/';
}

function sanitizeStaffUserSummary(user: RegisteredUser): StaffUserSummary {
  const role = normalizeRole(user.role);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone ?? '',
    role,
    permissions: role === 'STAFF' ? sanitizePermissions(user.permissions) : [],
    isActive: user.isActive !== false,
    createdAt: user.createdAt,
  };
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(value);
      } catch {
        out[key] = value;
      }
    }
  }
  return out;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const isSecure =
    req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const isSecure =
    req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function revokeUserSessions(userId: string): void {
  for (const [token, sess] of activeSessions.entries()) {
    if (sess.userId === userId) {
      activeSessions.delete(token);
    }
  }
}

function stripItemPurchasePrice(item: InventoryItem): InventoryItem {
  const { purchasePrice: _omit, ...rest } = item;
  return rest;
}

function logAudit(actor: string, action: string, details: string): void {
  store.auditLogs = [
    {
      id: `log-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      actor,
      action,
      details,
    },
    ...(store.auditLogs || []),
  ].slice(0, 500);
}

const activeSessions = new Map<string, SessionRecord>();

function hashScrypt(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  try {
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length !== bufB.length || bufA.length === 0) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateServerAccessCode(): string {
  const bytes = crypto.randomBytes(7);
  const p1 = Array.from(bytes.subarray(0, 4))
    .map((b) => ACCESS_CODE_CHARS[b % ACCESS_CODE_CHARS.length])
    .join('');
  const p2 = Array.from(bytes.subarray(4, 7))
    .map((b) => ACCESS_CODE_CHARS[b % ACCESS_CODE_CHARS.length])
    .join('');
  return `MS-${p1}-${p2}`;
}

function buildInitialOwnerAuth(): ServerStore['ownerAuth'] {
  const envEmail = process.env.OWNER_EMAIL?.trim();
  const envPass = process.env.OWNER_PASSWORD;
  if (envPass && envPass.length > 0) {
    const salt = crypto.randomBytes(16).toString('hex');
    return {
      email: envEmail || DEFAULT_SEED_EMAIL,
      salt,
      scryptHash: hashScrypt(envPass, salt),
    };
  }
  return {
    email: envEmail || DEFAULT_SEED_EMAIL,
    salt: DEFAULT_SEED_SALT,
    scryptHash: DEFAULT_SEED_SCRYPT_HASH,
  };
}

const INITIAL_SUPPLIERS: Supplier[] = [
  { id: 'sup-1', name: 'Micro Labs Ltd', contactNumber: '+91 98450 12345', email: 'orders@microlabs.com', address: 'Bangalore, India', suppliedMedicines: ['Paracetamol 650mg'], totalPurchaseAmount: 45000, paymentStatus: 'Paid' },
  { id: 'sup-2', name: 'Cipla Pharma', contactNumber: '+91 98200 54321', email: 'supply@cipla.com', address: 'Mumbai, India', suppliedMedicines: ['Rabeprazole 20mg', 'Levofloxacin 500mg'], totalPurchaseAmount: 89000, paymentStatus: 'Paid' },
  { id: 'sup-3', name: 'Glenmark Pharma', contactNumber: '+91 98111 88888', email: 'support@glenmarkpharma.com', address: 'Mumbai, India', suppliedMedicines: ['Telmisartan 40mg'], totalPurchaseAmount: 62000, paymentStatus: 'Partial' },
  { id: 'sup-4', name: 'Sanofi India', contactNumber: '+91 99000 11223', email: 'contact@sanofi.in', address: 'New Delhi, India', suppliedMedicines: ['Glimepiride 2mg'], totalPurchaseAmount: 38000, paymentStatus: 'Paid' },
  { id: 'sup-5', name: 'Sun Pharma', contactNumber: '+91 97000 44556', email: 'orders@sunpharma.com', address: 'Vadodara, India', suppliedMedicines: ['Clopidogrel 75mg'], totalPurchaseAmount: 51000, paymentStatus: 'Pending' },
];

function buildSeedStore(): ServerStore {
  const ownerAuth = buildInitialOwnerAuth();
  return {
    version: 5,
    facilities: structuredClone(INITIAL_FACILITIES),
    items: [
      ...structuredClone(INITIAL_ITEMS).map(enrichWithTabletDetails),
      ...structuredClone(INITIAL_BABY_CARE_ITEMS),
      ...structuredClone(INITIAL_PERSONAL_CARE_ITEMS),
    ],
    batches: [],
    suppliers: structuredClone(INITIAL_SUPPLIERS),
    subscriptions: [],
    reviews: [
      { id: 'rev-1', itemId: 'itm-para-650', userId: 'user-1', userName: 'Dr. Ramesh Kumar', rating: 5, comment: 'Extremely reliable antipyretic for everyday hospital and clinical use.', createdAt: new Date().toISOString() },
      { id: 'rev-2', itemId: 'itm-rabeprazole-20', userId: 'user-2', userName: 'Sunita Rao', rating: 5, comment: 'Highly effective for acid reflux management.', createdAt: new Date().toISOString() },
    ],
    wishlist: [],
    addresses: [],
    auditLogs: [
      { id: 'log-1', timestamp: new Date().toISOString(), actor: 'System', action: 'BOOTSTRAP', details: 'Initialized MediStock enterprise pharmacy platform.' },
    ],
    transactions: structuredClone(INITIAL_TRANSACTIONS),
    orders: structuredClone(INITIAL_ORDERS),
    sales: structuredClone(INITIAL_SALES),
    acknowledgedAlertIds: [],
    settings: structuredClone(INITIAL_SETTINGS),
    storefrontSettings: structuredClone(INITIAL_STOREFRONT_SETTINGS),
    ownerAccount: {
      email: ownerAuth.email,
      salt: '',
      passwordHash: '',
    },
    language: 'en',
    isWebsiteClosed: false,
    accessConfig: structuredClone(INITIAL_ACCESS_CONFIG),
    ownerAuth,
    ownerProfile: {
      name: INITIAL_SETTINGS.pharmacistLead,
      phone: '',
      avatarUrl: '',
    },
    users: [],
    passwordResets: [],
    babyCareSeeded: true,
    personalCareSeeded: true,
    tabletDetailsSeeded: true,
    babyCareMeta: {
      customSubcategories: [],
      customBrands: structuredClone(DEFAULT_BABY_CARE_BRANDS),
    },
    userWishlists: {},
  };
}

function saveStore(store: ServerStore): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tempPath = path.resolve(DATA_DIR, `medistock-store.${process.pid}.tmp`);
  if (!tempPath.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid store path');
  }
  fs.writeFileSync(tempPath, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tempPath, STORE_FILE);
  invalidateGptProductCache();
}

function loadStore(): ServerStore {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) as Partial<ServerStore>;
      if (
        parsed &&
        Array.isArray(parsed.items) &&
        Array.isArray(parsed.facilities) &&
        Array.isArray(parsed.transactions) &&
        Array.isArray(parsed.orders)
      ) {
        const ownerAuth =
          parsed.ownerAuth && parsed.ownerAuth.salt && parsed.ownerAuth.scryptHash
            ? parsed.ownerAuth
            : buildInitialOwnerAuth();
        let didSeedExtra = false;
        let enrichedItems = parsed.items.map((item) => {
          if (item.imageUrl === undefined && DEFAULT_MEDICINE_IMAGE_BY_ID[item.id]) {
            return { ...item, imageUrl: DEFAULT_MEDICINE_IMAGE_BY_ID[item.id] };
          }
          return item;
        });
        if (!parsed.babyCareSeeded) {
          const existingIds = new Set(enrichedItems.map((i) => i.id));
          const existingSkus = new Set(enrichedItems.map((i) => i.sku.toUpperCase()));
          const additions = structuredClone(INITIAL_BABY_CARE_ITEMS).filter(
            (bc) => !existingIds.has(bc.id) && !existingSkus.has(bc.sku.toUpperCase())
          );
          if (additions.length > 0) {
            enrichedItems = [...enrichedItems, ...additions];
          }
          didSeedExtra = true;
        }
        if (!parsed.personalCareSeeded) {
          const existingIds = new Set(enrichedItems.map((i) => i.id));
          const existingSkus = new Set(enrichedItems.map((i) => i.sku.toUpperCase()));
          const additions = structuredClone(INITIAL_PERSONAL_CARE_ITEMS).filter(
            (pc) => !existingIds.has(pc.id) && !existingSkus.has(pc.sku.toUpperCase())
          );
          if (additions.length > 0) {
            enrichedItems = [...enrichedItems, ...additions];
          }
          didSeedExtra = true;
        }
        if (!parsed.tabletDetailsSeeded) {
          enrichedItems = enrichedItems.map(enrichWithTabletDetails);
          didSeedExtra = true;
        }
        const loadedStore: ServerStore = {
          version: 5,
          facilities: parsed.facilities,
          items: enrichedItems,
          batches: Array.isArray(parsed.batches) ? parsed.batches : [],
          suppliers: Array.isArray(parsed.suppliers) ? parsed.suppliers : structuredClone(INITIAL_SUPPLIERS),
          subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
          reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
          wishlist: Array.isArray(parsed.wishlist) ? parsed.wishlist : [],
          addresses: Array.isArray(parsed.addresses) ? parsed.addresses : [],
          auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
          transactions: parsed.transactions,
          orders: parsed.orders,
          sales: Array.isArray(parsed.sales) ? parsed.sales : structuredClone(INITIAL_SALES),
          acknowledgedAlertIds: Array.isArray(parsed.acknowledgedAlertIds)
            ? parsed.acknowledgedAlertIds
            : [],
          settings: { ...INITIAL_SETTINGS, ...(parsed.settings ?? {}) },
          storefrontSettings: {
            ...INITIAL_STOREFRONT_SETTINGS,
            ...(parsed.storefrontSettings ?? {}),
          },
          ownerAccount: {
            email: ownerAuth.email,
            salt: '',
            passwordHash: '',
          },
          language: VALID_LANGUAGES.includes(parsed.language as LanguageCode)
            ? (parsed.language as LanguageCode)
            : 'en',
          isWebsiteClosed: Boolean(parsed.isWebsiteClosed),
          accessConfig:
            parsed.accessConfig && typeof parsed.accessConfig.accessCode === 'string'
              ? {
                  accessCode: parsed.accessConfig.accessCode.trim() || INITIAL_ACCESS_CONFIG.accessCode,
                  requireAccessCode: Boolean(parsed.accessConfig.requireAccessCode),
                  updatedAt: parsed.accessConfig.updatedAt || INITIAL_ACCESS_CONFIG.updatedAt,
                }
              : structuredClone(INITIAL_ACCESS_CONFIG),
          ownerAuth,
          ownerProfile: parsed.ownerProfile ?? {
            name: (parsed.settings?.pharmacistLead as string | undefined) || INITIAL_SETTINGS.pharmacistLead,
            phone: '',
            avatarUrl: '',
          },
          users: Array.isArray(parsed.users)
            ? parsed.users.map((u) => ({
                ...u,
                role: normalizeRole(u.role),
                permissions:
                  normalizeRole(u.role) === 'STAFF'
                    ? sanitizePermissions(u.permissions)
                    : [],
                isActive: u.isActive !== false,
              }))
            : [],
          passwordResets: Array.isArray(parsed.passwordResets)
            ? parsed.passwordResets.filter((r) => !r.used && r.expiresAt > Date.now())
            : [],
          babyCareSeeded: true,
          personalCareSeeded: true,
          tabletDetailsSeeded: true,
          babyCareMeta:
            parsed.babyCareMeta &&
            Array.isArray(parsed.babyCareMeta.customBrands) &&
            Array.isArray(parsed.babyCareMeta.customSubcategories)
              ? {
                  customSubcategories: parsed.babyCareMeta.customSubcategories,
                  customBrands: parsed.babyCareMeta.customBrands,
                }
              : {
                  customSubcategories: [],
                  customBrands: structuredClone(DEFAULT_BABY_CARE_BRANDS),
                },
          userWishlists:
            parsed.userWishlists && typeof parsed.userWishlists === 'object'
              ? parsed.userWishlists
              : {},
          aiConversations: Array.isArray(parsed.aiConversations)
            ? parsed.aiConversations
            : [],
          aiMemories:
            parsed.aiMemories && typeof parsed.aiMemories === 'object'
              ? parsed.aiMemories
              : {},
          supportTickets: Array.isArray(parsed.supportTickets)
            ? parsed.supportTickets
            : [],
          schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1,
          migrations: Array.isArray(parsed.migrations) ? parsed.migrations : [],
          payments: Array.isArray(parsed.payments) ? parsed.payments : [],
        };
        const mig = runStoreMigrations(loadedStore, {
          storeFile: STORE_FILE,
          backupDir: BACKUP_DIR,
        });
        if (mig.applied.length > 0) {
          console.info(
            `[MediStock DB Migration] Applied ${mig.applied.join(', ')}${mig.backupFile ? ` (backup: ${mig.backupFile})` : ''}`
          );
          didSeedExtra = true;
        }
        if (didSeedExtra) {
          saveStore(loadedStore);
        }
        return loadedStore;
      }
    }
  } catch {
    // Fall back to fresh seed store
  }
  const fresh = buildSeedStore();
  runStoreMigrations(fresh);
  saveStore(fresh);
  return fresh;
}

let store = loadStore();

// Never leak password hashes or salts in any HTTP response
function toClientStateForUser(s: ServerStore, session: SessionRecord): AppState {
  const userWishlist = s.userWishlists?.[session.userId] ?? (session.role === 'OWNER' ? s.wishlist || [] : []);
  const userAddresses = (s.addresses || []).filter((a) => a.userId === session.userId);
  const babyCareMeta = s.babyCareMeta ?? {
    customSubcategories: [],
    customBrands: structuredClone(DEFAULT_BABY_CARE_BRANDS),
  };

  if (session.role === 'OWNER') {
    return {
      version: s.version,
      facilities: s.facilities,
      items: s.items,
      batches: s.batches || [],
      suppliers: s.suppliers || [],
      subscriptions: s.subscriptions || [],
      reviews: s.reviews || [],
      wishlist: userWishlist,
      addresses: userAddresses,
      auditLogs: s.auditLogs || [],
      transactions: s.transactions,
      orders: s.orders,
      sales: s.sales,
      acknowledgedAlertIds: s.acknowledgedAlertIds,
      settings: s.settings,
      storefrontSettings: s.storefrontSettings,
      ownerAccount: {
        email: s.ownerAuth.email,
        salt: '',
        passwordHash: '',
      },
      language: s.language,
      isWebsiteClosed: s.isWebsiteClosed,
      accessConfig: s.accessConfig,
      babyCareMeta,
    };
  }

  if (session.role === 'STAFF') {
    const perms = new Set(session.permissions);
    const canInventory = perms.has('inventory');
    return {
      version: s.version,
      facilities: s.facilities,
      items: canInventory ? s.items : s.items.map(stripItemPurchasePrice),
      batches: canInventory
        ? s.batches || []
        : (s.batches || []).map(({ purchasePrice: _omit, ...safe }) => safe),
      suppliers: perms.has('suppliers') ? s.suppliers || [] : [],
      subscriptions: [],
      reviews: s.reviews || [],
      wishlist: userWishlist,
      addresses: userAddresses,
      auditLogs: [],
      transactions: perms.has('transactions') ? s.transactions : [],
      orders: perms.has('orders') ? s.orders : [],
      sales: perms.has('sales') ? s.sales : [],
      acknowledgedAlertIds: perms.has('alerts') ? s.acknowledgedAlertIds : [],
      settings: s.settings,
      storefrontSettings: s.storefrontSettings,
      ownerAccount: { email: '', salt: '', passwordHash: '' },
      language: s.language,
      isWebsiteClosed: s.isWebsiteClosed,
      accessConfig: {
        accessCode: '',
        requireAccessCode: s.accessConfig.requireAccessCode,
        updatedAt: s.accessConfig.updatedAt,
      },
      babyCareMeta,
    };
  }

  // CUSTOMER: strictly catalog + own orders/wishlist/addresses; never expose owner/staff/internal data
  return {
    version: s.version,
    facilities: s.facilities,
    items: s.items.filter((i) => i.isActive !== false).map(stripItemPurchasePrice),
    batches: (s.batches || []).map(({ purchasePrice: _omit, ...safe }) => safe),
    suppliers: [],
    subscriptions: (s.subscriptions || []).filter((sub) => sub.userId === session.userId),
    reviews: s.reviews || [],
    wishlist: userWishlist,
    addresses: userAddresses,
    auditLogs: [],
    transactions: [],
    orders: [],
    sales: s.sales.filter(
      (sale) => sale.customerEmail.toLowerCase() === session.email.toLowerCase()
    ),
    acknowledgedAlertIds: [],
    settings: s.settings,
    storefrontSettings: s.storefrontSettings,
    ownerAccount: { email: '', salt: '', passwordHash: '' },
    language: s.language,
    isWebsiteClosed: s.isWebsiteClosed,
    accessConfig: {
      accessCode: '',
      requireAccessCode: s.accessConfig.requireAccessCode,
      updatedAt: s.accessConfig.updatedAt,
    },
    babyCareMeta,
  };
}

function toPublicBootstrap(s: ServerStore) {
  return {
    settings: s.settings,
    storefrontSettings: s.storefrontSettings,
    language: s.language,
    isWebsiteClosed: s.isWebsiteClosed,
    requireAccessCode: s.accessConfig.requireAccessCode,
    items: s.items.filter((i) => i.isActive !== false).map(stripItemPurchasePrice),
    batches: (s.batches || []).map(({ purchasePrice: _omit, ...safe }) => safe),
    facilities: s.facilities,
    reviews: s.reviews || [],
    babyCareMeta: s.babyCareMeta ?? {
      customSubcategories: [],
      customBrands: structuredClone(DEFAULT_BABY_CARE_BRANDS),
    },
  };
}

function verifyOwnerPasswordValue(password: string): boolean {
  if (typeof password !== 'string' || password.length === 0) return false;
  const envPass = process.env.OWNER_PASSWORD;
  if (envPass && envPass.length > 0) {
    return safeEqualText(password, envPass);
  }
  const candidateHash = hashScrypt(password, store.ownerAuth.salt);
  return safeEqualHex(candidateHash, store.ownerAuth.scryptHash);
}

function extractSessionToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }
  const cookies = parseCookies(req.headers.cookie);
  const fromCookie = cookies[SESSION_COOKIE_NAME];
  return fromCookie && fromCookie.length > 0 ? fromCookie : null;
}

function getValidSession(req: Request): SessionRecord | null {
  const token = extractSessionToken(req);
  if (!token) return null;
  const record = activeSessions.get(token);
  if (!record) return null;
  if (Date.now() > record.expiresAt) {
    activeSessions.delete(token);
    return null;
  }
  if (record.role !== 'OWNER') {
    const liveUser = store.users.find((u) => u.id === record.userId);
    if (!liveUser || liveUser.isActive === false) {
      activeSessions.delete(token);
      return null;
    }
    record.role = normalizeRole(liveUser.role);
    record.permissions =
      record.role === 'STAFF' ? sanitizePermissions(liveUser.permissions) : [];
    record.name = liveUser.name;
    record.phone = liveUser.phone ?? '';
    record.avatarUrl = liveUser.avatarUrl ?? '';
  }
  return record;
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const session = getValidSession(req);
  if (!session) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  next();
}

function requireStaffOrOwner(requiredPermission?: StaffPermission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const session = getValidSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (session.role === 'OWNER') {
      next();
      return;
    }
    if (session.role !== 'STAFF') {
      res.status(403).json({ error: 'Access denied. Staff or owner privileges required.' });
      return;
    }
    if (requiredPermission && !session.permissions.includes(requiredPermission)) {
      res.status(403).json({
        error: `Access denied. Missing required '${requiredPermission}' permission.`,
      });
      return;
    }
    next();
  };
}

function requireOwnerRole(req: Request, res: Response, next: NextFunction): void {
  const session = getValidSession(req);
  if (!session) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (session.role !== 'OWNER') {
    res.status(403).json({ error: 'Access denied. Owner privileges required.' });
    return;
  }
  next();
}

function verifyUserPassword(session: SessionRecord, password: string): boolean {
  if (session.role === 'OWNER') {
    return verifyOwnerPasswordValue(password);
  }
  const member = store.users.find((u) => u.id === session.userId);
  if (!member || typeof password !== 'string' || !password) return false;
  return safeEqualHex(hashScrypt(password, member.salt), member.scryptHash);
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function cleanString(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;
const SAFE_PHONE_RE = /^[0-9+\-\s()]{0,30}$/;

function sanitizeImageUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('/medicine-images/') ||
    trimmed.startsWith('/baby-care-images/') ||
    trimmed.startsWith('/personal-care-images/')
  ) {
    return /^\/(?:medicine-images|baby-care-images|personal-care-images)\/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i.test(
      trimmed
    )
      ? trimmed
      : '';
  }
  if (SAFE_RASTER_DATA_URL_RE.test(trimmed)) {
    return isSafeImageDataUrl(trimmed, 900_000) ? trimmed : '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed.slice(0, 500);
    }
  } catch {
    // Reject invalid URL
  }
  return '';
}

function sanitizeSymptoms(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cleaned = Array.from(
    new Set(
      value
        .map((v) => cleanString(v, 40).toLowerCase())
        .filter((v) => v.length >= 2)
    )
  ).slice(0, 20);
  return cleaned;
}

function sanitizePublicSale(sale: CustomerSale, includePrescription = false) {
  return {
    id: sale.id,
    orderNumber: sale.orderNumber,
    customerName: sale.customerName,
    customerEmail: sale.customerEmail,
    customerPhone: sale.customerPhone,
    shippingAddress: sale.shippingAddress,
    paymentMethod: sale.paymentMethod,
    ...(includePrescription && sale.rxAuthorization
      ? { rxAuthorization: sale.rxAuthorization }
      : {}),
    status: sale.status,
    lines: sale.lines,
    subtotal: sale.subtotal,
    taxAmount: sale.taxAmount,
    shippingFee: sale.shippingFee,
    coldChainFee: sale.coldChainFee,
    totalCost: sale.totalCost,
    ...(sale.refundAmount ? { refundAmount: sale.refundAmount, refundedAt: sale.refundedAt, refundReason: sale.refundReason } : {}),
    verifiedByOwner: sale.verifiedByOwner,
    verifiedAt: sale.verifiedAt,
    verifiedBy: sale.verifiedBy,
    createdAt: sale.createdAt,
    updatedAt: sale.updatedAt,
    notes: sale.notes,
  };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use(express.json({ limit: '4mb' }));
  // Return clean JSON 400 for malformed JSON bodies without exposing stack traces
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === 'object' && 'status' in err && (err as { status?: number }).status === 400 && 'body' in err) {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
    next(err);
  });

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'MediStock API' });
  });

  // Public bootstrap (never includes secrets, password hashes, or other customers' orders)
  app.get('/api/bootstrap', (_req, res) => {
    res.json(toPublicBootstrap(store));
  });

  // Public access code check (rate-limited against brute force)
  app.post('/api/access/verify', (req, res) => {
    const ipKey = `access:${hashClientIp(req.ip || req.socket.remoteAddress)}`;
    const rl = checkAuthRateLimit(ipKey, 10, 60_000);
    if (!rl.allowed) {
      res.status(429).json({ valid: false, error: `Too many attempts. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    const candidate = cleanString(req.body?.code, 64).toUpperCase();
    const expected = store.accessConfig.accessCode.trim().toUpperCase();
    if (!candidate || !safeEqualText(candidate, expected)) {
      res.status(403).json({ valid: false, error: 'Invalid access code.' });
      return;
    }
    res.json({ valid: true });
  });

  // Order tracking: blocks unauthenticated email-only enumeration & unauthorized prescription exposure
  app.post('/api/orders/track', (req, res) => {
    const rl = checkAuthRateLimit(`track:${hashClientIp(req.ip || req.socket.remoteAddress)}`, 20, 60_000);
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Please wait ${rl.retryAfterSec}s.` });
      return;
    }
    const query = cleanString(req.body?.query, 160).toLowerCase();
    const emailConfirm = cleanString(req.body?.email, 160).toLowerCase();
    if (!query) {
      res.status(400).json({ error: 'Order number is required.' });
      return;
    }
    const session = getValidSession(req);
    const isAdminOrSales = Boolean(
      session &&
        (session.role === 'OWNER' ||
          (session.role === 'STAFF' && session.permissions.includes('sales')))
    );
    const match = store.sales.find((s) => {
      const ordMatch = s.orderNumber.toLowerCase() === query;
      if (isAdminOrSales) {
        return ordMatch || s.customerEmail.toLowerCase() === query;
      }
      if (session) {
        return (
          s.customerEmail.toLowerCase() === session.email.toLowerCase() &&
          (ordMatch || s.customerEmail.toLowerCase() === query)
        );
      }
      // Unauthenticated guest: require exact orderNumber AND (if query is an email, reject!)
      if (!ordMatch) return false;
      if (emailConfirm && s.customerEmail.toLowerCase() !== emailConfirm) return false;
      return true;
    });
    if (!match) {
      res.status(404).json({ error: 'No matching order found for your request.' });
      return;
    }
    const canViewPrescription =
      isAdminOrSales ||
      Boolean(session && match.customerEmail.toLowerCase() === session.email.toLowerCase());
    if (!session && !emailConfirm) {
      // Unauthenticated lookup by orderNumber only returns minimal non-PII status summary
      res.json({
        sale: {
          id: match.id,
          orderNumber: match.orderNumber,
          customerName: 'Verified Customer',
          customerEmail: '',
          customerPhone: '',
          shippingAddress: '',
          paymentMethod: match.paymentMethod,
          status: match.status,
          lines: match.lines,
          subtotal: match.subtotal,
          taxAmount: match.taxAmount,
          shippingFee: match.shippingFee,
          coldChainFee: match.coldChainFee,
          totalCost: match.totalCost,
          createdAt: match.createdAt,
          updatedAt: match.updatedAt,
          notes: '',
        },
      });
      return;
    }
    res.json({ sale: sanitizePublicSale(match, canViewPrescription) });
  });

  // Authenticated customer's own orders
  app.get('/api/orders/mine', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const isAdminOrSales =
      session.role === 'OWNER' ||
      (session.role === 'STAFF' && session.permissions.includes('sales'));
    const list = isAdminOrSales
      ? store.sales
      : store.sales.filter(
          (s) => s.customerEmail.toLowerCase() === session.email.toLowerCase()
        );
    res.json({ sales: list.map((s) => sanitizePublicSale(s, true)) });
  });

  // Public customer checkout — server computes authoritative totals from inventory
  app.post('/api/orders', (req, res) => {
    if (store.isWebsiteClosed) {
      res.status(403).json({ error: 'Online orders are currently paused by the owner.' });
      return;
    }

    const body = req.body ?? {};
    if (store.accessConfig.requireAccessCode) {
      const providedCode = cleanString(body.accessCode, 64).toUpperCase();
      const expectedCode = store.accessConfig.accessCode.trim().toUpperCase();
      if (!providedCode || !safeEqualText(providedCode, expectedCode)) {
        res.status(403).json({ error: 'Valid website access code is required to place an order.' });
        return;
      }
    }

    const rawCart = Array.isArray(body.cart) ? body.cart : [];
    if (rawCart.length === 0) {
      res.status(400).json({ error: 'Your cart is empty.' });
      return;
    }

    const customerName = cleanString(body.customerName, 120);
    const customerEmail = cleanString(body.customerEmail, 160);
    const customerPhone = cleanString(body.customerPhone, 40);
    const shippingAddress = cleanString(body.shippingAddress, 300);
    const rxAuthorization = cleanString(body.rxAuthorization, 100);
    const notes = cleanString(body.notes, 300);
    const paymentMethod: PaymentMethod = VALID_PAYMENTS.includes(body.paymentMethod)
      ? body.paymentMethod
      : 'phonepe';

    if (!customerName || !customerEmail || !shippingAddress) {
      res.status(400).json({ error: 'Please provide name, email, and delivery address.' });
      return;
    }

    const itemMap = new Map(store.items.map((i) => [i.id, i]));
    const lines: CustomerSaleLine[] = [];
    let subtotal = 0;
    let hasColdChain = false;
    let hasControlled = false;

    const aggregated = new Map<string, number>();
    for (const entry of rawCart) {
      const itemId = cleanString(entry?.itemId, 80);
      const qty = Math.floor(Number(entry?.quantity));
      if (!itemId || !Number.isFinite(qty) || qty <= 0) {
        res.status(400).json({ error: 'Invalid cart item quantity.' });
        return;
      }
      aggregated.set(itemId, (aggregated.get(itemId) ?? 0) + qty);
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const batchAllocations = new Map<string, Array<{ batchId: string; batchNumber: string; take: number }>>();

    for (const [itemId, qty] of aggregated.entries()) {
      const item = itemMap.get(itemId);
      if (!item || item.isActive === false) {
        res.status(400).json({ error: 'One of the requested items is no longer available.' });
        return;
      }
      const activeItemBatches = (store.batches || []).filter(
        (b) => b.itemId === item.id && b.isActive !== false && b.quantity > 0
      );
      if (activeItemBatches.length > 0) {
        const validBatches = activeItemBatches
          .filter((b) => !b.expiryDate || b.expiryDate >= todayIso)
          .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
        const validStock = validBatches.reduce((sum, b) => sum + b.quantity, 0);
        if (validStock < qty) {
          res.status(409).json({
            error: `Insufficient non-expired batch stock for ${item.name}. Only ${validStock} valid unit(s) available.`,
          });
          return;
        }
        let remaining = qty;
        const plan: Array<{ batchId: string; batchNumber: string; take: number }> = [];
        for (const b of validBatches) {
          if (remaining <= 0) break;
          const take = Math.min(b.quantity, remaining);
          plan.push({ batchId: b.id, batchNumber: b.batchNumber, take });
          remaining -= take;
        }
        batchAllocations.set(item.id, plan);
      } else {
        if (item.expiryDate && item.expiryDate < todayIso) {
          res.status(409).json({
            error: `${item.name} is expired (${item.expiryDate}) and cannot be dispensed.`,
          });
          return;
        }
        if (item.quantity < qty) {
          res.status(409).json({
            error: `Insufficient stock for ${item.name}. Only ${item.quantity} available.`,
          });
          return;
        }
      }
      const isCold =
        item.storage === 'Cold Chain (2-8°C)' || item.storage === 'Frozen (-20°C)';
      if (isCold) hasColdChain = true;
      if (item.isControlled) hasControlled = true;

      const lineTotal = Math.round(qty * item.unitCost * 100) / 100;
      subtotal += lineTotal;
      lines.push({
        itemId: item.id,
        itemName: item.name,
        sku: item.sku,
        unit: item.unit,
        quantity: qty,
        unitPrice: item.unitCost,
        lineTotal,
        isColdChain: isCold,
        isControlled: item.isControlled,
      });
    }

    if (hasControlled && !rxAuthorization) {
      res.status(400).json({
        error: 'Controlled substances require a valid Prescription or Clinic License ID.',
      });
      return;
    }

    const sf = store.storefrontSettings;
    subtotal = Math.round(subtotal * 100) / 100;
    const taxAmount = Math.round(subtotal * (sf.taxRatePercent / 100) * 100) / 100;
    const shippingFee = subtotal >= sf.freeShippingThreshold ? 0 : sf.standardShippingFee;
    const coldChainFee = hasColdChain ? sf.coldChainFee : 0;
    const totalCost = Math.round((subtotal + taxAmount + shippingFee + coldChainFee) * 100) / 100;

    const now = new Date().toISOString();
    const existingOrderNos = new Set(store.sales.map((s) => s.orderNumber.toUpperCase()));
    let orderNumber = '';
    do {
      orderNumber = `ORD-${new Date().getFullYear()}-${crypto.randomInt(1000, 999999)}`;
    } while (existingOrderNos.has(orderNumber.toUpperCase()));
    const newSale: CustomerSale = {
      id: `sale-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      orderNumber,
      customerName,
      customerEmail,
      customerPhone,
      shippingAddress,
      paymentMethod,
      rxAuthorization: rxAuthorization || undefined,
      status: 'confirmed',
      lines,
      subtotal,
      taxAmount,
      shippingFee,
      coldChainFee,
      totalCost,
      verifiedByOwner: false,
      createdAt: now,
      updatedAt: now,
      notes,
    };

    const newTxs: StockTransaction[] = [];
    // Apply FEFO deductions to allocated batches first
    if (batchAllocations.size > 0) {
      const deductByBatch = new Map<string, number>();
      for (const plan of batchAllocations.values()) {
        for (const step of plan) {
          deductByBatch.set(step.batchId, (deductByBatch.get(step.batchId) ?? 0) + step.take);
        }
      }
      store.batches = (store.batches || []).map((b) => {
        const take = deductByBatch.get(b.id);
        return take ? { ...b, quantity: Math.max(0, b.quantity - take) } : b;
      });
    }
    store.items = store.items.map((item) => {
      const bought = aggregated.get(item.id);
      if (!bought) return item;
      const nextQty = Math.max(0, item.quantity - bought);
      const plan = batchAllocations.get(item.id);
      const fefoNote = plan && plan.length > 0
        ? ` FEFO: ${plan.map((p) => `${p.batchNumber}(${p.take})`).join(', ')}.`
        : '';
      newTxs.push({
        id: `tx-${Date.now()}-${crypto.randomBytes(2).toString('hex')}-${item.sku}`,
        itemId: item.id,
        itemName: item.name,
        sku: item.sku,
        facilityId: item.facilityId,
        type: 'dispense',
        quantityDelta: -bought,
        previousQty: item.quantity,
        newQty: nextQty,
        reference: orderNumber,
        performedBy: `Customer: ${customerName}`,
        timestamp: now,
        notes: `Online order (${paymentMethod.replace('_', ' ')}).${fefoNote}`,
      });
      return { ...item, quantity: nextQty, lastUpdated: now };
    });
    const callerSession = getValidSession(req);
    const paymentRecord: PaymentRecord = {
      id: `pay-sale-${newSale.id}`,
      saleId: newSale.id,
      orderNumber: newSale.orderNumber,
      userId: callerSession?.userId,
      customerEmail: newSale.customerEmail,
      method: newSale.paymentMethod,
      amount: newSale.totalCost,
      refundAmount: 0,
      status: derivePaymentStatusFromSale(newSale),
      createdAt: now,
      updatedAt: now,
    };
    store.transactions = [...newTxs, ...store.transactions];
    store.sales = [newSale, ...store.sales];
    store.payments = [paymentRecord, ...(store.payments || [])];
    logAudit(
      callerSession ? callerSession.name : `Customer: ${customerName}`,
      'ORDER_CREATED',
      `Created order ${orderNumber} (${lines.length} line(s), total ${store.settings.currencySymbol}${totalCost}).`
    );
    saveStore(store);

    const canSeeCosts = Boolean(
      callerSession &&
        (callerSession.role === 'OWNER' ||
          (callerSession.role === 'STAFF' && callerSession.permissions.includes('inventory')))
    );
    res.status(201).json({
      sale: sanitizePublicSale(newSale, true),
      items: canSeeCosts ? store.items : store.items.map(stripItemPurchasePrice),
      transactions: newTxs,
    });
  });

  // User Registration & Authentication Routes (Automatic Role Detection: OWNER / STAFF / CUSTOMER)
  app.post('/api/auth/register', (req, res) => {
    const regRl = checkAuthRateLimit(`reg:${hashClientIp(req.ip || req.socket.remoteAddress)}`, 8, 60_000);
    if (!regRl.allowed) {
      res.status(429).json({ error: `Too many registration attempts. Try again in ${regRl.retryAfterSec}s.` });
      return;
    }
    const name = cleanString(req.body?.name, 120);
    const email = cleanString(req.body?.email, 160).toLowerCase();
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim().slice(0, 30) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (name.length < 2) {
      res.status(400).json({ error: 'Please enter your full name.' });
      return;
    }
    if (!email || !EMAIL_REGEX.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (phone && !SAFE_PHONE_RE.test(phone)) {
      res.status(400).json({ error: 'Please enter a valid phone number.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }

    const ownerEmailLower = (process.env.OWNER_EMAIL?.trim() || store.ownerAuth.email).toLowerCase();
    const emailTaken =
      email === ownerEmailLower || store.users.some((u) => u.email.toLowerCase() === email);
    if (emailTaken) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }
    const normPhone = normalizePhone(phone);
    if (normPhone.length >= 7) {
      const phoneTaken =
        phonesMatch(store.ownerProfile?.phone || '', phone) ||
        store.users.some((u) => phonesMatch(u.phone || '', phone));
      if (phoneTaken) {
        res.status(409).json({ error: 'An account with this phone number already exists.' });
        return;
      }
    }

    // Security: public registration ALWAYS creates CUSTOMER role (ignores any client-supplied role/permissions)
    const salt = crypto.randomBytes(16).toString('hex');
    const newUser: RegisteredUser = {
      id: `usr-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      name,
      email,
      phone,
      avatarUrl: '',
      role: 'CUSTOMER',
      permissions: [],
      isActive: true,
      salt,
      scryptHash: hashScrypt(password, salt),
      createdAt: new Date().toISOString(),
    };
    store.users = [...store.users, newUser];
    logAudit(name, 'REGISTER', `Customer account registered (${email}).`);
    saveStore(store);

    const token = crypto.randomBytes(32).toString('hex');
    const sessionRecord: SessionRecord = {
      userId: newUser.id,
      name: newUser.name,
      email: newUser.email,
      phone: newUser.phone,
      avatarUrl: newUser.avatarUrl,
      role: 'CUSTOMER',
      permissions: [],
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    activeSessions.set(token, sessionRecord);
    setSessionCookie(req, res, token);

    res.status(201).json({
      token,
      redirectTo: getRedirectForRole('CUSTOMER'),
      user: {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
        phone: newUser.phone ?? '',
        avatarUrl: newUser.avatarUrl ?? '',
        role: 'CUSTOMER' as const,
        permissions: [] as StaffPermission[],
      },
      state: toClientStateForUser(store, sessionRecord),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const ipHash = hashClientIp(req.ip || req.socket.remoteAddress);
    const loginRl = checkAuthRateLimit(`login:${ipHash}`, 15, 60_000);
    if (!loginRl.allowed) {
      logAudit(`ip:${ipHash}`, 'LOGIN_RATE_LIMITED', 'Blocked excessive login attempts.');
      saveStore(store);
      res.status(429).json({ error: `Too many login attempts. Please wait ${loginRl.retryAfterSec}s.` });
      return;
    }
    const rawIdentifier = cleanString(req.body?.identifier ?? req.body?.email, 160);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!rawIdentifier || !password) {
      res.status(401).json({ error: 'Invalid email, phone number, or password.' });
      return;
    }

    const isEmailInput = rawIdentifier.includes('@');
    const idLower = rawIdentifier.toLowerCase();

    const expectedOwnerEmail = (
      process.env.OWNER_EMAIL?.trim() || store.ownerAuth.email
    ).toLowerCase();
    const matchesOwner = isEmailInput
      ? idLower === expectedOwnerEmail
      : phonesMatch(store.ownerProfile?.phone || '', rawIdentifier);

    if (matchesOwner && verifyOwnerPasswordValue(password)) {
      const token = crypto.randomBytes(32).toString('hex');
      const ownerUser = {
        id: 'owner',
        name: store.ownerProfile?.name || store.settings.pharmacistLead || 'Store Owner',
        email: store.ownerAuth.email,
        phone: store.ownerProfile?.phone ?? '',
        avatarUrl: store.ownerProfile?.avatarUrl ?? '',
        role: 'OWNER' as const,
        permissions: [...ALL_STAFF_PERMISSIONS],
      };
      const sessionRecord: SessionRecord = {
        userId: ownerUser.id,
        name: ownerUser.name,
        email: ownerUser.email,
        phone: ownerUser.phone,
        avatarUrl: ownerUser.avatarUrl,
        role: 'OWNER',
        permissions: [...ALL_STAFF_PERMISSIONS],
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      activeSessions.set(token, sessionRecord);
      setSessionCookie(req, res, token);
      logAudit(ownerUser.name, 'LOGIN_SUCCESS', `OWNER signed in (ip:${ipHash}).`);
      saveStore(store);
      res.json({
        token,
        redirectTo: getRedirectForRole('OWNER'),
        user: ownerUser,
        state: toClientStateForUser(store, sessionRecord),
      });
      return;
    }

    const account = store.users.find((u) => {
      if (isEmailInput) {
        return u.email.toLowerCase() === idLower;
      }
      return phonesMatch(u.phone || '', rawIdentifier);
    });

    if (account && safeEqualHex(hashScrypt(password, account.salt), account.scryptHash)) {
      if (account.isActive === false) {
        logAudit(account.email, 'LOGIN_BLOCKED', `Deactivated account login attempt (ip:${ipHash}).`);
        saveStore(store);
        res.status(403).json({
          error: 'This account has been deactivated. Please contact the store owner.',
        });
        return;
      }
      const role = normalizeRole(account.role);
      const permissions = role === 'STAFF' ? sanitizePermissions(account.permissions) : [];
      const token = crypto.randomBytes(32).toString('hex');
      const sessionRecord: SessionRecord = {
        userId: account.id,
        name: account.name,
        email: account.email,
        phone: account.phone ?? '',
        avatarUrl: account.avatarUrl ?? '',
        role,
        permissions,
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      activeSessions.set(token, sessionRecord);
      setSessionCookie(req, res, token);
      logAudit(account.name, 'LOGIN_SUCCESS', `${role} signed in (ip:${ipHash}).`);
      saveStore(store);
      res.json({
        token,
        redirectTo: getRedirectForRole(role),
        user: {
          id: account.id,
          name: account.name,
          email: account.email,
          phone: account.phone ?? '',
          avatarUrl: account.avatarUrl ?? '',
          role,
          permissions,
        },
        state: toClientStateForUser(store, sessionRecord),
      });
      return;
    }

    logAudit(`ip:${ipHash}`, 'LOGIN_FAILED', `Failed login attempt for identifier "${idLower.slice(0, 60)}".`);
    saveStore(store);
    res.status(401).json({ error: 'Invalid email, phone number, or password.' });
  });

  // Safe session check for page refresh hydration (never leaks 401 noise when logged out)
  app.get('/api/auth/session', (req, res) => {
    const session = getValidSession(req);
    if (!session) {
      res.json({ authenticated: false });
      return;
    }
    res.json({
      authenticated: true,
      redirectTo: getRedirectForRole(session.role),
      user: {
        id: session.userId,
        name: session.name,
        email: session.email,
        phone: session.phone ?? '',
        avatarUrl: session.avatarUrl ?? '',
        role: session.role,
        permissions: session.permissions,
      },
      state: toClientStateForUser(store, session),
    });
  });

  app.get('/api/auth/state', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    res.json({ state: toClientStateForUser(store, session) });
  });

  // Forgot password: generates a hashed single-use 6-digit reset code (15-min TTL)
  // Security: never reveals whether the account exists and never returns the code in HTTP responses.
  app.post('/api/auth/forgot-password', (req, res) => {
    const forgotRl = checkAuthRateLimit(`forgot:${hashClientIp(req.ip || req.socket.remoteAddress)}`, 5, 60_000);
    if (!forgotRl.allowed) {
      res.status(429).json({ error: `Too many recovery requests. Try again in ${forgotRl.retryAfterSec}s.` });
      return;
    }
    const rawIdentifier = cleanString(req.body?.identifier ?? req.body?.email, 160);
    const genericMsg =
      'If an account matches those details, a 6-digit password reset code has been generated and logged for local recovery (valid for 15 minutes).';

    if (!rawIdentifier) {
      res.status(400).json({ error: 'Please enter your registered email or phone number.' });
      return;
    }

    const isEmailInput = rawIdentifier.includes('@');
    const idLower = rawIdentifier.toLowerCase();

    const expectedOwnerEmail = (
      process.env.OWNER_EMAIL?.trim() || store.ownerAuth.email
    ).toLowerCase();
    const matchesOwner = isEmailInput
      ? idLower === expectedOwnerEmail
      : phonesMatch(store.ownerProfile?.phone || '', rawIdentifier);

    let targetUserId: string | null = null;
    let targetRole: UserRole = 'CUSTOMER';
    if (matchesOwner) {
      targetUserId = 'owner';
      targetRole = 'OWNER';
    } else {
      const account = store.users.find((u) => {
        if (isEmailInput) return u.email.toLowerCase() === idLower;
        return phonesMatch(u.phone || '', rawIdentifier);
      });
      if (account && account.isActive !== false) {
        targetUserId = account.id;
        targetRole = normalizeRole(account.role);
      }
    }

    if (targetUserId) {
      const code = String(crypto.randomInt(100000, 1000000));
      const salt = crypto.randomBytes(16).toString('hex');
      const codeHash = hashScrypt(code, salt);
      store.passwordResets = [
        ...(store.passwordResets || []).filter(
          (r) => !r.used && r.expiresAt > Date.now() && r.userId !== targetUserId
        ),
        {
          userId: targetUserId,
          role: targetRole,
          salt,
          codeHash,
          expiresAt: Date.now() + RESET_TTL_MS,
          used: false,
        },
      ];
      saveStore(store);
      if (process.env.NODE_ENV !== 'production') {
        console.info(
          `[MediStock Password Reset] account=${targetUserId} role=${targetRole} code=${code} expiresIn=15m`
        );
      } else {
        console.info(
          `[MediStock Password Reset] account=${targetUserId} role=${targetRole} issued (code suppressed in production logs)`
        );
      }
      logAudit(targetUserId, 'PASSWORD_RESET_REQUESTED', `Recovery code issued (role=${targetRole}).`);
      saveStore(store);
    }

    res.json({ ok: true, message: genericMsg });
  });

  app.post('/api/auth/reset-password', (req, res) => {
    const resetRl = checkAuthRateLimit(`reset:${hashClientIp(req.ip || req.socket.remoteAddress)}`, 10, 60_000);
    if (!resetRl.allowed) {
      res.status(429).json({ error: `Too many attempts. Try again in ${resetRl.retryAfterSec}s.` });
      return;
    }
    const rawIdentifier = cleanString(req.body?.identifier ?? req.body?.email, 160);
    const code = cleanString(req.body?.code, 16);
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (!rawIdentifier || !code) {
      res.status(400).json({ error: 'Email/phone and reset code are required.' });
      return;
    }
    if (newPassword.length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters.' });
      return;
    }

    const isEmailInput = rawIdentifier.includes('@');
    const idLower = rawIdentifier.toLowerCase();
    const expectedOwnerEmail = (
      process.env.OWNER_EMAIL?.trim() || store.ownerAuth.email
    ).toLowerCase();
    const matchesOwner = isEmailInput
      ? idLower === expectedOwnerEmail
      : phonesMatch(store.ownerProfile?.phone || '', rawIdentifier);

    let targetUserId: string | null = null;
    if (matchesOwner) {
      targetUserId = 'owner';
    } else {
      const account = store.users.find((u) => {
        if (isEmailInput) return u.email.toLowerCase() === idLower;
        return phonesMatch(u.phone || '', rawIdentifier);
      });
      if (account) targetUserId = account.id;
    }

    if (!targetUserId) {
      res.status(400).json({ error: 'Invalid or expired reset code.' });
      return;
    }

    const now = Date.now();
    const resetRec = (store.passwordResets || []).find(
      (r) =>
        r.userId === targetUserId &&
        !r.used &&
        r.expiresAt > now &&
        safeEqualHex(hashScrypt(code, r.salt), r.codeHash)
    );
    if (!resetRec) {
      const fail = recordResetFailure(targetUserId, 5);
      if (fail.locked) {
        store.passwordResets = (store.passwordResets || []).filter((r) => r.userId !== targetUserId);
        logAudit(targetUserId, 'PASSWORD_RESET_LOCKED', 'Invalidated reset code after 5 failed attempts.');
        saveStore(store);
      }
      res.status(400).json({ error: 'Invalid or expired reset code.' });
      return;
    }
    clearResetFailures(targetUserId);

    const nextSalt = crypto.randomBytes(16).toString('hex');
    const nextHash = hashScrypt(newPassword, nextSalt);
    if (targetUserId === 'owner') {
      store.ownerAuth = {
        ...store.ownerAuth,
        salt: nextSalt,
        scryptHash: nextHash,
      };
    } else {
      store.users = store.users.map((u) =>
        u.id === targetUserId ? { ...u, salt: nextSalt, scryptHash: nextHash } : u
      );
    }
    store.passwordResets = (store.passwordResets || []).filter(
      (r) => r.userId !== targetUserId && !r.used && r.expiresAt > now
    );
    revokeUserSessions(targetUserId);
    logAudit(targetUserId, 'PASSWORD_RESET', 'Password reset completed via recovery code.');
    saveStore(store);

    res.json({ ok: true, message: 'Password updated successfully. You can now sign in.' });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    res.json({
      user: {
        id: session.userId,
        name: session.name,
        email: session.email,
        phone: session.phone ?? '',
        avatarUrl: session.avatarUrl ?? '',
        role: session.role,
        permissions: session.permissions,
      },
    });
  });

  // Update authenticated user's own profile (name, phone, profile picture)
  app.put('/api/auth/profile', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const token = extractSessionToken(req)!;
    const name = cleanString(req.body?.name, 120);
    const phoneRaw = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    const avatarRaw = req.body?.avatarUrl;

    if (name.length < 2) {
      res.status(400).json({ error: 'Full name must be at least 2 characters.' });
      return;
    }
    if (phoneRaw && !SAFE_PHONE_RE.test(phoneRaw)) {
      res.status(400).json({ error: 'Please enter a valid phone number.' });
      return;
    }
    const normPhone = normalizePhone(phoneRaw);
    if (normPhone.length >= 7) {
      if (
        session.role !== 'OWNER' &&
        phonesMatch(store.ownerProfile?.phone || '', phoneRaw)
      ) {
        res.status(409).json({ error: 'Phone number is already registered.' });
        return;
      }
      const conflict = store.users.find(
        (u) => u.id !== session.userId && phonesMatch(u.phone || '', phoneRaw)
      );
      if (conflict) {
        res.status(409).json({ error: 'Phone number is already registered.' });
        return;
      }
    }

    let avatarUrl = session.avatarUrl ?? '';
    if (avatarRaw !== undefined) {
      if (avatarRaw === '' || avatarRaw === null) {
        avatarUrl = '';
      } else {
        const sanitized = sanitizeImageUrl(avatarRaw);
        if (!sanitized) {
          res.status(400).json({
            error: 'Profile picture must be a valid PNG, JPG, or WebP image (under 900 KB) or HTTPS URL.',
          });
          return;
        }
        avatarUrl = sanitized;
      }
    }

    if (session.role === 'OWNER') {
      store.ownerProfile = { name, phone: phoneRaw, avatarUrl };
      store.settings = { ...store.settings, pharmacistLead: name };
      saveStore(store);

      const updatedSession: SessionRecord = { ...session, name, phone: phoneRaw, avatarUrl };
      activeSessions.set(token, updatedSession);
      const updatedUser = {
        id: 'owner',
        name,
        email: store.ownerAuth.email,
        phone: phoneRaw,
        avatarUrl,
        role: 'OWNER' as const,
        permissions: [...ALL_STAFF_PERMISSIONS],
      };
      res.json({ user: updatedUser, state: toClientStateForUser(store, updatedSession) });
      return;
    }

    const idx = store.users.findIndex((u) => u.id === session.userId);
    if (idx === -1) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }
    const existing = store.users[idx];
    const updatedMember: RegisteredUser = {
      ...existing,
      name,
      phone: phoneRaw,
      avatarUrl,
    };
    store.users = store.users.map((u) => (u.id === session.userId ? updatedMember : u));
    saveStore(store);

    const role = normalizeRole(updatedMember.role);
    const permissions = role === 'STAFF' ? sanitizePermissions(updatedMember.permissions) : [];
    const updatedSession: SessionRecord = {
      ...session,
      name,
      phone: phoneRaw,
      avatarUrl,
      role,
      permissions,
    };
    activeSessions.set(token, updatedSession);
    const updatedUser = {
      id: updatedMember.id,
      name: updatedMember.name,
      email: updatedMember.email,
      phone: updatedMember.phone ?? '',
      avatarUrl: updatedMember.avatarUrl ?? '',
      role,
      permissions,
    };
    res.json({ user: updatedUser, state: toClientStateForUser(store, updatedSession) });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractSessionToken(req);
    if (token) activeSessions.delete(token);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/auth/verify', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyUserPassword(session, password)) {
      res.status(403).json({ verified: false, error: 'Incorrect password.' });
      return;
    }
    res.json({ verified: true });
  });

  // Protected Role-Scoped Workspace State Endpoints
  app.get('/api/owner/state', requireOwnerRole, (req, res) => {
    const session = getValidSession(req)!;
    res.json({ state: toClientStateForUser(store, session) });
  });

  app.get('/api/staff/state', requireStaffOrOwner(), (req, res) => {
    const session = getValidSession(req)!;
    res.json({ state: toClientStateForUser(store, session) });
  });

  // Owner-only Staff & Role Management
  app.get('/api/users', requireOwnerRole, (_req, res) => {
    res.json({ users: store.users.map(sanitizeStaffUserSummary) });
  });

  app.post('/api/staff', requireOwnerRole, (req, res) => {
    const ownerSession = getValidSession(req)!;
    const name = cleanString(req.body?.name, 120);
    const email = cleanString(req.body?.email, 160).toLowerCase();
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim().slice(0, 30) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const permissions = sanitizePermissions(req.body?.permissions);

    if (name.length < 2) {
      res.status(400).json({ error: 'Staff full name is required.' });
      return;
    }
    if (!email || !EMAIL_REGEX.test(email)) {
      res.status(400).json({ error: 'Please enter a valid staff email address.' });
      return;
    }
    if (phone && !SAFE_PHONE_RE.test(phone)) {
      res.status(400).json({ error: 'Please enter a valid phone number.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Temporary password must be at least 6 characters.' });
      return;
    }
    const ownerEmailLower = (process.env.OWNER_EMAIL?.trim() || store.ownerAuth.email).toLowerCase();
    if (email === ownerEmailLower || store.users.some((u) => u.email.toLowerCase() === email)) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }
    const normPhone = normalizePhone(phone);
    if (normPhone.length >= 7) {
      if (
        phonesMatch(store.ownerProfile?.phone || '', phone) ||
        store.users.some((u) => phonesMatch(u.phone || '', phone))
      ) {
        res.status(409).json({ error: 'An account with this phone number already exists.' });
        return;
      }
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const staffUser: RegisteredUser = {
      id: `stf-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      name,
      email,
      phone,
      avatarUrl: '',
      role: 'STAFF',
      permissions: permissions.length > 0 ? permissions : ['inventory'],
      isActive: true,
      salt,
      scryptHash: hashScrypt(password, salt),
      createdAt: new Date().toISOString(),
    };
    store.users = [...store.users, staffUser];
    logAudit(
      ownerSession.name,
      'STAFF_CREATED',
      `Created STAFF account ${email} with permissions: ${staffUser.permissions?.join(', ')}.`
    );
    saveStore(store);
    res.status(201).json({
      user: sanitizeStaffUserSummary(staffUser),
      users: store.users.map(sanitizeStaffUserSummary),
    });
  });

  app.patch('/api/users/:id/role', requireOwnerRole, (req, res) => {
    const ownerSession = getValidSession(req)!;
    const userId = req.params.id;
    const idx = store.users.findIndex((u) => u.id === userId);
    if (idx === -1) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }
    const existing = store.users[idx];
    const requestedRole = req.body?.role !== undefined ? String(req.body.role).trim().toUpperCase() : undefined;
    if (requestedRole === 'OWNER') {
      res.status(403).json({ error: 'Cannot grant OWNER role to another account.' });
      return;
    }
    if (requestedRole && requestedRole !== 'STAFF' && requestedRole !== 'CUSTOMER') {
      res.status(400).json({ error: 'Role must be STAFF or CUSTOMER.' });
      return;
    }
    const nextRole: UserRole = requestedRole
      ? (requestedRole as UserRole)
      : normalizeRole(existing.role);
    const nextPermissions =
      nextRole === 'STAFF'
        ? req.body?.permissions !== undefined
          ? sanitizePermissions(req.body.permissions)
          : sanitizePermissions(existing.permissions)
        : [];
    const nextActive =
      req.body?.isActive !== undefined ? Boolean(req.body.isActive) : existing.isActive !== false;

    const updated: RegisteredUser = {
      ...existing,
      role: nextRole,
      permissions: nextPermissions,
      isActive: nextActive,
    };
    store.users = store.users.map((u) => (u.id === userId ? updated : u));
    const roleChanged = normalizeRole(existing.role) !== nextRole;
    if (!nextActive || roleChanged) {
      revokeUserSessions(userId);
    }
    logAudit(
      ownerSession.name,
      'ROLE_UPDATED',
      `Updated ${updated.email}: role=${normalizeRole(existing.role)}->${nextRole}, perms=[${nextPermissions.join(',')}], active=${nextActive}.`
    );
    saveStore(store);
    res.json({
      user: sanitizeStaffUserSummary(updated),
      users: store.users.map(sanitizeStaffUserSummary),
    });
  });

  app.post('/api/users/:id/reset-password', requireOwnerRole, (req, res) => {
    const ownerSession = getValidSession(req)!;
    const userId = req.params.id;
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    if (newPassword.length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters.' });
      return;
    }
    const existing = store.users.find((u) => u.id === userId);
    if (!existing) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const scryptHash = hashScrypt(newPassword, salt);
    store.users = store.users.map((u) =>
      u.id === userId ? { ...u, salt, scryptHash } : u
    );
    revokeUserSessions(userId);
    logAudit(ownerSession.name, 'OWNER_RESET_PASSWORD', `Reset password for ${existing.email}.`);
    saveStore(store);
    res.json({ ok: true, message: `Password updated for ${existing.email}.` });
  });

  app.delete('/api/staff/:id', requireOwnerRole, (req, res) => {
    const ownerSession = getValidSession(req)!;
    const userId = req.params.id;
    const existing = store.users.find((u) => u.id === userId);
    if (!existing) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }
    store.users = store.users.filter((u) => u.id !== userId);
    revokeUserSessions(userId);
    logAudit(ownerSession.name, 'USER_REMOVED', `Removed user account ${existing.email}.`);
    saveStore(store);
    res.json({ deleted: true, users: store.users.map(sanitizeStaffUserSummary) });
  });

  app.get('/api/audit-logs', requireOwnerRole, (_req, res) => {
    res.json({ auditLogs: store.auditLogs || [] });
  });

  app.get('/api/payments', requireOwnerRole, (_req, res) => {
    res.json({ payments: store.payments || [] });
  });

  app.get('/api/database/report', requireOwnerRole, (_req, res) => {
    const integrity = inspectDatabaseIntegrity(store);
    res.json({
      ...integrity,
      migrations: store.migrations || [],
      backupsAvailable: fs.existsSync(BACKUP_DIR)
        ? fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.json')).sort().reverse().slice(0, 10)
        : [],
    });
  });

  app.get('/api/security/health', requireOwnerRole, (_req, res) => {
    res.json({
      passwordHashing: 'scrypt (64-byte key, 16-byte random salt, timingSafeEqual)',
      sessionStorage: 'HttpOnly SameSite=Lax Secure-on-HTTPS opaque tokens (12h TTL)',
      resetProtection: 'Hashed 6-digit single-use code (15m TTL, 5-attempt lockout)',
      rateLimiting: 'Enabled on login, register, forgot-password, reset-password, access-code, order-track',
      headers: [
        'X-Content-Type-Options: nosniff',
        'X-Frame-Options: SAMEORIGIN',
        'Referrer-Policy: strict-origin-when-cross-origin',
        'Permissions-Policy',
        'X-Powered-By disabled',
      ],
      uploadValidation: 'PNG/JPEG/WEBP magic-byte verification (<= 900KB)',
      prototypePollutionGuard: 'stripUnsafeKeys on backup imports',
      prescriptionProtection: 'Redacted on unauthenticated order tracking',
      sqlInjectionStatus: 'No SQL string queries (atomic JSON store + typed validation)',
    });
  });

  // Public items & dynamic medicine details (multi-batch aware)
  app.get('/api/items', (req, res) => {
    const category = cleanString(req.query.category, 60);
    const session = getValidSession(req);
    const canSeeCosts = Boolean(
      session && (session.role === 'OWNER' || (session.role === 'STAFF' && session.permissions.includes('inventory')))
    );
    const rawItems = category
      ? store.items.filter((i) => i.category === category)
      : store.items;
    const items = canSeeCosts ? rawItems : rawItems.map(stripItemPurchasePrice);
    res.json({ items });
  });

  app.get('/api/items/:id', (req, res) => {
    const item = store.items.find((i) => i.id === req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Medicine not found.' });
      return;
    }
    const session = getValidSession(req);
    const canSeeCosts = Boolean(
      session && (session.role === 'OWNER' || (session.role === 'STAFF' && session.permissions.includes('inventory')))
    );
    const batches = (store.batches || [])
      .filter((b) => b.itemId === item.id && b.isActive !== false)
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate))
      .map((b) => {
        if (canSeeCosts) return b;
        const { purchasePrice: _omit, ...pub } = b;
        return pub;
      });
    res.json({ item: canSeeCosts ? item : stripItemPurchasePrice(item), batches });
  });

  app.get('/api/items/:id/details', (req, res) => {
    const item = store.items.find((i) => i.id === req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Medicine not found.' });
      return;
    }
    const session = getValidSession(req);
    const canSeeCosts = Boolean(
      session && (session.role === 'OWNER' || (session.role === 'STAFF' && session.permissions.includes('inventory')))
    );
    const batches = (store.batches || [])
      .filter((b) => b.itemId === item.id && b.isActive !== false)
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate))
      .map((b) => {
        if (canSeeCosts) return b;
        const { purchasePrice: _omit, ...pub } = b;
        return pub;
      });
    const reviews = (store.reviews || []).filter((r) => r.itemId === item.id);
    const related = store.items
      .filter(
        (i) =>
          i.id !== item.id &&
          i.category === item.category &&
          i.isActive !== false
      )
      .slice(0, 4)
      .map((i) => (canSeeCosts ? i : stripItemPurchasePrice(i)));
    res.json({ item: canSeeCosts ? item : stripItemPurchasePrice(item), batches, reviews, related });
  });

  app.post('/api/items/:id/batches', requireStaffOrOwner('inventory'), (req, res) => {
    const session = getValidSession(req)!;
    const itemId = req.params.id;
    const item = store.items.find((i) => i.id === itemId);
    if (!item) {
      res.status(404).json({ error: 'Medicine not found.' });
      return;
    }
    const batchNumber = cleanString(req.body?.batchNumber, 60).toUpperCase();
    const expiryDate = cleanString(req.body?.expiryDate, 20);
    const mfgDate = cleanString(req.body?.mfgDate, 20);
    if (!batchNumber || !expiryDate) {
      res.status(400).json({ error: 'Batch number and expiry date are required.' });
      return;
    }
    if (mfgDate && expiryDate < mfgDate) {
      res.status(400).json({ error: 'Expiry date must be after manufacturing date.' });
      return;
    }
    const qty = Math.floor(clampNumber(req.body?.quantity, 0, 0, 1_000_000));
    if (qty <= 0) {
      res.status(400).json({ error: 'Batch quantity must be greater than zero.' });
      return;
    }
    const buyPrice = Math.round(clampNumber(req.body?.purchasePrice, 0, 0, 1_000_000) * 100) / 100;
    const sellPrice =
      Math.round(
        clampNumber(
          req.body?.sellingPrice ?? item.sellingPrice ?? item.unitCost,
          item.unitCost,
          0,
          1_000_000
        ) * 100
      ) / 100;

    const batch = {
      id: `bat-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      itemId,
      batchNumber,
      quantity: qty,
      purchasePrice: buyPrice,
      sellingPrice: sellPrice,
      mfgDate,
      expiryDate,
      supplierId: cleanString(req.body?.supplierId, 120) || item.supplier,
      isActive: true,
    };

    const now = new Date().toISOString();
    const prevQty = item.quantity;
    const nextQty = prevQty + qty;
    store.batches = [batch, ...(store.batches || [])];
    store.items = store.items.map((i) =>
      i.id === itemId ? { ...i, quantity: nextQty, lastUpdated: now } : i
    );
    store.transactions = [
      {
        id: `tx-${Date.now()}`,
        itemId,
        itemName: item.name,
        sku: item.sku,
        facilityId: item.facilityId,
        type: 'restock',
        quantityDelta: qty,
        previousQty: prevQty,
        newQty: nextQty,
        reference: `BATCH-${batchNumber}`,
        performedBy: session.name || store.settings.pharmacistLead,
        timestamp: now,
        notes: `Added batch ${batchNumber} (EXP ${expiryDate}).`,
      },
      ...store.transactions,
    ];
    logAudit(
      session.name,
      'BATCH_CREATED',
      `Added batch ${batchNumber} (qty ${qty}, EXP ${expiryDate}) for ${item.name} (${item.sku}).`
    );
    saveStore(store);
    const itemBatches = store.batches
      .filter((b) => b.itemId === itemId && b.isActive !== false)
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
    res.status(201).json({ batch, batches: itemBatches, state: toClientStateForUser(store, session) });
  });

  app.delete('/api/items/:id/batches/:batchId', requireStaffOrOwner('inventory'), (req, res) => {
    const session = getValidSession(req)!;
    const { id: itemId, batchId } = req.params;
    const item = store.items.find((i) => i.id === itemId);
    if (!item) {
      res.status(404).json({ error: 'Medicine not found.' });
      return;
    }
    const target = (store.batches || []).find(
      (b) => b.id === batchId && b.itemId === itemId
    );
    if (!target) {
      res.status(404).json({ error: 'Batch not found.' });
      return;
    }
    const now = new Date().toISOString();
    const prevQty = item.quantity;
    const nextQty = Math.max(0, prevQty - target.quantity);
    store.batches = (store.batches || []).filter(
      (b) => !(b.id === batchId && b.itemId === itemId)
    );
    store.items = store.items.map((i) =>
      i.id === itemId ? { ...i, quantity: nextQty, lastUpdated: now } : i
    );
    if (target.quantity > 0) {
      store.transactions = [
        {
          id: `tx-${Date.now()}`,
          itemId,
          itemName: item.name,
          sku: item.sku,
          facilityId: item.facilityId,
          type: 'adjustment',
          quantityDelta: -target.quantity,
          previousQty: prevQty,
          newQty: nextQty,
          reference: `DEL-${target.batchNumber}`,
          performedBy: session.name || store.settings.pharmacistLead,
          timestamp: now,
          notes: `Removed batch ${target.batchNumber}.`,
        },
        ...store.transactions,
      ];
    }
    logAudit(
      session.name,
      'BATCH_DELETED',
      `Removed batch ${target.batchNumber} (qty ${target.quantity}) from ${item.name} (${item.sku}).`
    );
    saveStore(store);
    const itemBatches = store.batches
      .filter((b) => b.itemId === itemId && b.isActive !== false)
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
    res.json({ deleted: true, batches: itemBatches, state: toClientStateForUser(store, session) });
  });

  // Inventory CRUD
  app.post('/api/items', requireStaffOrOwner('inventory'), (req, res) => {
    const raw = req.body as Partial<InventoryItem>;
    const name = cleanString(raw?.name, 140);
    const sku = cleanString(raw?.sku, 60);
    if (!name || !sku) {
      res.status(400).json({ error: 'Item name and SKU are required.' });
      return;
    }
    if (store.items.some((i) => i.sku.toLowerCase() === sku.toLowerCase())) {
      res.status(409).json({ error: `A product with SKU "${sku}" already exists.` });
      return;
    }
    const now = new Date().toISOString();
    const rawSell =
      raw.sellingPrice !== undefined && raw.unitCost === undefined
        ? raw.sellingPrice
        : raw.unitCost;
    const unitCostVal = Math.round(clampNumber(rawSell, 0, 0, 1_000_000) * 100) / 100;
    const purchaseVal =
      raw.purchasePrice !== undefined
        ? Math.round(clampNumber(raw.purchasePrice, 0, 0, 1_000_000) * 100) / 100
        : undefined;
    const mrpVal =
      raw.mrp !== undefined && Number(raw.mrp) > unitCostVal
        ? Math.round(clampNumber(raw.mrp, unitCostVal, 0, 1_000_000) * 100) / 100
        : undefined;
    const discountPct =
      mrpVal && mrpVal > unitCostVal
        ? Math.round(((mrpVal - unitCostVal) / mrpVal) * 100)
        : raw.discountPercent !== undefined
          ? Math.round(clampNumber(raw.discountPercent, 0, 0, 90))
          : undefined;
    const parsedBenefits = Array.isArray(raw.benefits)
      ? raw.benefits.map((b) => cleanString(b, 160)).filter(Boolean).slice(0, 12)
      : undefined;
    const item: InventoryItem = {
      id: cleanString(raw.id, 80) || `itm-${Date.now()}`,
      name,
      genericName: cleanString(raw.genericName, 140),
      brandName: cleanString(raw.brandName, 120) || undefined,
      activeIngredients: cleanString(raw.activeIngredients, 600) || undefined,
      strength: cleanString(raw.strength, 160) || undefined,
      manufacturer: cleanString(raw.manufacturer, 160) || undefined,
      marketingCompany: cleanString(raw.marketingCompany, 160) || undefined,
      sku,
      lotNumber: cleanString(raw.lotNumber, 60),
      category: raw.category ?? 'Analgesics',
      subcategory: cleanString(raw.subcategory, 100) || undefined,
      productType: cleanString(raw.productType, 120) || undefined,
      sizeOrQuantity: cleanString(raw.sizeOrQuantity, 80) || undefined,
      mrp: mrpVal,
      purchasePrice: purchaseVal,
      discountPercent: discountPct && discountPct > 0 ? discountPct : undefined,
      sellingPrice: unitCostVal,
      manufacturingDate: cleanString(raw.manufacturingDate, 20) || undefined,
      ageRange: cleanString(raw.ageRange, 80) || undefined,
      benefits: parsedBenefits && parsedBenefits.length > 0 ? parsedBenefits : undefined,
      ingredients: cleanString(raw.ingredients, 800) || undefined,
      storageInstructions: cleanString(raw.storageInstructions, 400) || undefined,
      description: cleanString(raw.description, 1200) || undefined,
      uses: cleanString(raw.uses, 1200) || undefined,
      howItWorks: cleanString(raw.howItWorks, 1200) || undefined,
      sideEffects: cleanString(raw.sideEffects, 1200) || undefined,
      directions: cleanString(raw.directions, 800) || undefined,
      warnings: cleanString(raw.warnings, 800) || undefined,
      prescriptionRequired:
        raw.prescriptionRequired !== undefined ? Boolean(raw.prescriptionRequired) : undefined,
      isActive: raw.isActive !== undefined ? Boolean(raw.isActive) : true,
      isPopular: Boolean(raw.isPopular),
      createdAt: cleanString(raw.createdAt, 40) || now,
      facilityId: cleanString(raw.facilityId, 80) || store.facilities[0]?.id || 'fac-central',
      supplier: cleanString(raw.supplier, 120),
      unit: cleanString(raw.unit, 80) || 'strip (10 tablets)',
      quantity: Math.floor(clampNumber(raw.quantity, 0, 0, 1_000_000)),
      reorderPoint: Math.floor(clampNumber(raw.reorderPoint, 20, 0, 1_000_000)),
      criticalLevel: Math.floor(clampNumber(raw.criticalLevel, 10, 0, 1_000_000)),
      parLevel: Math.floor(clampNumber(raw.parLevel, 100, 0, 1_000_000)),
      unitCost: unitCostVal,
      dailyUsageAvg: clampNumber(raw.dailyUsageAvg, 1, 0, 100_000),
      expiryDate: cleanString(raw.expiryDate, 20) || now.slice(0, 10),
      storage: raw.storage ?? 'Room Temp (15-25°C)',
      isControlled: Boolean(raw.isControlled),
      notes: cleanString(raw.notes, 300),
      imageUrl: sanitizeImageUrl(raw.imageUrl) || undefined,
      symptoms:
        (raw.category ?? 'Analgesics') === 'Antibiotics'
          ? undefined
          : sanitizeSymptoms(raw.symptoms),
      lastUpdated: now,
    };

    store.items = [item, ...store.items];
    if (item.quantity > 0) {
      const tx: StockTransaction = {
        id: `tx-${Date.now()}`,
        itemId: item.id,
        itemName: item.name,
        sku: item.sku,
        facilityId: item.facilityId,
        type: 'restock',
        quantityDelta: item.quantity,
        previousQty: 0,
        newQty: item.quantity,
        reference: 'INIT-STOCK',
        performedBy: store.settings.pharmacistLead,
        timestamp: now,
        notes: 'Opening balance recorded when supply was added.',
      };
      store.transactions = [tx, ...store.transactions];
    }
    const creator = getValidSession(req)!;
    logAudit(
      creator.name,
      'PRODUCT_CREATED',
      `Added product ${item.name} (${item.sku}, qty ${item.quantity}).`
    );
    saveStore(store);
    res.status(201).json({ state: toClientStateForUser(store, creator) });
  });

  app.put('/api/items/:id', requireStaffOrOwner('inventory'), (req, res) => {
    const id = req.params.id;
    const idx = store.items.findIndex((i) => i.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    const existing = store.items[idx];
    const raw = req.body as Partial<InventoryItem>;
    const nextSellInput =
      raw.sellingPrice !== undefined ? raw.sellingPrice : raw.unitCost;
    const nextUnitCost =
      Math.round(clampNumber(nextSellInput, existing.unitCost, 0, 1_000_000) * 100) / 100;
    const nextPurchasePrice =
      raw.purchasePrice !== undefined
        ? Math.round(clampNumber(raw.purchasePrice, existing.purchasePrice ?? 0, 0, 1_000_000) * 100) / 100
        : existing.purchasePrice;
    const nextMrp =
      raw.mrp !== undefined
        ? Number(raw.mrp) > nextUnitCost
          ? Math.round(clampNumber(raw.mrp, nextUnitCost, 0, 1_000_000) * 100) / 100
          : undefined
        : existing.mrp;
    const nextDiscount =
      nextMrp && nextMrp > nextUnitCost
        ? Math.round(((nextMrp - nextUnitCost) / nextMrp) * 100)
        : raw.discountPercent !== undefined
          ? Math.round(clampNumber(raw.discountPercent, 0, 0, 90)) || undefined
          : existing.discountPercent;
    const nextBenefits =
      raw.benefits !== undefined
        ? Array.isArray(raw.benefits)
          ? raw.benefits.map((b) => cleanString(b, 160)).filter(Boolean).slice(0, 12)
          : undefined
        : existing.benefits;
    const updated: InventoryItem = {
      ...existing,
      name: cleanString(raw.name, 140) || existing.name,
      genericName: raw.genericName !== undefined ? cleanString(raw.genericName, 140) : existing.genericName,
      brandName: raw.brandName !== undefined ? cleanString(raw.brandName, 120) || undefined : existing.brandName,
      activeIngredients:
        raw.activeIngredients !== undefined
          ? cleanString(raw.activeIngredients, 600) || undefined
          : existing.activeIngredients,
      strength: raw.strength !== undefined ? cleanString(raw.strength, 160) || undefined : existing.strength,
      manufacturer:
        raw.manufacturer !== undefined
          ? cleanString(raw.manufacturer, 160) || undefined
          : existing.manufacturer,
      marketingCompany:
        raw.marketingCompany !== undefined
          ? cleanString(raw.marketingCompany, 160) || undefined
          : existing.marketingCompany,
      sku: cleanString(raw.sku, 60) || existing.sku,
      lotNumber: raw.lotNumber !== undefined ? cleanString(raw.lotNumber, 60) : existing.lotNumber,
      category: raw.category ?? existing.category,
      subcategory: raw.subcategory !== undefined ? cleanString(raw.subcategory, 100) || undefined : existing.subcategory,
      productType: raw.productType !== undefined ? cleanString(raw.productType, 120) || undefined : existing.productType,
      sizeOrQuantity: raw.sizeOrQuantity !== undefined ? cleanString(raw.sizeOrQuantity, 80) || undefined : existing.sizeOrQuantity,
      mrp: nextMrp,
      purchasePrice: nextPurchasePrice,
      discountPercent: nextDiscount,
      sellingPrice: nextUnitCost,
      manufacturingDate:
        raw.manufacturingDate !== undefined
          ? cleanString(raw.manufacturingDate, 20) || undefined
          : existing.manufacturingDate,
      ageRange: raw.ageRange !== undefined ? cleanString(raw.ageRange, 80) || undefined : existing.ageRange,
      benefits: nextBenefits && nextBenefits.length > 0 ? nextBenefits : undefined,
      ingredients: raw.ingredients !== undefined ? cleanString(raw.ingredients, 800) || undefined : existing.ingredients,
      storageInstructions:
        raw.storageInstructions !== undefined
          ? cleanString(raw.storageInstructions, 400) || undefined
          : existing.storageInstructions,
      description: raw.description !== undefined ? cleanString(raw.description, 1200) || undefined : existing.description,
      uses: raw.uses !== undefined ? cleanString(raw.uses, 1200) || undefined : existing.uses,
      howItWorks: raw.howItWorks !== undefined ? cleanString(raw.howItWorks, 1200) || undefined : existing.howItWorks,
      sideEffects: raw.sideEffects !== undefined ? cleanString(raw.sideEffects, 1200) || undefined : existing.sideEffects,
      directions: raw.directions !== undefined ? cleanString(raw.directions, 800) || undefined : existing.directions,
      warnings: raw.warnings !== undefined ? cleanString(raw.warnings, 800) || undefined : existing.warnings,
      prescriptionRequired:
        raw.prescriptionRequired !== undefined
          ? Boolean(raw.prescriptionRequired)
          : existing.prescriptionRequired,
      isActive: raw.isActive !== undefined ? Boolean(raw.isActive) : existing.isActive,
      isPopular: raw.isPopular !== undefined ? Boolean(raw.isPopular) : existing.isPopular,
      facilityId: cleanString(raw.facilityId, 80) || existing.facilityId,
      supplier: raw.supplier !== undefined ? cleanString(raw.supplier, 120) : existing.supplier,
      unit: cleanString(raw.unit, 80) || existing.unit,
      quantity: Math.floor(clampNumber(raw.quantity, existing.quantity, 0, 1_000_000)),
      reorderPoint: Math.floor(clampNumber(raw.reorderPoint, existing.reorderPoint, 0, 1_000_000)),
      criticalLevel: Math.floor(clampNumber(raw.criticalLevel, existing.criticalLevel, 0, 1_000_000)),
      parLevel: Math.floor(clampNumber(raw.parLevel, existing.parLevel, 0, 1_000_000)),
      unitCost: nextUnitCost,
      dailyUsageAvg: clampNumber(raw.dailyUsageAvg, existing.dailyUsageAvg, 0, 100_000),
      expiryDate: cleanString(raw.expiryDate, 20) || existing.expiryDate,
      storage: raw.storage ?? existing.storage,
      isControlled: raw.isControlled !== undefined ? Boolean(raw.isControlled) : existing.isControlled,
      notes: raw.notes !== undefined ? cleanString(raw.notes, 300) : existing.notes,
      imageUrl:
        raw.imageUrl !== undefined
          ? raw.imageUrl === ''
            ? ''
            : sanitizeImageUrl(raw.imageUrl) || existing.imageUrl
          : existing.imageUrl,
      symptoms:
        (raw.category ?? existing.category) === 'Antibiotics'
          ? undefined
          : raw.symptoms !== undefined
            ? sanitizeSymptoms(raw.symptoms)
            : existing.symptoms,
      lastUpdated: new Date().toISOString(),
    };
    store.items = store.items.map((i) => (i.id === id ? updated : i));
    const editor = getValidSession(req)!;
    logAudit(
      editor.name,
      'PRODUCT_UPDATED',
      `Updated product ${updated.name} (${updated.sku}, price ${updated.unitCost}, qty ${updated.quantity}).`
    );
    saveStore(store);
    res.json({ state: toClientStateForUser(store, editor) });
  });

  app.delete('/api/items/:id', requireStaffOrOwner('inventory'), (req, res) => {
    const id = req.params.id;
    const removed = store.items.find((i) => i.id === id);
    if (!removed) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    store.items = store.items.filter((i) => i.id !== id);
    store.acknowledgedAlertIds = store.acknowledgedAlertIds.filter(
      (aid) => !aid.endsWith(`:${id}`)
    );
    const actor = getValidSession(req)!;
    logAudit(actor.name, 'PRODUCT_DELETED', `Deleted product ${removed.name} (${removed.sku}).`);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  app.patch('/api/items/:id/status', requireStaffOrOwner('inventory'), (req, res) => {
    const id = req.params.id;
    const target = store.items.find((i) => i.id === id);
    if (!target) {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    const nextActive = Boolean(req.body?.isActive);
    store.items = store.items.map((i) =>
      i.id === id ? { ...i, isActive: nextActive, lastUpdated: new Date().toISOString() } : i
    );
    const actor = getValidSession(req)!;
    logAudit(
      actor.name,
      'PRODUCT_STATUS_CHANGED',
      `Set ${target.name} (${target.sku}) active=${nextActive}.`
    );
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  // --- Personal Care Dashboard Stats ---
  app.get('/api/personal-care/stats', (_req, res) => {
    const warnDays = store.settings.expiryWarningDays || 90;
    const todayMs = Date.now();
    const pcCats = new Set<string>(PERSONAL_CARE_CATEGORIES);
    const pcItems = store.items.filter((i) => pcCats.has(i.category));
    const byCat = new Map<
      string,
      {
        category: string;
        total: number;
        available: number;
        lowStock: number;
        nearExpiry: number;
        expired: number;
        totalValue: number;
      }
    >();
    for (const cat of PERSONAL_CARE_CATEGORIES) {
      byCat.set(cat, {
        category: cat,
        total: 0,
        available: 0,
        lowStock: 0,
        nearExpiry: 0,
        expired: 0,
        totalValue: 0,
      });
    }
    let availableProducts = 0;
    let lowStockProducts = 0;
    let nearExpiryProducts = 0;
    let expiredProducts = 0;
    for (const item of pcItems) {
      const entry = byCat.get(item.category)!;
      const qty = item.quantity;
      const price = item.sellingPrice ?? item.unitCost;
      const expMs = Date.parse(`${item.expiryDate}T00:00:00Z`);
      const days = Number.isFinite(expMs) ? Math.floor((expMs - todayMs) / 86_400_000) : 9999;
      entry.total += 1;
      entry.totalValue = Math.round((entry.totalValue + qty * price) * 100) / 100;
      if (qty > 0) {
        availableProducts += 1;
        entry.available += 1;
      }
      if (qty > 0 && qty <= item.reorderPoint) {
        lowStockProducts += 1;
        entry.lowStock += 1;
      }
      if (days < 0) {
        expiredProducts += 1;
        entry.expired += 1;
      } else if (days <= warnDays) {
        nearExpiryProducts += 1;
        entry.nearExpiry += 1;
      }
    }
    res.json({
      totalProducts: pcItems.length,
      availableProducts,
      lowStockProducts,
      nearExpiryProducts,
      expiredProducts,
      categoryStats: PERSONAL_CARE_CATEGORIES.map((c) => byCat.get(c)!),
    });
  });

  // --- Baby Care Brand & Category Meta Management ---
  app.put('/api/baby-care/meta', requireStaffOrOwner('inventory'), (req, res) => {
    const raw = req.body as Partial<BabyCareMeta>;
    const customSubcategories = Array.isArray(raw?.customSubcategories)
      ? Array.from(
          new Set(raw.customSubcategories.map((s) => cleanString(s, 80)).filter(Boolean))
        ).slice(0, 40)
      : store.babyCareMeta?.customSubcategories ?? [];
    const customBrands = Array.isArray(raw?.customBrands)
      ? Array.from(
          new Set(raw.customBrands.map((b) => cleanString(b, 80)).filter(Boolean))
        ).slice(0, 60)
      : store.babyCareMeta?.customBrands ?? [];
    store.babyCareMeta = { customSubcategories, customBrands };
    saveStore(store);
    res.json({
      babyCareMeta: store.babyCareMeta,
      state: toClientStateForUser(store, getValidSession(req)!),
    });
  });

  app.post('/api/items/:id/adjust', requireStaffOrOwner('inventory'), (req, res) => {
    const id = req.params.id;
    const target = store.items.find((i) => i.id === id);
    if (!target) {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    const delta = Math.round(clampNumber(req.body?.quantityDelta, 0, -1_000_000, 1_000_000));
    const rawTxType = cleanString(req.body?.type, 24) as TransactionType;
    const txType: TransactionType = VALID_TX_TYPES.includes(rawTxType) ? rawTxType : 'adjustment';
    const newQty = Math.max(0, target.quantity + delta);
    const now = new Date().toISOString();
    const actor = getValidSession(req)!;
    const tx: StockTransaction = {
      id: `tx-${Date.now()}`,
      itemId: target.id,
      itemName: target.name,
      sku: target.sku,
      facilityId: target.facilityId,
      type: txType,
      quantityDelta: delta,
      previousQty: target.quantity,
      newQty,
      reference: cleanString(req.body?.reference, 80) || 'MANUAL',
      performedBy: actor.name || store.settings.pharmacistLead,
      timestamp: now,
      notes: cleanString(req.body?.notes, 300),
    };
    store.items = store.items.map((i) =>
      i.id === target.id ? { ...i, quantity: newQty, lastUpdated: now } : i
    );
    store.transactions = [tx, ...store.transactions];
    logAudit(
      actor.name,
      'STOCK_ADJUSTED',
      `Adjusted ${target.name} (${target.sku}): ${target.quantity} -> ${newQty} (${txType}, ref ${tx.reference}).`
    );
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  // Purchase Orders
  app.post('/api/orders/purchase', requireStaffOrOwner('orders'), (req, res) => {
    const raw = req.body as PurchaseOrder;
    if (!raw || !raw.poNumber || !Array.isArray(raw.lines) || raw.lines.length === 0) {
      res.status(400).json({ error: 'Invalid purchase order payload.' });
      return;
    }
    const now = new Date().toISOString();
    const po: PurchaseOrder = {
      ...raw,
      id: raw.id || `po-${Date.now()}`,
      createdAt: raw.createdAt || now,
      updatedAt: now,
    };
    store.orders = [po, ...store.orders];
    saveStore(store);
    res.status(201).json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  app.patch('/api/orders/purchase/:id', requireStaffOrOwner('orders'), (req, res) => {
    const id = req.params.id;
    const nextStatus = req.body?.status as OrderStatus;
    if (!VALID_ORDER_STATUSES.includes(nextStatus)) {
      res.status(400).json({ error: 'Invalid purchase order status.' });
      return;
    }
    const order = store.orders.find((o) => o.id === id);
    if (!order) {
      res.status(404).json({ error: 'Purchase order not found.' });
      return;
    }
    const now = new Date().toISOString();
    if (nextStatus === 'received' && order.status !== 'received') {
      const newTxs: StockTransaction[] = [];
      store.items = store.items.map((item) => {
        const line = order.lines.find((l) => l.itemId === item.id);
        if (!line) return item;
        const nextQty = item.quantity + line.quantityOrdered;
        newTxs.push({
          id: `tx-${Date.now()}-${item.sku}`,
          itemId: item.id,
          itemName: item.name,
          sku: item.sku,
          facilityId: order.facilityId,
          type: 'restock',
          quantityDelta: line.quantityOrdered,
          previousQty: item.quantity,
          newQty: nextQty,
          reference: order.poNumber,
          performedBy: store.settings.pharmacistLead,
          timestamp: now,
          notes: `Received from ${order.supplier}.`,
        });
        return { ...item, quantity: nextQty, lastUpdated: now };
      });
      store.transactions = [...newTxs, ...store.transactions];
    }
    store.orders = store.orders.map((o) =>
      o.id === id ? { ...o, status: nextStatus, updatedAt: now } : o
    );
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  // Customer Sales Status & Owner Bill Verification
  app.get('/api/sales', requireStaffOrOwner('sales'), (_req, res) => {
    res.json({ sales: store.sales });
  });

  app.get('/api/analytics', requireOwnerRole, (req, res) => {
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : '';
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : '';
    const productId = typeof req.query.productId === 'string' ? req.query.productId : 'all';
    const category = typeof req.query.category === 'string' ? req.query.category : 'all';
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : 'all';
    const status =
      rawStatus !== 'all' && VALID_SALE_STATUSES.includes(rawStatus as SaleStatus)
        ? (rawStatus as SaleStatus)
        : 'all';
    const report = computeAnalyticsReport({
      sales: store.sales || [],
      items: store.items || [],
      orders: store.orders || [],
      suppliers: store.suppliers || [],
      settings: store.settings,
      filters: { startDate, endDate, productId, category, status },
    });
    res.json(report);
  });

  app.get('/api/transactions', requireStaffOrOwner('transactions'), (_req, res) => {
    res.json({ transactions: store.transactions });
  });

  app.patch('/api/sales/:id/status', requireStaffOrOwner('sales'), (req, res) => {
    const id = req.params.id;
    const nextStatus = req.body?.status as SaleStatus;
    if (!VALID_SALE_STATUSES.includes(nextStatus)) {
      res.status(400).json({ error: 'Invalid sale status.' });
      return;
    }
    const sale = store.sales.find((s) => s.id === id);
    if (!sale) {
      res.status(404).json({ error: 'Customer order not found.' });
      return;
    }
    const now = new Date().toISOString();
    const actor = getValidSession(req)!;
    if (nextStatus === 'cancelled' && sale.status !== 'cancelled') {
      const qtyMap = new Map(sale.lines.map((l) => [l.itemId, l.quantity]));
      const newTxs: StockTransaction[] = [];
      store.items = store.items.map((item) => {
        const restore = qtyMap.get(item.id);
        if (!restore) return item;
        const nextQty = item.quantity + restore;
        newTxs.push({
          id: `tx-${Date.now()}-${crypto.randomBytes(2).toString('hex')}-${item.sku}`,
          itemId: item.id,
          itemName: item.name,
          sku: item.sku,
          facilityId: item.facilityId,
          type: 'adjustment',
          quantityDelta: restore,
          previousQty: item.quantity,
          newQty: nextQty,
          reference: sale.orderNumber,
          performedBy: actor.name || store.settings.pharmacistLead,
          timestamp: now,
          notes: `Stock restored from cancelled order ${sale.orderNumber}.`,
        });
        return { ...item, quantity: nextQty, lastUpdated: now };
      });
      store.transactions = [...newTxs, ...store.transactions];
    }
    const rawRefund = req.body?.refundAmount;
    const nextRefund =
      rawRefund !== undefined
        ? Math.round(clampNumber(rawRefund, sale.refundAmount || 0, 0, sale.totalCost) * 100) / 100
        : sale.refundAmount;
    const nextRefundReason =
      req.body?.refundReason !== undefined
        ? cleanString(req.body?.refundReason, 240)
        : sale.refundReason;
    const updatedSale: CustomerSale = {
      ...sale,
      status: nextStatus,
      ...(nextRefund !== undefined ? { refundAmount: nextRefund } : {}),
      ...(nextRefund && nextRefund !== sale.refundAmount ? { refundedAt: now } : {}),
      ...(nextRefundReason ? { refundReason: nextRefundReason } : {}),
      updatedAt: now,
    };
    store.sales = store.sales.map((s) => (s.id === id ? updatedSale : s));
    store.payments = (store.payments || []).map((p) =>
      p.saleId === id
        ? {
            ...p,
            refundAmount: Math.max(0, Number(updatedSale.refundAmount) || 0),
            status: derivePaymentStatusFromSale(updatedSale),
            updatedAt: now,
          }
        : p
    );
    if (nextRefund !== undefined && nextRefund !== sale.refundAmount) {
      logAudit(
        actor.name,
        'ORDER_REFUNDED',
        `Refund updated on ${sale.orderNumber}: ${store.settings.currencySymbol}${nextRefund} (${nextRefundReason || 'no reason specified'}).`
      );
    }
    logAudit(
      actor.name,
      'ORDER_STATUS_UPDATED',
      `Order ${sale.orderNumber}: ${sale.status} -> ${nextStatus}.`
    );
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  app.post('/api/sales/:id/verify', requireOwnerRole, (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyOwnerPasswordValue(password)) {
      res.status(403).json({ error: 'Incorrect owner password.' });
      return;
    }
    const id = req.params.id;
    const sale = store.sales.find((s) => s.id === id);
    if (!sale) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    const now = new Date().toISOString();
    store.sales = store.sales.map((s) =>
      s.id === id
        ? {
            ...s,
            verifiedByOwner: true,
            verifiedAt: now,
            verifiedBy: store.settings.pharmacistLead,
            updatedAt: now,
          }
        : s
    );
    const actor = getValidSession(req)!;
    logAudit(actor.name, 'ORDER_VERIFIED', `Owner verified bill ${sale.orderNumber}.`);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  // Alerts
  app.post('/api/alerts/acknowledge', requireStaffOrOwner('alerts'), (req, res) => {
    const ids = Array.isArray(req.body?.alertIds)
      ? req.body.alertIds.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    store.acknowledgedAlertIds = Array.from(new Set([...store.acknowledgedAlertIds, ...ids]));
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  app.post('/api/alerts/restore', requireStaffOrOwner('alerts'), (req, res) => {
    const alertId = cleanString(req.body?.alertId, 200);
    store.acknowledgedAlertIds = store.acknowledgedAlertIds.filter((id) => id !== alertId);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  // Settings & Language (Owner Only)
  app.put('/api/settings', requireOwnerRole, (req, res) => {
    const raw = req.body as Partial<MonitoringSettings>;
    store.settings = {
      ...store.settings,
      organizationName: cleanString(raw.organizationName, 140) || store.settings.organizationName,
      pharmacistLead: cleanString(raw.pharmacistLead, 120) || store.settings.pharmacistLead,
      expiryUrgentDays: Math.floor(clampNumber(raw.expiryUrgentDays, store.settings.expiryUrgentDays, 1, 180)),
      expiryWarningDays: Math.floor(
        clampNumber(raw.expiryWarningDays, store.settings.expiryWarningDays, 2, 365)
      ),
      defaultLeadTimeDays: Math.floor(
        clampNumber(raw.defaultLeadTimeDays, store.settings.defaultLeadTimeDays, 1, 60)
      ),
      safetyStockMultiplier: clampNumber(
        raw.safetyStockMultiplier,
        store.settings.safetyStockMultiplier,
        1,
        3
      ),
      autoFlagControlled:
        raw.autoFlagControlled !== undefined
          ? Boolean(raw.autoFlagControlled)
          : store.settings.autoFlagControlled,
      currencySymbol: cleanString(raw.currencySymbol, 6) || store.settings.currencySymbol,
    };
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  app.put('/api/storefront-settings', requireOwnerRole, (req, res) => {
    const raw = req.body as Partial<StorefrontSettings>;
    store.storefrontSettings = {
      taxRatePercent: clampNumber(raw.taxRatePercent, store.storefrontSettings.taxRatePercent, 0, 30),
      standardShippingFee: clampNumber(
        raw.standardShippingFee,
        store.storefrontSettings.standardShippingFee,
        0,
        10_000
      ),
      freeShippingThreshold: clampNumber(
        raw.freeShippingThreshold,
        store.storefrontSettings.freeShippingThreshold,
        0,
        1_000_000
      ),
      coldChainFee: clampNumber(raw.coldChainFee, store.storefrontSettings.coldChainFee, 0, 10_000),
    };
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  app.put('/api/language', requireOwnerRole, (req, res) => {
    const lang = req.body?.language;
    if (!VALID_LANGUAGES.includes(lang)) {
      res.status(400).json({ error: 'Unsupported language.' });
      return;
    }
    store.language = lang;
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  // Website open / close (requires owner role + password verification)
  app.put('/api/website/status', requireOwnerRole, (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyOwnerPasswordValue(password)) {
      res.status(403).json({ error: 'Incorrect owner password.' });
      return;
    }
    store.isWebsiteClosed = Boolean(req.body?.isWebsiteClosed);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  // Access link & code management (owner only)
  app.put('/api/access/regenerate', requireOwnerRole, (req, res) => {
    store.accessConfig = {
      ...store.accessConfig,
      accessCode: generateServerAccessCode(),
      updatedAt: new Date().toISOString(),
    };
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  app.put('/api/access/require', requireOwnerRole, (req, res) => {
    store.accessConfig = {
      ...store.accessConfig,
      requireAccessCode: Boolean(req.body?.requireAccessCode),
      updatedAt: new Date().toISOString(),
    };
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  // Owner email / password update (owner only)
  app.put('/api/owner/account', requireOwnerRole, (req, res) => {
    const email = cleanString(req.body?.email, 160);
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    if (!email || !EMAIL_REGEX.test(email)) {
      res.status(400).json({ error: 'Valid owner email is required.' });
      return;
    }
    if (newPassword) {
      if (newPassword.length < 6) {
        res.status(400).json({ error: 'New password must be at least 6 characters.' });
        return;
      }
      const salt = crypto.randomBytes(16).toString('hex');
      store.ownerAuth = {
        email,
        salt,
        scryptHash: hashScrypt(newPassword, salt),
      };
    } else {
      store.ownerAuth = { ...store.ownerAuth, email };
    }
    store.ownerAccount = { email, salt: '', passwordHash: '' };
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  // Facilities (Owner Only)
  app.post('/api/facilities', requireOwnerRole, (req, res) => {
    const raw = req.body as Partial<Facility>;
    const name = cleanString(raw.name, 140);
    const code = cleanString(raw.code, 20).toUpperCase();
    if (!name || !code) {
      res.status(400).json({ error: 'Facility name and code are required.' });
      return;
    }
    const fac: Facility = {
      id: cleanString(raw.id, 80) || `fac-${Date.now()}`,
      name,
      code,
      departmentType: cleanString(raw.departmentType, 80) || 'Clinic',
      address: cleanString(raw.address, 200) || 'Main Campus',
      manager: cleanString(raw.manager, 120) || store.settings.pharmacistLead,
      coldUnits: Math.floor(clampNumber(raw.coldUnits, 2, 0, 50)),
    };
    store.facilities = [...store.facilities, fac];
    saveStore(store);
    res.status(201).json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  app.delete('/api/facilities/:id', requireOwnerRole, (req, res) => {
    const id = req.params.id;
    const hasItems = store.items.some((i) => i.facilityId === id);
    if (hasItems) {
      res.status(409).json({ error: 'Cannot remove a facility that still holds inventory.' });
      return;
    }
    if (store.facilities.length <= 1) {
      res.status(400).json({ error: 'At least one facility is required.' });
      return;
    }
    store.facilities = store.facilities.filter((f) => f.id !== id);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, getValidSession(req)!) });
  });

  // Backup import / reset (owner only — prototype-pollution sanitized + pre-change backup)
  app.post('/api/backup/import', requireOwnerRole, (req, res) => {
    const parsed = stripUnsafeKeys(req.body) as Partial<AppState>;
    if (
      !parsed ||
      !Array.isArray(parsed.items) ||
      !Array.isArray(parsed.facilities) ||
      !Array.isArray(parsed.transactions) ||
      !Array.isArray(parsed.orders)
    ) {
      res.status(400).json({ error: 'Invalid backup file structure.' });
      return;
    }
    const actor = getValidSession(req)!;
    const backupFile = createStoreBackup(STORE_FILE, BACKUP_DIR, 'pre-import');
    store = {
      ...store,
      facilities: parsed.facilities,
      items: parsed.items,
      transactions: parsed.transactions,
      orders: parsed.orders,
      sales: Array.isArray(parsed.sales) ? parsed.sales : store.sales,
      acknowledgedAlertIds: Array.isArray(parsed.acknowledgedAlertIds)
        ? parsed.acknowledgedAlertIds
        : [],
      settings: parsed.settings ? { ...store.settings, ...parsed.settings } : store.settings,
      storefrontSettings: parsed.storefrontSettings
        ? { ...store.storefrontSettings, ...parsed.storefrontSettings }
        : store.storefrontSettings,
      language: VALID_LANGUAGES.includes(parsed.language as LanguageCode)
        ? (parsed.language as LanguageCode)
        : store.language,
      isWebsiteClosed:
        parsed.isWebsiteClosed !== undefined
          ? Boolean(parsed.isWebsiteClosed)
          : store.isWebsiteClosed,
      accessConfig: parsed.accessConfig ?? store.accessConfig,
    };
    runStoreMigrations(store);
    logAudit(
      actor.name,
      'BACKUP_IMPORTED',
      `Imported backup (${store.items.length} items, ${store.sales.length} orders; rollback: ${backupFile || 'n/a'}).`
    );
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  app.post('/api/backup/reset', requireOwnerRole, (req, res) => {
    const actor = getValidSession(req)!;
    const backupFile = createStoreBackup(STORE_FILE, BACKUP_DIR, 'pre-reset');
    const preservedAuth = store.ownerAuth;
    const preservedProfile = store.ownerProfile;
    const preservedUsers = store.users;
    const preservedLogs = store.auditLogs;
    const fresh = buildSeedStore();
    fresh.ownerAuth = preservedAuth;
    fresh.ownerProfile = preservedProfile;
    fresh.users = preservedUsers;
    fresh.auditLogs = preservedLogs;
    fresh.ownerAccount = { email: preservedAuth.email, salt: '', passwordHash: '' };
    runStoreMigrations(fresh);
    store = fresh;
    logAudit(actor.name, 'BACKUP_RESET', `Store reset to seed defaults (rollback: ${backupFile || 'n/a'}).`);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  // --- Suppliers ---
  app.post('/api/suppliers', requireStaffOrOwner('suppliers'), (req, res) => {
    const raw = req.body;
    const sup: Supplier = {
      id: `sup-${Date.now()}`,
      name: cleanString(raw.name, 120) || 'New Supplier',
      contactNumber: cleanString(raw.contactNumber, 40) || '',
      email: cleanString(raw.email, 120) || '',
      address: cleanString(raw.address, 200) || '',
      suppliedMedicines: Array.isArray(raw.suppliedMedicines) ? raw.suppliedMedicines : [],
      totalPurchaseAmount: clampNumber(raw.totalPurchaseAmount, 0, 0, 100_000_000),
      paymentStatus: ['Paid', 'Pending', 'Partial'].includes(raw.paymentStatus) ? raw.paymentStatus : 'Paid',
    };
    const actor = getValidSession(req)!;
    store.suppliers = [...(store.suppliers || []), sup];
    logAudit(actor.name, 'SUPPLIER_CREATED', `Added supplier ${sup.name}.`);
    saveStore(store);
    res.status(201).json({ state: toClientStateForUser(store, actor) });
  });

  app.put('/api/suppliers/:id', requireStaffOrOwner('suppliers'), (req, res) => {
    const id = req.params.id;
    const existing = (store.suppliers || []).find((s) => s.id === id);
    if (!existing) {
      res.status(404).json({ error: 'Supplier not found.' });
      return;
    }
    const raw = req.body;
    const nextName = cleanString(raw.name, 120) || existing.name;
    store.suppliers = (store.suppliers || []).map((s) =>
      s.id === id
        ? {
            ...s,
            name: nextName,
            contactNumber: cleanString(raw.contactNumber, 40) || s.contactNumber,
            email: cleanString(raw.email, 120) || s.email,
            address: cleanString(raw.address, 200) || s.address,
            paymentStatus: ['Paid', 'Pending', 'Partial'].includes(raw.paymentStatus) ? raw.paymentStatus : s.paymentStatus,
          }
        : s
    );
    const actor = getValidSession(req)!;
    logAudit(actor.name, 'SUPPLIER_UPDATED', `Updated supplier ${nextName}.`);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  app.delete('/api/suppliers/:id', requireStaffOrOwner('suppliers'), (req, res) => {
    const id = req.params.id;
    const existing = (store.suppliers || []).find((s) => s.id === id);
    if (!existing) {
      res.status(404).json({ error: 'Supplier not found.' });
      return;
    }
    store.suppliers = (store.suppliers || []).filter((s) => s.id !== id);
    const actor = getValidSession(req)!;
    logAudit(actor.name, 'SUPPLIER_DELETED', `Deleted supplier ${existing.name}.`);
    saveStore(store);
    res.json({ state: toClientStateForUser(store, actor) });
  });

  // --- Subscriptions (validated plan + payment ledger record + audit log) ---
  app.post('/api/subscriptions', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const rawPlan = cleanString(req.body?.planType, 20).toLowerCase();
    const rawCycle = cleanString(req.body?.billingCycle, 20).toLowerCase();
    if (!(VALID_PLAN_TYPES as readonly string[]).includes(rawPlan)) {
      res.status(400).json({ error: 'Invalid subscription plan type.' });
      return;
    }
    if (!(VALID_BILLING_CYCLES as readonly string[]).includes(rawCycle)) {
      res.status(400).json({ error: 'Invalid billing cycle.' });
      return;
    }
    const planType = rawPlan as (typeof VALID_PLAN_TYPES)[number];
    const billingCycle = rawCycle as (typeof VALID_BILLING_CYCLES)[number];
    const amount =
      planType === 'gold'
        ? billingCycle === 'yearly' ? 6999 : 699
        : planType === 'silver'
          ? billingCycle === 'yearly' ? 2999 : 299
          : 0;
    const now = new Date().toISOString();
    const sub: SubscriptionPlanItem = {
      id: `sub-${Date.now()}`,
      userId: session.userId,
      planType,
      billingCycle,
      status: 'active',
      renewalDate: new Date(Date.now() + (billingCycle === 'yearly' ? 365 : 30) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      amountPaid: amount,
      createdAt: now,
    };
    store.subscriptions = [sub, ...(store.subscriptions || []).filter((s) => s.userId !== session.userId)];
    if (amount > 0) {
      store.payments = [
        {
          id: `pay-sub-${sub.id}`,
          subscriptionId: sub.id,
          userId: session.userId,
          customerEmail: session.email,
          method: 'subscription',
          amount,
          refundAmount: 0,
          status: 'paid',
          createdAt: now,
          updatedAt: now,
        },
        ...(store.payments || []),
      ];
    }
    logAudit(session.name, 'SUBSCRIPTION_UPDATED', `Subscribed to ${planType} (${billingCycle}, ${store.settings.currencySymbol}${amount}).`);
    saveStore(store);
    res.json({ subscription: sub, state: toClientStateForUser(store, session) });
  });

  app.post('/api/subscriptions/cancel', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    store.subscriptions = (store.subscriptions || []).map((s) =>
      s.userId === session.userId ? { ...s, status: 'cancelled' } : s
    );
    saveStore(store);
    res.json({ state: toClientStateForUser(store, session) });
  });

  // --- Reviews (never leak full store state to anonymous or customer callers) ---
  app.get('/api/reviews', (_req, res) => {
    res.json({ reviews: store.reviews || [] });
  });

  app.post('/api/reviews', (req, res) => {
    const itemId = cleanString(req.body?.itemId, 80);
    const comment = cleanString(req.body?.comment, 500);
    if (!itemId || !comment) {
      res.status(400).json({ error: 'Product ID and review comment are required.' });
      return;
    }
    const sess = getValidSession(req);
    const userName = sess ? sess.name : cleanString(req.body?.userName, 80) || 'Verified Customer';
    const userId = sess ? sess.userId : 'guest';
    const rev: UserReview = {
      id: `rev-${Date.now()}`,
      itemId,
      userId,
      userName,
      rating: Math.max(1, Math.min(5, Math.round(Number(req.body?.rating) || 5))),
      comment,
      createdAt: new Date().toISOString(),
    };
    store.reviews = [rev, ...(store.reviews || [])];
    saveStore(store);
    res.json({
      review: rev,
      reviews: store.reviews,
      ...(sess ? { state: toClientStateForUser(store, sess) } : {}),
    });
  });

  // --- Wishlist (strictly scoped per user) ---
  app.get('/api/wishlist', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const map = store.userWishlists ?? {};
    const fallback = session.role === 'OWNER' ? store.wishlist ?? [] : [];
    res.json({ wishlist: map[session.userId] ?? fallback });
  });

  app.post('/api/wishlist/toggle', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const itemId = cleanString(req.body?.itemId, 80);
    if (!itemId) {
      res.status(400).json({ error: 'Item ID is required.' });
      return;
    }
    store.userWishlists = store.userWishlists ?? {};
    const fallback = session.role === 'OWNER' ? store.wishlist ?? [] : [];
    const current = new Set(store.userWishlists[session.userId] ?? fallback);
    if (current.has(itemId)) {
      current.delete(itemId);
    } else {
      current.add(itemId);
    }
    const nextList = Array.from(current);
    store.userWishlists[session.userId] = nextList;
    if (session.role === 'OWNER') {
      store.wishlist = nextList;
    }
    saveStore(store);
    res.json({ wishlist: nextList, state: toClientStateForUser(store, session) });
  });

  // --- Saved Delivery Addresses (strictly scoped per user) ---
  app.get('/api/addresses', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const list = (store.addresses || []).filter((a) => a.userId === session.userId);
    res.json({ addresses: list });
  });

  app.post('/api/addresses', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const fullName = cleanString(req.body?.fullName, 120);
    const phone = cleanString(req.body?.phone, 40);
    const addressLine = cleanString(req.body?.addressLine, 250);
    const city = cleanString(req.body?.city, 80);
    const pincode = cleanString(req.body?.pincode, 16);
    if (!fullName || !addressLine) {
      res.status(400).json({ error: 'Recipient name and address line are required.' });
      return;
    }
    const isDefault = Boolean(req.body?.isDefault);
    const nextAddr: CustomerAddress = {
      id: `addr-${Date.now()}`,
      userId: session.userId,
      fullName,
      phone,
      addressLine,
      city,
      pincode,
      isDefault,
    };
    const existing = store.addresses || [];
    const updated = isDefault
      ? existing.map((a) => (a.userId === session.userId ? { ...a, isDefault: false } : a))
      : existing;
    store.addresses = [nextAddr, ...updated];
    saveStore(store);
    const userAddresses = store.addresses.filter((a) => a.userId === session.userId);
    res.status(201).json({
      address: nextAddr,
      addresses: userAddresses,
      state: toClientStateForUser(store, session),
    });
  });

  app.delete('/api/addresses/:id', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const id = req.params.id;
    store.addresses = (store.addresses || []).filter(
      (a) => !(a.id === id && a.userId === session.userId)
    );
    saveStore(store);
    const userAddresses = store.addresses.filter((a) => a.userId === session.userId);
    res.json({ addresses: userAddresses, state: toClientStateForUser(store, session) });
  });

  // --- MediStock GPT (OpenAI Responses API or Google Gemini API, Streaming SSE, Live DB Tools) ---
  app.get('/api/ai/status', (req, res) => {
    const cfg = getGptConfig();
    const session = getValidSession(req);
    const isOwner = session?.role === 'OWNER';
    res.json({
      configured: cfg.configured,
      provider: cfg.provider,
      streaming: true,
      languages: ['en', 'te', 'hi', 'ur'],
      ...(isOwner ? { model: cfg.model } : {}),
    });
  });

  app.post('/api/ai/test', requireOwnerRole, async (_req, res) => {
    const result = await testAiConnection();
    res.status(result.ok ? 200 : result.configured ? 502 : 503).json(result);
  });

  // --- MediStock GPT Conversations, Optional Memory & Support Tickets (strictly per-user) ---
  app.get('/api/ai/conversations', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const list = (store.aiConversations || [])
      .filter((c) => c.userId === session.userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => ({
        id: c.id,
        title: c.title,
        summary: c.summary,
        messageCount: c.messages.length,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }));
    res.json({ conversations: list });
  });

  app.post('/api/ai/conversations', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const now = new Date().toISOString();
    const title = cleanString(req.body?.title, 80) || 'New conversation';
    const conv: GptConversationRecord = {
      id: `conv-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      userId: session.userId,
      title,
      summary: '',
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    const mine = (store.aiConversations || []).filter((c) => c.userId === session.userId);
    const others = (store.aiConversations || []).filter((c) => c.userId !== session.userId);
    // Keep up to 30 most recent conversations per user
    store.aiConversations = [conv, ...mine.slice(0, 29), ...others];
    saveStore(store);
    res.status(201).json({ conversation: conv });
  });

  app.get('/api/ai/conversations/:id', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const conv = (store.aiConversations || []).find(
      (c) => c.id === req.params.id && c.userId === session.userId
    );
    if (!conv) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    res.json({ conversation: conv });
  });

  app.put('/api/ai/conversations/:id', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const existing = (store.aiConversations || []).find(
      (c) => c.id === req.params.id && c.userId === session.userId
    );
    if (!existing) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    const rawMsgs = Array.isArray(req.body?.messages) ? req.body.messages : existing.messages;
    const sanitizedMsgs: GptConversationMessage[] = rawMsgs
      .slice(-60)
      .filter(
        (m: unknown): m is GptConversationMessage =>
          Boolean(m) &&
          typeof m === 'object' &&
          ((m as GptConversationMessage).sender === 'user' ||
            (m as GptConversationMessage).sender === 'assistant') &&
          typeof (m as GptConversationMessage).text === 'string'
      )
      .map((m: GptConversationMessage) => ({
        id: cleanString(m.id, 60) || `msg-${Date.now()}`,
        sender: m.sender,
        text: m.text.slice(0, 6000),
        timestamp: cleanString(m.timestamp, 30),
        products: Array.isArray(m.products) ? m.products.slice(0, 6) : undefined,
        comparison: Array.isArray(m.comparison) ? m.comparison.slice(0, 4) : undefined,
        actions: Array.isArray(m.actions) ? m.actions.slice(0, 4) : undefined,
        toolsUsed: Array.isArray(m.toolsUsed) ? m.toolsUsed.slice(0, 8) : undefined,
        followUps: Array.isArray(m.followUps) ? m.followUps.slice(0, 4) : undefined,
        mode: typeof m.mode === 'string' ? m.mode.slice(0, 20) : undefined,
        isError: Boolean(m.isError),
      }));
    const updated: GptConversationRecord = {
      ...existing,
      title: cleanString(req.body?.title, 80) || existing.title,
      summary:
        typeof req.body?.summary === 'string'
          ? req.body.summary.slice(0, 900)
          : existing.summary,
      messages: sanitizedMsgs,
      updatedAt: new Date().toISOString(),
    };
    store.aiConversations = (store.aiConversations || []).map((c) =>
      c.id === existing.id && c.userId === session.userId ? updated : c
    );
    saveStore(store);
    res.json({ conversation: updated });
  });

  app.patch('/api/ai/conversations/:id', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const title = cleanString(req.body?.title, 80);
    if (!title) {
      res.status(400).json({ error: 'Conversation title is required.' });
      return;
    }
    const existing = (store.aiConversations || []).find(
      (c) => c.id === req.params.id && c.userId === session.userId
    );
    if (!existing) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    const updated = { ...existing, title, updatedAt: new Date().toISOString() };
    store.aiConversations = (store.aiConversations || []).map((c) =>
      c.id === existing.id && c.userId === session.userId ? updated : c
    );
    saveStore(store);
    res.json({ conversation: updated });
  });

  app.delete('/api/ai/conversations/:id', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const before = (store.aiConversations || []).length;
    store.aiConversations = (store.aiConversations || []).filter(
      (c) => !(c.id === req.params.id && c.userId === session.userId)
    );
    if (store.aiConversations.length === before) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    saveStore(store);
    res.json({ deleted: true });
  });

  app.delete('/api/ai/conversations', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    store.aiConversations = (store.aiConversations || []).filter(
      (c) => c.userId !== session.userId
    );
    saveStore(store);
    res.json({ cleared: true });
  });

  app.get('/api/ai/memory', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const mem = store.aiMemories?.[session.userId] ?? {
      enabled: false,
      notes: '',
      updatedAt: '',
    };
    res.json({ memory: mem });
  });

  app.put('/api/ai/memory', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const enabled = Boolean(req.body?.enabled);
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 400) : '';
    const nextMem: GptMemoryPreference = {
      enabled,
      notes,
      updatedAt: new Date().toISOString(),
    };
    store.aiMemories = { ...(store.aiMemories || {}), [session.userId]: nextMem };
    saveStore(store);
    res.json({ memory: nextMem });
  });

  app.get('/api/support/tickets', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const tickets =
      session.role === 'OWNER'
        ? store.supportTickets || []
        : (store.supportTickets || []).filter((t) => t.userId === session.userId);
    res.json({ tickets });
  });

  app.post('/api/support/tickets', requireAuth, (req, res) => {
    const session = getValidSession(req)!;
    const subject = cleanString(req.body?.subject, 140);
    const message = cleanString(req.body?.message, 1000);
    if (subject.length < 3 || message.length < 5) {
      res.status(400).json({ error: 'Please provide a subject and message.' });
      return;
    }
    const allowedCats = ['order', 'delivery', 'account', 'refund', 'product', 'general'] as const;
    const rawCat = cleanString(req.body?.category, 20).toLowerCase();
    const category = (allowedCats as readonly string[]).includes(rawCat)
      ? (rawCat as GptSupportTicket['category'])
      : 'general';
    const ticket: GptSupportTicket = {
      id: `tkt-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      ticketNumber: `TKT-${new Date().getFullYear()}-${String(crypto.randomInt(1000, 9999))}`,
      userId: session.userId,
      userEmail: session.email,
      userName: session.name,
      subject,
      message,
      category,
      status: 'open',
      createdAt: new Date().toISOString(),
    };
    store.supportTickets = [ticket, ...(store.supportTickets || [])].slice(0, 500);
    saveStore(store);
    res.status(201).json({ ticket });
  });

  app.get('/api/ai/usage', requireOwnerRole, (_req, res) => {
    res.json(getGptUsageStats());
  });

  app.post('/api/ai/chat', async (req, res) => {
    const session = getValidSession(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const message = typeof body.message === 'string' ? body.message : '';
    const history = Array.isArray(body.history) ? body.history : [];
    const summary = typeof body.summary === 'string' ? body.summary : '';
    const rawLang = typeof body.language === 'string' ? body.language : 'auto';
    const language: GptLanguage = ['auto', 'en', 'te', 'hi', 'ur'].includes(rawLang)
      ? (rawLang as GptLanguage)
      : 'auto';
    const cart = Array.isArray(body.cart) ? body.cart.slice(0, 40) : [];
    const lastShownProducts = Array.isArray(body.lastShownProducts)
      ? body.lastShownProducts.slice(0, 6)
      : [];
    const userMemory = session ? store.aiMemories?.[session.userId] ?? null : null;
    const wantsStream =
      body.stream !== false &&
      (body.stream === true || String(req.headers.accept || '').includes('text/event-stream'));

    // Hash guest IP so raw IPs aren't retained in memory buckets
    const clientKey = session
      ? `user:${session.userId}`
      : `guest:${crypto
          .createHash('sha256')
          .update(String(req.ip || req.socket.remoteAddress || 'unknown'))
          .digest('hex')
          .slice(0, 16)}`;

    const snapshot = {
      items: store.items,
      batches: store.batches || [],
      sales: store.sales || [],
      subscriptions: store.subscriptions || [],
      settings: store.settings,
      storefrontSettings: store.storefrontSettings,
      isWebsiteClosed: store.isWebsiteClosed,
      onCreateSupportTicket: (ticket: GptSupportTicket) => {
        store.supportTickets = [ticket, ...(store.supportTickets || [])].slice(0, 500);
        saveStore(store);
      },
    };

    const gptSession = session
      ? {
          userId: session.userId,
          name: session.name,
          email: session.email,
          role: session.role,
          permissions: session.permissions,
        }
      : null;

    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const abortController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      });

      await runMediStockGpt({
        message,
        history,
        summary,
        language,
        cart,
        lastShownProducts,
        userMemory,
        clientKey,
        session: gptSession,
        store: snapshot,
        signal: abortController.signal,
        onEvent: (evt) => {
          if (res.writableEnded) return;
          res.write(`event: ${evt.event}\n`);
          res.write(`data: ${JSON.stringify(evt.data)}\n\n`);
        },
      });
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }

    const result = await runMediStockGpt({
      message,
      history,
      summary,
      language,
      cart,
      lastShownProducts,
      userMemory,
      clientKey,
      session: gptSession,
      store: snapshot,
      onEvent: () => {},
    });
    res.status(result.statusCode).json({
      reply: result.reply,
      mode: result.mode,
      provider: result.provider,
      reasoningEffort: result.reasoningEffort,
      language: result.language,
      summary: result.summary,
      summaryUpdated: result.summaryUpdated,
      products: result.products,
      comparison: result.comparison,
      actions: result.actions,
      followUps: result.followUps,
      usage: result.usage,
      ...(session?.role === 'OWNER' ? { model: result.model } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
  });

  // Serve Vite in dev or built dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MediStock server listening on http://localhost:${PORT}`);
    const gptCfg = getGptConfig();
    if (!gptCfg.configured) {
      console.warn(
        `[MediStock GPT WARNING] No LLM API key is configured in .env. Copy .env.example to .env, set OPENAI_API_KEY (default model "${gptCfg.openAiModel}") or GEMINI_API_KEY (default model "${gptCfg.geminiModel}"), and restart the server to enable live conversational AI. Direct catalog lookups remain active.`
      );
    } else {
      console.info(
        `[MediStock GPT] Ready (provider=${gptCfg.provider}, model=${gptCfg.model}, key=configured)`
      );
    }
  });
}

startServer();
