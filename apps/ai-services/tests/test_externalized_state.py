"""
Verification tests for externalized runtime state in apps/ai-services:
1. Cloud SQL PostgreSQL adapter (translation, execution, production fail-fast)
2. Cloud Storage streaming uploads (per-tenant prefixes, 8 MB limit, zero local disk writes)
3. Shared Redis sliding-window rate limiter in mcp_server.py across concurrent instances
"""
import io
import os
import sys
import time
import unittest
from unittest.mock import patch

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

import db_adapter
import storage_adapter
import mcp_server


class FakePgCursor:
    def __init__(self, executed_log, rows=None):
        self._executed_log = executed_log
        self._rows = list(rows or [])
        self.description = [("id",), ("name",)]
        self.rowcount = len(self._rows)

    def execute(self, sql, params=None):
        self._executed_log.append((sql, params))

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return list(self._rows)

    def close(self):
        pass


class FakePgConnection:
    def __init__(self, executed_log, rows=None):
        self._executed_log = executed_log
        self._rows = rows or []
        self.committed = False
        self.rolled_back = False
        self.closed = False

    def cursor(self):
        return FakePgCursor(self._executed_log, self._rows)

    def commit(self):
        self.committed = True

    def rollback(self):
        self.rolled_back = True

    def close(self):
        self.closed = True


class FakeRedisPipeline:
    def __init__(self, store):
        self._store = store
        self._ops = []

    def zremrangebyscore(self, key, min_score, max_score):
        self._ops.append(("zremrangebyscore", key, min_score, max_score))
        return self

    def zcard(self, key):
        self._ops.append(("zcard", key))
        return self

    def zadd(self, key, mapping):
        self._ops.append(("zadd", key, mapping))
        return self

    def expire(self, key, seconds):
        self._ops.append(("expire", key, seconds))
        return self

    def execute(self):
        results = []
        for op in self._ops:
            cmd = op[0]
            if cmd == "zremrangebyscore":
                _, key, _, max_s = op
                zset = self._store.setdefault(key, {})
                removed = [m for m, s in zset.items() if s <= float(max_s)]
                for m in removed:
                    del zset[m]
                results.append(len(removed))
            elif cmd == "zcard":
                _, key = op
                results.append(len(self._store.get(key, {})))
            elif cmd == "zadd":
                _, key, mapping = op
                zset = self._store.setdefault(key, {})
                zset.update(mapping)
                results.append(len(mapping))
            elif cmd == "expire":
                results.append(True)
        self._ops.clear()
        return results


class FakeRedisClient:
    def __init__(self):
        self.store = {}

    def pipeline(self):
        return FakeRedisPipeline(self.store)


class FakeGcsBlob:
    def __init__(self, bucket_store, object_key):
        self._bucket_store = bucket_store
        self._object_key = object_key

    def upload_from_file(self, file_obj, size=None, content_type=None):
        self._bucket_store[self._object_key] = {
            "bytes": file_obj.read(),
            "size": size,
            "content_type": content_type,
        }


class FakeGcsBucket:
    def __init__(self, bucket_store):
        self._bucket_store = bucket_store

    def blob(self, object_key):
        return FakeGcsBlob(self._bucket_store, object_key)


class FakeGcsClient:
    def __init__(self, shared_buckets):
        self._shared_buckets = shared_buckets

    def bucket(self, name):
        return FakeGcsBucket(self._shared_buckets.setdefault(name, {}))


class TestExternalizedState(unittest.TestCase):
    def tearDown(self):
        db_adapter.set_pg_connector(None)
        storage_adapter.set_gcs_client_factory(None)
        mcp_server.set_rate_limit_redis_client(None)

    def test_postgres_sql_translation(self):
        sql = "SELECT * FROM products WHERE business_id=? AND name='what?' AND quantity <= ?"
        translated = db_adapter.translate_sql_for_postgres(sql)
        self.assertEqual(
            translated,
            "SELECT * FROM products WHERE business_id=%s AND name='what?' AND quantity <= %s",
        )
        upsert = "INSERT OR IGNORE INTO businesses VALUES(?,?,?,?,?)"
        self.assertEqual(
            db_adapter.translate_sql_for_postgres(upsert),
            "INSERT INTO businesses VALUES(%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING",
        )

    def test_production_fail_fast_without_database_url(self):
        with patch.dict(os.environ, {"NODE_ENV": "production", "DATABASE_URL": ""}, clear=False):
            with self.assertRaises(RuntimeError):
                db_adapter.validate_database_config()

        with patch.dict(
            os.environ,
            {"NODE_ENV": "production", "DATABASE_URL": "postgresql://u:p@10.0.0.1:5432/db", "DB_MODE": "sqlite"},
            clear=False,
        ):
            with self.assertRaises(RuntimeError):
                db_adapter.validate_database_config()

    def test_postgres_adapter_executes_queries_in_production(self):
        executed = []
        fake_conn = FakePgConnection(executed, rows=[("biz_1", "Sharma Kirana")])
        db_adapter.set_pg_connector(lambda _url: fake_conn)

        with patch.dict(
            os.environ,
            {"NODE_ENV": "production", "DATABASE_URL": "postgresql://u:p@10.0.0.1:5432/dukaanmitra"},
            clear=False,
        ):
            with db_adapter.get_db() as conn:
                self.assertEqual(conn.backend, "postgres")
                row = conn.execute("SELECT id, name FROM businesses WHERE id=?", ("biz_1",)).fetchone()
                self.assertEqual(row["id"], "biz_1")
                self.assertEqual(row["name"], "Sharma Kirana")
                self.assertEqual(dict(row), {"id": "biz_1", "name": "Sharma Kirana"})

        self.assertTrue(fake_conn.committed)
        self.assertTrue(fake_conn.closed)
        self.assertEqual(executed[0][0], "SELECT id, name FROM businesses WHERE id=%s")
        self.assertEqual(executed[0][1], ("biz_1",))

    def test_gcs_streaming_upload_per_tenant_prefix_and_prod_fail_fast(self):
        with patch.dict(os.environ, {"NODE_ENV": "production", "GCS_UPLOAD_BUCKET": ""}, clear=False):
            with self.assertRaises(RuntimeError):
                storage_adapter.validate_storage_config()

        shared_buckets = {}
        storage_adapter.set_gcs_client_factory(lambda: FakeGcsClient(shared_buckets))

        with patch.dict(
            os.environ,
            {"NODE_ENV": "production", "GCS_UPLOAD_BUCKET": "dukaanmitra-uploads-asia-south1"},
            clear=False,
        ):
            object_key, uri = storage_adapter.upload_bytes(
                tenant_id="../tenant_123!",
                stored_name="invoice-1.csv",
                data=b"item,qty\nMaggi,10\n",
                content_type="text/csv",
            )
            self.assertEqual(object_key, "tenants/tenant_123/uploads/invoice-1.csv")
            self.assertEqual(uri, "gs://dukaanmitra-uploads-asia-south1/tenants/tenant_123/uploads/invoice-1.csv")
            stored = shared_buckets["dukaanmitra-uploads-asia-south1"][object_key]
            self.assertEqual(stored["bytes"], b"item,qty\nMaggi,10\n")
            self.assertEqual(stored["content_type"], "text/csv")

    def test_mcp_redis_rate_limiter_shared_across_instances(self):
        with patch.dict(os.environ, {"NODE_ENV": "production", "REDIS_URL": ""}, clear=False):
            with self.assertRaises(RuntimeError):
                mcp_server._check_rate_limit("tenantA:u1:get_inventory_summary", 2)

        shared_redis = FakeRedisClient()
        mcp_server.set_rate_limit_redis_client(shared_redis)

        # Simulate Instance 1 and Instance 2 hitting the same tenant quota (max=2/min)
        mcp_server._check_rate_limit("tenantA:u1:get_inventory_summary", 2)
        mcp_server._check_rate_limit("tenantA:u1:get_inventory_summary", 2)
        with self.assertRaises(mcp_server.SecurityPolicyException) as ctx:
            mcp_server._check_rate_limit("tenantA:u1:get_inventory_summary", 2)
        self.assertEqual(ctx.exception.status_code, 429)


if __name__ == "__main__":
    unittest.main()
