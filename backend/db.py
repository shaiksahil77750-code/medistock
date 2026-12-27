"""MongoDB database layer, seed loader, and validation service for MediStock.

Environment variables:
  MONGO_URI       MongoDB connection string (default: mongodb://localhost:27017)
  MONGO_DB_NAME   Database name (default: medistock)
  OWNER_EMAIL     Optional override for the initial store owner email
  OWNER_PASSWORD  Optional override for the initial store owner password
"""

from __future__ import annotations

import copy
import hashlib
import hmac
import json
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from pymongo import ASCENDING, MongoClient
    from pymongo.database import Database

    PYMONGO_AVAILABLE = True
except ImportError:  # pragma: no cover - allows syntax/unit validation without pymongo
    MongoClient = None  # type: ignore[assignment]
    Database = Any  # type: ignore[misc,assignment]
    ASCENDING = 1
    PYMONGO_AVAILABLE = False


BACKEND_DIR = Path(__file__).resolve().parent
SEED_FILE = BACKEND_DIR / "seed.json"

# Default owner pre-hashed scrypt digest (matches Node server.ts defaults).
# Override anytime via OWNER_EMAIL / OWNER_PASSWORD environment variables.
DEFAULT_OWNER_EMAIL = "owner@gmail.com"
DEFAULT_OWNER_SALT = "d24f143cb08e09b67936faf821c28d61"
DEFAULT_OWNER_SCRYPT_HASH = (
    "8e4e312cd2a950b4e5af14c48087a2df21dfae548bf4647bf86d06a955c5367f"
    "e6e9c8012ef5473707dd2e7ab71ff40123a33e506b8de9db829b3d9d36c4416e"
)

EMAIL_REGEX = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
VALID_CATEGORIES = {
    "Antibiotics",
    "Analgesics",
    "Vaccines",
    "IV Fluids",
    "Cardiology",
    "Diabetes Care",
    "Emergency",
    "Surgical PPE",
    "Diagnostics",
    "Baby Care",
    "Womens Essentials",
    "Mens Essentials",
    "Adult Personal Care",
    "Skincare",
    "Haircare",
    "Health Equipment",
    "General Medicines",
}
PERSONAL_CARE_CATEGORIES = (
    "Womens Essentials",
    "Mens Essentials",
    "Adult Personal Care",
)
VALID_STORAGE = {
    "Room Temp (15-25°C)",
    "Cold Chain (2-8°C)",
    "Controlled Vault",
    "Frozen (-20°C)",
}
VALID_LANGUAGES = {"en", "hi", "te", "ta"}
ALL_STAFF_PERMISSIONS = (
    "inventory",
    "sales",
    "alerts",
    "transactions",
    "orders",
    "suppliers",
)
RESET_TTL_SECONDS = 15 * 60
SESSION_COOKIE_NAME = "medistock_session"
VALID_PAYMENTS = {"phonepe", "google_pay", "paytm", "cod", "card", "clinic_invoice"}
VALID_SALE_STATUSES = {"confirmed", "dispatched", "delivered", "cancelled"}
VALID_ORDER_STATUSES = {"draft", "submitted", "in_transit", "received", "cancelled"}
VALID_TX_TYPES = {"dispense", "restock", "transfer", "adjustment", "write_off"}
SAFE_PHONE_RE = re.compile(r"^[+0-9()\-\s]{0,30}$")
SAFE_RASTER_DATA_URL_RE = re.compile(
    r"^data:image/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$"
)
SAFE_LOCAL_IMAGE_RE = re.compile(
    r"^/(?:medicine-images|baby-care-images|personal-care-images)/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)$",
    re.IGNORECASE,
)


def sanitize_image_url(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed:
        return None
    if SAFE_LOCAL_IMAGE_RE.match(trimmed):
        return trimmed
    if SAFE_RASTER_DATA_URL_RE.match(trimmed):
        return trimmed if len(trimmed) <= 900_000 else None
    lower = trimmed.lower()
    if lower.startswith("https://") or lower.startswith("http://"):
        if any(c in trimmed for c in ("\r", "\n", " ")):
            return None
        return trimmed[:2048]
    return None


def sanitize_symptoms(raw: Any) -> Optional[List[str]]:
    if not isinstance(raw, list):
        return None
    cleaned: List[str] = []
    seen = set()
    for entry in raw:
        val = clean_str(entry, 40).lower()
        if not val or val in seen:
            continue
        seen.add(val)
        cleaned.append(val)
        if len(cleaned) >= 16:
            break
    return cleaned or None


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def clean_str(value: Any, max_len: int = 200) -> str:
    """Force string type to block NoSQL operator dicts like {'$gt': ''}."""
    if not isinstance(value, str):
        return ""
    return value.strip()[:max_len]


def clamp_number(value: Any, fallback: float, min_val: float, max_val: float) -> float:
    if isinstance(value, bool):
        return fallback
    try:
        num = float(value)
    except (TypeError, ValueError):
        return fallback
    if num != num:  # NaN check
        return fallback
    return max(min_val, min(max_val, num))


def is_valid_email(email: str) -> bool:
    return bool(EMAIL_REGEX.match(email))


def hash_password(password: str, salt: Optional[str] = None) -> Dict[str, str]:
    """Hash a password using standard-library scrypt with a per-user random salt."""
    used_salt = salt or secrets.token_hex(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=used_salt.encode("utf-8"),
        n=16384,
        r=8,
        p=1,
        dklen=64,
    ).hex()
    return {"salt": used_salt, "passwordHash": digest}


def verify_password(password: str, salt: str, stored_hash: str) -> bool:
    if not isinstance(password, str) or not password or not salt or not stored_hash:
        return False
    candidate = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt.encode("utf-8"),
        n=16384,
        r=8,
        p=1,
        dklen=64,
    ).hex()
    return hmac.compare_digest(candidate, stored_hash)


def strip_mongo_id(doc: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if doc is None:
        return None
    cleaned = dict(doc)
    cleaned.pop("_id", None)
    return cleaned


def normalize_role(raw: Any) -> str:
    val = raw.strip().upper() if isinstance(raw, str) else ""
    if val == "OWNER":
        return "OWNER"
    if val == "STAFF":
        return "STAFF"
    return "CUSTOMER"


def sanitize_permissions(raw: Any) -> List[str]:
    if not isinstance(raw, list):
        return []
    seen = set()
    cleaned: List[str] = []
    for entry in raw:
        val = entry.strip().lower() if isinstance(entry, str) else ""
        if val in ALL_STAFF_PERMISSIONS and val not in seen:
            seen.add(val)
            cleaned.append(val)
    return cleaned


def normalize_phone(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    return re.sub(r"\D", "", raw)


def phones_match(a: Any, b: Any) -> bool:
    na = normalize_phone(a)
    nb = normalize_phone(b)
    if len(na) < 7 or len(nb) < 7:
        return False
    if na == nb:
        return True
    if len(na) >= 10 and len(nb) >= 10:
        return na[-10:] == nb[-10:]
    return False


def get_redirect_for_role(role: str) -> str:
    norm = normalize_role(role)
    if norm == "OWNER":
        return "/owner"
    if norm == "STAFF":
        return "/staff"
    return "/"


def strip_item_purchase_price(item: Dict[str, Any]) -> Dict[str, Any]:
    cleaned = dict(item)
    cleaned.pop("purchasePrice", None)
    return cleaned


def sanitize_user(user: Dict[str, Any]) -> Dict[str, Any]:
    """Return user fields safe to expose to the frontend (never salt/passwordHash)."""
    role = normalize_role(user.get("role"))
    perms = (
        list(ALL_STAFF_PERMISSIONS)
        if role == "OWNER"
        else sanitize_permissions(user.get("permissions"))
        if role == "STAFF"
        else []
    )
    return {
        "id": user.get("id", ""),
        "name": user.get("name", ""),
        "email": user.get("email", ""),
        "phone": user.get("phone", "") or "",
        "avatarUrl": user.get("avatarUrl", "") or "",
        "role": role,
        "permissions": perms,
        "isActive": user.get("isActive", True) is not False,
        "createdAt": user.get("createdAt", ""),
    }


def generate_access_code() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    p1 = "".join(secrets.choice(alphabet) for _ in range(4))
    p2 = "".join(secrets.choice(alphabet) for _ in range(3))
    return f"MS-{p1}-{p2}"


def load_seed_bundle() -> Dict[str, Any]:
    """Load initial MediStock catalog/settings from backend/seed.json."""
    if SEED_FILE.exists():
        with SEED_FILE.open("r", encoding="utf-8") as fh:
            parsed = json.load(fh)
        if isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
            return parsed

    return {
        "settings": {
            "organizationName": "Sri Apollo Care Pharmacy & Hospital",
            "pharmacistLead": "Dr. Evelyn Reed",
            "expiryWarningDays": 90,
            "expiryUrgentDays": 30,
            "defaultLeadTimeDays": 5,
            "safetyStockMultiplier": 1.25,
            "autoFlagControlled": True,
            "currencySymbol": "₹",
        },
        "storefrontSettings": {
            "taxRatePercent": 5,
            "standardShippingFee": 60,
            "freeShippingThreshold": 1500,
            "coldChainFee": 120,
        },
        "accessConfig": {
            "accessCode": "MS-2026-OPEN",
            "requireAccessCode": False,
            "updatedAt": utc_now_iso(),
        },
        "language": "en",
        "isWebsiteClosed": False,
        "facilities": [
            {
                "id": "fac-central",
                "name": "Central Pharmacy",
                "code": "CP-01",
                "departmentType": "Main Hospital Dispensary",
                "address": "Block A, Ground Floor · MG Road",
                "manager": "Dr. Evelyn Reed",
                "coldUnits": 6,
            }
        ],
        "items": [],
        "transactions": [],
        "orders": [],
        "sales": [],
        "acknowledgedAlertIds": [],
    }


def default_settings_doc(seed: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    bundle = seed or load_seed_bundle()
    ms = bundle.get("settings", {})
    return {
        "key": "global",
        "organizationName": clean_str(
            ms.get("organizationName"), 140
        ) or "Sri Apollo Care Pharmacy & Hospital",
        "pharmacistLead": clean_str(ms.get("pharmacistLead"), 120) or "Dr. Evelyn Reed",
        "expiryWarningDays": int(clamp_number(ms.get("expiryWarningDays", 90), 90, 2, 365)),
        "expiryUrgentDays": int(clamp_number(ms.get("expiryUrgentDays", 30), 30, 1, 180)),
        "defaultLeadTimeDays": int(clamp_number(ms.get("defaultLeadTimeDays", 5), 5, 1, 60)),
        "safetyStockMultiplier": clamp_number(
            ms.get("safetyStockMultiplier", 1.25), 1.25, 1, 3
        ),
        "autoFlagControlled": bool(ms.get("autoFlagControlled", True)),
        "currencySymbol": clean_str(ms.get("currencySymbol"), 6) or "₹",
        "language": ms.get("language")
        if ms.get("language") in VALID_LANGUAGES
        else (bundle.get("language") if bundle.get("language") in VALID_LANGUAGES else "en"),
        "isWebsiteClosed": bool(bundle.get("isWebsiteClosed", False)),
        "acknowledgedAlertIds": list(bundle.get("acknowledgedAlertIds", [])),
        "storefrontSettings": copy.deepcopy(
            bundle.get(
                "storefrontSettings",
                {
                    "taxRatePercent": 5,
                    "standardShippingFee": 60,
                    "freeShippingThreshold": 1500,
                    "coldChainFee": 120,
                },
            )
        ),
        "accessConfig": copy.deepcopy(
            bundle.get(
                "accessConfig",
                {
                    "accessCode": "MS-2026-OPEN",
                    "requireAccessCode": False,
                    "updatedAt": utc_now_iso(),
                },
            )
        ),
    }


def extract_monitoring_settings(settings_doc: Dict[str, Any]) -> Dict[str, Any]:
    """Return MonitoringSettings matching src/types/inventory.ts."""
    return {
        "organizationName": settings_doc.get(
            "organizationName", "Sri Apollo Care Pharmacy & Hospital"
        ),
        "pharmacistLead": settings_doc.get("pharmacistLead", "Dr. Evelyn Reed"),
        "expiryWarningDays": int(settings_doc.get("expiryWarningDays", 90)),
        "expiryUrgentDays": int(settings_doc.get("expiryUrgentDays", 30)),
        "defaultLeadTimeDays": int(settings_doc.get("defaultLeadTimeDays", 5)),
        "safetyStockMultiplier": float(settings_doc.get("safetyStockMultiplier", 1.25)),
        "autoFlagControlled": bool(settings_doc.get("autoFlagControlled", True)),
        "currencySymbol": settings_doc.get("currencySymbol", "₹"),
    }


def build_initial_owner_user(pharmacist_lead: str = "Dr. Evelyn Reed") -> Dict[str, Any]:
    env_email = clean_str(os.environ.get("OWNER_EMAIL"), 160).lower()
    env_pass = os.environ.get("OWNER_PASSWORD", "")
    email = env_email or DEFAULT_OWNER_EMAIL
    if env_pass:
        creds = hash_password(env_pass)
        salt = creds["salt"]
        pw_hash = creds["passwordHash"]
    else:
        salt = DEFAULT_OWNER_SALT
        pw_hash = DEFAULT_OWNER_SCRYPT_HASH
    return {
        "id": "owner",
        "name": pharmacist_lead or "Store Owner",
        "email": email,
        "phone": "",
        "role": "OWNER",
        "permissions": list(ALL_STAFF_PERMISSIONS),
        "isActive": True,
        "salt": salt,
        "passwordHash": pw_hash,
        "createdAt": utc_now_iso(),
    }


def validate_item_payload(
    payload: Dict[str, Any], is_update: bool = False
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    if not isinstance(payload, dict):
        return None, "Request body must be a JSON object."

    name = clean_str(payload.get("name"), 140)
    sku = clean_str(payload.get("sku"), 60).upper()
    if not is_update:
        if not name:
            return None, "Item name is required."
        if not sku:
            return None, "Item SKU is required."

    category = clean_str(payload.get("category"), 60)
    if category and category not in VALID_CATEGORIES:
        return None, f"Invalid category '{category}'."

    storage = clean_str(payload.get("storage"), 60)
    if storage and storage not in VALID_STORAGE:
        return None, f"Invalid storage requirement '{storage}'."

    data: Dict[str, Any] = {}
    if name:
        data["name"] = name
    if sku:
        data["sku"] = sku
    if "genericName" in payload or not is_update:
        data["genericName"] = clean_str(payload.get("genericName"), 140)
    if "brandName" in payload:
        data["brandName"] = clean_str(payload.get("brandName"), 120)
    if "subcategory" in payload:
        data["subcategory"] = clean_str(payload.get("subcategory"), 100)
    if "productType" in payload:
        data["productType"] = clean_str(payload.get("productType"), 120)
    if "sizeOrQuantity" in payload:
        data["sizeOrQuantity"] = clean_str(payload.get("sizeOrQuantity"), 80)
    if "lotNumber" in payload or not is_update:
        data["lotNumber"] = clean_str(payload.get("lotNumber"), 60)
    if category:
        data["category"] = category
    elif not is_update:
        data["category"] = "Analgesics"
    if storage:
        data["storage"] = storage
    elif not is_update:
        data["storage"] = "Room Temp (15-25°C)"
    if "facilityId" in payload or not is_update:
        data["facilityId"] = clean_str(payload.get("facilityId"), 80) or "fac-central"
    if "supplier" in payload or not is_update:
        data["supplier"] = clean_str(payload.get("supplier"), 120)
    if "unit" in payload or not is_update:
        data["unit"] = clean_str(payload.get("unit"), 80) or "strip (10 tablets)"

    for num_field in ("quantity", "reorderPoint", "criticalLevel", "parLevel"):
        if num_field in payload or not is_update:
            raw_val = payload.get(num_field, 0 if num_field == "quantity" else 20)
            data[num_field] = int(clamp_number(raw_val, 0, 0, 1_000_000))

    if "unitCost" in payload or "sellingPrice" in payload or not is_update:
        raw_sell = payload.get("sellingPrice", payload.get("unitCost", 0))
        if "unitCost" in payload and "sellingPrice" not in payload:
            raw_sell = payload.get("unitCost", 0)
        price_val = round(clamp_number(raw_sell, 0, 0, 1_000_000), 2)
        data["unitCost"] = price_val
        if "sellingPrice" in payload or category in PERSONAL_CARE_CATEGORIES or category == "Baby Care":
            data["sellingPrice"] = price_val
    if "purchasePrice" in payload:
        data["purchasePrice"] = round(
            clamp_number(payload.get("purchasePrice", 0), 0, 0, 1_000_000), 2
        )
    if "mrp" in payload:
        raw_mrp = payload.get("mrp")
        if raw_mrp is None or raw_mrp == "":
            data["mrp"] = None
        else:
            data["mrp"] = round(clamp_number(raw_mrp, 0, 0, 1_000_000), 2)
    if "discountPercent" in payload:
        raw_disc = payload.get("discountPercent")
        data["discountPercent"] = (
            int(clamp_number(raw_disc, 0, 0, 90)) if raw_disc not in (None, "") else None
        )
    if "dailyUsageAvg" in payload or not is_update:
        data["dailyUsageAvg"] = clamp_number(payload.get("dailyUsageAvg", 1), 1, 0, 100_000)
    if "manufacturingDate" in payload:
        data["manufacturingDate"] = clean_str(payload.get("manufacturingDate"), 20)
    if "expiryDate" in payload or not is_update:
        exp = clean_str(payload.get("expiryDate"), 20)
        data["expiryDate"] = exp or utc_now_iso()[:10]
    if "isControlled" in payload or not is_update:
        data["isControlled"] = bool(payload.get("isControlled", False))
    if "isActive" in payload:
        data["isActive"] = bool(payload.get("isActive", True))
    elif not is_update:
        data["isActive"] = True
    if "isPopular" in payload:
        data["isPopular"] = bool(payload.get("isPopular", False))
    if "notes" in payload or not is_update:
        data["notes"] = clean_str(payload.get("notes"), 300)
    for text_field, max_len in (
        ("description", 1200),
        ("uses", 1200),
        ("howItWorks", 1200),
        ("sideEffects", 1200),
        ("activeIngredients", 600),
        ("strength", 160),
        ("manufacturer", 160),
        ("marketingCompany", 160),
        ("directions", 800),
        ("warnings", 800),
        ("ingredients", 800),
        ("storageInstructions", 400),
        ("ageRange", 80),
    ):
        if text_field in payload:
            data[text_field] = clean_str(payload.get(text_field), max_len)
    if "prescriptionRequired" in payload:
        data["prescriptionRequired"] = bool(payload.get("prescriptionRequired", False))
    if "benefits" in payload:
        raw_benefits = payload.get("benefits")
        if isinstance(raw_benefits, list):
            data["benefits"] = [
                clean_str(b, 160) for b in raw_benefits if clean_str(b, 160)
            ][:12]
    if "createdAt" in payload:
        data["createdAt"] = clean_str(payload.get("createdAt"), 40)
    elif not is_update:
        data["createdAt"] = utc_now_iso()
    if "imageUrl" in payload:
        raw_img = payload.get("imageUrl")
        if raw_img == "" or raw_img is None:
            data["imageUrl"] = ""
        else:
            safe_img = sanitize_image_url(raw_img)
            if safe_img:
                data["imageUrl"] = safe_img
            elif not is_update:
                data["imageUrl"] = ""
    if category == "Antibiotics":
        data["symptoms"] = []
    elif "symptoms" in payload:
        data["symptoms"] = sanitize_symptoms(payload.get("symptoms")) or []

    data["lastUpdated"] = utc_now_iso()
    return data, None


class MongoStore:
    """MongoDB repository wrapper using PyMongo."""

    def __init__(self, mongo_uri: str, db_name: str) -> None:
        if not PYMONGO_AVAILABLE:
            raise RuntimeError(
                "PyMongo is not installed. Run: pip install -r backend/requirements.txt"
            )
        self.client = MongoClient(mongo_uri, serverSelectionTimeoutMS=5000)
        self.db: Database = self.client[db_name]
        self.ensure_indexes_and_defaults()

    def ensure_indexes_and_defaults(self) -> None:
        self.db.users.create_index([("email", ASCENDING)], unique=True)
        self.db.users.create_index([("id", ASCENDING)], unique=True)
        self.db.items.create_index([("id", ASCENDING)], unique=True)
        self.db.items.create_index([("sku", ASCENDING)])
        self.db.sales.create_index([("orderNumber", ASCENDING)], unique=True)
        self.db.sales.create_index([("id", ASCENDING)], unique=True)
        self.db.orders.create_index([("poNumber", ASCENDING)], unique=True)
        self.db.orders.create_index([("id", ASCENDING)], unique=True)
        self.db.facilities.create_index([("id", ASCENDING)], unique=True)
        self.db.sessions.create_index([("token", ASCENDING)], unique=True)
        self.db.batches.create_index([("id", ASCENDING)], unique=True)
        self.db.batches.create_index([("itemId", ASCENDING)])

        seed = load_seed_bundle()
        if not self.db.settings.find_one({"key": "global"}):
            self.db.settings.insert_one(default_settings_doc(seed))

        if not self.db.users.find_one({"role": "owner"}):
            lead = seed.get("settings", {}).get("pharmacistLead", "Dr. Evelyn Reed")
            owner_doc = build_initial_owner_user(lead)
            if not self.db.users.find_one({"email": owner_doc["email"]}):
                self.db.users.insert_one(owner_doc)

        if self.db.facilities.count_documents({}) == 0 and seed.get("facilities"):
            self.db.facilities.insert_many([copy.deepcopy(f) for f in seed["facilities"]])
        if self.db.items.count_documents({}) == 0 and seed.get("items"):
            self.db.items.insert_many([copy.deepcopy(i) for i in seed["items"]])
        elif seed.get("items"):
            # Idempotently seed any newly added Personal Care or Baby Care items once
            settings_doc = self.get_settings()
            if not settings_doc.get("catalogExpansionSeeded"):
                existing_ids = {d.get("id") for d in self.db.items.find({}, {"id": 1})}
                existing_skus = {
                    str(d.get("sku", "")).upper() for d in self.db.items.find({}, {"sku": 1})
                }
                additions = [
                    copy.deepcopy(i)
                    for i in seed["items"]
                    if i.get("id") not in existing_ids
                    and str(i.get("sku", "")).upper() not in existing_skus
                ]
                if additions:
                    self.db.items.insert_many(additions)
                self.update_settings({"catalogExpansionSeeded": True})
        if self.db.transactions.count_documents({}) == 0 and seed.get("transactions"):
            self.db.transactions.insert_many(
                [copy.deepcopy(t) for t in seed["transactions"]]
            )
        if self.db.orders.count_documents({}) == 0 and seed.get("orders"):
            self.db.orders.insert_many([copy.deepcopy(o) for o in seed["orders"]])
        if self.db.sales.count_documents({}) == 0 and seed.get("sales"):
            self.db.sales.insert_many([copy.deepcopy(s) for s in seed["sales"]])

    def get_settings(self) -> Dict[str, Any]:
        doc = self.db.settings.find_one({"key": "global"})
        return strip_mongo_id(doc) or default_settings_doc()

    def update_settings(self, updates: Dict[str, Any]) -> Dict[str, Any]:
        self.db.settings.update_one({"key": "global"}, {"$set": updates}, upsert=True)
        return self.get_settings()

    def get_owner_user(self) -> Optional[Dict[str, Any]]:
        doc = self.db.users.find_one({"role": {"$in": ["OWNER", "owner"]}})
        return strip_mongo_id(doc)

    # Users
    def find_user_by_email(self, email: str) -> Optional[Dict[str, Any]]:
        return strip_mongo_id(self.db.users.find_one({"email": email.lower()}))

    def find_user_by_phone(self, phone: str) -> Optional[Dict[str, Any]]:
        if len(normalize_phone(phone)) < 7:
            return None
        for doc in self.db.users.find({}):
            if phones_match(doc.get("phone"), phone):
                return strip_mongo_id(doc)
        return None

    def list_users(self) -> List[Dict[str, Any]]:
        return [strip_mongo_id(d) for d in self.db.users.find({}) if d]  # type: ignore[misc]

    def find_user_by_id(self, user_id: str) -> Optional[Dict[str, Any]]:
        return strip_mongo_id(self.db.users.find_one({"id": user_id}))

    def create_user(self, doc: Dict[str, Any]) -> Dict[str, Any]:
        self.db.users.insert_one(dict(doc))
        return strip_mongo_id(doc) or doc

    def update_user(self, user_id: str, updates: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        self.db.users.update_one({"id": user_id}, {"$set": updates})
        return self.find_user_by_id(user_id)

    def delete_user(self, user_id: str) -> bool:
        res = self.db.users.delete_one({"id": user_id})
        if res.deleted_count > 0:
            self.db.sessions.delete_many({"userId": user_id})
            return True
        return False

    # Sessions
    def create_session(self, token: str, user_id: str, role: str, expires_at: float) -> None:
        self.db.sessions.insert_one(
            {
                "token": token,
                "userId": user_id,
                "role": normalize_role(role),
                "expiresAt": expires_at,
            }
        )

    def get_session(self, token: str) -> Optional[Dict[str, Any]]:
        return strip_mongo_id(self.db.sessions.find_one({"token": token}))

    def delete_session(self, token: str) -> None:
        self.db.sessions.delete_one({"token": token})

    def delete_sessions_for_user(self, user_id: str) -> None:
        self.db.sessions.delete_many({"userId": user_id})

    # Password reset tokens (hashed, single-use, 15-min TTL)
    def save_password_reset(self, record: Dict[str, Any]) -> None:
        self.db.password_resets.delete_many({"userId": record["userId"]})
        self.db.password_resets.insert_one(dict(record))

    def list_password_resets(self, user_id: str) -> List[Dict[str, Any]]:
        return [
            strip_mongo_id(d)
            for d in self.db.password_resets.find({"userId": user_id, "used": False})
            if d
        ]  # type: ignore[misc]

    def delete_password_resets_for_user(self, user_id: str) -> None:
        self.db.password_resets.delete_many({"userId": user_id})

    # Items CRUD
    def list_items(self) -> List[Dict[str, Any]]:
        return [strip_mongo_id(d) for d in self.db.items.find({}) if d]  # type: ignore[misc]

    def get_item(self, item_id: str) -> Optional[Dict[str, Any]]:
        return strip_mongo_id(self.db.items.find_one({"id": item_id}))

    def create_item(self, item: Dict[str, Any]) -> Dict[str, Any]:
        self.db.items.insert_one(dict(item))
        return strip_mongo_id(item) or item

    def update_item(self, item_id: str, updates: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        res = self.db.items.update_one({"id": item_id}, {"$set": updates})
        if res.matched_count == 0:
            return None
        return self.get_item(item_id)

    def delete_item(self, item_id: str) -> bool:
        res = self.db.items.delete_one({"id": item_id})
        if res.deleted_count > 0:
            settings = self.get_settings()
            acked = [
                aid
                for aid in settings.get("acknowledgedAlertIds", [])
                if not str(aid).endswith(f":{item_id}")
            ]
            self.update_settings({"acknowledgedAlertIds": acked})
            return True
        return False

    # Transactions
    def list_transactions(self) -> List[Dict[str, Any]]:
        return [
            strip_mongo_id(d)
            for d in self.db.transactions.find({}).sort("timestamp", -1)
            if d
        ]  # type: ignore[misc]

    def create_transaction(self, tx: Dict[str, Any]) -> Dict[str, Any]:
        self.db.transactions.insert_one(dict(tx))
        return strip_mongo_id(tx) or tx

    # Customer Sales
    def list_sales(self) -> List[Dict[str, Any]]:
        return [
            strip_mongo_id(d)
            for d in self.db.sales.find({}).sort("createdAt", -1)
            if d
        ]  # type: ignore[misc]

    def get_sale(self, sale_id: str) -> Optional[Dict[str, Any]]:
        return strip_mongo_id(self.db.sales.find_one({"id": sale_id}))

    def find_sale_for_tracking(self, query: str) -> Optional[Dict[str, Any]]:
        q_lower = query.lower()
        for sale in self.list_sales():
            if (
                str(sale.get("orderNumber", "")).lower() == q_lower
                or str(sale.get("customerEmail", "")).lower() == q_lower
            ):
                return sale
        return None

    def create_sale(self, sale: Dict[str, Any]) -> Dict[str, Any]:
        self.db.sales.insert_one(dict(sale))
        return strip_mongo_id(sale) or sale

    def update_sale(self, sale_id: str, updates: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        res = self.db.sales.update_one({"id": sale_id}, {"$set": updates})
        if res.matched_count == 0:
            return None
        return self.get_sale(sale_id)

    # Purchase Orders
    def list_orders(self) -> List[Dict[str, Any]]:
        return [
            strip_mongo_id(d)
            for d in self.db.orders.find({}).sort("createdAt", -1)
            if d
        ]  # type: ignore[misc]

    def get_order(self, order_id: str) -> Optional[Dict[str, Any]]:
        return strip_mongo_id(self.db.orders.find_one({"id": order_id}))

    def create_order(self, order: Dict[str, Any]) -> Dict[str, Any]:
        self.db.orders.insert_one(dict(order))
        return strip_mongo_id(order) or order

    def update_order(self, order_id: str, updates: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        res = self.db.orders.update_one({"id": order_id}, {"$set": updates})
        if res.matched_count == 0:
            return None
        return self.get_order(order_id)

    # Facilities
    def list_facilities(self) -> List[Dict[str, Any]]:
        return [strip_mongo_id(d) for d in self.db.facilities.find({}) if d]  # type: ignore[misc]

    # Medicine Batches (multiple batches per medicine)
    def list_batches(self, item_id: Optional[str] = None) -> List[Dict[str, Any]]:
        query: Dict[str, Any] = {"itemId": item_id} if item_id else {}
        return [
            strip_mongo_id(d)
            for d in self.db.batches.find(query).sort("expiryDate", 1)
            if d
        ]  # type: ignore[misc]

    def create_batch(self, batch: Dict[str, Any]) -> Dict[str, Any]:
        self.db.batches.insert_one(dict(batch))
        return strip_mongo_id(batch) or batch

    def delete_batch(self, item_id: str, batch_id: str) -> Optional[Dict[str, Any]]:
        doc = strip_mongo_id(self.db.batches.find_one({"id": batch_id, "itemId": item_id}))
        if not doc:
            return None
        self.db.batches.delete_one({"id": batch_id, "itemId": item_id})
        return doc

    def create_facility(self, fac: Dict[str, Any]) -> Dict[str, Any]:
        self.db.facilities.insert_one(dict(fac))
        return strip_mongo_id(fac) or fac

    def delete_facility(self, fac_id: str) -> bool:
        res = self.db.facilities.delete_one({"id": fac_id})
        return res.deleted_count > 0

    # Replace / Reset (preserving users & owner credentials)
    def replace_state_data(self, payload: Dict[str, Any]) -> None:
        self.db.facilities.delete_many({})
        self.db.items.delete_many({})
        self.db.transactions.delete_many({})
        self.db.orders.delete_many({})
        self.db.sales.delete_many({})

        if payload.get("facilities"):
            self.db.facilities.insert_many([copy.deepcopy(f) for f in payload["facilities"]])
        if payload.get("items"):
            self.db.items.insert_many([copy.deepcopy(i) for i in payload["items"]])
        if payload.get("transactions"):
            self.db.transactions.insert_many(
                [copy.deepcopy(t) for t in payload["transactions"]]
            )
        if payload.get("orders"):
            self.db.orders.insert_many([copy.deepcopy(o) for o in payload["orders"]])
        if payload.get("sales"):
            self.db.sales.insert_many([copy.deepcopy(s) for s in payload["sales"]])

        current_settings = self.get_settings()
        next_settings = dict(current_settings)
        if isinstance(payload.get("settings"), dict):
            next_settings.update(
                {
                    "organizationName": clean_str(
                        payload["settings"].get("organizationName"), 140
                    )
                    or current_settings.get("organizationName"),
                    "pharmacistLead": clean_str(
                        payload["settings"].get("pharmacistLead"), 120
                    )
                    or current_settings.get("pharmacistLead"),
                    "expiryWarningDays": int(
                        clamp_number(
                            payload["settings"].get(
                                "expiryWarningDays", current_settings.get("expiryWarningDays", 90)
                            ),
                            90,
                            2,
                            365,
                        )
                    ),
                    "expiryUrgentDays": int(
                        clamp_number(
                            payload["settings"].get(
                                "expiryUrgentDays", current_settings.get("expiryUrgentDays", 30)
                            ),
                            30,
                            1,
                            180,
                        )
                    ),
                    "defaultLeadTimeDays": int(
                        clamp_number(
                            payload["settings"].get(
                                "defaultLeadTimeDays",
                                current_settings.get("defaultLeadTimeDays", 5),
                            ),
                            5,
                            1,
                            60,
                        )
                    ),
                    "safetyStockMultiplier": clamp_number(
                        payload["settings"].get(
                            "safetyStockMultiplier",
                            current_settings.get("safetyStockMultiplier", 1.25),
                        ),
                        1.25,
                        1,
                        3,
                    ),
                    "autoFlagControlled": bool(
                        payload["settings"].get(
                            "autoFlagControlled",
                            current_settings.get("autoFlagControlled", True),
                        )
                    ),
                    "currencySymbol": clean_str(
                        payload["settings"].get("currencySymbol"), 6
                    )
                    or current_settings.get("currencySymbol", "₹"),
                }
            )
        if isinstance(payload.get("storefrontSettings"), dict):
            next_settings["storefrontSettings"] = copy.deepcopy(payload["storefrontSettings"])
        if payload.get("language") in VALID_LANGUAGES:
            next_settings["language"] = payload["language"]
        if "isWebsiteClosed" in payload:
            next_settings["isWebsiteClosed"] = bool(payload["isWebsiteClosed"])
        if isinstance(payload.get("acknowledgedAlertIds"), list):
            next_settings["acknowledgedAlertIds"] = [
                x for x in payload["acknowledgedAlertIds"] if isinstance(x, str)
            ]
        if isinstance(payload.get("accessConfig"), dict):
            next_settings["accessConfig"] = copy.deepcopy(payload["accessConfig"])
        self.db.settings.replace_one({"key": "global"}, next_settings, upsert=True)

    def close(self) -> None:
        self.client.close()


class MediStockService:
    """Business logic layer operating identically over MongoStore or InMemoryMongoRepo."""

    SESSION_TTL_SECONDS = 12 * 60 * 60

    def __init__(self, repo: Any) -> None:
        self.repo = repo

    def get_public_bootstrap(self) -> Dict[str, Any]:
        settings_doc = self.repo.get_settings()
        raw_items = [
            strip_item_purchase_price(i)
            for i in self.repo.list_items()
            if i.get("isActive", True) is not False
        ]
        raw_batches = []
        if hasattr(self.repo, "list_batches"):
            for b in self.repo.list_batches():
                safe_b = dict(b)
                safe_b.pop("purchasePrice", None)
                raw_batches.append(safe_b)
        return {
            "settings": extract_monitoring_settings(settings_doc),
            "storefrontSettings": settings_doc.get("storefrontSettings", {}),
            "language": settings_doc.get("language", "en"),
            "isWebsiteClosed": bool(settings_doc.get("isWebsiteClosed", False)),
            "requireAccessCode": bool(
                settings_doc.get("accessConfig", {}).get("requireAccessCode", False)
            ),
            "items": raw_items,
            "facilities": self.repo.list_facilities(),
            "batches": raw_batches,
        }

    def get_client_state(self, user: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Build the exact role-scoped AppState shape expected by src/lib/api.ts (no secrets)."""
        settings_doc = self.repo.get_settings()
        owner = self.repo.get_owner_user()
        role = normalize_role(user.get("role")) if user else "OWNER"
        perms = set(sanitize_permissions(user.get("permissions"))) if user else set(ALL_STAFF_PERMISSIONS)
        can_inventory = role == "OWNER" or (role == "STAFF" and "inventory" in perms)

        raw_items = self.repo.list_items()
        if role == "CUSTOMER":
            items = [
                strip_item_purchase_price(i)
                for i in raw_items
                if i.get("isActive", True) is not False
            ]
        elif can_inventory:
            items = raw_items
        else:
            items = [strip_item_purchase_price(i) for i in raw_items]

        raw_batches = self.repo.list_batches() if hasattr(self.repo, "list_batches") else []
        if can_inventory:
            batches = raw_batches
        else:
            batches = [{k: v for k, v in b.items() if k != "purchasePrice"} for b in raw_batches]

        if role == "OWNER":
            sales = self.repo.list_sales()
            orders = self.repo.list_orders()
            transactions = self.repo.list_transactions()
            acked = settings_doc.get("acknowledgedAlertIds", [])
            owner_email = owner["email"] if owner else DEFAULT_OWNER_EMAIL
            access_cfg = settings_doc.get("accessConfig", {})
        elif role == "STAFF":
            sales = self.repo.list_sales() if "sales" in perms else []
            orders = self.repo.list_orders() if "orders" in perms else []
            transactions = self.repo.list_transactions() if "transactions" in perms else []
            acked = settings_doc.get("acknowledgedAlertIds", []) if "alerts" in perms else []
            owner_email = ""
            access_cfg = {
                "accessCode": "",
                "requireAccessCode": bool(
                    settings_doc.get("accessConfig", {}).get("requireAccessCode", False)
                ),
                "updatedAt": settings_doc.get("accessConfig", {}).get("updatedAt", ""),
            }
        else:
            user_email = str((user or {}).get("email", "")).lower()
            sales = [
                s
                for s in self.repo.list_sales()
                if str(s.get("customerEmail", "")).lower() == user_email
            ]
            orders = []
            transactions = []
            acked = []
            owner_email = ""
            access_cfg = {
                "accessCode": "",
                "requireAccessCode": bool(
                    settings_doc.get("accessConfig", {}).get("requireAccessCode", False)
                ),
                "updatedAt": settings_doc.get("accessConfig", {}).get("updatedAt", ""),
            }

        return {
            "version": 5,
            "facilities": self.repo.list_facilities(),
            "items": items,
            "batches": batches,
            "transactions": transactions,
            "orders": orders,
            "sales": sales,
            "acknowledgedAlertIds": acked,
            "settings": extract_monitoring_settings(settings_doc),
            "storefrontSettings": settings_doc.get("storefrontSettings", {}),
            "ownerAccount": {
                "email": owner_email,
                "salt": "",
                "passwordHash": "",
            },
            "language": settings_doc.get("language", "en"),
            "isWebsiteClosed": bool(settings_doc.get("isWebsiteClosed", False)),
            "accessConfig": access_cfg,
        }

    def _find_user_by_identifier(self, raw_identifier: str) -> Optional[Dict[str, Any]]:
        ident = clean_str(raw_identifier, 160)
        if not ident:
            return None
        if "@" in ident:
            return self.repo.find_user_by_email(ident.lower())
        if hasattr(self.repo, "find_user_by_phone"):
            return self.repo.find_user_by_phone(ident)
        return None

    def register_user(
        self, payload: Dict[str, Any]
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        name = clean_str(payload.get("name"), 120)
        email = clean_str(payload.get("email"), 160).lower()
        phone = payload.get("phone").strip()[:30] if isinstance(payload.get("phone"), str) else ""
        password = payload.get("password") if isinstance(payload.get("password"), str) else ""

        if len(name) < 2:
            return None, "Please enter your full name.", 400
        if not email or not is_valid_email(email):
            return None, "A valid email address is required.", 400
        if phone and not SAFE_PHONE_RE.match(phone):
            return None, "Please enter a valid phone number.", 400
        if len(password) < 6:
            return None, "Password must be at least 6 characters.", 400
        if self.repo.find_user_by_email(email):
            return None, "An account with this email already exists.", 409
        if len(normalize_phone(phone)) >= 7 and hasattr(self.repo, "find_user_by_phone"):
            if self.repo.find_user_by_phone(phone):
                return None, "An account with this phone number already exists.", 409

        # Security: public registration ALWAYS receives CUSTOMER role (ignores any client-supplied role)
        creds = hash_password(password)
        user_doc = {
            "id": f"usr-{secrets.token_hex(6)}",
            "name": name,
            "email": email,
            "phone": phone,
            "avatarUrl": "",
            "role": "CUSTOMER",
            "permissions": [],
            "isActive": True,
            "salt": creds["salt"],
            "passwordHash": creds["passwordHash"],
            "createdAt": utc_now_iso(),
        }
        created = self.repo.create_user(user_doc)
        token = secrets.token_hex(32)
        self.repo.create_session(token, created["id"], "CUSTOMER", self._expiry())
        return (
            {
                "token": token,
                "redirectTo": get_redirect_for_role("CUSTOMER"),
                "user": sanitize_user(created),
                "state": self.get_client_state(created),
            },
            None,
            201,
        )

    def login_user(
        self, payload: Dict[str, Any]
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        identifier = clean_str(payload.get("identifier") or payload.get("email"), 160)
        password = payload.get("password") if isinstance(payload.get("password"), str) else ""
        if not identifier or not password:
            return None, "Invalid email, phone number, or password.", 401

        user = self._find_user_by_identifier(identifier)
        if not user or not verify_password(
            password, user.get("salt", ""), user.get("passwordHash", "")
        ):
            return None, "Invalid email, phone number, or password.", 401

        if user.get("isActive", True) is False:
            return None, "This account has been deactivated. Contact the store owner.", 403

        role = normalize_role(user.get("role"))
        token = secrets.token_hex(32)
        self.repo.create_session(token, user["id"], role, self._expiry())
        return (
            {
                "token": token,
                "redirectTo": get_redirect_for_role(role),
                "user": sanitize_user(user),
                "state": self.get_client_state(user),
            },
            None,
            200,
        )

    def request_password_reset(self, payload: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        identifier = clean_str(payload.get("identifier") or payload.get("email"), 160)
        if not identifier:
            return None, "Please enter your registered email or phone number.", 400
        user = self._find_user_by_identifier(identifier)
        if user and user.get("isActive", True) is not False and hasattr(self.repo, "save_password_reset"):
            code = f"{secrets.randbelow(900000) + 100000}"
            creds = hash_password(code)
            self.repo.save_password_reset(
                {
                    "userId": user["id"],
                    "role": normalize_role(user.get("role")),
                    "salt": creds["salt"],
                    "codeHash": creds["passwordHash"],
                    "expiresAt": datetime.now(timezone.utc).timestamp() + RESET_TTL_SECONDS,
                    "used": False,
                }
            )
            print(
                f"[MediStock Password Reset] account={user['id']} role={normalize_role(user.get('role'))} code={code} expiresIn=15m"
            )
        return (
            {
                "ok": True,
                "message": (
                    "If an account matches those details, a 6-digit password reset code "
                    "has been generated and logged for local recovery (valid for 15 minutes)."
                ),
            },
            None,
            200,
        )

    def complete_password_reset(
        self, payload: Dict[str, Any]
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        identifier = clean_str(payload.get("identifier") or payload.get("email"), 160)
        code = clean_str(payload.get("code"), 16)
        new_password = payload.get("newPassword") if isinstance(payload.get("newPassword"), str) else ""
        if not identifier or not code:
            return None, "Email/phone and reset code are required.", 400
        if len(new_password) < 6:
            return None, "New password must be at least 6 characters.", 400
        user = self._find_user_by_identifier(identifier)
        if not user or not hasattr(self.repo, "list_password_resets"):
            return None, "Invalid or expired reset code.", 400
        now_ts = datetime.now(timezone.utc).timestamp()
        matched = False
        for rec in self.repo.list_password_resets(user["id"]):
            if float(rec.get("expiresAt", 0)) > now_ts and verify_password(
                code, rec.get("salt", ""), rec.get("codeHash", "")
            ):
                matched = True
                break
        if not matched:
            return None, "Invalid or expired reset code.", 400
        creds = hash_password(new_password)
        self.repo.update_user(
            user["id"], {"salt": creds["salt"], "passwordHash": creds["passwordHash"]}
        )
        if hasattr(self.repo, "delete_password_resets_for_user"):
            self.repo.delete_password_resets_for_user(user["id"])
        if hasattr(self.repo, "delete_sessions_for_user"):
            self.repo.delete_sessions_for_user(user["id"])
        return (
            {"ok": True, "message": "Password updated successfully. You can now sign in."},
            None,
            200,
        )

    def create_staff_account(
        self, payload: Dict[str, Any]
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        name = clean_str(payload.get("name"), 120)
        email = clean_str(payload.get("email"), 160).lower()
        phone = payload.get("phone").strip()[:30] if isinstance(payload.get("phone"), str) else ""
        password = payload.get("password") if isinstance(payload.get("password"), str) else ""
        permissions = sanitize_permissions(payload.get("permissions")) or ["inventory"]
        if len(name) < 2:
            return None, "Staff full name is required.", 400
        if not email or not is_valid_email(email):
            return None, "Valid staff email is required.", 400
        if len(password) < 6:
            return None, "Temporary password must be at least 6 characters.", 400
        if self.repo.find_user_by_email(email):
            return None, "An account with this email already exists.", 409
        creds = hash_password(password)
        staff_doc = {
            "id": f"stf-{secrets.token_hex(6)}",
            "name": name,
            "email": email,
            "phone": phone,
            "avatarUrl": "",
            "role": "STAFF",
            "permissions": permissions,
            "isActive": True,
            "salt": creds["salt"],
            "passwordHash": creds["passwordHash"],
            "createdAt": utc_now_iso(),
        }
        created = self.repo.create_user(staff_doc)
        users = (
            [sanitize_user(u) for u in self.repo.list_users() if normalize_role(u.get("role")) != "OWNER"]
            if hasattr(self.repo, "list_users")
            else []
        )
        return {"user": sanitize_user(created), "users": users}, None, 201

    def update_user_role(
        self, user_id: str, payload: Dict[str, Any]
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        target = self.repo.find_user_by_id(user_id)
        if not target:
            return None, "User account not found.", 404
        if normalize_role(target.get("role")) == "OWNER":
            return None, "Cannot modify the store owner role.", 403
        raw_role = payload.get("role")
        next_role = normalize_role(target.get("role"))
        if raw_role is not None:
            cand = str(raw_role).strip().upper()
            if cand == "OWNER":
                return None, "Cannot grant OWNER role to another account.", 403
            if cand not in ("STAFF", "CUSTOMER"):
                return None, "Role must be STAFF or CUSTOMER.", 400
            next_role = cand
        next_perms = (
            sanitize_permissions(payload["permissions"])
            if next_role == "STAFF" and "permissions" in payload
            else sanitize_permissions(target.get("permissions"))
            if next_role == "STAFF"
            else []
        )
        next_active = (
            bool(payload["isActive"])
            if "isActive" in payload
            else target.get("isActive", True) is not False
        )
        updated = self.repo.update_user(
            user_id,
            {"role": next_role, "permissions": next_perms, "isActive": next_active},
        )
        if not next_active and hasattr(self.repo, "delete_sessions_for_user"):
            self.repo.delete_sessions_for_user(user_id)
        users = (
            [sanitize_user(u) for u in self.repo.list_users() if normalize_role(u.get("role")) != "OWNER"]
            if hasattr(self.repo, "list_users")
            else []
        )
        return {"user": sanitize_user(updated or target), "users": users}, None, 200

    def authenticate_token(self, token: Optional[str]) -> Optional[Dict[str, Any]]:
        if not token:
            return None
        session = self.repo.get_session(token)
        if not session:
            return None
        if datetime.now(timezone.utc).timestamp() > float(session.get("expiresAt", 0)):
            self.repo.delete_session(token)
            return None
        user = self.repo.find_user_by_id(session["userId"])
        if not user or user.get("isActive", True) is False:
            self.repo.delete_session(token)
            return None
        return user

    def place_customer_order(
        self, payload: Dict[str, Any]
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        settings_doc = self.repo.get_settings()
        if settings_doc.get("isWebsiteClosed"):
            return None, "Online orders are currently paused by the owner.", 403

        access_cfg = settings_doc.get("accessConfig", {})
        if access_cfg.get("requireAccessCode"):
            provided = clean_str(payload.get("accessCode"), 64).upper()
            expected = clean_str(access_cfg.get("accessCode"), 64).upper()
            if not provided or not hmac.compare_digest(provided, expected):
                return (
                    None,
                    "Valid website access code is required to place an order.",
                    403,
                )

        raw_cart = payload.get("cart")
        if not isinstance(raw_cart, list) or len(raw_cart) == 0:
            return None, "Your cart is empty.", 400

        customer_name = clean_str(payload.get("customerName"), 120)
        customer_email = clean_str(payload.get("customerEmail"), 160)
        shipping_address = clean_str(payload.get("shippingAddress"), 300)
        if not customer_name or not is_valid_email(customer_email) or not shipping_address:
            return None, "Please provide name, valid email, and delivery address.", 400

        payment = clean_str(payload.get("paymentMethod"), 40)
        if payment not in VALID_PAYMENTS:
            payment = "phonepe"

        rx_auth = clean_str(payload.get("rxAuthorization"), 100)
        notes = clean_str(payload.get("notes"), 300)
        phone = clean_str(payload.get("customerPhone"), 40)

        aggregated: Dict[str, int] = {}
        for entry in raw_cart:
            if not isinstance(entry, dict):
                return None, "Invalid cart item.", 400
            item_id = clean_str(entry.get("itemId"), 80)
            try:
                qty = int(entry.get("quantity", 0))
            except (TypeError, ValueError):
                return None, "Invalid cart item quantity.", 400
            if not item_id or qty <= 0:
                return None, "Invalid cart item quantity.", 400
            aggregated[item_id] = aggregated.get(item_id, 0) + qty

        lines: List[Dict[str, Any]] = []
        subtotal = 0.0
        has_cold = False
        has_controlled = False
        pending_updates: List[Tuple[Dict[str, Any], int]] = []

        for item_id, qty in aggregated.items():
            item = self.repo.get_item(item_id)
            if not item:
                return None, "One of the requested items is no longer available.", 400
            if int(item.get("quantity", 0)) < qty:
                return (
                    None,
                    f"Insufficient stock for {item.get('name')}. Only {item.get('quantity')} available.",
                    409,
                )
            cold = item.get("storage") in ("Cold Chain (2-8°C)", "Frozen (-20°C)")
            has_cold = has_cold or cold
            has_controlled = has_controlled or bool(item.get("isControlled"))
            line_total = round(qty * float(item.get("unitCost", 0)), 2)
            subtotal += line_total
            pending_updates.append((item, qty))
            lines.append(
                {
                    "itemId": item["id"],
                    "itemName": item["name"],
                    "sku": item["sku"],
                    "unit": item["unit"],
                    "quantity": qty,
                    "unitPrice": float(item["unitCost"]),
                    "lineTotal": line_total,
                    "isColdChain": cold,
                    "isControlled": bool(item.get("isControlled")),
                }
            )

        if has_controlled and not rx_auth:
            return (
                None,
                "Controlled substances require a valid Prescription or Clinic License ID.",
                400,
            )

        sf = settings_doc.get("storefrontSettings", {})
        subtotal = round(subtotal, 2)
        tax_amount = round(subtotal * (float(sf.get("taxRatePercent", 5)) / 100.0), 2)
        shipping_fee = (
            0.0
            if subtotal >= float(sf.get("freeShippingThreshold", 1500))
            else float(sf.get("standardShippingFee", 60))
        )
        cold_fee = float(sf.get("coldChainFee", 120)) if has_cold else 0.0
        total_cost = round(subtotal + tax_amount + shipping_fee + cold_fee, 2)

        now = utc_now_iso()
        order_number = f"ORD-{datetime.now(timezone.utc).year}-{secrets.randbelow(900) + 100}"
        sale = {
            "id": f"sale-{secrets.token_hex(6)}",
            "orderNumber": order_number,
            "customerName": customer_name,
            "customerEmail": customer_email,
            "customerPhone": phone,
            "shippingAddress": shipping_address,
            "paymentMethod": payment,
            "rxAuthorization": rx_auth or None,
            "status": "confirmed",
            "lines": lines,
            "subtotal": subtotal,
            "taxAmount": tax_amount,
            "shippingFee": shipping_fee,
            "coldChainFee": cold_fee,
            "totalCost": total_cost,
            "verifiedByOwner": False,
            "createdAt": now,
            "updatedAt": now,
            "notes": notes,
        }

        new_txs: List[Dict[str, Any]] = []
        for item, qty in pending_updates:
            prev_qty = int(item["quantity"])
            next_qty = max(0, prev_qty - qty)
            self.repo.update_item(item["id"], {"quantity": next_qty, "lastUpdated": now})
            tx = self.repo.create_transaction(
                {
                    "id": f"tx-{secrets.token_hex(6)}",
                    "itemId": item["id"],
                    "itemName": item["name"],
                    "sku": item["sku"],
                    "facilityId": item.get("facilityId", "fac-central"),
                    "type": "dispense",
                    "quantityDelta": -qty,
                    "previousQty": prev_qty,
                    "newQty": next_qty,
                    "reference": order_number,
                    "performedBy": f"Customer: {customer_name}",
                    "timestamp": now,
                    "notes": f"Online order ({payment.replace('_', ' ')}).",
                }
            )
            new_txs.append(tx)

        created_sale = self.repo.create_sale(sale)
        return (
            {
                "sale": created_sale,
                "items": self.repo.list_items(),
                "transactions": new_txs,
            },
            None,
            201,
        )

    def adjust_item_stock(
        self,
        item_id: str,
        payload: Dict[str, Any],
        staff_name: str,
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        item = self.repo.get_item(item_id)
        if not item:
            return None, "Item not found.", 404
        try:
            delta = int(payload.get("quantityDelta", 0))
        except (TypeError, ValueError):
            return None, "quantityDelta must be an integer.", 400
        tx_type = clean_str(payload.get("type"), 32) or "adjustment"
        if tx_type not in VALID_TX_TYPES:
            return None, "Invalid transaction type.", 400
        prev_qty = int(item["quantity"])
        next_qty = max(0, prev_qty + delta)
        now = utc_now_iso()
        updated = self.repo.update_item(item_id, {"quantity": next_qty, "lastUpdated": now})
        tx = self.repo.create_transaction(
            {
                "id": f"tx-{secrets.token_hex(6)}",
                "itemId": item_id,
                "itemName": item["name"],
                "sku": item["sku"],
                "facilityId": item.get("facilityId", "fac-central"),
                "type": tx_type,
                "quantityDelta": delta,
                "previousQty": prev_qty,
                "newQty": next_qty,
                "reference": clean_str(payload.get("reference"), 80) or "MANUAL",
                "performedBy": clean_str(payload.get("performedBy"), 120) or staff_name,
                "timestamp": now,
                "notes": clean_str(payload.get("notes"), 300),
            }
        )
        return (
            {
                "item": updated,
                "transaction": tx,
                "state": self.get_client_state(),
            },
            None,
            200,
        )

    def update_sale_status(
        self, sale_id: str, next_status: str, staff_name: str
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        if next_status not in VALID_SALE_STATUSES:
            return None, "Invalid sale status.", 400
        sale = self.repo.get_sale(sale_id)
        if not sale:
            return None, "Customer order not found.", 404
        now = utc_now_iso()
        if next_status == "cancelled" and sale.get("status") != "cancelled":
            for line in sale.get("lines", []):
                item = self.repo.get_item(line.get("itemId", ""))
                if not item:
                    continue
                restore_qty = int(line.get("quantity", 0))
                if restore_qty <= 0:
                    continue
                prev_qty = int(item.get("quantity", 0))
                next_qty = prev_qty + restore_qty
                self.repo.update_item(
                    item["id"], {"quantity": next_qty, "lastUpdated": now}
                )
                self.repo.create_transaction(
                    {
                        "id": f"tx-{secrets.token_hex(6)}",
                        "itemId": item["id"],
                        "itemName": item["name"],
                        "sku": item["sku"],
                        "facilityId": item.get("facilityId", "fac-central"),
                        "type": "adjustment",
                        "quantityDelta": restore_qty,
                        "previousQty": prev_qty,
                        "newQty": next_qty,
                        "reference": sale.get("orderNumber", "CANCEL"),
                        "performedBy": staff_name,
                        "timestamp": now,
                        "notes": f"Stock restored from cancelled order {sale.get('orderNumber', '')}.",
                    }
                )
        updated = self.repo.update_sale(
            sale_id, {"status": next_status, "updatedAt": now}
        )
        return {"sale": updated, "state": self.get_client_state()}, None, 200

    def update_order_status(
        self, order_id: str, next_status: str, staff_name: str
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        if next_status not in VALID_ORDER_STATUSES:
            return None, "Invalid purchase order status.", 400
        order = self.repo.get_order(order_id)
        if not order:
            return None, "Purchase order not found.", 404
        now = utc_now_iso()
        if next_status == "received" and order.get("status") != "received":
            for line in order.get("lines", []):
                item = self.repo.get_item(line.get("itemId", ""))
                if not item:
                    continue
                ordered_qty = int(line.get("quantityOrdered", 0))
                if ordered_qty <= 0:
                    continue
                prev_qty = int(item.get("quantity", 0))
                next_qty = prev_qty + ordered_qty
                self.repo.update_item(
                    item["id"], {"quantity": next_qty, "lastUpdated": now}
                )
                self.repo.create_transaction(
                    {
                        "id": f"tx-{secrets.token_hex(6)}",
                        "itemId": item["id"],
                        "itemName": item["name"],
                        "sku": item["sku"],
                        "facilityId": order.get("facilityId", "fac-central"),
                        "type": "restock",
                        "quantityDelta": ordered_qty,
                        "previousQty": prev_qty,
                        "newQty": next_qty,
                        "reference": order.get("poNumber", "PO"),
                        "performedBy": staff_name,
                        "timestamp": now,
                        "notes": f"Received from {order.get('supplier', 'supplier')}.",
                    }
                )
        updated = self.repo.update_order(
            order_id, {"status": next_status, "updatedAt": now}
        )
        return {"order": updated, "state": self.get_client_state()}, None, 200

    def get_personal_care_stats(self) -> Dict[str, Any]:
        """Compute live Personal Care inventory metrics from existing items store."""
        settings_doc = self.repo.get_settings()
        warn_days = int(settings_doc.get("expiryWarningDays", 90))
        today = datetime.now(timezone.utc).date()

        def days_until(iso_date: str) -> int:
            try:
                parsed = datetime.strptime(str(iso_date)[:10], "%Y-%m-%d").date()
                return (parsed - today).days
            except ValueError:
                return 9999

        items = [
            i for i in self.repo.list_items() if i.get("category") in PERSONAL_CARE_CATEGORIES
        ]
        total_products = 0
        available_products = 0
        low_stock_products = 0
        near_expiry_products = 0
        expired_products = 0
        by_cat: Dict[str, Dict[str, Any]] = {
            cat: {
                "category": cat,
                "total": 0,
                "available": 0,
                "lowStock": 0,
                "nearExpiry": 0,
                "expired": 0,
                "totalValue": 0.0,
            }
            for cat in PERSONAL_CARE_CATEGORIES
        }

        for item in items:
            cat = item["category"]
            qty = int(item.get("quantity", 0))
            reorder = int(item.get("reorderPoint", 0))
            price = float(item.get("sellingPrice") or item.get("unitCost") or 0)
            days = days_until(item.get("expiryDate", ""))
            total_products += 1
            by_cat[cat]["total"] += 1
            by_cat[cat]["totalValue"] = round(by_cat[cat]["totalValue"] + qty * price, 2)
            if qty > 0:
                available_products += 1
                by_cat[cat]["available"] += 1
            if 0 < qty <= reorder:
                low_stock_products += 1
                by_cat[cat]["lowStock"] += 1
            if days < 0:
                expired_products += 1
                by_cat[cat]["expired"] += 1
            elif days <= warn_days:
                near_expiry_products += 1
                by_cat[cat]["nearExpiry"] += 1

        return {
            "totalProducts": total_products,
            "availableProducts": available_products,
            "lowStockProducts": low_stock_products,
            "nearExpiryProducts": near_expiry_products,
            "expiredProducts": expired_products,
            "categoryStats": [by_cat[c] for c in PERSONAL_CARE_CATEGORIES],
        }

    def get_medicine_details(
        self, item_id: str, include_costs: bool = False
    ) -> Optional[Dict[str, Any]]:
        """Fetch a single medicine record with all its batches and related items."""
        item = self.repo.get_item(item_id)
        if not item:
            return None
        raw_batches = (
            self.repo.list_batches(item_id) if hasattr(self.repo, "list_batches") else []
        )
        active_batches = []
        for b in raw_batches:
            if not b.get("isActive", True):
                continue
            entry = dict(b)
            if not include_costs:
                entry.pop("purchasePrice", None)
            active_batches.append(entry)
        active_batches.sort(key=lambda x: str(x.get("expiryDate", "9999-12-31")))
        related = [
            i
            for i in self.repo.list_items()
            if i.get("id") != item_id
            and i.get("category") == item.get("category")
            and i.get("isActive", True)
        ][:4]
        return {
            "item": item,
            "batches": active_batches,
            "reviews": [],
            "related": related,
        }

    def add_item_batch(
        self, item_id: str, payload: Dict[str, Any], staff_name: str
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        item = self.repo.get_item(item_id)
        if not item:
            return None, "Medicine not found.", 404
        batch_number = clean_str(payload.get("batchNumber"), 60).upper()
        expiry_date = clean_str(payload.get("expiryDate"), 20)
        mfg_date = clean_str(payload.get("mfgDate"), 20)
        if not batch_number or not expiry_date:
            return None, "Batch number and expiry date are required.", 400
        if mfg_date and expiry_date < mfg_date:
            return None, "Expiry date must be after manufacturing date.", 400
        qty = int(clamp_number(payload.get("quantity", 0), 0, 0, 1_000_000))
        if qty <= 0:
            return None, "Batch quantity must be greater than zero.", 400
        buy_price = round(
            clamp_number(payload.get("purchasePrice", 0), 0, 0, 1_000_000), 2
        )
        sell_price = round(
            clamp_number(
                payload.get("sellingPrice", item.get("sellingPrice", item.get("unitCost", 0))),
                float(item.get("unitCost", 0)),
                0,
                1_000_000,
            ),
            2,
        )
        batch = {
            "id": clean_str(payload.get("id"), 80) or f"bat-{secrets.token_hex(6)}",
            "itemId": item_id,
            "batchNumber": batch_number,
            "quantity": qty,
            "purchasePrice": buy_price,
            "sellingPrice": sell_price,
            "mfgDate": mfg_date,
            "expiryDate": expiry_date,
            "supplierId": clean_str(payload.get("supplierId"), 120)
            or item.get("supplier", ""),
            "isActive": True,
        }
        created = self.repo.create_batch(batch)
        prev_qty = int(item.get("quantity", 0))
        next_qty = prev_qty + qty
        now = utc_now_iso()
        updates: Dict[str, Any] = {"quantity": next_qty, "lastUpdated": now}
        self.repo.update_item(item_id, updates)
        self.repo.create_transaction(
            {
                "id": f"tx-{secrets.token_hex(6)}",
                "itemId": item_id,
                "itemName": item["name"],
                "sku": item["sku"],
                "facilityId": item.get("facilityId", "fac-central"),
                "type": "restock",
                "quantityDelta": qty,
                "previousQty": prev_qty,
                "newQty": next_qty,
                "reference": f"BATCH-{batch_number}",
                "performedBy": staff_name,
                "timestamp": now,
                "notes": f"Added batch {batch_number} (EXP {expiry_date}).",
            }
        )
        return (
            {
                "batch": created,
                "batches": self.repo.list_batches(item_id),
                "state": self.get_client_state(),
            },
            None,
            201,
        )

    def delete_item_batch(
        self, item_id: str, batch_id: str, staff_name: str
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str], int]:
        item = self.repo.get_item(item_id)
        if not item:
            return None, "Medicine not found.", 404
        removed = self.repo.delete_batch(item_id, batch_id)
        if not removed:
            return None, "Batch not found.", 404
        prev_qty = int(item.get("quantity", 0))
        removed_qty = int(removed.get("quantity", 0))
        next_qty = max(0, prev_qty - removed_qty)
        now = utc_now_iso()
        self.repo.update_item(item_id, {"quantity": next_qty, "lastUpdated": now})
        if removed_qty > 0:
            self.repo.create_transaction(
                {
                    "id": f"tx-{secrets.token_hex(6)}",
                    "itemId": item_id,
                    "itemName": item["name"],
                    "sku": item["sku"],
                    "facilityId": item.get("facilityId", "fac-central"),
                    "type": "adjustment",
                    "quantityDelta": -removed_qty,
                    "previousQty": prev_qty,
                    "newQty": next_qty,
                    "reference": f"DEL-{removed.get('batchNumber', batch_id)}",
                    "performedBy": staff_name,
                    "timestamp": now,
                    "notes": f"Removed batch {removed.get('batchNumber', '')}.",
                }
            )
        return (
            {
                "deleted": True,
                "batches": self.repo.list_batches(item_id),
                "state": self.get_client_state(),
            },
            None,
            200,
        )

    def _expiry(self) -> float:
        return datetime.now(timezone.utc).timestamp() + self.SESSION_TTL_SECONDS
