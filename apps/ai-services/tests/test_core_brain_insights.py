"""
Unit & Integration Tests for DukaanMitra Core Brain Engine:
- Phase 1: Products, Customers, SalesLog, Frequency Analysis ("Sharma ji har 20 din me aata lete hain"),
           Inactive detection ("Gupta ji pichle 40 din se nahi aaye"), 3-Month Kirana Sales Data Simulation.
- Phase 2: MVP Magic Button ("Aaj ki AI Insights"), CSV/Vyapar Importer, Manual WhatsApp wa.me Link.
- Phase 3: MLP Voice Bookkeeping ("Mishra ji ne 5kg daal udhaar li"), Auto-Pilot WhatsApp OpenWA Trigger,
           Supplier Mandi Arbitrage Analyzer.
- Phase 4: MMP Subscription Tiers (Free, Silver ₹299, Gold ₹599).
"""

import unittest
import os
import sys
import sqlite3
import json
import uuid
from datetime import datetime, timezone, timedelta

# Ensure import paths
AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

import app
from core_brain import (
    init_core_brain_db,
    CoreBrainEngine,
    CsvImporter,
    VoiceBookkeepingParser,
    SupplierRateAnalyzer,
    get_or_create_subscription,
    TIER_PLANS
)

TEST_DB = os.path.join(AI_SERVICES_DIR, "test_core_brain.db")

class TestCoreBrainSystem(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.path.exists(TEST_DB):
            os.remove(TEST_DB)
        # Initialize base app db and core brain db
        orig_db = app.DB_PATH
        app.DB_PATH = TEST_DB
        app.init_db()
        init_core_brain_db(TEST_DB)
        app.DB_PATH = orig_db

    @classmethod
    def tearDownClass(cls):
        if os.path.exists(TEST_DB):
            try:
                os.remove(TEST_DB)
            except Exception:
                pass

    def setUp(self):
        self.conn = sqlite3.connect(TEST_DB)
        self.conn.row_factory = sqlite3.Row
        self.biz_id = "biz_jaipur_kirana_" + str(uuid.uuid4())[:8]
        now_ts = datetime.now(timezone.utc).isoformat()
        
        # Create test business
        self.conn.execute(
            "INSERT INTO businesses (id, name, kind, currency, created_at) VALUES(?,?,?,?,?)",
            (self.biz_id, "Sharma Kirana & General Store, Jaipur", "retail", "INR", now_ts)
        )
        self.conn.commit()

    def tearDown(self):
        self.conn.close()

    # ==========================================================================
    # PHASE 1 TESTS: The Core Brain (Backend PoC)
    # ==========================================================================
    def test_01_three_month_kirana_sales_simulation_and_frequency(self):
        """
        Loads 3 months of synthetic sales data for Sharma Kirana Store:
        - Sharma ji buys Aashirvaad Aata every 20 days (3 visits across 60 days).
        - Gupta ji used to buy every 15 days, but has not visited for 40 days (Missed / Churn Risk).
        - Verma ji visits every 7 days for milk & bread.
        """
        now = datetime.now(timezone.utc)
        d_60_days_ago = (now - timedelta(days=60)).strftime("%Y-%m-%d")
        d_40_days_ago = (now - timedelta(days=40)).strftime("%Y-%m-%d")
        d_20_days_ago = (now - timedelta(days=20)).strftime("%Y-%m-%d")
        d_today = now.strftime("%Y-%m-%d")

        # 1. Sharma ji's 20-day cycle records
        sales = [
            (str(uuid.uuid4()), self.biz_id, "Sharma ji", "9829012345", json.dumps([{"name": "Aashirvaad Aata 10kg", "quantity": 1, "price": 380}]), 380.0, "cash", d_60_days_ago, now.isoformat()),
            (str(uuid.uuid4()), self.biz_id, "Sharma ji", "9829012345", json.dumps([{"name": "Aashirvaad Aata 10kg", "quantity": 1, "price": 380}]), 380.0, "cash", d_40_days_ago, now.isoformat()),
            (str(uuid.uuid4()), self.biz_id, "Sharma ji", "9829012345", json.dumps([{"name": "Aashirvaad Aata 10kg", "quantity": 1, "price": 380}, {"name": "Fortune Oil 1L", "quantity": 1, "price": 140}]), 520.0, "cash", d_20_days_ago, now.isoformat()),
        ]

        # 2. Gupta ji's inactive records (Last visit 40 days ago, previous visits 55 & 70 days ago)
        d_70_days_ago = (now - timedelta(days=70)).strftime("%Y-%m-%d")
        d_55_days_ago = (now - timedelta(days=55)).strftime("%Y-%m-%d")
        sales += [
            (str(uuid.uuid4()), self.biz_id, "Gupta ji", "9829054321", json.dumps([{"name": "India Gate Basmati Rice", "quantity": 1, "price": 450}]), 450.0, "cash", d_70_days_ago, now.isoformat()),
            (str(uuid.uuid4()), self.biz_id, "Gupta ji", "9829054321", json.dumps([{"name": "India Gate Basmati Rice", "quantity": 1, "price": 450}]), 450.0, "cash", d_55_days_ago, now.isoformat()),
            (str(uuid.uuid4()), self.biz_id, "Gupta ji", "9829054321", json.dumps([{"name": "India Gate Basmati Rice", "quantity": 1, "price": 450}]), 450.0, "cash", d_40_days_ago, now.isoformat()),
        ]

        # 3. Verma ji's frequent 7-day visits
        d_14_days_ago = (now - timedelta(days=14)).strftime("%Y-%m-%d")
        d_7_days_ago = (now - timedelta(days=7)).strftime("%Y-%m-%d")
        sales += [
            (str(uuid.uuid4()), self.biz_id, "Verma ji", "9829099999", json.dumps([{"name": "Amul Milk", "quantity": 2, "price": 66}]), 132.0, "cash", d_14_days_ago, now.isoformat()),
            (str(uuid.uuid4()), self.biz_id, "Verma ji", "9829099999", json.dumps([{"name": "Amul Milk", "quantity": 2, "price": 66}]), 132.0, "cash", d_7_days_ago, now.isoformat()),
            (str(uuid.uuid4()), self.biz_id, "Verma ji", "9829099999", json.dumps([{"name": "Amul Milk", "quantity": 2, "price": 66}]), 132.0, "cash", d_today, now.isoformat()),
        ]

        self.conn.executemany(
            """
            INSERT INTO sales_log (id, business_id, customer_name, customer_phone, items_json, total_amount, payment_mode, sale_date, created_at)
            VALUES(?,?,?,?,?,?,?,?,?)
            """,
            sales
        )
        self.conn.commit()

        # Step A: Run Customer Frequency Calculation
        frequencies = CoreBrainEngine.calculate_customer_frequencies(self.conn, self.biz_id)
        freq_map = {f["customer_name"]: f for f in frequencies}

        self.assertIn("Sharma ji", freq_map)
        self.assertIn("Gupta ji", freq_map)
        self.assertIn("Verma ji", freq_map)

        # Check Sharma ji's 20-day interval
        sharma_prof = freq_map["Sharma ji"]
        self.assertEqual(sharma_prof["avg_interval_days"], 20.0)
        self.assertIn("har 20 din me", sharma_prof["frequency_summary"])
        self.assertIn("Aashirvaad Aata", sharma_prof["top_item"])

        # Check Gupta ji's 15-day interval
        gupta_prof = freq_map["Gupta ji"]
        self.assertEqual(gupta_prof["avg_interval_days"], 15.0)

        # Check Verma ji's 7-day interval
        verma_prof = freq_map["Verma ji"]
        self.assertEqual(verma_prof["avg_interval_days"], 7.0)
        self.assertIn("har hafte", verma_prof["frequency_summary"])

        # Step B: Run Inactive / Missed Customer Detection
        missed = CoreBrainEngine.detect_missed_customers(frequencies, reference_date=now)
        missed_names = [m["customer_name"] for m in missed]

        # Gupta ji should be flagged because last visit was 40 days ago (> 2.5x of 15 day cycle!)
        self.assertIn("Gupta ji", missed_names)
        gupta_missed = next(m for m in missed if m["customer_name"] == "Gupta ji")
        self.assertEqual(gupta_missed["days_inactive"], 40)
        self.assertEqual(gupta_missed["urgency"], "CRITICAL")
        self.assertIn("40 din se nahi aaye", gupta_missed["insight"])

        # Verma ji visited today, so should NOT be in missed list
        self.assertNotIn("Verma ji", missed_names)

        # Step C: Generate Hinglish Ready Offers
        offers = CoreBrainEngine.generate_ready_offers(missed, shop_name="Sharma Kirana")
        self.assertTrue(len(offers) >= 1)
        gupta_offer = next(o for o in offers if o["customer_name"] == "Gupta ji")

        self.assertIn("Namaste Gupta ji", gupta_offer["message_text"])
        self.assertIn("India Gate Basmati Rice", gupta_offer["message_text"])
        self.assertIn("Free Home Delivery", gupta_offer["message_text"])
        # Check WhatsApp redirect URL
        self.assertTrue(gupta_offer["whatsapp_redirect_url"].startswith("https://wa.me/919829054321?text="))

    # ==========================================================================
    # PHASE 2 TESTS: The MVP (CSV Upload & Magic Button Insights)
    # ==========================================================================
    def test_02_csv_importer_and_magic_button_dashboard(self):
        """
        Tests CSV import simulating Vyapar/Khatabook export and the 'Magic Button' (Aaj ki AI Insights).
        """
        csv_data = """Date,Customer,Phone,Item,Quantity,Amount,Payment
2026-10-01,Ramesh Patel,9829011111,Tata Salt 1kg,2,52,cash
2026-10-05,Suresh Meena,9829022222,Fortune Oil 1L,1,145,udhaar
2026-10-10,Ramesh Patel,9829011111,Tata Salt 1kg,2,52,cash
2026-10-20,Ramesh Patel,9829011111,Tata Salt 1kg,2,52,cash
"""
        import_res = CsvImporter.parse_and_ingest(self.conn, self.biz_id, csv_data)
        self.conn.commit()

        self.assertEqual(import_res["status"], "success")
        self.assertEqual(import_res["inserted_sales"], 4)
        self.assertTrue(import_res["new_customers_created"] >= 2)

        # Add a low stock product to verify urgent re-orders
        prod_id = "prd_" + str(uuid.uuid4())
        self.conn.execute(
            """
            INSERT INTO products (id, business_id, name, unit, quantity, reorder_level, cost_price, selling_price, created_at, updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?)
            """,
            (prod_id, self.biz_id, "MDH Deggi Mirch 100g", "pkt", 2.0, 10.0, 75.0, 90.0, now_iso(), now_iso())
        )
        self.conn.commit()

        # Test Magic Button API logic
        reorders = CoreBrainEngine.detect_urgent_reorders(self.conn, self.biz_id)
        self.assertTrue(len(reorders) >= 1)
        mirch = next((r for r in reorders if "MDH" in r["name"]), None)
        self.assertIsNotNone(mirch)
        self.assertEqual(mirch["current_stock"], 2.0)
        self.assertEqual(mirch["urgency"], "CRITICAL")

    # ==========================================================================
    # PHASE 3 TESTS: The MLP (Voice Bookkeeping & Supplier Arbitrage)
    # ==========================================================================
    def test_03_voice_bookkeeping_and_supplier_arbitrage(self):
        """
        Tests:
        1. Voice Bookkeeping (Pure Parser + Proposal Staging + Approval):
           - 'Mishra ji ne 500 rupaye udhaar li' -> stages debit proposal; approval updates balance.
           - 'Mishra ji ne 200 rupaye jama kiye' -> stages credit proposal; approval reduces balance.
        2. Supplier Arbitrage: Compares shop's cost prices with Mandi rates to find savings.
        """
        from superintelligence import init_superintelligence_db, ProposalEngine, AuthContext
        from core_brain import stage_voice_proposal

        init_superintelligence_db(TEST_DB)
        owner_id = "usr_owner_" + str(uuid.uuid4())[:8]
        cust_id = "cst_mishra_" + str(uuid.uuid4())[:8]
        ts = now_iso()
        self.conn.execute(
            "INSERT INTO users (id, business_id, display_name, role, created_at) VALUES(?,?,?,?,?)",
            (owner_id, self.biz_id, "Owner Ji", "client", ts)
        )
        self.conn.execute(
            "INSERT INTO customers (id, business_id, name, current_balance, created_at, updated_at) VALUES(?,?,?,?,?,?)",
            (cust_id, self.biz_id, "Mishra ji", 0.0, ts, ts)
        )
        self.conn.commit()
        owner_ctx = AuthContext(user_id=owner_id, business_id=self.biz_id, role="owner")

        # 1. Pure parser does not write to DB; stage_voice_proposal creates pending_approval
        parsed1 = VoiceBookkeepingParser.parse_speech_command(self.conn, self.biz_id, "Mishra ji ne 500 rupaye udhaar li")
        self.assertEqual(parsed1["status"], "parsed")
        self.assertEqual(parsed1["entry_type"], "debit")
        self.assertEqual(parsed1["amount"], 500.0)

        res1 = stage_voice_proposal(self.conn, self.biz_id, owner_id, "Mishra ji ne 500 rupaye udhaar li")
        self.conn.commit()
        self.assertEqual(res1["status"], "pending_approval")
        self.assertIn("Mishra", res1["customer_name"])
        self.assertEqual(res1["amount"], 500.0)
        self.assertEqual(res1["projected_balance"], 500.0)

        # Balance unchanged before approval
        bal_before = self.conn.execute("SELECT current_balance FROM customers WHERE id=?", (cust_id,)).fetchone()["current_balance"]
        self.assertEqual(bal_before, 0.0)

        # Approve debit proposal
        app1 = ProposalEngine.approve(self.conn, res1["proposal_id"], owner_ctx)
        self.conn.commit()
        self.assertTrue(app1["success"])
        self.assertEqual(app1["execution_result"]["current_balance"], 500.0)

        # 2. Voice Jama Entry (Payment Received)
        res2 = stage_voice_proposal(self.conn, self.biz_id, owner_id, "Mishra ji ne 200 rupaye jama kiye")
        self.conn.commit()
        self.assertEqual(res2["status"], "pending_approval")
        self.assertEqual(res2["entry_type"], "credit")
        self.assertEqual(res2["amount"], 200.0)
        self.assertEqual(res2["projected_balance"], 300.0)

        app2 = ProposalEngine.approve(self.conn, res2["proposal_id"], owner_ctx)
        self.conn.commit()
        self.assertTrue(app2["success"])
        self.assertEqual(app2["execution_result"]["current_balance"], 300.0)

        # 3. Supplier Arbitrage Test
        # Add products with cost higher than Mandi rate
        self.conn.execute(
            """
            INSERT INTO products (id, business_id, name, unit, quantity, reorder_level, cost_price, selling_price, created_at, updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?)
            """,
            (str(uuid.uuid4()), self.biz_id, "Aashirvaad Aata 10kg", "bag", 20.0, 5.0, 395.0, 430.0, now_iso(), now_iso())
        )
        self.conn.commit()

        analysis = SupplierRateAnalyzer.analyze_margins_and_savings(self.conn, self.biz_id)
        self.assertTrue(analysis["total_monthly_saving_potential"] > 0)
        self.assertTrue(analysis["arbitrage_count"] >= 1)
        aata_opp = analysis["opportunities"][0]
        self.assertIn("Aashirvaad", aata_opp["product_name"])
        self.assertEqual(aata_opp["your_cost_price"], 395.0)
        self.assertEqual(aata_opp["mandi_wholesale_rate"], 360.0)
        self.assertEqual(aata_opp["extra_cost_per_unit"], 35.0)

    def test_03b_supplier_arbitrage_aho_corasick_equivalence_and_edge_cases(self):
        """
        Verifies the Aho-Corasick matcher produces identical results to the original
        nested benchmark scan across compound substrings, punctuation, overlapping
        keywords, bm_map precedence, short words, and degenerate inputs.
        """
        def reference_nested_scan(conn, business_id):
            shop_prods = conn.execute(
                "SELECT name, category, cost_price, selling_price, quantity, unit FROM products WHERE business_id=?",
                (business_id,)
            ).fetchall()
            benchmarks = conn.execute("SELECT * FROM supplier_benchmarks").fetchall()
            bm_map = {b["item_name"].lower(): dict(b) for b in benchmarks}
            opportunities = []
            total = 0.0
            for p in shop_prods:
                p_name = p["name"].lower()
                cost = p["cost_price"] or 0.0
                if cost <= 0:
                    continue
                matched_bm = None
                for bm_name, bm in bm_map.items():
                    if any(w in p_name for w in bm_name.split() if len(w) > 3):
                        matched_bm = bm
                        break
                if matched_bm:
                    mandi_rate = matched_bm["mandi_rate"]
                    if cost > mandi_rate:
                        diff_per_unit = round(cost - mandi_rate, 2)
                        estimated_monthly_volume = max(p["quantity"] * 2.5, 30.0)
                        monthly_saving = round(diff_per_unit * estimated_monthly_volume, 2)
                        total += monthly_saving
                        opportunities.append({
                            "product_name": p["name"],
                            "your_cost_price": cost,
                            "mandi_wholesale_rate": mandi_rate,
                            "extra_cost_per_unit": diff_per_unit,
                            "unit": p["unit"] or matched_bm["unit"],
                            "estimated_monthly_saving": monthly_saving,
                            "recommendation": f"{p['name']} par aapka supplier ₹{diff_per_unit}/unit zyada le raha hai. Mandi rate ₹{mandi_rate} hai. Monthly bachat: ₹{monthly_saving:g}!"
                        })
            opportunities.sort(key=lambda x: x["estimated_monthly_saving"], reverse=True)
            return {
                "total_monthly_saving_potential": round(total, 2),
                "arbitrage_count": len(opportunities),
                "opportunities": opportunities
            }

        def make_mem_db():
            c = sqlite3.connect(":memory:")
            c.row_factory = sqlite3.Row
            c.executescript("""
                CREATE TABLE products(
                    id TEXT PRIMARY KEY, business_id TEXT NOT NULL, name TEXT NOT NULL,
                    category TEXT, cost_price REAL, selling_price REAL, quantity REAL, unit TEXT
                );
                CREATE TABLE supplier_benchmarks(
                    id TEXT PRIMARY KEY, item_name TEXT NOT NULL UNIQUE,
                    category TEXT NOT NULL, mandi_rate REAL NOT NULL, unit TEXT NOT NULL
                );
            """)
            return c

        # 1. Complex equivalence: compound substrings, punctuation, overlapping suffixes,
        #    bm_map insertion precedence, case collisions, short words, empty name, zero cost
        mem = make_mem_db()
        try:
            mem.executemany(
                "INSERT INTO supplier_benchmarks (id, item_name, category, mandi_rate, unit) VALUES(?,?,?,?,?)",
                [
                    ("bm1", "Aata 10kg", "flour", 300.0, "bag"),
                    ("bm2", "Maata Special", "flour", 200.0, "bag"),      # suffix contains 'aata' (bm1 must win)
                    ("bm3", "Sugar 1kg", "grocery", 40.0, "kg"),
                    ("bm4", "Fortune Oil", "oil", 120.0, "ltr"),          # appears earlier in text than 'sugar' (bm3 must win)
                    ("bm5", "Toor Dal", "pulses", 150.0, "kg"),
                    ("bm6", "toor dal", "pulses", 110.0, "kg"),           # case collision overwrites bm5 rate in place
                    ("bm7", "Oil 1kg", "oil", 50.0, "ltr"),               # only len <= 3 words (must never match)
                ]
            )
            mem.executemany(
                "INSERT INTO products (id, business_id, name, category, cost_price, selling_price, quantity, unit) VALUES(?,?,?,?,?,?,?,?)",
                [
                    ("p1", "biz1", "Premium Maata Pack", "flour", 350.0, 400.0, 10.0, "bag"),      # matches bm1 (300) not bm2 (200)
                    ("p2", "biz1", "Fortune Sugar-Free Mix", "grocery", 180.0, 210.0, 20.0, "kg"), # matches bm3 (40) not bm4 (120)
                    ("p3", "biz1", "Organic toordal 1kg", "pulses", 160.0, 190.0, 15.0, "kg"),     # compound substring + case-collided bm6 (110)
                    ("p4", "biz1", "Mustard Oil 1kg", "oil", 140.0, 160.0, 10.0, "ltr"),           # short words only -> no match
                    ("p5", "biz1", "Sugar Zero Cost", "grocery", 0.0, 50.0, 10.0, "kg"),           # cost_price == 0 -> skipped
                    ("p6", "biz1", "Sugar Negative Cost", "grocery", -5.0, 50.0, 10.0, "kg"),      # cost_price < 0 -> skipped
                    ("p7", "biz1", "", "grocery", 100.0, 120.0, 10.0, "kg"),                       # empty p_name -> no match
                    ("p8", "biz1", "Cheap Sugar", "grocery", 35.0, 45.0, 10.0, "kg"),              # cost <= mandi_rate -> no arbitrage
                ]
            )
            mem.commit()

            expected = reference_nested_scan(mem, "biz1")
            actual = SupplierRateAnalyzer.analyze_margins_and_savings(mem, "biz1")
            self.assertEqual(actual, expected)

            by_name = {o["product_name"]: o for o in actual["opportunities"]}
            self.assertEqual(by_name["Premium Maata Pack"]["mandi_wholesale_rate"], 300.0)
            self.assertEqual(by_name["Fortune Sugar-Free Mix"]["mandi_wholesale_rate"], 40.0)
            self.assertEqual(by_name["Organic toordal 1kg"]["mandi_wholesale_rate"], 110.0)
            self.assertNotIn("Mustard Oil 1kg", by_name)
            self.assertNotIn("Sugar Zero Cost", by_name)
            self.assertNotIn("Sugar Negative Cost", by_name)
            self.assertNotIn("", by_name)
            self.assertNotIn("Cheap Sugar", by_name)
        finally:
            mem.close()

        # 2. Degenerate inputs: empty benchmarks, short-only benchmarks, empty products
        for setup_rows in [
            ([], [("p1", "biz_empty", "Sugar 1kg", "grocery", 100.0, 120.0, 10.0, "kg")]),
            ([("bm1", "Oil 1kg", "oil", 50.0, "ltr")], [("p1", "biz_short", "Oil 1kg", "oil", 100.0, 120.0, 10.0, "ltr")]),
            ([("bm1", "Sugar 1kg", "grocery", 40.0, "kg")], []),
        ]:
            bm_rows, prod_rows = setup_rows
            mem = make_mem_db()
            try:
                if bm_rows:
                    mem.executemany(
                        "INSERT INTO supplier_benchmarks (id, item_name, category, mandi_rate, unit) VALUES(?,?,?,?,?)",
                        bm_rows
                    )
                if prod_rows:
                    mem.executemany(
                        "INSERT INTO products (id, business_id, name, category, cost_price, selling_price, quantity, unit) VALUES(?,?,?,?,?,?,?,?)",
                        prod_rows
                    )
                mem.commit()
                biz = prod_rows[0][1] if prod_rows else "biz_no_prods"
                actual = SupplierRateAnalyzer.analyze_margins_and_savings(mem, biz)
                expected = reference_nested_scan(mem, biz)
                self.assertEqual(actual, expected)
                self.assertEqual(actual, {
                    "total_monthly_saving_potential": 0.0,
                    "arbitrage_count": 0,
                    "opportunities": []
                })
            finally:
                mem.close()

    # ==========================================================================
    # PHASE 4 TESTS: The MMP (Subscription Tiers & Monetization)
    # ==========================================================================
    def test_04_subscription_tiers_and_governance(self):
        """
        Tests Phase 4 MMP subscription plans (Free, Silver ₹299, Gold ₹599).
        """
        sub = get_or_create_subscription(self.conn, self.biz_id)
        self.assertIn("plan_tier", sub)
        self.assertIn("plan_details", sub)

        self.assertIn("free", TIER_PLANS)
        self.assertIn("silver_299", TIER_PLANS)
        self.assertIn("gold_599", TIER_PLANS)

        self.assertEqual(TIER_PLANS["silver_299"]["monthly_fee"], 299.0)
        self.assertEqual(TIER_PLANS["gold_599"]["monthly_fee"], 599.0)
        self.assertIn("openwa_autopilot_marketing", TIER_PLANS["gold_599"]["features"])
        self.assertIn("voice_bookkeeping", TIER_PLANS["silver_299"]["features"])

def now_iso():
    return datetime.now(timezone.utc).isoformat()

if __name__ == '__main__':
    unittest.main()
