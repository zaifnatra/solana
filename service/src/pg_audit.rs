//! PostgreSQL snapshot and audit export using the existing hash format.

use crate::{
    Trade,
    audit::{self, AuditResult, Checkpoint, Entry, Page},
};
use postgres::{GenericClient, IsolationLevel, Row};

/// Verify a live database from one stable snapshot. Startup and offline checks
/// must see receipts and their audit entries at the same committed point.
pub fn verify(pool: &crate::pg::PgPool) -> AuditResult<()> {
    let mut db = pool.get()?;
    let mut tx = db
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()?;
    check_database(&mut tx)?;
    tx.commit()?;
    Ok(())
}

fn amount(row: &Row, index: usize) -> AuditResult<u64> {
    let value: i64 = row.try_get(index)?;
    Ok(u64::try_from(value)?)
}

fn stored(value: u64) -> AuditResult<i64> {
    Ok(i64::try_from(value)?)
}

pub fn checkpoint(db: &mut impl GenericClient, account: &str) -> AuditResult<Checkpoint> {
    let exists: bool = db
        .query_one(
            "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=$1)",
            &[&account],
        )?
        .get(0);
    if !exists {
        return Err("unknown account".into());
    }
    let head = db.query_opt(
        "SELECT sequence,entry_hash FROM trade_audit WHERE account_id=$1 ORDER BY sequence DESC LIMIT 1",
        &[&account],
    )?;
    let (sequence, hash) = match head {
        Some(row) => (amount(&row, 0)?, row.try_get(1)?),
        None => (0, audit::genesis(account)),
    };
    let checkpoint = Checkpoint {
        version: 1,
        account_id: account.into(),
        sequence,
        hash,
    };
    audit::validate_checkpoint(&checkpoint)?;
    Ok(checkpoint)
}

fn hash_at(db: &mut impl GenericClient, account: &str, sequence: u64) -> AuditResult<String> {
    if sequence == 0 {
        return Ok(audit::genesis(account));
    }
    Ok(db
        .query_one(
            "SELECT entry_hash FROM trade_audit WHERE account_id=$1 AND sequence=$2",
            &[&account, &stored(sequence)?],
        )?
        .get(0))
}

pub fn page(
    db: &mut impl GenericClient,
    account: &str,
    after: u64,
    through: u64,
) -> AuditResult<Page> {
    let head = checkpoint(db, account)?;
    if after > through || through > head.sequence {
        return Err("invalid audit range".into());
    }
    let checkpoint = Checkpoint {
        sequence: through,
        hash: hash_at(db, account, through)?,
        ..head
    };
    let end = after.saturating_add(audit::PAGE_SIZE).min(through);
    let rows = db.query(
        "SELECT a.sequence,a.previous_hash,a.entry_hash,t.id,t.symbol,t.side,t.quantity,t.gross_lamports,t.fee_lamports,t.total_lamports,t.created_at FROM trade_audit a JOIN trades t ON t.id=a.trade_id AND t.account_id=a.account_id WHERE a.account_id=$1 AND a.sequence>$2 AND a.sequence<=$3 ORDER BY a.sequence",
        &[&account, &stored(after)?, &stored(end)?],
    )?;
    let entries = rows
        .iter()
        .map(|row| -> AuditResult<Entry> {
            Ok(Entry {
                sequence: amount(row, 0)?,
                previous_hash: row.try_get(1)?,
                hash: row.try_get(2)?,
                trade: Trade {
                    id: row.try_get(3)?,
                    symbol: row.try_get(4)?,
                    side: row.try_get(5)?,
                    quantity: amount(row, 6)?,
                    gross_lamports: amount(row, 7)?,
                    fee_lamports: amount(row, 8)?,
                    total_lamports: amount(row, 9)?,
                    created_at: amount(row, 10)?,
                },
            })
        })
        .collect::<AuditResult<Vec<_>>>()?;
    if entries.len() as u64 != end - after {
        return Err("audit sequence gap or missing receipt".into());
    }
    let mut previous = hash_at(db, account, after)?;
    for (offset, entry) in entries.iter().enumerate() {
        audit::validate_entry(account, after + offset as u64 + 1, &previous, entry)?;
        previous.clone_from(&entry.hash);
    }
    if end == through && previous != checkpoint.hash {
        return Err("audit checkpoint mismatch".into());
    }
    Ok(Page {
        checkpoint,
        after,
        entries,
        next_after: end,
        has_more: end < through,
    })
}

/// Verify all receipts and chains. The caller must retain a stable snapshot;
/// use [`verify`] when checking a live database through its connection pool.
pub fn check_database(db: &mut impl GenericClient) -> AuditResult<()> {
    let version: i32 = db
        .query_one(
            "SELECT COALESCE(MAX(version),0) FROM schema_migrations",
            &[],
        )?
        .get(0);
    if version != 6 {
        return Err("audit verification requires PostgreSQL schema 6".into());
    }
    let trades: i64 = db.query_one("SELECT COUNT(*) FROM trades", &[])?.get(0);
    let entries: i64 = db
        .query_one("SELECT COUNT(*) FROM trade_audit", &[])?
        .get(0);
    if trades != entries {
        return Err("receipt/audit counts differ".into());
    }
    let invalid: i64 = db.query_one(
        "SELECT COUNT(*) FROM trade_audit a LEFT JOIN trades t ON t.id=a.trade_id LEFT JOIN accounts u ON u.id=a.account_id WHERE t.id IS NULL OR u.id IS NULL OR t.account_id!=a.account_id",
        &[],
    )?.get(0);
    if invalid != 0 {
        return Err("orphaned or cross-account audit entry".into());
    }
    for row in db.query("SELECT id FROM accounts ORDER BY id", &[])? {
        let account: String = row.get(0);
        let through = checkpoint(db, &account)?.sequence;
        let mut after = 0;
        loop {
            let batch = page(db, &account, after, through)?;
            after = batch.next_after;
            if !batch.has_more {
                break;
            }
        }
    }
    Ok(())
}
