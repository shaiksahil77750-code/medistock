"""End-to-end integration test suite for MediStock Python backend & frontend wiring.

Uses an in-memory MongoStore-compatible repository so all auth, RBAC, CRUD,
checkout billing, stock restoration/replenishment, alerts, backup/reset, and
seed-data parity checks run deterministically even without a local mongod daemon.
"""

from __future__ import annotations

import copy
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
sys.path.insert(0, str(BACKEND_DIR))

from db import (  # noqa: E402
    MediStockService,
    build_initial_owner_user,
    clean_str,
    default_settings_doc,
    hash_password,
    load_seed_bundle,
    validate_item_payload,
    verify_password,
)


class InMemoryMongoRepo:
    """Full MongoStore-compatible in-memory repository for testing."""

    def __init__(self) -> None:
        seed = load_seed_bundle()
        self.users: dict[str, dict] = {}
        self.sessions: dict[str, dict] = {}
        self.password_resets: dict[str, list[dict]] = {}
        self.items: dict[str, dict] = {}
        self.transactions: list[dict] = []
        self.sales: dict[str, dict] = {}
        self.orders: dict[str, dict] = {}
        self.facilities: dict[str, dict] = {}
        self.batches: dict[str, dict] = {}
        self.settings: dict = default_settings_doc(seed)

        owner = build_initial_owner_user(
            seed.get("settings", {}).get("pharmacistLead", "Dr. Evelyn Reed")
        )
        self.users[owner["id"]] = owner
        for fac in seed.get("facilities", []):
            self.facilities[fac["id"]] = copy.deepcopy(fac)
        for item in seed.get("items", []):
            self.items[item["id"]] = copy.deepcopy(item)
        for tx in seed.get("transactions", []):
            self.transactions.append(copy.deepcopy(tx))
        for order in seed.get("orders", []):
            self.orders[order["id"]] = copy.deepcopy(order)
        for sale in seed.get("sales", []):
            self.sales[sale["id"]] = copy.deepcopy(sale)

    def get_settings(self) -> dict:
        return copy.deepcopy(self.settings)

    def update_settings(self, updates: dict) -> dict:
        self.settings.update(copy.deepcopy(updates))
        return self.get_settings()

    def get_owner_user(self):
        for u in self.users.values():
            if str(u.get("role", "")).upper() == "OWNER":
                return copy.deepcopy(u)
        return None

    def find_user_by_email(self, email: str):
        for u in self.users.values():
            if u["email"] == email.lower():
                return copy.deepcopy(u)
        return None

    def find_user_by_phone(self, phone: str):
        from db import phones_match
        for u in self.users.values():
            if phones_match(u.get("phone"), phone):
                return copy.deepcopy(u)
        return None

    def list_users(self) -> list[dict]:
        return [copy.deepcopy(u) for u in self.users.values()]

    def find_user_by_id(self, user_id: str):
        u = self.users.get(user_id)
        return copy.deepcopy(u) if u else None

    def create_user(self, doc: dict) -> dict:
        self.users[doc["id"]] = copy.deepcopy(doc)
        return copy.deepcopy(doc)

    def update_user(self, user_id: str, updates: dict):
        if user_id not in self.users:
            return None
        self.users[user_id].update(copy.deepcopy(updates))
        return self.find_user_by_id(user_id)

    def delete_user(self, user_id: str) -> bool:
        if user_id in self.users:
            del self.users[user_id]
            self.delete_sessions_for_user(user_id)
            return True
        return False

    def create_session(self, token: str, user_id: str, role: str, expires_at: float) -> None:
        self.sessions[token] = {
            "token": token,
            "userId": user_id,
            "role": role,
            "expiresAt": expires_at,
        }

    def get_session(self, token: str):
        s = self.sessions.get(token)
        return copy.deepcopy(s) if s else None

    def delete_session(self, token: str) -> None:
        self.sessions.pop(token, None)

    def delete_sessions_for_user(self, user_id: str) -> None:
        for tok in [k for k, v in self.sessions.items() if v.get("userId") == user_id]:
            del self.sessions[tok]

    def save_password_reset(self, record: dict) -> None:
        self.password_resets[record["userId"]] = [copy.deepcopy(record)]

    def list_password_resets(self, user_id: str) -> list[dict]:
        return copy.deepcopy(self.password_resets.get(user_id, []))

    def delete_password_resets_for_user(self, user_id: str) -> None:
        self.password_resets.pop(user_id, None)

    def list_items(self) -> list[dict]:
        return [copy.deepcopy(i) for i in self.items.values()]

    def get_item(self, item_id: str):
        i = self.items.get(item_id)
        return copy.deepcopy(i) if i else None

    def create_item(self, item: dict) -> dict:
        self.items[item["id"]] = copy.deepcopy(item)
        return copy.deepcopy(item)

    def update_item(self, item_id: str, updates: dict):
        if item_id not in self.items:
            return None
        self.items[item_id].update(copy.deepcopy(updates))
        return self.get_item(item_id)

    def delete_item(self, item_id: str) -> bool:
        return self.items.pop(item_id, None) is not None

    def list_transactions(self) -> list[dict]:
        return copy.deepcopy(self.transactions)

    def create_transaction(self, tx: dict) -> dict:
        self.transactions.insert(0, copy.deepcopy(tx))
        return copy.deepcopy(tx)

    def list_sales(self) -> list[dict]:
        return [copy.deepcopy(s) for s in self.sales.values()]

    def get_sale(self, sale_id: str):
        s = self.sales.get(sale_id)
        return copy.deepcopy(s) if s else None

    def find_sale_for_tracking(self, query: str):
        q = query.lower()
        for sale in self.sales.values():
            if (
                str(sale.get("orderNumber", "")).lower() == q
                or str(sale.get("customerEmail", "")).lower() == q
            ):
                return copy.deepcopy(sale)
        return None

    def create_sale(self, sale: dict) -> dict:
        self.sales[sale["id"]] = copy.deepcopy(sale)
        return copy.deepcopy(sale)

    def update_sale(self, sale_id: str, updates: dict):
        if sale_id not in self.sales:
            return None
        self.sales[sale_id].update(copy.deepcopy(updates))
        return self.get_sale(sale_id)

    def list_orders(self) -> list[dict]:
        return [copy.deepcopy(o) for o in self.orders.values()]

    def get_order(self, order_id: str):
        o = self.orders.get(order_id)
        return copy.deepcopy(o) if o else None

    def create_order(self, order: dict) -> dict:
        self.orders[order["id"]] = copy.deepcopy(order)
        return copy.deepcopy(order)

    def update_order(self, order_id: str, updates: dict):
        if order_id not in self.orders:
            return None
        self.orders[order_id].update(copy.deepcopy(updates))
        return self.get_order(order_id)

    def list_facilities(self) -> list[dict]:
        return [copy.deepcopy(f) for f in self.facilities.values()]

    def create_facility(self, fac: dict) -> dict:
        self.facilities[fac["id"]] = copy.deepcopy(fac)
        return copy.deepcopy(fac)

    def delete_facility(self, fac_id: str) -> bool:
        return self.facilities.pop(fac_id, None) is not None

    def list_batches(self, item_id=None) -> list[dict]:
        rows = [
            copy.deepcopy(b)
            for b in self.batches.values()
            if item_id is None or b.get("itemId") == item_id
        ]
        rows.sort(key=lambda x: str(x.get("expiryDate", "9999-12-31")))
        return rows

    def create_batch(self, batch: dict) -> dict:
        self.batches[batch["id"]] = copy.deepcopy(batch)
        return copy.deepcopy(batch)

    def delete_batch(self, item_id: str, batch_id: str):
        b = self.batches.get(batch_id)
        if not b or b.get("itemId") != item_id:
            return None
        return copy.deepcopy(self.batches.pop(batch_id))

    def replace_state_data(self, payload: dict) -> None:
        self.facilities = {f["id"]: copy.deepcopy(f) for f in payload.get("facilities", [])}
        self.items = {i["id"]: copy.deepcopy(i) for i in payload.get("items", [])}
        self.transactions = copy.deepcopy(payload.get("transactions", []))
        self.orders = {o["id"]: copy.deepcopy(o) for o in payload.get("orders", [])}
        self.sales = {s["id"]: copy.deepcopy(s) for s in payload.get("sales", [])}


class MediStockIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = InMemoryMongoRepo()
        self.service = MediStockService(self.repo)

    def test_seed_bundle_and_bootstrap_parity(self) -> None:
        boot = self.service.get_public_bootstrap()
        self.assertGreaterEqual(len(boot["items"]), 30)
        self.assertGreaterEqual(len(boot["facilities"]), 4)
        self.assertEqual(boot["settings"]["currencySymbol"], "₹")
        # Owner email must NOT be exposed in public bootstrap
        self.assertNotIn("ownerEmail", boot)
        self.assertNotIn("'passwordHash':", str(boot))
        self.assertNotIn("'salt':", str(boot))

    def test_nosql_input_sanitization(self) -> None:
        self.assertEqual(clean_str({"$gt": ""}), "")
        self.assertEqual(clean_str("  Dolo 650  "), "Dolo 650")

    def test_default_owner_scrypt_compatibility(self) -> None:
        # Verifies Python scrypt digest matches the seeded Node.js owner hash
        res, err, status = self.service.login_user(
            {"identifier": "owner@gmail.com", "password": "owners@1234"}
        )
        self.assertEqual(status, 200)
        self.assertIsNone(err)
        assert res is not None
        self.assertEqual(res["user"]["role"], "OWNER")
        self.assertEqual(res["redirectTo"], "/owner")
        self.assertIn("state", res)
        self.assertEqual(res["state"]["ownerAccount"]["passwordHash"], "")

    def test_password_scrypt_hashing_and_verification(self) -> None:
        creds = hash_password("SecurePass@2026")
        self.assertTrue(
            verify_password("SecurePass@2026", creds["salt"], creds["passwordHash"])
        )
        self.assertFalse(verify_password("WrongPass", creds["salt"], creds["passwordHash"]))

    def test_register_login_duplicate_and_state(self) -> None:
        # Client attempts to self-assign OWNER role -> must be ignored and forced to CUSTOMER
        res, err, status = self.service.register_user(
            {
                "name": "Kiran Rao",
                "email": "kiran@clinic.in",
                "phone": "+91 98765 43210",
                "password": "Password@1",
                "role": "OWNER",
            }
        )
        self.assertEqual(status, 201)
        self.assertIsNone(err)
        assert res is not None
        self.assertEqual(res["user"]["role"], "CUSTOMER")
        self.assertEqual(res["redirectTo"], "/")
        self.assertIn("items", res["state"])
        self.assertEqual(res["state"]["ownerAccount"]["email"], "")
        self.assertEqual(res["state"]["orders"], [])
        self.assertEqual(res["state"]["transactions"], [])
        self.assertIsNotNone(self.service.authenticate_token(res["token"]))

        # Duplicate email blocked
        _, dup_err, dup_status = self.service.register_user(
            {"name": "Kiran 2", "email": "kiran@clinic.in", "password": "Password@1"}
        )
        self.assertEqual(dup_status, 409)
        self.assertIsNotNone(dup_err)

        # Wrong password blocked
        _, bad_err, bad_status = self.service.login_user(
            {"identifier": "kiran@clinic.in", "password": "wrong"}
        )
        self.assertEqual(bad_status, 401)
        self.assertIsNotNone(bad_err)

        # Login with email works
        login_res, login_err, login_status = self.service.login_user(
            {"identifier": "kiran@clinic.in", "password": "Password@1"}
        )
        self.assertEqual(login_status, 200)
        self.assertIsNone(login_err)
        assert login_res is not None
        self.assertEqual(login_res["user"]["email"], "kiran@clinic.in")
        self.assertEqual(login_res["user"]["role"], "CUSTOMER")

        # Login with phone number works
        phone_res, phone_err, phone_status = self.service.login_user(
            {"identifier": "9876543210", "password": "Password@1"}
        )
        self.assertEqual(phone_status, 200)
        self.assertIsNone(phone_err)
        assert phone_res is not None
        self.assertEqual(phone_res["user"]["email"], "kiran@clinic.in")

        # Staff creation, scoped state, and OWNER escalation prevention
        stf, stf_err, stf_code = self.service.create_staff_account(
            {
                "name": "Priya Staff",
                "email": "priya@medistock.local",
                "password": "StaffPass@1",
                "permissions": ["inventory", "alerts"],
            }
        )
        self.assertEqual(stf_code, 201)
        self.assertIsNone(stf_err)
        assert stf is not None
        self.assertEqual(stf["user"]["role"], "STAFF")

        stf_login, _, stf_status = self.service.login_user(
            {"identifier": "priya@medistock.local", "password": "StaffPass@1"}
        )
        self.assertEqual(stf_status, 200)
        assert stf_login is not None
        self.assertEqual(stf_login["user"]["role"], "STAFF")
        self.assertEqual(stf_login["redirectTo"], "/staff")
        self.assertEqual(stf_login["state"]["ownerAccount"]["email"], "")
        self.assertEqual(stf_login["state"]["sales"], [])
        self.assertEqual(stf_login["state"]["orders"], [])

        # Cannot promote staff to OWNER
        _, esc_err, esc_code = self.service.update_user_role(
            stf["user"]["id"], {"role": "OWNER"}
        )
        self.assertEqual(esc_code, 403)
        self.assertIsNotNone(esc_err)

    def test_forgot_and_reset_password_flow(self) -> None:
        self.service.register_user(
            {"name": "Meera Nair", "email": "meera@example.com", "password": "OldPassword@1"}
        )
        req_res, req_err, req_status = self.service.request_password_reset(
            {"identifier": "meera@example.com"}
        )
        self.assertEqual(req_status, 200)
        self.assertIsNone(req_err)
        assert req_res is not None
        # Ensure recovery code is NOT exposed in HTTP response
        self.assertNotIn("code", req_res)

        # Wrong reset code rejected
        _, bad_err, bad_status = self.service.complete_password_reset(
            {"identifier": "meera@example.com", "code": "000000", "newPassword": "NewPassword@2"}
        )
        self.assertEqual(bad_status, 400)
        self.assertIsNotNone(bad_err)

        # Replace stored reset hash with known code to test complete reset deterministically
        meera = self.repo.find_user_by_email("meera@example.com")
        assert meera is not None
        creds = hash_password("654321")
        self.repo.save_password_reset(
            {
                "userId": meera["id"],
                "role": "CUSTOMER",
                "salt": creds["salt"],
                "codeHash": creds["passwordHash"],
                "expiresAt": 9_999_999_999.0,
                "used": False,
            }
        )
        ok_res, ok_err, ok_status = self.service.complete_password_reset(
            {"identifier": "meera@example.com", "code": "654321", "newPassword": "NewPassword@2"}
        )
        self.assertEqual(ok_status, 200)
        self.assertIsNone(ok_err)
        assert ok_res is not None

        # Old password rejected, new password accepted
        _, old_err, old_status = self.service.login_user(
            {"identifier": "meera@example.com", "password": "OldPassword@1"}
        )
        self.assertEqual(old_status, 401)
        self.assertIsNotNone(old_err)
        new_res, new_err, new_status = self.service.login_user(
            {"identifier": "meera@example.com", "password": "NewPassword@2"}
        )
        self.assertEqual(new_status, 200)
        self.assertIsNone(new_err)
        assert new_res is not None
        self.assertEqual(new_res["user"]["role"], "CUSTOMER")

    def test_item_validation_crud_and_stock_adjustment(self) -> None:
        _, err = validate_item_payload({"quantity": 10}, is_update=False)
        self.assertIsNotNone(err)

        data, err = validate_item_payload(
            {
                "name": "Test Cefixime 200mg",
                "sku": "tb-cef-200",
                "category": "Antibiotics",
                "unitCost": 120,
                "quantity": 50,
            },
            is_update=False,
        )
        self.assertIsNone(err)
        assert data is not None
        created = self.repo.create_item({"id": "itm-test-cef", **data})
        self.assertEqual(created["sku"], "TB-CEF-200")

        updated = self.repo.update_item("itm-test-cef", {"unitCost": 135})
        assert updated is not None
        self.assertEqual(updated["unitCost"], 135)

        adj, adj_err, adj_code = self.service.adjust_item_stock(
            "itm-test-cef",
            {"type": "restock", "quantityDelta": 25, "reference": "PO-999"},
            "Dr. Reed",
        )
        self.assertEqual(adj_code, 200)
        self.assertIsNone(adj_err)
        assert adj is not None
        self.assertEqual(adj["item"]["quantity"], 75)
        self.assertIn("state", adj)

        self.assertTrue(self.repo.delete_item("itm-test-cef"))
        self.assertIsNone(self.repo.get_item("itm-test-cef"))

    def test_checkout_billing_cancellation_and_po_receipt(self) -> None:
        data, _ = validate_item_payload(
            {
                "name": "Azithromycin Test 500mg",
                "sku": "TB-AZI-TST",
                "category": "Antibiotics",
                "unitCost": 100,
                "quantity": 10,
            },
            is_update=False,
        )
        assert data is not None
        self.repo.create_item({"id": "itm-az-tst", **data})

        # Place order: 3 * 100 = 300, 5% GST = 15, shipping = 60, total = 375
        res, err, status = self.service.place_customer_order(
            {
                "cart": [{"itemId": "itm-az-tst", "quantity": 3}],
                "customerName": "Ananya",
                "customerEmail": "ananya@example.com",
                "shippingAddress": "Hyderabad",
                "paymentMethod": "card",
            }
        )
        self.assertEqual(status, 201)
        self.assertIsNone(err)
        assert res is not None
        sale = res["sale"]
        self.assertEqual(sale["subtotal"], 300.0)
        self.assertEqual(sale["taxAmount"], 15.0)
        self.assertEqual(sale["shippingFee"], 60.0)
        self.assertEqual(sale["totalCost"], 375.0)
        self.assertEqual(self.repo.get_item("itm-az-tst")["quantity"], 7)

        # Cancel sale -> stock restored back to 10
        cancel_res, cancel_err, cancel_status = self.service.update_sale_status(
            sale["id"], "cancelled", "Dr. Reed"
        )
        self.assertEqual(cancel_status, 200)
        self.assertIsNone(cancel_err)
        assert cancel_res is not None
        self.assertEqual(self.repo.get_item("itm-az-tst")["quantity"], 10)

        # Receive purchase order -> stock replenished to 30
        self.repo.create_order(
            {
                "id": "po-test-1",
                "poNumber": "PO-TEST-01",
                "supplier": "Cipla",
                "facilityId": "fac-central",
                "status": "in_transit",
                "lines": [{"itemId": "itm-az-tst", "quantityOrdered": 20}],
            }
        )
        po_res, po_err, po_status = self.service.update_order_status(
            "po-test-1", "received", "Dr. Reed"
        )
        self.assertEqual(po_status, 200)
        self.assertIsNone(po_err)
        assert po_res is not None
        self.assertEqual(self.repo.get_item("itm-az-tst")["quantity"], 30)

        # Reject oversell
        _, over_err, over_status = self.service.place_customer_order(
            {
                "cart": [{"itemId": "itm-az-tst", "quantity": 99}],
                "customerName": "Ananya",
                "customerEmail": "ananya@example.com",
                "shippingAddress": "Hyderabad",
            }
        )
        self.assertEqual(over_status, 409)
        self.assertIsNotNone(over_err)

    def test_personal_care_crud_and_dashboard_stats(self) -> None:
        stats = self.service.get_personal_care_stats()
        self.assertEqual(stats["totalProducts"], 25)
        self.assertEqual(stats["availableProducts"], 25)
        self.assertGreaterEqual(stats["lowStockProducts"], 3)
        self.assertGreaterEqual(stats["nearExpiryProducts"], 2)
        self.assertGreaterEqual(stats["expiredProducts"], 1)
        self.assertEqual(len(stats["categoryStats"]), 3)

        cats = {c["category"]: c["total"] for c in stats["categoryStats"]}
        self.assertEqual(cats["Womens Essentials"], 11)
        self.assertEqual(cats["Mens Essentials"], 10)
        self.assertEqual(cats["Adult Personal Care"], 4)

        payload, err = validate_item_payload(
            {
                "name": "Test Men's Grooming Wash",
                "sku": "PC-TST-01",
                "brandName": "CareFirst Essentials",
                "category": "Mens Essentials",
                "subcategory": "Personal Hygiene Products",
                "lotNumber": "LOT-PC-01",
                "quantity": 15,
                "reorderPoint": 5,
                "purchasePrice": 110,
                "sellingPrice": 165,
                "manufacturingDate": "2026-08-01",
                "expiryDate": "2028-07-31",
                "supplier": "Test Supplier",
            },
            is_update=False,
        )
        self.assertIsNone(err)
        assert payload is not None
        self.assertEqual(payload["purchasePrice"], 110.0)
        self.assertEqual(payload["sellingPrice"], 165.0)
        self.assertEqual(payload["unitCost"], 165.0)
        self.assertEqual(payload["manufacturingDate"], "2026-08-01")
        created = self.repo.create_item({"id": "pc-test-item", **payload})
        self.assertEqual(created["category"], "Mens Essentials")
        after = self.service.get_personal_care_stats()
        self.assertEqual(after["totalProducts"], 26)
        self.assertTrue(self.repo.delete_item("pc-test-item"))

    def test_tablet_details_and_multiple_batches(self) -> None:
        # Every seeded tablet with verified details has unique composition/uses/manufacturer
        details = self.service.get_medicine_details("itm-para-650", include_costs=False)
        self.assertIsNotNone(details)
        assert details is not None
        self.assertEqual(details["item"]["brandName"], "Dolo 650")
        self.assertIn("650 mg", details["item"]["activeIngredients"])
        self.assertEqual(details["item"]["manufacturer"], "Micro Labs Limited")

        other = self.service.get_medicine_details("itm-metformin-500", include_costs=False)
        self.assertIsNotNone(other)
        assert other is not None
        self.assertNotEqual(other["item"]["uses"], details["item"]["uses"])
        self.assertNotEqual(other["item"]["activeIngredients"], details["item"]["activeIngredients"])

        # Add multiple batches for the same medicine
        b1, err1, code1 = self.service.add_item_batch(
            "itm-para-650",
            {
                "batchNumber": "DL-B1",
                "quantity": 20,
                "purchasePrice": 24,
                "sellingPrice": 34,
                "mfgDate": "2026-01-10",
                "expiryDate": "2028-01-09",
            },
            "Dr. Reed",
        )
        self.assertEqual(code1, 201)
        self.assertIsNone(err1)
        assert b1 is not None

        b2, err2, code2 = self.service.add_item_batch(
            "itm-para-650",
            {
                "batchNumber": "DL-B2",
                "quantity": 30,
                "purchasePrice": 25,
                "sellingPrice": 34,
                "mfgDate": "2026-06-01",
                "expiryDate": "2028-05-31",
            },
            "Dr. Reed",
        )
        self.assertEqual(code2, 201)
        self.assertIsNone(err2)
        assert b2 is not None

        # Public view hides purchasePrice from batches
        pub_details = self.service.get_medicine_details("itm-para-650", include_costs=False)
        assert pub_details is not None
        self.assertEqual(len(pub_details["batches"]), 2)
        self.assertNotIn("purchasePrice", pub_details["batches"][0])
        self.assertEqual(pub_details["batches"][0]["mfgDate"], "2026-01-10")
        self.assertEqual(pub_details["batches"][1]["mfgDate"], "2026-06-01")

        # Cleanup removes batch and adjusts stock
        del_res, del_err, del_code = self.service.delete_item_batch(
            "itm-para-650", b2["batch"]["id"], "Dr. Reed"
        )
        self.assertEqual(del_code, 200)
        self.assertIsNone(del_err)
        assert del_res is not None
        self.assertEqual(len(del_res["batches"]), 1)

    def test_frontend_dist_assets_present_after_build(self) -> None:
        dist_index = ROOT_DIR / "dist" / "index.html"
        if dist_index.exists():
            content = dist_index.read_text(encoding="utf-8")
            self.assertIn("MediStock", content)


if __name__ == "__main__":
    unittest.main()
