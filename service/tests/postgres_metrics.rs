//! Disposable PostgreSQL tests for contention observations and scrape recovery.
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use mtl_service::{pg, pg_trading};
use postgres::{Client, Config, NoTls};
use std::{
    str::FromStr,
    time::{Duration, Instant},
};
use tower::ServiceExt;

struct Database {
    admin: Client,
    name: String,
    pool: Option<pg::PgPool>,
}

impl Database {
    fn new(size: u32) -> Option<Self> {
        let base = std::env::var("MTL_TEST_DATABASE_URL").ok()?;
        let name = format!("mtl_metrics_{}", uuid::Uuid::new_v4().simple());
        let mut config = Config::from_str(&base).unwrap();
        config.dbname("postgres");
        let mut admin = config.connect(NoTls).unwrap();
        admin
            .batch_execute(&format!("CREATE DATABASE {name}"))
            .unwrap();
        let pool = pg::connect(&format!("{base} dbname={name}"), None, size, true).unwrap();
        pg::migrate(&pool).unwrap();
        Some(Self {
            admin,
            name,
            pool: Some(pool),
        })
    }

    fn pool(&self) -> &pg::PgPool {
        self.pool.as_ref().unwrap()
    }
}

impl Drop for Database {
    fn drop(&mut self) {
        drop(self.pool.take());
        let _ = self
            .admin
            .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", self.name));
    }
}

fn exposition(pool: &pg::PgPool) -> String {
    let mut out = String::new();
    pool.render_pool_metrics(&mut out);
    pool.metrics().render(&mut out);
    out
}

fn sample(out: &str, series: &str) -> f64 {
    out.lines()
        .find_map(|line| line.strip_prefix(series)?.strip_prefix(' '))
        .unwrap_or_else(|| panic!("missing series: {series}"))
        .parse()
        .unwrap()
}

#[test]
fn retries_classify_errors_and_roll_back_each_failed_attempt() {
    let Some(db) = Database::new(2) else {
        return;
    };
    let pool = db.pool();
    pool.get()
        .unwrap()
        .batch_execute("CREATE TABLE effects(value text)")
        .unwrap();
    for (code, reason) in [("40001", "serialization"), ("40P01", "deadlock")] {
        let mut attempts = 0;
        let (_, retries) = pg::serializable::<_, ()>(pool, |tx| {
            attempts += 1;
            tx.execute("INSERT INTO effects VALUES ('private-effect')", &[])?;
            if attempts == 1 {
                tx.batch_execute(&format!(
                    "DO $$ BEGIN RAISE EXCEPTION 'private failure' USING ERRCODE='{code}'; END $$"
                ))?;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!((attempts, retries), (2, 1));
        assert_eq!(
            sample(
                &exposition(pool),
                &format!("mtl_db_tx_retries_total{{reason=\"{reason}\"}}")
            ),
            1.0
        );
    }
    let count: i64 = pool
        .get()
        .unwrap()
        .query_one("SELECT count(*) FROM effects", &[])
        .unwrap()
        .get(0);
    assert_eq!(count, 2, "failed attempts must not commit side effects");
    let out = exposition(pool);
    assert!(!out.contains("private-effect"));
    assert!(!out.contains("private failure"));
}

#[test]
fn exhausted_retries_and_domain_errors_keep_accurate_counters() {
    let Some(db) = Database::new(2) else {
        return;
    };
    let pool = db.pool();
    pool.get()
        .unwrap()
        .batch_execute("CREATE TABLE effects(value text)")
        .unwrap();
    for (code, reason) in [("40001", "serialization"), ("40P01", "deadlock")] {
        let mut attempts = 0;
        let result = pg::serializable::<(), ()>(pool, |tx| {
            attempts += 1;
            tx.execute("INSERT INTO effects VALUES ('rolled-back')", &[])?;
            tx.batch_execute(&format!(
                "DO $$ BEGIN RAISE EXCEPTION 'retry' USING ERRCODE='{code}'; END $$"
            ))?;
            Ok(())
        });
        assert!(matches!(result, Err(pg::WriteError::Busy)));
        assert_eq!(attempts, 3);
        assert_eq!(
            sample(
                &exposition(pool),
                &format!("mtl_db_tx_retries_total{{reason=\"{reason}\"}}")
            ),
            2.0
        );
    }
    let mut attempts = 0;
    let result = pg::serializable::<(), _>(pool, |tx| {
        attempts += 1;
        tx.execute("INSERT INTO effects VALUES ('domain-rejection')", &[])?;
        Err(pg::WriteError::Domain("private-account-denied"))
    });
    assert!(matches!(
        result,
        Err(pg::WriteError::Domain("private-account-denied"))
    ));
    assert_eq!(attempts, 1);
    let mut attempts = 0;
    let result = pg::serializable::<(), _>(pool, |tx| {
        attempts += 1;
        tx.execute("INSERT INTO effects VALUES ('eventually-denied')", &[])?;
        if attempts == 1 {
            tx.batch_execute("DO $$ BEGIN RAISE EXCEPTION 'retry' USING ERRCODE='40001'; END $$")?;
        }
        Err(pg::WriteError::Domain("private-account-denied"))
    });
    assert!(matches!(
        result,
        Err(pg::WriteError::Domain("private-account-denied"))
    ));
    assert_eq!(attempts, 2);
    let result = pg::serializable::<_, ()>(pool, |tx| {
        tx.query_one("SELECT 1 / 0", &[])?;
        Ok(())
    });
    assert!(matches!(result, Err(pg::WriteError::Database(_))));
    let out = exposition(pool);
    for (reason, expected) in [("serialization", 3.0), ("deadlock", 2.0)] {
        assert_eq!(
            sample(
                &out,
                &format!("mtl_db_tx_retries_total{{reason=\"{reason}\"}}")
            ),
            expected
        );
    }
    assert!(!out.contains("private-account-denied"));
    let count: i64 = pool
        .get()
        .unwrap()
        .query_one("SELECT count(*) FROM effects", &[])
        .unwrap()
        .get(0);
    assert_eq!(count, 0);
}

#[test]
fn commit_time_serialization_errors_are_observed_and_retried() {
    let Some(db) = Database::new(2) else {
        return;
    };
    let pool = db.pool();
    pool.get()
        .unwrap()
        .batch_execute(
            "
        CREATE TABLE effects(value text);
        CREATE SEQUENCE commit_attempt;
        CREATE FUNCTION fail_first_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF nextval('commit_attempt') = 1 THEN
                RAISE EXCEPTION 'commit retry' USING ERRCODE = '40001';
            END IF;
            RETURN NEW;
        END $$;
        CREATE CONSTRAINT TRIGGER fail_once AFTER INSERT ON effects
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_first_commit();
    ",
        )
        .unwrap();
    let (_, retries) = pg::serializable::<_, ()>(pool, |tx| {
        tx.execute("INSERT INTO effects VALUES ('committed')", &[])?;
        Ok(())
    })
    .unwrap();
    assert_eq!(retries, 1);
    assert_eq!(
        sample(
            &exposition(pool),
            "mtl_db_tx_retries_total{reason=\"serialization\"}"
        ),
        1.0
    );
    let count: i64 = pool
        .get()
        .unwrap()
        .query_one("SELECT count(*) FROM effects", &[])
        .unwrap()
        .get(0);
    assert_eq!(count, 1);
}

async fn request(app: &Router, path: &str, token: Option<&str>) -> (StatusCode, String) {
    let mut builder = Request::get(path);
    if let Some(token) = token {
        builder = builder.header("Authorization", format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

#[test]
fn saturation_still_exposes_shared_pool_metrics_without_private_identifiers() {
    let Some(db) = Database::new(1) else {
        return;
    };
    let pool = db.pool();
    let (token, id) = pg_trading::create_session(pool, 10).unwrap();
    let state = pg_trading::PgAppState::new(pool.clone(), 10).unwrap();
    let app = pg_trading::router(state.clone());
    let metrics = pg_trading::metrics_router(state);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    assert_eq!(
        runtime
            .block_on(request(&app, "/api/v1/account", Some(&token)))
            .0,
        StatusCode::OK
    );
    assert_eq!(
        runtime
            .block_on(request(&app, "/api/v1/artists/PRIVATE-SYMBOL", None))
            .0,
        StatusCode::NOT_FOUND
    );
    // Standalone helpers and routers must share the same observations.
    let mut attempts = 0;
    pg::serializable::<_, ()>(pool, |tx| {
        attempts += 1;
        if attempts == 1 {
            tx.batch_execute("DO $$ BEGIN RAISE EXCEPTION 'retry' USING ERRCODE='40001'; END $$")?;
        }
        Ok(())
    })
    .unwrap();
    let before = sample(&exposition(pool), "mtl_db_pool_wait_seconds_count");
    let held = pool.get().unwrap();
    let started = Instant::now();
    let (status, out) = runtime.block_on(request(&metrics, "/metrics", None));
    assert_eq!(status, StatusCode::OK);
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "saturation scrape must respect the checkout timeout"
    );
    assert_eq!(
        sample(&out, "mtl_db_pool_connections{state=\"in_use\"}"),
        1.0
    );
    assert_eq!(sample(&out, "mtl_db_pool_connections{state=\"idle\"}"), 0.0);
    assert_eq!(sample(&out, "mtl_db_pool_wait_seconds_count"), before + 2.0);
    assert!(sample(&out, "mtl_db_pool_wait_seconds_sum") >= 0.9);
    assert_eq!(sample(&out, "mtl_db_aggregate_scrape_success"), 0.0);
    assert!(!out.lines().any(|line| line.starts_with("mtl_accounts ")));
    assert!(
        !out.lines()
            .any(|line| line.starts_with("mtl_trades_total "))
    );
    assert_eq!(
        sample(&out, "mtl_db_tx_retries_total{reason=\"serialization\"}"),
        1.0
    );
    assert_eq!(
        sample(
            &out,
            "mtl_http_requests_total{route=\"/api/v1/account\",method=\"GET\",status=\"200\"}"
        ),
        1.0
    );
    for private in [&token, &id, "PRIVATE-SYMBOL"] {
        assert!(!out.contains(private));
    }
    drop(held);
    let (status, recovered) = runtime.block_on(request(&metrics, "/metrics", None));
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        sample(&recovered, "mtl_db_pool_connections{state=\"idle\"}"),
        1.0
    );
    assert_eq!(
        sample(&recovered, "mtl_db_pool_connections{state=\"in_use\"}"),
        0.0
    );
    assert_eq!(sample(&recovered, "mtl_db_aggregate_scrape_success"), 1.0);
    assert_eq!(sample(&recovered, "mtl_accounts"), 1.0);
}
