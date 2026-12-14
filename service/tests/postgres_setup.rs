//! Run with MTL_TEST_DATABASE_URL pointing at a disposable PostgreSQL server.
//! The URL must use a local socket or loopback TCP with permission to create
//! test databases.

use mtl_service::{OrderRequest, QuoteRequest, Side, audit, pg, pg_audit, pg_trading};
use postgres::{Client, Config, NoTls};
use sha2::Digest;
use std::{
    path::Path,
    str::FromStr,
    sync::{Arc, Barrier},
    thread,
};

#[test]
fn postgres_baseline_is_atomic_and_reentrant() {
    let Ok(base_url) = std::env::var("MTL_TEST_DATABASE_URL") else {
        return;
    };
    let name = format!("mtl_test_{}", uuid::Uuid::new_v4().simple());
    let mut admin_config = Config::from_str(&base_url).unwrap();
    admin_config.dbname("postgres");
    let mut admin = admin_config.connect(NoTls).unwrap();
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .unwrap();

    let test_url = format!("{base_url} dbname={name}");
    let pool = pg::connect(&test_url, None, 2, true).unwrap();
    assert!(pg::verify_schema(&pool).is_err());
    {
        let mut connection = pool.get().unwrap();
        connection
            .batch_execute("CREATE TABLE accounts(id text)")
            .unwrap();
    }
    assert!(pg::migrate(&pool).is_err());
    {
        let mut connection = pool.get().unwrap();
        let migration_table: Option<String> = connection
            .query_one("SELECT to_regclass('schema_migrations')::text", &[])
            .unwrap()
            .get(0);
        assert!(
            migration_table.is_none(),
            "failed migration left partial schema"
        );
        connection.batch_execute("DROP TABLE accounts").unwrap();
    }
    pg::migrate(&pool).unwrap();
    pg::migrate(&pool).unwrap();
    pg::verify_schema(&pool).unwrap();
    {
        let mut connection = pool.get().unwrap();
        let version: i32 = connection
            .query_one("SELECT MAX(version) FROM schema_migrations", &[])
            .unwrap()
            .get(0);
        let markets: i64 = connection
            .query_one("SELECT COUNT(*) FROM markets", &[])
            .unwrap()
            .get(0);
        let artists: i64 = connection
            .query_one("SELECT COUNT(*) FROM artists", &[])
            .unwrap()
            .get(0);
        let has_index: bool = connection
            .query_one(
                "SELECT EXISTS(SELECT 1 FROM pg_indexes WHERE indexname='trades_symbol_time')",
                &[],
            )
            .unwrap()
            .get(0);
        assert_eq!((version, markets, artists, has_index), (6, 8, 5, true));
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

#[test]
fn plaintext_requires_explicit_local_test() {
    let url = "host=/tmp/mtl-nonexistent dbname=postgres sslmode=disable";
    assert!(pg::connect(url, None, 1, false).is_err());
    assert!(pg::connect("host=example.com sslmode=disable", None, 1, true).is_err());
    assert!(pg::connect("host=example.com sslmode=prefer", None, 1, false).is_err());
    assert!(pg::connect("host=example.com sslmode=require", None, 1, false).is_err());
}

#[test]
fn tls_requires_a_valid_ca_and_matching_hostname() {
    let (Ok(url), Ok(ca_file), Ok(wrong_host_url)) = (
        std::env::var("MTL_TEST_TLS_DATABASE_URL"),
        std::env::var("MTL_TEST_TLS_CA_FILE"),
        std::env::var("MTL_TEST_TLS_WRONG_HOST_URL"),
    ) else {
        return;
    };
    pg::connect(&url, Some(Path::new(&ca_file)), 1, false)
        .unwrap_or_else(|error| panic!("valid TLS connection failed: {error:?}"));
    assert!(pg::connect(&wrong_host_url, Some(Path::new(&ca_file)), 1, false).is_err());
}

#[test]
fn serializable_writes_prevent_double_spend() {
    let Ok(base_url) = std::env::var("MTL_TEST_DATABASE_URL") else {
        return;
    };
    let name = format!("mtl_test_{}", uuid::Uuid::new_v4().simple());
    let mut admin_config = Config::from_str(&base_url).unwrap();
    admin_config.dbname("postgres");
    let mut admin = admin_config.connect(NoTls).unwrap();
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .unwrap();
    let pool = pg::connect(&format!("{base_url} dbname={name}"), None, 2, true).unwrap();
    pg::migrate(&pool).unwrap();
    {
        let mut connection = pool.get().unwrap();
        connection
            .execute(
                "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES($1,$2,$3,$4)",
                &[&"a", &"hash", &100_i64, &0_i64],
            )
            .unwrap();
    }
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let pool = pool.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut first_attempt = true;
                pg::serializable(&pool, |tx| {
                    let cash: i64 = tx
                        .query_one("SELECT cash FROM accounts WHERE id=$1", &[&"a"])?
                        .get(0);
                    if first_attempt {
                        first_attempt = false;
                        barrier.wait();
                    }
                    if cash < 80 {
                        return Err(pg::WriteError::Domain("insufficient funds"));
                    }
                    tx.execute(
                        "UPDATE accounts SET cash=$1 WHERE id=$2",
                        &[&(cash - 80), &"a"],
                    )?;
                    Ok(())
                })
            })
        })
        .collect();
    let outcomes: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect();
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        outcomes
            .iter()
            .filter(|result| matches!(result, Err(pg::WriteError::Domain("insufficient funds"))))
            .count(),
        1
    );
    {
        let mut connection = pool.get().unwrap();
        let cash: i64 = connection
            .query_one("SELECT cash FROM accounts WHERE id='a'", &[])
            .unwrap()
            .get(0);
        assert_eq!(cash, 20);
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

fn disposable_database() -> Option<(Client, pg::PgPool, String)> {
    let base_url = std::env::var("MTL_TEST_DATABASE_URL").ok()?;
    let name = format!("mtl_test_{}", uuid::Uuid::new_v4().simple());
    let mut admin_config = Config::from_str(&base_url).unwrap();
    admin_config.dbname("postgres");
    let mut admin = admin_config.connect(NoTls).unwrap();
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .unwrap();
    let pool = pg::connect(&format!("{base_url} dbname={name}"), None, 2, true).unwrap();
    pg::migrate(&pool).unwrap();
    Some((admin, pool, name))
}

#[test]
fn serializable_writes_enforce_signup_cap() {
    let Some((mut admin, pool, name)) = disposable_database() else {
        return;
    };
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|index| {
            let pool = pool.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut first_attempt = true;
                pg::serializable(&pool, |tx| {
                    let count: i64 = tx.query_one("SELECT COUNT(*) FROM accounts", &[])?.get(0);
                    if first_attempt {
                        first_attempt = false;
                        barrier.wait();
                    }
                    if count >= 1 {
                        return Err(pg::WriteError::Domain("account cap"));
                    }
                    tx.execute(
                        "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES($1,$2,0,0)",
                        &[&format!("account-{index}"), &format!("hash-{index}")],
                    )?;
                    Ok(())
                })
            })
        })
        .collect();
    let outcomes: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect();
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        outcomes
            .iter()
            .filter(|result| {
                matches!(
                    result,
                    Err(pg::WriteError::Domain("account cap") | pg::WriteError::Busy)
                )
            })
            .count(),
        1
    );
    {
        let mut connection = pool.get().unwrap();
        let count: i64 = connection
            .query_one("SELECT COUNT(*) FROM accounts", &[])
            .unwrap()
            .get(0);
        assert_eq!(count, 1);
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

#[test]
fn serializable_writes_keep_audit_sequence_gap_free() {
    let Some((mut admin, pool, name)) = disposable_database() else {
        return;
    };
    {
        let mut connection = pool.get().unwrap();
        connection
            .execute(
                "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES('a','hash',0,0)",
                &[],
            )
            .unwrap();
    }
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|index| {
            let pool = pool.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let trade_id = format!("trade-{index}");
                let hash = format!("{:064x}", index + 1);
                let mut first_attempt = true;
                pg::serializable(&pool, |tx| {
                    let head = tx.query_opt(
                        "SELECT sequence,entry_hash FROM trade_audit WHERE account_id='a' ORDER BY sequence DESC LIMIT 1",
                        &[],
                    )?;
                    let (sequence, previous_hash) = match head {
                        Some(row) => (row.get::<_, i64>(0) + 1, row.get::<_, String>(1)),
                        None => (1, "0".repeat(64)),
                    };
                    if first_attempt {
                        first_attempt = false;
                        barrier.wait();
                    }
                    tx.execute(
                        "INSERT INTO trades(id,account_id,idempotency_key,request_json,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at) VALUES($1,'a',$2,'{}','ECHO','buy',1,1,0,1,0)",
                        &[&trade_id, &trade_id],
                    )?;
                    tx.execute(
                        "INSERT INTO trade_audit(account_id,sequence,trade_id,previous_hash,entry_hash) VALUES('a',$1,$2,$3,$4)",
                        &[&sequence, &trade_id, &previous_hash, &hash],
                    )?;
                    Ok::<(), pg::WriteError<()>>(())
                })
            })
        })
        .collect();
    let retries: u8 = handles
        .into_iter()
        .map(|handle| handle.join().unwrap().unwrap().1)
        .sum();
    assert!(
        retries >= 1,
        "concurrent audit appends did not exercise retry"
    );
    {
        let mut connection = pool.get().unwrap();
        let rows = connection
            .query(
                "SELECT sequence,previous_hash,entry_hash FROM trade_audit ORDER BY sequence",
                &[],
            )
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get::<_, i64>(0), 1);
        assert_eq!(rows[1].get::<_, i64>(0), 2);
        assert_eq!(rows[0].get::<_, String>(1), "0".repeat(64));
        assert_eq!(rows[1].get::<_, String>(1), rows[0].get::<_, String>(2));
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

#[test]
fn postgres_round_trip_preserves_balances_audit_and_outbox() {
    let Some((mut admin, pool, name)) = disposable_database() else {
        return;
    };
    let (token, account_id) = pg_trading::create_session(&pool, 1).unwrap();
    assert!(pg_trading::create_session(&pool, 1).is_err());
    let token_hash = format!("{:x}", sha2::Sha256::digest(token.as_bytes()));
    let buy_quote = pg_trading::quote(
        &pool,
        &token_hash,
        &QuoteRequest {
            symbol: "ECHO".into(),
            side: Side::Buy,
            quantity: 3,
        },
    )
    .unwrap();
    let buy_request = OrderRequest {
        symbol: "ECHO".into(),
        side: Side::Buy,
        quantity: 3,
        limit_lamports: buy_quote.total_lamports,
        expires_at: buy_quote.expires_at,
        idempotency_key: uuid::Uuid::new_v4().to_string(),
    };
    let (buy, replayed) = pg_trading::execute_order(&pool, &token_hash, &buy_request).unwrap();
    assert!(!replayed);
    let (retry, replayed) = pg_trading::execute_order(&pool, &token_hash, &buy_request).unwrap();
    assert!(replayed);
    assert_eq!(retry.id, buy.id);
    let sell_quote = pg_trading::quote(
        &pool,
        &token_hash,
        &QuoteRequest {
            symbol: "ECHO".into(),
            side: Side::Sell,
            quantity: 3,
        },
    )
    .unwrap();
    let sell_request = OrderRequest {
        symbol: "ECHO".into(),
        side: Side::Sell,
        quantity: 3,
        limit_lamports: sell_quote.total_lamports,
        expires_at: sell_quote.expires_at,
        idempotency_key: uuid::Uuid::new_v4().to_string(),
    };
    let (sell, replayed) = pg_trading::execute_order(&pool, &token_hash, &sell_request).unwrap();
    assert!(!replayed);
    {
        let mut connection = pool.get().unwrap();
        let cash: i64 = connection
            .query_one("SELECT cash FROM accounts WHERE id=$1", &[&account_id])
            .unwrap()
            .get(0);
        let market = connection
            .query_one(
                "SELECT supply,reserve FROM markets WHERE symbol='ECHO'",
                &[],
            )
            .unwrap();
        let supply: i64 = market.get(0);
        let reserve: i64 = market.get(1);
        let fees: i64 = connection
            .query_one(
                "SELECT COALESCE(SUM(fee_lamports),0)::bigint FROM trades WHERE account_id=$1",
                &[&account_id],
            )
            .unwrap()
            .get(0);
        assert_eq!((supply, reserve), (0, 0));
        assert_eq!(cash + reserve + fees, mtl_service::INITIAL_CASH as i64);
        let rows = connection.query("SELECT sequence,previous_hash,entry_hash FROM trade_audit WHERE account_id=$1 ORDER BY sequence", &[&account_id]).unwrap();
        assert_eq!(rows.len(), 2);
        let genesis = audit::genesis(&account_id);
        let first_hash = audit::entry_hash(&account_id, 1, &genesis, &buy);
        let second_hash = audit::entry_hash(&account_id, 2, &first_hash, &sell);
        assert_eq!(rows[0].get::<_, String>(1), genesis);
        assert_eq!(rows[0].get::<_, String>(2), first_hash);
        assert_eq!(rows[1].get::<_, String>(1), first_hash);
        assert_eq!(rows[1].get::<_, String>(2), second_hash);
        let outbox: i64 = connection
            .query_one("SELECT COUNT(*) FROM analytics_outbox", &[])
            .unwrap()
            .get(0);
        assert_eq!(outbox, 2);
        pg_audit::check_database(&mut *connection).unwrap();
        let page = pg_audit::page(&mut *connection, &account_id, 0, 2).unwrap();
        assert_eq!(page.entries.len(), 2);
    }
    let database_url = format!(
        "{} dbname={name}",
        std::env::var("MTL_TEST_DATABASE_URL").unwrap()
    );
    let audit_cli = env!("CARGO_BIN_EXE_mtl-audit");
    let check = std::process::Command::new(audit_cli)
        .arg("check-db")
        .env("MTL_DATABASE_URL", &database_url)
        .env("MTL_ALLOW_INSECURE_LOCAL_DB", "1")
        .output()
        .unwrap();
    assert!(
        check.status.success(),
        "{}",
        String::from_utf8_lossy(&check.stderr)
    );
    let export = std::process::Command::new(audit_cli)
        .args(["export", &account_id])
        .env("MTL_DATABASE_URL", &database_url)
        .env("MTL_ALLOW_INSECURE_LOCAL_DB", "1")
        .output()
        .unwrap();
    assert!(
        export.status.success(),
        "{}",
        String::from_utf8_lossy(&export.stderr)
    );
    let export_file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(export_file.path(), &export.stdout).unwrap();
    let verify = std::process::Command::new(audit_cli)
        .args(["verify", export_file.path().to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        verify.status.success(),
        "{}",
        String::from_utf8_lossy(&verify.stderr)
    );
    let checkpoint: audit::Checkpoint = serde_json::from_slice(&verify.stdout).unwrap();
    assert_eq!(checkpoint.sequence, 2);
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

#[test]
fn concurrent_orders_reprice_and_replay_once() {
    let Some((mut admin, pool, name)) = disposable_database() else {
        return;
    };
    let (first_token, _) = pg_trading::create_session(&pool, 10).unwrap();
    let (second_token, _) = pg_trading::create_session(&pool, 10).unwrap();
    let first_hash = format!("{:x}", sha2::Sha256::digest(first_token.as_bytes()));
    let second_hash = format!("{:x}", sha2::Sha256::digest(second_token.as_bytes()));
    let quote = pg_trading::quote(
        &pool,
        &first_hash,
        &QuoteRequest {
            symbol: "ECHO".into(),
            side: Side::Buy,
            quantity: 1,
        },
    )
    .unwrap();
    let requests = [first_hash.clone(), second_hash]
        .into_iter()
        .map(|hash| {
            (
                hash,
                OrderRequest {
                    symbol: "ECHO".into(),
                    side: Side::Buy,
                    quantity: 1,
                    limit_lamports: quote.total_lamports,
                    expires_at: quote.expires_at,
                    idempotency_key: uuid::Uuid::new_v4().to_string(),
                },
            )
        })
        .collect::<Vec<_>>();
    let barrier = Arc::new(Barrier::new(2));
    let handles = requests
        .into_iter()
        .map(|(hash, request)| {
            let pool = pool.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                pg_trading::execute_order(&pool, &hash, &request)
            })
        })
        .collect::<Vec<_>>();
    let outcomes = handles
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    let retry_quote = pg_trading::quote(
        &pool,
        &first_hash,
        &QuoteRequest {
            symbol: "NOVA".into(),
            side: Side::Buy,
            quantity: 1,
        },
    )
    .unwrap();
    let retry_request = OrderRequest {
        symbol: "NOVA".into(),
        side: Side::Buy,
        quantity: 1,
        limit_lamports: retry_quote.total_lamports,
        expires_at: retry_quote.expires_at,
        idempotency_key: uuid::Uuid::new_v4().to_string(),
    };
    let barrier = Arc::new(Barrier::new(2));
    let handles = (0..2)
        .map(|_| {
            let pool = pool.clone();
            let hash = first_hash.clone();
            let request = retry_request.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                pg_trading::execute_order(&pool, &hash, &request)
            })
        })
        .collect::<Vec<_>>();
    let mut receipts = handles
        .into_iter()
        .map(|handle| handle.join().unwrap().unwrap())
        .collect::<Vec<_>>();
    receipts.sort_by_key(|(_, replayed)| *replayed);
    assert_eq!(receipts[0].0.id, receipts[1].0.id);
    assert!(!receipts[0].1);
    assert!(receipts[1].1);
    {
        let mut connection = pool.get().unwrap();
        let echo_supply: i64 = connection
            .query_one("SELECT supply FROM markets WHERE symbol='ECHO'", &[])
            .unwrap()
            .get(0);
        let nova_supply: i64 = connection
            .query_one("SELECT supply FROM markets WHERE symbol='NOVA'", &[])
            .unwrap()
            .get(0);
        let trades: i64 = connection
            .query_one("SELECT COUNT(*) FROM trades", &[])
            .unwrap()
            .get(0);
        assert_eq!((echo_supply, nova_supply, trades), (1, 1, 2));
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

#[tokio::test]
async fn postgres_http_core_flow() {
    use axum::{
        Router,
        body::Body,
        http::{Method, Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    async fn call(
        app: Router,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json");
        if let Some(token) = token {
            builder = builder.header("authorization", format!("Bearer {token}"));
        }
        let response = app
            .oneshot(builder.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    let Some((mut admin, pool, name)) = tokio::task::spawn_blocking(disposable_database)
        .await
        .unwrap()
    else {
        return;
    };
    let state = pg_trading::PgAppState::new(pool.clone(), 10).unwrap();
    let app = pg_trading::router(state);
    assert_eq!(
        call(app.clone(), Method::GET, "/readyz", None, json!({}))
            .await
            .0,
        StatusCode::OK
    );
    let (status, markets) =
        call(app.clone(), Method::GET, "/api/v1/markets", None, json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(markets["markets"].as_array().unwrap().len(), 8);
    let (status, artists) =
        call(app.clone(), Method::GET, "/api/v1/artists", None, json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(artists["artists"].as_array().unwrap().len(), 5);
    let (status, artist) = call(
        app.clone(),
        Method::GET,
        "/api/v1/artists/KINJI",
        None,
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(artist["artist"]["symbol"], "KINJI");
    let (status, session) = call(
        app.clone(),
        Method::POST,
        "/api/v1/sessions",
        None,
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let token = session["token"].as_str().unwrap();
    let (status, profile) = call(
        app.clone(),
        Method::GET,
        "/api/v1/profile",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profile["profile"]["display_name"], "New supporter");
    let (status, profile) = call(
        app.clone(),
        Method::PUT,
        "/api/v1/profile",
        Some(token),
        json!({"display_name":"Ada","bio":"Music fan"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profile["profile"]["display_name"], "Ada");
    let (status, _) = call(
        app.clone(),
        Method::PUT,
        "/api/v1/profile",
        Some(token),
        json!({"display_name":"","bio":"Invalid"}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, profile) = call(
        app.clone(),
        Method::GET,
        "/api/v1/profile",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profile["profile"]["display_name"], "Ada");
    let artist_input = json!({
        "symbol":"TEST","name":"Test Artist","genre":"Jazz",
        "description":"A local test artist"
    });
    let (status, created_artist) = call(
        app.clone(),
        Method::POST,
        "/api/v1/artists",
        Some(token),
        artist_input.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created_artist["artist"]["symbol"], "TEST");
    let (status, replay_artist) = call(
        app.clone(),
        Method::POST,
        "/api/v1/artists",
        Some(token),
        artist_input,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay_artist["artist"]["symbol"], "TEST");
    let artist_update = json!({
        "name":"Renamed Artist","genre":"Jazz","description":"Updated",
        "bio":"A bio","image_url":"","website_url":"","music_url":"",
        "featured_release_id":null
    });
    let (status, updated_artist) = call(
        app.clone(),
        Method::PUT,
        "/api/v1/artists/TEST",
        Some(token),
        artist_update,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated_artist["artist"]["name"], "Renamed Artist");
    let release_input = json!({
        "title":"First release","description":"A song",
        "preview_url":"https://example.com/song.mp3",
        "idempotency_key":uuid::Uuid::new_v4().to_string()
    });
    let (status, release) = call(
        app.clone(),
        Method::POST,
        "/api/v1/artists/TEST/releases",
        Some(token),
        release_input.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, replay_release) = call(
        app.clone(),
        Method::POST,
        "/api/v1/artists/TEST/releases",
        Some(token),
        release_input,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay_release["release"]["id"], release["release"]["id"]);
    let (status, featured) = call(
        app.clone(), Method::PUT, "/api/v1/artists/TEST", Some(token),
        json!({"name":"Renamed Artist","genre":"Jazz","description":"Updated","bio":"A bio","image_url":"","website_url":"","music_url":"","featured_release_id":release["release"]["id"]}),
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        featured["artist"]["featured_release_id"],
        release["release"]["id"]
    );
    let (status, detail) = call(
        app.clone(),
        Method::GET,
        "/api/v1/artists/TEST",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["featured_release"]["id"], release["release"]["id"]);
    let (status, followed) = call(
        app.clone(),
        Method::PUT,
        "/api/v1/artists/TEST/follow",
        Some(token),
        json!({"following":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(followed["following"], true);
    let (status, feed) = call(
        app.clone(),
        Method::GET,
        "/api/v1/feed",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(feed["following"].as_array().unwrap().len(), 1);
    assert_eq!(feed["releases"][0]["id"], release["release"]["id"]);
    let (status, other_session) = call(
        app.clone(),
        Method::POST,
        "/api/v1/sessions",
        None,
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let other_token = other_session["token"].as_str().unwrap();
    let (status, _) = call(app.clone(), Method::GET, "/api/v1/account", None, json!({})).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = call(
        app.clone(), Method::PUT, "/api/v1/artists/TEST", Some(other_token),
        json!({"name":"Hijack","genre":"Jazz","description":"No","bio":"","image_url":"","website_url":"","music_url":"","featured_release_id":null}),
    ).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, feed) = call(
        app.clone(),
        Method::GET,
        "/api/v1/feed",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(feed["following"].as_array().unwrap().len(), 1);
    let (status, followed) = call(
        app.clone(),
        Method::PUT,
        "/api/v1/artists/KINJI/follow",
        Some(token),
        json!({"following":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(followed["following"], true);
    let (status, feed) = call(
        app.clone(),
        Method::GET,
        "/api/v1/feed",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(feed["following"].as_array().unwrap().len(), 2);
    let (status, quote) = call(
        app.clone(),
        Method::POST,
        "/api/v1/quotes",
        Some(token),
        json!({"symbol":"ECHO","side":"buy","quantity":1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let request = json!({
        "symbol":"ECHO","side":"buy","quantity":1,
        "limit_lamports":quote["total_lamports"],"expires_at":quote["expires_at"],
        "idempotency_key":uuid::Uuid::new_v4().to_string(),
    });
    let (status, trade) = call(
        app.clone(),
        Method::POST,
        "/api/v1/orders",
        Some(token),
        request.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, replay) = call(
        app.clone(),
        Method::POST,
        "/api/v1/orders",
        Some(token),
        request.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(trade["id"], replay["id"]);
    let mut changed = request;
    changed["quantity"] = json!(2);
    let (status, _) = call(
        app.clone(),
        Method::POST,
        "/api/v1/orders",
        Some(token),
        changed,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, sell_quote) = call(
        app.clone(),
        Method::POST,
        "/api/v1/quotes",
        Some(other_token),
        json!({"symbol":"ECHO","side":"sell","quantity":1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(
        app.clone(),
        Method::POST,
        "/api/v1/orders",
        Some(other_token),
        json!({
            "symbol":"ECHO","side":"sell","quantity":1,
            "limit_lamports":sell_quote["total_lamports"],
            "expires_at":sell_quote["expires_at"],
            "idempotency_key":uuid::Uuid::new_v4().to_string()
        }),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, account) = call(
        app.clone(),
        Method::GET,
        "/api/v1/account",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        account["cash_lamports"].as_u64().unwrap() + quote["total_lamports"].as_u64().unwrap(),
        mtl_service::INITIAL_CASH
    );
    assert_eq!(account["holdings"][0]["quantity"], 1);
    assert_eq!(account["performance"]["history_complete"], true);
    assert_eq!(
        account["holdings"][0]["cost_basis_lamports"],
        quote["total_lamports"]
    );
    let (status, audit_page) = call(
        app.clone(),
        Method::GET,
        "/api/v1/audit",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(audit_page["entries"].as_array().unwrap().len(), 1);
    let (status, orders) = call(
        app.clone(),
        Method::GET,
        "/api/v1/orders",
        Some(token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(orders["orders"].as_array().unwrap().len(), 1);
    let (status, other_orders) = call(
        app.clone(),
        Method::GET,
        "/api/v1/orders",
        Some(other_token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(other_orders["orders"].as_array().unwrap().is_empty());
    let (status, other_audit) = call(
        app.clone(),
        Method::GET,
        "/api/v1/audit",
        Some(other_token),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(other_audit["entries"].as_array().unwrap().is_empty());
    drop(app);
    tokio::task::spawn_blocking(move || {
        drop(pool);
        admin
            .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
            .unwrap();
    })
    .await
    .unwrap();
}
