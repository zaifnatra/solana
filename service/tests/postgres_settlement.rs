//! Settlement invariants against a per-test disposable PostgreSQL database.
use axum::response::IntoResponse;
use mtl_service::{INITIAL_CASH, OrderRequest, Side, pg, pg_audit, pg_trading};
use postgres::{Client, Config, NoTls};
use sha2::Digest;
use std::{
    str::FromStr,
    sync::{Arc, Barrier},
    thread,
    time::Duration,
};

struct Database {
    admin: Client,
    name: String,
    pool: pg::PgPool,
}

impl Database {
    fn new() -> Option<Self> {
        let base = std::env::var("MTL_TEST_DATABASE_URL").ok()?;
        let name = format!("mtl_settlement_{}", uuid::Uuid::new_v4().simple());
        let mut config = Config::from_str(&base).unwrap();
        config.dbname("postgres");
        let mut admin = config.connect(NoTls).unwrap();
        admin
            .batch_execute(&format!("CREATE DATABASE {name}"))
            .unwrap();
        let pool = pg::connect(&format!("{base} dbname={name}"), None, 4, true).unwrap();
        pg::migrate(&pool).unwrap();
        Some(Self { admin, name, pool })
    }

    fn account(&self) -> (String, String) {
        let (token, id) = pg_trading::create_session(&self.pool, 10).unwrap();
        (format!("{:x}", sha2::Sha256::digest(token.as_bytes())), id)
    }

    fn assert_balanced(&self) {
        let mut db = self.pool.get().unwrap();
        pg_audit::check_database(&mut *db).unwrap();
        let totals = db.query_one(
            "SELECT (SELECT COALESCE(SUM(cash),0)::bigint FROM accounts), (SELECT COALESCE(SUM(reserve),0)::bigint FROM markets), (SELECT COALESCE(SUM(fee_lamports),0)::bigint FROM trades), (SELECT COUNT(*) FROM accounts)",
            &[],
        ).unwrap();
        let cash: i64 = totals.get(0);
        let reserve: i64 = totals.get(1);
        let fees: i64 = totals.get(2);
        let accounts: i64 = totals.get(3);
        assert_eq!(cash + reserve + fees, accounts * INITIAL_CASH as i64);
        let invalid: i64 = db.query_one(
            "SELECT COUNT(*) FROM markets m WHERE supply != (SELECT COALESCE(SUM(quantity),0) FROM holdings h WHERE h.symbol=m.symbol) OR reserve != 500000 * supply * supply",
            &[],
        ).unwrap().get(0);
        assert_eq!(invalid, 0);
        let counts = db.query_one("SELECT (SELECT COUNT(*) FROM trades), (SELECT COUNT(*) FROM trade_audit), (SELECT COUNT(*) FROM analytics_outbox)", &[]).unwrap();
        assert_eq!(counts.get::<_, i64>(0), counts.get::<_, i64>(1));
        assert_eq!(counts.get::<_, i64>(0), counts.get::<_, i64>(2));
    }
}

impl Drop for Database {
    fn drop(&mut self) {
        let result = self
            .admin
            .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", self.name));
        if !thread::panicking() {
            result.unwrap();
        }
    }
}

fn order(symbol: &str, quantity: u64) -> OrderRequest {
    OrderRequest {
        symbol: symbol.into(),
        side: Side::Buy,
        quantity,
        limit_lamports: INITIAL_CASH,
        expires_at: mtl_service::now() + 60,
        idempotency_key: uuid::Uuid::new_v4().to_string(),
    }
}

#[test]
fn late_outbox_failure_rolls_back_settlement_and_same_request_can_retry() {
    let Some(db) = Database::new() else { return };
    let (hash, account) = db.account();
    let request = order("ECHO", 3);
    {
        let mut connection = db.pool.get().unwrap();
        connection.batch_execute(
            "CREATE FUNCTION reject_test_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test outbox failure' USING ERRCODE='23514'; END $$;
             CREATE TRIGGER reject_test_outbox BEFORE INSERT ON analytics_outbox FOR EACH ROW EXECUTE FUNCTION reject_test_outbox();",
        ).unwrap();
    }
    assert_eq!(
        pg_trading::execute_order(&db.pool, &hash, &request)
            .unwrap_err()
            .into_response()
            .status()
            .as_u16(),
        500
    );
    {
        let mut connection = db.pool.get().unwrap();
        assert_eq!(
            connection
                .query_one("SELECT cash FROM accounts WHERE id=$1", &[&account])
                .unwrap()
                .get::<_, i64>(0),
            INITIAL_CASH as i64
        );
        for table in ["holdings", "trades", "trade_audit", "analytics_outbox"] {
            assert_eq!(
                connection
                    .query_one(&format!("SELECT COUNT(*) FROM {table}"), &[])
                    .unwrap()
                    .get::<_, i64>(0),
                0,
                "partial write to {table}"
            );
        }
        connection
            .batch_execute("DROP TRIGGER reject_test_outbox ON analytics_outbox")
            .unwrap();
    }
    db.assert_balanced();
    let (receipt, replayed) = pg_trading::execute_order(&db.pool, &hash, &request).unwrap();
    assert!(!replayed);
    let (replay, replayed) = pg_trading::execute_order(&db.pool, &hash, &request).unwrap();
    assert!(replayed);
    assert_eq!(replay.id, receipt.id);
    db.assert_balanced();
    let mut connection = db.pool.get().unwrap();
    let audit_sequence: i64 = connection
        .query_one(
            "SELECT sequence FROM trade_audit WHERE account_id=$1",
            &[&account],
        )
        .unwrap()
        .get(0);
    assert_eq!(
        audit_sequence, 1,
        "aborted writes must not leave an audit gap"
    );
}

#[test]
fn concurrent_orders_across_markets_cannot_double_spend_one_account() {
    let Some(db) = Database::new() else { return };
    let (hash, _) = db.account();
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = ["ECHO", "NOVA"]
        .into_iter()
        .map(|symbol| {
            let pool = db.pool.clone();
            let hash = hash.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                // Each purchase costs 84 SOL, so only one fits in the 100 SOL account.
                let request = order(symbol, 400);
                barrier.wait();
                pg_trading::execute_order(&pool, &hash, &request)
            })
        })
        .collect();
    let results: Vec<_> = handles
        .into_iter()
        .map(|task| task.join().unwrap())
        .collect();
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    let error = results.into_iter().find_map(Result::err).unwrap();
    assert_eq!(error.into_response().status().as_u16(), 422);
    db.assert_balanced();
}

#[test]
fn racing_different_bodies_with_one_key_commit_exactly_one_receipt() {
    let Some(db) = Database::new() else { return };
    let (hash, _) = db.account();
    let first = order("ECHO", 1);
    let second = OrderRequest {
        quantity: 2,
        ..first.clone()
    };
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = [first.clone(), second.clone()]
        .into_iter()
        .map(|request| {
            let pool = db.pool.clone();
            let hash = hash.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                (
                    request.clone(),
                    pg_trading::execute_order(&pool, &hash, &request),
                )
            })
        })
        .collect();
    let results: Vec<_> = handles
        .into_iter()
        .map(|task| task.join().unwrap())
        .collect();
    assert_eq!(
        results.iter().filter(|(_, result)| result.is_ok()).count(),
        1
    );
    let mut winner = None;
    for (request, result) in results {
        match result {
            Ok((receipt, _)) => winner = Some((request, receipt)),
            Err(error) => assert_eq!(error.into_response().status().as_u16(), 409),
        }
    }
    let (request, receipt) = winner.unwrap();
    let (replay, replayed) = pg_trading::execute_order(&db.pool, &hash, &request).unwrap();
    assert!(replayed);
    assert_eq!(replay.id, receipt.id);
    db.assert_balanced();
}

#[test]
fn committed_receipt_remains_recoverable_after_its_deadline() {
    let Some(db) = Database::new() else { return };
    let (hash, _) = db.account();
    let mut request = order("ECHO", 1);
    request.expires_at = mtl_service::now() + 2;
    let (receipt, replayed) = pg_trading::execute_order(&db.pool, &hash, &request).unwrap();
    assert!(!replayed);
    thread::sleep(Duration::from_secs(3));
    assert!(mtl_service::now() >= request.expires_at);
    let (replay, replayed) = pg_trading::execute_order(&db.pool, &hash, &request).unwrap();
    assert!(replayed);
    assert_eq!(replay.id, receipt.id);
    // An expired new intent must still be rejected, unlike a receipt lookup.
    request.idempotency_key = uuid::Uuid::new_v4().to_string();
    let error = pg_trading::execute_order(&db.pool, &hash, &request).unwrap_err();
    assert_eq!(error.into_response().status().as_u16(), 409);
    db.assert_balanced();
}
