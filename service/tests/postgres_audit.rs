//! Audit regressions against a disposable database, including the real startup path.
use mtl_service::{OrderRequest, Side, Trade, audit, pg, pg_audit, pg_trading};
use postgres::{Client, Config, NoTls};
use sha2::Digest;
use std::{
    io::{BufRead, BufReader, Cursor},
    process::{Child, Command, Stdio},
    str::FromStr,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

struct Database {
    admin: Client,
    pool: Option<pg::PgPool>,
    name: String,
    url: String,
}

impl Database {
    fn new() -> Option<Self> {
        let base = std::env::var("MTL_TEST_DATABASE_URL").ok()?;
        let name = format!("mtl_audit_test_{}", uuid::Uuid::new_v4().simple());
        let mut config = Config::from_str(&base).unwrap();
        config.dbname("postgres");
        let mut admin = config.connect(NoTls).unwrap();
        admin
            .batch_execute(&format!("CREATE DATABASE {name}"))
            .unwrap();
        let url = format!("{base} dbname={name}");
        let pool = pg::connect(&url, None, 2, true).unwrap();
        pg::migrate(&pool).unwrap();
        Some(Self {
            admin,
            pool: Some(pool),
            name,
            url,
        })
    }

    fn pool(&self) -> &pg::PgPool {
        self.pool.as_ref().unwrap()
    }

    fn session(&self) -> (String, String) {
        let (token, account) = pg_trading::create_session(self.pool(), 10).unwrap();
        (
            format!("{:x}", sha2::Sha256::digest(token.as_bytes())),
            account,
        )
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

struct Service(Child);

impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn trade(pool: &pg::PgPool, hash: &str, side: Side) -> Trade {
    pg_trading::execute_order(
        pool,
        hash,
        &OrderRequest {
            symbol: "ECHO".into(),
            limit_lamports: if side == Side::Buy { u64::MAX } else { 0 },
            side,
            quantity: 1,
            expires_at: mtl_service::now() + 60,
            idempotency_key: uuid::Uuid::new_v4().to_string(),
        },
    )
    .unwrap()
    .0
}

#[test]
fn startup_uses_one_snapshot_while_another_instance_commits() {
    let Some(database) = Database::new() else {
        return;
    };
    let (_, account) = database.session();
    let mut writer = database.pool().get().unwrap();
    let mut tx = writer.transaction().unwrap();
    // Startup can count trades but must wait before counting the audit journal.
    // This coordinates the race using database locks rather than timing sleeps.
    tx.batch_execute("LOCK TABLE trade_audit IN ACCESS EXCLUSIVE MODE")
        .unwrap();
    let application = format!("mtl_startup_{}", uuid::Uuid::new_v4().simple());
    let mut process = Service(
        Command::new(env!("CARGO_BIN_EXE_mtl-service"))
            .env(
                "MTL_DATABASE_URL",
                format!("{} application_name={application}", database.url),
            )
            .env("MTL_ALLOW_INSECURE_LOCAL_DB", "1")
            .env("MTL_DATABASE_POOL_SIZE", "1")
            .env("MTL_MAX_ACCOUNTS", "10")
            .env("MTL_BIND", "127.0.0.1:0")
            .env("RUST_LOG", "mtl_service=info")
            .env_remove("MTL_METRICS_BIND")
            .env_remove("MTL_DATABASE_CA_FILE")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let (started, messages) = mpsc::channel();
    let stdout = process.0.stdout.take().unwrap();
    let output = thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line.contains("MTL trading service started") {
                let _ = started.send(());
                break;
            }
        }
    });
    let mut observer = database.pool().get().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let blocked: bool = observer.query_one(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND query LIKE '%COUNT(*) FROM trade_audit%')",
            &[&application],
        ).unwrap().get(0);
        if blocked {
            break;
        }
        assert!(
            process.0.try_wait().unwrap().is_none(),
            "service exited before audit verification"
        );
        assert!(
            Instant::now() < deadline,
            "startup never reached the blocked audit query"
        );
        thread::sleep(Duration::from_millis(10));
    }
    drop(observer);
    let receipt = Trade {
        id: uuid::Uuid::new_v4().to_string(),
        symbol: "ECHO".into(),
        side: "buy".into(),
        quantity: 1,
        gross_lamports: 500_000,
        fee_lamports: 25_000,
        total_lamports: 525_000,
        created_at: mtl_service::now(),
    };
    let genesis = audit::genesis(&account);
    let hash = audit::entry_hash(&account, 1, &genesis, &receipt);
    let request = OrderRequest {
        symbol: receipt.symbol.clone(),
        side: Side::Buy,
        quantity: 1,
        limit_lamports: 525_000,
        expires_at: receipt.created_at + 30,
        idempotency_key: uuid::Uuid::new_v4().to_string(),
    };
    tx.execute(
        "UPDATE accounts SET cash=cash-525000 WHERE id=$1",
        &[&account],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO holdings(account_id,symbol,quantity) VALUES($1,'ECHO',1)",
        &[&account],
    )
    .unwrap();
    tx.execute(
        "UPDATE markets SET supply=1,reserve=500000 WHERE symbol='ECHO'",
        &[],
    )
    .unwrap();
    tx.execute("INSERT INTO trades(id,account_id,idempotency_key,request_json,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at) VALUES($1,$2,$3,$4,'ECHO','buy',1,500000,25000,525000,$5)",
        &[&receipt.id,&account,&request.idempotency_key,&serde_json::to_string(&request).unwrap(),&(receipt.created_at as i64)]).unwrap();
    tx.execute("INSERT INTO trade_audit(account_id,sequence,trade_id,previous_hash,entry_hash) VALUES($1,1,$2,$3,$4)",
        &[&account,&receipt.id,&genesis,&hash]).unwrap();
    let payload = serde_json::json!({"event_id":receipt.id,"schema_version":1,"source":"paper","type":"trade.executed","market":"ECHO","occurred_at_ms":receipt.created_at*1000,"side":"buy","quantity":"1","gross_lamports":"500000","fee_lamports":"25000","total_lamports":"525000","supply_after":"1"});
    tx.execute("INSERT INTO analytics_outbox(event_id,schema_version,event_type,occurred_at_ms,payload_json) VALUES($1,1,'trade.executed',$2,$3)",
        &[&receipt.id,&((receipt.created_at*1000) as i64),&payload.to_string()]).unwrap();
    tx.commit().unwrap();
    drop(writer);
    assert!(
        messages.recv_timeout(Duration::from_secs(10)).is_ok(),
        "healthy database failed service startup after a concurrent commit"
    );
    output.join().unwrap();
    pg_audit::verify(database.pool()).unwrap();
}

#[test]
fn audit_rejects_tampering_and_future_schema_without_mutating_them() {
    let Some(database) = Database::new() else {
        return;
    };
    let (hash, account) = database.session();
    let receipt = trade(database.pool(), &hash, Side::Buy);
    let mut db = database.pool().get().unwrap();
    assert!(
        db.execute("UPDATE trade_audit SET entry_hash=$1", &[&"0".repeat(64)])
            .is_err()
    );
    assert!(db.execute("DELETE FROM trade_audit", &[]).is_err());
    pg_audit::verify(database.pool()).unwrap();
    db.execute("UPDATE trades SET quantity=2 WHERE id=$1", &[&receipt.id])
        .unwrap();
    assert!(pg_audit::verify(database.pool()).is_err());
    db.execute("UPDATE trades SET quantity=1 WHERE id=$1", &[&receipt.id])
        .unwrap();
    pg_audit::verify(database.pool()).unwrap();
    db.execute("INSERT INTO schema_migrations(version) VALUES(6)", &[])
        .unwrap();
    assert!(pg_audit::verify(database.pool()).is_err());
    assert!(pg::verify_schema(database.pool()).is_err());
    let version: i32 = db
        .query_one("SELECT MAX(version) FROM schema_migrations", &[])
        .unwrap()
        .get(0);
    assert_eq!(version, 6);
    assert_eq!(
        pg_audit::checkpoint(&mut *db, &account).unwrap().sequence,
        1
    );
}

#[test]
fn pagination_keeps_a_frozen_checkpoint_after_new_trades() {
    let Some(database) = Database::new() else {
        return;
    };
    let (hash, account) = database.session();
    for index in 0..=audit::PAGE_SIZE {
        trade(
            database.pool(),
            &hash,
            if index % 2 == 0 {
                Side::Buy
            } else {
                Side::Sell
            },
        );
    }
    let mut db = database.pool().get().unwrap();
    let through = audit::PAGE_SIZE + 1;
    let first = pg_audit::page(&mut *db, &account, 0, through).unwrap();
    let checkpoint = first.checkpoint.clone();
    assert_eq!(first.entries.len() as u64, audit::PAGE_SIZE);
    assert!(first.has_more);
    trade(database.pool(), &hash, Side::Sell);
    let last = pg_audit::page(&mut *db, &account, audit::PAGE_SIZE, through).unwrap();
    assert_eq!(last.entries.len(), 1);
    assert!(!last.has_more);
    assert_eq!(last.checkpoint, checkpoint);
    let jsonl = format!(
        "{}\n{}\n",
        serde_json::to_string(&first).unwrap(),
        serde_json::to_string(&last).unwrap()
    );
    assert_eq!(
        audit::verify(Cursor::new(jsonl), Some(&checkpoint)).unwrap(),
        checkpoint
    );
    assert_eq!(
        pg_audit::checkpoint(&mut *db, &account).unwrap().sequence,
        through + 1
    );
    assert!(pg_audit::page(&mut *db, &account, through + 1, through).is_err());
    assert!(pg_audit::page(&mut *db, &account, 0, through + 2).is_err());
}
