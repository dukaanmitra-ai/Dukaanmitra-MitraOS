import unittest
import os
import sys
import sqlite3
import tempfile

# Ensure app path
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app
from core_brain import CoreBrainEngine

class TestSmoke(unittest.TestCase):
    def test_app_initialized(self):
        self.assertIsNotNone(app.app)
        self.assertEqual(app.app.title, "DukaanMitra Universal Business AI")

    def test_database_init(self):
        app.init_db()
        conn = app.db()
        cur = conn.cursor()
        cur.execute("SELECT name FROM sqlite_master WHERE type='table';")
        tables = [row[0] for row in cur.fetchall()]
        self.assertIn("businesses", tables)
        self.assertIn("products", tables)
        self.assertIn("stock_movements", tables)
        cur.execute("SELECT name FROM sqlite_master WHERE type='index';")
        indexes = [row[0] for row in cur.fetchall()]
        self.assertIn("idx_products_business", indexes)
        self.assertIn("idx_products_low_stock", indexes)
        conn.close()


class TestLowStockPartialIndex(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self._db_file = os.path.join(self._tmpdir.name, "test_low_stock.db")
        self._prev_db_path = app.DB_PATH
        app.DB_PATH = self._db_file
        app.init_db()
        self.tenant_id = "biz_low_stock_test"
        ts = app.now()
        with app.db() as conn:
            conn.execute(
                "INSERT INTO businesses VALUES(?,?,?,?,?)",
                (self.tenant_id, "Test Kirana", "retail", "INR", ts),
            )
            products = []
            for i in range(200):
                qty = float(i % 5) if i < 10 else float(20 + i)
                reorder = 5.0
                products.append((
                    f"prod_{i}",
                    self.tenant_id,
                    f"Item {i}",
                    f"SKU-{i:04d}",
                    "grocery",
                    "pcs",
                    qty,
                    reorder,
                    10.5 + (i % 7),
                    15.0 + (i % 7),
                    None,
                    None,
                    "{}",
                    ts,
                    ts,
                ))
            conn.executemany(
                "INSERT INTO products VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                products,
            )

    def tearDown(self):
        app.DB_PATH = self._prev_db_path
        self._tmpdir.cleanup()

    def _explain_plan(self, conn: sqlite3.Connection, sql: str, params: tuple) -> str:
        rows = conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()
        return " | ".join(r["detail"] for r in rows)

    def _assert_uses_low_stock_index(self, conn: sqlite3.Connection):
        queries = [
            "SELECT * FROM products WHERE business_id=? AND quantity <= reorder_level",
            "SELECT id, name, sku, quantity, reorder_level, cost_price, selling_price FROM products WHERE business_id=? AND quantity <= reorder_level",
            "SELECT * FROM products WHERE business_id=? AND quantity<=reorder_level ORDER BY quantity",
            "SELECT name,quantity,unit,reorder_level FROM products WHERE business_id=? AND quantity<=reorder_level ORDER BY quantity",
            "SELECT id, name, category, unit, quantity, reorder_level, cost_price, selling_price FROM products WHERE business_id=? AND quantity <= reorder_level ORDER BY (quantity / CASE WHEN reorder_level=0 THEN 1 ELSE reorder_level END) ASC",
        ]
        for sql in queries:
            plan = self._explain_plan(conn, sql, (self.tenant_id,))
            self.assertIn("idx_products_low_stock", plan, f"Expected idx_products_low_stock in plan: {plan}")

    def test_low_stock_queries_use_partial_index_and_match_results(self):
        auth_ctx = app.AuthContext(
            uid="usr_low_stock_test",
            email="test@dukaanmitra.test",
            role="client",
            tenant_id=self.tenant_id,
            status="active",
            tier_version=1,
        )
        with app.db() as conn:
            self._assert_uses_low_stock_index(conn)
            full_plan = self._explain_plan(
                conn,
                "SELECT * FROM products WHERE business_id=?",
                (self.tenant_id,),
            )
            self.assertIn("idx_products_business", full_plan)

            indexed_summary = app.summary(self.tenant_id, auth=auth_ctx)
            indexed_cmd = app.interpret_command(conn, self.tenant_id, "low stock batao", None)
            indexed_reorders = CoreBrainEngine.detect_urgent_reorders(conn, self.tenant_id)

            conn.execute("DROP INDEX idx_products_low_stock")
            conn.commit()

        # Re-open connection so EXPLAIN QUERY PLAN reflects the dropped index (bypasses sqlite3 statement cache)
        with app.db() as conn:
            with self.assertRaises(AssertionError):
                self._assert_uses_low_stock_index(conn)

            unindexed_summary = app.summary(self.tenant_id, auth=auth_ctx)
            unindexed_cmd = app.interpret_command(conn, self.tenant_id, "low stock batao", None)
            unindexed_reorders = CoreBrainEngine.detect_urgent_reorders(conn, self.tenant_id)

            self.assertEqual(indexed_summary, unindexed_summary)
            self.assertEqual(indexed_cmd, unindexed_cmd)
            self.assertEqual(indexed_reorders, unindexed_reorders)

if __name__ == '__main__':
    unittest.main()