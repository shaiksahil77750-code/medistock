"""Flask REST API & SPA server for MediStock backed by MongoDB (PyMongo).

Run locally (serves both REST API and built HTML/CSS/JS frontend from dist/):
  1. npm install && npm run build
  2. pip install -r backend/requirements.txt
  3. Set MONGO_URI (default: mongodb://localhost:27017) and MONGO_DB_NAME (default: medistock)
  4. python backend/app.py
"""

from __future__ import annotations

import hmac
import os
import secrets
import sys
from functools import wraps
from pathlib import Path
from typing import Any, Callable, Optional

from dotenv import load_dotenv
from flask import Flask, g, jsonify, request, send_from_directory
from flask_cors import CORS

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
DIST_DIR = ROOT_DIR / "dist"

if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from db import (  # noqa: E402
    MediStockService,
    MongoStore,
    SAFE_PHONE_RE,
    SESSION_COOKIE_NAME,
    VALID_LANGUAGES,
    clamp_number,
    clean_str,
    generate_access_code,
    get_redirect_for_role,
    hash_password,
    is_valid_email,
    load_seed_bundle,
    normalize_role,
    sanitize_image_url,
    sanitize_permissions,
    sanitize_user,
    utc_now_iso,
    validate_item_payload,
    verify_password,
)

load_dotenv(ROOT_DIR / ".env")


def create_app(repo: Optional[Any] = None) -> Flask:
    app = Flask(__name__, static_folder=None)
    app.config["JSON_SORT_KEYS"] = False

    allowed_origins_env = os.environ.get(
        "ALLOWED_ORIGIN", "http://localhost:3000,http://localhost:5173"
    )
    allowed_origins = [o.strip() for o in allowed_origins_env.split(",") if o.strip()]
    CORS(app, origins=allowed_origins, supports_credentials=True)

    if repo is None:
        mongo_uri = os.environ.get("MONGO_URI", "mongodb://localhost:27017")
        db_name = os.environ.get("MONGO_DB_NAME", "medistock")
        repo = MongoStore(mongo_uri=mongo_uri, db_name=db_name)

    service = MediStockService(repo)
    app.config["REPO"] = repo
    app.config["SERVICE"] = service

    # Error handlers (return JSON for API routes)
    @app.errorhandler(400)
    def bad_request(_err: Any):
        return jsonify({"error": "Invalid request payload."}), 400

    @app.errorhandler(404)
    def not_found(_err: Any):
        if request.path.startswith("/api/"):
            return jsonify({"error": "API endpoint not found."}), 404
        if (DIST_DIR / "index.html").is_file():
            return send_from_directory(DIST_DIR, "index.html")
        return jsonify({"error": "Frontend build not found. Run `npm run build`."}), 404

    @app.errorhandler(500)
    def internal_error(_err: Any):
        return jsonify({"error": "Internal server error."}), 500

    def extract_token() -> Optional[str]:
        header = request.headers.get("Authorization", "")
        if header.startswith("Bearer "):
            token = header[7:].strip()
            if token:
                return token
        cookie_token = request.cookies.get(SESSION_COOKIE_NAME, "").strip()
        return cookie_token or None

    def set_session_cookie(response: Any, token: str) -> Any:
        is_secure = request.is_secure or (
            request.headers.get("X-Forwarded-Proto", "").lower() == "https"
        )
        response.set_cookie(
            SESSION_COOKIE_NAME,
            token,
            max_age=MediStockService.SESSION_TTL_SECONDS,
            httponly=True,
            samesite="Lax",
            secure=is_secure,
            path="/",
        )
        return response

    def clear_session_cookie(response: Any) -> Any:
        is_secure = request.is_secure or (
            request.headers.get("X-Forwarded-Proto", "").lower() == "https"
        )
        response.set_cookie(
            SESSION_COOKIE_NAME,
            "",
            max_age=0,
            httponly=True,
            samesite="Lax",
            secure=is_secure,
            path="/",
        )
        return response

    def get_json_body() -> dict[str, Any]:
        body = request.get_json(silent=True)
        return body if isinstance(body, dict) else {}

    def require_auth(fn: Callable[..., Any]):
        @wraps(fn)
        def wrapper(*args: Any, **kwargs: Any):
            user = service.authenticate_token(extract_token())
            if not user:
                return jsonify({"error": "Authentication required."}), 401
            g.current_user = user
            return fn(*args, **kwargs)

        return wrapper

    def require_staff_or_owner(permission: Optional[str] = None):
        def decorator(fn: Callable[..., Any]):
            @wraps(fn)
            @require_auth
            def wrapper(*args: Any, **kwargs: Any):
                role = normalize_role(g.current_user.get("role"))
                if role == "OWNER":
                    return fn(*args, **kwargs)
                if role != "STAFF":
                    return (
                        jsonify({"error": "Access denied. Staff or owner privileges required."}),
                        403,
                    )
                if permission and permission not in sanitize_permissions(
                    g.current_user.get("permissions")
                ):
                    return (
                        jsonify(
                            {
                                "error": f"Access denied. Missing required '{permission}' permission."
                            }
                        ),
                        403,
                    )
                return fn(*args, **kwargs)

            return wrapper

        return decorator

    def require_owner(fn: Callable[..., Any]):
        @wraps(fn)
        @require_auth
        def wrapper(*args: Any, **kwargs: Any):
            if normalize_role(g.current_user.get("role")) != "OWNER":
                return (
                    jsonify({"error": "Access denied. Owner privileges required."}),
                    403,
                )
            return fn(*args, **kwargs)

        return wrapper

    # 1. Health & Public Bootstrap
    @app.get("/api/health")
    def health():
        return jsonify({"status": "ok", "service": "MediStock Flask + MongoDB API"})

    @app.get("/api/bootstrap")
    def bootstrap():
        return jsonify(service.get_public_bootstrap())

    # 2. User Registration, Login, Forgot Password, Session, Logout & Profile
    @app.post("/api/auth/register")
    def register():
        data, err, code = service.register_user(get_json_body())
        if err:
            return jsonify({"error": err}), code
        resp = jsonify(data)
        resp.status_code = code
        return set_session_cookie(resp, data["token"])

    @app.post("/api/auth/login")
    def login():
        data, err, code = service.login_user(get_json_body())
        if err:
            return jsonify({"error": err}), code
        resp = jsonify(data)
        resp.status_code = code
        return set_session_cookie(resp, data["token"])

    @app.get("/api/auth/session")
    def auth_session():
        user = service.authenticate_token(extract_token())
        if not user:
            return jsonify({"authenticated": False})
        role = normalize_role(user.get("role"))
        return jsonify(
            {
                "authenticated": True,
                "redirectTo": get_redirect_for_role(role),
                "user": sanitize_user(user),
                "state": service.get_client_state(user),
            }
        )

    @app.get("/api/auth/state")
    @require_auth
    def auth_state():
        return jsonify({"state": service.get_client_state(g.current_user)})

    @app.post("/api/auth/forgot-password")
    def forgot_password():
        data, err, code = service.request_password_reset(get_json_body())
        if err:
            return jsonify({"error": err}), code
        return jsonify(data), code

    @app.post("/api/auth/reset-password")
    def reset_password():
        data, err, code = service.complete_password_reset(get_json_body())
        if err:
            return jsonify({"error": err}), code
        return jsonify(data), code

    @app.post("/api/auth/logout")
    def logout():
        token = extract_token()
        if token:
            repo.delete_session(token)
        return clear_session_cookie(jsonify({"ok": True}))

    @app.get("/api/auth/me")
    @require_auth
    def me():
        return jsonify({"user": sanitize_user(g.current_user)})

    @app.put("/api/auth/profile")
    @require_auth
    def update_profile():
        body = get_json_body()
        name = clean_str(body.get("name"), 120)
        raw_phone = body.get("phone")
        phone = raw_phone.strip() if isinstance(raw_phone, str) else ""
        if len(name) < 2:
            return jsonify({"error": "Full name must be at least 2 characters."}), 400
        if phone and not SAFE_PHONE_RE.match(phone):
            return jsonify({"error": "Please enter a valid phone number."}), 400

        avatar_url = g.current_user.get("avatarUrl", "") or ""
        if "avatarUrl" in body:
            raw_avatar = body.get("avatarUrl")
            if raw_avatar == "" or raw_avatar is None:
                avatar_url = ""
            else:
                safe_avatar = sanitize_image_url(raw_avatar)
                if not safe_avatar:
                    return (
                        jsonify(
                            {
                                "error": (
                                    "Profile picture must be a valid PNG, JPG, or WebP image "
                                    "(under 900 KB) or HTTPS URL."
                                )
                            }
                        ),
                        400,
                    )
                avatar_url = safe_avatar

        updated = repo.update_user(
            g.current_user["id"],
            {"name": name, "phone": phone, "avatarUrl": avatar_url},
        )
        if normalize_role(g.current_user.get("role")) == "OWNER":
            repo.update_settings({"pharmacistLead": name})

        return jsonify(
            {
                "user": sanitize_user(updated or g.current_user),
                "state": service.get_client_state(updated or g.current_user),
            }
        )

    @app.post("/api/auth/verify")
    @require_auth
    def verify():
        password = get_json_body().get("password", "")
        ok = verify_password(
            password,
            g.current_user.get("salt", ""),
            g.current_user.get("passwordHash", ""),
        )
        if not ok:
            return jsonify({"verified": False, "error": "Incorrect password."}), 403
        return jsonify({"verified": True})

    @app.get("/api/owner/state")
    @require_owner
    def owner_state():
        return jsonify({"state": service.get_client_state(g.current_user)})

    @app.get("/api/staff/state")
    @require_staff_or_owner()
    def staff_state():
        return jsonify({"state": service.get_client_state(g.current_user)})

    # Owner-only Staff & Role Management
    @app.get("/api/users")
    @require_owner
    def list_users():
        users = (
            [
                sanitize_user(u)
                for u in repo.list_users()
                if normalize_role(u.get("role")) != "OWNER"
            ]
            if hasattr(repo, "list_users")
            else []
        )
        return jsonify({"users": users})

    @app.post("/api/staff")
    @require_owner
    def create_staff():
        data, err, code = service.create_staff_account(get_json_body())
        if err:
            return jsonify({"error": err}), code
        return jsonify(data), code

    @app.patch("/api/users/<user_id>/role")
    @require_owner
    def update_user_role(user_id: str):
        data, err, code = service.update_user_role(user_id, get_json_body())
        if err:
            return jsonify({"error": err}), code
        return jsonify(data), code

    @app.post("/api/users/<user_id>/reset-password")
    @require_owner
    def owner_reset_user_password(user_id: str):
        new_pw = get_json_body().get("newPassword", "")
        if not isinstance(new_pw, str) or len(new_pw) < 6:
            return jsonify({"error": "New password must be at least 6 characters."}), 400
        target = repo.find_user_by_id(user_id)
        if not target:
            return jsonify({"error": "User account not found."}), 404
        creds = hash_password(new_pw)
        repo.update_user(user_id, {"salt": creds["salt"], "passwordHash": creds["passwordHash"]})
        if hasattr(repo, "delete_sessions_for_user"):
            repo.delete_sessions_for_user(user_id)
        return jsonify({"ok": True, "message": f"Password updated for {target.get('email', '')}."})

    @app.delete("/api/staff/<user_id>")
    @require_owner
    def delete_staff(user_id: str):
        target = repo.find_user_by_id(user_id)
        if not target or normalize_role(target.get("role")) == "OWNER":
            return jsonify({"error": "User account not found."}), 404
        if hasattr(repo, "delete_user"):
            repo.delete_user(user_id)
        users = (
            [
                sanitize_user(u)
                for u in repo.list_users()
                if normalize_role(u.get("role")) != "OWNER"
            ]
            if hasattr(repo, "list_users")
            else []
        )
        return jsonify({"deleted": True, "users": users})

    # 3. Access Code Check & Management
    @app.post("/api/access/verify")
    def verify_access_code():
        candidate = clean_str(get_json_body().get("code"), 64).upper()
        expected = clean_str(
            repo.get_settings().get("accessConfig", {}).get("accessCode", ""), 64
        ).upper()
        if not candidate or not expected or not hmac.compare_digest(candidate, expected):
            return jsonify({"valid": False, "error": "Invalid access code."}), 403
        return jsonify({"valid": True})

    @app.put("/api/access/regenerate")
    @require_owner
    def regenerate_access_code():
        cfg = {
            **repo.get_settings().get("accessConfig", {}),
            "accessCode": generate_access_code(),
            "updatedAt": utc_now_iso(),
        }
        repo.update_settings({"accessConfig": cfg})
        return jsonify({"accessConfig": cfg, "state": service.get_client_state()})

    @app.put("/api/access/require")
    @require_owner
    def toggle_require_access_code():
        required = bool(get_json_body().get("requireAccessCode", False))
        cfg = {
            **repo.get_settings().get("accessConfig", {}),
            "requireAccessCode": required,
            "updatedAt": utc_now_iso(),
        }
        repo.update_settings({"accessConfig": cfg})
        return jsonify({"accessConfig": cfg, "state": service.get_client_state()})

    # 4. Items CRUD (Create, Read, Update, Delete)
    @app.get("/api/items")
    def list_items():
        category = clean_str(request.args.get("category"), 60)
        items = repo.list_items()
        if category:
            items = [i for i in items if i.get("category") == category]
        return jsonify({"items": items})

    @app.get("/api/personal-care/stats")
    def personal_care_stats():
        return jsonify(service.get_personal_care_stats())

    @app.get("/api/items/<item_id>")
    def get_item(item_id: str):
        item = repo.get_item(item_id)
        if not item:
            return jsonify({"error": "Item not found."}), 404
        batches = repo.list_batches(item_id) if hasattr(repo, "list_batches") else []
        return jsonify({"item": item, "batches": batches})

    @app.get("/api/items/<item_id>/details")
    def get_item_details(item_id: str):
        user = service.authenticate_token(extract_token())
        details = service.get_medicine_details(item_id, include_costs=bool(user))
        if not details:
            return jsonify({"error": "Medicine not found."}), 404
        return jsonify(details)

    @app.post("/api/items/<item_id>/batches")
    @require_staff_or_owner("inventory")
    def add_item_batch(item_id: str):
        result, err, code = service.add_item_batch(
            item_id, get_json_body(), g.current_user.get("name", "Staff")
        )
        if err:
            return jsonify({"error": err}), code
        if result is not None:
            result["state"] = service.get_client_state(g.current_user)
        return jsonify(result), code

    @app.delete("/api/items/<item_id>/batches/<batch_id>")
    @require_staff_or_owner("inventory")
    def delete_item_batch(item_id: str, batch_id: str):
        result, err, code = service.delete_item_batch(
            item_id, batch_id, g.current_user.get("name", "Staff")
        )
        if err:
            return jsonify({"error": err}), code
        if result is not None:
            result["state"] = service.get_client_state(g.current_user)
        return jsonify(result), code

    @app.post("/api/items")
    @require_staff_or_owner("inventory")
    def create_item():
        body = get_json_body()
        data, err = validate_item_payload(body, is_update=False)
        if err or data is None:
            return jsonify({"error": err or "Invalid item."}), 400
        item_id = clean_str(body.get("id"), 80) or f"itm-{secrets.token_hex(6)}"
        if repo.get_item(item_id):
            return jsonify({"error": "An item with this ID already exists."}), 409
        item = {"id": item_id, **data}
        created = repo.create_item(item)
        if created["quantity"] > 0:
            repo.create_transaction(
                {
                    "id": f"tx-{secrets.token_hex(6)}",
                    "itemId": item_id,
                    "itemName": created["name"],
                    "sku": created["sku"],
                    "facilityId": created["facilityId"],
                    "type": "restock",
                    "quantityDelta": created["quantity"],
                    "previousQty": 0,
                    "newQty": created["quantity"],
                    "reference": "INIT-STOCK",
                    "performedBy": g.current_user.get("name", "Staff"),
                    "timestamp": utc_now_iso(),
                    "notes": "Opening balance recorded when supply was added.",
                }
            )
        return jsonify({"item": created, "state": service.get_client_state(g.current_user)}), 201

    @app.put("/api/items/<item_id>")
    @require_staff_or_owner("inventory")
    def update_item(item_id: str):
        data, err = validate_item_payload(get_json_body(), is_update=True)
        if err or data is None:
            return jsonify({"error": err or "Invalid update payload."}), 400
        updated = repo.update_item(item_id, data)
        if not updated:
            return jsonify({"error": "Item not found."}), 404
        return jsonify({"item": updated, "state": service.get_client_state(g.current_user)})

    @app.delete("/api/items/<item_id>")
    @require_staff_or_owner("inventory")
    def delete_item(item_id: str):
        if not repo.delete_item(item_id):
            return jsonify({"error": "Item not found."}), 404
        return jsonify({"deleted": True, "id": item_id, "state": service.get_client_state(g.current_user)})

    @app.patch("/api/items/<item_id>/status")
    @require_staff_or_owner("inventory")
    def set_item_status(item_id: str):
        next_active = bool(get_json_body().get("isActive", True))
        updated = repo.update_item(
            item_id, {"isActive": next_active, "lastUpdated": utc_now_iso()}
        )
        if not updated:
            return jsonify({"error": "Item not found."}), 404
        return jsonify({"item": updated, "state": service.get_client_state(g.current_user)})

    @app.post("/api/items/<item_id>/adjust")
    @require_staff_or_owner("inventory")
    def adjust_item(item_id: str):
        result, err, code = service.adjust_item_stock(
            item_id, get_json_body(), g.current_user.get("name", "Staff")
        )
        if err:
            return jsonify({"error": err}), code
        if result is not None:
            result["state"] = service.get_client_state(g.current_user)
        return jsonify(result), code

    # 5. Customer Orders & Tracking
    @app.post("/api/orders")
    def place_order():
        result, err, code = service.place_customer_order(get_json_body())
        if err:
            return jsonify({"error": err}), code
        return jsonify(result), code

    @app.post("/api/orders/track")
    def track_order():
        query = clean_str(get_json_body().get("query"), 160)
        if not query:
            return jsonify({"error": "Order number or email is required."}), 400
        sale = repo.find_sale_for_tracking(query)
        if not sale:
            return jsonify({"error": "No matching order found."}), 404
        return jsonify({"sale": sale})

    @app.get("/api/sales")
    @require_staff_or_owner("sales")
    def list_sales():
        return jsonify({"sales": repo.list_sales()})

    @app.patch("/api/sales/<sale_id>/status")
    @require_staff_or_owner("sales")
    def update_sale_status(sale_id: str):
        next_status = clean_str(get_json_body().get("status"), 30)
        result, err, code = service.update_sale_status(
            sale_id, next_status, g.current_user.get("name", "Staff")
        )
        if err:
            return jsonify({"error": err}), code
        if result is not None:
            result["state"] = service.get_client_state(g.current_user)
        return jsonify(result), code

    @app.post("/api/sales/<sale_id>/verify")
    @require_owner
    def verify_sale(sale_id: str):
        password = get_json_body().get("password", "")
        if not verify_password(
            password,
            g.current_user.get("salt", ""),
            g.current_user.get("passwordHash", ""),
        ):
            return jsonify({"error": "Incorrect owner password."}), 403
        sale = repo.get_sale(sale_id)
        if not sale:
            return jsonify({"error": "Order not found."}), 404
        updated = repo.update_sale(
            sale_id,
            {
                "verifiedByOwner": True,
                "verifiedAt": utc_now_iso(),
                "verifiedBy": g.current_user.get("name", "Owner"),
                "updatedAt": utc_now_iso(),
            },
        )
        return jsonify({"sale": updated, "state": service.get_client_state()})

    # 6. Purchase Orders
    @app.get("/api/orders/purchase")
    @require_staff_or_owner("orders")
    def list_purchase_orders():
        return jsonify({"orders": repo.list_orders()})

    @app.post("/api/orders/purchase")
    @require_staff_or_owner("orders")
    def create_purchase_order():
        body = get_json_body()
        po_number = clean_str(body.get("poNumber"), 60)
        lines = body.get("lines")
        if not po_number or not isinstance(lines, list) or len(lines) == 0:
            return jsonify({"error": "poNumber and at least one line item are required."}), 400
        now = utc_now_iso()
        order = {
            "id": clean_str(body.get("id"), 80) or f"po-{secrets.token_hex(6)}",
            "poNumber": po_number,
            "supplier": clean_str(body.get("supplier"), 120),
            "facilityId": clean_str(body.get("facilityId"), 80) or "fac-central",
            "status": clean_str(body.get("status"), 30) or "submitted",
            "lines": lines,
            "totalCost": round(clamp_number(body.get("totalCost", 0), 0, 0, 10_000_000), 2),
            "expectedDate": clean_str(body.get("expectedDate"), 20) or now[:10],
            "createdAt": clean_str(body.get("createdAt"), 40) or now,
            "updatedAt": now,
            "notes": clean_str(body.get("notes"), 300),
        }
        created = repo.create_order(order)
        return jsonify({"order": created, "state": service.get_client_state(g.current_user)}), 201

    @app.patch("/api/orders/purchase/<order_id>")
    @require_staff_or_owner("orders")
    def update_purchase_order(order_id: str):
        next_status = clean_str(get_json_body().get("status"), 30)
        result, err, code = service.update_order_status(
            order_id, next_status, g.current_user.get("name", "Staff")
        )
        if err:
            return jsonify({"error": err}), code
        if result is not None:
            result["state"] = service.get_client_state(g.current_user)
        return jsonify(result), code

    # 7. Alerts & Stock Ledger
    @app.post("/api/alerts/acknowledge")
    @require_staff_or_owner("alerts")
    def acknowledge_alerts():
        raw_ids = get_json_body().get("alertIds", [])
        ids = [x for x in raw_ids if isinstance(x, str)] if isinstance(raw_ids, list) else []
        existing = repo.get_settings().get("acknowledgedAlertIds", [])
        merged = list(dict.fromkeys([*existing, *ids]))
        repo.update_settings({"acknowledgedAlertIds": merged})
        return jsonify({"state": service.get_client_state(g.current_user)})

    @app.post("/api/alerts/restore")
    @require_staff_or_owner("alerts")
    def restore_alert():
        alert_id = clean_str(get_json_body().get("alertId"), 200)
        existing = repo.get_settings().get("acknowledgedAlertIds", [])
        next_ids = [aid for aid in existing if aid != alert_id]
        repo.update_settings({"acknowledgedAlertIds": next_ids})
        return jsonify({"state": service.get_client_state(g.current_user)})

    @app.get("/api/transactions")
    @require_staff_or_owner("transactions")
    def list_transactions():
        return jsonify({"transactions": repo.list_transactions()})

    # 8. Facilities (Owner Only)
    @app.get("/api/facilities")
    def list_facilities():
        return jsonify({"facilities": repo.list_facilities()})

    @app.post("/api/facilities")
    @require_owner
    def create_facility():
        body = get_json_body()
        name = clean_str(body.get("name"), 140)
        code = clean_str(body.get("code"), 20).upper()
        if not name or not code:
            return jsonify({"error": "Facility name and code are required."}), 400
        fac = {
            "id": clean_str(body.get("id"), 80) or f"fac-{secrets.token_hex(6)}",
            "name": name,
            "code": code,
            "departmentType": clean_str(body.get("departmentType"), 80) or "Clinic",
            "address": clean_str(body.get("address"), 200) or "Main Campus",
            "manager": clean_str(body.get("manager"), 120) or g.current_user.get("name", ""),
            "coldUnits": int(clamp_number(body.get("coldUnits", 2), 2, 0, 50)),
        }
        created = repo.create_facility(fac)
        return jsonify({"facility": created, "state": service.get_client_state(g.current_user)}), 201

    @app.delete("/api/facilities/<fac_id>")
    @require_owner
    def delete_facility(fac_id: str):
        if any(i.get("facilityId") == fac_id for i in repo.list_items()):
            return jsonify({"error": "Cannot remove a facility that holds inventory."}), 409
        if len(repo.list_facilities()) <= 1:
            return jsonify({"error": "At least one facility is required."}), 400
        if not repo.delete_facility(fac_id):
            return jsonify({"error": "Facility not found."}), 404
        return jsonify({"deleted": True, "state": service.get_client_state(g.current_user)})

    # 9. Settings, Pricing, Language, Website Status & Owner Account (Owner Only)
    @app.put("/api/settings")
    @require_owner
    def update_settings():
        body = get_json_body()
        current = repo.get_settings()
        updates = {
            "organizationName": clean_str(body.get("organizationName"), 140)
            or current.get("organizationName"),
            "pharmacistLead": clean_str(body.get("pharmacistLead"), 120)
            or current.get("pharmacistLead"),
            "expiryUrgentDays": int(
                clamp_number(
                    body.get("expiryUrgentDays", current.get("expiryUrgentDays", 30)),
                    30,
                    1,
                    180,
                )
            ),
            "expiryWarningDays": int(
                clamp_number(
                    body.get("expiryWarningDays", current.get("expiryWarningDays", 90)),
                    90,
                    2,
                    365,
                )
            ),
            "defaultLeadTimeDays": int(
                clamp_number(
                    body.get("defaultLeadTimeDays", current.get("defaultLeadTimeDays", 5)),
                    5,
                    1,
                    60,
                )
            ),
            "safetyStockMultiplier": clamp_number(
                body.get(
                    "safetyStockMultiplier", current.get("safetyStockMultiplier", 1.25)
                ),
                1.25,
                1,
                3,
            ),
            "autoFlagControlled": bool(
                body.get("autoFlagControlled", current.get("autoFlagControlled", True))
            ),
            "currencySymbol": clean_str(body.get("currencySymbol"), 6)
            or current.get("currencySymbol", "₹"),
        }
        repo.update_settings(updates)
        return jsonify({"state": service.get_client_state()})

    @app.put("/api/storefront-settings")
    @require_owner
    def update_storefront_settings():
        body = get_json_body()
        current = repo.get_settings().get("storefrontSettings", {})
        sf = {
            "taxRatePercent": clamp_number(
                body.get("taxRatePercent", current.get("taxRatePercent", 5)), 5, 0, 30
            ),
            "standardShippingFee": clamp_number(
                body.get("standardShippingFee", current.get("standardShippingFee", 60)),
                60,
                0,
                10_000,
            ),
            "freeShippingThreshold": clamp_number(
                body.get(
                    "freeShippingThreshold", current.get("freeShippingThreshold", 1500)
                ),
                1500,
                0,
                1_000_000,
            ),
            "coldChainFee": clamp_number(
                body.get("coldChainFee", current.get("coldChainFee", 120)), 120, 0, 10_000
            ),
        }
        repo.update_settings({"storefrontSettings": sf})
        return jsonify({"state": service.get_client_state()})

    @app.put("/api/language")
    @require_owner
    def update_language():
        lang = clean_str(get_json_body().get("language"), 10)
        if lang not in VALID_LANGUAGES:
            return jsonify({"error": "Unsupported language."}), 400
        repo.update_settings({"language": lang})
        return jsonify({"state": service.get_client_state()})

    @app.put("/api/website/status")
    @require_owner
    def set_website_status():
        body = get_json_body()
        password = body.get("password", "")
        if not verify_password(
            password,
            g.current_user.get("salt", ""),
            g.current_user.get("passwordHash", ""),
        ):
            return jsonify({"error": "Incorrect owner password."}), 403
        closed = bool(body.get("isWebsiteClosed", False))
        repo.update_settings({"isWebsiteClosed": closed})
        return jsonify({"state": service.get_client_state()})

    @app.put("/api/owner/account")
    @require_owner
    def update_owner_account():
        body = get_json_body()
        email = clean_str(body.get("email"), 160).lower()
        new_pass = body.get("newPassword") if isinstance(body.get("newPassword"), str) else ""
        if not email or not is_valid_email(email):
            return jsonify({"error": "Valid owner email is required."}), 400
        updates: dict[str, Any] = {"email": email}
        if new_pass:
            if len(new_pass) < 6:
                return jsonify({"error": "New password must be at least 6 characters."}), 400
            creds = hash_password(new_pass)
            updates["salt"] = creds["salt"]
            updates["passwordHash"] = creds["passwordHash"]
        updated = repo.update_user(g.current_user["id"], updates)
        return jsonify(
            {
                "user": sanitize_user(updated or g.current_user),
                "state": service.get_client_state(),
            }
        )

    # 10. Backup Import & Reset (Owner Only)
    @app.post("/api/backup/import")
    @require_owner
    def import_backup():
        body = get_json_body()
        if not all(
            isinstance(body.get(k), list)
            for k in ("items", "facilities", "transactions", "orders")
        ):
            return jsonify({"error": "Invalid backup file structure."}), 400
        repo.replace_state_data(body)
        return jsonify({"state": service.get_client_state()})

    @app.post("/api/backup/reset")
    @require_owner
    def reset_sample_data():
        repo.replace_state_data(load_seed_bundle())
        return jsonify({"state": service.get_client_state()})

    # 11. Serve Built HTML / CSS / JavaScript Frontend (from dist/)
    @app.get("/")
    def serve_root():
        if (DIST_DIR / "index.html").is_file():
            return send_from_directory(DIST_DIR, "index.html")
        return (
            jsonify(
                {
                    "status": "ok",
                    "message": "MediStock API is running. Run `npm run build` to serve the web UI.",
                }
            ),
            200,
        )

    @app.get("/<path:asset_path>")
    def serve_spa(asset_path: str):
        if asset_path.startswith("api/"):
            return jsonify({"error": "API endpoint not found."}), 404
        if not DIST_DIR.is_dir():
            return jsonify({"error": "Frontend build not found. Run `npm run build`."}), 404
        dist_root = DIST_DIR.resolve()
        candidate = (DIST_DIR / asset_path).resolve()
        if candidate.is_file() and str(candidate).startswith(str(dist_root) + os.sep):
            return send_from_directory(DIST_DIR, asset_path)
        if (DIST_DIR / "index.html").is_file():
            return send_from_directory(DIST_DIR, "index.html")
        return jsonify({"error": "Not found."}), 404

    return app


if __name__ == "__main__":
    flask_app = create_app()
    port = int(os.environ.get("FLASK_PORT", "5000"))
    print(f"MediStock Flask + MongoDB server listening on http://localhost:{port}")
    flask_app.run(host="0.0.0.0", port=port, debug=False)
